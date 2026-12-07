// Drives `viewer/remote-gait.js` outside a browser and prints one JSON blob.
//
// The three defects this module exists for were all name-level, so a renderer
// test that only checked "something is playing" would have passed throughout:
// the gait halves were looked up as `run`/`walk` when they are bound as
// `runLower`/`runUpper`, the prone pose clip is baked as `lie` and was looked
// up as `prone`, and `crouchwalk`/`crawl` were in the bundles and referenced
// nowhere.

import {
  BANDS, FALLBACKS, FAMILY_CLIPS, TOP_SPEED, WALK_FACTOR, LIE_POINT_UP_DOWN, POINT_BEND_LIMIT, drawnAimPitch,
  lowerBase, recordedAction, recordedClip, recordedDiveLeft, recordedGait, recordedStanceEntry, remoteClipFamily, remoteGait, replayGait, resolveRemoteGait,
} from './remote-gait.js';

// What a published rig really binds: the pose pair's three clips plus the four
// lower/upper pairs in the gait bundles.
const FULL = new Set(['stand', 'crouch', 'prone', 'walk', 'run',
                      'crouchwalk', 'crawl']);
// A rig whose gait bundle never resolved: pose clips only.
const POSES = new Set(['stand', 'crouch', 'prone']);
// What the renderer effectively had before this module, once the two wrong
// names are taken out: only the standing pose was ever reachable.
const BROKEN = new Set(['stand', 'crouch']);

const full = f => FULL.has(f);
const poses = f => POSES.has(f);
const broken = f => BROKEN.has(f);

const out = {};

out.bands = BANDS;
out.topSpeed = TOP_SPEED;
out.walkFactor = WALK_FACTOR;

// Standing, across the engine's own ladder: 0, a 2 m/s walk, a 6 m/s run.
out.standing = {
  still: remoteGait(0, {}),
  creeping: remoteGait(0.5, {}),
  atWalkBand: remoteGait(1.0, {}),          // strictly greater, so still stand
  walking: remoteGait(2, {}),
  betweenBands: remoteGait(3.9, {}),
  atRunBand: remoteGait(4.0, {}),           // strictly greater, so still walk
  running: remoteGait(6, {}),
  negative: remoteGait(-6, {}),             // a speed is a magnitude
  nonsense: remoteGait(NaN, {}),
};

// Crouched: one movement family; run 2 m/s, walk 2/3 m/s.
out.crouched = {
  still: remoteGait(0, { crouch: true }),
  atBand: remoteGait(1 / 3, { crouch: true }),
  walking: remoteGait(2 / 3, { crouch: true }),   // c_PIWalk while crouched
  moving: remoteGait(2, { crouch: true }),
  // A crouched man cannot reach 6 m/s, but a snapshot lerp can say he did.
  fast: remoteGait(6, { crouch: true }),
};

// Prone: crawl 1 m/s, and 1/3 m/s with the walk key down.
out.prone = {
  still: remoteGait(0, { prone: true }),
  atBand: remoteGait(1 / 6, { prone: true }),
  walking: remoteGait(1 / 3, { prone: true }),
  crawling: remoteGait(1, { prone: true }),
  // `soldier.js`'s own order: prone wins when a snapshot carries both bits.
  bothBits: remoteGait(0, { crouch: true, prone: true }),
  bothBitsMoving: remoteGait(1, { crouch: true, prone: true }),
};

// What the renderer plays once the rig says what it bound.
out.resolvedFull = {};
out.resolvedPoses = {};
out.resolvedBroken = {};
for (const want of Object.keys(FALLBACKS)) {
  out.resolvedFull[want] = resolveRemoteGait(want, full);
  out.resolvedPoses[want] = resolveRemoteGait(want, poses);
  out.resolvedBroken[want] = resolveRemoteGait(want, broken);
}
out.resolvedNoBound = resolveRemoteGait('crawl', null);
out.resolvedUnknown = resolveRemoteGait('somersault', full);

// The clip names, which are the whole point: `lie`, not `prone`, and the four
// `.lower` / `.upper` pairs.
out.clips = FAMILY_CLIPS;

// End to end, the way the renderer calls it.
out.endToEnd = {
  proneStill: remoteClipFamily(0, { prone: true }, full),
  proneCrawling: remoteClipFamily(1, { prone: true }, full),
  crouchMoving: remoteClipFamily(2, { crouch: true }, full),
  running: remoteClipFamily(6, {}, full),
  // No gait bundle: a running man is drawn standing rather than not at all.
  runningPosesOnly: remoteClipFamily(6, {}, poses),
  crawlingPosesOnly: remoteClipFamily(1, { prone: true }, poses),
};

// `replayGait`: the replay's family, from the measured speed and the stance
// its recording carries. Before it the replay read speed alone, and drew a
// crouching or prone man standing still while he translated -- he slid.
out.replayGait = {
  standingStill: replayGait(0, { stance: 'stand' }),
  standingWalk: replayGait(2, { stance: 'stand' }),
  standingRun: replayGait(6, { stance: 'stand' }),
  // 2 x walkSpeedFactor = 0.67 m/s is a crouch-walk and 1 x = 0.33 a crawl.
  // Both sit under the standing walk band of 1.0 m/s, which is exactly why
  // judging them by it drew them as standing still.
  crouchWalking: replayGait(0.67, { stance: 'crouch' }),
  crouchStill: replayGait(0, { stance: 'crouch' }),
  crawling: replayGait(0.33, { stance: 'prone' }),
  proneStill: replayGait(0, { stance: 'prone' }),
  // A recording with no state table has no stance, and reads as it always did.
  noBodyRunning: replayGait(6, null),
  noBodyStill: replayGait(0, null),
};

// The recorded lower state, read before the speed (8t224pppqe, pid 1): the
// speed it moves at is the guess, the state is the answer.
out.recordedGait = Object.fromEntries([
  'Lb_Stand', 'Lb_StandRelax', 'Lb_StandJump', 'Lb_WalkForward', 'Lb_WalkBackward',
  'Lb_RunForward', 'Lb_RunBackward', 'Lb_StrafeLeft', 'Lb_StrafeRight',
  'Lb_RunJump', 'Lb_RunJumpBackward', 'Lb_Crouch', 'Lb_CrouchForward',
  'Lb_CrouchBackward', 'Lb_CrouchStrafeLeft', 'Lb_Lie', 'Lb_LieForward',
  'Lb_LieBackward', 'Lb_LieStrafeRight', 'Lb_StandToCrouch', 'Lb_CrouchToStand',
  'Lb_RunStandToLie', 'Lb_StandToLie', 'Lb_CrouchToLie', 'Lb_LieToCrouch',
  'Lb_LieToStand', 'LB_RUNFORWARD', 'Lb_StartSwim', 'Lb_ParachuteFall',
].map(name => [name, recordedGait(name)]));
out.recordedGaitNone = [recordedGait(null), recordedGait(undefined), recordedGait('')];
// A mod's lower states with the item's name on them (FHSW, 3cqup373fj
// manchuria-1945: 7,170 of its 28,403 states are lower, per kit item), read
// as the vanilla state each extends; vanilla's own continuations and a mod's
// seats and gun mounts are states of their own, as before.
out.lowerBase = Object.fromEntries([
  'Lb_RunForwardArisaka', 'Lb_RunForwardMosinNagant', 'Lb_RunForwardLowerNormal_JPN', 'Lb_RunBackwardArisaka',
  'Lb_RunJumpSVT40', 'Lb_RunJumpSmokeGren_RDG2', 'Lb_StrafeLeftTT33', 'Lb_StrafeRightArisaka',
  'Lb_WalkForwardArisaka', 'Lb_CrouchArisaka', 'Lb_CrouchForwardType99', 'Lb_CrouchStrafeLeftMosinNagant',
  'Lb_RunForward', 'Lb_Crouch', 'Lb_LieToCrouch', 'Lb_RunStandToLie', 'LB_CROUCHARISAKA',
  'Lb_Stand', 'Lb_StandJump', 'Lb_StandRelax',
  'Lb_CrouchTurnLeft', 'Lb_LieTurnRight', 'Lb_StandInVehicle', 'Lb_StandATgunGunner', 'Lb_StandVehiclePushRun',
  'Lb_LowTripodGunnerLieStrafeLeft', 'Lb_StartSwim', 'Lb_ClimbLadder1', 'Lb_DieBackStand', 'Lb_ExplosionForward', '',
].map(name => [name, lowerBase(name)]));
out.recordedGaitMod = Object.fromEntries([
  'Lb_RunForwardArisaka', 'Lb_RunBackwardArisaka', 'Lb_StrafeRightArisaka', 'Lb_RunJumpSVT40',
  'Lb_WalkForwardArisaka', 'Lb_CrouchArisaka', 'Lb_CrouchForwardType99', 'Lb_CrouchStrafeLeftMosinNagant',
  'Lb_StandInVehicle', 'Lb_StandVehiclePushRun', 'Lb_CrouchTurnLeft',
].map(name => [name, recordedGait(name)]));
out.recordedClipMod = {
  runJump: recordedClip('Lb_RunJumpSVT40', 'lower'),
  runBackward: recordedClip('Lb_RunBackwardArisaka', 'lower'),
  runForward: recordedClip('Lb_RunForwardArisaka', 'lower'),
};
out.recordedStanceEntryMod = {
  // The transitions keep vanilla's names; the state before one may not.
  crouchToLie: recordedStanceEntry('Lb_CrouchToLie', 'Lb_CrouchArisaka'),
  dive: recordedStanceEntry('Lb_RunStandToLie', 'Lb_RunForwardArisaka'),
  chainGoesOn: recordedStanceEntry('Lb_CrouchToLie', 'Lb_StandToLie'),
};
// A lie-down left before he lay: the gait's stance, no get-up (Hellendoorn
// znkznzate9 pid 6, 306.26 s); a chain's own states and lying on are none.
out.recordedDiveLeft = {
  runOn: recordedDiveLeft('Lb_RunForward', 'Lb_RunStandToLie'),
  standOn: recordedDiveLeft('Lb_Stand', 'Lb_RunStandToLie'),
  crouchOn: recordedDiveLeft('Lb_CrouchForward', 'Lb_CrouchToLie'),
  modGait: recordedDiveLeft('Lb_RunForwardArisaka', 'Lb_StandToLie'),
  liesOn: recordedDiveLeft('Lb_LieForward', 'Lb_RunStandToLie'),
  chainGoesOn: recordedDiveLeft('Lb_CrouchToLie', 'Lb_StandToLie'),
  getsUp: recordedDiveLeft('Lb_LieToStand', 'Lb_RunStandToLie'),
  notFromALieDown: recordedDiveLeft('Lb_RunForward', 'Lb_Stand'),
  dies: recordedDiveLeft('Lb_DieLie', 'Lb_RunStandToLie'),
};
out.recordedReplayGait = {
  // A backward run at the speed that sat on the run band: the state says run.
  runBackwardSlow: replayGait(3.9, { stance: 'stand', lower: 'Lb_RunBackward' }),
  // The first tick of a strafe from a stand: barely moving yet, already the run.
  strafeStarting: replayGait(0.9, { stance: 'stand', lower: 'Lb_StrafeLeft' }),
  standingStill: replayGait(0, { stance: 'stand', lower: 'Lb_Stand' }),
  modState: replayGait(6, { stance: 'stand', lower: 'Lb_SomeModState' }),
};
out.recordedStanceEntry = {
  dive: recordedStanceEntry('Lb_RunStandToLie', 'Lb_RunJump'),
  lieDownBackwards: recordedStanceEntry('Lb_StandToLie', 'Lb_RunBackward'),
  chainGoesOn: recordedStanceEntry('Lb_CrouchToLie', 'Lb_StandToLie'),
  crouchToLie: recordedStanceEntry('Lb_CrouchToLie', 'Lb_Crouch'),
  getUp: recordedStanceEntry('Lb_LieToStand', 'Lb_RunStandToLie'),
  getUpGoesOn: recordedStanceEntry('Lb_CrouchToStand', 'Lb_LieToStand'),
  getUpHeadAgain: recordedStanceEntry('Lb_LieToStand', 'Lb_CrouchToStand'),
  lieDownHeadAgain: recordedStanceEntry('Lb_StandToLie', 'Lb_CrouchToLie'),
  getUpFromLying: recordedStanceEntry('Lb_LieToStand', 'Lb_Lie'),
  standUp: recordedStanceEntry('Lb_CrouchToStand', 'Lb_Crouch'),
  crouch: recordedStanceEntry('Lb_StandToCrouch', 'Lb_Stand'),
  lieToCrouch: recordedStanceEntry('Lb_LieToCrouch', 'Lb_Lie'),
  notAChain: recordedStanceEntry('Lb_RunForward', 'Lb_Stand'),
  nothing: recordedStanceEntry(null, null),
};

// The states a half enters by name where the bundle carries their clip.
out.recordedClip = {
  runJump: recordedClip('Lb_RunJump', 'lower'),
  standJump: recordedClip('lb_standjump', 'lower'),
  runJumpBackward: recordedClip('Lb_RunJumpBackward', 'lower'),
  runBackward: recordedClip('Lb_RunBackward', 'lower'),
  runForward: recordedClip('Lb_RunForward', 'lower'),
  upperAsLower: recordedClip('Ub_RunJumpMp40', 'lower'),
  drawKnife: recordedClip('Ub_StandRaiseWeaponKnifeAxis', 'upper', 'KnifeAxis'),
  drawKnifeAnyCase: recordedClip('Ub_StandRaiseWeaponKnifeAxis', 'upper', 'knifeaxis'),
  // Recorded while the old body (the MP40's) is still drawn: not its draw.
  drawKnifeOnMp40: recordedClip('Ub_StandRaiseWeaponKnifeAxis', 'upper', 'Mp40'),
  drawNoWeapon: recordedClip('Ub_StandRaiseWeaponKnifeAxis', 'upper'),
  upperJump: recordedClip('Ub_RunJumpMp40', 'upper', 'Mp40'),
  upperStandJump: recordedClip('Ub_StandJumpMp40', 'upper', 'Mp40'),
  upperBackward: recordedClip('Ub_RunBackwardMp40', 'upper', 'Mp40'),
  resetRaise: recordedClip('Ub_StandResetRaiseWeaponGrenadeAxis', 'upper', 'GrenadeAxis'),
  upperFire: recordedClip('Ub_FireMp40', 'upper', 'Mp40'),
  upperBare: recordedClip('Ub_RunJump', 'upper'),
  nothing: recordedClip(null, 'upper'),
  // The draw crouched and lying, a thrown item's clipless re-raise, an item
  // whose name has a hyphen (Desert Combat's AKS-74U).
  crouchDraw: recordedClip('Ub_CrouchRaiseWeaponMp40', 'upper', 'Mp40'),
  lieDraw: recordedClip('Ub_LieRaiseWeaponMp40', 'upper', 'Mp40'),
  crouchReset: recordedClip('Ub_CrouchResetRaiseWeaponGrenadeAxis', 'upper', 'GrenadeAxis'),
  lieReset: recordedClip('Ub_LieResetRaiseWeaponGrenadeAllies', 'upper', 'GrenadeAllies'),
  resetOnRifle: recordedClip('Ub_StandResetRaiseWeaponGrenadeAxis', 'upper', 'K98'),
  hyphenDraw: recordedClip('Ub_StandRaiseWeaponAKS-74U', 'upper', 'AKS-74U'),
  lowerWeapon: recordedClip('Ub_LowerWeapon', 'upper'),
};

// The torso actions a body that takes over mid-action resumes.
out.recordedAction = {
  fire: recordedAction('Ub_FireMp40'),
  lieFire: recordedAction('Ub_LieFireMp40'),
  fireEnd: recordedAction('Ub_FireEndMp40'),
  knifeHub: recordedAction('Ub_FireKnifeAxis'),
  knifeSwing: recordedAction('Ub_FireKnifeAllies5'),
  stab: recordedAction('Ub_AltFireNo4Bayonet'),
  reload: recordedAction('Ub_StandReloadK98'),
  bolt: recordedAction('Ub_LieBoltOperateNo4'),
  hit: recordedAction('Ub_HitChestStand'),
  hitLie: recordedAction('ub_hitlie'),
  aim: recordedAction('Ub_StandAimMp40'),
  draw: recordedAction('Ub_StandRaiseWeaponKnifeAxis'),
  bare: recordedAction('Ub_Fire'),
  nothing: recordedAction(null),
};

out.drawnAimPitch = {
  lie: LIE_POINT_UP_DOWN, limit: POINT_BEND_LIMIT,
  stand: [-40, -20, -5, 0, 5, 20, 40].map(a => drawnAimPitch(a, false)),
  prone: [-40, -5, 0, 3, 6, 10, 40].map(a => drawnAimPitch(a, true)),
  modLie: drawnAimPitch(10, true, { up: 2, down: -12 }),
  notANumber: drawnAimPitch(NaN, false),
};

console.log(JSON.stringify(out));
