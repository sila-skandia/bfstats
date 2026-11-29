/* The HUD minimap's zoom and rotation, the engine's `BfMap` law.
 *
 * The minimap is one `BfMap` object (a `TransformNode` subclass, ctor
 * 0x0046e230). Two of its members drive what the player sees, and both were
 * read out of the client (BF1942.exe, sha256 60c9452d...cd3699) and confirmed
 * by a second reader (W4-F, 2026-09-21):
 *
 * ZOOM — three levels, not two.
 *   The `N` key (`c_PIZoomMap`) steps a 3-value counter, level in {0,1,2}.
 *   The HUD frame writes `BfMap+0x48 = level + 0.5`. A second member, `+0x44`,
 *   eases toward `+0x48` at rate 6 (`BfMap__animate` 0x00468fb0), and the
 *   texture crop is
 *
 *       crop = pow(2.3, (1 - z) * [+0x44])
 *
 *   where `z` is the open/close fraction (0 = the closed HUD minimap, 1 = the
 *   open spawn map; `BfMap__animate` eases it toward 0 or 1 at rate 9, ledger
 *   MMAP-1). The `2.3` is a DOUBLE constant at 0x008d62a0
 *   (2.2999999523...), not a float — read it as 8 bytes if you re-derive it.
 *
 *   So the closed minimap (z = 0) crops by pow(2.3, level + 0.5) at steady
 *   state: 1.517 / 3.488 / 8.012 across the three levels, a factor of 2.3
 *   between each. The open spawn map (z = 1) crops by 1 — the whole map —
 *   whatever the level, which is why the zoom only ever shows on the closed
 *   widget.
 *
 *   The crop is a fraction of the WHOLE map texture, so the span is absolute
 *   and engine-derived, not anchored by this viewer. `minimap_screenTransform`
 *   0x00469360 (the pointer's screen-to-texture inverse of the draw) maps an
 *   offset from the widget's centre, in the node's own units, to texture uv as
 *
 *       uv = centre + R(-[+0x64]) * offset / (nodeSize * crop)
 *       centre = (1 - z) * ([+0x5c], [+0x60]) + z * (0.5, 0.5)
 *
 *   so the widget's full width covers 1/crop of the texture whatever the
 *   widget's size: 0.659 / 0.287 / 0.125 of the map across the three levels.
 *   (+0x5c, +0x60) is the player's position normalised by the world size and
 *   +0x68 his heading, all three stored by the one setter 0x00467810, whose
 *   only caller is the HUD frame (call at 0x006ada0f: position times
 *   1.0 / worldSize, the 1.0 at 0x008c53c8; v negated; heading by `fpatan`).
 *   THE CENTRE IS CLAMPED (found 2026-10-10; this paragraph used to say the
 *   opposite, "no clamp at the map's edge", from reading only the pointer's
 *   inverse above, which never sees the draw's clamp). `BfMap::update`
 *   0x0046a680 builds the same centre at 0x0046a740 into two stack slots
 *   ([esp+0x38] u, [esp+0x3c] v, the engine's v negated) and, in the 3x3 tile
 *   loop at 0x0046a8c0..0x0046aae2, clamps them in place whenever the closed
 *   target byte `+0x3c` is clear (0x0046a8d3 skips it while the map is opening
 *   or open): v to [`+0x184`, `+0x188`], u to [`+0x18c`, `+0x190`]. Those four
 *   members, and the four at `+0x194..+0x1a0`, are written by the zoom-level
 *   setter 0x00467830 (which falls through into 0x00467910, `+0x48 = level +
 *   0.5`) from constants the level picks: the closed window's half-span plus a
 *   hair of margin, so the visible art stays inside the texture. See
 *   `MINIMAP_BOUNDS`. The slots the clamp writes are the very ones every
 *   marker's offset is taken from (0x0046b31b `x*scale - [esp+0x38]`,
 *   0x0046b337 `-y*scale - [esp+0x3c]`), so markers and art share the clamped
 *   centre. The player's own marker alone (icon kind 0xb) goes on through
 *   0x00468040, which pins its offset from the centre to +-`pin` on both axes
 *   (`+0x194..+0x1a0`): at the edge, or off the map entirely, the arrow rides
 *   the widget's inner border rather than leaving it. Every other icon goes
 *   through 0x00467e30, which does nothing to a closed widget's already
 *   clamped centre. The rotating map clamps the same centre: the window's
 *   turned corners can still reach past the texture, and the nine copies of
 *   the art the loop draws (offsets -1..1 in both axes, 0x0095771c / 0x009576f8)
 *   fill them with the neighbouring copy rather than leaving a backdrop.
 *
 *   One thing read and NOT reproduced: the loop computes the centre tile's u
 *   offset (0x0046a8c0..0x0046a8cb) BEFORE it clamps u, so tile 0 uses the
 *   unclamped u on the first pass and only the other eight use the clamped
 *   one. Followed literally that slides the centre copy sideways at a west or
 *   east edge (bare backdrop on that side, and markers off by the clamp's
 *   excess) while v stays put. This module clamps both axes for every tile:
 *   it is what the owner reports retail does, and what every other tile and
 *   marker in the same loop does. A retail capture at an east or west edge
 *   would settle whether the one-tile quirk is visible.
 *
 *   The other two setters sit beside it: 0x00467910 stores `+0x48 = arg + 0.5`
 *   (the 0.5 at 0x008c4220), and 0x00467940 stores the static byte `+0x58` and
 *   zeroes `+0x64` in the same breath (callers 0x006d563b and 0x006d5e65, the
 *   general-options apply path). `BfMap__animate` snaps `+0x44` onto `+0x48`
 *   once they are within 0.01 (0x008c409c) rather than easing forever.
 *
 * ROTATION — follows the player unless the map is static.
 *   `BfMap+0x68` is the player's heading, written every frame. The DISPLAYED
 *   rotation `+0x64` is recomputed every frame by `BfMap__animate` (write
 *   0x004691c8) with NO easing:
 *
 *       +0x64 = (1 - z) * wrapped(+0x68)
 *
 *   taking the shorter of the two +-2*PI windings. With the static byte `+0x58`
 *   set (`game.setStaticMinimap 1` — the shipped default, every stock profile)
 *   the map stays north-up: `+0x64` only re-wraps itself and never tracks the
 *   heading. A fully open map (z = 1) is north-up either way, because
 *   (1 - z) = 0.
 *
 *   The sign here is the viewer's: the engine stores +(1-z)*heading, and the
 *   canvas transform negates it so the player's forward reads UP, the same
 *   convention the deploy transition already uses (`-(1 - z) * heading`).
 *
 * This module is deliberately free of `three` and of the DOM: it is the zoom
 * counter, the two easings and the rotation, so `tests/bfmap_harness.mjs` runs
 * the real thing under node with no WebGL.
 */

/** The engine's crop base, the double at 0x008d62a0 (2.2999999523...). 2.3
 *  to the precision that matters: the difference moves the crop by ~2e-8
 *  relative, far under a pixel at any widget size. */
export const CROP_BASE = 2.3;

/** `BfMap__animate` eases the open/close fraction z (+0x40) toward byte
 *  +0x3c at this rate (MMAP-1, the -9.0 at 0x008d6294). */
export const OPEN_EASE_RATE = 9;

/** The widget's rect in the HUD's 800x600 units for an open/close fraction z
 *  (`BfMap__animate` 0x00468fb0, MEME-13): x = 400 + 220(1 - z) - 120z,
 *  y = 30, width = height = 175 + 337z. Closed is the top-right minimap, open
 *  the 512 square the `c_PIMap` key shows over the live world. */
export function mapRect(z) {
  return { x: 400 + 220 * (1 - z) - 120 * z, y: 30, w: 175 + 337 * z, h: 175 + 337 * z };
}

/** `+0x44` eases toward `+0x48` at this rate (`BfMap__animate`). */
export const ZOOM_EASE_RATE = 6;

/** The three zoom levels; `N` wraps 0 -> 1 -> 2 -> 0. */
export const ZOOM_LEVELS = 3;

/** The level a new game starts at: 1, the middle (`BfMenu+0xf4`, seeded at
 *  0x0045e9ea). */
export const DEFAULT_ZOOM_LEVEL = 1;

/** `BfMap__animate` stops easing `+0x44` and stores `+0x48` outright once the
 *  two are this close (the float at 0x008c409c). */
export const ZOOM_SNAP = 0.01;

/** `N` (`c_PIZoomMap`): step the 3-value counter, wrapping. */
export function stepZoomLevel(level) {
  return (level + 1) % ZOOM_LEVELS;
}

/** `BfMap+0x48`, what the HUD frame writes: `level + 0.5`. */
export function zoomTarget(level) {
  return level + 0.5;
}

/** One frame of the `+0x44` ease toward `+0x48`, the engine's pure
 *  exponential `x += (t - x)(1 - e^(-rate*dt))`. A non-positive or non-finite
 *  dt holds the value, so a paused frame cannot move it. */
export function easeZoom(current, target, dt, rate = ZOOM_EASE_RATE) {
  const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
  return current + (target - current) * (1 - Math.exp(-rate * step));
}

/** The texture crop, `pow(2.3, (1 - z) * zoomEased)`. `z` is the open/close
 *  fraction (0 closed, 1 open); `zoomEased` is the eased `+0x44`. */
export function crop(z, zoomEased) {
  return Math.pow(CROP_BASE, (1 - z) * zoomEased);
}

/** The fraction of the map texture the widget's width covers: `1 / crop`
 *  (`minimap_screenTransform` 0x00469360 divides the offset by
 *  `nodeSize * crop`). 0.659 / 0.287 / 0.125 closed at the three levels, 1
 *  open. */
export function minimapSpan(zoomEased, z = 0) {
  return 1 / crop(z, zoomEased);
}

/** The texture point at the widget's centre: the player closed, the middle of
 *  the map open, `(1 - z) * player + z * 0.5` between (0x00469360). */
export function mapCentre(z, here) {
  return { u: (1 - z) * here.u + z * 0.5, v: (1 - z) * here.v + z * 0.5 };
}

/** The shorter of the two +-2*PI windings of an angle, in (-PI, PI]. */
export function wrapAngle(a) {
  let x = a % (2 * Math.PI);
  if (x > Math.PI) x -= 2 * Math.PI;
  if (x < -Math.PI) x += 2 * Math.PI;
  return x;
}

/** The displayed rotation `BfMap+0x64`, as a canvas angle: 0 when the map is
 *  static (the shipped default) or fully open (z = 1), else
 *  `-(1 - z) * wrapped(heading)` so the player's forward reads up. No easing —
 *  the engine recomputes it from the live heading every frame. */
export function displayRotation(z, heading, isStatic) {
  if (isStatic) return 0;
  return -(1 - z) * wrapAngle(heading);
}

/** The clamp bounds the zoom-level setter 0x00467830 writes into the BfMap,
 *  by level: `u` and `v` are the range the window's CENTRE may take in art
 *  coordinates (0..1 from the top left, as `projectToArt` gives them), and
 *  `pin` the half extent the player's own marker is held to round that centre.
 *
 *  The engine's numbers (float32 immediates, in decimal) are on its own axes:
 *  u in `+0x18c/+0x190` is ours directly; its y is `-z/worldSize` (Refractor's
 *  z, and `-z` is glTF's), the members `+0x184/+0x188` holding the negative
 *  range -0.65..-0.33 at level 0, so the distance up from the art's BOTTOM edge
 *  is 0.33..0.65 and ours, down from the top, is 1 - that: 0.35..0.67. That is
 *  also what makes the two axes agree (both lower bounds 0.35). The pin
 *  (`+0x194..+0x1a0`, 0.31 / 0.14 / 0.06) is symmetric. Each range is the
 *  level's half-span (0.3295 / 0.1435 / 0.0625) plus a small margin, so the
 *  clamped window lies inside the art, to within the engine's own slack at
 *  level 1 (the lower and right edges overhang by 0.0035, under a pixel). */
export const MINIMAP_BOUNDS = [
  { u: [0.35, 0.66], v: [0.35, 0.67], pin: 0.31 },
  { u: [0.14, 0.86], v: [0.15, 0.86], pin: 0.14 },
  { u: [0.07, 0.93], v: [0.09, 0.93], pin: 0.06 },
];

const clampTo = (x, [lo, hi]) => Math.min(Math.max(x, lo), hi);

/** The window's centre at a zoom `level` for a player at art coordinates
 *  `here`: the player, held inside `MINIMAP_BOUNDS[level]` on each axis
 *  (BfMap::update 0x0046a8d5..0x0046a941). The player is the centre until he
 *  gets within the window's reach of the art's edge, and past that the window
 *  stops and he walks off-centre; off the map entirely it rests at the bound.
 *  Pure: a non-finite coordinate is left to the caller. */
export function minimapCentre(level, here) {
  const b = MINIMAP_BOUNDS[Math.min(Math.max(Math.trunc(level) || 0, 0), MINIMAP_BOUNDS.length - 1)];
  return { u: clampTo(here.u, b.u), v: clampTo(here.v, b.v) };
}

/** Where the player's own marker sits for a window centred on `centre`: its
 *  offset from the centre held to +-`pin` on both axes (BfMap 0x00468040,
 *  reached only for icon kind 0xb), so it stays on the widget even when the
 *  player is off the art. Returns the marker's art coordinates. */
export function pinPlayerMarker(level, here, centre) {
  const b = MINIMAP_BOUNDS[Math.min(Math.max(Math.trunc(level) || 0, 0), MINIMAP_BOUNDS.length - 1)];
  return {
    u: centre.u + Math.min(Math.max(here.u - centre.u, -b.pin), b.pin),
    v: centre.v + Math.min(Math.max(here.v - centre.v, -b.pin), b.pin),
  };
}

/** The top-left corner of the window of art the closed widget shows, for a
 *  player at art coordinates `here` ({u, v} in 0..1) and a span, at zoom
 *  `level`: centred on `minimapCentre(level, here)`, so the window stops at the
 *  art's edge instead of hanging over it. The turn of the rotating map is about
 *  the same (clamped) centre. */
export function minimapWindow(here, span, level) {
  const c = minimapCentre(level, here);
  const half = span / 2;
  return { u0: c.u - half, v0: c.v - half };
}

/** A point of the unrotated surface turned by the canvas angle `rot` about
 *  the surface's centre (`midX`, `midY`) — the same mapping `ctx.rotate(rot)`
 *  applies about that centre (y down, positive clockwise), so a marker placed
 *  with this lands on the art drawn under that transform. `midY` defaults to
 *  `midX` for the square surfaces; the HUD widget passes its own backing
 *  centre (it is wider than tall by the measured frame ratio). */
export function rotateAbout(x, y, midX, rot, midY = midX) {
  if (!rot) return { x, y };
  const c = Math.cos(rot), s = Math.sin(rot);
  const dx = x - midX, dy = y - midY;
  return { x: midX + dx * c - dy * s, y: midY + dx * s + dy * c };
}

/**
 * Where the art point (`u`, `v`) lands on a map surface `size` backing pixels
 * wide and `h` tall that shows the window (`u0`, `v0`, `span`) turned by
 * `rot`. Every marker goes through this, and the art is drawn under
 * `surfaceArtMatrix`, the same mapping as a canvas transform, so the two agree
 * by construction.
 *
 * The window is square in the art and fills the surface: on a surface that
 * is not square (the HUD widget on any window that is not 4:3, the deploy
 * map) the picture is stretched down by `h / size`. That is retail: the
 * widget is a square of the HUD's 800x600 virtual units (`BfMap__animate`,
 * ledger MEME-12/13) and the HUD stretches by stageW/800 across and
 * stageH/600 down, map quad and markers alike. The turn is applied in that
 * square frame, before the stretch.
 *
 * Until 2026-10-23 the art kept its own aspect (a window `span * h / size`
 * tall, centred) while the markers were stretched: a mark drew at its true
 * place only at the widget's centre and slid toward it in proportion to its
 * distance, a quarter of the offset on a 16:9 stage. Wake's southern flags
 * sat in the sea north of their beaches until the player walked to them.
 */
export function surfacePoint(u, v, u0, v0, span, size, h, rot = 0) {
  const k = size / span;
  const q = rotateAbout((u - u0) * k, (v - v0) * k, size / 2, rot);
  return { x: q.x, y: q.y * h / size };
}

/** The canvas transform `[a, b, c, d, e, f]` (`ctx.setTransform` order) the
 *  art is drawn under, in the square frame `coverRect` places it in (art
 *  point (u, v) at ((u - u0) * size / span, (v - v0) * size / span)): the
 *  turn about the square's centre, then the stretch down by `h / size`. It is
 *  `surfacePoint` as a matrix. */
export function surfaceArtMatrix(size, h, rot = 0) {
  const sy = h / size, mid = size / 2;
  const c = Math.cos(rot), s = Math.sin(rot);
  return [c, sy * s, -s, sy * c, mid - c * mid + s * mid, sy * (mid - s * mid - c * mid)];
}

/** The source rectangle (art fractions) and destination rectangle (surface
 *  pixels, before the rotation transform) that cover a square surface of
 *  `size` pixels showing the window (`u0`, `v0`, `span`) turned by `rot`.
 *
 *  A turned square needs |cos| + |sin| times its own side of art to leave no
 *  corner bare, so the window is grown by that factor about its centre and
 *  then cut to the art (0..1). Null when nothing of the art is in reach. */
export function coverRect(u0, v0, span, size, rot) {
  const cover = Math.abs(Math.cos(rot)) + Math.abs(Math.sin(rot));
  const grow = (span * (cover - 1)) / 2;
  const su0 = Math.max(0, u0 - grow), sv0 = Math.max(0, v0 - grow);
  const su1 = Math.min(1, u0 + span + grow), sv1 = Math.min(1, v0 + span + grow);
  if (su1 <= su0 || sv1 <= sv0) return null;
  const k = size / span;   // surface pixels per unit of art
  return {
    src: { u: su0, v: sv0, w: su1 - su0, h: sv1 - sv0 },
    dst: { x: (su0 - u0) * k, y: (sv0 - v0) * k, w: (su1 - su0) * k, h: (sv1 - sv0) * k },
  };
}

/**
 * The closed widget's state: the zoom counter, its eased value, and the static
 * flag. One instance per page; `map.html` steps it on `N`, eases it each frame
 * and reads `span()` / `rotation()` for the draw.
 */
export class BfMap {
  constructor(options = {}) {
    // The middle of the three levels (0.287 of the map across), retail's
    // default: the counter is `BfMenu+0xf4`, which the menu's setup
    // FUN_0045e900 seeds with 1 (`movl $0x1, 0xf4(%esi)` at 0x0045e9ea; the
    // Mac build's `BfMenu::BfMenu` writes the same 1 into the `+0xe4` that
    // `toggleMapZoomLevel` steps), and the HUD frame hands it to the level
    // setter every frame (0x006ada1a -> 0x00467830). `BfMap`'s own ctor seeds
    // level 1's clamp bounds to match. Until 2026-11-29 this was 0, the most
    // zoomed-out level (T-0014.1).
    this.zoomLevel = DEFAULT_ZOOM_LEVEL;
    // Start settled rather than at `BfMap`'s zeroed +0x44 and easing up (a
    // viewer choice): a zoom drift on every page load would read as a glitch,
    // and the game's own first frames are behind a loading screen.
    this.zoomEased = zoomTarget(DEFAULT_ZOOM_LEVEL);
    // The shipped default is static (north-up): every stock profile sets
    // `game.setStaticMinimap 1`.
    this.isStatic = options.isStatic !== false;
    // Byte +0x3c and the fraction z (+0x40) easing toward it: the `c_PIMap`
    // key grows this same widget into the open map over the live world. It is
    // a picture, not a screen: nothing about it takes the keyboard or the
    // mouse, so the player keeps walking, flying and firing under it.
    this.open = false;
    this.z = 0;
    // `game.setMinimapTransparency`, the shipped profile's 20: the widget's
    // alpha is `+0x54 = 1 - T/100` (MEME-10).
    this.transparency = 20;
  }

  /** `game.setMinimapTransparency T`, clamped to 0..100. */
  setTransparency(t) {
    if (Number.isFinite(t)) this.transparency = Math.min(100, Math.max(0, Math.round(t)));
  }

  /** `BfMap+0x54`, the closed widget's alpha. */
  get alpha() {
    return 1 - this.transparency / 100;
  }

  /** `c_PIMap` on a live player: flip the target the fraction eases to. */
  toggleOpen() {
    this.open = !this.open;
  }

  /** Close (or open) outright; `snap` lands the fraction at once, for a
   *  screen that takes the map's place (the deploy screen eases its own). */
  setOpen(on, snap = false) {
    this.open = !!on;
    if (snap) this.z = this.open ? 1 : 0;
  }

  /** `N`: step to the next level, wrapping 2 -> 0. */
  zoomIn() {
    this.zoomLevel = stepZoomLevel(this.zoomLevel);
  }

  setStatic(v) {
    this.isStatic = !!v;
  }

  /** One frame: ease `+0x44` toward `+0x48`, storing it outright once the
   *  two are within `ZOOM_SNAP`, as `BfMap__animate` does. */
  update(dt) {
    const goal = this.open ? 1 : 0;
    if (this.z !== goal) {
      this.z = easeZoom(this.z, goal, dt, OPEN_EASE_RATE);
      if (Math.abs(goal - this.z) < 0.001) this.z = goal;
    }
    const target = zoomTarget(this.zoomLevel);
    this.zoomEased = Math.abs(this.zoomEased - target) < ZOOM_SNAP
      ? target : easeZoom(this.zoomEased, target, dt);
  }

  /** The window's top-left for a player at art coordinates `here` at this
   *  widget's own level (the clamp bounds follow the level at once, as the
   *  setter writes them; the span eases). */
  window(here) {
    const span = this.span();
    // Closed or closing (+0x3c clear), the centre is clamped per level
    // (MMAP-6); opening or open it is not. Either way it is the engine's
    // `(1 - z) * player + z * 0.5` (0x0046a740).
    const c = mapCentre(this.z, here);
    const centre = this.open ? c : minimapCentre(this.zoomLevel, c);
    return { u0: centre.u - span / 2, v0: centre.v - span / 2, centre };
  }

  /** The widget's span this frame: the level's crop eased closed, the whole
   *  map open. */
  span() {
    return minimapSpan(this.zoomEased, this.z);
  }

  /** The displayed rotation for an open/close fraction `z` and a live
   *  `heading` (the player's, in the viewer the camera's). */
  rotation(z, heading) {
    return displayRotation(z, heading, this.isStatic);
  }
}
