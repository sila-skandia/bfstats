// A stationary hit preview must finish drawing without waiting for a game frame.
// node tests/proving_hit_previews_browser.mjs
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../ui/node_modules/playwright/index.mjs';

const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('http://range.test/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: `
      <!doctype html><script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>
      <canvas style="width:340px;height:210px"></canvas>` });
    return route.fulfill({ path: fileURLToPath(new URL('../viewer' + pathname, import.meta.url)) });
  });
  await page.goto('http://range.test/');
  const result = await page.evaluate(async () => {
    const T = await import('three');
    const { captureAppearance, createHitView } = await import('./proving-hit-view.js');
    const { createReleaser } = await import('./texture-budget.js');
    const canvas = document.querySelector('canvas');
    const picture = document.createElement('canvas');
    picture.width = picture.height = 32;
    const paint = picture.getContext('2d');
    paint.fillStyle = '#1122ff';
    paint.fillRect(0, 0, 32, 32);
    const blob = await new Promise(done => picture.toBlob(done));
    const bitmap = await createImageBitmap(picture);
    const map = new T.Texture(bitmap);
    map.needsUpdate = true;
    const refill = Promise.withResolvers();
    const budget = createReleaser({ undrawnMs: 0, fetcher: () => refill.promise });
    const record = budget.track(map.source, bitmap, { url: 'http://range.test/skin.png', n: 0 });
    budget.sweep();

    // Use real WebGL uploads and delay the first render like the WebGPU side view.
    const ready = Promise.withResolvers();
    let gl, started = false;
    window.bfRemasterHooks = { sideRenderer(options) {
      const renderer = new T.WebGLRenderer({ ...options, preserveDrawingBuffer: true });
      gl = renderer.getContext();
      budget.guard(gl);
      const render = renderer.render.bind(renderer);
      renderer.whenReady = ready.promise.then(() => { started = true; });
      renderer.render = (...args) => { if (started) render(...args); };
      return renderer;
    } };
    const rig = new T.Group(), bone = new T.Bone(), geometry = new T.BoxGeometry(1, 2, 1);
    const n = geometry.attributes.position.count;
    geometry.setAttribute('skinIndex', new T.Uint16BufferAttribute(new Uint16Array(n * 4), 4));
    geometry.setAttribute('skinWeight', new T.Float32BufferAttribute(Array.from({ length: n * 4 }, (_, i) => +(i % 4 === 0)), 4));
    const mesh = new T.SkinnedMesh(geometry, new T.MeshBasicMaterial({ map }));
    rig.visible = false;
    rig.add(bone, mesh);
    mesh.bind(new T.Skeleton([bone]));
    bone.position.y = 1;
    const view = createHitView(canvas);
    const hit = { point: [0, 1, 0.5] };
    const shape = view.snapshot(null, hit, null, null, captureAppearance(rig));
    bone.position.y = 7;
    rig.updateMatrixWorld(true);
    view.present(shape);
    const frame = () => new Promise(done => requestAnimationFrame(done));
    await frame();
    await frame();  // Let the initial ResizeObserver settle before either async job.
    ready.resolve();
    await frame();
    if (!record.refill) throw new Error('The preview never drew after the renderer became ready');
    refill.resolve(new Response(blob));
    await record.refill;
    await frame();
    // The usual pixels() probe calls draw(), hiding missed repaints.
    const pixels = new Uint8Array(canvas.width * canvas.height * 4);
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    let blue = 0, red = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 2] > pixels[i] * 2) blue++;
      if (pixels[i] > pixels[i + 2] * 2) red++;
    }
    const centre = view.pixels().centre;
    geometry.userData = { collision: true, defenseMaterial: 51 };
    const empty = view.snapshot(rig, hit, null, () => ({ color: 0xff0000 }), captureAppearance(rig));
    return { blue, red, centre, missing: !view.present(empty) && canvas.hidden };
  });
  assert.ok(result.blue > 1000, 'the preview repainted the actual skin after the deferred upload');
  assert.ok(result.red > 4, 'the compact hit marker remains visible');
  assert.equal(result.centre[1], 1, 'the compact model uses the captured pose');
  assert.ok(result.missing, 'collision meshes alone never substitute for a missing model');
  assert.deepEqual(errors, []);
  console.log('ok compact hit previews, captured pose, delayed renderer and deferred textures');
} finally {
  await browser.close();
}
