// Full launch → collision → Range log, including rounds spent before the HUD
// gets a frame. The only stand-in is the world's collision plane.
import assert from 'node:assert/strict';

export async function checkRangeLaunches(page) {
  const result = await page.evaluate(async () => {
    const T = await import('three');
    const { GunFire } = await import('./gunfire.js');
    const { PG } = await import('./proving-ground.js');
    const { createProvingGroundPage } = await import('./proving-ground-page.js');
    const scene = new T.Scene(), camera = new T.PerspectiveCamera();
    const guns = new GunFire({ scene, camera });
    const origin = new T.Vector3(0, PG.FLOOR + 1, PG.LINE_Z);
    const dir = new T.Vector3(0, 0, -1);
    let plane = PG.LINE_Z - 5;
    guns.useLevel({
      cast(x, y, z, dx, dy, dz, max) {
        const t = (plane - z) / dz;
        if (t < 0 || t > max) return null;
        return { x, y, z: plane, t, nx: 0, ny: 0, nz: 1, owner: -1, kind: 'ground', material: 2 };
      },
    });
    guns.stampOf = group => ({ firer: group.firer });
    function makeGroup(kind) {
      const node = new T.Group();
      node.userData.fireArms = { velocity: 100, muzzles: 1, roundOfFire: 1,
        projectile: { kind, timeToLive: 2, gravity: 0, damage: {} } };
      const muzzle = new T.Object3D();
      muzzle.userData.muzzle = true;
      node.add(muzzle);
      if (kind === 'shell') {
        const mesh = new T.Mesh();
        mesh.userData.projectileMesh = true;
        node.add(mesh);
      }
      const [group] = guns.collect(node, { replace: false, speedScale: 1, roundLifetime: 'data',
        aimRay: () => ({ origin, dir }) });
      group.firer = 'local';
      return group;
    }
    const bullet = makeGroup('bullet'), shell = makeGroup('shell');
    const hud = createProvingGroundPage({
      scene, camera, guns, localId: 'local', stage: document.createElement('div'),
      level: { extras: { provingGround: {} } }, handGroup: () => null,
      isLocalGroup: group => group.firer === 'local',
    });
    hud.frame(0);
    guns.fireShot(bullet);
    guns.fireShot(shell);
    bullet.firer = 'bot'; // the player left this seat with a round still flying
    guns.fireShot(bullet);
    bullet.firer = 'local'; // a bot's airborne round must stay the bot's
    shell.firer = 'bot';
    guns.advance(0.1);
    hud.frame(0.1);
    const first = hud.state.traces.map(t => t.result?.time);
    hud.clearTraces();

    // A regular game contact beyond the plywood must not finish the next
    // shot from that group, even when its path is close by.
    origin.x = PG.SILHOUETTE_X;
    plane = PG.LINE_Z - 35;
    guns.fireShot(bullet);
    guns.advance(0.3);
    hud.frame(0.3);
    origin.x += 2;
    guns.fireShot(bullet);
    guns.advance(0.1);
    hud.frame(0.1);
    const overlap = hud.state.traces.map(t => t.done);
    guns.advance(0.3);
    hud.frame(0.3);
    const ranges = hud.state.traces.map(t => t.result?.flew);
    hud.clearTraces();
    origin.set(PG.SILHOUETTE_X, PG.FLOOR + 1, PG.LINE_Z - 45);
    plane = PG.LINE_Z - 53;
    guns.fireShot(bullet);
    guns.advance(0.1);
    hud.frame(0.1);
    const silhouette = hud.state.traces.map(t => t.result?.hit?.silhouette);
    hud.clearTraces();

    // The bounded path history must not drop a still-flying round.
    origin.x = 0;
    for (let i = 0; i < 25; i++) guns.fireShot(bullet);
    guns.advance(0.04);
    hud.frame(0.04);
    guns.advance(0.06);
    hud.frame(0.06);
    return { first, overlap, ranges, silhouette, burst: hud.state.log.length };
  });
  assert.deepEqual(result.first, [0.05, 0.05], 'first-frame hits of both kinds use launch ownership and contact time');
  assert.deepEqual(result.overlap, [false, true], 'the plywood round cannot take the next trace');
  assert.deepEqual(result.ranges, [35, 25], 'each round reports exactly once');
  assert.deepEqual(result.silhouette, [true], 'the final step still tests the plywood');
  assert.equal(result.burst, 25, 'all contacts in a burst reach the log');
  console.log('ok live launches, seat changes and overlapping Range shots');
}
