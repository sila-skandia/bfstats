"""Exercise the live relay feedback loop with deterministic server ticks."""
import shutil
import subprocess
import unittest
from pathlib import Path


@unittest.skipUnless(shutil.which("node"), "node is required")
class RelayPredictionTests(unittest.TestCase):
    def test_prediction(self):
        subprocess.run(["node", "--test",
                        str(Path(__file__).with_name("relay_prediction_harness.mjs"))], check=True, timeout=60)
