// The fight file keeps the hull and turret, and each shell's direction,
// but no continuous gun elevation. Reconstruct the missing angle in the
// hull's frame so driving up a slope still raises the gun.
import * as THREE from 'three';
import { surveyVehicle } from './seat-survey.js';
import { TurretRig } from './turret-rig.js';
import { sideAt } from './tank-duel.js';

const RAD = Math.PI / 180;
const game = v => [v.x, v.y, -v.z];
const viewer = ([x, y, z]) => new THREE.Vector3(x, y, -z);
const turn = degrees => degrees - 360 * Math.round(degrees / 360);

function attitude(at) {
  const pitch = (at.pitch ?? 0) * RAD;
  // attitudeOf in tank-fights-detect.js saves asin(right.y). In YXZ
  // right.y is cos(pitch) * sin(roll).
  const roll = Math.asin(THREE.MathUtils.clamp(Math.sin((at.roll ?? 0) * RAD) / Math.cos(pitch), -1, 1));
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, -(at.yaw ?? 0) * RAD, roll, 'YXZ'));
}

/** Bind a private clone of the tank. The same rig carries the gun seen
 *  from outside and the seat camera used to look out of this tank. */
export function studyRig(model) {
  const root = model.userData.templateKind ? model : model.children.find(c => c.userData.templateKind) ?? model;
  const { seats, rootId } = surveyVehicle(root);
  const seat = seats.get(rootId);
  const { axes } = new TurretRig(seat);
  const tower = axes.find(a => a.axisName === 'yaw');
  const barrel = axes.find(a => a.axisName === 'pitch');
  return {
    // On the Grant and M11-39, the sampled tower belongs to a second
    // gunner. The driver's cannon has a limited traverse on the hull.
    hullGun: tower?.spec.free === false,
    pose(at, hull, yaw, elevation) {
      model.position.copy(viewer(at.pos));
      model.quaternion.copy(hull);
      tower?.hold(yaw);
      barrel?.hold(-elevation);
      return seat.camera?.getWorldPosition(new THREE.Vector3());
    },
  };
}

const angles = new WeakMap();
function shotAngles(fight, shot) {
  if (!angles.has(shot)) {
    const at = sideAt(fight, shot.side, shot.t);
    const d = viewer(shot.dir).applyQuaternion(attitude(at).invert());
    const yaw = Math.atan2(d.x, -d.z) / RAD;
    const elevation = Math.atan2(d.y, Math.hypot(d.x, d.z)) / RAD;
    angles.set(shot, { yaw, elevation, correction: turn(yaw - (at.turret ?? yaw)) });
  }
  return angles.get(shot);
}

function aimAt(fight, side, t, study, turret) {
  const shots = fight.shots;
  const selected = study?.s === side && study.t === t ? study.shot : null;
  const prev = selected ?? shots.findLast(s => s.side === side && s.t <= t);
  const next = shots.find(s => s.side === side && s.t > t);
  if (!prev && !next) return { yaw: turret ?? 0, elevation: 0, recorded: false };

  const a = shotAngles(fight, prev ?? next), b = shotAngles(fight, next ?? prev);
  const gap = prev && next ? next.t - prev.t : Infinity;
  const f = prev ? (t - prev.t) / gap : 0;
  const elevation = THREE.MathUtils.lerp(a.elevation, b.elevation, f);
  // A shot can land between two turret samples. Bring the sampled
  // traverse exactly onto its firing direction over one sample either
  // side. With no turret track, interpolate along the shorter arc.
  const weight = shot => shot ? Math.max(0, 1 - Math.abs(shot.t - t) / Math.min(fight.dt, gap)) : 0;
  const yaw = turret == null ? a.yaw + turn(b.yaw - a.yaw) * f
    : turret + a.correction * weight(prev) + b.correction * weight(next);
  return { yaw, elevation, recorded: prev?.t === t };
}

/** Pose this side at the shared clock. Return its view in recording
 *  coordinates (east, up, north), or null through a gap or after death.
 *  Only a shell leaving this tank at this instant gives a recorded aim. */
export function studyCamera(fight, side, t, poses, study, rig = null) {
  const at = poses[side];
  const hull = attitude(at);
  const aim = aimAt(fight, side, t, study, rig?.hullGun ? null : at.turret);
  const eye = rig?.pose(at, hull, aim.yaw, aim.elevation);
  if (at.destroyed || !at.live) return null;

  const q = hull.clone().multiply(new THREE.Quaternion().setFromEuler(
    new THREE.Euler(aim.elevation * RAD, -aim.yaw * RAD, 0, 'YXZ')));
  // A missing model has no seat node. Keep a fixed eye above that hull
  // throughout playback, including when the muzzle's location is known.
  return {
    origin: game(eye ?? new THREE.Vector3(0, 1.5, 0).applyQuaternion(hull).add(viewer(at.pos))),
    direction: game(new THREE.Vector3(0, 0, -1).applyQuaternion(q)),
    up: game(new THREE.Vector3(0, 1, 0).applyQuaternion(q)),
    fov: 57.3, // replay-camera.js SEAT_LENS, ledger VIEW-13
    recorded: aim.recorded,
  };
}
