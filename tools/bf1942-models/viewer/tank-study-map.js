// North-up overview for one recorded fight. Keep the map still as time
// advances. Vehicle positions are to scale, symbols and labels stay legible
// in screen pixels, even when the recording covers hundreds of metres.
import { samplesOf, shellAt } from './tank-duel.js';
import { studyTerrain } from './tank-study-terrain.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const px = x => Math.round(x * 10) / 10;

function frame(fight, w, h) {
  const xs = [], zs = [];
  // A shot elsewhere can travel well beyond the area the two vehicles
  // cover. Don't let it shrink the whole fight into a corner.
  for (const side of fight.sides) for (let i = 0; i < samplesOf(side); i++) {
    xs.push(side.p[3 * i]);
    zs.push(side.p[3 * i + 2]);
  }
  const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs);
  const small = w < 500;
  // Leave two lines for the shot caption above the upper nameplate,
  // and a smaller margin for the scale below the lower one.
  const bottom = small ? 83 : 103, top = bottom + 16;
  const k = Math.min((w - (small ? 84 : 164)) / Math.max(40, x1 - x0),
    (h - top - bottom) / Math.max(40, z1 - z0));
  const X = x => px(w / 2 + (x - (x0 + x1) / 2) * k);
  const Y = z => px((h + top - bottom) / 2 - (z - (z0 + z1) / 2) * k);
  return { w, h, k, X, Y, small };
}

function baseMap({ w, h, k, X, Y, small }) {
  const metres = [5, 10, 25, 50, 100, 200, 500].find(m => m * k >= (small ? 36 : 64)) ?? 500;
  const size = px(metres * k);
  return `<defs>
    <pattern id="tks-grid" width="${size}" height="${size}" patternUnits="userSpaceOnUse" x="${X(0)}" y="${Y(0)}">
      <path d="M0 ${size}V0H${size}" fill="none" stroke="#fff" stroke-opacity=".18"/>
    </pattern>
    <radialGradient id="tks-shade" r="76%">
      <stop offset="30%" stop-color="#10130f" stop-opacity=".1"/>
      <stop offset="100%" stop-color="#090b08" stop-opacity=".77"/>
    </radialGradient>
  </defs>
  <g class="tks-st-ground"></g>
  <rect width="100%" height="100%" fill="url(#tks-shade)"/>
  <rect width="100%" height="100%" fill="url(#tks-grid)"/>
  <g class="tks-st-scale" transform="translate(16 ${h - 15})">
    <path d="M0 -5V0H${size}V-5"/><text x="${size + 7}" y="1">${metres} m</text>
  </g>
  <g class="tks-st-north" transform="translate(${w - 23} 23)">
    <text text-anchor="middle" y="-2">N</text><path d="M0 3L6 21L0 17L-6 21Z"/>
  </g>
  <g class="tks-st-paths"></g>`;
}

// A tracked silhouette with two independently rotated parts. The player's
// plate stays upright. No orientation is invented for an unrecorded turret.
function marker(s) {
  return `<g class="tks-st-tank is-${s ? 'b' : 'a'}">
    <g class="tks-st-symbol">
      <circle r="29" fill="#10120fe0" stroke="currentColor" stroke-width="1.8"/>
      <g class="tks-st-body" fill="currentColor">
        <path d="M-14 -16l2 -3h4v38h-4l-2 -3ZM14 -16l-2 -3h-4v38h4l2 -3Z"/>
        <path d="M-12 -15V16M12 -15V16" stroke="#20251a" stroke-width="4" stroke-dasharray="1.5 2.5"/>
        <path d="M-10 -15L-6 -19H6L10 -15V17L7 19H-7L-10 17Z" stroke="#111" stroke-width="1.5"/>
        <path d="M-6 11H6M-6 14H6M-6 -13H6" stroke="#161b18" stroke-width="2"/>
      </g>
      <g class="tks-st-turret" fill="currentColor" stroke="#151813" stroke-width="2">
        <path d="M-2 -6V-26H2V-6Z"/><path d="M-7 -4L-4 -9H4L7 -4V5L4 8H-4L-7 5Z"/>
        <circle cx="-2" cy="1" r="3"/>
      </g>
      <path class="tks-st-kill" d="M-13 -13L13 13M13 -13L-13 13"/>
    </g>
    <g class="tks-st-plate"><rect height="24" y="-12" rx="3"/><text class="tks-st-maplabel" y="4"/></g>
  </g>`;
}

function positionMarker(el, at, other, { X, Y, w, small }) {
  const x = X(at.pos[0]), y = Y(at.pos[2]);
  el.setAttribute('transform', `translate(${x} ${y})`);
  el.classList.toggle('is-lost', !at.live);
  el.classList.toggle('is-destroyed', at.destroyed);
  const gap = Math.hypot(x - X(other.pos[0]), y - Y(other.pos[2]));
  const scale = clamp(gap / 64, .46, small ? .74 : 1);
  el.querySelector('.tks-st-symbol').setAttribute('transform', `scale(${scale})`);
  el.querySelector('.tks-st-body').setAttribute('transform', `rotate(${at.yaw ?? 0})`);
  const turret = el.querySelector('.tks-st-turret');
  turret.style.display = at.turret == null ? 'none' : '';
  turret.setAttribute('transform', `rotate(${(at.yaw ?? 0) + at.turret})`);
  const plate = el.querySelector('.tks-st-plate');
  const half = Number(plate.firstElementChild.getAttribute('width')) / 2;
  // Put the labels on opposite sides of the exchange and inset from the
  // corners reserved for north and the scale.
  const above = y < Y(other.pos[2]) || (y === Y(other.pos[2]) && el.classList.contains('is-a'));
  const dx = clamp(x, 6 + half, w - half - (above ? 42 : 6)) - x;
  plate.setAttribute('transform', `translate(${px(dx)} ${(above ? -1 : 1) * (small ? 39 : 49)})`);
}

function shotPath(st, t, { X, Y }) {
  if (!st) return '';
  const x = X(st.shot.pos[0]), y = Y(st.shot.pos[2]);
  const dx = X(st.pass[0]) - x, dy = Y(st.pass[2]) - y;
  const angle = Math.atan2(dy, dx) * 180 / Math.PI, length = Math.hypot(dx, dy);
  // Fight files can round their duration down by a fraction of a sample.
  const elapsed = Math.max(0, t - st.t);
  // A recorded hit may precede the reconstructed closest pass. Stop
  // showing a flying shell once the recording has already credited it.
  const flying = elapsed < st.tau && (st.hit?.t == null || t < st.hit.t);
  const p = flying ? shellAt(st.shot, elapsed) : st.pass;
  const line = `M${x} ${y}l${px(dx)} ${px(dy)}`;
  const kind = st.hit ? 'is-hit' : st.shot.aimed ? 'is-miss' : 'is-other';
  // One path and a direction cue. A plan view cannot show vertical
  // separation, so the result is given explicitly in the log.
  return `<g class="tks-st-shell ${kind}">
    <path class="tks-st-under" d="${line}"/><path class="tks-st-flight" d="${line}"/>
    ${length > 90 ? `<path class="tks-st-arrow" transform="translate(${px(x + dx / 2)} ${px(y + dy / 2)}) rotate(${angle})" d="M-9 -7L8 0L-9 7L-5 0Z"/>` : ''}
    ${flying ? `<circle class="tks-st-round" cx="${X(p[0])}" cy="${Y(p[2])}" r="5"/>` : ''}
  </g>`;
}

export function studyMap(svg) {
  let current, projection, tracks, markers, art, last;

  function layout() {
    if (!current || !svg.clientWidth || !svg.clientHeight) return;
    projection = frame(current, svg.clientWidth, svg.clientHeight);
    const { w, h, X, Y } = projection;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.innerHTML = baseMap(projection) + marker(0) + marker(1);
    paintTerrain();
    tracks = current.sides.map(side => Array.from({ length: samplesOf(side) },
      (_, i) => `${X(side.p[3 * i])},${Y(side.p[3 * i + 2])}`));
    markers = [...svg.querySelectorAll('.tks-st-tank')];
    markers.forEach((el, s) => {
      const label = el.querySelector('text'), box = el.querySelector('rect');
      label.textContent = last.tanks[s];
      const width = Math.min(w - 60, Math.ceil(label.getComputedTextLength()) + 20);
      if (width === w - 60) label.setAttribute('textLength', width - 20);
      box.setAttribute('x', -width / 2);
      box.setAttribute('width', width);
    });
    update();
  }

  function paintTerrain() {
    if (!art || !projection) return;
    const { k, X, Y } = projection;
    const image = document.createElementNS(svg.namespaceURI, 'image');
    for (const [attr, value] of Object.entries({ class: 'tks-st-terrain', href: art.href,
      x: X(art.west), y: Y(art.north), width: k * art.width, height: k * art.height, preserveAspectRatio: 'none' })) {
      image.setAttribute(attr, value);
    }
    svg.querySelector('.tks-st-ground').replaceChildren(image);
  }

  function draw(data) {
    last = data;
    if (current === data.fight) { update(); return; }
    current = data.fight;
    projection = art = null;
    layout();
    studyTerrain(current).then(result => {
      if (current !== data.fight) return;
      art = result;
      paintTerrain();
    });
  }

  function update() {
    if (!projection) return;
    const { X, Y } = projection;
    const { t, poses, shot } = last;
    let paths = '';
    poses.forEach((at, s) => {
      const past = Math.floor((at.destroyed ? current.kill.t : t) / current.dt) + 1;
      positionMarker(markers[s], at, poses[1 - s], projection);
      const points = tracks[s].slice(0, past).join(' ') + ` ${X(at.pos[0])},${Y(at.pos[2])}`;
      paths += `<polyline class="tks-st-track is-${s ? 'b' : 'a'}" points="${points}"/>`;
    });
    svg.querySelector('.tks-st-paths').innerHTML = paths + shotPath(shot, t, projection);
  }
  new ResizeObserver(layout).observe(svg);
  return draw;
}
