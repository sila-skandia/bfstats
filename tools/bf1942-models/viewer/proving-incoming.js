// Incoming contacts for The Range. The referee and gunfire keep their own
// damage rules. Only the readout consumes these records.
import { BOT_FIRE_RANGE } from './bot-referee.js';
import { roundAttackerMaterial } from './crash-damage.js';
import { CG_PROJECTILES } from './static-index.js';

/** A direct contact with the player or any part of their current vehicle. */
export function rangePlayerHit(record, localId, root, visuals) {
  if (!record || record.kind === 'endOfLife') return false;
  if (record.target != null) return record.target === localId;
  if (!root || !(record.owner >= 0)) return false;
  for (let node = visuals.get(record.owner)?.node; node; node = node.parent) {
    if (node === root) return true;
  }
  return false;
}

/**
 * The bot referee tests instant rays against bodies and terrain. For the
 * readout, also ask the world's collider about the segment up to that
 * contact. An intervening hull can be the player's or block a body behind
 * it. Report just the first contact, without feeding a hit back into play.
 */
export function rangeRayHit(guns, stats, round, body) {
  const { origin, dir } = round;
  const limit = round.dist ?? (stats?.reach > 0 ? Math.min(stats.reach, BOT_FIRE_RANGE) : BOT_FIRE_RANGE);
  const surface = guns.collider?.cast(...origin, ...dir, limit, -1, CG_PROJECTILES);
  if (surface && surface.kind !== 'object') return null;
  if (!surface && !body) return null;
  // The collider and referee reuse their scratch records on the next ray.
  const record = {
    origin: origin.slice(), travel: dir.slice(), travelled: surface?.t ?? body.dist,
    attacker: roundAttackerMaterial(guns, stats?.round),
  };
  if (surface) {
    return {
      ...record, kind: 'object', owner: surface.owner, material: surface.material,
      point: [surface.x, surface.y, surface.z], normal: [surface.nx, surface.ny, surface.nz],
    };
  }
  // roundHit.travel is the offset to the actual joint. Its position can
  // differ from the nearest point on the ray used to order contacts.
  const point = origin.map((v, i) => v + (body.hit?.travel?.[i] ?? dir[i] * body.dist));
  return {
    ...record, kind: 'soldier', owner: -1, target: body.targetId, material: body.material,
    point, bone: body.hit?.bone ?? null, seated: !!body.hit?.seated,
    feetY: body.hit?.height == null ? null : point[1] - body.hit.height,
  };
}
