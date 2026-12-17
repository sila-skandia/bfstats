// The Range's hit diagrams. Only copies in the side scene move, including
// when a player separates the parts or revisits a shot on a moving vehicle.
import * as THREE from 'three';

const UP = new THREE.Vector3(0, 1, 0);
const RED = '#ff7059';

export function bodyRegion(bone) {
  const key = String(bone ?? '').replace(/_/g, ' ').replace(/^bip01\s+/i, '').toLowerCase();
  if (!key) return 'body';
  if (key === 'spine2') return 'chest';
  return key.replace(/^l /, 'left ').replace(/^r /, 'right ');
}

// Capsule contacts name a region, not a pixel on a rendered skin.
export function bodyDiagram(region) {
  const fills = name => region === name ? RED : '#437463';
  const limb = (side, flip) => `<g transform="translate(${flip ? 100 : 0} 0) scale(${flip ? -1 : 1} 1)">
    <path fill="${fills(side + ' forearm')}" d="M29 34L17 41 6 91 18 94 29 63Z"/>
    <path fill="${fills(side + ' calf')}" d="M30 92H49L43 159H28Z"/>
    <path fill="${fills(side + ' foot')}" d="M28 162H43V176H17V171Z"/>
  </g>`;
  return `<svg viewBox="0 0 100 180" aria-hidden="true" stroke="#a9d7ca" stroke-width="1.5">
    <circle fill="${fills('head')}" cx="50" cy="16" r="13"/>
    <path fill="${fills('chest')}" d="M32 34H68L73 54 69 89H31L27 54Z"/>
    ${limb('right', false)}${limb('left', true)}
  </svg>`;
}

export function targetDiagram(x, y) {
  // Same 128 by 330 drawing and ring centre as proving-targets.js.
  return `<svg viewBox="-10 -10 148 350" aria-hidden="true" fill="#b89a62">
    <circle cx="64" cy="42" r="30"/><path d="M14 118Q64 70 114 118L118 330H10Z"/>
    ${[14, 30, 46].map(r => `<circle cx="64" cy="185" r="${r}" stroke="#453616" stroke-width="3" fill="none"/>`).join('')}
    <circle cx="${x * 128}" cy="${y * 330}" r="8" fill="#fa3522" stroke="white" stroke-width="3"/>
  </svg>`;
}

/** Launch elevation above horizontal, and incidence measured from the
 *  surface normal. The game's damage multiplier isn't an angle in degrees. */
export function shotAngles(aim, travel, normal) {
  const deg = THREE.MathUtils.radToDeg;
  const launch = aim?.lengthSq() > 0 ? deg(Math.atan2(aim.y, Math.hypot(aim.x, aim.z))) : null;
  const n = normal && new THREE.Vector3(...normal);
  const impact = travel?.lengthSq() > 0 && n?.lengthSq() > 0
    ? deg(Math.acos(Math.min(1, Math.abs(n.normalize().dot(travel.clone().normalize()))))) : null;
  return { launch, impact };
}

// Keep just the transforms and render inputs. A bot may already be a corpse
// or wearing another kit by the time the player clicks on an earlier hit.
// Don't clone the live Object3D tree: it has simulation objects in userData.
export function captureAppearance(root) {
  if (!root) return null;
  root.updateWorldMatrix(true, true);
  const inv = root.matrixWorld.clone().invert();
  const parts = [];
  const skins = new Map();
  function visit(source) {
    const data = source.userData;
    if (data?.cockpitInterior || data?.pgZone || data?.effect || data?.projectileMesh) return;
    // First person hides the local soldier's root and may hide the exterior
    // under a cockpit swap. The inspection always shows the exterior.
    if (!source.visible && source !== root && !source.parent?.children.some(c => c.userData?.cockpitInterior)) return;
    if (source.isMesh && !source.geometry.userData?.collision && source.material?.visible !== false) {
      const matrix = new THREE.Matrix4().multiplyMatrices(inv, source.matrixWorld);
      const skeleton = source.skeleton;
      if (skeleton && !skins.has(skeleton)) {
        skins.set(skeleton, {
          bones: skeleton.bones.map(b => new THREE.Matrix4().multiplyMatrices(inv, b.matrixWorld)),
          inverses: skeleton.boneInverses,
        });
      }
      parts.push({ matrix, geometry: source.geometry, material: source.material,
                   skin: skins.get(skeleton), bind: source.bindMatrix?.clone() });
    }
    for (const child of source.children) visit(child);
  }
  visit(root);
  return parts.length ? { inv, parts } : null;
}

// The geometry and maps are the level's. Only the side scene's materials,
// bone palettes and transforms belong to this view.
function buildAppearance(appearance, point, dir) {
  const group = new THREE.Group();
  const materials = new Map();
  const skeletons = new Map();
  function paint(source) {
    if (Array.isArray(source)) return source.map(paint);
    if (!materials.has(source)) {
      materials.set(source, new THREE.MeshPhongMaterial({
        color: source.color ?? 0xffffff, map: source.map ?? null, alphaMap: source.alphaMap ?? null,
        alphaTest: source.alphaTest, opacity: source.opacity, transparent: source.transparent,
        vertexColors: source.vertexColors, side: source.side, shininess: 7, specular: 0x151515,
      }));
    }
    return materials.get(source);
  }
  const bounds = new THREE.Box3();
  const parts = appearance.parts.map(({ matrix, geometry, material, skin, bind }) => {
    const mesh = skin ? new THREE.SkinnedMesh(geometry, paint(material)) : new THREE.Mesh(geometry, paint(material));
    matrix.decompose(mesh.position, mesh.quaternion, mesh.scale);
    if (skin) {
      if (!skeletons.has(skin)) {
        const bones = skin.bones.map(transform => {
          const bone = new THREE.Bone();
          bone.matrixWorld.copy(transform);
          return bone;
        });
        skeletons.set(skin, new THREE.Skeleton(bones, skin.inverses));
      }
      mesh.bind(skeletons.get(skin), bind);
    }
    group.add(mesh);
    mesh.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(mesh, true);
    bounds.union(box);
    return { mesh, position: mesh.position.clone(), centre: box.getCenter(new THREE.Vector3()), box };
  });
  // The painted surface and the collision surface can differ. Attach the
  // marker to the nearest painted piece as the pieces move apart.
  const { center: centre, radius } = bounds.getBoundingSphere(new THREE.Sphere());
  const ray = dir && new THREE.Raycaster(point.clone().addScaledVector(dir, -radius), dir, 0, radius * 2);
  const contacts = ray?.intersectObjects(group.children, false) ?? [];
  const struck = contacts.sort((a, b) => a.point.distanceToSquared(point) - b.point.distanceToSquared(point))[0]?.object
    ?? parts.reduce((a, b) => a.box.distanceToPoint(point) <= b.box.distanceToPoint(point) ? a : b).mesh;
  return { group, parts, centre, radius: Math.max(radius, 0.1), struck,
    dispose() {
      group.removeFromParent();
      materials.forEach(m => m.dispose());
      skeletons.forEach(s => s.dispose());
    },
  };
}

// Fit the pose as seen from the contact direction. A bounding sphere can
// leave a crouching or prone soldier tiny when a pack or limb projects
// towards the camera. Measure once so dragging never changes the zoom.
function poseFit(model, orbit, fov) {
  const eye = new THREE.Vector3().setFromSpherical(orbit).normalize();
  const right = new THREE.Vector3().crossVectors(UP, eye).normalize();
  const up = new THREE.Vector3().crossVectors(eye, right);
  const scale = 1.15 / Math.tan(THREE.MathUtils.degToRad(fov / 2));
  const v = new THREE.Vector3();
  let x = 0, y = 0;
  for (const { mesh } of model.parts) {
    for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
      mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld).sub(model.centre);
      const depth = v.dot(eye);
      x = Math.max(x, Math.abs(v.dot(right)) * scale + depth);
      y = Math.max(y, Math.abs(v.dot(up)) * scale + depth);
    }
  }
  return { x, y };
}

function collisionModel(vehicle) {
  const group = new THREE.Group();
  const parts = [];
  vehicle?.traverse(source => {
    if (!source.isMesh || !source.geometry?.userData?.collision) return;
    const geometry = source.geometry.clone();
    geometry.userData = {};
    if (!geometry.attributes.normal) geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshPhongMaterial({
      shininess: 18, transparent: true, side: THREE.DoubleSide,
    }));
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 20),
      new THREE.LineBasicMaterial({ color: 0xc9ffe2, transparent: true, opacity: 0.45 }));
    mesh.add(edges);
    group.add(mesh);
    parts.push({ source, mesh, edges, defense: source.geometry.userData.defenseMaterial ?? 0 });
  });
  const marker = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12),
    new THREE.MeshBasicMaterial({ color: 0xff3525, depthTest: false, transparent: true }));
  const rim = new THREE.Mesh(marker.geometry,
    new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true }));
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
    new THREE.LineBasicMaterial({ color: 0xff7059, depthTest: false, transparent: true }));
  line.renderOrder = 4;
  rim.renderOrder = 5;
  marker.renderOrder = 6;
  group.add(marker, rim, line);
  return { group, parts, marker, rim, line };
}

export function createHitView(canvas) {
  const models = new WeakMap();
  const plain = collisionModel(null);
  let gl = null;
  let live = null;
  const orbit = new THREE.Spherical();
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');

  // Store the pose, material prices and contact at the instant of the hit.
  // Geometry is shared between the log entries for the same vehicle.
  function snapshot(vehicle, record, incoming, price, appearance) {
    if (!record?.point || (!vehicle && !appearance)) return null;
    if (vehicle && !models.has(vehicle)) models.set(vehicle, collisionModel(vehicle));
    const model = vehicle ? models.get(vehicle) : plain;
    if (!model.parts.length && !appearance) return null;
    const inv = appearance?.inv ?? vehicle.matrixWorld.clone().invert();
    const point = new THREE.Vector3(...record.point).applyMatrix4(inv);
    const dir = incoming?.lengthSq() ? incoming.clone().transformDirection(inv) : null;
    const bounds = new THREE.Box3();
    const regions = new Map();
    let nearest = Infinity, struck = -1;
    const pose = model.parts.map(({ mesh, source, defense }, i) => {
      const matrix = new THREE.Matrix4().multiplyMatrices(inv, source.matrixWorld);
      const box = mesh.geometry.boundingBox.clone().applyMatrix4(matrix);
      bounds.union(box);
      if (!regions.has(defense)) regions.set(defense, price(defense));
      if (defense === record.material) {
        const d = box.distanceToPoint(point);
        if (d < nearest) { struck = i; nearest = d; }
      }
      return { matrix, centre: box.getCenter(new THREE.Vector3()) };
    });
    const { center: centre, radius } = bounds.getBoundingSphere(new THREE.Sphere());
    model.radius = radius;
    const view = dir ? dir.clone().negate() : new THREE.Vector3(0, 0, 1);
    view.y += vehicle ? 0.38 : 0.08;
    return { model, pose, point, dir, appearance, centre, radius: Math.max(0.1, radius), view,
             regions, struck, material: record.material };
  }

  function init() {
    // The remaster's three build provides its own WebGPU side renderer.
    const options = { canvas, alpha: true, antialias: true, powerPreference: 'low-power' };
    let renderer;
    try {
      renderer = globalThis.bfRemasterHooks?.sideRenderer?.(options) ?? new THREE.WebGLRenderer(options);
    } catch { return null; }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x000000, 0);
    const scene = new THREE.Scene();
    const key = new THREE.DirectionalLight(0xffffff, 2.6);
    scene.add(new THREE.HemisphereLight(0xeafff3, 0x33423a, 2.4), key);
    const camera = new THREE.PerspectiveCamera(32, 1, 0.01, 500);
    return { renderer, scene, camera, key };
  }

  function present(shape, expanded = false) {
    if (live) { live.painted?.dispose(); gl.scene.remove(live.shape.model.group); }
    live = null;
    if (!shape || !(expanded ? shape.appearance : shape.pose.length) || !(gl ??= init())) {
      canvas.hidden = true;
      return false;
    }
    canvas.hidden = false;
    gl.scene.add(shape.model.group);
    gl.key.target = shape.model.group;
    const painted = expanded ? buildAppearance(shape.appearance, shape.point, shape.dir) : null;
    if (painted) gl.scene.add(painted.group);
    live = { shape, expanded, painted, age: 0, spread: 0, focus: null, zoom: 1, armour: false };
    orbit.setFromVector3(shape.view);
    // A slightly oblique view keeps the path visible even on a level shot.
    orbit.theta += 0.32;
    if (painted && shape.appearance.parts.some(part => part.skin)) {
      live.fit = poseFit(painted, orbit.makeSafe(), gl.camera.fov);
    }
    arrange();
    return true;
  }

  function arrange() {
    const { shape, spread, focus, painted, armour } = live;
    const { model, centre, pose, point, dir, struck, regions } = shape;
    const radius = painted?.radius ?? shape.radius;
    const { marker, rim, line } = model;
    marker.position.copy(point);
    if (painted) {
      for (const { mesh, position, centre: middle } of painted.parts) {
        const offset = middle.clone().sub(painted.centre).multiplyScalar(spread);
        mesh.position.copy(position).add(offset);
        if (mesh === painted.struck) marker.position.add(offset);
      }
    }
    model.parts.forEach(({ mesh, defense, edges }, i) => {
      mesh.visible = !painted || (armour && (focus == null || defense === focus));
      if (!mesh.visible) return;
      const offset = pose[i].centre.clone().sub(centre).multiplyScalar(spread);
      pose[i].matrix.decompose(mesh.position, mesh.quaternion, mesh.scale);
      mesh.position.add(offset);
      if (!painted && i === struck) marker.position.add(offset);
      const mat = mesh.material;
      mat.color.setHex(regions.get(defense).color);
      mat.emissive.setHex(i === struck ? 0xb3281c : 0x000000);
      mat.opacity = painted ? (focus == null ? 0.33 : 0.68) : i === struck ? 1 : 0.84;
      mat.depthTest = mat.depthWrite = !painted;
      edges.material.depthTest = !painted;
      mesh.renderOrder = 2;
      edges.renderOrder = 3;
    });
    rim.position.copy(marker.position);
    line.visible = !!dir;
    if (dir) {
      const from = marker.position.clone().addScaledVector(dir, -radius * 0.9);
      line.geometry.setFromPoints([from, marker.position]);
      line.geometry.computeBoundingSphere();
    }
    draw();
  }

  function draw(dt = 0) {
    if (!live || canvas.hidden) return;
    const { shape, expanded, spread, zoom } = live;
    const { model } = shape;
    const { centre, radius } = live.painted ?? shape;
    const { renderer, camera, scene, key } = gl;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    if (gl.width !== width || gl.height !== height) {
      gl.width = width;
      gl.height = height;
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    }
    live.age += dt;
    const swing = expanded || reduced.matches ? 0 : Math.sin(live.age * 0.7) * 0.35;
    const scale = (1 + spread * 0.78) / zoom;
    const distance = scale * (live.fit
      ? Math.max(live.fit.x / camera.aspect, live.fit.y, radius * 2.2)
      : radius * (shape.pose.length ? 3.2 : 3.8) / Math.min(1, camera.aspect));
    camera.position.setFromSpherical(orbit.makeSafe()).normalize().applyAxisAngle(UP, swing)
      .multiplyScalar(distance).add(centre);
    camera.lookAt(centre);
    key.position.copy(camera.position).addScaledVector(UP, radius);
    const size = radius * scale * (expanded ? 0.025 : 0.04);
    model.marker.scale.setScalar(size);
    model.rim.scale.setScalar(size * 1.4);
    renderer.render(scene, camera);
  }

  let drag;
  canvas.addEventListener('pointerdown', e => {
    if (!live?.expanded) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, id: e.pointerId };
  });
  canvas.addEventListener('pointermove', e => {
    if (!live?.expanded || drag?.id !== e.pointerId) return;
    orbit.theta -= (e.clientX - drag.x) * 0.012;
    orbit.phi -= (e.clientY - drag.y) * 0.012;
    drag.x = e.clientX;
    drag.y = e.clientY;
    draw();
  });
  canvas.addEventListener('lostpointercapture', () => { drag = null; });
  new ResizeObserver(() => draw()).observe(canvas);

  /** Test probe for the WebGL card's actual draw. */
  function pixels() {
    if (!live || !gl.renderer.getContext) return null;
    draw();
    const ctx = gl.renderer.getContext();
    const w = ctx.drawingBufferWidth, h = ctx.drawingBufferHeight;
    const px = new Uint8Array(w * h * 4);
    ctx.readPixels(0, 0, w, h, ctx.RGBA, ctx.UNSIGNED_BYTE, px);
    let lit = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i] > 0) lit++;
    const { model } = live.shape;
    const { centre, radius } = live.painted ?? live.shape;
    return { width: w, height: h, lit, parts: live.painted?.parts.length ?? model.parts.length, radius,
             centre: centre.toArray(), camera: gl.camera.position.toArray() };
  }
  return { snapshot, present, draw, pixels, radiusOf: node => models.get(node)?.radius,
    change(settings) { if (live) { Object.assign(live, settings); arrange(); } },
  };
}
