"""The camera in viewer/tank-study-camera.js follows one seat through a fight."""
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

VIEWER = Path(__file__).resolve().parents[1] / "viewer"

SETUP = r"""
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { sideAt } from './viewer/tank-duel.js';
import { studyCamera, studyRig } from './viewer/tank-study-camera.js';
const close = (a, b, epsilon = 1e-8) => assert.ok(
  a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) < epsilon), a + ' vs ' + b);
const rad = Math.PI / 180;
const hull = (x, yaw, pitch, roll, turret) => ({
  p: [x, 2, 3, x, 2, 3], yaw: [yaw, yaw], pitch: [pitch, pitch], roll: [roll, roll],
  turret: [turret, turret],
});
const fight = { dt: 1, sides: [hull(0, 0, 5, 0, 0), hull(300, 90, 0, 5, 90)], shots: [] };
const at = t => fight.sides.map((_, i) => sideAt(fight, i, t));
"""


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class TankStudyCameraTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Resolve the browser's bare 'three' import against the same vendored
        # build even in a fresh checkout without node_modules.
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.work = Path(tmp.name)
        (cls.work / "package.json").write_text('{"type":"module"}')
        (cls.work / "viewer").symlink_to(VIEWER, target_is_directory=True)
        three = cls.work / "node_modules" / "three"
        three.mkdir(parents=True)
        (three / "package.json").write_text('{"type":"module","exports":"./three.module.js"}')
        (three / "three.module.js").symlink_to(VIEWER / "vendor" / "three.module.js")

    def check_js(self, script):
        result = subprocess.run(["node", "--preserve-symlinks", "--input-type=module", "-e", SETUP + script],
                                cwd=self.work, capture_output=True, text=True, timeout=30)
        self.assertEqual(0, result.returncode, result.stderr)

    def test_normal_lens_and_independent_hull_relative_headings(self):
        self.check_js(r"""
const poses = at(0);
const a = studyCamera(fight, 0, 0, poses);
const b = studyCamera(fight, 1, 0, poses);
assert.equal(a.fov, 57.3);
assert.equal(b.fov, a.fov);
assert.equal(b.recorded, false);
const c = Math.cos(5 * rad), s = Math.sin(5 * rad);
close(a.direction, [0, s, c]);  // north and uphill
close(b.direction, [0, s, -c]); // south, looking over its raised right track
close(b.up, [0, c, s]);
poses[0].live = false;
poses[1].destroyed = true;
assert.equal(studyCamera(fight, 0, 0, poses), null);
assert.equal(studyCamera(fight, 1, 0, poses), null);
""")

    def test_shots_anchor_the_gun_without_snapping_between_samples(self):
        self.check_js(r"""
const shot = { side: 0, t: 0.4, dir: [0.84, -0.022, 0.543] };
fight.shots.push(shot, { side: 0, t: 0.8, dir: [0.83, -0.026, 0.554] });
const study = { s: 0, t: shot.t, shot };
const view = t => studyCamera(fight, 0, t, at(t), study);
const fired = view(shot.t);
assert.ok(fired.recorded);
close(fired.direction, shot.dir.map(x => x / Math.hypot(...shot.dir)));
assert.equal(studyCamera(fight, 1, shot.t, at(shot.t), study).recorded, false);
for (const t of [shot.t - 1e-7, shot.t + 1e-7]) {
  const nearby = view(t);
  assert.equal(nearby.recorded, false);
  close(nearby.direction, fired.direction, 1e-6);
  close(nearby.origin, fired.origin);
}
""")

    def test_a_missing_turret_track_turns_the_short_way_between_shots(self):
        self.check_js(r"""
fight.sides[0] = hull(0, 0, 0, 0, null);
fight.shots.push({ side: 0, t: 0, dir: [0.01, 0, -1] }, { side: 0, t: 1, dir: [-0.01, 0, -1] });
const view = studyCamera(fight, 0, 0.5, at(0.5));
assert.equal(view.recorded, false);
close(view.direction, [0, 0, -1]);
""")

    def test_model_camera_and_barrel_move_with_the_turret(self):
        self.check_js(r"""
const model = new THREE.Group(), tower = new THREE.Group(), gun = new THREE.Group(), eye = new THREE.Group();
model.userData.templateKind = 'PlayerControlObject';
tower.userData = { templateKind: 'RotationalBundle',
  rig: { axes: { yaw: { free: true, input: 'c_PIMouseLookX' } } } };
gun.userData = { templateKind: 'RotationalBundle',
  rig: { axes: { pitch: { min: -20, max: 5, input: 'c_PIMouseLookY' } } } };
eye.userData.templateKind = 'Camera';
gun.position.set(0, 1.5, -1);
eye.position.set(-0.5, 0, 0);
model.add(tower);
tower.add(gun);
gun.add(eye);
const rig = studyRig(model);
fight.sides[0] = hull(0, 0, 0, 0, 90);
fight.shots.push({ side: 0, t: 0, dir: [1, 0.1, 0] });
const view = studyCamera(fight, 0, 0, at(0), null, rig);
close(view.origin, [1, 3.5, 3.5]);
const barrel = gun.getWorldDirection(new THREE.Vector3());
close(view.direction, [-barrel.x, -barrel.y, barrel.z]);
""")


if __name__ == '__main__':
    unittest.main()
