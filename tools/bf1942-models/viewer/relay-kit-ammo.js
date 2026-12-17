// A relay count belongs to a particular item's magazine. The low two bits
// select the fields, and each field stores its count plus one (zero means
// unknown). Require both the exact length and values the item can hold.
import { healingPackKind } from './healing-packs.js';

export function decodeAmmo(count, bits, magazine) {
  if (!Number.isInteger(count) || count < 2 || count > 32 ||
      !Number.isInteger(bits) || bits < 0 || bits >= 2 ** count) return null;
  const mask = bits & 3;
  let pos = 2;
  const out = {};
  for (const [flag, key, bound] of [[1, 'rounds', magazine.size], [2, 'mags', Math.max(1, magazine.magazines ?? 1)]]) {
    if (!(mask & flag)) continue;
    if (!Number.isInteger(bound) || bound < 1) return null;
    const width = Math.ceil(Math.log2(bound + 2));
    const value = Math.floor(bits / 2 ** pos) % 2 ** width - 1;
    if (value > bound) return null;
    if (value >= 0) out[key] = value;
    pos += width;
  }
  return pos === count ? out : null;
}

const lower = name => String(name ?? '').toLowerCase();

// Only items with finite ammunition take a child id, in declaration order.
// loadouts.weapons is sorted by key binding, so walk items instead. Missing
// metadata would shift every subsequent id. Leave that kit alone.
async function specsFor(row, read) {
  const weapons = new Map(row.weapons.map(w => [lower(w.weapon), w.weapon]));
  const names = row.items.map(name => weapons.get(lower(name))).filter(Boolean);
  if (names.length !== row.weapons.length) return [];
  const specs = await Promise.all(names.map(async name => ({ name, magazine: await read(name) })));
  if (specs.some(s => !s.magazine || (s.magazine.link ?? -1) >= 0)) return [];
  return specs.filter(s => Number.isInteger(s.magazine.size) && s.magazine.size > 0);
}

export function createKitSync(page, readMagazine) {
  const cache = new WeakMap();
  let active;
  return function sync(kit, now) {
    if (!kit || !page.kitLife || !page.kitAmmo) return;
    if (active?.id !== kit.id || active.gen !== kit.gen || active.life !== page.kitLife || active.name !== kit.name) {
      const kits = page.loadouts?.kits;
      const key = kits && Object.keys(kits).find(k => lower(k) === lower(kit.name));
      const row = kits?.[key];
      if (!row?.items || !row.weapons?.length) return;
      // Even two kits of the same class have independent inventory.
      if (lower(page.currentKit()) !== lower(key) || active?.life === page.kitLife) {
        if (!page.equipKit(key)) return;
      }
      const state = active = { id: kit.id, name: kit.name, gen: kit.gen, life: page.kitLife,
        version: 0, good: 0, bad: 0, fresh: true };
      if (!cache.has(row)) cache.set(row, specsFor(row, readMagazine).catch(() => []));
      cache.get(row).then(specs => { state.specs = specs.map(spec => ({ ...spec })); });
    }
    if (!active.specs || active.version === kit.version) return;
    for (const [i, spec] of active.specs.entries()) {
      for (const raw of kit.rows.get(kit.id + 1 + i) ?? []) {
        if (raw.version <= active.version) continue;
        const fields = decodeAmmo(raw.count, raw.bits, spec.magazine);
        if (!fields) { active.bad++; continue; }
        active.good++;
        for (const key of Object.keys(fields)) {
          if (fields[key] > spec[key]) spec.rose = true;
          spec[key] = fields[key];
          (spec.pending ??= {})[key] = fields[key];
        }
      }
    }
    active.version = kit.version;
    if (!active.good || active.bad > active.good + 2) return;
    for (const spec of active.specs) {
      if (!spec.pending) continue;
      const { rounds, mags } = spec.pending;
      const entry = page.kitAmmo.entry(spec.name, spec.magazine);
      const held = page.handWeapon;
      const pack = healingPackKind(spec.name);
      const firing = !active.fresh && !pack && lower(held?.name) === lower(spec.name) && now - held.lastShotAt < 1500;
      // Mags includes the loaded one. A late shot echo should neither bill
      // the shot twice nor give a round back while the burst continues.
      const next = mags === 0 ? 0 : rounds;
      const spare = mags == null ? entry.mags : Math.max(0, mags - 1);
      const loaded = next == null || (firing && !(spec.rose && next > entry.rounds)) ? entry.rounds : next;
      if (!active.fresh && !pack && spec.rose && (loaded > entry.rounds || spare > entry.mags)) {
        page.kitAmmo.serverSupplyUntil = now + 2000;
      }
      entry.rounds = loaded;
      entry.mags = spare;
      spec.pending = null;
      spec.rose = false;
    }
    active.fresh = false;
  };
}
