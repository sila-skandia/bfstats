// Reactions and comments on a Short (features/replay-shorts, "Reactions and
// comments"), in the Shorts player (play/replay-shorts.js).
//
// Each Short carries a bar under its words: the reactions a recording's
// comments take (comment-reactions.js: a Like, the others as chips, a picker
// for the rest), and a Comments button with the count. The button opens a
// sheet over the player, from the bottom on a phone and down the right side
// on a wide screen, that follows the Short on screen: its comments newest
// first, a page at a time, and a box to write one as one of the account's
// linked in-game names. Signed out, a click on either asks to sign in.

import { ago, count } from '../recordings-api.js';
import { reactionBar } from '../comment-reactions.js';
import { decodePlayerName } from '../vehicle-players.js';

const PAGE = 20;
const MAX_COMMENT = 1000;
const POST_AS_KEY = 'bf42-mesh-post-as';

/** What the Comments button says: `Comment` with none, else the count. */
export const commentsLabel = n => (Number(n) > 0 ? String(Math.floor(Number(n))) : 'Comment');

/** The name a comment goes up as: the one last used, else the in-game name
 *  this browser plays as, else the account's first. Null with none linked. */
export function postingName(names, { preferred = '', playing = '' } = {}) {
  const list = (names ?? []).filter(Boolean);
  if (!list.length) return null;
  for (const want of [preferred, playing]) {
    const hit = want && list.find(n => n.toLowerCase() === String(want).toLowerCase());
    if (hit) return hit;
  }
  return list[0];
}

const ICON = {
  comment: '<path d="M2.4 3.6h11.2v7.2H7.4l-3 2.6v-2.6h-2z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
  close: '<path d="M3.5 3.5l9 9M12.5 3.5l-9 9" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
  bin: '<path d="M2.8 4.4h10.4M6.2 4.4V2.9h3.6v1.5M4.2 4.4l.7 8.7h6.2l.7-8.7" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
  user: '<circle cx="8" cy="5.4" r="2.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M2.8 13.4a5.2 5.2 0 0 1 10.4 0" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
};
const icon = name => `<svg viewBox="0 0 16 16" aria-hidden="true">${ICON[name] ?? ''}</svg>`;

const STYLE = `
.rs-social { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; text-shadow: none; }
.rs-social .cr-bar { margin: 0; }
.rs-social .cr-btn { height: 28px; padding: 0 9px; border-radius: 14px; background: rgba(14, 14, 12, .62);
  border-color: rgba(200, 194, 152, .34); color: #eeecd9; font-size: 12px; }
.rs-social .cr-btn.mine { background: rgba(232, 195, 90, .2); }
.rs-social .cr-add { width: 32px; padding: 0; }
.rs-social .cr-glyph { width: 16px; height: 16px; }
.rs-talk { appearance: none; display: inline-flex; align-items: center; gap: 6px; height: 28px; margin: 0; padding: 0 11px 0 9px;
  border: 1px solid rgba(200, 194, 152, .34); border-radius: 14px; background: rgba(14, 14, 12, .62); color: #eeecd9;
  font: 700 12px/1 ui-monospace, 'SF Mono', Menlo, monospace; font-variant-numeric: tabular-nums; cursor: pointer;
  transition: border-color .15s ease, background-color .15s ease, color .15s ease; }
.rs-talk svg { width: 15px; height: 15px; }
.rs-talk:hover { border-color: rgba(200, 194, 152, .6); }
.rs-talk:focus-visible { outline: 2px solid rgba(232, 195, 90, .8); outline-offset: 1px; }
.rs-talk[aria-expanded="true"] { border-color: rgba(232, 195, 90, .72); background: rgba(232, 195, 90, .16); color: #f2d98e; }

.rs-sheet { position: absolute; left: 0; right: 0; bottom: 0; z-index: 4; display: grid; grid-template-rows: auto minmax(0, 1fr) auto;
  height: min(64%, 560px); border: 1px solid rgba(200, 194, 152, .26); border-bottom: 0; border-radius: 14px 14px 0 0;
  background: rgba(16, 16, 13, .96); box-shadow: 0 -10px 30px rgba(0, 0, 0, .5); color: #eeecd9;
  transform: translateY(0); transition: transform .24s cubic-bezier(.2, .8, .3, 1), visibility 0s;
  -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }
.rs-sheet[aria-hidden="true"] { transform: translateY(102%); visibility: hidden; transition: transform .2s ease-in, visibility 0s .2s; }
.rs-sheet-head { display: flex; align-items: center; gap: 10px; padding: 12px 12px 10px 16px; border-bottom: 1px solid rgba(200, 194, 152, .16); }
.rs-sheet-head h2 { flex: 1; margin: 0; font: 800 12px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .14em; text-transform: uppercase; }
.rs-sheet-close { appearance: none; display: grid; place-items: center; width: 32px; height: 32px; margin: 0; padding: 0; border: 0;
  border-radius: 50%; background: none; color: inherit; cursor: pointer; opacity: .7; }
.rs-sheet-close:hover, .rs-sheet-close:focus-visible { opacity: 1; background: rgba(255, 255, 255, .06); outline: none; }
.rs-sheet-close svg { width: 15px; height: 15px; }
.rs-sheet-body { overflow-y: auto; overscroll-behavior: contain; padding: 4px 16px 10px; }
.rs-comments-list { margin: 0; padding: 0; list-style: none; }
.rs-comment { display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; gap: 1px 10px; padding: 10px 0;
  border-bottom: 1px solid rgba(200, 194, 152, .1); }
.rs-comment:last-child { border-bottom: 0; }
.rs-avatar { grid-row: span 2; display: grid; place-items: center; width: 28px; height: 28px; border-radius: 50%;
  background: rgba(163, 156, 108, .22); color: #e8e2c0; font: 800 12px/1 'Trebuchet MS', sans-serif; text-transform: uppercase; }
.rs-comment-who { color: #a9a690; font-size: 11.5px; }
.rs-comment-who b { color: #eeecd9; margin-right: 6px; font-size: 12.5px; }
.rs-comment-text { grid-column: 2 / -1; margin: 2px 0 0; font-size: 13px; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere;
  -webkit-user-select: text; user-select: text; }
.rs-comment-remove { appearance: none; grid-row: 1; grid-column: 3; display: grid; place-items: center; width: 26px; height: 22px; margin: 0;
  padding: 0; border: 0; border-radius: 4px; background: none; color: #a9a690; cursor: pointer; }
.rs-comment-remove:hover, .rs-comment-remove:focus-visible { color: #ffb4ab; background: rgba(224, 102, 90, .12); outline: none; }
.rs-comment-remove svg { width: 13px; height: 13px; }
.rs-sheet-status { padding: 22px 0; color: #a9a690; text-align: center; font-size: 12.5px; }
.rs-sheet-more { display: block; margin: 8px auto 4px; }
.rs-sheet-foot { padding: 10px 12px max(12px, env(safe-area-inset-bottom)); border-top: 1px solid rgba(200, 194, 152, .16); }
.rs-compose { display: grid; gap: 8px; }
.rs-compose textarea { width: 100%; min-height: 40px; max-height: 120px; resize: none; padding: 9px 11px; border: 1px solid rgba(200, 194, 152, .3);
  border-radius: 8px; background: rgba(0, 0, 0, .35); color: #eeecd9; font: 13px/1.4 'Trebuchet MS', 'Segoe UI', sans-serif; }
.rs-compose textarea:focus { outline: none; border-color: rgba(232, 195, 90, .7); }
.rs-compose-row { display: flex; align-items: center; gap: 8px; }
.rs-compose-row .rs-hint { flex: 1; min-width: 0; color: #a9a690; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rs-compose select, .rs-compose input { height: 30px; min-width: 0; padding: 0 8px; border: 1px solid rgba(200, 194, 152, .3); border-radius: 6px;
  background: #1b1b17; color: #eeecd9; font: 12.5px/1 'Trebuchet MS', 'Segoe UI', sans-serif; }
.rs-compose input { flex: 1; }
.rs-pill { appearance: none; display: inline-flex; align-items: center; gap: 6px; height: 30px; margin: 0; padding: 0 13px;
  border: 1px solid #a39c6c; border-radius: 6px; background: #a39c6c; color: #15150e; cursor: pointer;
  font: 800 11px/1 'Trebuchet MS', 'Segoe UI', sans-serif; letter-spacing: .1em; text-transform: uppercase; white-space: nowrap; }
.rs-pill.quiet { background: none; color: #eeecd9; border-color: rgba(200, 194, 152, .4); }
.rs-pill:hover:not(:disabled) { background: #b9b38a; border-color: #b9b38a; }
.rs-pill.quiet:hover:not(:disabled) { background: rgba(255, 255, 255, .06); border-color: rgba(200, 194, 152, .7); }
.rs-pill:focus-visible { outline: 1px solid #e8c35a; outline-offset: 2px; }
.rs-pill:disabled { opacity: .55; cursor: progress; }
.rs-pill svg { width: 13px; height: 13px; }
.rs-signin-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; font-size: 12.5px; color: #c9c5ab; }
/* A wide screen: the sheet down the right, beside the Short rather than over it. */
@media (min-width: 900px) and (min-aspect-ratio: 1/1) {
  .rs-sheet { left: auto; top: 0; width: 380px; height: auto; border: 0; border-left: 1px solid rgba(200, 194, 152, .22); border-radius: 0;
    box-shadow: -10px 0 30px rgba(0, 0, 0, .45); padding-top: env(safe-area-inset-top); }
  .rs-sheet[aria-hidden="true"] { transform: translateX(102%); }
  /* The Short, its arrows and its buttons move over to make room. */
  .rs-player.rs-talking .rs-nav { right: 398px; }
  .rs-player.rs-talking .rs-track { right: 380px; }
  .rs-player.rs-talking .rs-top { right: 392px; }
  .rs-player.rs-talking .rs-count { left: calc(50% - 190px); }
}
@media (prefers-reduced-motion: reduce) {
  .rs-sheet, .rs-sheet[aria-hidden="true"] { transition: none; }
}
`;

function injectStyle() {
  if (typeof document === 'undefined' || document.getElementById('rs-social-style')) return;
  const style = document.createElement('style');
  style.id = 'rs-social-style';
  style.textContent = STYLE;
  document.head.append(style);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function pill(className, label, onClick, iconName) {
  const b = el('button', `rs-pill${className ? ` ${className}` : ''}`);
  b.type = 'button';
  if (iconName) b.innerHTML = icon(iconName);
  b.append(label);
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

/**
 * The player's reactions and comments.
 *
 * - `api()`: the recordings-api.js client (null before the strip has one).
 * - `overlay`: the player, which the sheet goes in.
 * - `toast(text)`: says a refusal.
 * - `playing()`: the in-game name this browser plays as, the default to post as.
 *
 * `bar(short)` is a Short's row of reactions and its Comments button;
 * `follow(short)` tells the sheet which Short is on screen; `close()` shuts
 * the sheet, answering whether it was open.
 */
export function createShortSocial({ api: apiOf, overlay, toast = () => {}, playing = () => '' }) {
  injectStyle();
  const sheet = el('section', 'rs-sheet');
  sheet.setAttribute('aria-hidden', 'true');
  sheet.setAttribute('aria-label', 'Comments');
  sheet.inert = true;
  const head = el('div', 'rs-sheet-head');
  const title = el('h2', '', 'Comments');
  title.id = 'rs-sheet-title';
  sheet.setAttribute('aria-labelledby', title.id);
  const shut = el('button', 'rs-sheet-close');
  shut.type = 'button';
  shut.innerHTML = icon('close');
  shut.setAttribute('aria-label', 'Close the comments');
  shut.title = 'Close the comments';
  shut.addEventListener('click', () => close());
  head.append(title, shut);
  const body = el('div', 'rs-sheet-body');
  const foot = el('div', 'rs-sheet-foot');
  sheet.append(head, body, foot);
  overlay.append(sheet);

  // The sheet's own clicks and keys stay in it: a click there is not a pause.
  sheet.addEventListener('click', e => e.stopPropagation());

  const bars = new Map();   // slug -> { short, row, talk, reactions: { reactions }, loaded }
  let current = null;       // the Short on screen
  let shown = null;         // the Short the sheet holds comments of
  let open = false;
  let comments = [];
  let total = 0;
  let page = 0;
  let pages = 1;
  let loading = 0;
  let viewer = null;
  let viewerAsked = null;

  const api = () => apiOf() ?? null;
  const writable = () => Boolean(api()?.canWrite);

  function viewerOf({ fresh = false } = {}) {
    const client = api();
    if (!client?.viewer) return Promise.resolve(null);
    if (!viewerAsked || fresh) {
      viewerAsked = client.viewer({ fresh }).then(v => { viewer = v; return v; }, () => null);
    }
    return viewerAsked;
  }

  /** Signs in: on this site, off to the sign-in page and back to this Short;
   *  against a local API, the dev sign-in at once. */
  function signIn() {
    const client = api();
    if (!client?.signIn) return;
    Promise.resolve(client.signIn()).then(done => {
      if (!done) return;
      viewerAsked = null;
      for (const entry of bars.values()) entry.loaded = false;
      if (current) loadReactions(bars.get(current.slug), { fresh: true });
      if (open) renderFoot();
    }).catch(error => toast(error?.message || 'Signing in did not work.'));
  }

  // --- reactions --------------------------------------------------------------

  function drawReactions(entry) {
    const client = api();
    const slug = entry.short.slug;
    const next = reactionBar(entry.reactions, {
      react: writable() ? (kind, give) => client.reactShort(slug, kind, give) : null,
      canReact: () => Boolean(api()?.signedIn),
      signIn: () => signIn(),
      failed: message => toast(message),
    });
    next.setAttribute('aria-label', 'Reactions to this Short');
    if (entry.barEl) entry.barEl.replaceWith(next);
    else entry.row.prepend(next);
    entry.barEl = next;
  }

  async function loadReactions(entry, { fresh = false } = {}) {
    const client = api();
    if (!entry || !client?.shortReactions || (entry.loaded && !fresh)) return;
    entry.loaded = true;
    try {
      const answer = await client.shortReactions(entry.short.slug);
      if (Array.isArray(answer)) {
        entry.reactions.reactions = answer;
        drawReactions(entry);
      }
    } catch (error) {
      entry.loaded = false;
      console.warn('short-social: a Short\'s reactions', error);
    }
  }

  function renderTalk(entry) {
    const n = entry.short.commentCount ?? 0;
    entry.talk.innerHTML = icon('comment');
    entry.talk.append(commentsLabel(n));
    const said = n ? `${count(n, 'comment')}: read or write one` : 'Write a comment';
    entry.talk.setAttribute('aria-label', said);
    entry.talk.title = said;
    entry.talk.setAttribute('aria-expanded', String(open && shown?.slug === entry.short.slug));
  }

  /** A Short's row: its reactions and its Comments button. */
  function bar(short) {
    const row = el('div', 'rs-social');
    const talk = el('button', 'rs-talk');
    talk.type = 'button';
    talk.setAttribute('aria-controls', 'rs-sheet');
    const entry = { short, row, talk, barEl: null, reactions: { reactions: [] }, loaded: false };
    bars.set(short.slug, entry);
    talk.addEventListener('click', e => {
      e.stopPropagation();
      if (open && shown?.slug === short.slug) close();
      else show(short);
    });
    row.append(talk);
    drawReactions(entry);
    renderTalk(entry);
    // A click in the row is the row's, never the picture's pause.
    row.addEventListener('click', e => e.stopPropagation());
    return row;
  }

  // --- the sheet ------------------------------------------------------------

  function show(short) {
    open = true;
    sheet.id = 'rs-sheet';
    sheet.setAttribute('aria-hidden', 'false');
    sheet.inert = false;
    overlay.classList.add('rs-talking');
    if (shown?.slug !== short.slug) load(short, true);
    else renderBody();
    renderFoot();
    for (const entry of bars.values()) renderTalk(entry);
    requestAnimationFrame(() => (foot.querySelector('textarea') ?? shut).focus({ preventScroll: true }));
  }

  /** Shuts the sheet; true when it was open. */
  function close() {
    if (!open) return false;
    open = false;
    sheet.setAttribute('aria-hidden', 'true');
    sheet.inert = true;
    overlay.classList.remove('rs-talking');
    for (const entry of bars.values()) renderTalk(entry);
    const talk = shown && bars.get(shown.slug)?.talk;
    if (talk?.isConnected && sheet.contains(document.activeElement)) talk.focus({ preventScroll: true });
    return true;
  }

  /** The Short on screen: an open sheet moves on to its comments. */
  function follow(short) {
    current = short;
    if (!short) return;
    loadReactions(bars.get(short.slug));
    if (open && shown?.slug !== short.slug) {
      load(short, true);
      renderFoot();
      for (const entry of bars.values()) renderTalk(entry);
    }
  }

  async function load(short, fresh) {
    const client = api();
    if (!client?.shortComments) return;
    if (fresh) {
      shown = short;
      comments = [];
      total = short.commentCount ?? 0;
      page = 0;
      pages = 1;
    }
    const mine = ++loading;
    renderBody(true);
    try {
      const answer = await client.shortComments(short.slug, { page: page + 1, pageSize: PAGE });
      if (mine !== loading || shown?.slug !== short.slug) return;
      comments = [...comments, ...(answer?.items ?? []).filter(c => !comments.some(o => o.id === c.id))];
      total = answer?.totalCount ?? comments.length;
      page = answer?.page ?? page + 1;
      pages = answer?.totalPages ?? page;
      setCount(short, total);
      renderBody();
    } catch (error) {
      if (mine !== loading) return;
      console.warn('short-social: a Short\'s comments', error);
      renderBody(false, 'The comments did not load.');
    }
  }

  function setCount(short, n) {
    short.commentCount = n;
    const entry = bars.get(short.slug);
    if (entry) {
      entry.short.commentCount = n;
      renderTalk(entry);
    }
    title.textContent = n ? count(n, 'comment') : 'Comments';
  }

  function renderBody(busy = false, failed = '') {
    body.replaceChildren();
    title.textContent = total ? count(total, 'comment') : 'Comments';
    if (comments.length) {
      const list = el('ol', 'rs-comments-list');
      for (const comment of comments) list.append(item(comment));
      body.append(list);
    }
    if (failed) body.append(el('div', 'rs-sheet-status', failed));
    else if (busy && !comments.length) body.append(el('div', 'rs-sheet-status', 'Loading the comments...'));
    else if (!comments.length) body.append(el('div', 'rs-sheet-status', 'No comments yet. Say what you thought of it.'));
    if (!busy && !failed && page < pages) {
      const more = pill('quiet rs-sheet-more', 'More comments', () => shown && load(shown, false));
      body.append(more);
    }
  }

  function item(comment) {
    const li = el('li', 'rs-comment');
    const name = decodePlayerName(comment.authorName || '');
    const avatar = el('span', 'rs-avatar', (name || '?').trim().charAt(0));
    avatar.setAttribute('aria-hidden', 'true');
    const who = el('div', 'rs-comment-who');
    who.append(el('b', '', name), document.createTextNode(ago(comment.createdAt)));
    li.append(avatar, who);
    if (comment.canDelete && writable()) {
      const remove = el('button', 'rs-comment-remove');
      remove.type = 'button';
      remove.innerHTML = icon('bin');
      remove.title = 'Remove this comment';
      remove.setAttribute('aria-label', `Remove ${name}'s comment`);
      remove.addEventListener('click', async () => {
        const short = shown;
        if (!short) return;
        remove.disabled = true;
        try {
          await api().removeShortComment(short.slug, comment.id);
          comments = comments.filter(c => c.id !== comment.id);
          total = Math.max(0, total - 1);
          setCount(short, total);
          renderBody();
        } catch (error) {
          remove.disabled = false;
          toast(error?.message || 'That comment could not be removed.');
        }
      });
      li.append(remove);
    }
    li.append(el('p', 'rs-comment-text', comment.content));
    return li;
  }

  /** The foot: the box to write in, or what it takes to get there. */
  async function renderFoot() {
    foot.replaceChildren();
    const client = api();
    if (!client || !writable()) {
      foot.hidden = true;
      return;
    }
    foot.hidden = false;
    if (!client.signedIn && !(await client.ready?.().catch(() => false))) {
      const row = el('div', 'rs-signin-row');
      row.append(el('span', '', 'Sign in to comment.'),
        pill('', client.mode === 'local' ? 'Sign in (dev)' : 'Sign in', () => signIn(), 'user'));
      foot.replaceChildren(row);
      return;
    }
    const who = await viewerOf();
    const names = who?.names ?? [];
    if (!names.length) {
      foot.replaceChildren(linkNameForm());
      return;
    }
    foot.replaceChildren(composer(names));
  }

  function composer(names) {
    const form = el('form', 'rs-compose');
    const text = el('textarea');
    text.maxLength = MAX_COMMENT;
    text.rows = 1;
    text.placeholder = 'Add a comment';
    text.setAttribute('aria-label', 'Comment on this Short');
    const row = el('div', 'rs-compose-row');
    const as = el('select');
    as.setAttribute('aria-label', 'Post as');
    for (const name of names) as.append(new Option(decodePlayerName(name), name));
    let preferred = '';
    try { preferred = localStorage.getItem(POST_AS_KEY) || ''; } catch {}
    as.value = postingName(names, { preferred, playing: playing() }) ?? names[0];
    as.disabled = names.length === 1;
    const hint = el('span', 'rs-hint', 'Posting as');
    const post = pill('', 'Post', null);
    post.type = 'submit';
    row.append(hint, as, post);
    form.append(text, row);
    // The box grows with what is written, to a few lines.
    text.addEventListener('input', () => {
      text.style.height = 'auto';
      text.style.height = `${Math.min(text.scrollHeight, 120)}px`;
    });
    text.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
    });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const short = shown;
      if (!short || !text.value.trim()) return;
      post.disabled = true;
      try {
        const comment = await api().commentShort(short.slug, text.value, as.value);
        try { localStorage.setItem(POST_AS_KEY, as.value); } catch {}
        text.value = '';
        text.style.height = '';
        if (shown?.slug === short.slug) {
          comments = [comment, ...comments];
          total += 1;
          setCount(short, total);
          renderBody();
          body.scrollTop = 0;
        } else {
          // The sheet moved on to another Short while this one went up.
          const entry = bars.get(short.slug);
          short.commentCount = (short.commentCount ?? 0) + 1;
          if (entry) renderTalk(entry);
        }
      } catch (error) {
        toast(error?.message || 'That comment did not go up.');
      } finally {
        post.disabled = false;
        text.focus({ preventScroll: true });
      }
    });
    return form;
  }

  /** The account has no in-game name to post as: link one, and carry on. */
  function linkNameForm() {
    const form = el('form', 'rs-compose');
    form.append(el('div', 'rs-signin-row', 'Comments go up under your in-game name.'));
    const row = el('div', 'rs-compose-row');
    const input = el('input');
    input.maxLength = 32;
    input.placeholder = 'Your in-game name';
    input.setAttribute('aria-label', 'Your in-game name');
    const name = playing();
    if (name && name !== 'Player') input.value = name;
    const save = pill('', 'Use this name', null);
    save.type = 'submit';
    row.append(input, save);
    form.append(row);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const wanted = input.value.trim();
      if (!wanted) return;
      save.disabled = true;
      try {
        viewer = await api().linkName(wanted);
        viewerAsked = Promise.resolve(viewer);
        try { localStorage.setItem(POST_AS_KEY, wanted); } catch {}
        renderFoot();
      } catch (error) {
        save.disabled = false;
        toast(error?.message || 'That name could not be linked.');
      }
    });
    return form;
  }

  /** Forgets the Shorts the player let go of. */
  function reset() {
    close();
    bars.clear();
    shown = null;
    current = null;
    comments = [];
  }

  return {
    bar,
    follow,
    close,
    reset,
    get isOpen() { return open; },
    element: sheet,
  };
}
