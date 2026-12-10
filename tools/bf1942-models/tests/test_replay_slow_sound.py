"""The replay's sound slows with its picture, as tape does (`viewer/replay-slow-sound.js`).

The owner, 10 December 2026: "the sound does not slow mo with the vision". The
sentence these tests defend:

    below 1x every voice of the replay plays slower and lower by the play rate,
    down to a floor of 0.1: at 0.5x half speed, an octave down; at 1x or faster,
    paused, scrubbing or held still the pitch is unchanged; a rate within 0.02
    of 1 is 1.

The same rule as the Unreal port's `Bf42ReplaySlowSound.h` (`Bf42.Replay.SlowSound`).
One node run (`replay_slow_sound_harness.mjs`) for the rule and the audio wiring,
and the page's own wiring read from its source.
"""

from __future__ import annotations

import json
import math
import shutil
import subprocess
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
HARNESS = HERE / "replay_slow_sound_harness.mjs"
VIEWER = HERE.parent / "viewer"
SCRIPTS = HERE.parents[2] / "scripts"

_cache: dict | None = None


def run_harness() -> dict:
    global _cache
    if _cache is not None:
        return _cache
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=120, cwd=HERE)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stdout}\n{proc.stderr}")
    _cache = json.loads(proc.stdout.strip().splitlines()[-1])
    return _cache


class RateRuleTests(unittest.TestCase):
    r: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.r = run_harness()

    def test_the_replay_bars_slow_speeds_play_the_sound_at_the_rate(self) -> None:
        p = self.r["pitch"]
        self.assertEqual(p["0.5"], 0.5)
        self.assertEqual(p["0.25"], 0.25)
        self.assertEqual(p["0.35"], 0.35)
        self.assertEqual(p["0.57"], 0.57)

    def test_one_x_or_faster_keeps_the_pitch(self) -> None:
        p = self.r["pitch"]
        for rate in ("1", "2", "4", "Infinity"):
            self.assertEqual(p[rate], 1, rate)

    def test_a_rate_within_a_fiftieth_of_one_is_one(self) -> None:
        p = self.r["pitch"]
        self.assertEqual(p["0.995"], 1)
        self.assertEqual(p["0.98"], 1)
        self.assertEqual(p["0.9799"], 0.9799)
        self.assertEqual(self.r["constants"]["snap"], 0.02)

    def test_paused_held_or_no_rate_keeps_the_pitch(self) -> None:
        p = self.r["pitch"]
        self.assertEqual(p["0"], 1)
        self.assertEqual(p["-1"], 1)
        self.assertEqual(self.r["pitchNaN"], 1)
        self.assertEqual(self.r["pitchUndefined"], 1)
        self.assertEqual(self.r["pitchStill"], [1, 1])

    def test_a_near_freeze_stops_at_the_floor(self) -> None:
        self.assertEqual(self.r["constants"]["slowest"], 0.1)
        p = self.r["pitch"]
        self.assertEqual(p["0.02"], 0.1)
        self.assertEqual(p["0.05"], 0.1)
        self.assertEqual(p["0.1"], 0.1)
        self.assertEqual(p["0.11"], 0.11)

    def test_half_the_rate_is_an_octave_down_in_cents(self) -> None:
        c = self.r["cents"]
        self.assertAlmostEqual(c["half"], -1200, places=6)
        self.assertAlmostEqual(c["quarter"], -2400, places=6)
        self.assertEqual(c["one"], 0)
        self.assertEqual(c["bad"], 0)


class AudioWiringTests(unittest.TestCase):
    r: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.r = run_harness()

    def test_a_context_with_no_constant_source_is_left_alone(self) -> None:
        self.assertEqual(self.r["noConstant"], {"installed": False, "untouched": True})
        self.assertFalse(self.r["noContext"])

    def test_each_context_is_installed_once(self) -> None:
        i = self.r["install"]
        self.assertTrue(i["first"])
        self.assertTrue(i["again"])
        self.assertEqual(i["constants"], 1)
        self.assertTrue(i["started"])
        self.assertEqual(i["offsetAtOne"], 0)

    def test_every_buffer_source_made_after_the_install_follows_the_pitch(self) -> None:
        e = self.r["edges"]
        self.assertEqual(e["afterTwo"], 2)
        self.assertTrue(e["aOnIt"])
        self.assertTrue(e["bOnIt"])

    def test_a_real_time_context_glides_to_the_new_pitch(self) -> None:
        self.assertEqual(self.r["half"], 0.5)
        t = self.r["realtime"]
        self.assertAlmostEqual(t["target"]["v"], -1200, places=6)
        self.assertEqual(t["target"]["t"], 1.5)
        self.assertGreater(t["target"]["tc"], 0)
        self.assertLess(t["target"]["tc"], 0.1)
        self.assertEqual(t["valueUntouched"], 0)

    def test_two_x_puts_the_pitch_back(self) -> None:
        self.assertEqual(self.r["fast"]["pitch"], 1)
        self.assertEqual(self.r["fast"]["target"], 0)

    def test_a_voice_that_played_out_lets_its_edge_go(self) -> None:
        e = self.r["edges"]
        self.assertEqual(e["afterEnded"], 1)
        self.assertTrue(e["aGone"])

    def test_the_song_is_exempt(self) -> None:
        e = self.r["edges"]
        self.assertEqual(e["afterExempt"], 0)
        self.assertTrue(e["exemptTwiceOk"])

    def test_an_offline_context_takes_the_pitch_exactly(self) -> None:
        o = self.r["offline"]
        self.assertEqual(o["atOne"], 0)
        self.assertAlmostEqual(o["at057"], o["expected057"], places=9)
        self.assertAlmostEqual(o["at057"], 1200 * math.log2(0.57), places=9)
        self.assertFalse(o["glided"])
        self.assertAlmostEqual(o["octave"], -1200, places=9)
        self.assertEqual(o["held"], 0)
        self.assertEqual(o["paused"], 0)
        self.assertEqual(o["snapped"], 0)
        self.assertAlmostEqual(o["floor"], o["floorExpected"], places=9)

    def test_a_context_made_while_the_replay_is_slow_starts_slow(self) -> None:
        self.assertAlmostEqual(self.r["late"]["offset"], self.r["late"]["expected"], places=6)

    def test_a_page_that_stretches_its_own_render_opts_out(self) -> None:
        o = self.r["optOut"]
        self.assertEqual(o["pitch"], 1)
        self.assertEqual(o["current"], 1)
        self.assertEqual(o["back"], 0.5)


class PageWiringTests(unittest.TestCase):
    """The replay hands its rate to the sound every frame; the page's audio
    installs it; the song stays out; the action roll does not slow twice."""

    def test_the_replay_sets_the_rate_it_feeds_the_effects(self) -> None:
        src = (VIEWER / "replay.js").read_text()
        self.assertIn("import { setReplayRate } from './replay-slow-sound.js';", src)
        i = src.index("const rate = this.feedRate();")
        self.assertIn("setReplayRate(rate)", src[i:i + 900])

    def test_the_replay_puts_the_pitch_back_when_it_goes(self) -> None:
        src = (VIEWER / "replay.js").read_text()
        i = src.index("  dispose() {")
        self.assertIn("setReplayRate(1)", src[i:i + 900])

    def test_the_pages_audio_installs_it_on_its_context(self) -> None:
        src = (VIEWER / "page-audio.js").read_text()
        self.assertIn("import { installSlowSound } from './replay-slow-sound.js';", src)
        self.assertIn("installSlowSound(ctx);", src)

    def test_the_clips_song_keeps_its_own_rate(self) -> None:
        src = (VIEWER / "replay-music.js").read_text()
        self.assertIn("exemptFromSlowSound(src);", src)

    def test_the_action_roll_does_not_slow_its_stretched_render_twice(self) -> None:
        roll = SCRIPTS / "action-roll.mjs"
        if not roll.exists():
            self.skipTest("this tree has no action roll")
        self.assertIn("__bf42SlowSoundOff = true", roll.read_text())


if __name__ == "__main__":
    unittest.main()
