"""A node that draws a skinned mesh with no skin of its own draws it rigid.

glTF puts the skin on the node; the vendored GLTFLoader makes every use of a
mesh a SkinnedMesh once one use is skinned, and never binds the rest. FHSW's
T14 wears the Tiger's ten-bone belt on eight bogies, so the exporter leaves it
rigid (ANIM-28); on Sector 318, which places both, `tagCull` read the unbound
belt's skeleton and the level never came up (`viewer/glb-loader.js`).
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

VIEWER = Path(__file__).resolve().parents[1] / "viewer"

SCRIPT = r"""
import { pathToFileURL } from 'node:url';
import path from 'node:path';
globalThis.ProgressEvent ??= class extends Event {};
const viewer = process.argv[1];
const { installModuleHooks } = await import(pathToFileURL(path.join(viewer, '..', 'sim', 'env.mjs')).href);
installModuleHooks(viewer);
const at = f => import(pathToFileURL(path.join(viewer, f)).href);
const THREE = await at('vendor/three.module.js');
const { GLTFLoader } = await at('glb-loader.js');
const { GLTFLoader: Vendor } = await at('vendor/loaders/GLTFLoader.js');
const bin = new DataView(new ArrayBuffer(36 + 24 + 48));
[0,0,0, 1,0,0, 0,1,0].forEach((v, i) => bin.setFloat32(i * 4, v, true));
[1,0,0,0, 1,0,0,0, 1,0,0,0].forEach((v, i) => bin.setFloat32(60 + i * 4, v, true));
const b64 = Buffer.from(bin.buffer).toString('base64');
const prim = () => ({ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } });
const doc = () => JSON.stringify({
  asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 2, 4, 5] }],
  nodes: [
    { name: 'skinned', mesh: 0, skin: 0, children: [1] },
    { name: 'bone', translation: [0, 2, 0] },
    { name: 'rigid', mesh: 0, children: [3], translation: [5, 0, 0], extras: { control: 'T14' } },
    { name: 'wheel' },
    { name: 'skinned2', mesh: 1, skin: 0 },
    { name: 'rigid2', mesh: 1 },
  ],
  meshes: [{ name: 'belt', primitives: [prim()] }, { name: 'belt2', primitives: [prim(), prim()] }],
  skins: [{ joints: [1] }],
  buffers: [{ byteLength: bin.byteLength, uri: `data:application/octet-stream;base64,${b64}` }],
  bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 },
    { buffer: 0, byteOffset: 36, byteLength: 24 }, { buffer: 0, byteOffset: 60, byteLength: 48 }],
  accessors: [
    { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
    { bufferView: 1, componentType: 5123, count: 3, type: 'VEC4' },
    { bufferView: 2, componentType: 5126, count: 3, type: 'VEC4' }],
});
const out = {};
for (const [key, Loader] of [['ours', GLTFLoader], ['vendor', Vendor]]) {
  const { scene, parser } = await new Loader().parseAsync(doc(), '');
  scene.updateMatrixWorld(true);
  const r = out[key] = {};
  for (const name of ['skinned', 'rigid', 'skinned2', 'rigid2']) {
    const node = scene.getObjectByName(name);
    const meshes = [];
    node.traverse(o => { if (o.isMesh) meshes.push(o); });
    r[name] = { skinned: meshes.map(m => !!m.isSkinnedMesh), bound: meshes.map(m => !!m.skeleton),
      children: node.children.length, extras: node.userData.control ?? null, x: node.position.x,
      mapped: meshes.every(m => parser.associations.get(m)?.meshes !== undefined) };
  }
  try { const b = new THREE.Box3().setFromObject(scene); r.box = b.max.x; } catch (e) { r.box = String(e.message); }
}
console.log(JSON.stringify(out));
"""


class GlbLoaderTests(unittest.TestCase):
    out: dict

    @classmethod
    def setUpClass(cls) -> None:
        if shutil.which("node") is None:
            raise unittest.SkipTest("node is not installed")
        proc = subprocess.run(["node", "--input-type=module", "-e", SCRIPT, str(VIEWER)],
                              capture_output=True, text=True, timeout=60)
        if proc.returncode != 0:
            raise AssertionError(proc.stderr)
        cls.out = json.loads(proc.stdout.strip().splitlines()[-1])

    def test_the_skinned_uses_stay_skinned_and_bound(self) -> None:
        for name, parts in (("skinned", 1), ("skinned2", 2)):
            self.assertEqual([True] * parts, self.out["ours"][name]["skinned"])
            self.assertEqual([True] * parts, self.out["ours"][name]["bound"])

    def test_the_unskinned_uses_are_plain_meshes(self) -> None:
        self.assertEqual([False], self.out["ours"]["rigid"]["skinned"])
        self.assertEqual([False, False], self.out["ours"]["rigid2"]["skinned"])

    def test_the_rigid_node_keeps_what_the_file_gave_it(self) -> None:
        rigid = self.out["ours"]["rigid"]
        self.assertEqual(("T14", 5, 1), (rigid["extras"], rigid["x"], rigid["children"]))
        self.assertTrue(rigid["mapped"])
        self.assertTrue(self.out["ours"]["rigid2"]["mapped"])

    def test_the_scene_has_a_box(self) -> None:
        self.assertEqual(6, self.out["ours"]["box"])

    def test_the_vendored_loader_is_why(self) -> None:
        # When a three update fixes this, `UnskinnedNodes` can go.
        self.assertEqual([True], self.out["vendor"]["rigid"]["skinned"])
        self.assertIn("bones", str(self.out["vendor"]["box"]))


if __name__ == "__main__":
    unittest.main()
