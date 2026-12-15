// From the repo root, with the Hellendoorn recording in the viewer's replays/:
// OUT=/tmp node features/replay-flag-pole/pole_probe.mjs http://localhost:5273 [webgl|remaster]
import assert from 'node:assert/strict';
import { chromium } from '../../ui/node_modules/playwright/index.mjs';
import { GPU_ARGS } from '../../tools/bf1942-models/gpu_args.mjs';

const OUT = process.env.OUT || '.';
const [base, tag = 'webgl'] = process.argv.slice(2);
const remaster = tag === 'remaster';
const browser = await chromium.launch({ args: GPU_ARGS });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.on('pageerror', e => console.error(e.message));
  const recording = 'replays/hellendoorn-5txd9vj8ap.ndjson';
  await page.goto(`${base}/map.html?mod=xpack2&map=Hellendoorn&replay=${recording}&shots&mute&remaster=${+remaster}`);
  await page.waitForFunction(() => window.replay?.statusLine, null, { timeout: 120000 });
  assert.equal(await page.evaluate(() => !!window.__renderer.isWebGPURenderer), remaster);

  // A cancelled take, a neutral point taken, then a held point lost and retaken.
  for (const [name, at, team, label] of [
    ['Hellendoorn', 96, 0, '9s'],
    ['Hellendoorn', 105, 0, null],
    ['Hellendoorn', 112.5, 0, '9s'],
    ['Hellendoorn', 116, 0, '5s'],
    ['Hellendoorn', 119.5, 0, '2s'],
    ['Hellendoorn', 125, 1, null],
    ['AxisBase', 659.5, 1, '5s'],
    ['AxisBase', 669.5, 0, '5s'],
    ['AxisBase', 675, 2, null],
  ]) {
    await page.evaluate(({ name, at }) => {
      const r = window.replay;
      r.playing = false;
      r.seek(at);
      const p = window.__scene.getObjectByName(name).getWorldPosition(new window.__THREE.Vector3());
      r.camera.setMode('free');
      const cam = r.camera.free;
      cam.pos.set(p.x + 14, p.y + 5, p.z + 14);
      cam.yaw = Math.PI / 4;
      cam.pitch = -0.08;
    }, { name, at });
    await page.waitForTimeout(1000);
    const actual = await page.evaluate(name => {
      const pole = window.__scene.getObjectByName(name);
      const anchor = pole.getObjectByProperty('name', name + '_flag');
      const teams = [];
      window.__scene.traverseVisible(o => {
        if (o.isSkinnedMesh && o.userData.point === name) teams.push(...o.userData.teams);
      });
      const timer = window.__flagPoleTimer.state().find(t => t.name === name);
      return { height: anchor.position.y, teams, label: timer?.label ?? null };
    }, name);
    console.log(name, at, actual);
    await page.screenshot({ path: `${OUT}/pole_${tag}_${at}.png` });
    assert.deepEqual(actual, { height: 8.2, teams: team ? [team] : [], label });
  }
} finally {
  await browser.close();
}
