"""Incoming contact notifications on The Range, through the live page hooks."""

import shutil
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).with_name("proving_incoming_harness.mjs")


class RangeIncomingTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_bot_rays_and_flying_rounds_report_the_first_contact_without_billing(self):
        result = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
