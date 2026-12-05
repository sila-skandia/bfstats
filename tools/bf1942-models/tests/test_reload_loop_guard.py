"""A page the phone closed under the player: `viewer/reload-loop-guard.js`,
under node with stand-ins for the page and in WebKit through
`reload_loop_guard_harness.mjs`.

features/replay-performance, "A phone's memory". The sentence these tests
defend:

    a phone or tablet page keeps a note while it runs (its address, the
    time, whether it is on screen) and takes it away when it is left the
    ordinary way; the next page at the same address that finds the note
    still there, moments old and on screen, and not written again while it
    waits, says on screen why it is not loading the level and loads it only
    if the player asks, so a page iOS ends for its memory and opens again is
    one try and a reason, not a loop; the same page still running in a
    window beside it writes its note again in that wait, and is no end.
"""

from __future__ import annotations

import json
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).resolve().parent / "reload_loop_guard_harness.mjs"


def run_harness() -> dict:
    proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class ReloadLoopGuardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.r = run_harness()

    def test_the_note_keeps_the_page_by_its_address(self) -> None:
        a = self.r["noteAddress"]
        self.assertEqual("/map.html?map=x&mod=fhsw&replay=r.ndjson", a["sorted"])
        # The moment of the round a sign-in comes back to is the same page.
        self.assertEqual(a["sorted"], a["withoutT"])
        self.assertEqual("/map.html?", a["bare"])
        self.assertEqual("not a url", a["junk"])

    def test_only_a_fresh_note_left_on_screen_at_this_address_is_a_page_ended_under_the_player(self) -> None:
        e = self.r["endedUnderPlayer"]
        self.assertTrue(e["fresh"])
        # A phone busy parsing a level runs no timer for many seconds.
        self.assertTrue(e["slowPhone"])
        for case in ("stale", "offScreen", "elsewhere", "fromTheFuture", "none", "notAnObject"):
            self.assertFalse(e[case], case)

    def test_a_running_page_keeps_its_note_and_takes_it_away_as_it_leaves(self) -> None:
        k = self.r["keeping"]
        self.assertFalse(k["ended"])
        self.assertEqual({"address": "/map.html?replay=r.ndjson", "at": 0, "shown": True}, k["first"])
        # Three beats of 2 s.
        self.assertEqual(6000, k["later"])
        self.assertFalse(k["away"])
        self.assertTrue(k["back"])
        self.assertEqual("/map.html?replay=r.ndjson", k["signedIn"])
        self.assertEqual("/map.html?replay=shared.ndjson&serverlog=s.json", k["moved"])
        self.assertIsNone(k["gone"])
        self.assertEqual(0, k["beatsAfterHide"])
        self.assertEqual({"shown": True, "beats": 1}, k["restored"])
        self.assertEqual({"note": None, "beats": 0, "listeners": 0}, k["stopped"])
        self.assertEqual({"BEAT_MS": 2000, "CONFIRM_MS": 5000, "FRESH_MS": 60000, "NOTE_KEY": "bfstats.page-running"},
                         self.r["constants"])

    def test_the_page_after_one_killed_on_screen_knows_and_no_other_does(self) -> None:
        r = self.r["reading"]
        # The old note is watched for CONFIRM_MS, untouched, and nobody wrote
        # it again: an end. The page's own note only after.
        self.assertTrue(r["keptWhileWaiting"])
        self.assertTrue(r["stillWaiting"])
        self.assertTrue(r["killed"])
        self.assertTrue(r["replaced"])
        # The same page beside it checks in during the wait: no end, and this
        # page keeps its own note after.
        self.assertFalse(r["twin"])
        self.assertTrue(r["twinKeeps"])
        # A page at another address writing meanwhile says nothing of this one.
        self.assertTrue(r["elsewhereWrote"])
        self.assertEqual({"note": None, "beats": 0}, r["stoppedWhileWaiting"])
        # Nothing to wait for: the answer is there at once.
        self.assertEqual((False, False, False), (r["background"], r["otherPage"], r["refused"]))

    def test_the_words_are_plain(self) -> None:
        t = self.r["text"]
        self.assertEqual("Your phone closed this replay", t["replay"]["title"])
        self.assertEqual("Your phone closed this level", t["level"]["title"])
        self.assertIn("more memory than the browser gives one page", t["replay"]["body"])
        self.assertIn("The replay plays on a computer.", t["replay"]["body"])
        self.assertEqual(("Try again", "Back"), (t["replay"]["retry"], t["replay"]["back"]))
        # An iPad's page says it was the tablet.
        self.assertEqual("Your tablet closed this replay", t["tablet"]["title"])
        self.assertEqual(t["replay"]["body"], t["tablet"]["body"])

    def test_in_webkit_a_reload_is_quiet_and_a_killed_page_is_told(self) -> None:
        p = self.r["page"]
        if "skip" in p:
            self.skipTest(p["skip"])
        self.assertEqual([], p["errors"])
        self.assertEqual({"ended": False, "veil": False}, p["first"])
        self.assertEqual({"ended": False, "veil": False}, p["reload"])
        self.assertIsNone(p["leftNote"])
        k = p["killed"]
        self.assertTrue(k["ended"])
        # Believed only after the wait (the fixture's, 600 ms).
        self.assertGreaterEqual(k["waitedMs"], 590)
        # Nothing loads behind the notice until the player says.
        self.assertFalse(k["continued"])
        self.assertEqual("alertdialog", k["role"])
        self.assertEqual(self.r["text"]["replay"]["title"], k["title"])
        self.assertEqual(self.r["text"]["replay"]["body"], k["body"])
        self.assertEqual(["Try again", "Back"], k["buttons"])
        self.assertEqual("Back", k["focused"])
        self.assertTrue(k["covers"])
        self.assertTrue(k["onScreen"])
        self.assertGreaterEqual(k["tallestButton"], 44)
        # Logged once, as the player saw it.
        self.assertEqual([f"[phone] {k['title']}. {k['body']}"], k["log"])
        self.assertEqual({"went": "/play/index.html?tab=replay", "continued": False}, p["back"])
        self.assertEqual({"continued": True, "veil": False, "logged": 1}, p["retry"])
        # Two windows at one address: the second found the first's note on
        # screen, waited the shipped CONFIRM_MS, saw it written again, and
        # loaded with no notice; the first was never told either.
        w = p["twin"]
        self.assertEqual({"address": "/map.html?replay=twin.ndjson", "shown": True}, w["found"])
        self.assertEqual({"ended": False, "veil": False}, w["first"])
        second = w["second"]
        self.assertGreaterEqual(second.pop("waitedMs"), self.r["constants"]["CONFIRM_MS"] - 20)
        self.assertEqual({"ended": False, "veil": False, "continued": True}, second)


if __name__ == "__main__":
    unittest.main()
