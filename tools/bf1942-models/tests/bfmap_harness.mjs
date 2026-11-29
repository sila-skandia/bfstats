// Drives `viewer/bfmap.js` outside a browser and prints one JSON blob.
//
// Same shape as the other harnesses here: `tests/test_bfmap.py` copies the
// viewer module in under its own name, so the file under test is the file the
// page loads, byte for byte. The module imports nothing.

import { CROP_BASE, ZOOM_EASE_RATE, ZOOM_LEVELS, ZOOM_SNAP, mapCentre,
          stepZoomLevel, zoomTarget, easeZoom, crop, minimapSpan,
          wrapAngle, displayRotation, minimapWindow, minimapCentre, pinPlayerMarker,
          MINIMAP_BOUNDS, rotateAbout, coverRect, surfacePoint, surfaceArtMatrix,
          BfMap, mapRect, OPEN_EASE_RATE } from './bfmap.js';

const results = {};

results.constants = {
  cropBase: CROP_BASE,
  zoomEaseRate: ZOOM_EASE_RATE,
  zoomLevels: ZOOM_LEVELS,
  zoomSnap: ZOOM_SNAP,
};

// --- the zoom counter ------------------------------------------------------

results.step = {
  // N wraps 0 -> 1 -> 2 -> 0, three levels.
  from0: stepZoomLevel(0),
  from1: stepZoomLevel(1),
  from2: stepZoomLevel(2),
  wrap: [stepZoomLevel(0), stepZoomLevel(1), stepZoomLevel(2), stepZoomLevel(0)],
};

results.target = {
  // +0x48 = level + 0.5.
  l0: zoomTarget(0),
  l1: zoomTarget(1),
  l2: zoomTarget(2),
};

// --- the +0x44 ease --------------------------------------------------------

// A pure exponential: after one frame of dt it has closed (1 - e^(-rate*dt))
// of the gap. Pin the shape and the rate.
results.ease = {
  oneFrame: easeZoom(0, 1, 1 / 60),
  // rate 6: the time constant is 1/6 s; after 1 s it is 1 - e^-6 of the way.
  afterOneSecond: easeZoom(0, 1, 1, 6),
  // A whole second in 60th-second steps reaches the same place (the ease is
  // frame-rate independent in the limit).
  stepped: (() => { let x = 0; for (let i = 0; i < 60; i++) x = easeZoom(x, 1, 1 / 60); return x; })(),
  // A non-positive or junk dt holds the value.
  zeroDt: easeZoom(0.3, 1, 0),
  negDt: easeZoom(0.3, 1, -5),
  nanDt: easeZoom(0.3, 1, NaN),
};

// --- the crop --------------------------------------------------------------

results.crop = {
  // z = 0 (closed), steady state at each level: pow(2.3, level + 0.5).
  closedL0: crop(0, 0.5),
  closedL1: crop(0, 1.5),
  closedL2: crop(0, 2.5),
  // The ratio between adjacent levels is the base itself.
  ratio01: crop(0, 1.5) / crop(0, 0.5),
  ratio12: crop(0, 2.5) / crop(0, 1.5),
  // z = 1 (open) crops by 1 whatever the level: the whole map.
  openL0: crop(1, 0.5),
  openL2: crop(1, 2.5),
  // Mid-transition (z = 0.5) at level 0.
  halfL0: crop(0.5, 0.5),
};

// --- the span (closed widget) ---------------------------------------------

results.span = {
  // The widget's width covers 1 / crop of the whole map texture.
  l0: minimapSpan(0.5),
  l1: minimapSpan(1.5),
  l2: minimapSpan(2.5),
  ratio01: minimapSpan(0.5) / minimapSpan(1.5),
  ratio12: minimapSpan(1.5) / minimapSpan(2.5),
  // Open (z = 1) it is the whole map whatever the level.
  openL0: minimapSpan(0.5, 1),
  openL2: minimapSpan(2.5, 1),
};

results.centre = {
  // Closed: the player. Open: the middle of the map. Between: the blend.
  closed: mapCentre(0, { u: 0.2, v: 0.9 }),
  open: mapCentre(1, { u: 0.2, v: 0.9 }),
  half: mapCentre(0.5, { u: 0.2, v: 0.9 }),
};

// --- the rotation ----------------------------------------------------------

results.wrap = {
  zero: wrapAngle(0),
  pi: wrapAngle(Math.PI),
  negPi: wrapAngle(-Math.PI),
  // Just past PI folds to just past -PI (the shorter winding).
  pastPi: wrapAngle(Math.PI + 0.1),
  // Two full turns is zero.
  twoTurns: wrapAngle(4 * Math.PI),
  // A heading of 3 PI/2 is the same as -PI/2.
  threeHalf: wrapAngle(3 * Math.PI / 2),
};

results.rotation = {
  // Static (the shipped default): always north-up, whatever the heading or z.
  staticClosed: displayRotation(0, 1.0, true),
  staticOpen: displayRotation(1, 1.0, true),
  // Non-static, closed (z = 0): -(1) * wrapped(heading).
  closed: displayRotation(0, 1.0, false),
  // Non-static, open (z = 1): north-up, because (1 - z) = 0.
  open: displayRotation(1, 1.0, false),
  // Mid-transition (z = 0.5): half the heading.
  half: displayRotation(0.5, 1.0, false),
  // The heading is wrapped to the shorter winding first.
  wrappedHeading: displayRotation(0, Math.PI + 0.1, false),
  // Negative heading.
  neg: displayRotation(0, -0.5, false),
};

// --- the window, the marker turn and the art cover --------------------------

results.window = {
  // Clear of every edge the window is centred on the player.
  mid: minimapWindow({ u: 0.5, v: 0.5 }, 0.25, 0),
  // At the art's corner the centre stops at the level's bound (level 0:
  // u 0.35..0.66, v 0.35..0.67), so the window stays in the art.
  corner: minimapWindow({ u: 0.02, v: 0.99 }, 0.25, 0),
  west: minimapWindow({ u: 0.0, v: 0.5 }, 0.659, 0),
  offMap: minimapWindow({ u: -3, v: 7 }, 0.287, 1),
  viaState: (() => {
    const d = new BfMap(); d.zoomLevel = 2; d.zoomEased = 2.5;
    return d.window({ u: 0.01, v: 0.5 });
  })(),
};

results.bounds = MINIMAP_BOUNDS;

results.centreClamp = {
  inside: minimapCentre(1, { u: 0.4, v: 0.6 }),
  west: minimapCentre(0, { u: 0.1, v: 0.5 }),
  eastSouth: minimapCentre(2, { u: 0.99, v: 0.99 }),
  junkLevel: minimapCentre(9, { u: 0.0, v: 0.0 }),
};

results.pin = {
  // Inside the pin box the marker is where the player is.
  inside: pinPlayerMarker(0, { u: 0.4, v: 0.5 }, { u: 0.35, v: 0.5 }),
  // At the west edge the player is 0.25 off the centre at level 0: still in.
  edge: pinPlayerMarker(0, { u: 0.1, v: 0.5 }, { u: 0.35, v: 0.5 }),
  // Off the map the arrow rides the border of the window.
  off: pinPlayerMarker(1, { u: -2, v: 3 }, { u: 0.14, v: 0.86 }),
};

results.turn = {
  // No rotation is the identity.
  none: rotateAbout(10, 20, 50, 0),
  // The centre never moves.
  centre: rotateAbout(50, 50, 50, 1.234),
  // A point straight above the centre, turned a quarter clockwise (canvas
  // angles: y down, positive clockwise), lands to the right of it.
  quarter: rotateAbout(50, 10, 50, Math.PI / 2),
  // A player heading east (h = PI/2) has the map turned by -h: what lay to
  // his east (right of centre) now reads straight up.
  eastReadsUp: rotateAbout(90, 50, 50, displayRotation(0, Math.PI / 2, false)),
};

results.cover = {
  // Unturned: the window itself, pixel for pixel.
  flat: coverRect(0.25, 0.25, 0.5, 100, 0),
  // An eighth turn needs sqrt(2) of the window about its centre.
  eighth: coverRect(0.25, 0.25, 0.5, 100, Math.PI / 4),
  // Cut to the art at the edge; the destination shrinks with it.
  edge: coverRect(-0.1, 0.0, 0.2, 100, 0),
  // Wholly off the art: nothing to draw.
  off: coverRect(1.5, 1.5, 0.2, 100, 0),
};

// --- the art and the marks on a surface that is not square ------------------

// Wake Island (scene.json worldToImage: u = x / 2048, v = 1 + z / 2048), the
// HUD widget at a 2560x1440 stage: MINIMAP_RECT 175.4 x 174.9 virtual units
// through sx 3.2 and sy 2.4 is 561 x 420 backing pixels. The player stands on
// ALLIES_north_village; ALLIES_southbase is 367 m south of him.
results.surface = (() => {
  const uv = (x, z) => ({ u: x / 2048, v: 1 + z / 2048 });
  const here = uv(1059.16, -1222.77);
  const flag = uv(995.268, -855.697);
  const span = minimapSpan(zoomTarget(0));
  const { u0, v0 } = minimapWindow(here, span, 0);
  const size = 561, h = 420;
  // Where the art's own texel for the flag lands: the square frame coverRect
  // places the window in, through the matrix the art is drawn under.
  const artAt = (rot) => {
    const cover = coverRect(u0, v0, span, size, rot);
    const sx = cover.dst.x + (flag.u - cover.src.u) / cover.src.w * cover.dst.w;
    const sy = cover.dst.y + (flag.v - cover.src.v) / cover.src.h * cover.dst.h;
    const [a, b, c, d, e, f] = surfaceArtMatrix(size, h, rot);
    return { x: a * sx + c * sy + e, y: b * sx + d * sy + f };
  };
  // The art as it was drawn before 2026-10-23: its own aspect kept, a window
  // span * h / size tall centred on the square one, unstretched.
  const vSpan = span * h / size;
  const v0c = v0 + (span - vSpan) / 2;
  const before = { x: (flag.u - u0) / span * size, y: (flag.v - v0c) / vSpan * h };
  return {
    mark: surfacePoint(flag.u, flag.v, u0, v0, span, size, h, 0),
    art: artAt(0),
    markTurned: surfacePoint(flag.u, flag.v, u0, v0, span, size, h, 0.7),
    artTurned: artAt(0.7),
    before,
    // The old art was unstretched: size / span pixels per unit of art both ways.
    pxPerMetreBefore: size / span / 2048,
    // A square surface is not stretched: the plain M map.
    square: surfacePoint(0.25, 0.75, 0, 0, 1, 400, 400, 0),
    // The window's centre is the surface's, turned or not.
    centre: surfacePoint(u0 + span / 2, v0 + span / 2, u0, v0, span, size, h, 1.1),
  };
})();

// --- the state machine -----------------------------------------------------

const m = new BfMap();
results.state = {
  initial: { level: m.zoomLevel, eased: m.zoomEased, span: m.span(), static: m.isStatic },
  // Three N presses walk the counter 1 -> 2 -> 0 -> 1 (the wrap).
  cycleLevels: (() => {
    const levels = [m.zoomLevel];
    for (let i = 0; i < 3; i++) { m.zoomIn(); levels.push(m.zoomLevel); }
    return levels;
  })(),
  // Settled spans at each level (ease to convergence first).
  settled: (() => {
    const out = [];
    for (let level = 0; level < 3; level++) {
      m.zoomLevel = level;
      m.zoomEased = 0;            // start far and ease in
      for (let i = 0; i < 600; i++) m.update(1 / 60);
      out.push(m.span());
    }
    return out;
  })(),
  // The static flag gates the rotation.
  // Within ZOOM_SNAP of the target the ease stores the target outright.
  snaps: (() => { const d = new BfMap(); d.zoomLevel = 0; d.zoomEased = 0.5 + 0.009; d.update(1e-6); return d.zoomEased; })(),
  rotationStatic: new BfMap().rotation(0, 1.0),
  rotationDynamic: (() => { const d = new BfMap({ isStatic: false }); return d.rotation(0, 1.0); })(),
  // setStatic flips it.
  setStatic: (() => { const d = new BfMap({ isStatic: false }); d.setStatic(true); return d.rotation(0, 1.0); })(),
};

// --- the map key's open map (byte +0x3c, z) ----------------------------------

results.open = (() => {
  const o = new BfMap();
  const here = { u: 0.9, v: 0.1 };
  const closedWindow = o.window(here);
  o.toggleOpen();
  // One frame at 0.1 s: z = 1 - e^(-0.9).
  o.update(0.1);
  const z1 = o.z;
  for (let i = 0; i < 600; i++) o.update(1 / 60);
  const opened = { z: o.z, span: o.span(), window: o.window(here), rotation: new BfMap({ isStatic: false }).rotation(1, 1.0) };
  o.toggleOpen();
  for (let i = 0; i < 600; i++) o.update(1 / 60);
  const closed = { z: o.z, window: o.window(here) };
  const s = new BfMap();
  s.setOpen(true, true);
  const snapOpen = s.z;
  s.setOpen(false, true);
  return {
    rate: OPEN_EASE_RATE, z1, opened, closed, closedWindow, snapOpen, snapClosed: s.z,
    rectClosed: mapRect(0), rectOpen: mapRect(1),
  };
})();

console.log(JSON.stringify(results));
