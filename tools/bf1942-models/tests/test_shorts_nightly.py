"""The scheduled Shorts job only uploads takes composed in Unreal."""
# watches: scripts/shorts-nightly.sh scripts/shorts-runner.mjs

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().parents[3] / "scripts/shorts-nightly.sh"


class NightlyShortsTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.out = self.root / "out"
        self.trace = self.root / "node.log"
        tools = self.root / "bin"
        tools.mkdir()
        self.env = {**os.environ, "PATH": f"{tools}:{os.environ['PATH']}",
                    "SHORTS_OUT": str(self.out), "SHORTS_UNREAL_REPO": str(self.root / "unreal"),
                    "SHORTS_UNREAL_PYTHON": sys.executable, "SHORTS_ENGINE": "browser",
                    "TRACE": str(self.trace), "UPLOADER_EXIT": "0", "SHORTS_PRUNE": "0",
                    "ASMR_WEEKLY": "0", "ROLL_WEEKLY": "0", "SHORTS_COLOUR": "0", "RECORDING_COVERS": "0"}
        self.env.pop("RECAP_WEEKLY", None)
        (tools / "node").write_text("""#!/bin/bash
printf '%s\n' "$*" >> "$TRACE"
[[ $2 == --upload-filmed ]] && exit "$UPLOADER_EXIT"
exit 0
""")
        (tools / "pgrep").write_text("#!/bin/bash\nexit 1\n")
        for tool in tools.iterdir():
            tool.chmod(0o755)

    def add_filmer(self):
        tools = self.root / "unreal/tools/bf1942-unreal"
        (tools / "ue").mkdir(parents=True)
        (tools / "capture").mkdir()
        (tools / "capture/film_shorts.py").touch()
        (tools / "ue/editor_slot.py").write_text("""import json, os, sys
from pathlib import Path

out = Path(sys.argv[sys.argv.index('--plans') + 1])
composed = []
unfilmed = []
if os.environ.get('FILMER_PASS') == 'partial':
    short = out / 'dc-final-replay' / '100.00-12'
    short.mkdir(parents=True)
    (short / 'unreal.json').write_text('{}')
    composed.append(str(short))
    # An unexpectedly unmarked directory must never be uploaded.
    browser = out / 'dc-final-replay' / '101.00-17'
    browser.mkdir()
    composed.append(str(browser))
    unfilmed.append('dc-final-replay')
(out / 'unreal-night.json').write_text(json.dumps(dict(composed=composed, unfilmed=unfilmed)))
""")

    def run_nightly(self, **overrides):
        self.trace.write_text("")
        result = subprocess.run(["bash", str(RUNNER)], env={**self.env, **overrides}, timeout=15)
        return result.returncode, self.trace.read_text().splitlines()

    def test_missing_unreal_does_not_publish_browser_shorts(self):
        status, calls = self.run_nightly()
        self.assertNotEqual(status, 0)
        self.assertEqual(calls, ["scripts/shorts-sign-in.mjs --status"])

    def test_partial_render_and_failed_upload_stay_queued_for_unreal(self):
        self.add_filmer()
        clip = self.out / "dc-final-replay" / "100.00-12"
        marker = clip / ".unreal-upload-pending"
        status, calls = self.run_nightly(FILMER_PASS="partial", UPLOADER_EXIT="1")
        self.assertNotEqual(status, 0)
        self.assertIn("--pending --max=3 --gpu --plan", calls[1])
        self.assertEqual(calls[2:], [f"scripts/shorts-runner.mjs --upload-filmed --require-unreal --out={clip}"])
        self.assertTrue(marker.is_file())
        self.assertEqual((self.out / "unreal-retry.txt").read_text(), "dc-final-replay\n")

        status, calls = self.run_nightly()
        self.assertEqual(status, 0)
        self.assertIn("--pending --recording=dc-final-replay --max=3 --gpu --plan", calls[1])
        self.assertEqual(calls[2:], [f"scripts/shorts-runner.mjs --upload-filmed --require-unreal --out={clip}"])
        self.assertFalse(marker.exists())
        self.assertEqual((self.out / "unreal-retry.txt").read_text().strip(), "")
