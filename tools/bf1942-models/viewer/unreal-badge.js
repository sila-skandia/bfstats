// Shorts filmed in Unreal and recordings made by the Unreal client share the
// same badge and preview. Compact controls link straight to the project.
import { VIEWER_ROOT } from './viewer-root.js';

const REMASTER = 'https://bf42remastered.com/';
const AVAILABILITY = 'Available now';

const STYLE = `
.rs-origin { position: relative; display: inline-flex; }
.rs-origin-button { border: 1px solid #e6bd62; border-radius: 4px; padding: 4px 7px; min-height: 24px;
  color: #ffe5aa; background: #2c2315; cursor: pointer; font: 800 10px/1 'Trebuchet MS', sans-serif;
  text-transform: uppercase; letter-spacing: .09em; }
.rs-origin-button:hover, .rs-origin-button:focus-visible { background: #49391e; outline: 2px solid #ffda86; outline-offset: 1px; }
.rs-origin-preview { position: absolute; z-index: 3; top: 100%; left: 0; width: 112px; padding: 7px;
  border-radius: 4px; background: #181812; color: #fff1cf; font: 600 11px/1.4 'Trebuchet MS', sans-serif; display: none; }
.rs-origin:has(:focus-visible) .rs-origin-preview { display: block; }
@media (hover: hover) { .rs-origin:hover .rs-origin-preview { display: block; } }
.rs-remaster-dialog { box-sizing: border-box; width: min(540px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); overflow: auto; padding: clamp(14px, 4vw, 22px); border: 1px solid #9d8754;
  border-radius: 9px; color: #f5efdf; background: #201f19; font: 14px/1.5 'Trebuchet MS', sans-serif; text-align: left; text-shadow: none; }
.rs-remaster-dialog::backdrop { background: rgb(0 0 0 / .65); }
.rs-remaster-dialog small { color: #f3ce7b; font-weight: 800; text-transform: uppercase; letter-spacing: .1em; }
.rs-remaster-dialog h2 { font: bold 22px/1.15 'Trebuchet MS', sans-serif; margin: 10px 0; }
.rs-remaster-dialog p { margin: 0 0 18px; }
.rs-remaster-image { display: block; margin: 14px 0; border-radius: 5px; cursor: zoom-in; }
.rs-remaster-image:focus-visible { outline: 2px solid #ffda86; outline-offset: 2px; }
.rs-remaster-image img { position: static; display: block; width: 100%; height: auto; border-radius: inherit; }
.rs-remaster-dialog a { color: #ffda86; }
.rs-remaster-dialog button { float: right; color: inherit; background: transparent; border: 1px solid #877b60; border-radius: 4px; padding: 5px 10px; cursor: pointer; }
a.rs-origin-button { display: inline-flex; align-items: center; text-decoration: none; }
`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function ensureStyle() {
  if (document.getElementById('rs-origin-style')) return;
  const style = el('style', '', STYLE);
  style.id = 'rs-origin-style';
  document.head.append(style);
}

export function unrealLink() {
  ensureStyle();
  const link = el('a', 'rs-origin-button', 'Unreal');
  link.href = REMASTER;
  link.target = '_blank';
  link.rel = 'noopener';
  link.title = 'Recorded in Unreal Engine 5 · Visit BF42 Remastered';
  return link;
}

export function unrealBadge({ filmedShort = false } = {}) {
  ensureStyle();
  const origin = el('span', 'rs-origin');
  const button = el('button', 'rs-origin-button', 'Unreal');
  button.type = 'button';
  button.setAttribute('aria-label', 'About Battlefield 1942 in Unreal Engine');
  button.setAttribute('aria-haspopup', 'dialog');
  const preview = el('span', 'rs-origin-preview', `${AVAILABILITY} · Battlefield 1942 in Unreal Engine`);
  preview.setAttribute('aria-hidden', 'true');
  origin.append(button, preview);
  button.addEventListener('click', () => {
    const dialog = el('dialog', 'rs-remaster-dialog');
    const title = 'Battlefield 1942 in Unreal Engine';
    const description = filmedShort
      ? "This Short was filmed with the Battlefield 1942 Unreal Engine 5 remaster."
      : "This recording was made with the Battlefield 1942 Unreal Engine 5 remaster.";
    dialog.setAttribute('aria-label', title);
    const water = el('a', 'rs-remaster-image');
    water.href = new URL('play/coral-sea-landing-craft-full.webp', VIEWER_ROOT).href;
    water.target = '_blank';
    water.rel = 'noopener';
    water.title = 'Open full-resolution image in a new tab';
    water.setAttribute('aria-label', 'Open the full-resolution Coral Sea comparison in a new tab');
    const still = el('img');
    still.width = 1080;
    still.height = 540;
    still.alt = 'A parachute descends over the stern of a carrier, seen across the water from a landing craft on Coral Sea.';
    still.src = new URL('play/coral-sea-landing-craft.webp', VIEWER_ROOT).href;
    water.append(still);
    const link = el('a', '', 'Visit BF42 Remastered');
    link.href = REMASTER;
    link.target = '_blank';
    link.rel = 'noopener';
    const close = el('button', '', 'Close');
    close.type = 'button';
    close.addEventListener('click', () => dialog.close());
    dialog.append(el('small', '', AVAILABILITY), el('h2', '', title), water,
      el('p', '', `${description} Download it now and we'll see you on the battlefield.`), link, close);
    dialog.addEventListener('keydown', event => event.stopPropagation());
    dialog.addEventListener('wheel', event => event.stopPropagation(), { passive: true });
    dialog.addEventListener('click', event => {
      event.stopPropagation();
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
    });
    dialog.addEventListener('close', () => { dialog.remove(); button.focus({ preventScroll: true }); });
    origin.after(dialog);
    dialog.showModal();
    close.focus();
  });
  return origin;
}
