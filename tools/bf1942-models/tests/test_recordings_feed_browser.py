"""Replay feed layout, uploader navigation, cookie persistence and paging in Chromium."""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HARNESS = Path(__file__).with_name("recordings_feed_browser_harness.mjs")
PLAYWRIGHT = ROOT.parents[1] / "ui" / "node_modules" / "playwright" / "index.mjs"


@unittest.skipUnless(shutil.which("node") and PLAYWRIGHT.exists(), "node or Playwright missing")
class RecordingsFeedBrowserTests(unittest.TestCase):
    def test_group_layout_paging_and_cookie(self) -> None:
        proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, f"{proc.stdout}\n{proc.stderr}")
        result = json.loads(proc.stdout.strip().splitlines()[-1])
        if "skip" in result:
            self.skipTest(result["skip"])
        self.assertTrue(result["ok"])
