// The control map: the layer between raw devices and the engine's input
// channels that the page used to be missing. The game builds its from the
// profile's `Controls/{Common,Infantry,Air,Land}.con` (four text files of
// `ControlMap.*` lines); this module parses the same grammar, ships the
// game's own defaults (`controls-defaults.js`, baked from the install by
// `extract_profile_controls.py`), accepts an imported player profile over
// them, and answers the rest of the page's questions in the game's own
// vocabulary — triggers (`c_PIMap`), never `event.code` literals.
//
// Device model: `IDFKeyboard` is the browser keyboard (`IDKey_*` names a
// DirectInput scancode, the same physical-key identity as `event.code`),
// `IDFMouse` is the pointer (mouse-button and wheel bindings — the page's
// mouse stages keep their own plumbing; its axes are converted by
// mouse-input.js, and `axis(trigger, mouse)` folds that pumped pair into any
// other channel the map binds them to: the Air map's stick), and
// `IDFGameController_0` is the first gamepad the browser
// reports, polled once a frame (`pollGamepad`) for button levels, edges and
// axis values. A joystick therefore lands on the same channels the profile
// bound: the Air map's `IDAxis_0..3` are the stick's roll/pitch/yaw/throttle.
//
// Slots: the engine keeps two mappings per channel, a primary and a
// secondary (`AxisRemap`, 0xa8 bytes: two `AxisMapping`s at +0 and +0x50),
// and the `.con` line's last flag says which one it fills
// (`ControlMap::addAxisMapping` lnxded 0x083f0a50 and 0x083f1430: the
// trailing bool picks +0x50). A later line for a slot replaces the earlier
// one, and a secondary line for a channel with no primary yet is refused
// (ledger MLK-15). `ControlMap::update` (lnxded 0x083f1d70, client twin
// 0x0061bef0) resolves both and keeps the one of larger magnitude, the
// primary on a tie: a channel's two devices never add (MLK-9), on foot, in a
// vehicle and in the air alike.
//
// Context overlay: the engine merges the game map (`c_GI*`) and the common
// player map under one context map — Infantry on foot, Air in an aircraft,
// Land (and sea) everywhere else seated. Identical bindings repeated across
// the files (every context file restates the common section) dedupe on the
// binding's identity, so an axis is never summed twice.

import { GameConsole } from './console.js';
import { CONTROLS_DEFAULTS } from './controls-defaults.js';
import { createDraft, inputLabel, readBoxes, rowId } from './controls-edit.js';
import { describeSeat, seatProfile } from './mouse-look-key.js';

const STORAGE_KEY = 'viewer.controls.profile';

// Browser defaults live outside the two editable .con slots. In particular
// a pilot already has both mouse and arrows there. Keep the player's files
// unchanged, and defer to both ends of any explicit controller binding.
function gamepadLayout(context, bindings) {
  const buttons = { c_GIInGameMenu: 9 };
  const axes = {};
  if (context) {
    Object.assign(buttons, {
      c_PIUse: 3, c_PIPrevItem: 4, c_PINextItem: 5, c_PIAltFire: 6, c_PIFire: 7,
      c_PIShowScoreBoard: 8, c_PIToggleCameraMode: 11, c_PIMap: 12, c_PIZoomMap: 15,
    });
    if (context === 'infantry') Object.assign(buttons, {
      c_PIAction: 0, c_PICrouch: 1, c_PIReload: 2, c_PIWalk: 10,
      c_PILie: 13, c_PIDrop: 14,
    });
    if (context === 'air') buttons.c_PIMouseLook = 10;
    axes.c_PIYaw = { axis: 0 };
    axes.c_PIThrottle = { axis: 1, invert: true };
    axes.c_PIMouseLookX = { axis: 2 };
    axes.c_PIMouseLookY = { axis: 3 };
    if (context === 'air') {
      axes.c_PIRoll = { axis: 2 };
      axes.c_PIPitch = { axis: 3, invert: true };
    }
  }
  for (const b of bindings) {
    for (const part of b.parts ?? [b]) {
      if (part?.device !== 'controller' || part.index !== 0) continue;
      delete buttons[b.trigger];
      delete axes[b.trigger];
      for (const [name, button] of Object.entries(buttons)) {
        if (button === part.button) delete buttons[name];
      }
      for (const [name, slot] of Object.entries(axes)) {
        if (slot.axis === part.axis) delete axes[name];
      }
    }
  }
  return { buttons, axes };
}

// Chromium on Android also puts unrecognised controllers' sticks and
// triggers in the standard positions, but may leave Gamepad.mapping empty.
// A raw desktop flight stick should still follow its joystick profile.
function usesGamepadLayout(pad) {
  if (pad.mapping === 'standard') return true;
  return !pad.mapping && (/kishi/i.test(pad.id)
    || (/Android/i.test(navigator.userAgent) && pad.axes.length >= 4 && pad.buttons.length >= 16));
}

/** The engine's key names, `IDKey_*` -> the browser's physical `event.code`.
 *  The names are the engine's own table (BF1942.exe `0x0061e850`, a chain
 *  of compares that turns a `.con` key name into its DirectInput scancode);
 *  `event.code` is the same physical-key identity, so a binding follows the
 *  key's place on the board, not its legend. The first name for a code is
 *  the one a save writes (the table also accepts `IDKey_f2`..`IDKey_f15`).
 *  `IDKey_OEM_102` is the ISO key beside the left Shift, `<>` on a German
 *  board (`IntlBackslash`). */
const KEY_TABLE = [
  ['IDKey_Escape', 'Escape'],
  ...'1234567890'.split('').map(d => [`IDKey_${d}`, `Digit${d}`]),
  ['IDKey_Minus', 'Minus'], ['IDKey_Equals', 'Equal'], ['IDKey_Backspace', 'Backspace'],
  ['IDKey_Tab', 'Tab'],
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(c => [`IDKey_${c}`, `Key${c}`]),
  ['IDKey_LeftBracket', 'BracketLeft'], ['IDKey_RightBracket', 'BracketRight'],
  ['IDKey_Enter', 'Enter'], ['IDKey_LeftCtrl', 'ControlLeft'],
  ['IDKey_Semicolon', 'Semicolon'], ['IDKey_Apostrophe', 'Quote'], ['IDKey_Grave', 'Backquote'],
  ['IDKey_LeftShift', 'ShiftLeft'], ['IDKey_Backslash', 'Backslash'],
  ['IDKey_Comma', 'Comma'], ['IDKey_Period', 'Period'], ['IDKey_Slash', 'Slash'],
  ['IDKey_RightShift', 'ShiftRight'], ['IDKey_Multiply', 'NumpadMultiply'],
  ['IDKey_LeftAlt', 'AltLeft'], ['IDKey_Space', 'Space'], ['IDKey_Capital', 'CapsLock'],
  ...Array.from({ length: 15 }, (_, i) => [`IDKey_F${i + 1}`, `F${i + 1}`]),
  ['IDKey_Numlock', 'NumLock'], ['IDKey_ScrollLock', 'ScrollLock'], ['IDKey_Scroll', 'ScrollLock'],
  ...'0123456789'.split('').map(d => [`IDKey_Numpad${d}`, `Numpad${d}`]),
  ['IDKey_Subtract', 'NumpadSubtract'], ['IDKey_Add', 'NumpadAdd'], ['IDKey_Decimal', 'NumpadDecimal'],
  ['IDKey_OEM_102', 'IntlBackslash'],
  ['IDKey_Kana', 'KanaMode'], ['IDKey_Convert', 'Convert'], ['IDKey_NoConvert', 'NonConvert'],
  ['IDKey_Yen', 'IntlYen'], ['IDKey_NumpadEquals', 'NumpadEqual'],
  ['IDKey_PrevTrack', 'MediaTrackPrevious'], ['IDKey_NextTrack', 'MediaTrackNext'],
  ['IDKey_NumpadEnter', 'NumpadEnter'], ['IDKey_RightCtrl', 'ControlRight'],
  ['IDKey_Mute', 'AudioVolumeMute'], ['IDKey_Calculator', 'LaunchApp2'],
  ['IDKey_PlayPause', 'MediaPlayPause'], ['IDKey_MediaStop', 'MediaStop'],
  ['IDKey_VolumeDown', 'AudioVolumeDown'], ['IDKey_VolumeUp', 'AudioVolumeUp'],
  ['IDKey_WebHome', 'BrowserHome'], ['IDKey_NumpadComma', 'NumpadComma'],
  ['IDKey_Divide', 'NumpadDivide'], ['IDKey_PrintScreen', 'PrintScreen'],
  ['IDKey_RightAlt', 'AltRight'], ['IDKey_Pause', 'Pause'], ['IDKey_Home', 'Home'],
  ['IDKey_ArrowUp', 'ArrowUp'], ['IDKey_PageUp', 'PageUp'], ['IDKey_ArrowLeft', 'ArrowLeft'],
  ['IDKey_ArrowRight', 'ArrowRight'], ['IDKey_End', 'End'], ['IDKey_ArrowDown', 'ArrowDown'],
  ['IDKey_PageDown', 'PageDown'], ['IDKey_Insert', 'Insert'], ['IDKey_Delete', 'Delete'],
  ['IDKey_LeftWin', 'MetaLeft'], ['IDKey_RightWin', 'MetaRight'], ['IDKey_AppMenu', 'ContextMenu'],
  ['IDKey_Power', 'Power'], ['IDKey_Sleep', 'Sleep'], ['IDKey_Wake', 'WakeUp'],
  ['IDKey_WebSearch', 'BrowserSearch'], ['IDKey_WebFavorites', 'BrowserFavorites'],
  ['IDKey_WebRefresh', 'BrowserRefresh'], ['IDKey_WebStop', 'BrowserStop'],
  ['IDKey_WebForward', 'BrowserForward'], ['IDKey_WebBack', 'BrowserBack'],
  ['IDKey_MyComputer', 'LaunchApp1'], ['IDKey_Mail', 'LaunchMail'], ['IDKey_MediaSelect', 'MediaSelect'],
];
const KEY_IDS = new Map(KEY_TABLE);
const CODE_KEY_IDS = new Map();
for (const [id, code] of KEY_TABLE) if (!CODE_KEY_IDS.has(code)) CODE_KEY_IDS.set(code, id);

/** The name a half of a key pair is written with when it is unbound: the
 *  engine's table maps it, as any name it does not know, to scancode 0xff,
 *  which no key sends. */
export const UNBOUND_KEY_ID = 'IDKey_Unknown';

/** The keys retail's CONTROLS screen takes while it waits for one
 *  (`handleControlsInput` 0x006c67d0 polls exactly these). Escape unbinds the
 *  box; Grave unbinds it the same way and then says "THIS KEY IS NOT
 *  MAPPABLE!" (0x006c7678, ledger CTL-3); a key the
 *  engine has no name for (the Windows keys, F13 and up, the media keys) is
 *  not mappable either. */
export const CAPTURE_CODES = new Set([
  ...'1234567890'.split('').map(d => `Digit${d}`),
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(c => `Key${c}`),
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
  ...'0123456789'.split('').map(d => `Numpad${d}`),
  'NumpadAdd', 'Quote', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'Backslash', 'Backspace',
  'CapsLock', 'Comma', 'NumpadDecimal', 'Delete', 'NumpadDivide', 'End', 'Enter', 'Equal', 'Home',
  'Insert', 'AltLeft', 'BracketLeft', 'ControlLeft', 'ShiftLeft', 'Minus', 'NumpadMultiply',
  'NumLock', 'NumpadComma', 'NumpadEnter', 'IntlBackslash', 'PageDown', 'PageUp', 'Pause', 'Period',
  'PrintScreen', 'AltRight', 'BracketRight', 'ControlRight', 'ShiftRight', 'ScrollLock', 'Semicolon',
  'Slash', 'Space', 'NumpadSubtract', 'Tab',
]);

/** A DirectInput key name -> the browser's physical `event.code`, or null for
 *  a name outside the engine's table (and for `IDKey_Unknown`, an unbound
 *  half). */
export function keyIdToCode(id) {
  if (typeof id !== 'string') return null;
  if (KEY_IDS.has(id)) return KEY_IDS.get(id);
  const f = /^IDKey_f(\d+)$/.exec(id);
  return f && KEY_IDS.has(`IDKey_F${f[1]}`) ? KEY_IDS.get(`IDKey_F${f[1]}`) : null;
}

/** The browser's `event.code` -> the engine's key name, or null. */
export function codeToKeyId(code) {
  return CODE_KEY_IDS.get(code) ?? null;
}

/** A `ControlMap.*` device argument → `{ device, index }`. */
function deviceOf(id) {
  if (id === 'IDFKeyboard') return { device: 'keyboard', index: 0 };
  if (id === 'IDFMouse') return { device: 'mouse', index: 0 };
  const pad = /^IDFGameController_(\d+)$/.exec(id || '');
  if (pad) return { device: 'controller', index: Number(pad[1]) };
  return null;
}

const s31 = Number.isInteger;

/** A DirectInput numbered id (`IDButton_12`, `IDAxis_3`) → its number. */
function idNumber(id, prefix) {
  return id?.startsWith(prefix) ? Number(id.slice(prefix.length)) : NaN;
}

/**
 * Parse one `.con` file's text into bindings and `game.set*` variables.
 * `ControlMap.create` names are recorded but not acted on — which context a
 * file's bindings feed is the file's own identity (`classifyCon`), the way
 * the game loads them by filename.
 */
export function parseCon(text) {
  const bindings = [];
  const vars = {};
  const maps = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line) continue;
    // `rem` comments run to end of line; the files use `rem *** ... ***`.
    if (line.startsWith('rem ') || line.startsWith('rem\t')) continue;
    const tok = line.split(/\s+/);
    const verb = tok[0];
    if (verb === 'ControlMap.create') { maps.push(tok[1] || ''); continue; }
    if (verb === 'run') continue;             // `run User.con`, usually absent
    if (verb?.startsWith('game.set')) {
      const value = Number(tok[1]);
      if (tok.length === 2 && Number.isFinite(value)) vars[verb] = value;
      continue;
    }
    if (!verb?.startsWith('ControlMap.')) continue;
    const a = tok.slice(1);
    if (verb === 'ControlMap.addKeyToTriggerMapping') {
      const dev = deviceOf(a[1]);
      const code = keyIdToCode(a[2]);
      // `<trigger> IDFKeyboard <key> <flag> [1]`: the trailing 1 is the slot,
      // the alternate box (retail's writer, 0x009222b0 against 0x009222d0).
      if (dev?.device === 'keyboard' && code) {
        bindings.push({ kind: 'trigger', device: 'keyboard', index: 0,
                        trigger: a[0], code, flags: a[3] || '', secondary: a[4] === '1' });
      }
    } else if (verb === 'ControlMap.addButtonToTriggerMapping') {
      const dev = deviceOf(a[1]);
      const button = idNumber(a[2], 'IDButton_');
      if (dev && s31(button)) {
        bindings.push({ kind: 'trigger', device: dev.device, index: dev.index,
                        trigger: a[0], button, flags: a[3] || '', secondary: a[4] === '1' });
      }
    } else if (verb === 'ControlMap.addKeysToAxisMapping') {
      const dev = deviceOf(a[1]);
      const pos = keyIdToCode(a[2]);
      const neg = keyIdToCode(a[3]);
      // One half may be unbound (`IDKey_Unknown`, scancode 0xff): the line
      // still binds the other.
      if (dev?.device === 'keyboard' && (pos || neg)) {
        // The one trailing number is the slot (`addAxisMapping(int,
        // InputDeviceFlags, InputDeviceKeys, InputDeviceKeys, bool)` lnxded
        // 0x083f1430 writes +0x50 when it is set). A key pair has no invert:
        // the same function stores 0 at `AxisMapping+0x4c`.
        bindings.push({ kind: 'axis', device: 'keyboard', index: 0,
                        trigger: a[0], codes: [pos, neg], flags: a[4] || '',
                        secondary: Number(a[4]) === 1 });
      }
    } else if (verb === 'ControlMap.addAxisToAxisMapping') {
      const dev = deviceOf(a[1]);
      const axis = idNumber(a[2], 'IDAxis_');
      if (dev && s31(axis)) {
        // `<trigger> <device> <axis> <invert> [<secondary>]`: the console word
        // (`ConsoleClass392::executeObjectMethod` lnxded 0x0840cd70, four or
        // five arguments typed int / InputDeviceFlags / InputDeviceAxes /
        // bool / bool) hands them in that order to `addAxisMapping(int,
        // InputDeviceFlags, InputDeviceAxes, bool, bool)` 0x083f1030, whose
        // first bool is the invert (`AxisMapping+0x4c`, negated at
        // `resolveAxisMapping` 0x083f1f57) and the second the slot. The
        // owner's profile shows the pair: its joystick yaw and throttle
        // (`IDAxis_2 0 1`, `IDAxis_3 1 1`) sit in the secondary slot behind
        // the keys, its pitch (`IDAxis_1 1`) inverted in the primary.
        //
        // A mouse axis is recorded like a stick's. Its value is not this
        // module's to read -- mouse-input.js turns counts into the device's
        // rate -- so it only reaches a channel when the caller hands that
        // pumped pair to `axis` (the pilot's stick). The look axes'
        // `c_PIMouseLookX/Y` are queried without a mouse pair to feed the
        // right stick into the look stage before it pumps.
        bindings.push({ kind: 'axis', device: dev.device, index: dev.index,
                        trigger: a[0], axis,
                        invert: Number(a[3]) === 1,
                        secondary: Number(a[4]) === 1 });
      }
    } else if (verb === 'ControlMap.addButtonsToAxisMapping') {
      // `<trigger> <device> <button+> <button-> [1]`: two buttons of one
      // device as a pair (`addAxisMapping(int, InputDeviceFlags,
      // InputDeviceButtons, InputDeviceButtons, bool)` lnxded 0x083f12d0).
      const dev = deviceOf(a[1]);
      const pos = idNumber(a[2], 'IDButton_');
      const neg = idNumber(a[3], 'IDButton_');
      if (dev && dev.device !== 'keyboard' && (s31(pos) || s31(neg))) {
        const part = n => (s31(n) ? { device: dev.device, index: dev.index, button: n } : null);
        bindings.push({ kind: 'axis', device: 'mixed', index: 0, trigger: a[0],
                        parts: [part(pos), part(neg)], secondary: a[4] === '1' });
      }
    } else if (verb === 'ControlMap.addButtonAndKeyToAxisMapping'
               || verb === 'ControlMap.addKeyAndButtonToAxisMapping') {
      // A button on one half and a key on the other, the first named the
      // positive half: `_addAxisMapping` lnxded 0x083f10f0, called with its
      // swap flag clear by the button-and-key form (0x083f1070: the
      // button's device into `+0x28`, the positive device) and set by the
      // key-and-button one (0x083f10b0: the key's device into `+0x28`).
      // `<trigger> <device> <button> IDFKeyboard <key> [1]`, or the key
      // first; retail writes both (0x00922418, 0x0092248c).
      const buttonFirst = verb === 'ControlMap.addButtonAndKeyToAxisMapping';
      const [bDev, bId, kDev, kId] = buttonFirst ? [a[1], a[2], a[3], a[4]] : [a[3], a[4], a[1], a[2]];
      const dev = deviceOf(bDev);
      const button = idNumber(bId, 'IDButton_');
      const code = deviceOf(kDev)?.device === 'keyboard' ? keyIdToCode(kId) : null;
      const bPart = dev && dev.device !== 'keyboard' && s31(button)
        ? { device: dev.device, index: dev.index, button } : null;
      const kPart = code ? { device: 'keyboard', index: 0, code } : null;
      if (bPart || kPart) {
        bindings.push({ kind: 'axis', device: 'mixed', index: 0, trigger: a[0],
                        parts: buttonFirst ? [bPart, kPart] : [kPart, bPart],
                        secondary: a[5] === '1' });
      }
    } else if (verb === 'ControlMap.addAxisToTriggerMapping') {
      // The wheel pair (`c_PINextItem/c_PIPrevItem`, `c_GIMouseWheelUp/Down`):
      // recorded so an import round-trips, but the page's own wheel handling
      // (kit cycling on foot, dolly in free fly) stays — it predates the
      // control map and the wheel's direction sense is the browser's.
      bindings.push({ kind: 'axistrigger', device: 'mouse', index: 0,
                      trigger: a[0], triggerNeg: a[1],
                      axis: idNumber(a[3], 'IDAxis_') });
    }
    // Anything else (`ControlMap.addAxisMapping` and friends from older
    // formats) is out of the shipped grammar and ignored.
  }
  return { bindings, vars, maps };
}

/**
 * One channel's two slots folded the engine's way: `ControlMap::update`
 * (lnxded 0x083f1d70) resolves the primary into `AxisRemap+0xa4`, then the
 * secondary, and replaces the primary only when `|secondary| > |primary|`
 * (the client twin 0x0061bef0 does the same compare, `fcompp` at 0x0061bf63);
 * a tie keeps the primary. Two devices on one channel never add: a stick
 * held at 0.5 against a key pressed the other way reads -1, not -0.5.
 */
export function resolveAxisSlots(primary, secondary) {
  return Math.abs(secondary) > Math.abs(primary) ? secondary : primary;
}

/** Which of the four contexts a `.con` file feeds, from its own content —
 *  robust to however the file is named. The common file is the one carrying
 *  the game-input (`c_GI*`) bindings; the context maps name themselves. */
export function classifyCon(text) {
  const t = String(text ?? '');
  // A profile folder carries more than the four maps (GeneralOptions.con,
  // Video.con, ...). A file that creates no control map feeds none of them.
  if (!/^ControlMap\.create /m.test(t)) return null;
  if (/^ControlMap\.create AirPlayerInputControlMap/m.test(t)) return 'air';
  if (/^ControlMap\.create LandSeaPlayerInputControlMap/m.test(t)) return 'land';
  if (/\bc_GI[A-Z]/.test(t)) return 'common';
  return 'infantry';
}

/** The shipped default profile's crosshair colour,
 *  `Mods/bf1942/Settings/Profiles/Default/GeneralOptions.con`:
 *  `game.setCrossHairColor 255.000000 255.000000 0.000000`, yellow. A player's
 *  own profile says otherwise (the owner's is red, `255 0 0`) and an imported
 *  one wins. */
export const DEFAULT_CROSSHAIR_COLOR = Object.freeze([255, 255, 0]);

/** The `GeneralOptions.con` words the page honours besides the crosshair
 *  colour, with the shipped default profile's values
 *  (`Profiles/Default/GeneralOptions.con`): the minimap's static byte
 *  (MMAP-2; 0 turns the closed widget with the player, and the map key's
 *  open map then spins north-up as it grows) and its transparency (MEME-10,
 *  `+0x54 = 1 - T/100`). A player's own profile overrides them. */
export const DEFAULT_GENERAL_OPTIONS = Object.freeze({
  'game.setStaticMinimap': 1,
  'game.setMinimapTransparency': 20,
  // The tooltip plate (`tooltips.js`) and the radio menu's headings
  // (`comms.js`): OPTIONS > CUSTOMIZE's two other tick boxes, off and on in
  // the shipped Default profile.
  'game.setToolTip': 0,
  'game.setRadioToolTip': 1,
});

/** The `DEFAULT_GENERAL_OPTIONS` words a `GeneralOptions.con` sets, as
 *  numbers, or an empty object. */
export function parseGeneralOptions(text) {
  const out = {};
  const { vars } = parseCon(text);
  for (const verb of Object.keys(DEFAULT_GENERAL_OPTIONS)) {
    if (Number.isFinite(vars[verb])) out[verb] = vars[verb];
  }
  return out;
}

/** `[r, g, b]` when every channel is a finite number, else null. */
export function validCrossHairColor(rgb) {
  return Array.isArray(rgb) && rgb.length === 3 && rgb.every(Number.isFinite) ? rgb : null;
}

/** `game.setCrossHairColor r g b` out of a `GeneralOptions.con`, in the
 *  file's own 0-255 units (the game writes them as `%f`), or null. */
export function parseCrossHairColor(text) {
  const m = /^game\.setCrossHairColor\s+(\S+)\s+(\S+)\s+(\S+)/m.exec(String(text ?? ''));
  return m ? validCrossHairColor([Number(m[1]), Number(m[2]), Number(m[3])]) : null;
}

/** The identity a binding dedupes on: the context files restate the common
 *  section verbatim, and a summed axis must not be paid twice. */
function bindingKey(b) {
  if (b.kind === 'trigger') {
    return `${b.trigger}|${b.device}|${b.index}|${b.code ?? `btn${b.button}`}`;
  }
  if (b.kind === 'axis') {
    const what = b.codes ? b.codes.join('+')
      : b.parts ? b.parts.map(p => (p ? `${p.device}${p.code ?? p.button}` : '-')).join('+')
        : `ax${b.axis}`;
    return `${b.trigger}|${b.device}|${b.index}|${what}|${b.secondary ? 1 : 0}`;
  }
  return `${b.trigger}|${b.triggerNeg}|${b.device}|${b.axis}`;
}

/** Every keyboard code one binding reads: a trigger's key, a pair's keys, a
 *  mixed pair's key half. Unbound halves are left out. */
function keyboardCodes(b) {
  if (b.kind === 'trigger') return b.device === 'keyboard' && b.code ? [b.code] : [];
  if (b.kind !== 'axis') return [];
  if (b.device === 'keyboard') return b.codes.filter(Boolean);
  if (b.device === 'mixed') return b.parts.filter(p => p?.device === 'keyboard').map(p => p.code);
  return [];
}

/** Human display for a binding, the way the game's options screen words it.
 *  Joystick buttons are 1-based there (`IDButton_11` renders as JOYSTICK 12). */
export function describeBinding(b) {
  if (b.kind === 'axis') {
    if (b.device === 'keyboard') return b.codes.filter(Boolean).map(prettyCode).join(' / ');
    if (b.device === 'controller') return `Joystick axis ${b.axis + 1}`;
    if (b.device === 'mixed') return b.parts.filter(Boolean).map(p => partLabel(p)).join(' / ');
  }
  if (b.kind === 'trigger') {
    if (b.device === 'keyboard') return prettyCode(b.code);
    if (b.device === 'controller') return `Joystick ${b.button + 1}`;
    // DirectInput's order: 0 left, 1 right, 2 middle.
    if (b.device === 'mouse') return b.button === 0 ? 'LMB'
      : b.button === 1 ? 'RMB' : b.button === 2 ? 'MMB' : `Mouse ${b.button + 1}`;
  }
  if (b.kind === 'axistrigger') return 'Mouse wheel';
  return '';
}

/** The keys whose legend depends on the keyboard layout: the letters,
 *  digits and punctuation. Their box text follows the player's own board
 *  (retail labels them through the layout too, `scan2ascii` 0x0066f7f0), and
 *  falls back to the US legend. */
export const LAYOUT_CODES = new Set([
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(c => `Key${c}`),
  ...'1234567890'.split('').map(d => `Digit${d}`),
  'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Semicolon', 'Quote', 'Backquote',
  'Backslash', 'Comma', 'Period', 'Slash', 'IntlBackslash',
]);

/** A key the way the game's CONTROLS screen prints it: capitals, sides
 *  spelled out (LEFT ALT, as the retail options screen shows it). `names`
 *  (code -> legend) is the player's keyboard layout, for the keys in
 *  `LAYOUT_CODES`: KeyZ reads Y on a German board. */
export function gameKeyName(code, names = null) {
  if (!code) return '';
  const local = LAYOUT_CODES.has(code) ? names?.get?.(code) : null;
  if (local) return local.toUpperCase();
  return {
    AltLeft: 'LEFT ALT', AltRight: 'RIGHT ALT', ControlLeft: 'LEFT CTRL',
    ControlRight: 'RIGHT CTRL', ShiftLeft: 'LEFT SHIFT', ShiftRight: 'RIGHT SHIFT',
    CapsLock: 'CAPS LOCK', Backquote: 'GRAVE', PrintScreen: 'PRINT SCREEN',
    Escape: 'ESC', PageUp: 'PAGE UP', PageDown: 'PAGE DOWN', NumLock: 'NUM LOCK',
    ScrollLock: 'SCROLL LOCK', BracketLeft: '[', BracketRight: ']',
    Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
    Backslash: '\\', Minus: '-', Equal: '=', IntlBackslash: '<',
    NumpadMultiply: 'NUM *', NumpadSubtract: 'NUM -', NumpadAdd: 'NUM +',
    NumpadDecimal: 'NUM .', NumpadDivide: 'NUM /', NumpadComma: 'NUM ,',
  }[code] ?? code.replace(/^Key(?=[A-Z]$)/, '').replace(/^Digit([0-9])$/, '$1')
    .replace(/^Arrow(\w+)$/, '$1 ARROW').replace(/^Numpad/, 'NUM ').toUpperCase();
}

/** One half of a mixed axis line (`addButtonAndKeyToAxisMapping` and its
 *  kin) in the game's words. */
function partLabel(p, names = null) {
  if (!p) return '';
  if (p.device === 'keyboard') return gameKeyName(p.code, names);
  return p.device === 'controller' ? `JOYSTICK ${p.button + 1}` : `MOUSE ${p.button + 1}`;
}

/** One binding for one row of the game's CONTROLS screen. `sign` is the
 *  half of an axis the row stands for (FORWARD is `c_PIThrottle` +1); a
 *  joystick axis says which way to push it, the profile's invert flag
 *  applied, so the text is the physical direction. */
export function rowLabel(b, sign = 1) {
  if (b.kind === 'axis') {
    if (b.device === 'keyboard') return gameKeyName(b.codes[sign > 0 ? 0 : 1]);
    if (b.device === 'mixed') return partLabel(b.parts[sign > 0 ? 0 : 1]);
    const dir = sign * (b.invert ? -1 : 1) > 0 ? '+' : '-';
    return `JOYSTICK AXIS ${b.axis + 1}${dir}`;
  }
  if (b.kind === 'trigger') {
    if (b.device === 'keyboard') return gameKeyName(b.code);
    if (b.device === 'controller') return `JOYSTICK ${b.button + 1}`;
    if (b.device === 'mouse') return `MOUSE ${b.button + 1}`;
  }
  if (b.kind === 'axistrigger') return sign > 0 ? 'MOUSE WHEEL UP' : 'MOUSE WHEEL DOWN';
  return '';
}

function prettyCode(code) {
  if (!code) return '?';
  return {
    AltLeft: 'L Alt', AltRight: 'R Alt', ControlLeft: 'L Ctrl',
    ControlRight: 'R Ctrl', ShiftLeft: 'L Shift', ShiftRight: 'R Shift',
    CapsLock: 'Caps Lock', Backquote: '~', Enter: 'Enter',
    Escape: 'Esc', PrintScreen: 'PrtScn',
  }[code] ?? code.replace(/^Key(?=[A-Z]$)/, '').replace(/^Digit([0-9])$/, '$1')
    .replace(/^Arrow/, '').replace(/^Numpad/, 'Num');
}

const CONTEXTS = ['common', 'infantry', 'air', 'land'];

/** A profile's files as the account stores them (features/game-profiles, the
 *  API contract): the path inside `Settings/Profiles/<name>/` for each of the
 *  four control maps, and the general options file. */
export const PROFILE_FILE_KEYS = Object.freeze({
  common: 'Controls/Common.con',
  infantry: 'Controls/Infantry.con',
  air: 'Controls/Air.con',
  land: 'Controls/Land.con',
});
export const GENERAL_OPTIONS_FILE = 'GeneralOptions.con';

/** `game.setPlayerName "<name>"` out of a `GeneralOptions.con`, or null. */
export function parsePlayerName(text) {
  const m = /^game\.setPlayerName\s+"([^"]*)"/m.exec(String(text ?? ''));
  return m && m[1].trim() ? m[1] : null;
}

/**
 * Built once by the page. `page` hands in, as live getters:
 * `keys` (the pageInput key Set), `captured`, `optOnFoot`, `optPilot`,
 * `occupancy` (the local player's; `rootKind` names air vs land vs sea),
 * `soldier`, `padBlocked`, `padTriggerDown`/`padTriggerUp` (pageInput's edge dispatch).
 */
export function createControls(page) {
  const controls = {};

  // The deadzone the browser's analogue axes need — a 2002 DirectInput stick
  // rests slightly off centre, and a real one rest-drifts. 0.15 is the
  // stand-in until the owner's stick is measured against the live viewer.
  const JOY_DEADZONE = 0.15;

  let source = 'defaults';
  let files = { ...CONTROLS_DEFAULTS.files };
  // The profile's player name (`GeneralOptions.con`'s `game.setPlayerName`,
  // else the folder the files came from) — what the options screen's
  // profile plate shows. Null under the shipped maps.
  let profileName = null;
  // The profile's crosshair colour, `GeneralOptions.con`'s
  // `game.setCrossHairColor r g b` in 0-255: what the cross and its hit marks
  // are drawn in (ledger XHIT-7). Null under the shipped maps.
  let crossHairColor = null;
  // The profile's other `GeneralOptions.con` words the page honours
  // (`DEFAULT_GENERAL_OPTIONS`). Empty under the shipped maps.
  let generalOptions = {};
  // The profile's player name (`game.setPlayerName`) alone, which the
  // relay joins as (features/game-profiles); `profileName` falls back to
  // the folder's name for the plate, this does not. Null when unknown.
  let playerName = null;
  // The imported `GeneralOptions.con` as the game wrote it, so the account
  // keeps the whole file rather than the few words the page reads.
  let generalText = null;
  // The profile's folder name (`Profiles/<name>`), when the import said.
  let profileFolder = null;
  // The account profile these maps came from, or null for a local import.
  let account = null;
  const listeners = new Set();
  const changed = reason => {
    for (const fn of listeners) {
      try { fn({ reason }); } catch (e) { console.warn('controls: a change listener failed', e); }
    }
  };
  // Per context: deduped binding lists, and the indexes the queries read.
  let buckets = null;        // { game: [], common: [], infantry: [], air: [], land: [] }
  let vars = {};
  let keyIndex = null;       // code -> Set<trigger>, over every bucket
  let consoleCodes = new Set();
  let radioCodes = new Map();  // code -> 1..8, over the common bucket
  let padButtons = [];       // per button index: level (bool), last poll
  let padAxes = [];
  let padLayouts;
  let usePadLayout = false;
  let padBlocked = false;
  const padPressed = button => !padBlocked && Boolean(padButtons[button]);
  const padPresses = new Map(); // button -> triggers at press, even after a seat change
  // The CONTROLS screen's boxes for the maps in use, read once per rebuild.
  let savedBoxes = null;
  // The keyboard layout's legends for the box text (`setKeyNames`).
  let keyNames = new Map();

  const isGameTrigger = t => t.startsWith('c_GI');

  function rebuild() {
    savedBoxes = null;
    const dedupe = new Map();   // key -> binding, per destination bucket
    buckets = { game: [], common: [], infantry: [], air: [], land: [] };
    vars = {};
    radioCodes = new Map();
    for (const context of CONTEXTS) {
      const text = files[context];
      if (text == null) continue;
      const { bindings, vars: fileVars } = parseCon(text);
      Object.assign(vars, fileVars);
      for (const b of bindings) {
        const bucket = isGameTrigger(b.trigger) ? 'game' : context;
        const key = bindingKey(b);
        const seen = dedupe.get(bucket);
        if (!seen) { buckets[bucket].push(b); dedupe.set(bucket, new Map([[key, b]])); continue; }
        if (!seen.has(key)) { seen.set(key, b); buckets[bucket].push(b); }
      }
      // Radio numbers come from the common player map (`c_PIRadio1..8`).
      for (const b of bindings) {
        if (b.device !== 'keyboard' || b.kind !== 'trigger') continue;
        const radio = /^c_PIRadio([1-8])$/.exec(b.trigger);
        if (radio) radioCodes.set(b.code, Number(radio[1]));
      }
    }
    padLayouts = {};
    for (const context of [null, 'infantry', 'air', 'land']) {
      padLayouts[context] = gamepadLayout(context,
        [...buckets.game, ...buckets.common, ...(buckets[context] ?? [])]);
    }
    keyIndex = new Map();
    for (const bucket of Object.values(buckets)) {
      for (const b of bucket) {
        if (b.kind !== 'trigger' || b.device !== 'keyboard') continue;
        if (!keyIndex.has(b.code)) keyIndex.set(b.code, new Set());
        keyIndex.get(b.code).add(b.trigger);
      }
    }
    consoleCodes = new Set(triggerKeyboardCodes('c_GIToggleConsole'));
    // The shipped maps also bind Caps Lock to the console toggle, and an
    // imported profile may carry that line — but in the retail game that key
    // is the spawn screen, and it is the viewer's spawn toggle too (the page
    // has no other way to reach the spawn interface by key). The console
    // keeps Grave and whatever else the map says; Caps Lock is dropped.
    consoleCodes.delete('CapsLock');
    GameConsole.toggleCodes = consoleCodes.size ? consoleCodes : null;
  }

  /** Every keyboard code a trigger is bound to, in any bucket. */
  function triggerKeyboardCodes(trigger) {
    const out = new Set();
    for (const bucket of Object.values(buckets)) {
      for (const b of bucket) {
        if (b.trigger !== trigger) continue;
        for (const c of keyboardCodes(b)) out.add(c);
      }
    }
    return out;
  }

  /** The active context map, the engine's overlay: game + common + the one
   *  context the player is in. The same rule mouse-input.js's `profileFor`
   *  already applies to the sensitivity, off the seat's own PCO (ledger
   *  MLK-14, `mouse-look-key.js` `seatProfile`): VCLand/VCSea are the LandSea
   *  map, VCAir the Air one -- a pilot, and DC's co-pilots and passengers --
   *  and the soldier keeps Infantry. */
  controls.context = () => {
    // The seat first: a soldier who climbed in keeps his on-foot flag (he is
    // suspended in the seat, rifle slung), and a pilot read as infantry flew
    // on the Infantry map — the keys still drove, since both maps bind WASD,
    // but a profile's stick and its joystick fire, bound only on Air, did
    // nothing. Local-look's `lookProfile` has always asked in this order.
    if (page.optPilot?.checked && page.occupancy) {
      const seat = describeSeat(page.occupancy);
      // An occupancy that cannot say which seat it holds is the root's.
      if (seat.root === undefined) seat.root = true;
      const profile = seatProfile(seat);
      return profile === 'air' ? 'air' : profile === 'infantry' ? 'infantry' : 'land';
    }
    if (page.optOnFoot?.checked && page.soldier) return 'infantry';
    return null;    // free camera: the game map and common still answer
  };

  /** Bindings for one trigger, active overlay (or a named context). */
  function bindingsFor(trigger, context = controls.context()) {
    const out = [];
    for (const bucket of ['game', 'common', ...(context ? [context] : [])]) {
      for (const b of buckets[bucket]) if (b.trigger === trigger) out.push(b);
    }
    return out;
  }

  const heldKeys = () => (page.captured ? page.keys : null);

  /** Channel value for an axis trigger, as `ControlMap::update` makes it: the
   *  channel's two slots, each holding the last line that named it, each read
   *  off its own device, and the larger magnitude kept, the primary on a tie
   *  (`resolveAxisSlots`, ledger MLK-9). Two devices on one channel never add:
   *  a joystick at 0.4 against a key the other way reads -1, and a key pair
   *  with both keys down reads its first key's +1. The mouse slot reads the
   *  pumped pair `{x, y}` the caller hands in (mouse-input.js's device rate,
   *  the profile's sensitivity and invert already in it), unclamped: it is a
   *  rate, up to the wire's +-16, and its consumer clips it. A caller that
   *  hands no pair gets 0 from a mouse slot. Zero unless the page is
   *  captured: the input word is the device stage's, and the free camera's
   *  WASD is not the player's. */
  controls.axis = (trigger, mouse = null) => (page.captured
    ? axisIn(trigger, controls.context(), heldKeys(), mouse) : 0);

  function axisIn(trigger, context, keys, mouse = null) {
    // The map's own fill, line by line (MLK-15): a line writes the slot it
    // names and a later one for that slot replaces it; a secondary line for
    // a channel no primary line has created yet is refused (`addAxisMapping`
    // lnxded 0x083f0a50 / 0x083f1430 return 0 before allocating the remap).
    let primary = null;
    let secondary = null;
    for (const b of bindingsFor(trigger, context)) {
      if (b.kind !== 'axis') continue;
      if (!b.secondary) primary = b;
      else if (primary) secondary = b;
    }
    let value = primary ? slotValue(primary, keys, mouse) : 0;
    if (secondary) value = resolveAxisSlots(value, slotValue(secondary, keys, mouse));
    const stick = usePadLayout && padLayouts[context]?.axes[trigger];
    return stick ? resolveAxisSlots(value, padAxis(stick)) : value;
  }

  function padAxis({ axis, invert }) {
    if (padBlocked) return 0;
    const raw = padAxes[axis] ?? 0;
    if (Math.abs(raw) <= JOY_DEADZONE) return 0;
    const value = (raw - Math.sign(raw) * JOY_DEADZONE) / (1 - JOY_DEADZONE);
    return invert ? -value : value;
  }

  /** One slot's value, off its own device (`resolveAxisMapping` 0x083f1ef0). */
  function slotValue(b, keys, mouse) {
    if (b.device === 'mixed') {
      // A pair of buttons, or a button and a key: the positive half first,
      // as `buttonsToAxis` tests it.
      if (partHeld(b.parts[0], keys)) return 1;
      return partHeld(b.parts[1], keys) ? -1 : 0;
    }
    if (b.device === 'keyboard') {
      // `buttonsToAxis` 0x083f2080: the first key is tested before the
      // second, and the 0.001 s rise and fall make either a step (MLK-10).
      if (keys.has(b.codes[0])) return 1;
      return keys.has(b.codes[1]) ? -1 : 0;
    }
    if (b.device === 'controller') return b.index === 0 ? padAxis(b) : 0;
    if (b.device === 'mouse' && mouse) {
      // DirectInput's axis 0 is X and 1 is Y; the wheel (2) is a trigger
      // pair, never an axis-to-axis line in shipped data.
      const raw = b.axis === 0 ? mouse.x : b.axis === 1 ? mouse.y : 0;
      return (Number.isFinite(raw) ? raw : 0) * (b.invert ? -1 : 1);
    }
    return 0;
  }

  /** One half of a mixed pair held: a key, a stick button, or a mouse
   *  button off the page's own `buttons` mask (the browser's order: 1 left,
   *  2 right, 4 middle, 8 and 16 the side buttons; DirectInput numbers the
   *  right button 1 and the middle 2). */
  function partHeld(p, keys) {
    if (!p) return false;
    if (p.device === 'keyboard') return keys.has(p.code);
    if (p.device === 'controller') return p.index === 0 && padPressed(p.button);
    const mask = [1, 2, 4, 8, 16][p.button] ?? 0;
    return Boolean((page.buttons | 0) & mask);
  }

  /** Whether a trigger is held at level: any of its keyboard bindings down,
   *  or any of its controller buttons down. Mouse buttons stay the page's
   *  own latches (`seatFire`, `triggerHeld`) — they already funnel through
   *  `buttonChange` with the zoom/chord semantics a raw level lacks. */
  controls.held = (trigger, device = null) => (page.captured
    ? heldIn(trigger, controls.context(), heldKeys(), null, device) : false);

  function heldIn(trigger, context, keys, mouse, device = null) {
    if (device !== 'keyboard' && usePadLayout && padPressed(padLayouts[context]?.buttons[trigger])) return true;
    for (const b of bindingsFor(trigger, context)) {
      if (b.kind !== 'trigger' || (device && b.device !== device)) continue;
      if (b.device === 'keyboard' && keys.has(b.code)) return true;
      if (b.device === 'controller' && b.index === 0 && padPressed(b.button)) return true;
      if (b.device === 'mouse' && mouse?.has(b.button)) return true;
    }
    return false;
  }

  /** The same two questions for a caller that is not the in-game capture —
   *  the OPTIONS > CONTROLS screen trying a profile out on its preview. The
   *  context is named rather than read off the player, the held keys and
   *  mouse buttons are the caller's own, and the pad is whatever the last
   *  `pollGamepad` saw. */
  controls.probe = (context, keys, mouse = new Set()) => ({
    axis: trigger => axisIn(trigger, context, keys),
    held: trigger => heldIn(trigger, context, keys, mouse),
  });

  /** A CONTROLS screen row's two boxes, primary and alternate, in the
   *  game's own words: the slots the row's map file fills (`readBoxes`,
   *  `controls-edit.js`), a missing box left out. `row` is a
   *  `controls-rows.js` entry; `context` the tab's map (null is COMMON). */
  controls.rowLabels = (row, context) => controls.rowEntries(row, context).map(e => e.label);

  /** The same, with each box's own "is it pressed" test --
   *  `active(keys, mouse, wheel)`, `wheel` being +1/-1 for a wheel step in
   *  flight -- so the screen lights the box of the binding being used, not
   *  the whole row. */
  controls.rowEntries = (row, context) => controls.rowCells(row, context)
    .filter(Boolean).map(cell => ({ label: inputLabel(cell, keyNames), active: cellActive(cell) }));

  /** A row's two boxes (`[primary, alternate]`, either null) out of `boxes`
   *  (a draft's) or the maps in use. */
  controls.rowCells = (row, context, boxes = null) => {
    const ctx = context ?? 'common';
    boxes ??= (savedBoxes ??= readBoxes(files));
    return [...(boxes.get(`${ctx}|${rowId(row)}`) ?? [null, null])];
  };

  /** The test that lights a box: its key or button held, its wheel step, its
   *  stick past half way in its own direction. A mouse axis does not light. */
  function cellActive(cell) {
    switch (cell?.type) {
      case 'key': return keys => keys.has(cell.code);
      case 'mouse': return (keys, mouse) => mouse.has(cell.button);
      case 'pad': return () => Boolean(padButtons[cell.button]);
      case 'wheel': return (k, m, wheel) => wheel * cell.dir > 0;
      case 'padAxis': return () => (padAxes[cell.axis] ?? 0) * cell.dir > 0.5;
      case 'mouseAxis': return (k, m, wheel) => cell.axis === 2 && wheel * cell.dir > 0;
      default: return () => false;
    }
  }
  controls.cellActive = cellActive;

  /** The keyboard layout's legends (`code -> key`) the boxes print, from
   *  `navigator.keyboard.getLayoutMap()` or the keys seen pressed. */
  controls.setKeyNames = names => { keyNames = names instanceof Map ? names : new Map(Object.entries(names ?? {})); };
  controls.keyNames = () => keyNames;

  /** The four control map files in use, as text. */
  controls.files = () => ({ ...files });

  /** A draft of the CONTROLS screen's boxes over the maps in use
   *  (`createDraft`): edited box by box, written by `commitFiles`. */
  controls.editor = () => createDraft(controls.files());

  /** SAVE: the four rewritten files become the maps in use, kept, and sent
   *  on to the account (`profile-sync.js` saves on the `edit` change). */
  controls.commitFiles = next => {
    for (const context of CONTEXTS) {
      if (typeof next?.[context] === 'string') files[context] = next[context];
    }
    source = 'profile';
    rebuild();
    save();
    changed('edit');
  };

  /** What the last `pollGamepad` saw: button levels (the hat's four after
   *  the physical buttons) and axes. Empty with no pad. */
  controls.padState = () => ({ buttons: padButtons.slice(), axes: padAxes.slice() });

  /** A hint line with its keys filled in from the map: `{c_PIMap}` is the
   *  trigger's first key (or mouse button), `{c_PIThrottle+}` one half of an
   *  axis, `{move}` the four movement keys ("WASD" when they are four
   *  letters). The HUD's hints say what the player's own profile binds. */
  controls.hintText = (template, context) => template.replace(/\{(\w+)([+-])?\}/g,
    (whole, name, sign) => (name === 'move' ? moveKeys(context)
      : hintKey(name, sign === '-' ? -1 : sign === '+' ? 1 : 0, context)));

  function hintKey(trigger, sign, context) {
    // A trigger the context's own map leaves out (the viewer's R reset is
    // `c_PIReload`, which only Infantry binds) answers from any map.
    let found = bindingsFor(trigger, context);
    if (!found.length) found = Object.values(buckets).flat().filter(b => b.trigger === trigger);
    if (sign) {
      const b = found.find(x => x.kind === 'axis' && x.device === 'keyboard' && x.codes[sign > 0 ? 0 : 1]);
      return b ? prettyCode(b.codes[sign > 0 ? 0 : 1]) : '?';
    }
    const b = found.find(x => x.kind === 'trigger'
      && (x.device === 'keyboard' || x.device === 'mouse'));
    return b ? describeBinding(b) : '?';
  }

  function moveKeys(context) {
    const keys = [['c_PIThrottle', 1], ['c_PIYaw', -1], ['c_PIThrottle', -1], ['c_PIYaw', 1]]
      .map(([axis, sign]) => hintKey(axis, sign, context));
    return keys.every(k => k.length === 1) ? keys.join('') : keys.join('/');
  }

  /** The triggers one wheel step fires in a context: up is each pair's
   *  first trigger, down its second. */
  controls.wheelTriggers = (up, context) => {
    const out = [];
    for (const bucket of ['game', 'common', ...(context ? [context] : [])]) {
      for (const b of buckets[bucket]) {
        if (b.kind === 'axistrigger') out.push(up ? b.trigger : b.triggerNeg);
      }
    }
    return out;
  };

  /** Triggers a keyboard code is bound to, over every bucket — the keydown
   *  router's vocabulary. Several triggers share a code legitimately (Tab is
   *  both the scoreboard and the game map's `c_GITab`), so this is a list. */
  controls.codeTriggers = code => [...(keyIndex.get(code) ?? [])];

  /** Triggers a controller button is bound to, in the active overlay — the
   *  gamepad poller's dispatch list. */
  controls.buttonTriggers = button => {
    const out = new Set();
    const context = controls.context();
    if (usePadLayout) {
      for (const [trigger, index] of Object.entries(padLayouts[context].buttons)) {
        if (index === button) out.add(trigger);
      }
    }
    for (const bucket of ['game', 'common', ...(context ? [context] : [])]) {
      for (const b of buckets[bucket]) {
        if (b.kind === 'trigger' && b.device === 'controller'
            && b.index === 0 && b.button === button) out.add(b.trigger);
      }
    }
    return [...out];
  };

  /** The keyboard codes any context binds — the capture gate's set (what a
   *  seated or on-foot player may swallow from the browser). The free
   *  camera's own `FLY_KEYS` is the page's, not the profile's, and stays. */
  controls.activeCodes = () => {
    const out = new Set(keyIndex.keys());
    for (const bucket of Object.values(buckets)) {
      for (const b of bucket) for (const c of keyboardCodes(b)) out.add(c);
    }
    return out;
  };

  /** The Keyboard-Lock key list, derived not hardcoded: every keyboard code
   *  the player bindings (common + infantry) carry, which is what an on-foot
   *  session may need the browser to hand over. */
  controls.kblockKeys = () => {
    const out = new Set();
    for (const bucket of ['common', 'infantry']) {
      for (const b of buckets[bucket]) {
        if (isGameTrigger(b.trigger)) continue;
        for (const c of keyboardCodes(b)) out.add(c);
      }
    }
    return [...out];
  };

  /** `c_PIRadio1..8` for a key, else 0. */
  controls.radioNumberOf = code => radioCodes.get(code) ?? 0;

  /** One frame of joystick: levels and axes off the browser's first pad,
   *  edges dispatched to the page's trigger handlers. The pad is usually
   *  absent (browsers expose it only after a press) — that is the normal
   *  state, and the no-pad frame costs one empty array. */
  controls.pollGamepad = () => {
    let pads;
    try {
      pads = globalThis.navigator?.getGamepads?.() ?? [];
    } catch (error) {
      // A frame denied the gamepad Permissions Policy must still be playable.
      if (error.name !== 'SecurityError') throw error;
      pads = [];
    }
    let pad = null;
    for (const p of pads) if (p && p.connected) { pad = p; break; }
    usePadLayout = !!pad && usesGamepadLayout(pad);
    // Outside capture, OPTIONS can still sample the pad for rebinding.
    padBlocked = !!pad && page.captured && page.padBlocked?.();
    const levels = [];
    if (pad) {
      for (let i = 0; i < pad.buttons.length; i++) {
        const btn = pad.buttons[i];
        levels[i] = !!(btn && (btn.pressed || btn.value > 0.5));
      }
      padAxes = pad.axes.slice();
      // Standard pads already have D-pad buttons. A stick at full travel
      // would otherwise be mistaken for a joystick's discrete POV hat.
      if (!usePadLayout) {
        const dir = hatDirection(pad);
        const base = pad.buttons.length;
        for (let i = 0; i < 4; i++) levels[base + i] = dir === i;
      }
    } else {
      padAxes = [];
      hatSeen = new Map();
    }
    const top = Math.max(levels.length, padButtons.length);
    for (let i = 0; i < top; i++) {
      if (Boolean(levels[i]) === Boolean(padButtons[i])) continue;
      if (levels[i]) {
        const triggers = controls.buttonTriggers(i);
        padPresses.set(i, triggers);
        for (const t of triggers) page.padTriggerDown?.(t);
      } else {
        for (const t of padPresses.get(i) ?? []) page.padTriggerUp?.(t);
        padPresses.delete(i);
      }
    }
    padButtons = levels;
  };

  // --- the POV hat -----------------------------------------------------------
  //
  // BF1942's joystick device (`0x0066e8c9` `GetDeviceState(0x110)`, the
  // DIJOYSTATE2 read, and the loop at `0x0066ea28`) folds each POV hat into
  // four buttons numbered straight after the stick's physical ones: for hat
  // p, base = numButtons + 4p, and the angle sets bit base+0 at 0 (up),
  // base+1 at 9000 (right), base+2 at 18000 (down), base+3 at 27000 (left).
  // Any other angle — the four diagonals, and centred — sets nothing. So on a
  // twelve-button Extreme 3D Pro the hat is JOYSTICK 13-16 in the options
  // screen, which is what a profile that binds it says.
  //
  // The browser never reports a hat as buttons. It arrives as axes, in one of
  // two shapes: two axes that only ever read -1, 0 or 1 (Linux, both engines:
  // joydev/evdev ABS_HAT0X/Y, y -1 is up), or one axis stepping through eight
  // positions from -1 (up) clockwise in 2/7 steps and resting above 1
  // (Chrome on Windows). An axis the profile binds as an axis is never a hat.

  // Per axis index: false once it has read anything but -1, 0 or 1.
  let hatSeen = new Map();

  function boundAxes() {
    const out = new Set();
    for (const bucket of Object.values(buckets)) {
      for (const b of bucket) {
        if (b.kind === 'axis' && b.device === 'controller' && b.index === 0) out.add(b.axis);
      }
    }
    return out;
  }

  /** The hat's cardinal direction, 0 up / 1 right / 2 down / 3 left, or -1. */
  function hatDirection(pad) {
    const axes = pad.axes;
    const bound = boundAxes();
    for (let i = 0; i < axes.length; i++) {
      const v = axes[i];
      const discrete = [-1, 0, 1].some(k => Math.abs(v - k) < 1e-6);
      if (!discrete) hatSeen.set(i, false);
      else if (!hatSeen.has(i)) hatSeen.set(i, true);
    }
    // One stepped axis: the only kind that reads past 1, at rest.
    for (let i = 0; i < axes.length; i++) {
      if (bound.has(i) || !(Math.abs(axes[i]) > 1.05) && !povAxes.has(i)) continue;
      povAxes.add(i);
      const v = axes[i];
      if (v > 1.05) return -1;
      const step = Math.round((v + 1) / (2 / 7));    // 0 up, 1 up-right, ... 7 up-left
      return step % 2 === 0 ? step / 2 : -1;
    }
    // Two discrete axes: the last pair still reading only -1/0/1.
    const pair = [];
    for (let i = axes.length - 1; i >= 0 && pair.length < 2; i--) {
      if (bound.has(i) || hatSeen.get(i) !== true) { if (pair.length) break; continue; }
      pair.unshift(i);
    }
    if (pair.length !== 2) return -1;
    const x = Math.round(axes[pair[0]]);
    const y = Math.round(axes[pair[1]]);
    if (x === 0 && y === -1) return 0;
    if (x === 1 && y === 0) return 1;
    if (x === 0 && y === 1) return 2;
    if (x === -1 && y === 0) return 3;
    return -1;
  }
  const povAxes = new Set();

  // --- profile import -------------------------------------------------------

  const load = () => {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved && saved.files && Object.keys(saved.files).length) {
        files = { ...CONTROLS_DEFAULTS.files, ...saved.files };
        source = saved.source || 'profile';
        profileName = saved.profileName || null;
        crossHairColor = validCrossHairColor(saved.crossHairColor);
        generalOptions = saved.generalOptions && typeof saved.generalOptions === 'object'
          ? saved.generalOptions : {};
        playerName = typeof saved.playerName === 'string' ? saved.playerName : null;
        generalText = typeof saved.generalText === 'string' ? saved.generalText : null;
        profileFolder = typeof saved.profileFolder === 'string' ? saved.profileFolder : null;
        account = typeof saved.account === 'string' ? saved.account : null;
        return true;
      }
    } catch { /* a corrupt entry is a fresh start, not a crash */ }
    return false;
  };

  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        source, files, profileName, crossHairColor, generalOptions, playerName, generalText, profileFolder, account,
      }));
    } catch { /* private mode or a full quota: the session keeps its maps */ }
  };

  /** Import profile files (a FileList or array of `{name, text}`). Files are
   *  classified by content (`classifyCon`), unknown names included; the four
   *  contexts the game writes are the ones accepted, and everything the
   *  import carries is merged over the defaults so a partial folder still
   *  yields a complete map. A whole profile folder is fine: the files that
   *  are not control maps are skipped, bar `GeneralOptions.con`'s player
   *  name, crosshair colour and minimap words (`DEFAULT_GENERAL_OPTIONS`). */
  controls.importFiles = async items => {
    const applied = [];
    let player = null;
    let folder = null;
    let general = null;
    let color = null;
    const words = {};
    for (const item of items) {
      let body = null;
      try {
        body = typeof item.text === 'string' ? item.text : await item.text();
      } catch { /* an unreadable file is skipped, not a crash */ }
      if (!body) continue;
      const said = parsePlayerName(body);
      if (said) player = said;
      if (said || /(^|[\\/])GeneralOptions\.con$/i.test(item.name ?? '')) general = body;
      color = parseCrossHairColor(body) ?? color;
      Object.assign(words, parseGeneralOptions(body));
      // `Profiles/<name>/Controls/Air.con` (or `Profiles/<name>/GeneralOptions.con`),
      // when a folder was picked.
      const path = item.webkitRelativePath?.split('/') ?? [];
      const at = path.length > 2 && /^controls$/i.test(path[path.length - 2]) ? path.length - 3
        : (path.length > 1 && /^GeneralOptions\.con$/i.test(path[path.length - 1]) ? path.length - 2 : -1);
      if (at >= 0 && path[at]) folder ??= path[at];
      const context = classifyCon(body);
      if (!CONTEXTS.includes(context)) continue;
      files[context] = body;
      applied.push({ name: item.name ?? '', context });
    }
    if (!applied.length) return { applied, source };
    source = 'profile';
    profileName = player || folder || profileName;
    playerName = player ?? playerName;
    generalText = general ?? generalText;
    profileFolder = folder ?? profileFolder;
    crossHairColor = color ?? crossHairColor;
    if (Object.keys(words).length) generalOptions = words;
    rebuild();
    save();
    changed('import');
    return { applied, source, folder };
  };

  /** Take an account profile (features/game-profiles: `{ name, playerName,
   *  files }`, the files keyed `Controls/Common.con` ...) over the shipped
   *  maps, as an import of that folder would. Kept in localStorage too, as
   *  the copy an offline page plays with. */
  controls.applyProfile = profile => {
    if (!profile || typeof profile !== 'object') return false;
    const given = profile.files && typeof profile.files === 'object' ? profile.files : {};
    files = { ...CONTROLS_DEFAULTS.files };
    for (const context of CONTEXTS) {
      const text = given[PROFILE_FILE_KEYS[context]];
      if (typeof text === 'string' && text) files[context] = text;
    }
    const general = typeof given[GENERAL_OPTIONS_FILE] === 'string' ? given[GENERAL_OPTIONS_FILE] : null;
    source = 'profile';
    account = typeof profile.name === 'string' ? profile.name : null;
    profileFolder = account;
    playerName = (typeof profile.playerName === 'string' && profile.playerName.trim()) ? profile.playerName
      : parsePlayerName(general);
    profileName = playerName || account;
    generalText = general;
    crossHairColor = parseCrossHairColor(general);
    generalOptions = general ? parseGeneralOptions(general) : {};
    rebuild();
    save();
    changed('account');
    return true;
  };

  /** What the account stores for the maps in use: `{ playerName, files }`
   *  in the contract's shape. The general options file is the imported one;
   *  without one, a short one is written from what the page knows. */
  controls.profilePayload = () => {
    const out = {};
    for (const context of CONTEXTS) out[PROFILE_FILE_KEYS[context]] = files[context] ?? CONTROLS_DEFAULTS.files[context];
    let general = generalText;
    if (!general && (playerName || crossHairColor || Object.keys(generalOptions).length)) {
      const lines = ['rem *** Written by the bfstats viewer ***'];
      if (playerName) lines.push(`game.setPlayerName "${playerName}"`);
      if (crossHairColor) lines.push(`game.setCrossHairColor ${crossHairColor.map(v => Number(v).toFixed(6)).join(' ')}`);
      for (const [verb, value] of Object.entries(generalOptions)) lines.push(`${verb} ${value}`);
      general = `${lines.join('\n')}\n`;
    }
    if (general) out[GENERAL_OPTIONS_FILE] = general;
    return { ...(playerName ? { playerName } : {}), files: out };
  };

  /** The profile's player name (`game.setPlayerName`), or null. */
  controls.playerName = () => playerName;

  /** Where the maps in use came from: `{ source, account, folder }`. */
  controls.profileOrigin = () => ({ source, account, folder: profileFolder });

  /** Called with `{ reason }` after an import (`import`), a reset to the
   *  shipped maps (`reset`), a SAVE of the CONTROLS screen's edits (`edit`)
   *  or an account profile taken (`account`). Returns an
   *  unsubscribe. */
  controls.onChange = fn => { listeners.add(fn); return () => listeners.delete(fn); };

  controls.resetDefaults = () => {
    files = { ...CONTROLS_DEFAULTS.files };
    source = 'defaults';
    profileName = null;
    crossHairColor = null;
    generalOptions = {};
    playerName = null;
    generalText = null;
    profileFolder = null;
    account = null;
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* as above */ }
    rebuild();
    changed('reset');
  };

  /** The crosshair colour in the profile's own 0-255 units: the imported
   *  profile's `game.setCrossHairColor`, else the shipped default profile's.
   *  The HUD divides it by 256, as the game's layout does. */
  controls.crossHairColor = () => crossHairColor ?? DEFAULT_CROSSHAIR_COLOR;
  /** `game.setCrossHairColor r g b` typed at the console: the profile's
   *  colour from now on, in its own 0-255 (XHIT-7). */
  controls.setCrossHairColor = rgb => {
    const valid = validCrossHairColor(rgb);
    if (valid) crossHairColor = valid;
    return controls.crossHairColor();
  };

  /** The profile's `GeneralOptions.con` words the page honours, the shipped
   *  Default profile's where the profile says nothing. */
  controls.generalOptions = () => ({ ...DEFAULT_GENERAL_OPTIONS, ...generalOptions });

  /** One line of the imported `GeneralOptions.con` rewritten (or added), so
   *  the account's copy says what the screen set. */
  const patchGeneralText = (verb, text) => {
    if (!generalText) return;
    const line = new RegExp(`^${verb.replace('.', '\\.')}\\b.*$`, 'mi');
    if (text === null) generalText = generalText.replace(new RegExp(`^${verb.replace('.', '\\.')}\\b.*\\r?\\n?`, 'mi'), '');
    else if (line.test(generalText)) generalText = generalText.replace(line, `${verb} ${text}`);
    else generalText = `${generalText.replace(/\s*$/, '')}\n${verb} ${text}\n`;
  };

  /**
   * OPTIONS > CUSTOMIZE writes one word of the profile's general options
   * (`play/controls-screen.js`, the game's `SaveGeneralOptions`): a number
   * for a `DEFAULT_GENERAL_OPTIONS` verb, `[r, g, b]` in 0-255 for
   * `game.setCrossHairColor`. Kept at once, with the maps; the page takes it
   * through `describe().vars` (`page-console.js` `applyControlProfile`).
   * Returns whether the word was one of them.
   */
  controls.setGeneralOption = (verb, value) => {
    if (verb === 'game.setCrossHairColor') {
      const valid = validCrossHairColor(value);
      if (!valid) return false;
      crossHairColor = valid.map(v => Math.max(0, Math.min(255, v)));
      patchGeneralText(verb, crossHairColor.map(v => Number(v).toFixed(6)).join(' '));
    } else if (verb in DEFAULT_GENERAL_OPTIONS && Number.isFinite(Number(value))) {
      generalOptions = { ...generalOptions, [verb]: Number(value) };
      patchGeneralText(verb, String(Number(value)));
    } else {
      return false;
    }
    save();
    changed('general');
    return true;
  };

  /** CUSTOMIZE's DEFAULT: the shipped Default profile's general options. */
  controls.resetGeneralOptions = () => {
    for (const verb of Object.keys(generalOptions)) patchGeneralText(verb, null);
    patchGeneralText('game.setCrossHairColor', null);
    generalOptions = {};
    crossHairColor = null;
    save();
    changed('general');
  };

  /** What the sidebar paints: where the maps came from, and every player
   *  trigger's bindings in the game's own display wording. */
  controls.describe = () => {
    const triggers = [];
    const seen = new Set();
    for (const bucket of ['common', 'infantry', 'air', 'land']) {
      for (const b of buckets[bucket]) {
        if (isGameTrigger(b.trigger) || seen.has(b.trigger)) continue;
        seen.add(b.trigger);
        triggers.push(b.trigger);
      }
    }
    const rows = [];
    for (const trigger of triggers) {
      const labels = new Set();
      for (const context of ['infantry', 'air', 'land']) {
        for (const b of bindingsFor(trigger, context)) {
          const d = describeBinding(b);
          if (d) labels.add(d);
        }
      }
      if (labels.size) rows.push({ trigger, labels: [...labels] });
    }
    // The profile's `GeneralOptions.con` words ride with the maps' own
    // `game.set*` lines: `page-console.js` `applyControlProfile` runs them all.
    return { source, profileName, vars: { ...DEFAULT_GENERAL_OPTIONS, ...generalOptions, ...vars }, rows };
  };

  load();
  rebuild();

  return controls;
}
