"""`viewer/replay-assets.js` `modelUrlList` under node: a respawn-timed copy (`<craft>SPTnn`) that no tree lists is drawn as the
template it copies. The owner's FHSW Europe round of Wake (`qmdbfsw5se`, an FHSW 0.81 server) made 26 landing craft as copies the
published tree lacks (`DaihatsuSPT83`, `Daihatsu-Ha-Go_SPT76`, ...), drawn as nothing; every `_SPTnn` copy the trees list has its
base's meshes. A copy the tree lists keeps its own file, and a copy whose base no tree lists is asked for as it is."""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

VIEWER = Path(__file__).resolve().parents[1] / "viewer"

SCRIPT = """
const { ReplayAssets } = await import(process.argv[1]);
const cats = { 'mods/fhsweurope/models': [{ name: 'Daihatsu' }, { name: 'Daihatsu-Ha-Go' }, { name: 'DaihatsuSPT76' }],
  models: [{ name: 'Willy' }] };
const a = new ReplayAssets({ modelsBase: 'mods/fhsweurope/models', bust: () => '', levelName: () => 'wake' });
a.catalogueOf = base => Promise.resolve(cats[base] ?? null);
const out = {};
for (const n of ['DaihatsuSPT83', 'Daihatsu-Ha-Go_SPT76', 'DaihatsuSPT76', 'Daihatsu-Type38_SPT75'])
  out[n] = (await a.modelUrlList(n, 'wake'))[0];
console.log(JSON.stringify(out));
"""


class ReplaySptCopy(unittest.TestCase):
    def test_a_copy_no_tree_lists_is_drawn_as_its_base(self) -> None:
        if shutil.which("node") is None:
            raise unittest.SkipTest("node is not installed")
        proc = subprocess.run(["node", "--input-type=module", "-e", SCRIPT, (VIEWER / "replay-assets.js").as_uri()],
                              capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(out["DaihatsuSPT83"], "mods/fhsweurope/models/Daihatsu.glb")
        self.assertEqual(out["Daihatsu-Ha-Go_SPT76"], "mods/fhsweurope/models/Daihatsu-Ha-Go.glb")
        self.assertEqual(out["DaihatsuSPT76"], "mods/fhsweurope/models/DaihatsuSPT76.glb")
        self.assertEqual(out["Daihatsu-Type38_SPT75"], "mods/fhsweurope/models/Daihatsu-Type38_SPT75.glb")


if __name__ == "__main__":
    unittest.main()
