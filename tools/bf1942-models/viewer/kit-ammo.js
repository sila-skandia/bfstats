// The soldier's ammunition, per kit item, for the life of the soldier.
//
// In the engine every kit item is its own `FireArms` and the counts live on
// it — `magSize` rounds in the loaded magazine, `numOfMag` magazines carried,
// the round count of the one in hand — for as long as the soldier does.
// Raising another item (`selectItem`) changes which `FireArms` is active; it
// does not touch the one put away, so a pouch thrown empty is still empty
// when the "4" key brings it back. Only two things ever put rounds back:
// a spawn (a new soldier is a new kit, full) and a `SupplyDepot`'s
// `reloadAmmo` (`supply.js`, `KitAmmo.rearm`), which gives spare magazines
// back and never fills the loaded one of an item that carries more than one
// (SUP-8). A kit picked up off the ground replaces the
// lot with the counts and the heat its last owner left (`adopt`,
// `kit-drops.js`, KITDROP-7 and KITDROP-9).
//
// `map.html` used to mint the counts on the viewmodel rig instead — every
// `loadHandWeapon` started a full magazine — so a slot switch away and back
// was a free resupply (three grenades, then three more, then three more).
// The rig is a presentation object and is destroyed on every switch; the
// counts belong here, keyed by item template, owned by the kit.
//
// The item's heat lives here too (`itemHeat`), for the same reason.
//
// No DOM and no three.js: `tests/kit_ammo_harness.mjs` drives this under
// plain node.

import { FireState, reloadAmmo, rearmTypeFor, ammoTypeOf } from './fire-state.js';

/** Rounds a full magazine holds. A negative `magSize` is the engine's
 *  unlimited ammo (the knife's -1), read as Infinity so a trigger gate and a
 *  reload check can compare it plainly. No magazine at all (a bare weapon
 *  without stats) is unlimited too, which is what the page always did. */
export function magazineSize(magazine) {
  if (!magazine) return Infinity;
  return magazine.size >= 0 ? magazine.size : Infinity;
}

/** Spare magazines carried beside the loaded one. `magazines` (`numOfMag`)
 *  counts the total, the way the HUD's spare box does, so a `numOfMag 1`
 *  grenade pouch has none spare and a `numOfMag 5` Thompson has four. */
export function spareMagazines(magazine) {
  if (!magazine) return 0;
  return Math.max((magazine.magazines ?? 1) - 1, 0);
}

/** One item's counts. `rounds` is the loaded magazine, `mags` the spares;
 *  `size` and `spares` are what a full one holds, kept beside the live
 *  counts so a refill needs no second look at the weapon data. */
export class AmmoEntry {
  constructor(name, magazine) {
    this.name = name;
    this.size = magazineSize(magazine);
    this.spares = spareMagazines(magazine);
    this.rounds = this.size;
    this.mags = this.spares;
    // A depot's rounds not yet a whole magazine (`FireArms+0x290`, `rearm`).
    this.pool = 0;
    // `numOfMag -1`: the engine's unlimited magazines, which a depot leaves.
    this.unlimitedMags = (magazine?.magazines ?? 1) < 0;
    // The item's `ObjectTemplate.AmmoType`, the tag a depot row's id matches
    // (SUP-2), when its magazine words carry it (a bake since 2026-11-12);
    // else `rearm`'s table answers by name (`ammoTypeOf`).
    this.ammoType = magazine?.ammoType ?? null;
    // The item's heat, a `FireState` over its heat words, built the first
    // time the item is raised (`itemHeat`); null for a
    // weapon with none. A depot gives rounds, not a cold barrel, so `refill`
    // leaves it; a new life is a new entry, cold. A kit picked up off the
    // ground (`adopt`) is a new entry too, but it brings the heat its last
    // owner left (KITDROP-9), held in `carriedHeat` until `itemHeat` builds
    // the state.
    this.heat = null;
    this.carriedHeat = null;
    // A clip is in the gun. `FireArms::EjectClip` clears it and
    // `ReloadFinished` sets it again when the new magazine holds a round
    // (the FireArms' own byte +0x29e, ledger FA-7), so a Garand put away
    // empty does not ping a second time when it is raised.
    this.clipIn = true;
    // Made for a weapon linked to this one before this one was ever raised
    // (`KitAmmo.linked`), from the linking weapon's magazine words: the
    // counts are measured again when the item's own words arrive.
    this.borrowed = false;
    // `cantSelectWhenNoAmmo` (`HandFireArms::enable` refuses the raise while
    // the item has nothing left, `kit-select.js`): kept with the counts, so an
    // item put away empty is refused before its rig is ever fetched again.
    this.cantSelect = !!magazine?.cantSelectWhenNoAmmo;
  }

  /** The item's own magazine words, arriving after a linked weapon had to
   *  stand in for them: what was spent stays spent. */
  rebase(magazine) {
    const usedRounds = Number.isFinite(this.size) ? this.size - this.rounds : 0;
    const usedMags = this.spares - this.mags;
    this.size = magazineSize(magazine);
    this.spares = spareMagazines(magazine);
    this.rounds = Number.isFinite(this.size) ? Math.max(0, this.size - usedRounds) : this.size;
    this.mags = Math.max(0, this.spares - usedMags);
    this.unlimitedMags = (magazine?.magazines ?? 1) < 0;
    this.ammoType = magazine?.ammoType ?? null;
    this.cantSelect = !!magazine?.cantSelectWhenNoAmmo;
    this.borrowed = false;
  }

  /** Nothing to give: the engine's depot ticks every half second for as
   *  long as the soldier stands on it, and a soldier owed nothing hears no
   *  give sound. */
  get full() {
    return this.rounds >= this.size && this.mags >= this.spares;
  }

  /** Back to a spawn loadout. True if anything changed. Not a depot's give
   *  (that is `rearm`): a harness's or a replay's whole refill. */
  refill() {
    if (this.full) return false;
    this.rounds = this.size;
    this.mags = this.spares;
    this.pool = 0;
    return true;
  }

  /**
   * A depot's `units` of this item's ammo row, through the engine's own
   * `FireArms::reloadAmmo` (`fire-state.js` `reloadAmmo`, SUP-8): a
   * `numOfMag 1` item (a grenade pouch, a pack) is topped up in place, any
   * other only gets whole spare magazines behind the loaded one, which stays
   * as it is. True if the item now holds more than it did. An empty
   * `autoReload` item given a spare starts its reload in the hand-weapon
   * step, the way any dry magazine does (`hand-fire.js` `stepDryMagazine`).
   */
  rearm(units) {
    if (this.unlimitedMags) return false;
    const before = this.rounds + this.mags * (Number.isFinite(this.size) ? this.size : 0);
    const mag = { loaded: this.rounds, spares: this.mags, pool: this.pool };
    reloadAmmo(mag, this.size, this.spares + 1, units);
    this.rounds = mag.loaded;
    this.mags = mag.spares;
    this.pool = mag.pool;
    return this.rounds + this.mags * (Number.isFinite(this.size) ? this.size : 0) > before;
  }
}

/**
 * An item's heat (ledger GUN-14, GUN-15): the M249's and the PKM's
 * `heatAddWhenFire`, `coolDownPerSec` and `timeDelayOnOverHeat`, under the law
 * the vehicle guns already run (`fire-state.js` `FireState`, built over the
 * heat words alone, so its magazine half is unlimited and the entry keeps the
 * rounds). Built once per `entry`, so it lasts the life the counts do: the
 * heat is a field of the item's own FireArms, which a holster and a raise
 * leave as they were (`HandFireArms::disable` / `enable`), so a hot gun
 * swapped away comes back hot. `data` is the weapon's block (`hw.data`), whose
 * `heat` carries the words. A weapon with none gets null, and so does a thrown
 * one: `velocityDependentOnHeat` makes the same field the throw's charge,
 * which the pull resets and nothing overheats.
 */
export function itemHeat(entry, data) {
  const words = data?.heat;
  if (!entry || !(words?.heatAddWhenFire > 0) || words.velocityDependentOnHeat) return null;
  if (!entry.heat) {
    entry.heat = new FireState({ ...words, roundOfFire: data.roundOfFire });
    // A gun off the ground: its heat and a running lockout, as they were when
    // it was dropped. `disable` zeroed its fire timer, and nothing drained
    // while it lay there (KITDROP-9).
    const carried = entry.carriedHeat;
    if (carried) {
      entry.heat.heat = Math.fround(Math.max(0, carried.heat || 0));
      entry.heat.overheatRemaining = Math.max(0, carried.overheat || 0);
      entry.carriedHeat = null;
    }
  }
  return entry.heat;
}

/** The whole kit's ammunition, keyed by item template. Case-insensitive,
 *  because the kit files and the weapons' own `create` lines disagree on
 *  casing and the same item must land on the same entry either way. */
export class KitAmmo {
  #entries = new Map();

  static key(name) {
    return String(name || '').toLowerCase();
  }

  /** A new life: a new kit, nothing carried over. */
  reset() {
    this.serverSupplyUntil = 0;
    this.#entries.clear();
  }

  /** The counts for `name`, created full from `magazine` the first time the
   *  item is raised — the engine's own inventory is full at spawn, and an
   *  item never raised is one whose counts nobody has read yet. */
  entry(name, magazine) {
    const key = KitAmmo.key(name);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = new AmmoEntry(name, magazine);
      this.#entries.set(key, entry);
    } else if (entry.borrowed && magazine) {
      entry.rebase(magazine);
    }
    return entry;
  }

  /**
   * The counts a weapon with `setWeaponLink` fires from: those of the kit's
   * item at the linked index, `name` (ledger FA-8). `FireArms::mags()`
   * (lnxded 0x0828ca40) follows the link to that item's own magazine vector,
   * so FHSW's bayonet rifle in slot 1 and the plain rifle in slot 3 spend
   * one rifle's rounds. `standIn` is the linking weapon's magazine block,
   * used until the item itself is raised and brings its own (`rebase`).
   */
  linked(name, standIn) {
    const key = KitAmmo.key(name);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = new AmmoEntry(name, standIn);
      entry.borrowed = true;
      this.#entries.set(key, entry);
    }
    return entry;
  }

  /** The counts for an item that may never have been raised: null then. */
  peek(name) {
    return this.#entries.get(KitAmmo.key(name)) ?? null;
  }

  /** A kit picked up off the ground: its items come with whatever their last
   *  owner left in them. `BFSoldier::pickupKit` (lnxded 0x08279390) moves the
   *  dropped kit's own `FireArms` onto the soldier and `addItem` (0x08277bd0)
   *  refills nothing (`kit-drops.js`). `rows` are `snapshot()` rows; an item
   *  with no row is one its owner never raised, and comes up full on its first
   *  raise here as it would have there. */
  adopt(rows) {
    this.reset();
    for (const row of rows ?? []) {
      if (!row?.name) continue;
      const entry = new AmmoEntry(row.name, null);
      entry.size = Number.isFinite(row.size) ? row.size : Infinity;
      entry.spares = Number.isFinite(row.spares) ? row.spares : 0;
      entry.rounds = Number.isFinite(row.rounds) ? row.rounds : entry.size;
      entry.mags = Number.isFinite(row.mags) ? row.mags : entry.spares;
      if (row.heat) entry.carriedHeat = { heat: row.heat.heat, overheat: row.heat.overheat };
      entry.cantSelect = !!row.cantSelect;
      this.#entries.set(KitAmmo.key(row.name), entry);
    }
  }

  /** A depot cycle's give (`SupplyDepot::reloadAmmo` 0x08323770, SUP-8):
   *  every item the kit holds takes the units of the depot row its
   *  `AmmoType` matches (`types`, `supply.js` `ammoTypes` with each row's
   *  `units` this cycle; `rearmTypeFor`): an Ammobox's 1.2/s rows for
   *  grenades, the pack and launchers, its 15/s row for guns. `table` is the
   *  tree's `damage.json` `ammoTypes` (`ammoTypeOf`), for items whose words
   *  do not carry the tag. True if any item took a round — the caller's cue
   *  to play the give sound. */
  rearm(types, table = null) {
    let gave = false;
    for (const entry of this.#entries.values()) {
      const type = rearmTypeFor(entry, types, ammoTypeOf(entry, entry.name, table));
      if (type && entry.rearm(type.units)) gave = true;
    }
    return gave;
  }

  /** Every item in the kit back to full, as a spawn equips it. True if any
   *  item was short. Not a depot's give, which is `rearm`. */
  refill() {
    let gave = false;
    for (const entry of this.#entries.values()) {
      if (entry.refill()) gave = true;
    }
    return gave;
  }

  /** Plain rows, for a harness or a debug hook. */
  snapshot() {
    return [...this.#entries.values()].map(e => {
      const row = { name: e.name, rounds: e.rounds, mags: e.mags, size: e.size, spares: e.spares };
      // A hot gun's heat and lockout ride with the kit it is dropped in
      // (KITDROP-9); one never raised since a pickup still carries its own.
      const heat = e.heat
        ? { heat: e.heat.heat, overheat: e.heat.overheatRemaining }
        : e.carriedHeat;
      if (heat && (heat.heat > 0 || heat.overheat > 0)) row.heat = { ...heat };
      if (e.cantSelect) row.cantSelect = true;
      return row;
    });
  }
}
