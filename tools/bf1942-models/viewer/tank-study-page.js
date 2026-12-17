// The tank school's STUDY view (features/battle-schools, "Studying a
// fight"): one recorded tank fight recreated to learn from, not replayed.
//
//   01 From above: both tracks to scale, the tanks where they were with
//      their guns, a shot log and the selected shell, a scrubber and
//      play at a chosen speed.
//   02 Through the gunner's sight: either tank's view on the level,
//      with the same clock and shot selection as the map.
//   03 The instruments: both hulls' speed and pitch, and the range, over
//      the fight, every shot marked.
//
// The numbers are `tank-duel.js`'s, from the fight file
// (`replays/tankfights/<id>.json`). The tank school page mounts it
// (`mountStudy`) and hands it its model loader.

import { studySight } from './tank-study-sight.js';
import { studyMap } from './tank-study-map.js';
import { sideAt, studyFight, shotWords, timeline, LIFT } from './tank-duel.js';

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n1 = v => (v == null || !Number.isFinite(v) ? '-' : Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1));
const COLORS = ['var(--tks-you)', 'var(--tks-them)'];

// Two sets of controls work the same clock, even when the other is off screen.
const playbackBar = label => `<div class="tks-steady-bar tks-st-bar" role="group" aria-label="${label} playback">
          <button type="button" class="tks-play tks-st-play" title="Play or pause (Space)"><svg class="dfs-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3v18l14-9z"/></svg><span>Play</span></button>
          <input class="tks-scrub tks-st-scrub" type="range" min="0" max="10" step="0.01" value="0" aria-label="Time in the fight">
          <b class="tks-clock-now tks-st-clock"></b>
          <span class="tks-seg tks-st-rate" role="group" aria-label="Playback speed"><button type="button" data-rate="0.25">¼×</button><button type="button" data-rate="0.5">½×</button><button type="button" data-rate="1">1×</button><button type="button" data-rate="2">2×</button></span>
        </div>`;

export const STUDY_HTML = `
  <main class="tks-main tks-study" hidden>
    <header class="tks-head">
      <div class="tks-st-title">
        <small class="mm-eyebrow">Fight study · <span class="tks-st-level"></span></small>
        <h1><span class="tks-st-name is-a"></span> <i>vs</i> <span class="tks-st-name is-b"></span></h1>
        <p class="tks-headline tks-st-meta"></p>
      </div>
      <div class="tks-st-acts">
        <button type="button" class="tks-toggle tks-st-back">← All fights</button>
        <a class="tks-toggle tks-st-matchup">Compare tanks</a>
        <a class="tks-toggle tks-st-watch" target="_blank" rel="noopener">Watch in 3D ↗</a>
      </div>
      <p class="tks-st-wait" role="status">Loading the fight</p>
    </header>
    <section class="tks-card tks-st-overview" aria-labelledby="tks-h-st-map">
      <div class="tks-st-stage">
        <header class="tks-card-head"><small>01</small><h2 id="tks-h-st-map">Fight map</h2><span class="tks-st-distance"></span></header>
        <div class="tks-st-plot">
          <svg class="tks-st-map" role="img" aria-label="The fight from above"></svg>
          <div class="tks-st-caption"></div>
        </div>
        ${playbackBar('Fight map')}
      </div>
      <div class="tks-st-detail">
        <div class="tks-st-now"></div>
        <h3>Shot log</h3>
        <div class="tks-st-shots" role="group" aria-label="Jump to a shot"></div>
        <p class="tks-st-other">Shots marked “Other” have no confirmed target.</p>
      </div>
    </section>
    <section class="tks-card" aria-labelledby="tks-h-st-sight">
      <header class="tks-card-head"><small>02</small><h2 id="tks-h-st-sight">Through the gunner's sight</h2></header>
      <div class="tks-st-analysis">
        <div class="tks-st-view">
          <div class="tks-st-views">
            <span class="tks-seg tks-st-pov" role="group" aria-label="View from tank">
              <button type="button" data-pov="0" class="is-a"></button>
              <button type="button" data-pov="1" class="is-b"></button>
            </span>
            <div class="tks-st-options">
              <label><input type="checkbox" class="tks-st-follow" checked> Follow shooter</label>
              <label><input type="checkbox" class="tks-st-show-marker" checked> Target marker</label>
            </div>
          </div>
          <div class="tks-st-sight" data-status="loading">
            <canvas width="960" height="540" role="img"></canvas>
            <svg class="tks-st-reticle" viewBox="-20 -20 40 40" aria-hidden="true">
              <path class="tks-st-cross" d="M-18 0h12M6 0h12M0 -18v12M0 6v12"/>
              <path class="tks-st-focus" d="M-10 -8h-4v16h4M10 -8h4v16h-4"/>
            </svg>
            <span class="tks-st-marker" hidden aria-hidden="true">
              <svg viewBox="0 0 20 14"><path d="M1 1 10 5 19 1 10 13Z"/></svg>
            </span>
            <span class="tks-st-eye"></span>
            <span class="tks-st-bearing"></span>
            <button type="button" class="tks-toggle tks-st-look">Look at opponent</button>
            <span class="tks-st-sight-wait" role="status">Loading the battlefield…</span>
          </div>
          ${playbackBar('Gunner view')}
        </div>
        <div class="tks-st-report">
          <div class="tks-st-step">
            <button type="button" class="tks-toggle tks-st-prev" aria-label="Previous shot">←</button>
            <b></b>
            <button type="button" class="tks-toggle tks-st-next" aria-label="Next shot">→</button>
          </div>
          <ul class="tks-words tks-st-shot-words"></ul>
          <p class="tks-intro">The crosshair shows the recorded direction when the gun fires. Between shots, the view uses the hull and turret to estimate aim. <b>Look at opponent</b> centers the other tank’s position, even behind cover.</p>
        </div>
      </div>
    </section>
    <section class="tks-card" aria-labelledby="tks-h-st-inst">
      <header class="tks-card-head"><small>03</small><h2 id="tks-h-st-inst">The instruments</h2></header>
      <p class="tks-intro">The plots show speed, hull pitch and distance between the tanks. Solid marks indicate hits. Select a mark to see the shot or scrub anywhere on the chart.</p>
      <svg class="tks-st-inst" viewBox="0 0 760 330" role="img" aria-label="Speed, hull pitch and range over the fight"></svg>
    </section>
  </main>`;

/**
 * Mount the view in `root` (the page's own, holding `STUDY_HTML`).
 * `deps`: `{ loadModel(template, modId) -> Promise<scene|null>, prettyTank, playerName,
 * fightUrl(id), watchUrl(row), matchupUrl(row), back() }`. Returns `{ open(id), close() }`.
 */
export function mountStudy(root, deps) {
  const q = sel => root.querySelector(sel);
  const ui = {
    main: q('.tks-study'), names: [q('.tks-st-name.is-a'), q('.tks-st-name.is-b')], meta: q('.tks-st-meta'), wait: q('.tks-st-wait'),
    watch: q('.tks-st-watch'), matchup: q('.tks-st-matchup'), back: q('.tks-st-back'),
    bars: [...root.querySelectorAll('.tks-st-bar')].map(bar => ({
      play: bar.querySelector('.tks-st-play'), scrub: bar.querySelector('.tks-st-scrub'),
      clock: bar.querySelector('.tks-st-clock'), rates: bar.querySelectorAll('[data-rate]'),
    })),
    caption: q('.tks-st-caption'), map: q('.tks-st-map'), now: q('.tks-st-now'), level: q('.tks-st-level'), distance: q('.tks-st-distance'),
    prev: q('.tks-st-prev'), next: q('.tks-st-next'), step: q('.tks-st-step b'), other: q('.tks-st-other'),
    shots: q('.tks-st-shots'), shotWords: q('.tks-st-shot-words'), inst: q('.tks-st-inst'),
  };
  const state = { fight: null, studies: [], tl: [], t: 0, rate: 1, playing: false, raf: 0, pick: -1, names: ['', ''], tanks: ['', ''], ticket: 0 };

  const drawMap = studyMap(ui.map);
  const sight = studySight(q('.tks-st-view'), deps.loadModel);

  // --- loading ---------------------------------------------------------------------
  async function open(id) {
    stop();
    sight.close();
    const ticket = ++state.ticket;
    ui.main.classList.add('is-waiting');
    ui.wait.hidden = false;
    ui.wait.textContent = 'Loading the fight';
    let fight;
    try {
      const res = await fetch(deps.fightUrl(id));
      if (!res.ok) throw new Error(String(res.status));
      fight = await res.json();
    } catch (e) {
      if (ticket !== state.ticket) return;
      ui.wait.textContent = `This fight did not load (${e.message}).`;
      return;
    }
    if (ticket !== state.ticket) return;
    state.fight = fight;
    state.studies = studyFight(fight);
    state.tl = timeline(fight);
    state.names = fight.sides.map(s => deps.playerName(s.name) || 'someone');
    state.tanks = fight.sides.map(s => deps.prettyTank(s.tmpl));
    // Captured vehicles can put the same model on both sides.
    if (state.tanks[0] === state.tanks[1]) state.tanks = state.tanks.map((tank, i) => `${tank} ${i ? 'B' : 'A'}`);
    state.pick = null;
    ui.wait.hidden = true;
    ui.main.classList.remove('is-waiting');
    ui.names.forEach((el, i) => { el.textContent = state.tanks[i]; });
    const row = fight.row ?? {};
    const level = String(row.level ?? fight.meta?.level ?? '').replace(/_/g, ' ');
    ui.level.textContent = [level, row.date ?? fight.meta?.date].filter(Boolean).join(' · ');
    ui.map.setAttribute('aria-label', `${level}, north up. ${state.names[0]} in the ${state.tanks[0]} and ${state.names[1]} in the ${state.tanks[1]}. The arrow follows the selected shot.`);
    ui.meta.textContent = fight.kill
      ? `${state.names[fight.kill.side]} defeated ${state.names[1 - fight.kill.side]}${fight.range ? ` at ${fight.range} m` : ''}.`
      : `${state.names[0]} and ${state.names[1]} met for ${n1(fight.duration)} seconds. Neither scored a kill.`;
    ui.watch.href = deps.watchUrl(row);
    ui.matchup.href = deps.matchupUrl(row);
    for (const { scrub } of ui.bars) scrub.max = String(fight.duration);
    sight.open(fight, state.tanks, state.studies);
    drawInstruments();
    drawShots();
    ui.now.innerHTML = state.tanks.map((tank, s) => `<div class="tks-st-player is-${s ? 'b' : 'a'}">
      <b>${esc(tank)}</b><strong></strong>
      <span title="${esc(state.names[s])}">${esc(state.names[s])}</span><small></small>
    </div>`).join('');
    const first = state.studies.find(st => st.shot.aimed) ?? state.studies[0];
    setTime(first?.t ?? 0);
  }

  // --- time --------------------------------------------------------------------------
  function setTime(t, selected) {
    const f = state.fight;
    if (!f) return;
    state.t = Math.max(0, Math.min(f.duration, t));
    for (const { scrub, clock } of ui.bars) {
      scrub.value = String(state.t);
      clock.textContent = `${state.t.toFixed(1)} / ${f.duration.toFixed(1)} s`;
    }
    // Scrubbing and playing follow the recording. An explicit selection
    // also disambiguates two shots with the same timestamp.
    const pick = selected ?? state.studies.findLastIndex(st => st.t <= state.t);
    if (pick !== state.pick) {
      state.pick = pick;
      highlightShot();
    }
    const poses = f.sides.map((_, s) => {
      const destroyed = f.kill && f.kill.side !== s && state.t >= f.kill.t;
      const pose = sideAt(f, s, destroyed ? f.kill.t : state.t);
      return { ...pose, destroyed: !!destroyed };
    });
    drawMap({ fight: f, poses, t: state.t, shot: state.studies[pick], tanks: state.tanks });
    sight.draw(poses, state.t, state.studies[pick]);
    const cursor = ui.inst.querySelector('.tks-st-now-line');
    if (cursor) {
      const x = timeX(state.t);
      cursor.setAttribute('x1', x);
      cursor.setAttribute('x2', x);
    }
    drawNow(poses);
  }
  function setPlaying(playing) {
    state.playing = playing;
    for (const { play } of ui.bars) {
      play.querySelector('span').textContent = playing ? 'Pause' : 'Play';
      play.querySelector('path').setAttribute('d', playing ? 'M5 4h5v16H5zM14 4h5v16h-5z' : 'M6 3v18l14-9z');
    }
  }
  function stop() {
    setPlaying(false);
    cancelAnimationFrame(state.raf);
  }
  function play() {
    const f = state.fight;
    if (!f) return;
    if (state.t >= f.duration - 0.05) setTime(0);
    setPlaying(true);
    let last = performance.now();
    const tick = now => {
      if (!state.playing) return;
      const dt = (now - last) / 1000;
      last = now;
      setTime(state.t + dt * state.rate);
      if (state.t >= f.duration) { stop(); return; }
      state.raf = requestAnimationFrame(tick);
    };
    state.raf = requestAnimationFrame(tick);
  }
  function setRate(rate) {
    state.rate = rate;
    for (const { rates } of ui.bars) {
      for (const button of rates) button.setAttribute('aria-pressed', String(Number(button.dataset.rate) === rate));
    }
  }
  for (const { play: button, scrub, rates } of ui.bars) {
    button.addEventListener('click', () => (state.playing ? stop() : play()));
    scrub.addEventListener('input', () => { stop(); setTime(Number(scrub.value)); });
    for (const b of rates) b.addEventListener('click', () => setRate(Number(b.dataset.rate)));
  }
  setRate(state.rate);
  ui.back.addEventListener('click', () => { stop(); deps.back(); });
  root.addEventListener('keydown', e => {
    if (ui.main.hidden || !ui.wait.hidden || e.target.closest('input, textarea, button, a')) return;
    if (e.code === 'Space') { e.preventDefault(); state.playing ? stop() : play(); }
  });

  // --- 01: from above ------------------------------------------------------------------
  function drawNow(poses) {
    const range = Math.hypot(...poses[0].pos.map((v, i) => v - poses[1].pos[i]));
    ui.distance.textContent = poses.some(at => !at.live && !at.destroyed) ? 'Range unavailable' : `${Math.round(range)} m apart`;
    poses.forEach((at, s) => {
      const dead = at.destroyed;
      const hp = dead ? 'Destroyed' : !at.live ? 'Out of view' : at.hp == null ? '' : `${at.hp} HP`;
      const movement = !at.live || dead ? '' : `${n1(at.speed)} m/s${at.pitch != null ? ` · Pitch ${n1(at.pitch)}°` : ''}`;
      const row = ui.now.children[s];
      row.querySelector('strong').textContent = hp;
      row.querySelector('small').textContent = movement;
    });
  }

  function result(st) {
    if (!st.shot.aimed) return 'Other';
    const kill = state.fight.kill;
    if (kill?.side === st.s && kill.shotT === st.t) return 'Kill';
    return st.hit ? 'Hit' : 'Miss';
  }

  // A miss can look like a direct hit in plan view. Say what happened
  // next to the path, including on phones where the log is below the fold.
  function caption(st) {
    if (!st) return state.studies.length ? 'Before the first shot' : 'No shots recorded';
    const tank = state.tanks[st.s];
    const outcome = result(st);
    // Some mod templates contain several words each. The nameplates
    // already identify both vehicles, so keep a long caption to two lines.
    if (state.tanks.join('').length > 24 && (outcome === 'Hit' || outcome === 'Kill')) return `${tank} · ${outcome}`;
    switch (outcome) {
      case 'Other': return `${tank} fired · Target unknown`;
      case 'Kill': return `${tank} destroyed the ${state.tanks[st.o]}`;
      case 'Hit': return `${tank} hit the ${state.tanks[st.o]}`;
      default: {
        const { up, right } = st.miss;
        const vertical = Math.abs(up) >= 0.5 && (up > 0 ? 'high' : 'low');
        const horizontal = Math.abs(right) >= 0.5 && (right > 0 ? 'right' : 'left');
        const where = [vertical, horizontal].filter(Boolean).join(' and ');
        return `${tank} missed${where ? ' ' + where : ''}`;
      }
    }
  }

  function drawShots() {
    ui.other.hidden = !state.studies.some(st => !st.shot.aimed);
    ui.shots.scrollTop = 0;
    ui.shots.innerHTML = state.studies.map((st, i) =>
      `<button type="button" class="tks-st-chip is-${st.s ? 'b' : 'a'}${st.hit ? ' is-hit' : ''}" aria-pressed="false" data-shot="${i}">
        <time>${st.t.toFixed(1)} s</time><b>${esc(state.tanks[st.s])}</b><small>${result(st)}</small>
      </button>`).join('') || '<span class="tks-empty">No shots recorded.</span>';
  }

  function highlightShot() {
    const i = state.pick, st = state.studies[i];
    ui.caption.textContent = caption(st);
    ui.caption.dataset.result = st ? result(st) : '';
    ui.inst.querySelector('.is-picked')?.classList.remove('is-picked');
    ui.inst.querySelector(`[data-shot="${i}"]`)?.classList.add('is-picked');
    ui.prev.disabled = i <= 0;
    ui.next.disabled = i >= state.studies.length - 1;
    ui.step.textContent = st ? `${st.t.toFixed(1)} s · ${state.tanks[st.s]} · ${result(st)}` : caption(st);
    const names = state.names.map((n, i) => `${n}'s ${state.tanks[i]}`);
    ui.shotWords.innerHTML = st ? shotWords(st, names).map(w => `<li>${esc(w)}</li>`).join('') : '';
    ui.shots.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
    if (!st) return;
    const button = ui.shots.children[i];
    button.setAttribute('aria-pressed', 'true');
    const top = button.offsetTop, bottom = top + button.offsetHeight;
    if (top < ui.shots.scrollTop) ui.shots.scrollTop = top;
    else if (bottom > ui.shots.scrollTop + ui.shots.clientHeight) ui.shots.scrollTop = bottom - ui.shots.clientHeight;
  }

  function pickShot(i) {
    if (!state.studies[i]) return;
    stop();
    setTime(state.studies[i].t, i);
  }
  ui.shots.addEventListener('click', e => {
    const b = e.target.closest('button[data-shot]');
    if (b) pickShot(Number(b.dataset.shot));
  });
  ui.prev.addEventListener('click', () => pickShot(state.pick - 1));
  ui.next.addEventListener('click', () => pickShot(state.pick + 1));

  // --- 03: the instruments -----------------------------------------------------------------
  const IW = 760, IH = 330, L = 46, R = 12;
  const timeX = t => L + (t / state.fight.duration) * (IW - L - R);
  function drawInstruments() {
    const f = state.fight, tl = state.tl;
    if (!tl.length) { ui.inst.innerHTML = ''; return; }
    const T = f.duration;
    const x = timeX;
    const lanes = [
      { key: 'speed', label: 'Speed, m/s', top: 10, h: 90, get: (r, s) => r.speed[s], min: 0 },
      { key: 'pitch', label: 'Hull pitch, deg', top: 120, h: 90, get: (r, s) => r.pitch[s], sym: true },
      { key: 'range', label: 'Range, m', top: 230, h: 80, get: r => r.range, min: 0, one: true },
    ];
    let svg = '';
    for (const lane of lanes) {
      const vals = tl.flatMap(r => (lane.one ? [lane.get(r)] : [lane.get(r, 0), lane.get(r, 1)])).filter(v => v != null && Number.isFinite(v));
      svg += `<text class="tks-st-lane" x="${L}" y="${lane.top - 1}">${lane.label}</text>`;
      if (!vals.length) { svg += `<text class="tks-st-empty" x="${L + 8}" y="${lane.top + lane.h / 2}">Not in this fight's file yet</text>`; continue; }
      let lo = lane.min ?? Math.min(...vals), hi = Math.max(...vals);
      if (lane.sym) { const m = Math.max(2, ...vals.map(Math.abs)); lo = -m; hi = m; }
      if (hi - lo < 1) hi = lo + 1;
      const y = v => lane.top + 6 + (1 - (v - lo) / (hi - lo)) * (lane.h - 8);
      svg += `<rect class="tks-st-lane-bg" x="${L}" y="${lane.top + 2}" width="${IW - L - R}" height="${lane.h}"/>`
        + `<text class="tks-tick" x="${L - 6}" y="${n1(y(hi) + 4)}" text-anchor="end">${n1(hi)}</text><text class="tks-tick" x="${L - 6}" y="${n1(y(lo) + 4)}" text-anchor="end">${n1(lo)}</text>`;
      if (lane.sym) svg += `<line class="tks-st-zero" x1="${L}" x2="${IW - R}" y1="${n1(y(0))}" y2="${n1(y(0))}"/>`;
      const series = lane.one ? [[null, r => lane.get(r)]] : [[0, r => lane.get(r, 0)], [1, r => lane.get(r, 1)]];
      for (const [s, get] of series) {
        let d = '', pen = false;
        for (const r of tl) {
          const v = get(r);
          if (v == null || !Number.isFinite(v)) { pen = false; continue; }
          d += `${pen ? 'L' : 'M'}${n1(x(r.t))} ${n1(y(v))}`;
          pen = true;
        }
        svg += `<path class="tks-st-line" d="${d}" stroke="${s == null ? 'var(--mm-ink-soft)' : COLORS[s]}"/>`;
      }
    }
    for (const [i, st] of state.studies.entries()) {
      svg += `<line class="tks-st-mark${st.hit ? ' is-hit' : ''}" data-shot="${i}" x1="${n1(x(st.t))}" x2="${n1(x(st.t))}" y1="8" y2="${IH - 18}" stroke="${COLORS[st.s]}"/>`;
    }
    if (f.kill) svg += `<text class="tks-st-lane" x="${n1(x(f.kill.t))}" y="${IH - 4}" text-anchor="middle">kill</text>`;
    svg += `<line class="tks-st-now-line" x1="${n1(x(state.t))}" x2="${n1(x(state.t))}" y1="4" y2="${IH - 16}"/>`;
    for (let t = 0; t <= T; t += T > 40 ? 10 : 5) {
      if (f.kill && Math.abs(x(f.kill.t) - x(t)) < 32) continue;
      svg += `<text class="tks-tick" x="${n1(x(t))}" y="${IH - 4}" text-anchor="middle">${t} s</text>`;
    }
    ui.inst.innerHTML = svg;
  }
  ui.inst.addEventListener('click', e => {
    const mark = e.target.closest('[data-shot]');
    if (mark) { pickShot(Number(mark.dataset.shot)); return; }
    const f = state.fight;
    if (!f) return;
    const r = ui.inst.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width * IW;
    stop();
    setTime((px - L) / (IW - L - R) * f.duration);
  });

  return {
    open,
    close() { ++state.ticket; stop(); sight.close(); },
    get state() { return { id: state.fight?.id ?? null, t: state.t, pick: state.pick, shots: state.studies.length,
      words: state.studies[state.pick] ? shotWords(state.studies[state.pick], state.names) : [] }; },
  };
}

export { LIFT };
