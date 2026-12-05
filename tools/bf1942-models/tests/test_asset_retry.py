"""`viewer/asset-retry.js`: failed downloads are tried again before a texture
is left white, a body that breaks off is resumed, and a real "not there" still
fails at once.

`asset-retry.js` imports nothing, so this copies it plus its harness into a
temp dir and runs `node harness.mjs`, the same shape as `test_asset_prefetch.py`.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / "viewer" / "asset-retry.js"
HARNESS = Path(__file__).resolve().parent / "asset_retry_harness.mjs"


def run_harness() -> dict:
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        shutil.copyfile(MODULE, work / "asset-retry.mjs")
        shutil.copyfile(HARNESS, work / "harness.mjs")
        proc = subprocess.run(["node", str(work / "harness.mjs")],
                              capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class AssetRetryFetchTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.out = run_harness()

    def test_network_errors_are_retried_with_backoff(self) -> None:
        r = self.out["networkThenOk"]
        self.assertEqual(r["status"], 200)
        self.assertEqual(r["text"], "hello")
        self.assertEqual(r["calls"], 3)
        self.assertEqual(r["waits"], self.out["delays"][:2])

    def test_transient_status_is_retried(self) -> None:
        r = self.out["transientThenOk"]
        self.assertEqual((r["status"], r["calls"]), (200, 2))

    def test_not_found_is_returned_at_once(self) -> None:
        r = self.out["notFound"]
        self.assertEqual((r["status"], r["calls"], r["waits"]), (404, 1, []))

    def test_gives_up_after_every_retry(self) -> None:
        r = self.out["alwaysDown"]
        self.assertIn("Failed to fetch", r["error"])
        self.assertEqual(r["calls"], len(self.out["delays"]) + 1)

    def test_post_and_aborted_requests_are_not_retried(self) -> None:
        self.assertEqual(self.out["post"]["calls"], 1)
        self.assertEqual(self.out["aborted"]["calls"], 1)

    def test_broken_body_resumes_into_one_stream(self) -> None:
        r = self.out["resumed"]
        self.assertEqual(r["text"], "aabbccdd")
        self.assertEqual(r["calls"], 2)
        self.assertEqual(r["url"], "")  # Node's stub Response has no url; the field is carried over

    def test_resume_refused_when_file_changed(self) -> None:
        r = self.out["changed"]
        self.assertIn("changed", r["error"])
        self.assertEqual(r["calls"], 2)

    def test_live_streams_are_passed_through(self) -> None:
        self.assertIn("error", self.out["noValidator"])
        self.assertEqual(self.out["noValidator"]["calls"], 1)
        self.assertIn("error", self.out["eventStream"])
        self.assertEqual(self.out["eventStream"]["calls"], 1)

    def test_body_that_keeps_breaking_fails(self) -> None:
        r = self.out["bodyAlwaysBreaks"]
        self.assertIn("error", r)
        self.assertEqual(r["calls"], len(self.out["delays"]) + 1)


class AssetRetryStallTest(unittest.TestCase):
    """A static file's body that stops sending without breaking: a dead
    connection that does not say so (2026-12-06, a 16 KB search map whose
    body stopped after 4 KB held a replay's load for 45 s in WebKit)."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.out = run_harness()

    def test_the_window_is_twenty_seconds(self) -> None:
        self.assertEqual(self.out["stallMs"], 20000)

    def test_a_silent_body_is_let_go_and_resumed(self) -> None:
        r = self.out["stalled"]
        self.assertEqual(r["text"], "aabbcc")
        self.assertEqual(r["calls"], 2)
        self.assertEqual(r["retries"], ["body stalled after 2 bytes"])
        # The silent request is cancelled, not left open beside its retry.
        self.assertEqual(r["cancelled"], [True, False])

    def test_a_slow_body_that_keeps_sending_is_never_cut(self) -> None:
        r = self.out["slowButAlive"]
        self.assertEqual((r["text"], r["calls"], r["retries"]), ("aabbccdd", 1, []))

    def test_silent_on_every_try_fails_once_the_retries_are_spent(self) -> None:
        r = self.out["alwaysStalls"]
        self.assertIn("sent nothing for", r["error"])
        self.assertEqual(r["calls"], len(self.out["delays"]) + 1)
        self.assertEqual(r["cancelled"], [True] * r["calls"])
        self.assertEqual(r["retries"], ["body stalled after 2 bytes"] * len(self.out["delays"]))

    def test_silent_while_a_resume_skips_is_let_go_too(self) -> None:
        r = self.out["stalledResuming"]
        self.assertEqual(r["text"], "aabbcc")
        self.assertEqual(r["calls"], 3)
        self.assertEqual(r["retries"], ["body broke after 4 bytes", "body stalled after 4 bytes"])
        self.assertEqual(r["cancelled"][1:], [True, False])

    def test_a_page_held_past_the_window_is_not_a_stall(self) -> None:
        r = self.out["pageHeld"]
        self.assertEqual((r["text"], r["calls"], r["retries"]), ("aabb", 1, []))
        # It did wait out the hold and the second chunk.
        self.assertGreaterEqual(r["ms"], 115)

    def test_a_live_stream_is_never_timed(self) -> None:
        r = self.out["liveStreamWaits"]
        self.assertEqual((r["text"], r["calls"], r["retries"]), ("aabb", 1, []))


class AssetRetryImageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.out = run_harness()

    def test_image_retried_until_it_loads(self) -> None:
        r = self.out["imageRetried"]
        self.assertEqual(r["loaded"], "https://x/t.png")
        self.assertEqual((r["images"], r["probes"]), (3, 2))
        # One file to the loading manager, however many tries.
        self.assertEqual((r["started"], r["ended"], r["errors"]), (1, 1, 0))

    def test_image_404_fails_at_once(self) -> None:
        r = self.out["image404"]
        self.assertEqual(r["error"], "error")
        self.assertEqual((r["images"], r["started"], r["ended"], r["errors"]), (1, 1, 1, 1))

    def test_image_server_error_is_retried(self) -> None:
        self.assertIn("loaded", self.out["image503"])

    def test_image_gives_up_after_every_retry(self) -> None:
        r = self.out["imageAlwaysDown"]
        self.assertEqual(r["error"], "error")
        self.assertEqual(r["images"], len(self.out["delays"]) + 1)
        self.assertEqual((r["started"], r["ended"], r["errors"]), (1, 1, 1))

    def test_data_urls_are_not_retried(self) -> None:
        r = self.out["imageData"]
        self.assertEqual((r["images"], r["probes"]), (1, 0))


if __name__ == "__main__":
    unittest.main()
