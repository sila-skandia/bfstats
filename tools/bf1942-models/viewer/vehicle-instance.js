// One vehicle instance per hull (features/vehicle-instance-refactor).
//
// A hull is one object however many people sit in it: one seat model
// (`seats.js VehicleOccupancy`: the survey, the seat order and one aim rig
// per seat), one drivetrain, one body adoption, one set of gun groups per
// seat, and the seat map (`seatId -> playerId`). The human and every bot hold
// a `SeatHandle` -- `{ instance, seatId }` -- and nothing else, and the
// registry's three mutations (`enter`, `leave`, `switchSeat`) are the only
// way into, out of or across a hull, for both.
//
// What used to go wrong without this: each occupant built its own
// `VehicleOccupancy` and its own drivetrain, so a human gunner behind a bot
// driver owned a second, idle drive on the same node. The bot's integrated
// and fed the audio, the human's wrote the node (the camera stayed put while
// the tank was heard moving), and on exit the bot's `applyTransform` put the
// hull back where it really was.
//
// The drive is built when someone takes the root seat of a drivable hull
// and is kept until the last occupant leaves: a gunner left behind by his
// driver rides a coasting hull, and a gunner alone in a parked hull sits on
// a parked body. The world steps the drive once a tick, from the root seat
// holder's input (`world.js #assignIntegrators`).
//
// Nothing here knows about the page: the drive options, the body world, the
// guns, the audio rack and the scene freeze are handed in as `env`.
//
// A hull has a team, and only that team gets in (`mayEnterHull`, ledger
// SEAT-26..SEAT-28, features/vehicle-entry-team-rule). The engine keeps it on
// the root `PlayerControlObject` (+0x170, a reference count beside it at
// +0x174): every occupant who takes any seat stamps his team on the root
// (`PlayerControlObject::enter` 0x0831714d -> `setTeam` 0x0831a5f0) and every
// one who leaves takes his count back (`exit` 0x08318233 / `exitPlayer`
// 0x083185fa -> `clearTeam` 0x0831a610), the last one out leaving it 0. So a
// crewed hull is its crew's side and an empty one is nobody's: stealing an
// empty enemy tank is the game, climbing into a crewed one is not.

import { VehicleOccupancy, DRIVE_KINDS } from './seats.js';
import { airborneDrive } from './airborne.js';

/**
 * The engine's entry rule: a player may take a seat of a hull whose team is
 * none (0) or his own. `GameServer::toggleEntryPoint` (lnxded 0x0814ee70) reads
 * the root PCO's `getTeam` (IPlayerControlObject vt+0x74) against the player's
 * team (`BFPlayer+0x7c`) and returns on a mismatch with a non-zero team
 * (0x0814f13d..0x0814f15e), after whichever finder ran, and `BFfindEntryPoint`
 * 0x0831d770 already skips such a hull's doors (0x0831da58..0x0831da71), so the
 * nearest door that may be taken wins. `GameServer::enterVehicle` 0x0814e860
 * itself compares nothing: the seat switch inside a hull (`checkPlayerTriggers`)
 * reaches it without the rule, and needs none.
 *
 * `team` 0 or absent is a player with no side, which the engine never seats:
 * the viewer's free camera flying a vehicle (the pilot box), not a soldier. It
 * passes and stamps nothing.
 */
export function mayEnterHull(hullTeam, team) {
  return !hullTeam || !team || hullTeam === team;
}

/** The options every seat's gun groups are collected with (the page's). */
export const SEAT_GUN_OPTIONS = {
  replace: false,
  speedScale: 1,
  maxRange: 1500,
  roundLifetime: 'data',
  tracerLength: 'data',
  // A seat gun's own `fireDelay` (FA-13): `gun-cycle.js` holds the round.
  fireDelay: true,
  // And its `fireOnce` (GUN-22): `gun-cycle.js` takes one round a press.
  fireOnce: true,
};

/**
 * What an occupant holds: the hull and the seat. It answers the questions the
 * world, the HUD and the camera used to ask a per-occupant `VehicleOccupancy`
 * (`activeSeatId`, `turret`, `isActiveRoot`, `cameraNode`, ...), for its own
 * seat, from the hull's one seat model.
 */
/**
 * Whether the hull at `root` flies itself from the moment it exists: no
 * `SeatObject` anywhere in its tree, and every flown Engine of it a bit-4 type
 * (`c_ETRocket` 0x11, `c_ETTorpedo` 0x19), which starts itself at creation and
 * pins its own throttle to 1.0 every tick (ledger PHY-20). Read off the node
 * tree alone, so the load settle can ask it before any drive exists
 * (`hull-bodies.js`). FinnWars' `Sb-2_autofly` (2026-11-29).
 */
export function selfFlyingRoot(root) {
  if (!root?.traverse) return false;
  let seats = 0, flown = 0, started = 0;
  root.traverse(o => {
    const data = o.userData;
    if (data?.templateKind === 'SeatObject') seats++;
    if (data?.templateKind !== 'Engine') return;
    const type = data.physics?.engineType;
    if (type === 'c_ETPlane' || type === 'c_ETRocket' || type === 'c_ETTorpedo') {
      flown++;
      if (type !== 'c_ETPlane') started++;
    }
  });
  return seats === 0 && flown > 0 && started === flown;
}

export class SeatHandle {
  constructor(instance, seatId, playerId) {
    this.instance = instance;
    this.seatId = seatId;
    this.playerId = playerId;
  }

  get root() { return this.instance.root; }
  get rootId() { return this.instance.rootId; }
  get rootKind() { return this.instance.rootKind; }
  get order() { return this.instance.occupancy.order; }
  get survey() { return this.instance.occupancy.survey; }
  get turrets() { return this.instance.occupancy.turrets; }
  get drive() { return this.instance.drive; }
  /** The seat this occupant sits in (the old per-occupant name). */
  get activeSeatId() { return this.seatId; }
  /** This seat's aim rig, or null for a seat with none. */
  get turret() { return this.instance.occupancy.turrets.get(this.seatId) ?? null; }
  /** This seat's gun groups: `driven` (the drivetrain root's own FireArms,
   *  fired from the drive's inputs) and `manned` (the seat's own). */
  get groups() { return this.instance.groupsOf(this.seatId); }

  seatInfo(id) { return this.instance.occupancy.seatInfo(id); }
  seatKind(id) { return this.instance.occupancy.seatKind(id); }
  seatIdAt(position) { return this.instance.occupancy.seatIdAt(position); }
  isActiveRoot() { return this.seatId === this.instance.rootId; }
  applyTurrets() { this.instance.occupancy.applyTurrets(); }
  cameraNode() { return this.instance.occupancy.cameraNodeOf(this.seatId); }
  activeFireArmsNodes() { return this.instance.occupancy.fireArmsNodesOf(this.seatId); }
  activeHud() { return this.instance.occupancy.hudOf(this.seatId); }
  showsTurretIcon(insideView) { return this.instance.occupancy.showsTurretIconAt(this.seatId, insideView); }
  seatDots(occupants = [], localTeam = 0) {
    return this.instance.occupancy.seatDotsAt(this.seatId, occupants, localTeam);
  }
  exitLocationNode() { return this.instance.occupancy.exitLocationNodeOf(this.seatId); }
}

/** One hull. */
export class VehicleInstance {
  constructor(root, classes) {
    this.root = root;
    /** The seat model: survey, seat order, one aim rig per seat. Its own
     *  `activeSeatId` is unused; a seat belongs to a `SeatHandle`. */
    this.occupancy = new VehicleOccupancy(root, classes);
    /** seatId -> playerId */
    this.seats = new Map();
    /** playerId -> SeatHandle */
    this.handles = new Map();
    /** seatId -> { driven, manned } gun groups, while the seat is held. */
    this.guns = new Map();
    /** The root PCO's team (`PlayerControlObject+0x170`): the side of the
     *  last occupant who took a seat, 0 while nobody has. The instance lives
     *  exactly as long as someone sits in the hull, which is the life of the
     *  engine's count at +0x174; its end is `clearTeam` reaching 0. */
    this.team = 0;
  }

  get drive() { return this.occupancy.drive; }
  get rootId() { return this.occupancy.rootId; }
  get rootKind() { return this.occupancy.rootKind; }
  get empty() { return this.seats.size === 0; }
  holder(seatId) { return this.seats.get(seatId) ?? null; }
  /** The player at the wheel, or null. */
  get driver() { return this.seats.get(this.rootId) ?? null; }
  /** Does this hull's root seat build a drivetrain? */
  get drivable() { return DRIVE_KINDS.includes(this.rootKind); }
  groupsOf(seatId) { return this.guns.get(seatId) ?? EMPTY_GROUPS; }
}

const EMPTY_GROUPS = Object.freeze({ driven: Object.freeze([]), manned: Object.freeze([]) });

/**
 * Put a released drive's wheels back on the pose it found them in. A land
 * drive lifts each `Spring` node by its compression every frame
 * (`#applyWheels`), and the next drive built on the hull reads its axles' rest
 * off those same nodes (`collectChassis`: the node's matrix against the
 * root's). Left lifted, every boarding after the first started from axles
 * 0.14 m higher up the hull, and the Sherman sank that much each time it was
 * taken: 60.675, 60.539, 60.402 on El Alamein's Sherman_2 (Brief F item 2).
 * The parked body poses no wheels, so the rest pose is also what a parked hull
 * shows.
 */
function restWheels(drive) {
  for (const wheel of drive.wheels ?? []) {
    if (!wheel?.node || !wheel.basePosition || !wheel.baseQuaternion) continue;
    wheel.node.position.copy(wheel.basePosition);
    wheel.node.quaternion.copy(wheel.baseQuaternion);
    wheel.node.updateMatrix?.();
  }
}

/**
 * Every occupied hull, keyed by its root node, and every seated player.
 *
 * `env`:
 *  - `classes`: `{ Aircraft, GroundVehicle, TrackedVehicle, Ship }` for the seat
 *    model's `ensureDrive`;
 *  - `buildDrive(instance)`: build the hull's drivetrain (the page passes its
 *    drive options through `instance.occupancy.ensureDrive`) and return it, or
 *    null when the root builds none;
 *  - `world()`: the World the occupants are mounted in (null: none yet);
 *  - `guns`: a GunFire (collect / release / setFiring), or null headless;
 *  - `adopt(drive)` / `release(drive)`: the body world takes the drive over /
 *    gets the hull back as a parked body;
 *  - `thaw(root)` / `freeze(root)`: the scene's matrix walk;
 *  - `claimAudio(playerId, root, drive, groups)` / `releaseAudio(playerId, root)`;
 *  - `onChange(instance)`: a seat, the drive or the guns changed;
 *  - `destroyOnExit(pcoNode, root)`: a player got out of a seat whose
 *    PlayerControlObject says `destroyOnExit` (ledger SEAT-38);
 *  - `fireOnceNames()`: the level's `scene.json` `fireOnce` list (GUN-22).
 * Every hook is optional.
 */
export class VehicleRegistry {
  constructor(env = {}) {
    this.env = env;
    /** root node -> VehicleInstance */
    this.instances = new Map();
    /** playerId -> SeatHandle */
    this.seated = new Map();
    /**
     * root node -> { drive, kind }: the hull's last flight, kept after the last
     * man leaves it. `instances` is gone by then, and the wreck of a plane whose
     * crew the referee stood up first (an AI pilot's death out of `damageLanded`)
     * still has to fly itself down — its drive is the only thing that can.
     */
    this.rootFlights = new Map();
    /**
     * root node -> Map<seatId, [[angle, speed] per axis]>: where each seat's
     * gun was left when the hull's last man got out. A RotationalBundle's
     * angle is the vehicle object's own state in the engine, kept whether
     * anyone sits in it or not, but the page's rigs live in the instance,
     * which lives only while the hull is crewed. On a real server a seat
     * change is an exit and an enter, so the hull is empty between them:
     * the instance went with the rigs, the gun came back at rest, and the
     * server snapped it to where it had been left (owner, Berlin, a
     * Hanomag's and a Kettenkrad's gun, 2026-11-19). A fresh instance's rigs
     * start from it (`VehicleOccupancy.rigFor`), at rest. Only with
     * `env.keepGunAngles` (the page on a real server): the page's own world
     * keeps its hulls crewed across a seat change, and its bots' seeded
     * matches are tuned on guns that come back at rest (Bocage, seeds 1-6:
     * route failures 132 at the mean kept, 109 at rest).
     */
    this.rigAngles = new WeakMap();
    /**
     * root node -> team: the hulls whose team count never comes back to 0.
     * A `teamOnVehicle` spawner's `spawnObject` (0x083140a0) calls the new
     * object's `setTeam` (vt+0x6c) with the spawner's team, with nobody
     * aboard, and nothing ever calls `clearTeam` for it (SEAT-27): the
     * count stays at least 1, so the team is the spawner's until someone
     * gets in, and then the last entrant's (`setTeam` writes the team on
     * every call) for as long as the object lives. `stampTeam` sets it,
     * `clearStamp` forgets it when the node is stood up fresh.
     */
    this.stamps = new Map();
  }

  /** The hull whose root is `root`, if anyone sits in it. */
  instanceOf(root) { return this.instances.get(root) ?? null; }
  /** The drive this hull was last flown by, with its seat kind, or null. */
  lastFlightOf(root) { return this.rootFlights.get(root) ?? null; }
  /** The seat `playerId` holds, or null. */
  seatOf(playerId) { return this.seated.get(playerId) ?? null; }
  /** Who holds `seatId` of the hull at `root`. */
  holder(root, seatId) { return this.instances.get(root)?.holder(seatId) ?? null; }
  /** Who drives the hull at `root`. */
  driverOf(root) { return this.instances.get(root)?.driver ?? null; }
  /** The hull's team (`VehicleInstance.team`): its crew's side, 0 empty;
   *  a stamped hull's (`stamps`) when nobody is aboard. */
  teamOf(root) { return this.instances.get(root)?.team ?? this.stamps.get(root) ?? 0; }
  /** A `teamOnVehicle` spawner put `root` in the world as `team`'s. */
  stampTeam(root, team) { if (root) { this.stamps.set(root, team | 0); this.rigAngles.delete(root); } }
  /** `root` is a fresh object: no stamp of an earlier life holds it, and its
   *  guns stand at rest (`rigAngles`). */
  clearStamp(root) { this.stamps.delete(root); this.rigAngles.delete(root); }
  /** `root`'s guns stand at rest: a fresh object in the same node. */
  forgetRigAngles(root) { if (root) this.rigAngles.delete(root); }
  /** A player's side, as the world records it (0: none, see `mayEnterHull`). */
  playerTeam(playerId) { return this.env.world?.()?.player(playerId)?.team ?? 0; }

  /** The player whose seat fired `group`, or null. */
  firerOf(group) {
    return this.seatOfGroup(group)?.playerId ?? null;
  }

  /** The SeatHandle whose guns include `group`, or null: who fires it and
   *  from which hull (`handle.root`). */
  seatOfGroup(group) {
    if (!group) return null;
    for (const handle of this.seated.values()) {
      const g = handle.groups;
      if (g.driven.includes(group) || g.manned.includes(group)) return handle;
    }
    return null;
  }

  /**
   * A hull nobody can sit in that flies itself: an aircraft root with no
   * `SeatObject` anywhere in its tree whose every flown Engine is a bit-4 type
   * (`c_ETRocket`), which starts itself at creation and pins its own throttle
   * to 1.0 every tick (ledger PHY-20). In the engine an empty
   * PlayerControlObject keeps its physics, so such a hull takes off from its
   * pad on its own. FinnWars' `Sb-2_autofly` is the case: a pad stands it in
   * the air over the line and it flies the bombing run unmanned; without this
   * it hung where it was stood until it dropped (2026-11-29). Its drive is
   * built and handed to the world's coasting list with its engine running;
   * down and at rest it is parked like any hull its last man left. Returns the
   * drive, or null for a hull this does not describe or one already flying.
   */
  launchUnmanned(root) {
    if (!root || this.instances.has(root)) return null;
    const world = this.env.world?.();
    const last = this.rootFlights.get(root);
    if (last && world?.coasting?.has(last.drive)) return null;
    if (!selfFlyingRoot(root)) return null;
    const inst = new VehicleInstance(root, this.env.classes ?? {});
    if (inst.rootKind !== 'air' || !inst.drivable) return null;
    this.env.thaw?.(root);
    this.#ensureDrive(inst, inst.rootId);
    const drive = inst.drive;
    const engines = drive?.lawEngines ?? [];
    if (!drive || !engines.length || !engines.every(e => e.pinnedInput === 1)) {
      if (drive) this.#park(drive);
      this.env.freeze?.(root);
      return null;
    }
    if ('engineRunning' in drive) drive.engineRunning = true;
    this.rootFlights.set(root, { drive, kind: inst.rootKind });
    world?.coastHull?.(drive, () => {
      this.#park(drive);
      this.env.freeze?.(root);
    });
    return drive;
  }

  /**
   * `playerId` takes `seatId` (the root seat when omitted) of the hull at
   * `root`. Returns the SeatHandle, or null when the seat is held, when the
   * hull is another side's (`mayEnterHull`: a crewed enemy hull refuses every
   * door, the human's and every bot's), or when it is the root seat of a
   * drivable hull whose drive cannot be built and `requireDrive` is set. The
   * one who gets in stamps his side on the hull (`PlayerControlObject::enter`
   * 0x0831714d).
   */
  enter(root, seatId, playerId, { requireDrive = false } = {}) {
    if (!root || playerId == null) return null;
    const current = this.seated.get(playerId);
    if (current?.root === root) return this.switchSeat(playerId, seatId ?? current.rootId);
    const team = this.playerTeam(playerId);
    if (!mayEnterHull(this.teamOf(root), team)) return null;
    if (current) this.leave(playerId);
    let inst = this.instances.get(root);
    const fresh = !inst;
    if (fresh) {
      inst = new VehicleInstance(root, this.env.classes ?? {});
      inst.team = this.stamps.get(root) ?? 0;
      if (this.env.keepGunAngles) inst.occupancy.leftAngles = this.rigAngles.get(root) ?? null;
    }
    const seat = seatId || inst.rootId;
    if (inst.holder(seat) != null) return null;
    if (fresh) {
      this.instances.set(root, inst);
      // A hull coasting on since its last crew left it (`leave`) is crewed
      // again: its drive is theirs, with the momentum the coast left it.
      const last = this.rootFlights.get(root);
      const world = this.env.world?.();
      if (last && world?.coasting?.has(last.drive)) {
        world.stopCoasting(last.drive);
        inst.occupancy.drive = last.drive;
      }
    }
    if (team) inst.team = team;
    if (this.stamps.has(root)) this.stamps.set(root, inst.team);
    inst.seats.set(seat, playerId);
    const handle = new SeatHandle(inst, seat, playerId);
    inst.handles.set(playerId, handle);
    this.seated.set(playerId, handle);
    if (fresh) this.env.thaw?.(root);
    this.#ensureDrive(inst, seat);
    if (requireDrive && seat === inst.rootId && inst.drivable && !inst.drive) {
      this.leave(playerId);
      return null;
    }
    this.#syncEngine(inst);
    if (inst.drive) this.rootFlights.set(root, { drive: inst.drive, kind: inst.rootKind });
    inst.occupancy.rigFor(seat);
    this.#collect(inst, seat);
    this.#mountAll(inst);
    this.env.onChange?.(inst);
    return handle;
  }

  /**
   * `playerId` moves to `seatId` of the hull he is in (`c_PIMenuSelect1..9`,
   * the bots' seat swap). The hull does not move: its drive, body and every
   * other seat stay as they are. Returns the handle, or null when the seat is
   * held or `playerId` is not seated.
   */
  switchSeat(playerId, seatId) {
    const handle = this.seated.get(playerId);
    if (!handle || seatId == null) return null;
    const inst = handle.instance;
    if (seatId === handle.seatId) return handle;
    if (!inst.occupancy.seatInfo(seatId) || inst.holder(seatId) != null) return null;
    this.#vacate(inst, handle.seatId);
    inst.seats.delete(handle.seatId);
    inst.seats.set(seatId, playerId);
    handle.seatId = seatId;
    this.#ensureDrive(inst, seatId);
    this.#syncEngine(inst);
    inst.occupancy.rigFor(seatId);
    this.#collect(inst, seatId);
    this.#mountAll(inst);
    this.env.onChange?.(inst);
    return handle;
  }

  /**
   * `playerId` gets out (`exited`: of his own will, the E key or a bot's
   * dismount, which is what `destroyOnExit` answers to; `env.destroyOnExit`
   * is handed the seat's PCO node and the root). The last one out parks the hull where it stands: its
   * controls released, its pose written, the body world given a parked body
   * carrying the drive's velocity, and the node frozen again. Returns
   * `{ instance, seatId, drive, emptied }`, or null when not seated.
   *
   * A hull whose last man leaves while it is still in the air is the exception:
   * nothing parks it. Its drive stays the hull's own (`rootFlights`, which the
   * wreck pass reads to fly it down), its body stays adopted, and the node is
   * left unfrozen so the flight is drawn where the aeroplane actually is. This
   * is the path a plane takes when it is destroyed with an AI pilot aboard —
   * the referee stands him up the tick before the wreck sees the hull — as
   * well as when a live pilot bails out mid-flight. The live hull also goes on
   * the world's coasting list (`World.coastHull`, stepped by
   * `world-vehicle-tick.js` `stepCoastingHulls`): an empty PlayerControlObject
   * keeps its physics in the engine, so it flies on under its own model with
   * the controls at zero until it is down and at rest, and is parked then
   * exactly as a hull left on the ground is parked here.
   */
  leave(playerId, { exited = false } = {}) {
    const handle = this.seated.get(playerId);
    if (!handle) return null;
    const inst = handle.instance;
    const seatId = handle.seatId;
    const drive = inst.drive;
    // The PlayerControlObject of the seat he leaves, read before the seat
    // goes back: `destroyOnExit` is its own template's word.
    const seatNode = inst.occupancy.seatInfo(seatId)?.node ?? inst.root;
    this.#vacate(inst, seatId);
    inst.seats.delete(seatId);
    inst.handles.delete(playerId);
    this.#syncEngine(inst);
    this.seated.delete(playerId);
    this.env.world?.()?.clearPlayerVehicle(playerId);
    this.env.releaseAudio?.(playerId, inst.root);
    const emptied = inst.empty;
    if (emptied) {
      const flying = !!drive && inst.rootKind === 'air' && airborneDrive(drive);
      if (drive) {
        if (flying) {
          this.rootFlights.set(inst.root, { drive, kind: inst.rootKind });
          const root = inst.root;
          this.env.world?.()?.coastHull?.(drive, () => {
            // Down and at rest, nobody aboard since: the park the last man
            // out would have done on the ground. Someone who took the hull
            // again meanwhile stopped the coast (`enter`), so this is never
            // reached for a hull that is crewed.
            this.#park(drive);
            this.env.freeze?.(root);
          });
        } else {
          this.#park(drive);
        }
      }
      // A flying hull is not frozen: the fall composes through its own node.
      if (!flying) this.env.freeze?.(inst.root);
      // The last man out clears the team (`clearTeam` 0x0831a610) unless the
      // root PCO's template says `dontClearTeamOnExit` (+0x190, SEAT-27):
      // then the empty hull stays his side's, and an enemy is refused at its
      // door (SEAT-26) until a friend takes it. BF1918's horses and ships,
      // vanilla's ships. Kept as a stamp, which `enter` already honours and
      // `clearStamp` forgets when the hull is stood up fresh.
      if (inst.team && inst.root?.userData?.physics?.dontClearTeamOnExit === true) {
        this.stamps.set(inst.root, inst.team);
      }
      if (this.env.keepGunAngles) this.rigAngles.set(inst.root, inst.occupancy.rigAngles());
      this.instances.delete(inst.root);
    }
    this.env.onChange?.(inst);
    // `destroyOnExit` (ledger SEAT-38): a player's own exit
    // (`GameServer::exitVehicle` -> `PlayerControlObject::exit` 0x08317d00)
    // ends in `giveDamage(pco, 1e10, ...)` on the PCO he left, once he is
    // out: BF1918's deployed mortars and MG, XPack2's Wasserfall. A death,
    // a round's end or the pilot box's release is no exit (`exited` false;
    // `exitPlayer` 0x083183d0 never reads the word).
    const destroyed = exited && seatNode?.userData?.physics?.destroyOnExit === true;
    if (destroyed) this.env.destroyOnExit?.(seatNode, inst.root);
    return { instance: inst, seatId, drive, emptied, destroyed };
  }

  /** Every seat's world position into the world's player records: the seat
   *  node's, which is where a rider senses from and where the combat area
   *  finds a bare gun's gunner. */
  publishSeatPositions(scratch) {
    const world = this.env.world?.();
    if (!world) return;
    for (const [playerId, handle] of this.seated) {
      const node = handle.seatInfo(handle.seatId)?.node ?? handle.root;
      if (!node?.getWorldPosition) continue;
      const p = node.getWorldPosition(scratch);
      world.setPlayerPosition(playerId, [p.x, p.y, p.z]);
    }
  }

  /** A level change: the scene these hulls lived in is gone. */
  clear() {
    this.instances.clear();
    this.seated.clear();
    this.rootFlights.clear();
    this.stamps.clear();
    this.env.world?.()?.coasting?.clear();
  }

  // --- internals -------------------------------------------------------------

  /** The hull stands where it is: pose and rig written, wheels at rest, the
   *  body world given back the drive (`env.release`: a parked body carrying
   *  the drive's velocity). */
  #park(drive) {
    drive.applyTransform?.();
    drive.applyRig?.();
    restWheels(drive);
    this.env.release?.(drive);
  }

  /** The drive, built the first time the root seat of a drivable hull is
   *  taken and adopted into the body world. */
  #ensureDrive(inst, seatId) {
    if (seatId !== inst.rootId || inst.drive || !inst.drivable) return;
    const drive = this.env.buildDrive ? this.env.buildDrive(inst) : null;
    if (drive) this.env.adopt?.(drive);
  }

  /**
   * `Engine+0x142`, the hull's running byte, follows the driver's seat.
   * `BFPlayer::_setVehicle` (lnxded `0x080523d0`) sends TemplateMessage 5
   * then 3 to the seat a player leaves (`0x08052500`) and 2 then 4 to the one
   * he takes (`0x080524d6`); getting out is `PlayerControlObject::exit`
   * (`0x08317d00`) setting his vehicle back to his own soldier, through the
   * same function. `PlayerControlObject::handleMessage` (`0x083189e0`) hands a
   * player's message on to its children only when `player->getInputId()`
   * (`+0x54`, the seat he sat in) equals its own `getPcoId()`, so the root's
   * Engines hear 4 and 5 from the driver alone: they run while his seat is
   * held and stop when he leaves it, whoever else is aboard (ledger PHY-14,
   * PHY-31: `getInputId` is the seat id `_setVehicle` stored at `+0x54`).
   * A drive with no running byte is left alone.
   */
  #syncEngine(inst) {
    const drive = inst.drive;
    if (drive && 'engineRunning' in drive) drive.engineRunning = inst.holder(inst.rootId) != null;
  }

  /** The seat's gun groups: the root seat's own FireArms from the drive when
   *  there is one, then whatever else the seat declares. */
  #collect(inst, seatId) {
    const guns = this.env.guns;
    if (!guns) { inst.guns.set(seatId, { driven: [], manned: [] }); return; }
    const options = {
      ...SEAT_GUN_OPTIONS,
      platformVelocity: () => inst.drive?.state?.velocity ?? null,
      // The level's `fireOnce` list (GUN-22), for a glb baked before the word.
      fireOnceNames: this.env.fireOnceNames?.() ?? null,
    };
    let driven = [];
    if (seatId === inst.rootId && inst.drive) {
      driven = guns.collect(inst.drive.node, options);
      // `drive.node` is the whole vehicle, root plus every nested seat, so the
      // collect also builds a group for a nested seat's own FireArms (the
      // Sherman's hull Browning). Only the root seat's own are the driver's:
      // a nested gun answers to whoever sits in its seat, never to the
      // driver's trigger.
      const rootFireArms = new Set(inst.occupancy.seatInfo(inst.rootId)?.fireArms ?? []);
      const foreign = driven.filter(group => !rootFireArms.has(group.node));
      if (foreign.length) {
        driven = driven.filter(group => rootFireArms.has(group.node));
        for (const group of foreign) guns.release(group);
      }
    }
    const drivenNodes = new Set(driven.map(group => group.node));
    const manned = inst.occupancy.fireArmsNodesOf(seatId)
      .filter(node => !drivenNodes.has(node))
      .flatMap(node => guns.collect(node, options));
    inst.guns.set(seatId, { driven, manned });
  }

  /** The seat is being left: its guns stop and leave the index (rounds in
   *  the air finish their flight), and a vacated root seat lets go of the
   *  controls so a hull nobody drives coasts rather than holding a throttle. */
  #vacate(inst, seatId) {
    const groups = inst.guns.get(seatId);
    if (groups && this.env.guns) {
      for (const group of [...groups.driven, ...groups.manned]) this.env.guns.release(group);
    }
    inst.guns.delete(seatId);
    const drive = inst.drive;
    if (seatId === inst.rootId && drive) {
      if (drive.state) drive.state.throttle = 0;
      drive.setInput?.('c_PIThrottle', 0);
      drive.setInput?.('c_PIYaw', 0);
      drive.setInput?.('c_PIFire', 0);
      drive.setInput?.('c_PIAltFire', 0);
    }
  }

  /** Every occupant's world mount and audio claim, fresh: the drive or a
   *  seat's groups may have changed under all of them. */
  #mountAll(inst) {
    const world = this.env.world?.();
    for (const [playerId, handle] of inst.handles) {
      const groups = handle.groups;
      world?.setPlayerVehicle(playerId, {
        occupancy: handle,
        vehicle: inst.drive ?? null,
        kind: inst.rootKind,
        groups: groups.driven,
        manned: groups.manned,
      });
      this.env.claimAudio?.(playerId, inst.root, inst.drive ?? null, [...groups.driven, ...groups.manned]);
    }
  }
}
