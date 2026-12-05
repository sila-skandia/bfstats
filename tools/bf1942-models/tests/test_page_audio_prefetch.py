"""A phone's load-time sound prime: `viewer/page-audio.js` `prefetchSound`
and `primeSound`, under node through `page_audio_prefetch_harness.mjs`, and
their wiring in the page.

features/replay-performance, "A phone's memory". The sentence these tests
defend:

    on a phone or a tablet (`lazySounds`) the replay's prime of the hulls' and
    the effects' sounds fetches each sample's MP3 bytes and decodes none of
    them; a sample is decoded from the bytes in hand on its first use, once,
    and let go of; a fetch the server refused is fetched afresh on the use;
    and on any other device the prime is the decode it always was.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
HARNESS = HERE / "page_audio_prefetch_harness.mjs"
VIEWER = HERE.parent / "viewer"


def run_harness() -> dict:
    proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stdout}\n{proc.stderr}")
    return json.loads(proc.stdout.strip().splitlines()[-1])


class PageAudioPrefetchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if shutil.which("node") is None:
            raise unittest.SkipTest("node is not installed")
        cls.r = run_harness()

    def test_a_phones_prime_fetches_and_the_first_use_decodes(self) -> None:
        p = self.r["phone"]
        self.assertTrue(p["ok"])
        self.assertEqual({"fetched": 1, "decodes": 0}, p["afterPrime"])
        self.assertTrue(p["held"])
        # Asked again: the same bytes, no second request.
        self.assertEqual({"fetched": 1, "decodes": 0}, p["afterSecond"])
        # The use: decoded from the bytes in hand, and they are let go of.
        self.assertTrue(p["decoded"])
        self.assertEqual({"fetched": 1, "decodes": 1}, p["afterUse"])
        self.assertFalse(p["stillHeld"])
        self.assertEqual({"fetched": 1, "decodes": 1}, p["afterAgain"])
        self.assertEqual({"fetched": 1, "decodes": 1}, p["afterLate"])
        self.assertEqual(["/maps/_shared/sounds/a.mp3"], p["urls"])

    def test_a_refused_prefetch_is_fetched_afresh_on_use(self) -> None:
        r = self.r["refused"]
        self.assertFalse(r["refused"])
        self.assertFalse(r["held"])
        self.assertTrue(r["decoded"])
        self.assertEqual(1, r["fetchedAgain"])
        self.assertEqual(1, r["decodes"])

    def test_the_hulls_prime_on_a_phone_decodes_nothing(self) -> None:
        h = self.r["hulls"]
        self.assertEqual(2, h["primed"])
        self.assertEqual(["/maps/mods/m/lvl/eng.mp3", "/maps/mods/m/lvl/idle.mp3"], h["fetched"])
        self.assertEqual(0, h["decodes"])
        self.assertEqual(["mods/m/lvl/eng.mp3", "mods/m/lvl/idle.mp3"], h["held"])

    def test_elsewhere_the_prime_is_the_decode(self) -> None:
        self.assertEqual({"decoded": True, "fetched": 1, "decodes": 1, "held": 0}, self.r["desktop"])
        self.assertEqual({"decodes": 2, "held": 0}, self.r["desktopHulls"])

    def test_the_page_primes_lazily_on_a_touch_device(self) -> None:
        page = (VIEWER / "map.html").read_text()
        self.assertIn("get lazySounds() { return TOUCH_DEVICE !== null; },", page)
        self.assertIn("effectAudio.prefetchAll(file => pageAudio.prefetchSound('_shared', file))", page)
        audio = (VIEWER / "page-audio.js").read_text()
        self.assertIn("ensureVehicleAudio().prime(templates, { load: primeSound })", audio)


if __name__ == "__main__":
    unittest.main()
