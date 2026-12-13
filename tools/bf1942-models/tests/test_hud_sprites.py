"""The HUD's sprite pack loader: `viewer/hud-sprites.js`, under node through
`hud_sprites_harness.mjs`.

features/replay-performance, "A phone's memory". The sentence these tests
defend:

    a desktop loads the mod's whole sprite pack eight files at a time, what
    a screen waits on first; a phone or a tablet loads a sprite only once a
    surface asks for it (by `sprite`, by the pack's `get`, or as `pending`),
    once, and never one the manifest does not list or one that failed, so a
    replay holds the few dozen pictures it draws and not FHSW Europe's 4,365.
"""

from __future__ import annotations

import json
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).resolve().parent / "hud_sprites_harness.mjs"
VIEWER = Path(__file__).resolve().parent.parent / "viewer"


def run_harness() -> dict:
    proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class HudSpritesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.r = run_harness()

    def test_a_desktop_loads_the_whole_pack_eight_at_a_time(self) -> None:
        d = self.r["desktop"]
        self.assertEqual(8, self.r["constants"]["HUD_SPRITE_LOADS"])
        self.assertEqual({"known": None, "open": 0}, d["beforeManifest"])
        self.assertEqual(40, d["knownSize"])
        self.assertEqual(8, d["most"])
        self.assertEqual(40, d["loaded"])
        self.assertEqual(40, d["made"])
        self.assertTrue(d["plainMap"])
        # A miss on a desktop's pack is a miss: everything is coming anyway.
        self.assertEqual(40, d["missLoadsNothing"])

    def test_what_a_screen_waits_on_goes_first(self) -> None:
        d = self.r["desktop"]
        # Wanted before the manifest was read: the first load.
        self.assertEqual("/hud/s30.png", d["firstWave"][0])
        self.assertEqual([f"/hud/s{i}.png" for i in range(7)], d["firstWave"][1:])
        # Wanted while the first eight loaded: the next one started.
        self.assertEqual(["/hud/s25.png"], d["nextAfterOne"])
        self.assertEqual(["s30", "s25"], d["wantedFlags"])

    def test_a_phone_loads_only_what_a_surface_asks_for(self) -> None:
        p = self.r["phone"]
        self.assertEqual(4000, p["knownSize"])
        # Asked for before the manifest was read: loaded once it is.
        self.assertIsNone(p["early"])
        self.assertEqual(["/hud/s1.png"], p["afterManifest"])
        self.assertTrue(p["s1Loaded"])
        # The pack's own `get`, `pending` and `sprite` all ask.
        self.assertIsNone(p["viaGet"])
        self.assertTrue(p["viaPending"])
        self.assertIsNone(p["viaSprite"])
        self.assertEqual(["/hud/s2.png", "/hud/s3.png", "/hud/s4.png"], p["asked"])
        # Asked again on its way: still one load each.
        self.assertEqual(p["asked"], p["askedTwice"])
        # 24 asked for (s1 to s4, twenty more) of 4,000, and one that failed.
        self.assertEqual(24, p["loaded"])
        self.assertEqual(25, p["made"])
        self.assertEqual([True, False], p["has"])
        self.assertTrue(p["allWanted"])

    def test_a_phone_keeps_to_eight_loads_and_never_asks_twice_for_a_lost_one(self) -> None:
        p = self.r["phone"]
        self.assertEqual({"open": 8, "loading": [8, 12]}, p["burst"])
        self.assertEqual([], p["unknown"])
        self.assertTrue(p["failed"])
        self.assertEqual(0, p["failedAgain"])
        # A supplied transform also runs on a lazy load.
        self.assertEqual({"tinted": "/hud/s3.png"}, p["transformed"])

    def test_a_pack_that_could_not_be_read_loads_nothing(self) -> None:
        self.assertEqual({"known": [], "made": 0, "pending": False}, self.r["noManifest"])

    def test_the_page_loads_lazily_on_a_phone_or_a_tablet(self) -> None:
        page = (VIEWER / "map.html").read_text()
        self.assertIn("get lazySprites() { return TOUCH_DEVICE !== null; },", page)
        feed = (VIEWER / "hud-feed.js").read_text()
        self.assertIn("lazy: !!page.lazySprites,", feed)


if __name__ == "__main__":
    unittest.main()
