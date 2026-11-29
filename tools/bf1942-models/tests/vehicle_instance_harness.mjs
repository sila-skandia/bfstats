// Drives `viewer/vehicle-instance.js` with the real `World` (world.mjs) and a
// stub drivetrain, on the Sherman's own seat shape (the fixture in
// `test_seats_harness.mjs`): one hull, one drive, however many occupants.
//
// Run by `tests/test_vehicle_instance.py`, on `test_world.py`'s module set.

import * as THREE from 'three';
import { World } from './world.mjs';
import { VehicleRegistry, mayEnterHull, selfFlyingRoot } from './vehicle-instance.js';
import { mannedByEnemy } from './bot-vehicle.js';

const results = {};

function node(name, userData, ...children) {
  const obj = new THREE.Object3D();
  obj.name = name;
  obj.userData = userData;
  for (const child of children) obj.add(child);
  return obj;
}

/** The Sherman: a tank root whose driver aims the tower, and a nested hull
 *  gunner with his own Browning (transcribed as `test_seats_harness.mjs`). */
function sherman() {
  const engine = node('ShermanEngine', { templateKind: 'Engine', physics: { engineType: 'c_ETTank' } });
  const cannon = node('ShermanGunBarrel', { templateKind: 'FireArms', fireArms: { magSize: 30, numOfMag: 1, roundOfFire: 0.5 } });
  const gunBase = node('ShermanGunBase', {
    control: 'Sherman', templateKind: 'RotationalBundle',
    rig: { axes: { pitch: { input: 'c_PIMouseLookY', min: -20, max: 5, free: false, maxSpeed: 20, direction: 1 } } },
  }, cannon);
  const tower = node('ShermanTower', {
    control: 'Sherman', templateKind: 'RotationalBundle',
    rig: { axes: { yaw: { input: 'c_PIMouseLookX', min: null, max: null, free: true, maxSpeed: 35, direction: 1 } } },
  }, gunBase);
  const rootEntry = node('ShermanEntry', { control: 'Sherman', templateKind: 'EntryPoint', seat: { control: 'Sherman', entryRadius: 3.6 } });
  const gunYaw = node('ShermanBrowningRot', {
    templateKind: 'RotationalBundle', control: 'shermanBrowning_PCO1',
    rig: { axes: { yaw: { input: 'c_PIMouseLookX', min: 0, max: 0, free: true, maxSpeed: 60, direction: 1 } } },
  });
  const gunBarrel = node('Browning', { templateKind: 'FireArms', control: 'shermanBrowning_PCO1', fireArms: { magSize: 500, numOfMag: 1 } });
  const gunEntry = node('ShermanEntry_2', {
    control: 'shermanBrowning_PCO1', templateKind: 'EntryPoint', seat: { control: 'shermanBrowning_PCO1', entryRadius: 3.6 },
  });
  gunYaw.add(gunBarrel);
  const hullGunner = node('shermanBrowning_PCO1', {
    control: 'shermanBrowning_PCO1', templateKind: 'PlayerControlObject', hud: { vehicleIcon: 'Vehicle/Icon_sherman.tga' },
  }, gunYaw, gunEntry);
  return node('Sherman', { control: 'Sherman', templateKind: 'PlayerControlObject', hud: { hitpoints: 105 } },
    engine, tower, rootEntry, hullGunner);
}

/** A drivetrain stub with the `Vehicle` surface the world and the registry
 *  touch; every `integrate` is counted and records the throttle it saw. */
let drivesBuilt = 0;
class StubTank {
  constructor(root) {
    drivesBuilt++;
    this.node = root;
    this.inputs = new Map();
    this.integrations = 0;
    this.throttles = [];
    this.transforms = 0;
    this.state = {
      position: new THREE.Vector3(), velocity: new THREE.Vector3(), throttle: 0,
      orientation: new THREE.Quaternion(), angularVelocity: new THREE.Vector3(),
    };
  }
  setInput(name, value) { this.inputs.set(name, value); }
  input(name) { return this.inputs.get(name) ?? 0; }
  integrate(dt) {
    this.integrations++;
    const t = this.input('c_PIThrottle');
    this.throttles.push(t);
    this.state.position.z -= t * 10 * dt;
  }
  applyTransform() { this.transforms++; }
  applyRig() {}
  setFirstPerson() {}
}

const collider = { waterLevel: null, surfaceHeight() { return 0; }, heightfield: null };
const EXTRAS = {
  worldSize: 600,
  controlPoints: [{ name: 'North', spawnGroupId: 1, team: 1, position: [10, 0, 10] }],
  soldierSpawns: [{ name: 'N1', group: 1, team: 1, position: [10, 0, 10], rotation: [180, 0, 0] }],
  tickets: { 1: 100, 2: 100 },
};
const IDLE = { forward: 0, strafe: 0, forwardKeys: 0, rudder: 0, walk: false, crouch: false, prone: false,
               jump: false, fire: false, altFire: false, roll: 0, pitch: 0, pad: false };

const world = new World({ collider, extras: EXTRAS });
world.addPlayer('human', { team: 1 });
world.addBotPlayer('bot', { team: 1 });
world.addBotPlayer('bot2', { team: 1 });

const log = [];
const registry = new VehicleRegistry({
  classes: { TrackedVehicle: StubTank, GroundVehicle: StubTank },
  buildDrive: inst => inst.occupancy.ensureDrive(null, {}),
  world: () => world,
  adopt: () => log.push('adopt'),
  release: () => log.push('release'),
  thaw: () => log.push('thaw'),
  freeze: () => log.push('freeze'),
});

const tank = sherman();

// 1. A bot takes the wheel: the drive is built once, adopted, thawed.
const botSeat = registry.enter(tank, null, 'bot');
const drive = botSeat.instance.drive;
results.botSeat = { seatId: botSeat.seatId, isRoot: botSeat.isActiveRoot(), drive: !!drive, built: drivesBuilt, log: [...log] };

// 2. The human takes the gunner's seat: the SAME instance, the SAME drive.
const humanSeat = registry.enter(tank, 'shermanBrowning_PCO1', 'human');
results.humanSeat = {
  seatId: humanSeat.seatId, sameInstance: humanSeat.instance === botSeat.instance,
  sameDrive: humanSeat.drive === drive, built: drivesBuilt,
  worldVehicle: world.player('human').vehicle === drive,
  humanTurret: !!humanSeat.turret, botTurret: !!botSeat.turret,
  turretsDiffer: humanSeat.turret !== botSeat.turret,
  heldSeat: registry.enter(tank, 'shermanBrowning_PCO1', 'bot2'),
};

// 3. Thirty ticks, the bot at full throttle and the human pressing nothing:
//    one integration a tick, driven by the root seat's word.
for (let i = 0; i < 30; i++) {
  world.setInput('bot', { ...IDLE, forward: 1 });
  world.setInput('human', IDLE);
  world.step(1 / 30);
}
results.ticks = {
  integrations: drive.integrations,
  lastThrottle: drive.throttles.at(-1),
  moved: +(-drive.state.position.z).toFixed(3),
};

// 4. The human's gunner word never reaches the drive.
world.setInput('bot', IDLE);
world.setInput('human', { ...IDLE, forward: 1 });
world.step(1 / 30);
results.gunnerThrottle = drive.throttles.at(-1);

// 5. The driver climbs to... nowhere (the gunner's seat is held): refused.
results.switchHeld = registry.switchSeat('bot', 'shermanBrowning_PCO1');

// 6. The human leaves; the bot drives on, the hull stays driven.
log.length = 0;
const out = registry.leave('human');
results.humanLeft = {
  emptied: out.emptied, log: [...log], botStill: registry.seatOf('bot')?.seatId ?? null,
  driveKept: registry.seatOf('bot')?.drive === drive, worldCleared: world.player('human').occupancy === null,
};

// 7. The bot takes the gunner's seat: the hull does not move, the root seat
//    lets go of the controls, and the drive coasts under its first occupant.
const beforeSwitch = drive.integrations;
const switched = registry.switchSeat('bot', 'shermanBrowning_PCO1');
world.setInput('bot', { ...IDLE, forward: 1 });
world.step(1 / 30);
results.swap = {
  seatId: switched?.seatId ?? null, sameDrive: switched?.drive === drive,
  throttleReleased: drive.input('c_PIThrottle'), stepped: drive.integrations - beforeSwitch,
  built: drivesBuilt, rootHolder: registry.holder(tank, 'Sherman'),
};

// 8. The last one out parks the hull: pose written, body released, frozen,
//    and the instance forgotten.
log.length = 0;
const transformsBefore = drive.transforms;
// A wheel the drive has lifted by its compression, as `#applyWheels` leaves it.
const wheelNode = new THREE.Object3D();
wheelNode.position.set(1, -0.68, 2);
drive.wheels = [{ node: wheelNode, basePosition: wheelNode.position.clone(), baseQuaternion: wheelNode.quaternion.clone() }];
wheelNode.position.y += 0.14;
wheelNode.quaternion.setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.7);
const last = registry.leave('bot');
results.lastOut = {
  emptied: last.emptied, log: [...log], transformed: drive.transforms - transformsBefore,
  forgotten: registry.instanceOf(tank) === null,
  wheelY: wheelNode.position.y, wheelTurned: wheelNode.quaternion.w,
};

// 9. A gunner alone in a parked hull: no drive until someone drives.
const alone = registry.enter(tank, 'shermanBrowning_PCO1', 'human');
results.gunnerAlone = { drive: !!alone.drive, built: drivesBuilt };
const driver = registry.enter(tank, null, 'bot');
results.driverArrives = { drive: !!driver.drive, gunnerSeesIt: alone.drive === driver.drive, built: drivesBuilt };

// 10. The entry rule (features/vehicle-entry-team-rule, ledger SEAT-26/27):
//     the hull is its crew's side, nobody's when empty. `ghost` has no world
//     record, so no side: the page's free camera flying a vehicle.
{
  // Both sides need a flag: a player is spawned on one of his own team's,
  // and takes the flag's team when his has none (world-players.js).
  const w = new World({ collider, extras: {
    ...EXTRAS,
    controlPoints: [...EXTRAS.controlPoints, { name: 'South', spawnGroupId: 2, team: 2, position: [-10, 0, -10] }],
    soldierSpawns: [...EXTRAS.soldierSpawns, { name: 'S1', group: 2, team: 2, position: [-10, 0, -10], rotation: [0, 0, 0] }],
  } });
  w.addPlayer('ally', { team: 2 });
  w.addBotPlayer('ally2', { team: 2 });
  w.addBotPlayer('axis', { team: 1 });
  const reg = new VehicleRegistry({
    classes: { TrackedVehicle: StubTank, GroundVehicle: StubTank },
    buildDrive: inst => inst.occupancy.ensureDrive(null, {}),
    world: () => w,
  });
  const hull = sherman();
  const seats = () => Object.fromEntries(reg.instanceOf(hull)?.seats ?? []);
  const r = {};
  r.emptyTeam = reg.teamOf(hull);
  r.allyDrives = !!reg.enter(hull, null, 'ally');
  r.crewedTeam = reg.teamOf(hull);
  // The enemy at the free gunner's door: refused, and nothing moved.
  r.axisIntoGunner = reg.enter(hull, 'shermanBrowning_PCO1', 'axis') !== null;
  r.axisSeated = reg.seatOf('axis') !== null;
  r.seatsAfterRefusal = seats();
  r.friendIntoGunner = !!reg.enter(hull, 'shermanBrowning_PCO1', 'ally2');
  // The driver steps out: the gunner still crews it, the wheel stays barred.
  reg.leave('ally');
  r.teamWithGunnerOnly = reg.teamOf(hull);
  r.axisIntoFreeWheel = reg.enter(hull, null, 'axis') !== null;
  // The last one out: nobody's again, and the enemy may take it.
  const out = reg.leave('ally2');
  r.emptiedTeam = { emptied: out?.emptied ?? null, team: reg.teamOf(hull) };
  r.axisSteals = !!reg.enter(hull, null, 'axis');
  r.stolenTeam = reg.teamOf(hull);
  r.allyIntoStolen = reg.enter(hull, 'shermanBrowning_PCO1', 'ally') !== null;
  // No side passes and stamps nothing.
  r.ghostIntoGunner = !!reg.enter(hull, 'shermanBrowning_PCO1', 'ghost');
  r.teamAfterGhost = reg.teamOf(hull);
  // A refusal leaves the refused player where he sits.
  reg.leave('ghost');
  const other = sherman();
  reg.enter(other, null, 'ally');
  r.refusedFromAnotherHull = reg.enter(hull, 'shermanBrowning_PCO1', 'ally') !== null;
  r.stillInOther = reg.seatOf('ally')?.root === other;
  // A seat switch inside his own hull is not an entry: no rule.
  r.axisSwitchesInOwnHull = reg.switchSeat('axis', 'shermanBrowning_PCO1')?.seatId ?? null;
  results.team = r;
  // A `teamOnVehicle` spawn (`spawnObject` 0x083140a0 calls `setTeam` with the
  // spawner's team, and no `clearTeam` ever answers it, SEAT-27): the hull
  // is the spawner's side with nobody aboard, the other side is refused, and
  // the last entrant's side outlives his leaving. A spawner of team 0 stamps
  // 0: anyone may get in, and then it is his side's for good.
  {
    const s = {};
    const stamped = sherman();
    reg.leave('axis');
    reg.leave('ally');
    reg.stampTeam(stamped, 2);
    s.stampedEmpty = reg.teamOf(stamped);
    s.axisIntoStamped = reg.enter(stamped, null, 'axis') !== null;
    s.allyIntoStamped = !!reg.enter(stamped, null, 'ally');
    reg.leave('ally');
    s.afterAllyLeaves = reg.teamOf(stamped);
    const zero = sherman();
    reg.stampTeam(zero, 0);
    s.axisIntoZero = !!reg.enter(zero, null, 'axis');
    reg.leave('axis');
    s.zeroAfterAxis = reg.teamOf(zero);
    s.allyIntoZeroAfter = reg.enter(zero, null, 'ally') !== null;
    reg.clearStamp(zero);
    s.zeroCleared = reg.teamOf(zero);
    results.teamStamp = s;
  }
  // `dontClearTeamOnExit` (template +0x190, SEAT-27): `clearTeam` leaves the
  // root's team when the last man gets out. BF1918's lance horse: an ally
  // rides it and gets off, the axis is refused, an ally may take it again
  // and it is the last rider's side after him too.
  {
    const k = {};
    const horse = sherman();
    horse.userData.physics = { ...(horse.userData.physics ?? {}), dontClearTeamOnExit: true };
    k.allyRides = !!reg.enter(horse, null, 'ally');
    k.left = reg.leave('ally')?.emptied ?? null;
    k.keptTeam = reg.teamOf(horse);
    k.axisSteals = reg.enter(horse, null, 'axis') !== null;
    k.allyAgain = !!reg.enter(horse, null, 'ally');
    reg.leave('ally');
    k.afterSecondRide = reg.teamOf(horse);
    // A fresh stand of the object (a respawn) forgets it.
    reg.clearStamp(horse);
    k.respawned = reg.teamOf(horse);
    k.axisAfterRespawn = !!reg.enter(horse, null, 'axis');
    reg.leave('axis');
    results.dontClearTeam = k;
  }
  results.teamRule = {
    mayEnterHull: [[0, 1], [0, 2], [2, 2], [2, 1], [1, 2], [2, 0], [0, 0]].map(([h, t]) => mayEnterHull(h, t)),
    mannedByEnemy: [[{ hullTeam: 2 }, 1], [{ hullTeam: 2 }, 2], [{ hullTeam: 0 }, 1], [{ hullTeam: 2 }, 0], [{}, 1]]
      .map(([c, t]) => mannedByEnemy(c, t)),
  };
}

// 11. The last man out of a hull in the air leaves it flying: the world
//     coasts it on under its own model with the controls at zero, and parks
//     it when it is down and at rest (features/flyable-vehicles, "A vacated
//     aircraft hangs in the air").
{
  /** An aircraft root: a `c_ETPlane` Engine makes the seat 'air'. */
  const plane = node('Corsair', { control: 'Corsair', templateKind: 'PlayerControlObject',
                                  physics: { vehicleCategory: 'VCAir', mass: 3000 }, hud: { hitpoints: 100 } },
    node('CorsairEngine', { templateKind: 'Engine', control: 'Corsair', physics: { engineType: 'c_ETPlane' } }),
    node('CorsairEntry', { control: 'Corsair', templateKind: 'EntryPoint', seat: { control: 'Corsair', entryRadius: 3.6 } }));
  /** A flight model stub: cruises at 60 m/s on whatever its last throttle
   *  was, sinks 8 m/s with none, and stops dead on the ground. */
  class StubPlane extends StubTank {
    constructor(root) {
      super(root);
      this.spec = { groundClearance: 1.2 };
      this.groundHeight = () => 0;
      this.state.position.set(0, 200, 0);
      this.state.velocity.set(0, 0, -60);
      this.state.grounded = false;
    }
    integrate(dt) {
      this.integrations++;
      const t = this.input('c_PIThrottle');
      this.throttles.push(t);
      const s = this.state;
      s.velocity.y = t > 0 ? 0 : -8;
      s.position.addScaledVector(s.velocity, dt);
      const floor = this.groundHeight() + this.spec.groundClearance;
      if (s.position.y <= floor) {
        s.position.y = floor;
        s.velocity.set(0, 0, 0);
        s.grounded = true;
      }
    }
  }
  const reg = new VehicleRegistry({
    classes: { Aircraft: StubPlane, TrackedVehicle: StubTank, GroundVehicle: StubTank },
    buildDrive: inst => inst.occupancy.ensureDrive(null, {}),
    world: () => world,
    adopt: () => log.push('adopt'), release: () => log.push('release'),
    thaw: () => log.push('thaw'), freeze: () => log.push('freeze'),
  });
  const r = {};
  reg.enter(plane, null, 'bot');
  const drive = reg.seatOf('bot').drive;
  for (let i = 0; i < 30; i++) { world.setInput('bot', { ...IDLE, forward: 1 }); world.step(1 / 30); }
  r.flown = { integrations: drive.integrations, z: +drive.state.position.z.toFixed(2), throttle: drive.throttles.at(-1) };
  log.length = 0;
  const out = reg.leave('bot');
  r.left = { emptied: out.emptied, log: [...log], coasting: world.coasting.has(drive), forgotten: reg.instanceOf(plane) === null };
  // Three seconds with nobody aboard: a step a tick, the throttle at zero,
  // the hull still travelling and sinking.
  for (let i = 0; i < 90; i++) world.step(1 / 30);
  r.coasted = { integrations: drive.integrations, throttle: drive.throttles.at(-1),
                z: +drive.state.position.z.toFixed(2), y: +drive.state.position.y.toFixed(2),
                log: [...log], coasting: world.coasting.has(drive) };
  // Someone takes it again in the air: the coast stops and the drive is his,
  // momentum and all; his leaving puts it back on the list.
  reg.enter(plane, null, 'human');
  r.retaken = { sameDrive: reg.seatOf('human').drive === drive, coasting: world.coasting.has(drive) };
  world.setInput('human', IDLE); world.step(1 / 30);
  r.retakenStep = { integrations: drive.integrations, coasting: world.coasting.has(drive) };
  reg.leave('human');
  r.leftAgain = { coasting: world.coasting.has(drive) };
  // Down and at rest: parked once, as the last man out would have parked it.
  log.length = 0;
  const transformsBefore = drive.transforms;
  for (let i = 0; i < 30 * 30; i++) world.step(1 / 30);
  r.down = { y: +drive.state.position.y.toFixed(2), grounded: drive.state.grounded, coasting: world.coasting.has(drive),
             log: [...log], transformed: drive.transforms - transformsBefore, integrations: drive.integrations };
  const after = drive.integrations;
  for (let i = 0; i < 30; i++) world.step(1 / 30);
  r.parked = { steppedAfter: drive.integrations - after };
  results.vacatedInFlight = r;
}

// `destroyOnExit` (ledger SEAT-38): BF1918's DeployedStokes, a bare gun root
// whose PCO writes the word. A player's own exit hands the hook the PCO he
// left, once he is out; a leave that is no exit (a death, the round's end)
// does not, nor does the exit of a seat whose PCO lacks the word.
{
  const w = new World({ collider, extras: EXTRAS });
  w.addPlayer('gunner', { team: 1 });
  w.addBotPlayer('crew', { team: 1 });
  const calls = [];
  const reg = new VehicleRegistry({
    world: () => w,
    destroyOnExit: (pco, root) => calls.push({
      pco: pco.name, root: root.name, seatedThen: reg.seatOf('gunner') !== null || reg.seatOf('crew') !== null,
    }),
  });
  const stokes = () => {
    const entry = node('DeployedStokesEntry', { control: 'DeployedStokes', templateKind: 'EntryPoint', seat: { control: 'DeployedStokes', entryRadius: 2 } });
    return node('DeployedStokes', {
      control: 'DeployedStokes', templateKind: 'PlayerControlObject', physics: { destroyOnExit: true },
    }, entry);
  };
  const r = {};
  const a = stokes();
  reg.enter(a, null, 'gunner');
  const out = reg.leave('gunner', { exited: true });
  r.exited = { destroyed: out.destroyed, calls: [...calls] };
  calls.length = 0;
  const b = stokes();
  reg.enter(b, null, 'crew');
  r.died = { destroyed: reg.leave('crew').destroyed, calls: calls.length };
  const plain = sherman();
  reg.enter(plain, 'shermanBrowning_PCO1', 'gunner');
  r.plain = { destroyed: reg.leave('gunner', { exited: true }).destroyed, calls: calls.length };
  results.destroyOnExit = r;
}

// A gun stays where its crew left it across an empty hull (a real server's
// seat change is an exit and an enter, so the hull is empty between them),
// and a fresh object stood in the same node starts at rest.
{
  const w = new World({ collider, extras: EXTRAS });
  w.addPlayer('gunner', { team: 1 });
  const reg = new VehicleRegistry({ world: () => w, keepGunAngles: true });
  const hull = sherman();
  const gun = 'shermanBrowning_PCO1';
  const first = reg.enter(hull, gun, 'gunner');
  first.turret.axes[0].hold(73);
  first.turret.axes[0].speed = 12;
  reg.leave('gunner', { exited: true });
  const again = reg.enter(hull, gun, 'gunner');
  const r = { left: 73, back: +again.turret.axes[0].angle.toFixed(3), speed: again.turret.axes[0].speed,
              freshInstance: again.instance !== first.instance };
  reg.leave('gunner', { exited: true });
  reg.clearStamp(hull);
  r.afterFreshObject = +reg.enter(hull, gun, 'gunner').turret.axes[0].angle.toFixed(3);
  reg.leave('gunner', { exited: true });
  const other = reg.enter(hull, gun, 'gunner');
  other.turret.axes[0].hold(-40);
  reg.leave('gunner', { exited: true });
  reg.forgetRigAngles(hull);
  r.afterForget = +reg.enter(hull, gun, 'gunner').turret.axes[0].angle.toFixed(3);
  // Without the option (the page's own world) the gun comes back at rest.
  const plainReg = new VehicleRegistry({ world: () => w });
  const h2 = sherman();
  plainReg.enter(h2, gun, 'gunner').turret.axes[0].hold(50);
  plainReg.leave('gunner', { exited: true });
  r.withoutOption = +plainReg.enter(h2, gun, 'gunner').turret.axes[0].angle.toFixed(3);
  results.gunLeft = r;
}

// A hull nobody can sit in that flies itself (FinnWars' Sb-2_autofly): an
// aircraft root with no SeatObject whose every flown Engine is `c_ETRocket`.
// `launchUnmanned` builds its drive with the engine running and puts it on
// the world's coasting list; a seated hull, or one with a plane engine, is
// left where it stands.
{
  const node = (name, data, ...kids) => { const o = new THREE.Object3D(); o.name = name; o.userData = data; for (const k of kids) o.add(k); return o; };
  const bomber = (engineType, seated) => node('Sb-2_autofly', { templateKind: 'PlayerControlObject', physics: { mass: 2000, vehicleCategory: 'VCAir' } },
    node('Sb-2_autoflycomplex', { templateKind: 'Bundle' },
      node('Sb-2_autoflyengine', { templateKind: 'Engine', physics: { engineType } }),
      node('sb-2Middle_Wing', { templateKind: 'Wing', physics: {} }),
      ...(seated ? [node('Sb-2Seat', { templateKind: 'SeatObject' })] : [])));
  const w = new World();
  const built = [];
  const reg = new VehicleRegistry({ world: () => w,
    buildDrive: inst => { const d = { lawEngines: [{ pinnedInput: inst.root.getObjectByName('Sb-2_autoflyengine').userData.physics.engineType === 'c_ETRocket' ? 1 : null }],
      engineRunning: false, state: {} }; inst.occupancy.drive = d; built.push(d); return d; } });
  const rocket = bomber('c_ETRocket', false);
  const drive = reg.launchUnmanned(rocket);
  results.selfFlying = {
    rocket: selfFlyingRoot(rocket), seated: selfFlyingRoot(bomber('c_ETRocket', true)), plane: selfFlyingRoot(bomber('c_ETPlane', false)),
    launched: !!drive, coasting: !!drive && w.coasting.has(drive), running: drive?.engineRunning ?? null,
    again: reg.launchUnmanned(rocket), seatedLaunch: reg.launchUnmanned(bomber('c_ETRocket', true)),
  };
}

process.stdout.write(JSON.stringify(results));
