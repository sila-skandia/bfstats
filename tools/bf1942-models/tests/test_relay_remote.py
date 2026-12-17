"""Clock, pose and lifetime of remote relay players and vehicles."""

import shutil
import subprocess
import unittest
from pathlib import Path


class RelayRemoteTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_relay_remote_presentation(self):
        harness = Path(__file__).with_name("relay_remote_harness.mjs")
        proc = subprocess.run(["node", "--test", str(harness)], capture_output=True,
                              text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
