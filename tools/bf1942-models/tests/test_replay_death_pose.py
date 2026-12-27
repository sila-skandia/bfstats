"""Exercise the replay renderer's animated transition into a corpse."""
from __future__ import annotations

import shutil
import subprocess
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_suffix(".mjs")


class ReplayDeathPoseTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_a_strafing_body_falls_from_its_drawn_pose(self) -> None:
        result = subprocess.run(["node", str(SCRIPT)], capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
