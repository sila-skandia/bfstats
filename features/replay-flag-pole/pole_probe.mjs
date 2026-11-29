// Run from the repo root: node features/replay-flag-pole/pole_probe.mjs <base url> <tag>
// with the recording at <viewer>/replays/h.ndjson (5txd9vj8ap). Frames go to $OUT (default: cwd).
import { chromium } from '../../ui/node_modules/playwright/index.mjs';
import { GPU_ARGS } from '../../tools/bf1942-models/gpu_args.mjs';
const OUT = process.env.OUT || '.';
const [BASE, TAG] = process.argv.slice(2);
const browser = await chromium.launch({ args: GPU_ARGS });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('pageerror', e => console.log('pageerror', e.message));
page.on('console', m => { if (m.type() === 'error' && !/404|Failed to load|ERR_CONN/.test(m.text())) console.log('console', m.text().slice(0, 200)); });
await page.goto(`${BASE}/map.html?mod=xpack2&map=Hellendoorn&replay=replays/h.ndjson&shots&mute`, { waitUntil: 'load', timeout: 600000 });
await page.waitForFunction(() => window.replay?.statusLine, null, { timeout: 600000, polling: 500 });
const name = await page.evaluate(() => { const r = window.replay; r.playing = false;
  const by = r.captureByName?.byName; return null; });
const pole = await page.evaluate(() => {
  const flags = window.__captureRings ? null : null;
  const sc = window.__scene; let hit = null;
  sc.traverse(o => { if (!hit && o.userData?.kind === 'flagAnchor' && /hellendoorn/i.test(o.parent?.name || '')) hit = o.parent; });
  if (!hit) { const names = []; sc.traverse(o => { if (o.userData?.kind === 'flagAnchor') names.push(o.parent?.name); }); return { names }; }
  hit.updateWorldMatrix(true, false); const p = hit.getWorldPosition(new window.__THREE.Vector3());
  return { name: hit.name, p: [p.x, p.y, p.z] };
});
console.log('pole', JSON.stringify(pole));
for (const at of [105, 112.5, 116, 119.5, 125]) {
  await page.evaluate(([at, p]) => { const r = window.replay; r.playing = false; r.seek(at);
    const cam = r.camera; cam.setMode?.('free');
    cam.free.pos.set(p[0] + 14, p[1] + 5, p[2] + 14); cam.free.yaw = Math.atan2(14, 14); cam.free.pitch = -0.08; }, [at, pole.p]);
  await page.waitForTimeout(2500);
  await page.evaluate(([p]) => { const cam = window.replay.camera; cam.free.pos.set(p[0] + 14, p[1] + 5, p[2] + 14); cam.free.yaw = Math.atan2(14, 14); cam.free.pitch = -0.08; }, [pole.p]);
  await page.waitForTimeout(800);
  const st = await page.evaluate(() => ({ t: +window.replay.time.toFixed(2), slide: window.__flagPoleSlide?.state?.() ?? 'no hook', mode: window.replay.camera.mode }));
  console.log(at, JSON.stringify(st));
  await page.screenshot({ path: `${OUT}/pole_${TAG}_${at}.png` });
}
await browser.close();
