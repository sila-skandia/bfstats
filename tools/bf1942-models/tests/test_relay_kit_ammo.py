"""Online kit counts, including a pickup whose rows arrive out of order."""

import shutil
import subprocess
import unittest
from pathlib import Path


class RelayKitAmmoTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_kit_counts(self):
        harness = Path(__file__).with_name("relay_kit_ammo_harness.mjs")
        subprocess.run(["node", str(harness)], check=True, timeout=30)
