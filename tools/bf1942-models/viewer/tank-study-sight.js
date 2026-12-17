// One eye in the recorded level. Playback, shot selection and the other
// tank's pose always come from the same sample as the overhead map.
import * as THREE from 'three';
import { clone as skeletonClone } from './vendor/utils/SkeletonUtils.js';
import { Tracers, TRACER_HIT, TRACER_MISS } from './replay-tracers.js';
import { LIFT, shellAt } from './tank-duel.js';
import { studyCamera, studyRig } from './tank-study-camera.js';

// East/up/north in a fight, east/up/south in the renderer.
const world = ([x, y, z]) => new THREE.Vector3(x, y, -z);

function vehicle(source, scene) {
  if (!source) return null;
  const model = skeletonClone(source);
  model.traverse(o => { if (o.geometry?.userData?.collision) o.visible = false; });
  // Measure at rest, before the rig moves the hull into the recording.
  // Exclude hidden effects, collision geometry and projectile meshes.
  model.updateMatrixWorld(true);
  const bounds = new THREE.Box3();
  model.traverseVisible(o => {
    if (!o.isMesh) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    bounds.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld));
  });
  scene.add(model);
  return { model, rig: studyRig(model), roof: bounds.isEmpty() ? LIFT : bounds.max.y };
}

// Give a bearing relative to the gun even if the other tank is outside the
// field of view. This is position data. The terrain decides what is visible.
function bearing(camera, point) {
  const v = camera.worldToLocal(point.clone());
  const horizontal = THREE.MathUtils.radToDeg(Math.atan2(v.x, -v.z));
  const vertical = THREE.MathUtils.radToDeg(Math.atan2(v.y, Math.hypot(v.x, v.z)));
  if (Math.abs(horizontal) >= 1) return Math.round(Math.abs(horizontal)) + '° ' + (horizontal > 0 ? 'right' : 'left');
  if (Math.abs(vertical) >= 0.5) return Math.abs(vertical).toFixed(1) + '° ' + (vertical > 0 ? 'above' : 'below');
  return 'Ahead';
}

export function studySight(root, loadModel) {
  const q = selector => root.querySelector(selector);
  const box = q('.tks-st-sight'), canvas = q('canvas'), wait = q('.tks-st-sight-wait');
  const buttons = [...root.querySelectorAll('[data-pov]')], follow = q('.tks-st-follow');
  const showMarker = q('.tks-st-show-marker'), marker = q('.tks-st-marker');
  const eye = q('.tks-st-eye'), readout = q('.tks-st-bearing'), look = q('.tks-st-look');
  const camera = new THREE.PerspectiveCamera(57.3, 16 / 9, 0.1, 5000);
  let renderer, request, level, fight, names, studies, tracers, frame;
  let tanks = [], side = 0, facing = false, visible = false;

  function status(state, message = '') {
    if (box.dataset.status === state && wait.textContent === message) return;
    box.dataset.status = state;
    if (state !== 'ready') marker.hidden = true;
    wait.hidden = !message;
    wait.textContent = message;
  }

  // A short, depth-tested streak for each round still in flight, including
  // an earlier shot if the other tank fired back before it arrived.
  function drawRounds(t) {
    tracers.begin();
    for (const st of studies) {
      const age = t - st.t;
      if (age <= 0 || age >= st.tau || (st.hit && t >= st.hit.t)) continue;
      tracers.flight((elapsed, out) => {
        const [x, y, z] = shellAt(st.shot, elapsed);
        return out.set(x, y, -z);
      }, st.tau, age, st.hit ? TRACER_HIT : TRACER_MISS, { trail: 0 });
    }
    tracers.end();
  }

  function drawMarker(tank) {
    marker.hidden = true;
    if (!showMarker.checked || !tank?.model.visible) return;
    const roof = tank.model.localToWorld(new THREE.Vector3(0, tank.roof, 0));
    const p = roof.clone().project(camera);
    if (Math.abs(p.x) > 1 || Math.abs(p.y) > 1 || Math.abs(p.z) > 1) return;
    const fog = level.scene.fog;
    if (fog && camera.position.distanceTo(roof) >= fog.far) return;
    if (!level.clearSight(camera.position, roof)) return;
    marker.style.left = `${(1 + p.x) * 50}%`;
    marker.style.top = `${(1 - p.y) * 50}%`;
    marker.hidden = false;
  }

  function render() {
    if (!visible || !level || !frame) return;
    const { poses, t, shot } = frame;
    const other = 1 - side;
    const views = poses.map((pose, i) => {
      const tank = tanks[i];
      if (tank) tank.model.visible = i !== side && pose.live && !pose.destroyed;
      return studyCamera(fight, i, t, poses, shot, tank?.rig);
    });
    const view = views[side];
    if (!view || poses[side].destroyed) {
      const reason = poses[side].destroyed ? 'was destroyed' : 'is missing from the recording';
      status('unavailable', `The ${names[side]} ${reason} at this time.`);
      return;
    }
    const target = world(poses[other].pos);
    target.y += LIFT;
    camera.position.copy(world(view.origin));
    camera.up.copy(world(view.up));
    camera.fov = view.fov;
    camera.updateProjectionMatrix();
    camera.lookAt(camera.position.clone().add(world(view.direction)));

    const canLook = poses[other].live && !poses[other].destroyed && !!tanks[other];
    if (!canLook) facing = false;
    look.hidden = !canLook;
    look.textContent = facing ? 'Back to gun' : 'Look at opponent';
    const mode = facing ? 'Facing opponent' : view.recorded ? 'Recorded aim' : 'Estimated aim';
    eye.textContent = `${names[side]} · ${mode}`;
    canvas.setAttribute('aria-label', eye.textContent);
    let info;
    if (poses[other].destroyed) info = 'Destroyed';
    else if (!poses[other].live) info = 'Position unknown';
    else if (!tanks[other]) info = 'Model unavailable';
    else {
      const range = Math.round(camera.position.distanceTo(target));
      info = `${range} m` + (facing ? '' : ` · ${bearing(camera, target)}`);
    }
    readout.textContent = `${names[other]} · ${info}`;
    box.classList.toggle('is-facing', facing);
    if (facing) camera.lookAt(target);
    camera.updateMatrixWorld();
    drawRounds(t);
    level.update(camera, t);
    renderer.render(level.scene, camera);
    drawMarker(tanks[other]);
    status('ready');
  }

  function refresh() {
    if (!fight || !frame) return;
    if (follow.checked) side = frame.shot?.s ?? studies[0]?.s ?? 0;
    buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === side)));
    if (!visible) return;
    if (!request) {
      request = new AbortController();
      load(request.signal);
    } else if (level) {
      try { render(); } catch (error) { failed(error); }
    }
  }

  async function load(signal) {
    try {
      // Remaster supplies a WebGPU renderer. Reuse the canvas and its
      // renderer for the lifetime of the school, even across recordings.
      const options = { canvas, antialias: true };
      renderer ??= globalThis.bfRemasterHooks?.sideRenderer?.(options) ?? new THREE.WebGLRenderer(options);
      renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, 1.5));
      renderer.setSize(960, 540, false);
      const mod = fight.row?.mod || fight.meta?.mod;
      const recording = fight;
      const [loaded, models] = await Promise.all([
        import('./tank-study-level.js').then(m => m.loadStudyLevel(recording, renderer, signal)),
        Promise.all(fight.sides.map(s => loadModel(s.tmpl, mod))),
      ]);
      if (signal.aborted) { loaded?.dispose(); return; }
      if (!loaded) {
        status('unavailable', 'The 3D map is unavailable for this fight.');
        return;
      }
      level = loaded;
      tracers = new Tracers(studies.length);
      level.scene.add(tracers.group);
      tanks = models.map(model => vehicle(model, level.scene));
      render();
    } catch (error) {
      if (!signal.aborted) failed(error);
    }
  }

  function releaseScene() {
    for (const tank of tanks) {
      // The model cache owns the shared meshes, materials and textures.
      tank?.model.removeFromParent();
      tank?.model.traverse(o => o.skeleton?.dispose());
    }
    tanks = [];
    tracers?.dispose();
    level?.dispose();
    tracers = level = null;
  }

  // A failed render must not break the shared clock or the overhead map.
  function failed(error) {
    console.warn('[tank study] sight unavailable', error);
    releaseScene();
    status('unavailable', 'This browser could not draw the gunner’s view.');
  }

  buttons.forEach((button, i) => button.addEventListener('click', () => {
    follow.checked = false;
    side = i;
    facing = false;
    refresh();
  }));
  follow.addEventListener('change', () => { facing = false; refresh(); });
  showMarker.addEventListener('change', refresh);
  look.addEventListener('click', () => { facing = !facing; refresh(); });

  // Avoid loading a full level for readers who stay on the fight map.
  const observer = new IntersectionObserver(entries => {
    visible = entries.at(-1).isIntersecting;
    if (visible) refresh();
  }, { rootMargin: '120px 0px' });

  return {
    open(recording, labels, shots) {
      studies = shots;
      fight = recording;
      names = labels;
      follow.checked = true;
      facing = false;
      buttons.forEach((button, i) => { button.textContent = names[i]; });
      status('loading', 'Loading the battlefield…');
      observer.observe(box);
    },
    draw(poses, t, shot) {
      frame = { poses, t, shot };
      refresh();
    },
    close() {
      observer.disconnect();
      visible = false;
      request?.abort();
      releaseScene();
      request = frame = fight = studies = null;
    },
  };
}
