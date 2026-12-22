"""Nightly Shorts cover public uploads across round cards and feed pages."""

import shutil
import subprocess
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[3] / "scripts/shorts-pending.mjs"


class ShortsPendingTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_pending_uploads_include_mods_and_other_round_perspectives(self):
        script = f"""
import assert from 'node:assert/strict';
import {{ pendingRecordings }} from '{SCRIPT.as_uri()}';
const lead = {{ slug: 'lead', mod: 'bf1942', round: [{{ slug: 'lead' }}, {{ slug: 'docks' }}] }};
const docks = {{ slug: 'docks', mod: 'dc_final', level: 'dc_al_khafji_docks' }};
const leyte = {{ slug: 'v4fphsqabv', mod: 'fhsw' }};
const pages = [
  {{ items: [lead], shorts: [{{ recordingSlug: 'lead' }}], totalPages: 2 }},
  {{ items: [leyte, {{ slug: 'covered', mod: 'bf1942' }}, {{ slug: 'skip', mod: 'eod' }}],
    shorts: [{{ recordingSlug: 'covered' }}], totalPages: 2 }},
];
const requested = [];
const details = [];
const result = await pendingRecordings(
  async page => {{ requested.push(page); return pages[page - 1]; }},
  async slug => {{ details.push(slug); return docks; }},
  ['covered'], new Set(['skip']),
);
assert.deepEqual(result.map(r => r.slug), ['docks', 'v4fphsqabv', 'covered']);
assert.deepEqual(requested, [1, 2]);
assert.deepEqual(details, ['docks']);
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", script],
            capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)


if __name__ == "__main__":
    unittest.main()
