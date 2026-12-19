"""Gamepad polling, movement, look, weapon input and custom bindings."""

import shutil
import subprocess
import unittest
from pathlib import Path


class GamepadTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_gamepad_input(self):
        harness = Path(__file__).with_name("gamepad_harness.mjs")
        proc = subprocess.run(["node", str(harness)], capture_output=True, text=True, timeout=30)
        self.assertEqual(0, proc.returncode, proc.stdout + proc.stderr)


if __name__ == "__main__":
    unittest.main()
