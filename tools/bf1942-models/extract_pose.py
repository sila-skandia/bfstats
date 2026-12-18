#!/usr/bin/env python3
"""Export a soldier holding a weapon, posed the way the game poses him.

    python3 extract_pose.py BritishSoldier Colt GermanSoldier K98 --out ./viewer/models
    python3 extract_pose.py --matrix
    python3 extract_pose.py --matrix --export --out ./viewer/models
    python3 extract_pose.py --kit-poses --mod FHSW --out ./viewer/models/mods/fhsw/poses -j 6

    --seat-poses extracts every seat pose the mod ships, one
    `<Soldier>__<PoseName>.pose.glb` per soldier per pose (e.g.
    `USSoldier__PassengerInWilly.pose.glb`, `USSoldier__SitInVehicle.pose.glb`),
    resolving each SeatObject's upper/lower state names the way
    `BFSoldier::setUseSeat` does — the seat's own `seatAnimationUpperBody` /
    `LowerBody` where it declares them, the soldier template's
    `Ub_SitInVehicle` / `Lb_SitInVehicle` / `Lb_StandInVehicle` where it does
    not. The viewer's `map.html` loads them onto a seat when it is occupied, so
    pressing E into a Willy's passenger door shows the soldier posed by
    `Ub_PassengerInWilly`/`Lb_PassengerInWilly`, and into its *driver's* door
    the `SitInVehicle` pair, instead of an empty seat. `--soldiers` restricts
    the rows (default: every BfSoldier).

Positional arguments are soldier/weapon pairs. Each pair comes out as
`<Soldier>__<Weapon>.pose.glb`: the soldier's body, head and hands skinned to
the `UsSoldier.ske` skeleton posed by `Lb_Stand` + `Ub_StandAim<Weapon>`, and
the weapon's full template tree parented under the `Bip01 R Hand` joint node.
The file also carries one constant animation clip per stance — `stand`,
`crouch` (`Lb_Crouch` + `Ub_Crouch<W>`) and `lie` (`Lb_Lie` + `Ub_Lie<W>`) —
so a viewer can crossfade the shared skeleton between the three postures;
the static hierarchy stays the standing pose for viewers that ignore clips.

Alongside those come the **locomotion timelines** named by `GAITS`, two clips
each (`run.lower` + `run.upper`, `walk.*`, `crouchwalk.*`, `crawl.*`): every
frame of the game's own `.baf`, at the rate the engine plays it. These are
motion, not poses — `3PRunLower` is 13 frames of a two-step stride over
0.625 s. A viewer plays a gait's two halves together and holds the stance
clips at weight 0.

They do **not** live in the pose file. Neither half of a gait varies per
pose — the lower body takes no weapon and every soldier shares one rig, and
the upper body depends only on the weapon's grip — so `--gaits shared` (the
default) writes them once into `gaits/lower.gait.glb` and
`gaits/<Grip>.gait.glb`, and each pose names its two in `extras.gaitAssets`
for a viewer to retarget by bone name. `--gaits embed` puts a private copy
in every pose file instead, and `--gaits none` skips locomotion entirely.

The same two companion files carry what a soldier plays between and over his gaits:
the stance transitions (`Lb_StandToCrouch`, `Lb_RunStandToLie`, ... in the
lower bundle, by engine state name) and each grip's torso halves of them,
fire and reload (`Ub_CrouchToLie`, `Ub_Fire`, `Ub_StandReload`, ... in the
grip bundle). `--gaits-only` rewrites exactly those files and their keys in
`gaits/gaits.json`, and touches nothing else in the pose tree.

`--matrix` runs every vanilla soldier against every weapon the animation
state machine knows, measures how far each palm is from the weapon surface,
and writes `poses-matrix.json`.

`--kit-poses` exports only the poses a player of the mod is ever seen in:
every kit the mod's own levels bind, on every soldier those levels dress in
it, holding the weapon the kit spawns with (the next item it carries when that
one will not pose). One pose per (soldier, kit) -- 23 for Desert Combat Final,
where the matrix product for FHSW alone is tens of thousands. It is the tree
the main site's service record draws from; see `features/service-record`.
With `--kits <kits.json> --maps <maps.json>` (the mod pipeline's step) it also
poses every other item those kits hand out on the exported levels, because the
player's third-person view on foot switches through them (2026-10-15:
FHSWEurope's `SVT40Bay`, bayonet knife and `RDG33` had none). A weapon only a
level declares, with its states in that level's own `animations/` (203 Hill's
`Arisaka30`), is posed through that level's load, like its first-person rig
(`level_rig_context`); one of those that does not pose exits 2.

`--kit-poses --delta` makes adding a level to a finished tree cheap: a pose
whose `.pose.glb`, report and clean matrix row are already in `--out` is kept
as it is (`kit_pose_reuse` — the outputs are deterministic, so they are what
a rebuild would write), only the missing ones are exported, and the matrix
and gait manifests merge as they always have. A changed exporter or chain
still needs the full default run — `mod_pipeline.py` passes `--delta` only
when the step last finished and only its input sets moved.

`--split` writes the same poses as a *tree of shared documents* instead of
one self-contained file per pose, because the bytes are the same ones over
and over: 2.8 GB of pose glbs in which a soldier's body is stored once per
pose he is ever drawn in (36 times for a vanilla soldier). Three documents
replace them —

    poses/rigs/<Soldier>.rig.glb        body, face, hands, skeleton, textures
    <Weapon>.glb                        the weapon, already published
    poses/<Soldier>__<Pose>.pose.json   the pose, in the glb's own numbers

— and the viewer puts them back together (`viewer/pose-compose.js`), so the
split is a second *container*, not a second rendering path. A recipe's
numbers are the glb's numbers: `joints` is the joint nodes' static
transform, `clips` is the glb's `animations`, `attach` is the grip node's
own transform. `check_recipe.py` asserts that equality against a published
pair; `tests/test_pose_recipe.py` asserts it against the builder.

The `.glb` files are written as well, so both trees exist while the viewers
migrate. `--split-only` writes the rigs and the recipes and no monolithic
`.glb` at all — the cutover, safe once every reader takes the recipe path.
`--split` implies `--gaits shared`: a recipe is the pose in data and the
gaits are the companion files a recipe names.

Measured on one soldier, four weapon poses: 5.21 MB of pose glbs become
0.84 MB (one 748 KB rig and four 17 KB recipes), the gait files
unchanged. `features/pose-asset-dedup/README.md` has the whole picture.

The pose is driven entirely by game data: the state machine names the clip,
the clip poses the bones, the weapon skeleton's root bone names the hand it
grafts onto. Nothing here is tuned per weapon.

Standard library plus the system liblzo2, same as the rest of the pipeline.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bf42 import animstates, baf, con as con_mod, gltf, pose as pose_mod
from bf42 import recipe as recipe_mod
from bf42 import roster as roster_mod
from bf42 import ske as ske_mod, skin as skin_mod, stdmesh
from bf42.assemble import (Assembler, Report, geometry_is_first_person,
                          is_foreign_skeleton_part)
from bf42.rfa import ArchivePool
from bf42 import kit as kit_mod
from extract_models import (DEFAULT_GAME_DIR, LEVEL_SOURCE, add_level_objects,
                            add_level_textures, available_bytes, build_library,
                            build_pools, discover_levels, forked_workers,
                            memory_capped_jobs, mod_chain, resident_bytes)

UPPER_PREFIX = "Ub_"

# Stance -> (lower-body state, upper-body state family). The upper state is
# `Ub_<family><Weapon>`. Standing keeps the ready `Ub_StandAim<W>` the export
# has always shown; crouch and prone have no separate Aim family in vanilla —
# `Ub_Crouch<W>` / `Ub_Lie<W>` (the 3PCrouchBreathUpper / 3PLieBreathUpper
# clips) ARE the weapon-holding idle in those postures — and their lower
# halves come from `Lb_Crouch` / `Lb_Lie`. The donor sharing (`copyState`)
# resolves per stance exactly as it does for StandAim: the K98 borrows the
# No4's crouch and lie clips too.
STANCES: tuple[tuple[str, str, str], ...] = (
    ("stand", "Lb_Stand", "StandAim"),
    ("crouch", "Lb_Crouch", "Crouch"),
    ("lie", "Lb_Lie", "Lie"),
)
PRIMARY_STANCE = "stand"
DEFAULT_STATE = "StandAim"

# Gait -> (lower-body state, upper-body state family). Unlike the stances
# above — which are sampled at one frame and written as constant clips — these
# are baked as the clip's whole timeline, at the rate the engine plays it.
#
# **The lower and upper halves are two independent state machines with
# independent phases**, so each gait exports as two clips (`run.lower`,
# `run.upper`) rather than one resampled composite. The bone sets are disjoint
# (11 lower: root, pelvis, legs, `Spine Root`; 44 upper: `Bip01 Spine` out to
# the fingertips), which is why two `AnimationMixer` actions at full weight
# compose rather than fight, and why a composite would have to be resampled
# onto a common period it does not have — vanilla's 3P run happens to run both
# halves at 1.60, but `Lb_StrafeLeft` (1.30) against `Ub_StrafeLeft<W>` does
# not, and the 1P side of the same run state is 1.40 against 1.60.
GAITS: tuple[tuple[str, str, str], ...] = (
    ("run", "Lb_RunForward", "RunForward"),
    ("walk", "Lb_WalkForward", "WalkForward"),
    ("crouchwalk", "Lb_CrouchForward", "CrouchForward"),
    ("crawl", "Lb_LieForward", "LieForward"),
)

# What the shared companion files carry: the four locomotion gaits above **and the
# three stances**, as timelines rather than stills.
#
# The three stance clips the pose files carry are single frames of these same
# states, and that was the whole standing soldier: a statue. The clips
# themselves are not stills at all --
#
#   Lb_Stand   / Ub_StandAim<W>   3PStandLower.baf        18 frames at 0.8
#   Lb_Crouch  / Ub_Crouch<W>     3PCrouchBreathLower.baf 18 frames at 0.8
#   Lb_Lie     / Ub_Lie<W>        3PLieBreathLower.baf    17 frames at 1.0
#
# -- they are the breathing loops the clip names say they are (`*Breath*`),
# 1.25 s, 1.25 s and 1.0 s long. Baking them as `stand.lower`/`stand.upper` and
# so on beside the gaits makes every family a lower/upper pair, which is what
# lets a renderer compose one half against another: the parachute glide is
# exactly `Lb_ParachuteIdle` legs under a `Ub_StandAim<W>` torso, and the
# engine composes it that way itself (see PARACHUTE_STATES).
#
# The pose files keep their constant `stand`/`crouch`/`lie` clips untouched, so
# nothing that already reads them changes.
SHARED_TIMELINES: tuple[tuple[str, str, str], ...] = GAITS + STANCES

# The parachute body states, baked under the engine's own state names so a
# renderer can play `PARA_CLIPS` (`viewer/parachute.js`) with no translation
# table in between.
#
# Weapon-independent, every one of them: the clips live under
# `animations/3P_NoWeapon/` and the states carry no `<Weapon>` suffix, so they
# ship once for the whole game rather than per grip.
#
# `Ub_ParachuteIdle` is in this list **and does not exist**, deliberately. The
# glide has no upper-body state: `Ub_ParachuteOpen` declares
# `addTransitionWhenDone Ub_StandAim`, so as the canopy finishes opening the
# engine puts the torso back on the ordinary weapon aim -- which is why a man
# under a chute can aim and fire, and why `3PParachuteGlideUpper.baf` ships in
# the archives with no state naming it. Listing the name here makes the
# absence land in the manifest's `absent` block instead of being assumed away.
PARACHUTE_STATES: tuple[str, ...] = (
    "Lb_ParachuteFall", "Ub_ParachuteFall",
    "Lb_ParachuteOpen", "Ub_ParachuteOpen",
    "Lb_ParachuteIdle", "Ub_ParachuteIdle",
    "Lb_ParachuteHitGround", "Ub_ParachuteHitGround",
    "Lb_ParachuteDie", "Ub_ParachuteDie",
    "Lb_ParachuteDeadHitGround", "Ub_ParachuteDeadHitGround",
)
PARACHUTE_ASSET = "parachute"

# The canopy itself. `CommonSoldierData.inc` hangs `Parachute` on every soldier
# (`assemble.is_foreign_skeleton_part` is what keeps it out of the body bakes),
# and `setIsParachuting` drives that child to the animation state
# `"OpenParachute"` -- ledger PARA-5, which read the `c_SstOpenParachute`
# literal five bytes in. Those two states live on the canopy's own six-bone
# skeleton, not the soldier's:
#
#   OpenParachute  ParachuteOpen.baf  21 frames at 0.4, PlayOnce, -> IdleParachute
#   IdleParachute  ParachuteIdle.baf  21 frames at 0.5, Looping
CANOPY_TEMPLATE = "Parachute"
CANOPY_STATES: tuple[tuple[str, str], ...] = (
    ("open", "OpenParachute"),
    ("idle", "IdleParachute"),
)
CANOPY_ASSET = "parachute.canopy"

# The swim body states, baked under the engine's own state names, the same way
# the parachute ones are — so `viewer/swim.js`'s `SWIM_CLIPS` is the only table
# and `soldier-body.js` needs no translation.
#
# Weapon-independent like the parachute's: `animations/AnimationStatesSwim.con`
# names clips under `animations/3P_NoWeapon/` and no state carries a `<Weapon>`
# suffix. That is not a coincidence — every one of the five LOWER swim states
# declares `setFlag c_AsmHideWeapon` as well as `setFlag c_AsmIsSwimming`, and
# `BFSoldier::enableItem(char)` returns without enabling anything while that flag
# is up (lnxded `0x082784a1` reads the flags, `0x082784af and eax,0x2`,
# `0x082784b2 jne` to the exit). A swimming soldier's weapon is stowed, and the
# art agreeing with the code is how you can tell.
#
# `Lb_DieSwim` / `Ub_DieSwim` are from `AnimationStatesDie.con` rather than the
# swim file, and they are reached by `BFSoldier::handleDamage` testing
# `c_AsmIsSwimming` **first**, before the pose: `0x08270c51` reads the lower
# body's flags, `0x08270c63 and eax,0x8`, and the two `setAnimationState` calls at
# `0x08270c73` / `0x08270c85` take the states cached on the template at `+0x258`
# and `+0x25c` (`BFSoldierTemplate::init` `0x0827b660` / `0x0827b6af`). So a man
# who dies in the water never plays a standing death.
#
# Upper halves exist for all five swim states — unlike the parachute glide, whose
# `Ub_ParachuteOpen` hands the torso back to `Ub_StandAim` — so there is no
# absence to report here and the list is exactly the twelve states.
SWIM_STATES: tuple[str, ...] = (
    "Lb_StartSwim", "Ub_StartSwim",
    "Lb_Floating", "Ub_Floating",
    "Lb_SwimForward", "Ub_SwimForward",
    "Lb_SwimBackward", "Ub_SwimBackward",
    "Lb_EndSwim", "Ub_EndSwim",
    "Lb_DieSwim", "Ub_DieSwim",
)
SWIM_ASSET = "swim"

# The death body states, baked under the engine's own state names so
# `viewer/soldier-death.js` names them with no translation table in between.
#
# Which one plays is `BFSoldier::handleDamage` (lnxded `0x08270980`), off the
# state ids `BFSoldierTemplate::init` (`0x0827a730`) caches on the template:
#
#   +0x228/+0x22c  Lb_/Ub_DieLie                         getPose() == 2
#   +0x230..+0x23c Lb_/Ub_Die{Chest,Back}Crouch          getPose() == 1
#   +0x240..+0x24c Lb_/Ub_Die{Chest,Back}Stand           getPose() == 0, 3 in 4
#   +0x260/+0x264  Lb_/Ub_DieSlow                        getPose() == 0, 1 in 4
#   +0x268/+0x26c  Lb_/Ub_DieHead                        standing, head capsule hit
#   +0x270/+0x274  Lb_/Ub_DieByVehicle                   cached; nothing in lnxded reads it
#   "Ub_DieInVehicle"  by name, UPPER ONLY, while the soldier has a parent (a seat)
#   "Lb_/Ub_DieHitGround"  by name, killed in free fall (`Lb_ParachuteFall`)
#
# Weapon-independent like the swim and parachute bundles: every clip is under
# `DieHit/LowerBody/`, `DieHit/3p/EmptyHands/` or `Vehicle/`, and every lower
# state declares `c_AsmHideWeapon`. `Lb_DieInVehicle` is baked because the
# script declares it, though the engine never enters it: the seated man keeps
# his seat's lower state and only the torso slumps. `Lb_DieSwim` stays in the
# swim bundle, where `swim.js` already finds it.
DIE_STATES: tuple[str, ...] = (
    "Lb_DieChestStand", "Ub_DieChestStand",
    "Lb_DieBackStand", "Ub_DieBackStand",
    "Lb_DieChestCrouch", "Ub_DieChestCrouch",
    "Lb_DieBackCrouch", "Ub_DieBackCrouch",
    "Lb_DieLie", "Ub_DieLie",
    "Lb_DieHead", "Ub_DieHead",
    "Lb_DieSlow", "Ub_DieSlow",
    "Lb_DieByVehicle", "Ub_DieByVehicle",
    "Lb_DieInVehicle", "Ub_DieInVehicle",
    "Lb_DieHitGround", "Ub_DieHitGround",
)
DIE_ASSET = "die"

# The explosion body states: a soldier a blast throws, baked under the engine's
# own state names so `viewer/knockback.js`'s `EXPLOSION_CLIPS` is the only
# table. `animations/AnimationStatesExplosionFly.con` creates all twenty and
# the engine enters every one by name:
#
#   the flight   `BFSoldier::handleUpdate` (lnxded `0x08271e30`): alive, within
#                0.2 s of the blast's `triggerFallingAnimation` stamp
#                (`+0x584`), or dead, at any time; under no canopy (bit `0x10`)
#                and at 8 m/s or more (`|v|^2` against 64.0) --
#                `Lb_ExplosionForward` (`0x082729bd`) when he moves the way he
#                faces, else `Lb_ExplosionBackward` (`0x08272a5e`), each with
#                its torso
#   the landing  `BFSoldier::handleCollision` (`0x0827d3b0`), out of a flight:
#                alive, `...LandFrontSurvive` / `...LandBackSurvive`
#                (`0x0827d93b` / `0x0827d8c8`), whose `addTransitionWhenDone`
#                gets him up (or straight onto `Lb_Stand` / `Ub_StandAim`,
#                `0x0827d9af`, when `+0x3e8`'s `vt+0x5c` at `0x0827d891`
#                says no); dead on ground whose normal is over 0.3 up,
#                `...LandFront` / `...LandBack` (`0x0827d80b` / `0x0827d79c`),
#                which hold; dead against a wall (normal under 0.1 up),
#                `...BounceFront` / `...BounceBack` (`0x0827d6ea` /
#                `0x0827d647`), which hand over to the opposite flight
#
# Weapon-independent like the swim and death bundles: every clip is under
# `DieHit/LowerBody/` or `DieHit/3p/EmptyHands/`, and every lower state
# declares `c_AsmHideWeapon` (and `c_AsmLockFreeLook`), which the bundle
# carries per state (`flags`). The flight loops (`c_AsmLooping`); the rest are
# `c_AsmPlayOnce`, the get-ups at 0.5 (`3pAnimationsTweaking.con`).
EXPLOSION_STATES: tuple[str, ...] = (
    "Lb_ExplosionForward", "Ub_ExplosionForward",
    "Lb_ExplosionBackward", "Ub_ExplosionBackward",
    "Lb_ExplosionLandFront", "Ub_ExplosionLandFront",
    "Lb_ExplosionLandFrontSurvive", "Ub_ExplosionLandFrontSurvive",
    "Lb_ExplosionLandFrontSurviveStandUp", "Ub_ExplosionLandFrontSurviveStandUp",
    "Lb_ExplosionLandBack", "Ub_ExplosionLandBack",
    "Lb_ExplosionLandBackSurvive", "Ub_ExplosionLandBackSurvive",
    "Lb_ExplosionLandBackSurviveStandUp", "Ub_ExplosionLandBackSurviveStandUp",
    "Lb_ExplosionBounceFront", "Ub_ExplosionBounceFront",
    "Lb_ExplosionBounceBack", "Ub_ExplosionBounceBack",
)
EXPLOSION_ASSET = "explosion"

# The hit body states: the torso's flinch when a soldier takes damage and lives.
#
# `BFSoldier::handleDamage` (lnxded `0x08270980`), when the Armor's
# `vt+0xc8` says he is not destroyed: sound trigger 0x13 (`c_SstHitDamage`)
# through `+0x4f8`, `triggerCameraShake(2, 1.0)`, then -- unless the lower
# state is `Lb_ExplosionForward` / `Backward` (template `+0x1ec` / `+0x1f0`)
# -- the UPPER machine only, off `getPose()` and the same chest-or-back test
# the deaths take (DIE-3):
#
#   +0x220/+0x224  Ub_Hit{Chest,Back}Stand    getPose() == 0
#   +0x210/+0x214  Ub_Hit{Chest,Back}Crouch   getPose() == 1
#   +0x204         Ub_HitLie                  getPose() == 2
#
# set only while the byte `+0x268` is clear or the held FireArms'
# `isAnimationReadyToUse` answers true (the gate DIE-8 names). The legs keep
# their state: the scripts declare `Lb_Hit*` too, and nothing in lnxded
# enters them. Each is a `c_AsmPlayOnce` under `DieHit/3P/EmptyHands/` that
# cuts in (`setMorphFactor 3000`; `Ub_HitLie` 30) and returns to `_POSE_`,
# the aim. Recording 8t224pppqe (Berlin, 2026-10-29) carries one: Player's
# soldier 891 in `Ub_HitChestStand` 86.90-87.93 s over `Lb_StandRelax`, his
# hit points 30 -> 14 in the same sample, a knife.
HIT_STATES: tuple[str, ...] = (
    "Ub_HitChestStand", "Ub_HitBackStand",
    "Ub_HitChestCrouch", "Ub_HitBackCrouch",
    "Ub_HitLie",
)
HIT_ASSET = "hit"

# The ladder's body states (`animations/AnimationStatesClimb.con`; the grab,
# the climb and the let-go are ledger LADDER-1..5). The grab enters
# `Lb_ClimbLadder1` / `Ub_ClimbLadder1` (`handleClimbAction` `0x08281835` /
# `0x08281871`), and the machine steps the rungs from there: a climb up is
# `Lb_ClimbLadder1` and `2` (3.8, once) handing to each other through the
# idles, a climb down their `1B` / `2B` (the other clip at -4.6), and a man
# who holds still on the rungs `Lb_ClimbLadderIdle1` / `2` (1.0, a loop).
# Weapon-independent: every clip is under `animations/3P_NoWeapon/`, and every
# lower state declares `c_AsmHideWeapon` (with `c_AsmIsClimbing` and
# `c_AsmLockFreeLook`), so the weapon is stowed through the whole climb. The
# top's `End1` / `End2` / `Exit` and the torso's `Start1` are declared and
# baked, though no code enters them (LADDER-3, "dormant"). Recording
# wj6jp56xzw (Strasbourg, 2026-11-28) carries 163 climb entries for one man,
# `Lb_ClimbLadder1` and `2` alternating every 0.3 s up a ladder, `1B` / `2B`
# down it; until this bundle the replay drew him standing (T-0012.1).
CLIMB_STATES: tuple[str, ...] = (
    "Lb_ClimbLadder1", "Ub_ClimbLadder1",
    "Lb_ClimbLadder1B", "Ub_ClimbLadder1B",
    "Lb_ClimbLadder2", "Ub_ClimbLadder2",
    "Lb_ClimbLadder2B", "Ub_ClimbLadder2B",
    "Lb_ClimbLadderIdle1", "Ub_ClimbLadderIdle1",
    "Lb_ClimbLadderIdle2", "Ub_ClimbLadderIdle2",
    "Lb_ClimbLadderEnd1", "Ub_ClimbLadderEnd1",
    "Lb_ClimbLadderEnd2", "Ub_ClimbLadderEnd2",
    "Lb_ClimbLadderExit", "Ub_ClimbLadderExit",
    "Ub_ClimbLadderStart1",
)
CLIMB_ASSET = "climb"

# The stance transitions: the lower-body one-shots between standing, crouching
# and lying, baked into `gaits/lower.gait.glb` beside the gaits under the
# engine's own state names.
#
# `BFSoldier::handlePlayerInput` (lnxded `0x08273c70`) enters the first state
# of each chain by name, on both machines, when the crouch or the lie channel
# is pressed, off the lower state's pose flags (`c_AsmIsCrouching` 0x20,
# `c_AsmIsLying` 0x40); each state's own `addTransitionWhenDone` does the rest,
# and crouch -> stand is `Lb_Crouch`'s `returnToState` once the crouch channel
# lets go:
#
#   stand  -> crouch  Lb_StandToCrouch                  Ub_StandToCrouch
#   stand  -> lie     Lb_RunStandToLie (forward >= 0)   Ub_RunStandToLie
#                     Lb_StandToLie -> Lb_CrouchToLie   Ub_StandToLie (backward)
#   crouch -> lie     Lb_CrouchToLie                    Ub_CrouchToLie
#   lie    -> crouch  Lb_LieToCrouch                    Ub_LieToCrouch
#   lie    -> stand   Lb_LieToStand -> Lb_CrouchToStand Ub_LieToStand
#   crouch -> stand   Lb_CrouchToStand                  Ub_CrouchToStand
#
# (string VAs 0x086d1ee8..0x086d1f8f; the dive's forward test is ledger
# PHY-8.) The upper state is set only when the soldier's byte `+0x268` is clear
# (INFERRED: nothing in hand) or the held weapon's `HandFireArms::isReadyToUse`
# (vt+0x120) answers true, so a reload in progress keeps the torso while the
# legs go down. Every one of these is `c_AsmPlayOnce`, and three
# play their clip backwards: `updateState` (`0x0832b270`) starts a
# negative-rate one-shot at phase 1.0, which is why `clip_timeline` reverses a
# one-shot end to end. The rates are the machine's finished ones:
# `3pAnimationsTweaking.con` puts `Lb_StandToCrouch` at 12 over the file's 4.
STANCE_TRANSITIONS: tuple[str, ...] = (
    "Lb_StandToCrouch", "Lb_CrouchToStand",
    "Lb_StandToLie", "Lb_CrouchToLie",
    "Lb_LieToCrouch", "Lb_LieToStand",
    "Lb_RunStandToLie",
)

# The lower states a replay names that no gait stands in for: the two jumps,
# the jump taken running backwards, and the backward run, which has a clip of
# its own rather than the forward run reversed. Read from the scripts
# (`animations/AnimationStates*.con`, vanilla):
#
#   Lb_RunJump          3pJumpRunLower.baf    1.18  once  morph 100  -> Lb_RunForward
#   Lb_StandJump        3pJumpStandLower.baf  1.1   once  morph 4    -> Lb_Stand
#   Lb_RunJumpBackward  3pJumpRunLower.baf   -1.2   once  morph 50   -> Lb_RunBackward
#   Lb_RunBackward      3PRunBackLower.baf   -1.6   loop  morph 2
#
# Baked into the lower bundle under those names, after the transitions, so a
# renderer that is told the state (a replay's `st` rows) enters it by name.
#
# The turn on the spot and the relaxed stand (2026-11-13), which a live body
# enters from the look's yaw rate and the idle timer (`viewer/soldier-actions.js`
# `followLive`, `stepIdle`):
#
#   Lb_TurnLeft         3PTurnLower.baf        2.0  loop  morph 5 (default)  -> Lb_Stand
#   Lb_TurnRight        3PTurnLower.baf       -2.0  loop  morph 5            -> Lb_Stand
#   Lb_StandRelax       3PStandRelaxLower.baf  0.6  loop  morph 2
#
# `Lb_Stand`, `Lb_StandRelax` and the strafes take `addTransitionOne
# c_PIMouseLookX -1 -0.01 Lb_TurnLeft` / `0.01 1 Lb_TurnRight`, and `Lb_Stand`
# alone declares `addIdle Lb_StandRelax` (`AnimationStatesLower.con`).
LOWER_ACTIONS: tuple[str, ...] = (
    "Lb_RunJump", "Lb_StandJump", "Lb_RunJumpBackward", "Lb_RunBackward",
    "Lb_TurnLeft", "Lb_TurnRight", "Lb_StandRelax",
)

# The torso's idle fidgets: `Ub_StandAim<W>` declares `addIdle Ub_Idle<W>1..3`
# and `Ub_Crouch<W>` `addIdle Ub_CrouchIdle<W>1..3` (`AnimationStatesIdle.con`,
# `AnimationStatesCrouching.con`), one-shots that return to the aim; the
# engine draws one when the state's idle timer runs out (ANIM-6). The weapon
# sits in the middle of the state's name, so a bundle files each under the
# name without it, `Ub_Idle1` .. `Ub_CrouchIdle3`. Most have a first-person
# clip only: vanilla ships a third-person one for `3pIdle1Thompson.baf` and
# `3PIdle1Sg44.baf` and no other (the `3PIdle1Upper<W>.baf` files beside them
# are named by no state), so two grips bake `Ub_Idle1` and `Ub_CrouchIdle1`
# and the rest bake none. A state without a third-person clip is still drawn
# from the timer and shows nothing (`extras.states[...].idles` lists all
# three, so the renderer's draw is one in three as the engine's is).
IDLE_ACTIONS: tuple[str, ...] = ("Idle", "CrouchIdle")
IDLE_COUNT = 3

# The hand signs a shout plays (RADIO-3): `BFSoldier::speakLine` (lnxded
# `0x0826e220`) and `speak` (`0x0826e3e0`) look `HandSign_Freeze` up by name
# (`0x086d1dd8`) and set state `index + sign`, sign 0..6 in declaration order,
# on the soldier's third machine instance (`this + 0x360`, the one the face
# states run on). `AnimationStatesFace.con` declares the seven, each a
# `c_AsmPlayOnce` of `animations/3P_NoWeapon/Handsignals/3pHandSign_*.baf` at
# 1.0, morph 2.5, then `StopDummyState` (`resetSkeleton`). Each clip holds 19
# bones, the left arm from the clavicle to the fingertips, so the sign is laid
# over the torso's own state on that arm alone. Baked into
# `gaits/handsign.gait.glb` under the states' own names.
HANDSIGN_STATES: tuple[str, ...] = (
    "HandSign_Freeze", "HandSign_Come", "HandSign_Medic", "HandSign_Shout",
    "HandSign_Down", "HandSign_Roger", "HandSign_Negative",
)
HANDSIGN_ASSET = "handsign"

# The upper-body states each grip's bundle carries beside its gaits: the
# transitions' torso halves, the fire and the reload. The engine's per-weapon
# state is `Ub_<family><Weapon>`; the bundle names each clip after the state
# without the weapon (`Ub_Fire`, `Ub_StandReload`), which is itself an engine
# state -- an `addTransitionItem` that appends the item in hand -- and the name
# `handlePlayerInput` and the weapon code pass to `setAnimationState`. So a
# renderer binds one name whatever the weapon, the way it binds `run.upper`.
#
# Rates can differ between the weapons that share a grip where the gaits never
# do (the WalterP38 fires the Colt's clip at 2.0 against the Colt's 2.43, the
# Panzershreck reloads prone at 0.4 against the Bazooka's 0.3, the two sniper
# rifles dive at 1.5), so the bundle is baked at its first weapon's rate and
# `gaits.json` `stateMachine.weaponSpeeds` lists every weapon whose own rate
# differs; the clip's length times that rate is the renderer's time scale.
#
# `StandBoltOperate` / `LieBoltOperate` are the third-person bolt cycle: FH,
# FHSW and BF1918 declare `Ub_Fire<W>` `returnToState Ub_StandBoltOperate<W>`
# (and `Ub_LieFire<W>` -> `Ub_LieBoltOperate<W>`) on their bolt-action rifles,
# a one-shot that plays the reload clip at the weapon's own rate and hands
# back to the pose. Vanilla, the expansions, EoD and DC return a rifle's fire
# to `Ub_StandReload` instead, which was always baked.
#
# `RunJump`, `StandJump`, `RunBackward` and `StandRaiseWeapon` are the torsos
# of `LOWER_ACTIONS` and the draw: `Ub_RunJump<W>` (`3PJumpRunUpper<W>.baf`
# 1.22, once, morph 100, -> `Ub_RunForward<W>`), `Ub_StandJump<W>`
# (`3pJumpStandUpper<W>.baf` 1.1, once, morph 4), `Ub_RunBackward<W>`
# (`3PRunBackUpper<W>.baf` -1.6, a loop) and `Ub_StandRaiseWeapon<W>`, the
# item coming up into the hands after a change (`3PDeploy<W>.baf` -1.6, once,
# morph 10000: a cut, then `_POSE_`). `CrouchRaiseWeapon` and `LieRaiseWeapon`
# are the same draw crouched and lying (`3PDeploy<W>.baf` and
# `3PLieDeploy<W>.baf`, both -1.6, once, morph 10000, -> `_POSE_`); every
# tree declares the three for every item (vanilla 28 each). The scripts' only
# other draw is `Ub_{Stand,Crouch,Lie}ResetRaiseWeapon<W>` (a thrown item's
# re-raise), a clipless state whose `returnToState` is the same pose's
# `RaiseWeapon<W>` in every tree (bf1942 6 .. FHSWEurope 258, none other),
# so it has no clip of its own and the renderer plays the draw for it
# (`remote-gait.js` `recordedClip`). `Ub_LowerWeapon` is clipless and goes
# to `Ub_Stand`; it draws nothing.
UPPER_ACTIONS: tuple[str, ...] = (
    "CrouchToLie", "LieToCrouch", "LieToStand", "RunStandToLie",
    "Fire", "FireEnd", "LieFire", "LieFireEnd",
    "StandReload", "LieReload",
    "StandBoltOperate", "LieBoltOperate",
    "RunJump", "StandJump", "RunBackward", "StandRaiseWeapon",
    "CrouchRaiseWeapon", "LieRaiseWeapon",
)

# The alternate fire's torso: a bayonet's thrust, a commando knife's stab
# (`Ub_AltFire<W>`, `Ub_LieAltFire<W>`; the scripts give the bare
# `Ub_AltFire` the item transition `Ub_Fire` has, and that the soldier's
# alternate fire enters it by that name is inferred from them, not read in
# the binary). Baked into the
# grip's bundle under the bare name, from the first weapon of the grip that
# has one: a grip is keyed on its gaits, so FHSW's bayonet rifles share
# their plain rifles' bundles and the representative is usually the plain
# one. `states[name]["weapons"]` lists who may play it.
ALT_ACTIONS: tuple[str, ...] = ("AltFire", "LieAltFire")

# A knife's primary fire. `Ub_Fire<W>` is a hub with no clip that hands to
# one of five swings at random (`Ub_FireKnifeAllies1..5`), so `UPPER_ACTIONS`
# finds no clip on it and bakes nothing. Baked the way the alternate fire is:
# the first swing with a third-person clip, from the first weapon of the grip
# whose hub still has one, and `states[name]["weapons"]` lists who may play
# it. The list matters: a renderer plays the clip only for a weapon the list
# names. A copied hub keeps its source's random names (`copyState` never
# renames them), so FHSW's knife copies whose own swing states were deleted
# for want of a clip folder (ledger ANIM-16) still swing the Allied knife's
# five, as the lab server's soldier did (run 20261017-093245).
SWING_ACTIONS: tuple[str, ...] = ("Fire", "LieFire")

# A grip bundle holds one clip a name, but the weapons that share a grip for
# their aim need not swing the same clip: FHSW's `scoldID7` (the Russian knife)
# aims on `KnifeAxis` and swings the Allied knife's five, so the Axe's bake
# named it nowhere and its stab was never drawn (recording 3cqup373fj, 9:15,
# `Ub_FireKnifeAllies4`; 42 weapons in FHSWEurope's tree, 24 in FHSW's). Each
# further clip a grip's weapons play is baked under `<name>~<n>` (`Ub_Fire~2`),
# its `weapons` listing who plays it; `footBodyClips` hands a body the one that
# lists the weapon in its hand, under the plain name.
SWING_VARIANT_SEP = "~"

# Which fire state returns to each bolt-cycle state. The cycle a weapon plays
# is the one ITS fire state names, not the one `Ub_StandBoltOperate<W>` would
# spell: FH's `Ub_FireNo4` was cloned from the Mosin's and hands to
# `Ub_StandBoltOperateMosinNagant` (3PReloadNo4 at 0.52, where the No4's own
# `Ub_StandBoltOperateNo4` is 1.05 and nothing enters it).
BOLT_FIRE_STATES: dict[str, str] = {
    "StandBoltOperate": "Fire", "LieBoltOperate": "LieFire",
}

# The upper transition states with no clip to bake, which still decide what
# the torso does next. `Ub_StandToCrouch` and `Ub_CrouchToStand` rem out their
# `addAnimation`; `Ub_StandToLie` names `Animations/Crouch/3P/
# 3PStand2CrouchUpper.baf`, which no vanilla archive ships (only the Bazooka's
# and the Thompson's `3PStand2CrouchUpper<W>.baf` exist, and no state names
# them). Their morph factors and `addTransitionWhenDone` go in the manifest.
UPPER_CLIPLESS: tuple[str, ...] = (
    "Ub_StandToCrouch", "Ub_CrouchToStand", "Ub_StandToLie",
)

# Where the shared gait clips live, relative to the pose directory. The clips
# are not baked into the 224 pose files because neither half of a gait varies
# per pose: the lower body is weapon- *and* soldier-independent (one set for
# the whole game), and the upper body depends only on the weapon's grip. See
# `export_gait_clips`.
GAIT_ASSET_DIR = "gaits"
GAIT_LOWER_ASSET = "lower"
GAIT_MODES = ("shared", "embed", "none")


# -- resolution ------------------------------------------------------------- #

def state_machine(meshes: ArchivePool) -> animstates.StateMachine:
    """The mod chain's animation states as the engine leaves them: a clip is
    a state's only if the install holds the file (ANIM-16)."""
    def read(path: str) -> str | None:
        blob = meshes.try_read(path)
        return blob.decode("latin-1") if blob is not None else None
    return animstates.parse(read, has_clip=lambda path: meshes.find(path) is not None)


def soldier_templates(library: con_mod.ObjectLibrary) -> list[str]:
    return sorted(
        (t.name for t in library.objects.values()
         if t.kind.lower() == "bfsoldier"
         and t.source.lower().startswith("objects/soldiers/")),
        key=str.lower)


def weapon_main_geometry(library: con_mod.ObjectLibrary, name: str,
                         ) -> str | None:
    """The weapon's principal third-person geometry, LOD alternatives resolved."""
    visited: set[str] = set()

    def visit(template_name: str, depth: int = 0) -> str | None:
        if depth > 12:
            return None
        template = library.object(template_name)
        if template is None or template.name.lower() in visited:
            return None
        visited.add(template.name.lower())
        if template.geometry and not geometry_is_first_person(template.geometry):
            return template.geometry
        children = template.children
        if template.is_lod_selector and children:
            children = [con_mod.select_lod_alternative(
                children, "complex", library.selector(template.lod_selector))]
        for ref in children:
            child = con_mod.instance_template_name(ref, library.object)
            if child and (found := visit(child, depth + 1)):
                return found
        return None

    return visit(name)


def read_skeleton(meshes: ArchivePool, path: str) -> ske_mod.Skeleton | None:
    entry = (meshes.find(path)
             or meshes.resolve_ext(path.rsplit(".", 1)[0], (".ske",)))
    if not entry:
        return None
    try:
        return ske_mod.parse(meshes.read(entry), entry)
    except ske_mod.SkeletonError:
        return None


def read_clip(meshes: ArchivePool, path: str) -> baf.Animation | None:
    entry = meshes.find(path)
    if not entry:
        return None
    try:
        return baf.parse(meshes.read(entry), entry)
    except baf.AnimationError:
        return None


def read_skin(meshes: ArchivePool, path: str) -> skin_mod.Skin | None:
    entry = (meshes.find(path)
             or meshes.resolve_ext(path.rsplit(".", 1)[0], (".skn",)))
    if not entry:
        return None
    try:
        return skin_mod.parse(meshes.read(entry), entry)
    except skin_mod.SkinError:
        return None


class PoseError(RuntimeError):
    pass


def soldier_parts(library: con_mod.ObjectLibrary, soldier: str,
                  ) -> list[con_mod.ObjectTemplate]:
    """The skinned third-person parts: body, one head variant, both hands."""
    root = library.object(soldier)
    if root is None:
        raise PoseError(f"no such template: {soldier}")
    if root.kind.lower() != "bfsoldier":
        raise PoseError(f"{soldier} is a {root.kind}, not a BFSoldier")
    parts = []
    for ref in root.children:
        name = con_mod.instance_template_name(ref, library.object)
        if name is None:
            continue
        child = library.object(name)
        if child is None or not child.geometry:
            continue
        if geometry_is_first_person(child.geometry):
            continue
        geom = library.geometry(child.geometry)
        if geom is None or not geom.skin:
            continue
        # The soldier's parachute and anything else bound to a skeleton this
        # soldier cannot pose. The predicate — and the cross-mod sweep behind it,
        # and the two wrong versions that came before it — lives in
        # `bf42.assemble.is_foreign_skeleton_part`, shared with the model
        # exporter's own child walk so the two cannot drift apart.
        if is_foreign_skeleton_part(child, root):
            continue
        parts.append(child)
    if not parts:
        raise PoseError(f"{soldier} has no skinned third-person parts")
    return parts


def lower_state_of(machine: animstates.StateMachine, name: str) -> animstates.State | None:
    """The lower-body state that plays for `name`, a hub or not.

    Vanilla's `Lb_RunForward` carries its clip. FHSW's is an empty hub whose
    `addTransitionItem` hands over to the state copied per weapon in hand
    (`Lb_RunForwardLowerNormal` -> `3P/LowerNormal/3PRunLowerLowerNormal.baf`
    at 1.6, copied to `Lb_RunForward<Weapon>` by `LowersNormalWeapons.inc`);
    read only from the hub, FHSW's and FHSWEurope's leg bundle had no run,
    walk, crouch-walk or crouch clip, and every soldier slid. The hub's
    `LowerNormal` state stands for it, else the clip most of its copies share.
    """
    state = machine.state(name)
    if state is None or state.clip_3p() is not None:
        return state
    normal = machine.state(f"{name}LowerNormal")
    if normal is not None and normal.clip_3p() is not None:
        return normal
    prefix = name.lower()
    votes: dict[str, list] = {}
    for key, candidate in machine.states.items():
        if key == prefix or not key.startswith(prefix):
            continue
        ref = candidate.clip_3p()
        if ref is not None:
            votes.setdefault(ref.path.lower(), []).append(candidate)
    if not votes:
        return state
    return max(votes.values(), key=len)[0]


def resolve_stance(machine: animstates.StateMachine, meshes: ArchivePool,
                   weapon: str, lower_state: str, upper_family: str,
                   frame: int,
                   ) -> tuple[dict[str, tuple[ske_mod.Matrix3, ske_mod.Vector3]],
                              str, str]:
    """One stance's bone locals plus the two clip paths that made them."""
    lower_st = lower_state_of(machine, lower_state)
    lower_ref = lower_st.clip_3p() if lower_st else None
    if lower_ref is None:
        raise PoseError(f"state machine has no {lower_state} clip")
    upper_ref = machine.clip_3p(f"{UPPER_PREFIX}{upper_family}", weapon)
    if upper_ref is None:
        raise PoseError(
            f"no {UPPER_PREFIX}{upper_family}{weapon} state with a 3P clip")
    lower = read_clip(meshes, lower_ref.path)
    if lower is None:
        raise PoseError(f"lower clip unreadable: {lower_ref.path}")
    upper = read_clip(meshes, upper_ref.path)
    if upper is None:
        raise PoseError(f"upper clip unreadable: {upper_ref.path}")
    locals_map = lower.local_pose(frame)
    locals_map.update(upper.local_pose(frame))
    return locals_map, lower_ref.path, upper_ref.path


def collect_stances(machine: animstates.StateMachine, meshes: ArchivePool,
                    skeleton: ske_mod.Skeleton, weapon: str, frame: int,
                    ) -> tuple[dict[str, dict], dict[str, dict]]:
    """Aligned bone locals per stance, plus the per-stance report entries.

    A stance the weapon lacks (a mod without crouch clips, say) records its
    error in the report and is skipped; the caller decides which stances are
    mandatory. Vanilla has all three for all 28 weapons.
    """
    stance_locals: dict[str, dict] = {}
    report: dict[str, dict] = {}
    for key, lower_state, upper_family in STANCES:
        try:
            locals_map, lower_path, upper_path = resolve_stance(
                machine, meshes, weapon, lower_state, upper_family, frame)
        except PoseError as exc:
            report[key] = {"error": str(exc)}
            continue
        stance_locals[key] = pose_mod.align_clip_roots(skeleton, locals_map)
        report[key] = {"lowerClip": lower_path, "upperClip": upper_path}
    return stance_locals, report


# -- locomotion timelines ---------------------------------------------------- #

def clip_timeline(animation: baf.Animation, speed: float,
                  skeleton: ske_mod.Skeleton, loop: bool = True,
                  ) -> tuple[list[dict], float]:
    """Every frame of a clip, aligned into mesh space, plus its period.

    `AnimationStateMachineInstance::updateState` advances a *normalized*
    phase by `dt * speed` and `applyOnSkeleton` reads frames
    `int(phase * N) % N` and `+1` (ledger ANIM-1), so `speed` is cycles per
    second and the clip's wall-clock period is `1 / |speed|` regardless of
    how many frames it holds. 13-frame `3PRunLower` at 1.60 is a 0.625 s
    stride; 24-frame `3PWalkLower` at 1.00 is a 1 s one — the frame count
    sets resolution, not duration.

    A negative speed runs the phase backwards. For a **looping** clip
    (`Lb_RunBackward` is the forward run clip at -1.60) that is the same
    frames in reverse with frame 0 still the cycle's start. A **one-shot**
    (`loop` false: `c_AsmPlayOnce`) is different: on entry `updateState`
    (lnxded `0x0832b270`) sets the phase to 1.0 when the clip's rate is
    negative and 0.0 otherwise, `AnimationState::update` (`0x08329f00`)
    leaves the state once the phase drops below 0, and `applyOnSkeleton`
    (`0x0832ed60`) spreads a one-shot's phase over `frames - 1` intervals. So
    a backwards one-shot runs from its LAST frame to its first --
    `Lb_LieToCrouch` is `3PCrouch2LieLower.baf` from lying back up to the
    crouch -- and is reversed end to end. (The loop's reversal on a one-shot
    kept the forward pass's first frame as the backward pass's first key, one
    interval ahead of the frame it should start on: `Lb_EndSwim` opened on the
    frame `Lb_StartSwim` opens on, then jumped to the swimming end.)
    """
    frames = [pose_mod.align_clip_roots(skeleton, animation.local_pose(f))
              for f in range(animation.frames)]
    if speed == 0:
        # The phase never advances, so the engine holds frame 0 for good. BF1918
        # authors seat states at speed 0 as still poses. A one-frame timeline
        # with any period is that hold.
        return frames[:1], 1.0
    if speed < 0 and len(frames) > 1:
        frames = ([frames[0], *reversed(frames[1:])] if loop
                  else list(reversed(frames)))
    return frames, 1.0 / abs(speed)


def timeline_tracks(frames: list[dict], period: float,
                    joint_nodes: dict[str, int], loop: bool = True,
                    ) -> list[tuple[int, tuple[float, ...], list]]:
    """glTF tracks for a timeline: N frames over `period` seconds.

    A **looping** clip gets N+1 keyframes, the last repeating frame 0, so the
    final segment is the wrap the engine's `% frames` performs and the clip's
    duration comes out at exactly `period` — a three.js `LoopRepeat` action
    then seams.

    A **one-shot** (`c_AsmPlayOnce`) has no wrap: phase 0 is the first frame,
    phase 1 the last, so N frames span N-1 intervals over the same `period`.
    Giving one the loop layout would put the canopy's last opening frame one
    step from its stowed first frame and snap it shut at the end of the pass;
    this is the same rule `extract_viewmodel.clip_times` follows, and the flag
    it reads is the state's own (`animstates.ClipRef.loops`).
    """
    count = len(frames)
    if count <= 1:
        times = (0.0, period)
        return [(joint_nodes[name], times, [frames[0][name]] * 2)
                for name in sorted(set(frames[0]) & set(joint_nodes))]
    intervals = count if loop else count - 1
    keys = count + 1 if loop else count
    step = period / intervals
    times = tuple(k * step for k in range(keys))
    tracks = []
    for name in sorted(set(frames[0]) & set(joint_nodes)):
        tracks.append((joint_nodes[name], times,
                       [frames[k % count][name] for k in range(keys)]))
    return tracks


# A still torso (`Ub_Crouch<W>`) whose third-person file the install lacks.
# The engine keeps such a copy for its first-person clip and adds no
# third-person one (ledger ANIM-16), and with no clip `updateAnimations` applies
# nothing to the torso: it holds the pose it had when the state was entered,
# over legs that play `Lb_Crouch` as usual. Road to Rome's Sten is the case:
# `copyState2 Stengun` asks for `3PCrouchBreathUpperStengun.baf` and the
# archive spells it `3PCrouchBreathUppeStengun.baf`. Of 665 entries into
# `Ub_CrouchStengun` in the 2026-12 public recordings, 329 come from the fire
# and most of the rest from a crouched move (`Ub_CrouchForward`,
# `Ub_CrouchStrafe*`, `Ub_LieToCrouch`): the crouched aim. So the still is
# that move's torso held on its first frame. Without it the grip had no
# `crouch.upper`, and a renderer, finding no crouch to bind, drew every
# crouching Sten gunner standing up (Cassino qya2pg7ubh 60-120 s: 19 of 31
# crouches, the browser and the Unreal port alike).
STILL_HOLDS: dict[str, str] = {"crouch": "CrouchForward"}


def still_hold(machine: animstates.StateMachine, meshes: ArchivePool,
               weapon: str, key: str):
    """`(ref, animation)` of the move whose torso a missing still holds, or None."""
    ref = machine.clip_3p(f"{UPPER_PREFIX}{STILL_HOLDS[key]}", weapon)
    animation = read_clip(meshes, ref.path) if ref is not None else None
    return (ref, animation) if animation is not None else None


def clip_period(speed: float) -> float:
    """Seconds per pass of a clip at `speed`, as `clip_timeline` lays it out: a
    speed-0 clip is a hold of frame 0, given the same 1 s `clip_timeline` gives
    its one-frame timeline. FinnWars authors upper-body states at speed 0
    (2026-11-29), which divided by zero here and stopped the kit-pose pass."""
    return 1.0 if speed == 0 else round(1.0 / abs(speed), 4)


def resolve_gait(machine: animstates.StateMachine, meshes: ArchivePool,
                 skeleton: ske_mod.Skeleton, weapon: str,
                 lower_state: str, upper_family: str,
                 load_frames: bool = True,
                 ) -> dict:
    """One gait's two half-body timelines, or `{"error": ...}`.

    `load_frames=False` keeps the metadata — clip paths, rates, frame counts,
    periods — and skips aligning every frame into mesh space. The shared-clip
    export needs the metadata for all 224 pairs but the frames only once per
    grip, and the alignment is the expensive half.
    """
    lower_st = lower_state_of(machine, lower_state)
    lower_ref = lower_st.clip_3p() if lower_st else None
    if lower_ref is None:
        return {"error": f"state machine has no {lower_state} clip"}
    upper_ref = machine.clip_3p(f"{UPPER_PREFIX}{upper_family}", weapon)
    if upper_ref is None:
        return {"error": f"no {UPPER_PREFIX}{upper_family}{weapon} 3P clip"}
    lower = read_clip(meshes, lower_ref.path)
    upper = read_clip(meshes, upper_ref.path)
    if lower is None:
        return {"error": f"lower clip unreadable: {lower_ref.path}"}
    if upper is None:
        return {"error": f"upper clip unreadable: {upper_ref.path}"}
    entry = {
        "lowerClip": lower_ref.path,
        "upperClip": upper_ref.path,
        "lowerState": lower_st.name,
        "upperState": f"{UPPER_PREFIX}{upper_family}{weapon}",
        "lowerSpeed": lower_ref.speed,
        "upperSpeed": upper_ref.speed,
        "lowerFrames": lower.frames,
        "upperFrames": upper.frames,
        "lowerPeriod": clip_period(lower_ref.speed),
        "upperPeriod": clip_period(upper_ref.speed),
    }
    if load_frames:
        entry["lower"] = clip_timeline(lower, lower_ref.speed, skeleton)
        entry["upper"] = clip_timeline(upper, upper_ref.speed, skeleton)
    return entry


def collect_gaits(machine: animstates.StateMachine, meshes: ArchivePool,
                  skeleton: ske_mod.Skeleton, weapon: str,
                  load_frames: bool = True) -> dict[str, dict]:
    return {key: resolve_gait(machine, meshes, skeleton, weapon,
                              lower_state, upper_family, load_frames)
            for key, lower_state, upper_family in GAITS}


def gait_grip(machine: animstates.StateMachine, weapon: str) -> str | None:
    """The clip folder a weapon's third-person gait clips are filed under.

    `copyState`'s donor argument makes `Ub_RunForwardK98` play the *No4's*
    clip, so vanilla's 28 weapons resolve to 23 distinct grips — K98,
    K98Sniper, No4 and No4Sniper share one, as do Bazooka/Panzershreck and
    Colt/WalterP38. The folder is the natural name for the shared asset
    because it is the one the game itself files those clips under, and it is
    stable: every weapon resolves to the same folder on all four gaits, and
    weapons that share a folder share the playback rate too (measured across
    vanilla; both are asserted in `tests/test_gaits.py`).
    """
    for _key, _lower, family in GAITS:
        ref = machine.clip_3p(f"{UPPER_PREFIX}{family}", weapon)
        if ref is not None:
            return ref.path.replace("\\", "/").rsplit("/", 2)[-2]
    return None


def gait_assets(machine: animstates.StateMachine, weapon: str) -> dict | None:
    """Where a pair's two gait clip files live, relative to the pose folder."""
    grip = gait_grip(machine, weapon)
    if grip is None:
        return None
    return {
        "grip": grip,
        "lower": f"{GAIT_ASSET_DIR}/{GAIT_LOWER_ASSET}.gait.glb",
        "upper": f"{GAIT_ASSET_DIR}/{grip}.gait.glb",
    }


def _joint_hierarchy(builder: gltf.GlbBuilder, skeleton: ske_mod.Skeleton,
                     ) -> tuple[dict[str, int], list[int]]:
    """The skeleton as glTF nodes at `.ske` rest; returns the map and roots.

    A gait file carries no geometry, but its channels still need nodes to
    target, and the track names three.js derives from those nodes are what
    retargets the clip onto a pose file's own skeleton. Building the real
    parent chain (rather than a flat list) also leaves the companion file a valid,
    independently loadable glTF.
    """
    joint_nodes: dict[str, int] = {}
    children_of: dict[int, list[int]] = {}
    order: list[tuple[int, int]] = []
    for index, bone in enumerate(skeleton.bones):
        node = builder.add_node(gltf.Node(
            name=bone.name,
            translation=bone.translation,
            rotation=gltf.quat_from_matrix(bone.rotation),
            extras={"joint": True},
        ))
        joint_nodes[ske_mod.canonical(bone.name)] = node
        order.append((index, node))
        if 0 <= bone.parent < index:
            children_of.setdefault(bone.parent, []).append(node)
    for bone_index, node_index in order:
        builder._nodes[node_index].children = children_of.get(bone_index, [])
    roots = [node for (bone_index, node) in order
             if skeleton.bones[bone_index].parent < 0]
    return joint_nodes, roots


def _write_clip_bundle(skeleton: ske_mod.Skeleton,
                       clips: list[tuple[str, list, float]],
                       target: Path, extras: dict) -> int:
    """One clips-only `.glb`: the joint hierarchy plus `clips`, nothing else.

    A clip entry is `(name, frames, period)`, or `(name, frames, period, loop)`
    where the bake must honour a one-shot's own frame layout, or `(..., loop,
    compact)` for a clip written with `add_animation(compact=True)`. Looping
    is the default because every locomotion and stance state in the game
    loops. The clips the bundles have always carried keep their layout; the
    stance transitions, fire and reload are written compact.
    """
    builder = gltf.GlbBuilder()
    joint_nodes, roots = _joint_hierarchy(builder, skeleton)
    written = 0
    for entry in clips:
        name, frames, period = entry[0], entry[1], entry[2]
        loop = entry[3] if len(entry) > 3 else True
        compact = entry[4] if len(entry) > 4 else False
        tracks = timeline_tracks(frames, period, joint_nodes, loop)
        if tracks:
            builder.add_animation(name, tracks, compact=compact)
            written += 1
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(builder.build(roots, extras=extras))
    return written


def generic_state(name: str | None, weapon: str) -> str | None:
    """A per-weapon state's name without its weapon: `Ub_LieK98Sniper` ->
    `Ub_Lie` for the K98Sniper, `_POSE_` and `Ub_CrouchToStand` unchanged.

    The weapon is the suffix `copyState` wrote (case-insensitively, since the
    scripts spell `Ub_FireEndJohnsonLmg` for the `JohnsonLMG`), and the result
    is the `addTransitionItem` state the engine enters by name, which is also
    the name a grip bundle files the clip under.
    """
    if not name or not weapon:
        return name
    if len(name) > len(weapon) and name.lower().endswith(weapon.lower()):
        return name[: len(name) - len(weapon)]
    return name


def state_pose(state: animstates.State) -> str | None:
    """The pose a lower-body state holds the soldier in: `BFSoldier::getPose`
    (lnxded 0x0827ddc0) is `flags & 0x20 ? crouch : flags & 0x40 ? lie`, the
    `c_AsmIsCrouching` / `c_AsmIsLying` words of the lower machine's current
    state. None for a standing state."""
    flags = {f.lower() for f in state.flags}
    if "c_asmiscrouching" in flags:
        return "crouch"
    if "c_asmislying" in flags:
        return "prone"
    return None


def generic_target(name: str | None, weapon: str) -> str | None:
    """`generic_state`, and a bolt-cycle state that spells another weapon's
    suffix by its family (`Ub_StandBoltOperateMosinNagant`, the No4's fire
    target, -> `Ub_StandBoltOperate`): the name the grip bundle files the clip
    under."""
    generic = generic_state(name, weapon)
    if not name or generic != name or name.startswith("_"):
        return generic
    lowered = name.lower()
    for family in BOLT_FIRE_STATES:
        base = f"{UPPER_PREFIX}{family}"
        if lowered.startswith(base.lower()):
            return base
    return generic


def action_state(machine: animstates.StateMachine, name: str, weapon: str,
                 ) -> animstates.State | None:
    """The state a weapon plays for the grip's `name` (`Ub_StandReload`...):
    `<name><weapon>`, except that a bolt cycle is whatever the weapon's own
    fire state returns to (`BOLT_FIRE_STATES`)."""
    key = name[len(UPPER_PREFIX):]
    fire_key = BOLT_FIRE_STATES.get(key)
    if fire_key is not None:
        fire = machine.state(f"{UPPER_PREFIX}{fire_key}{weapon}")
        target = (machine.state(fire.return_to)
                  if fire is not None and fire.return_to else None)
        if target is not None and target.name.lower().startswith(name.lower()):
            return target
    return machine.state(f"{name}{weapon}")


def alt_state(machine: animstates.StateMachine, name: str, weapon: str,
              ) -> animstates.State | None:
    """`weapon`'s alternate-fire state for the grip's `name` (`Ub_AltFire`).

    A knife's is a hub with no clip that hands to one of five at random
    (`addRandomTransition`, SW's CommandoKnife): the first of them that has a
    third-person clip stands for the five. One swing where the game rolls
    five is the bake's simplification, as one bundle a grip is.
    """
    state = machine.state(f"{name}{weapon}")
    if state is None or state.clip_3p() is not None:
        return state
    for target in state.random:
        variant = machine.state(target)
        if variant is not None and variant.clip_3p() is not None:
            return variant
    return state


def idle_generic(name: str, weapon: str) -> str:
    """An idle state's name without its weapon, which sits before the
    number: `Ub_IdleThompson1` -> `Ub_Idle1`, `Lb_StandRelax` unchanged."""
    if weapon:
        m = re.fullmatch(rf"(.*?){re.escape(weapon)}(\d*)", name, re.IGNORECASE)
        if m and m.group(1):
            return m.group(1) + m.group(2)
    return name


def state_meta(state: animstates.State, weapon: str = "") -> dict:
    """What a renderer needs to play one state the engine's way: its rate
    (`speed`, cycles per second, negative backwards), whether it loops, its
    morph factor (the weight ramp in per second on entry, ledger ANIM-4), the
    state it hands over to when a one-shot finishes (`then`, the
    `addTransitionWhenDone` / `returnToState` target without the weapon), and
    for a lower-body state the pose its flags hold the soldier in (`pose`)."""
    ref = state.clip_3p()
    meta: dict = {"state": state.name}
    if ref is not None:
        meta.update(clip=ref.path, speed=ref.speed, loop=ref.loops)
    meta["morph"] = state.morph_factor
    then = generic_target(state.return_to, weapon)
    if then:
        meta["then"] = then
    if state.idles:
        # `addIdle`, by the names the bundles file them under: the timer's
        # draw is over all of them, clip or no clip (ANIM-6).
        meta["idles"] = [idle_generic(name, weapon) for name in state.idles]
    if state.name.lower().startswith("lb_"):
        pose = state_pose(state)
        if pose:
            meta["pose"] = pose
    return meta


def export_gait_clips(machine: animstates.StateMachine, meshes: ArchivePool,
                      skeleton: ske_mod.Skeleton, weapons: list[str],
                      out: Path) -> dict:
    """Write the shared gait clip files once for a whole extraction run.

    Neither half of a gait varies per pose, so baking them into every pose
    file duplicates them 224-fold:

    * the **lower** body is weapon- and soldier-independent — `Lb_RunForward`
      takes no weapon and every vanilla soldier declares the same
      `UsSoldier.ske` — so all four lower clips ship once, in
      `gaits/lower.gait.glb`;
    * the **upper** body is soldier-independent and depends only on the
      weapon's grip, so `gaits/<Grip>.gait.glb` holds that grip's four upper
      clips, 23 files for vanilla's 28 weapons.

    A pose file then names its two companion files in `extras.gaitAssets` and the
    viewer retargets the clips onto its own skeleton by bone name.

    Beside the gaits the same two files carry the rest of what a
    third-person soldier plays: the stance transitions in the lower bundle
    (`STANCE_TRANSITIONS` and `LOWER_ACTIONS`, by engine state name) and each grip's torso halves
    of them plus its fire and reload (`UPPER_ACTIONS`, as `Ub_<family>`).
    Every bundle's `extras.states` describes each clip it holds (`state_meta`),
    and `gaits.json` `stateMachine` the clipless upper transitions and the
    weapons whose rate differs from their grip's bake.
    """
    manifest: dict = {"lower": None, "grips": {}, "weaponGrip": {}, "errors": {}}
    machine_meta: dict = {"clipless": {}, "weaponSpeeds": {},
                          "weaponThen": {}, "absent": {},
                          "firstPersonSpeeds": {}}
    root = out / GAIT_ASSET_DIR

    # -- the weapon-independent lower half, once ---------------------------- #
    lower_clips: list[tuple] = []
    lower_meta: dict[str, dict] = {}
    lower_states: dict[str, dict] = {}
    for key, lower_state, _family in SHARED_TIMELINES:
        state = lower_state_of(machine, lower_state)
        ref = state.clip_3p() if state else None
        if ref is None:
            manifest["errors"][key] = f"state machine has no {lower_state} clip"
            continue
        animation = read_clip(meshes, ref.path)
        if animation is None:
            manifest["errors"][key] = f"lower clip unreadable: {ref.path}"
            continue
        frames, period = clip_timeline(animation, ref.speed, skeleton, ref.loops)
        lower_clips.append((f"{key}.lower", frames, period, ref.loops))
        lower_meta[key] = {"state": state.name, "clip": ref.path,
                           "speed": ref.speed, "frames": animation.frames,
                           "period": round(period, 4), "loop": ref.loops}
        lower_states[f"{key}.lower"] = {
            **state_meta(state), "frames": animation.frames,
            "period": round(period, 4)}
    moves, _meta, absent, errors = _bake_named_states(
        machine, meshes, skeleton, STANCE_TRANSITIONS + LOWER_ACTIONS)
    lower_clips.extend((*move, True) for move in moves)
    for name, _frames, period, _loop in moves:
        state = machine.state(name)
        lower_states[name] = {**state_meta(state),
                              "frames": _meta[name]["frames"],
                              "period": round(period, 4)}
    for name, why in {**absent, **errors}.items():
        manifest["errors"][name] = why
    if lower_clips:
        _write_clip_bundle(
            skeleton, lower_clips,
            root / f"{GAIT_LOWER_ASSET}.gait.glb",
            {"gaitHalf": "lower", "gaits": lower_meta,
             "states": lower_states, "skeleton": skeleton.source})
        manifest["lower"] = f"{GAIT_ASSET_DIR}/{GAIT_LOWER_ASSET}.gait.glb"

    # The torso transitions with nothing to bake still say what comes next.
    for name in UPPER_CLIPLESS:
        state = machine.state(name)
        if state is None:
            continue
        entry = state_meta(state)
        ref = state.clip_3p()
        if ref is not None:
            # Declared, and absent from every archive (`Ub_StandToLie`).
            entry["absent"] = (
                "clip absent from the archives" if meshes.find(ref.path) is None
                else "clip present but unparseable")
        machine_meta["clipless"][name] = entry

    # -- one upper bundle per grip ------------------------------------------ #
    by_grip: dict[str, list[str]] = {}
    for weapon in weapons:
        grip = gait_grip(machine, weapon)
        if grip is None:
            manifest["errors"][weapon] = "no 3P gait state"
            continue
        manifest["weaponGrip"][weapon] = grip
        by_grip.setdefault(grip, []).append(weapon)

    for grip, sharing in sorted(by_grip.items()):
        representative = sharing[0]
        clips: list[tuple] = []
        meta: dict[str, dict] = {}
        states: dict[str, dict] = {}
        for key, _lower_state, family in SHARED_TIMELINES:
            ref = machine.clip_3p(f"{UPPER_PREFIX}{family}", representative)
            kept = machine.state(f"{UPPER_PREFIX}{family}{representative}") is not None
            if ref is None and not (kept and key in STILL_HOLDS):
                continue
            animation = read_clip(meshes, ref.path) if ref is not None else None
            held = None
            if animation is None and key in STILL_HOLDS:
                held = still_hold(machine, meshes, representative, key)
            if animation is None and held is None:
                manifest["errors"][f"{grip}/{key}"] = (
                    f"upper clip unreadable: {ref.path}")
                continue
            if held is not None:
                # A still torso whose file the install lacks (STILL_HOLDS).
                ref, animation = held
                frames, _ = clip_timeline(animation, ref.speed, skeleton, ref.loops)
                frames, period = frames[:1], 1.0
                manifest.setdefault("held", {})[f"{grip}/{key}"] = (
                    f"{ref.path} frame 0")
                clips.append((f"{key}.upper", frames, period, True))
                meta[key] = {"clip": ref.path, "speed": 0, "frames": 1,
                             "period": period, "loop": True, "held": True}
                states[f"{key}.upper"] = {
                    **state_meta(machine.state(f"{UPPER_PREFIX}{family}{representative}"),
                                 representative),
                    "frames": 1, "period": period}
                continue
            frames, period = clip_timeline(animation, ref.speed, skeleton, ref.loops)
            clips.append((f"{key}.upper", frames, period, ref.loops))
            meta[key] = {"clip": ref.path, "speed": ref.speed,
                         "frames": animation.frames,
                         "period": round(period, 4), "loop": ref.loops}
            states[f"{key}.upper"] = {
                **state_meta(machine.state(f"{UPPER_PREFIX}{family}{representative}"),
                             representative),
                "frames": animation.frames, "period": round(period, 4)}
        missing: list[str] = []
        for family in UPPER_ACTIONS:
            name = f"{UPPER_PREFIX}{family}"
            state = action_state(machine, name, representative)
            ref = state.clip_3p() if state else None
            if ref is None:
                continue                  # no such state for this grip (a knife's Fire)
            animation = read_clip(meshes, ref.path)
            if animation is None:
                # Declared by `copyToAllWeapons` and never drawn: nobody
                # reloads binoculars. Data, not a bug; listed, not raised.
                missing.append(name)
                continue
            if not ref.speed:
                # A rate of 0: the phase never advances (ANIM-1), so the
                # one-shot never ends. 203 Hill's `Handheld_Flag_Japan` fires
                # `3PFireExpPack` at 0. Data; listed, not baked or raised.
                manifest["errors"][f"{representative}/{name}"] = (
                    f"rate 0, never advances: {ref.path}")
                continue
            frames, period = clip_timeline(animation, ref.speed, skeleton, ref.loops)
            clips.append((name, frames, period, ref.loops, True))
            states[name] = {**state_meta(state, representative),
                            "frames": animation.frames,
                            "period": round(period, 4)}
            # A weapon sharing the grip whose own state plays the same clip at
            # another rate: the renderer scales the one bake to it.
            for weapon in sharing[1:]:
                other = action_state(machine, name, weapon)
                other_ref = other.clip_3p() if other else None
                if other_ref is None:
                    continue
                if other_ref.path.lower() != ref.path.lower():
                    manifest["errors"][f"{weapon}/{name}"] = (
                        f"plays {other_ref.path}, not the grip's {ref.path}")
                    continue
                if other_ref.speed != ref.speed:
                    machine_meta["weaponSpeeds"].setdefault(weapon, {})[name] = (
                        other_ref.speed)
        # The idle fidgets (`IDLE_ACTIONS`), from the first weapon of the
        # grip whose state has a third-person clip; `weapons` lists who of
        # the grip may play it, as for a stab.
        for family in IDLE_ACTIONS:
            for n in range(1, IDLE_COUNT + 1):
                name = f"{UPPER_PREFIX}{family}{n}"
                baked = None
                holders = []
                for weapon in sharing:
                    state = machine.state(f"{UPPER_PREFIX}{family}{weapon}{n}")
                    ref = state.clip_3p() if state else None
                    if ref is None or not ref.speed:
                        continue
                    if baked is None:
                        animation = read_clip(meshes, ref.path)
                        if animation is None:
                            continue
                        frames, period = clip_timeline(animation, ref.speed,
                                                       skeleton, ref.loops)
                        clips.append((name, frames, period, ref.loops, True))
                        states[name] = {**state_meta(state, weapon),
                                        "frames": animation.frames,
                                        "period": round(period, 4)}
                        baked = ref
                    elif ref.path.lower() != baked.path.lower():
                        continue
                    elif ref.speed != baked.speed:
                        machine_meta["weaponSpeeds"].setdefault(weapon, {})[name] = ref.speed
                    holders.append(weapon)
                if holders:
                    states[name]["weapons"] = sorted(holders)
        for family in ALT_ACTIONS + SWING_ACTIONS:
            name = f"{UPPER_PREFIX}{family}"
            swing = family in SWING_ACTIONS
            if swing and name in states:
                continue                  # a gun's fire, baked above
            baked = None
            holders: list[str] = []
            # A weapon of the grip whose swing is another clip than the first
            # one's (`SWING_VARIANT_SEP`): FHSW's `scoldID7` stands on the Axe's
            # grip for its aim and swings the Allied knife. Each distinct clip
            # is baked once under `<name>~<n>`, with the weapons that play it.
            variants: dict[str, tuple[str, animstates.ClipRef, list[str]]] = {}
            for weapon in sharing:
                if swing:
                    hub = machine.state(f"{name}{weapon}")
                    if hub is None or not hub.random:
                        continue
                state = alt_state(machine, name, weapon)
                ref = state.clip_3p() if state else None
                if ref is None:
                    continue
                if baked is None:
                    animation = read_clip(meshes, ref.path)
                    if animation is None:
                        manifest["errors"][f"{weapon}/{name}"] = (
                            f"alternate fire clip unreadable: {ref.path}")
                        continue
                    frames, period = clip_timeline(animation, ref.speed, skeleton,
                                                   ref.loops)
                    clips.append((name, frames, period, ref.loops, True))
                    states[name] = {**state_meta(state, weapon),
                                    "frames": animation.frames,
                                    "period": round(period, 4)}
                    baked = ref
                elif ref.path.lower() != baked.path.lower():
                    key = ref.path.lower()
                    if key not in variants:
                        animation = read_clip(meshes, ref.path)
                        if animation is None:
                            manifest["errors"][f"{weapon}/{name}"] = (
                                f"alternate fire clip unreadable: {ref.path}")
                            continue
                        variant = f"{name}{SWING_VARIANT_SEP}{len(variants) + 2}"
                        frames, period = clip_timeline(animation, ref.speed, skeleton,
                                                       ref.loops)
                        clips.append((variant, frames, period, ref.loops, True))
                        states[variant] = {**state_meta(state, weapon),
                                           "frames": animation.frames,
                                           "period": round(period, 4)}
                        variants[key] = (variant, ref, [])
                    variant, variant_ref, variant_holders = variants[key]
                    if ref.speed != variant_ref.speed:
                        machine_meta["weaponSpeeds"].setdefault(weapon, {})[variant] = ref.speed
                    variant_holders.append(weapon)
                    continue
                elif ref.speed != baked.speed:
                    machine_meta["weaponSpeeds"].setdefault(weapon, {})[name] = ref.speed
                holders.append(weapon)
            if holders:
                states[name]["weapons"] = sorted(holders)
            for variant, _ref, variant_holders in variants.values():
                states[variant]["weapons"] = sorted(variant_holders)
            # Every swing the hub rolls, under `<name>_Swing<n>` (n the target
            # state's trailing digits), so a replay can draw the one the
            # server played. Weapons whose target of the same name plays
            # another clip get `~<k>` variants on top, as above.
            rolled: dict[tuple[int, str], dict[str, tuple[animstates.State, animstates.ClipRef, list[str]]]] = {}
            for weapon in sharing:
                hub = machine.state(f"{name}{weapon}")
                if hub is None or not hub.random or hub.clip_3p() is not None:
                    continue
                for target in hub.random:
                    tstate = machine.state(target)
                    tref = tstate.clip_3p() if tstate else None
                    digits = re.search(r"(\d+)$", target)
                    if tref is None or digits is None:
                        continue
                    group = rolled.setdefault((int(digits.group(1)), tstate.name.lower()), {})
                    entry = group.setdefault(tref.path.lower(), (tstate, tref, []))
                    entry[2].append(weapon)
            for (number, _state_name), group in sorted(rolled.items()):
                for index, (tstate, tref, who) in enumerate(group.values()):
                    animation = read_clip(meshes, tref.path)
                    if animation is None:
                        manifest["errors"][f"{who[0]}/{name}_Swing{number}"] = (
                            f"swing clip unreadable: {tref.path}")
                        continue
                    key = f"{name}_Swing{number}"
                    if index:
                        key += f"{SWING_VARIANT_SEP}{index + 1}"
                    frames, period = clip_timeline(animation, tref.speed, skeleton,
                                                   tref.loops)
                    clips.append((key, frames, period, tref.loops, True))
                    states[key] = {**state_meta(tstate, who[0]),
                                   "frames": animation.frames,
                                   "period": round(period, 4),
                                   "weapons": sorted(who)}
        # A weapon sharing the grip whose own state hands over to something
        # else than the grip's bake does: the PTRD's fire returns to the pose
        # where the Enfield's goes on to the bolt, and a rifle grenade's goes
        # to its delayed fire. The renderer reads `then` from here first.
        for weapon in sharing[1:]:
            for name, meta_state in states.items():
                if not (name.startswith(UPPER_PREFIX) and "then" in meta_state):
                    continue
                own = machine.state(f"{name}{weapon}")
                if own is None or not own.return_to:
                    continue
                then = generic_target(own.return_to, weapon)
                if then and then != meta_state["then"]:
                    machine_meta["weaponThen"].setdefault(weapon, {})[name] = then
        # The rate each weapon's own state runs a one-shot at in first person
        # (`firstPersonSpeeds`), where it is not the rate the renderer plays
        # the clip at for everyone else: a client recording's own player is
        # in first person, and his machine runs on it (`first_person_rate`).
        for weapon in sharing:
            third_rates = machine_meta["weaponSpeeds"].get(weapon, {})
            for name, meta_state in states.items():
                rate = first_person_rate(machine, name, weapon, meta_state)
                if rate is None:
                    continue
                third = third_rates.get(name, meta_state.get("speed"))
                if third is not None and abs(abs(third) - rate) < 1e-6:
                    continue
                machine_meta["firstPersonSpeeds"].setdefault(weapon, {})[name] = rate
        if missing:
            machine_meta["absent"][grip] = missing
        if not clips:
            continue
        _write_clip_bundle(
            skeleton, clips, root / f"{grip}.gait.glb",
            {"gaitHalf": "upper", "grip": grip, "weapons": sorted(sharing),
             "gaits": meta, "states": states, "skeleton": skeleton.source})
        manifest["grips"][grip] = f"{GAIT_ASSET_DIR}/{grip}.gait.glb"

    machine_meta["firstPersonOnly"] = first_person_only(machine)
    manifest["stateMachine"] = machine_meta
    write_gaits_manifest(out, manifest)
    return manifest


def first_person_rate(machine: animstates.StateMachine, name: str, weapon: str,
                      meta: dict) -> float | None:
    """The rate, cycles a second, at which `weapon`'s own state for the grip
    bundle's one-shot `name` runs in first person, or None.

    A state carries a third-person and a first-person clip, each with its own
    rate (`set3pAnimationSpeed` / `set1pAnimationSpeed`, ledger ANIM-3), and
    `updateState` advances its phase by the rate of the clip the soldier's
    view plays (ANIM-1). A client's own soldier is in first person, so the
    states its recorder writes for him run at the first-person rates: over 48
    bfstats.io recordings his one-shots ended at the first-person period 2,723
    times and at the third-person one 848 (mostly draws cut short), everyone
    else's at the third-person one 38,052 times and the first-person one 691.
    His Panzerschreck reload lasts 1 / 0.18 = 5.6 s where another man's lasts
    1 / 0.35 = 2.9 s, his Thompson's draw 1.0 s against 0.62 s.

    Only a one-shot whose first-person clip is a one-shot too: a looping
    first-person clip (the jumps' `1pRun<W>.baf`) does not end the state, and
    a state without one (the stance transitions' torsos, the flinches) is not
    timed by it. The recordings agree: his flinches run the third-person clip
    out, and his stance changes skip their torso's transition.
    """
    if not name.startswith(UPPER_PREFIX) or meta.get("loop"):
        return None
    if "weapons" in meta and weapon not in meta["weapons"]:
        return None
    base = name.split(SWING_VARIANT_SEP)[0]
    family = base[len(UPPER_PREFIX):]
    state = None
    swing = re.fullmatch(r"(Ub_\w+?)_Swing(\d+)", base)
    idle = re.fullmatch(rf"Ub_({'|'.join(IDLE_ACTIONS)})(\d+)", base)
    if swing:
        hub = machine.state(f"{swing.group(1)}{weapon}")
        for target in (hub.random if hub else []):
            digits = re.search(r"(\d+)$", target)
            if digits and digits.group(1) == swing.group(2):
                state = machine.state(target)
                break
    elif family in UPPER_ACTIONS:
        state = action_state(machine, base, weapon)
    elif family in ALT_ACTIONS + SWING_ACTIONS:
        state = alt_state(machine, base, weapon)
    elif idle:
        state = machine.state(f"{UPPER_PREFIX}{idle.group(1)}{weapon}{idle.group(2)}")
    ref = state.clip_1p() if state is not None else None
    if ref is None or ref.loops or not ref.speed:
        return None
    return round(abs(ref.speed), 4)


def first_person_only(machine: animstates.StateMachine) -> list[str]:
    """The torso states the install gives a first-person clip and no
    third-person one, by engine state name. Seen from outside, the soldier holds
    his stance's own upper half through them, so a replay audit excuses a
    recorded one drawn as that: Secret Weapons' throwing knives draw the next
    knife (`Ub_StandReloadCommandoKnife`, `1PReloadCommandoKnife.baf` only),
    the Johnson reloads lying down, the Axis knife's numbered swings."""
    return sorted((state.name for state in machine.states.values()
                   if state.name.lower().startswith(UPPER_PREFIX.lower())
                   and state.clips and state.clip_3p() is None),
                  key=str.lower)


def write_gaits_manifest(out: Path, changed: dict) -> dict:
    """Merge `changed` into `gaits/gaits.json` rather than overwriting it.

    A targeted re-run must not delete what it did not produce. `models.json`
    learned this the hard way: a subset `extract_models.py` run rewrote the
    browse manifest to only the templates it touched and every other entry, and
    every thumbnail, vanished from the live site. The parachute and canopy pass
    (`--parachute`) is exactly such a subset run — it knows nothing about the 23
    grips — so the dict-valued keys are merged key by key, all the way down
    (`stateMachine.weaponSpeeds` from a one-weapon run must not drop the
    others'), and every scalar key the caller did not supply is kept.
    """
    root = out / GAIT_ASSET_DIR
    root.mkdir(parents=True, exist_ok=True)
    target = root / "gaits.json"
    merged: dict = {}
    if target.exists():
        try:
            previous = json.loads(target.read_text())
        except (OSError, json.JSONDecodeError):
            previous = {}
        if isinstance(previous, dict):
            merged = previous

    def merge(into: dict, update: dict) -> dict:
        for key, value in update.items():
            if isinstance(value, dict) and isinstance(into.get(key), dict):
                into[key] = merge(dict(into[key]), value)
            else:
                into[key] = value
        return into

    merged = merge(merged, changed)
    # Sorted keys, so the file's bytes depend only on its content: a tree
    # grown level by level (`--delta` reuses poses, so a later run merges new
    # grips into this file) must equal one written by a single full run.
    target.write_text(json.dumps(merged, indent=2, sort_keys=True))
    return merged


def _bake_named_states(machine: animstates.StateMachine, meshes: ArchivePool,
                       skeleton: ske_mod.Skeleton, names: tuple[str, ...],
                       ) -> tuple[list, dict, dict, dict]:
    """Bake each named body state's 3P clip as one timeline under its own name.

    Returns `(clips, meta, absent, errors)`. Absences are reported apart from
    unparseable files, because they mean opposite things: a state the scripts
    never declare is data, a clip that will not read is a bug.
    """
    clips: list[tuple[str, list, float, bool]] = []
    meta: dict[str, dict] = {}
    absent: dict[str, str] = {}
    errors: dict[str, str] = {}
    for name in names:
        state = machine.state(name)
        ref = state.clip_3p() if state else None
        if ref is None:
            absent[name] = ("no such animation state"
                            if state is None else "state declares no 3P clip")
            continue
        animation = read_clip(meshes, ref.path)
        if animation is None:
            errors[name] = (
                f"clip {'absent from the archives' if meshes.find(ref.path) is None else 'present but unparseable'}"
                f": {ref.path}")
            continue
        frames, period = clip_timeline(animation, ref.speed, skeleton, ref.loops)
        clips.append((name, frames, period, ref.loops))
        meta[name] = {"clip": ref.path, "speed": ref.speed,
                      "frames": animation.frames, "period": round(period, 4),
                      "loop": ref.loops, "returnTo": state.return_to,
                      "morphFactor": state.morph_factor}
    return clips, meta, absent, errors


def export_parachute_clips(machine: animstates.StateMachine,
                           meshes: ArchivePool, skeleton: ske_mod.Skeleton,
                           out: Path) -> dict:
    """`gaits/parachute.gait.glb`: the canopy body states, one clip each.

    Every clip is named after the engine state that declares it, so
    `viewer/parachute.js`'s `PARA_CLIPS` — which already carries the state
    names, and already knows the glide's upper half is `Ub_StandAim` — plays
    them with no translation table in between.

    The states are weapon-independent (`animations/3P_NoWeapon/`, no `<Weapon>`
    suffix), so this bundle ships once for the whole game. Absences are
    reported apart from unparseable files, the way the viewmodel exporter
    reports them, because they mean opposite things: `Ub_ParachuteIdle` is
    absent because the engine hands the torso back to `Ub_StandAim` when the
    canopy finishes opening, not because anything is broken.
    """
    clips, meta, absent, errors = _bake_named_states(
        machine, meshes, skeleton, PARACHUTE_STATES)
    result: dict = {"clips": meta, "absent": absent, "errors": errors,
                    "asset": None}
    if not clips:
        return result
    _write_clip_bundle(
        skeleton, clips, out / GAIT_ASSET_DIR / f"{PARACHUTE_ASSET}.gait.glb",
        {"parachute": meta, "absent": absent, "skeleton": skeleton.source,
         # The glide's torso. Not a viewer choice: `Ub_ParachuteOpen` declares
         # `addTransitionWhenDone Ub_StandAim`.
         "glideUpper": "stand.upper"})
    result["asset"] = f"{GAIT_ASSET_DIR}/{PARACHUTE_ASSET}.gait.glb"
    return result


def export_swim_clips(machine: animstates.StateMachine, meshes: ArchivePool,
                      skeleton: ske_mod.Skeleton, out: Path) -> dict:
    """`gaits/swim.gait.glb`: the twelve swim body states, one clip each.

    Same shape as `export_parachute_clips`, and for the same reasons: the clips
    are weapon- and soldier-independent, they are named after the engine state
    that declares them so `viewer/swim.js`'s `SWIM_CLIPS` is the only table, and
    absences are reported apart from unparseable files because they mean
    opposite things.

    One detail the entry and exit share and nothing else in the tree does: they
    are the **same clip**, `3PSwimStartLower.baf`, played forwards at 2.6 and
    backwards at -3.2. `clip_timeline` already reverses a negative-speed clip
    (frame 0 stays the cycle start), so the exit is baked as its own timeline
    rather than left for a renderer to run an action in reverse.

    The speeds are the state machine's finished ones, which for the entry are NOT
    what `AnimationStatesSwim.con` writes: `animations/3pAnimationsTweaking.con`
    re-declares `set3pAnimationSpeed Lb_StartSwim 2.60` over the file's 3.6.
    Reading the machine rather than the file is what picks that up.
    """
    clips, meta, absent, errors = _bake_named_states(
        machine, meshes, skeleton, SWIM_STATES)
    result: dict = {"clips": meta, "absent": absent, "errors": errors,
                    "asset": None}
    if not clips:
        return result
    _write_clip_bundle(
        skeleton, clips, out / GAIT_ASSET_DIR / f"{SWIM_ASSET}.gait.glb",
        {"swim": meta, "absent": absent, "skeleton": skeleton.source,
         # Read off the state file, not chosen: every lower swim state declares
         # `setFlag c_AsmHideWeapon`, and `BFSoldier::enableItem` obeys it.
         "hidesWeapon": True})
    result["asset"] = f"{GAIT_ASSET_DIR}/{SWIM_ASSET}.gait.glb"
    return result


def write_swim_assets(machine: animstates.StateMachine, meshes: ArchivePool,
                      library: con_mod.ObjectLibrary, soldiers: list[str],
                      out: Path) -> dict:
    """The swim bundle, merged into `gaits/gaits.json` rather than overwriting it.

    One key, `swim`, so a targeted run of this alone leaves the 23 grip bundles,
    the lower bundle and the parachute's three keys exactly as they were — the
    `models.json` lesson, applied the same way `write_parachute_assets` applies
    it.
    """
    skeleton = None
    for soldier in soldiers:
        template = library.object(soldier)
        if template is None or not template.skeleton:
            continue
        skeleton = read_skeleton(meshes, template.skeleton)
        if skeleton is not None:
            break
    if skeleton is None:
        return {"body": None}
    body = export_swim_clips(machine, meshes, skeleton, out)
    write_gaits_manifest(out, {"swim": body["asset"]})
    return {"body": body}


def export_die_clips(machine: animstates.StateMachine, meshes: ArchivePool,
                     skeleton: ske_mod.Skeleton, out: Path) -> dict:
    """`gaits/die.gait.glb`: the death body states, one clip each.

    Named after the engine states (`DIE_STATES`), so `viewer/soldier-death.js`
    is the only table. None of them loops: the stand, crouch, lie, head, slow
    and by-vehicle states write `0` as `addAnimation`'s third word and the
    in-vehicle and hit-ground ones `c_AsmPlayOnce`, and neither names a state
    to go to, so the corpse holds the last frame until the body is removed
    (`timeToLiveAfterDeath`).
    """
    clips, meta, absent, errors = _bake_named_states(
        machine, meshes, skeleton, DIE_STATES)
    result: dict = {"clips": meta, "absent": absent, "errors": errors,
                    "asset": None}
    if not clips:
        return result
    _write_clip_bundle(
        skeleton, clips, out / GAIT_ASSET_DIR / f"{DIE_ASSET}.gait.glb",
        {"die": meta, "absent": absent, "skeleton": skeleton.source,
         # Read off the state file: every lower death state declares
         # `setFlag c_AsmHideWeapon`.
         "hidesWeapon": True})
    result["asset"] = f"{GAIT_ASSET_DIR}/{DIE_ASSET}.gait.glb"
    return result


def write_die_assets(machine: animstates.StateMachine, meshes: ArchivePool,
                     library: con_mod.ObjectLibrary, soldiers: list[str],
                     out: Path) -> dict:
    """The death bundle, merged into `gaits/gaits.json` under one key, `die`,
    the way `write_swim_assets` merges `swim`."""
    skeleton = None
    for soldier in soldiers:
        template = library.object(soldier)
        if template is None or not template.skeleton:
            continue
        skeleton = read_skeleton(meshes, template.skeleton)
        if skeleton is not None:
            break
    if skeleton is None:
        return {"body": None}
    body = export_die_clips(machine, meshes, skeleton, out)
    changed: dict = {"die": body["asset"]}
    # The soldier body's hit capsules and its corpse time, off the first
    # soldier template that declares them (every installed mod declares the
    # same eight in `CommonSoldierData.inc`). `viewer/skeleton-hit.js` tests
    # rounds against the capsules; `soldier-death.js` keeps the corpse.
    for soldier in soldiers:
        template = library.object(soldier)
        if template is not None and template.collision_bones:
            changed["soldierBody"] = {
                "template": template.name,
                "collisionBones": template.collision_bones,
                **soldier_template_values(template),
                # Each soldier's own numbers, by template: every installed
                # mod shares one `CommonSoldierData.inc` among its soldiers,
                # but the engine reads them off the template, so a mod's
                # soldier that re-registers one gets his own.
                "templates": {
                    t.name: soldier_template_values(t)
                    for t in (library.object(s) for s in soldiers)
                    if t is not None and soldier_template_values(t)
                },
            }
            # The `Soldier.*` console globals the soldier includes write
            # (bf1918's `CommonSoldierData.inc`: its own speed tables, walk
            # factor and bob, ledger PHY-40..PHY-43): engine-wide, not the
            # template's, resolved over the engine's defaults. Absent when
            # the tree writes none (vanilla), so the page keeps its own.
            movement = con_mod.resolved_soldier_globals(library.soldier_globals)
            if movement:
                changed["soldierBody"]["movement"] = movement
            break
    write_gaits_manifest(out, changed)
    return {"body": body, "soldierBody": changed.get("soldierBody")}


#: The soldier template's own scalars the viewer reads, console word ->
#: `ObjectTemplate` field: the corpse time (`soldier-death.js`), the blast's
#: push on his Armor (`knockback.js`, ledger KNOCK-4/KNOCK-7) and the medic
#: bag's and the wrench's parameters (`kit-loadout.js` `healingPack`,
#: `BFSoldier::useMedPack` / `useRepairPack`, supply-depots.md section 6).
SOLDIER_TEMPLATE_VALUES = {
    "timeToLiveAfterDeath": "time_to_live_after_death",
    "explosionForceMod": "explosion_force_mod",
    "explosionForceMax": "explosion_force_max",
    "healDistance": "heal_distance",
    "healFactor": "heal_factor",
    "selfHealFactor": "self_heal_factor",
    "repairDistance": "repair_distance",
    "repairFactor": "repair_factor",
}


def soldier_template_values(template: con_mod.ObjectTemplate) -> dict:
    """The `SOLDIER_TEMPLATE_VALUES` a soldier template declares; an
    undeclared word is left out, so the viewer keeps its own stand-in."""
    return {key: getattr(template, field)
            for key, field in SOLDIER_TEMPLATE_VALUES.items()
            if getattr(template, field, None) is not None}


def export_explosion_clips(machine: animstates.StateMachine,
                           meshes: ArchivePool, skeleton: ske_mod.Skeleton,
                           out: Path) -> dict:
    """`gaits/explosion.gait.glb`: the twenty explosion body states.

    Same shape as the swim and death bundles: one clip per state, named after
    the state (`EXPLOSION_STATES`), so `viewer/knockback.js` is the only
    table. Each state's meta also carries its `flags` as the script declares
    them: every lower state `c_AsmHideWeapon` and `c_AsmLockFreeLook`, which
    is how a renderer knows the weapon is stowed through the whole of it
    without being told (`hidesWeapon` sums it up for the bundle, as the swim
    and death bundles have it).
    """
    clips, meta, absent, errors = _bake_named_states(
        machine, meshes, skeleton, EXPLOSION_STATES)
    for name, entry in meta.items():
        entry["flags"] = list(machine.state(name).flags)
    result: dict = {"clips": meta, "absent": absent, "errors": errors,
                    "asset": None}
    if not clips:
        return result
    lower = [entry for name, entry in meta.items() if name.startswith("Lb_")]
    hides = bool(lower) and all(
        "c_asmhideweapon" in {flag.lower() for flag in entry["flags"]}
        for entry in lower)
    _write_clip_bundle(
        skeleton, clips, out / GAIT_ASSET_DIR / f"{EXPLOSION_ASSET}.gait.glb",
        {"explosion": meta, "absent": absent, "skeleton": skeleton.source,
         "hidesWeapon": hides})
    result["asset"] = f"{GAIT_ASSET_DIR}/{EXPLOSION_ASSET}.gait.glb"
    return result


def write_explosion_assets(machine: animstates.StateMachine,
                           meshes: ArchivePool,
                           library: con_mod.ObjectLibrary,
                           soldiers: list[str], out: Path) -> dict:
    """The explosion bundle, merged into `gaits/gaits.json` under one key,
    `explosion`, the way `write_swim_assets` merges `swim`."""
    skeleton = None
    for soldier in soldiers:
        template = library.object(soldier)
        if template is None or not template.skeleton:
            continue
        skeleton = read_skeleton(meshes, template.skeleton)
        if skeleton is not None:
            break
    if skeleton is None:
        return {"body": None}
    body = export_explosion_clips(machine, meshes, skeleton, out)
    write_gaits_manifest(out, {"explosion": body["asset"]})
    return {"body": body}


def export_climb_clips(machine: animstates.StateMachine,
                       meshes: ArchivePool, skeleton: ske_mod.Skeleton,
                       out: Path) -> dict:
    """`gaits/climb.gait.glb`: the ladder's body states (`CLIMB_STATES`).

    The explosion bundle's shape: one clip per state, named after it, each
    state's `flags` as the script declares them, and `hidesWeapon` when
    every lower state stows the weapon (all nine do in vanilla). The
    renderer holds a climber's two halves in the states by name
    (`viewer/replay-bodies.js` `heldState`, `SoldierActions.followHeld`).
    """
    clips, meta, absent, errors = _bake_named_states(
        machine, meshes, skeleton, CLIMB_STATES)
    for name, entry in meta.items():
        entry["flags"] = list(machine.state(name).flags)
    result: dict = {"clips": meta, "absent": absent, "errors": errors,
                    "asset": None}
    if not clips:
        return result
    lower = [entry for name, entry in meta.items() if name.startswith("Lb_")]
    hides = bool(lower) and all(
        "c_asmhideweapon" in {flag.lower() for flag in entry["flags"]}
        for entry in lower)
    _write_clip_bundle(
        skeleton, clips, out / GAIT_ASSET_DIR / f"{CLIMB_ASSET}.gait.glb",
        {"climb": meta, "absent": absent, "skeleton": skeleton.source,
         "hidesWeapon": hides})
    result["asset"] = f"{GAIT_ASSET_DIR}/{CLIMB_ASSET}.gait.glb"
    return result


def write_climb_assets(machine: animstates.StateMachine,
                       meshes: ArchivePool,
                       library: con_mod.ObjectLibrary,
                       soldiers: list[str], out: Path) -> dict:
    """The climb bundle, merged into `gaits/gaits.json` under one key,
    `climb`, the way `write_explosion_assets` merges `explosion`."""
    skeleton = None
    for soldier in soldiers:
        template = library.object(soldier)
        if template is None or not template.skeleton:
            continue
        skeleton = read_skeleton(meshes, template.skeleton)
        if skeleton is not None:
            break
    if skeleton is None:
        return {"body": None}
    body = export_climb_clips(machine, meshes, skeleton, out)
    write_gaits_manifest(out, {"climb": body["asset"]})
    return {"body": body}


def export_hit_clips(machine: animstates.StateMachine, meshes: ArchivePool,
                     skeleton: ske_mod.Skeleton, out: Path) -> dict:
    """`gaits/hit.gait.glb`: the torso's five hit states (`HIT_STATES`), one
    clip each, named after the state so `viewer/soldier-actions.js` `hit` is
    the only table. Same shape as the death bundle; every one is a one-shot
    that returns to the pose, which each state's `returnTo` carries."""
    clips, meta, absent, errors = _bake_named_states(
        machine, meshes, skeleton, HIT_STATES)
    result: dict = {"clips": meta, "absent": absent, "errors": errors,
                    "asset": None}
    if not clips:
        return result
    _write_clip_bundle(
        skeleton, clips, out / GAIT_ASSET_DIR / f"{HIT_ASSET}.gait.glb",
        {"hit": meta, "absent": absent, "skeleton": skeleton.source,
         # An upper-only flinch: the weapon stays in his hands.
         "hidesWeapon": False})
    result["asset"] = f"{GAIT_ASSET_DIR}/{HIT_ASSET}.gait.glb"
    return result


def export_handsign_clips(machine: animstates.StateMachine, meshes: ArchivePool,
                          skeleton: ske_mod.Skeleton, out: Path) -> dict:
    """`gaits/handsign.gait.glb`: the seven hand signs (`HANDSIGN_STATES`),
    one clip each under the state's own name, each over the left arm's 19
    bones. `extras.states` describes them the way a grip bundle's does, and
    `extras.signs` is the engine's order, the index `speakLine` adds to
    `HandSign_Freeze`."""
    clips, meta, absent, errors = _bake_named_states(
        machine, meshes, skeleton, HANDSIGN_STATES)
    result: dict = {"clips": meta, "absent": absent, "errors": errors,
                    "asset": None}
    if not clips:
        return result
    states = {name: {**state_meta(machine.state(name)),
                     "frames": meta[name]["frames"],
                     "period": meta[name]["period"]}
              for name in meta}
    _write_clip_bundle(
        skeleton, clips, out / GAIT_ASSET_DIR / f"{HANDSIGN_ASSET}.gait.glb",
        {"states": states, "signs": [n for n in HANDSIGN_STATES if n in meta],
         "absent": absent, "skeleton": skeleton.source, "hidesWeapon": False})
    result["asset"] = f"{GAIT_ASSET_DIR}/{HANDSIGN_ASSET}.gait.glb"
    return result


def write_handsign_assets(machine: animstates.StateMachine, meshes: ArchivePool,
                          library: con_mod.ObjectLibrary, soldiers: list[str],
                          out: Path) -> dict:
    """The hand-sign bundle, merged into `gaits/gaits.json` under `handsign`."""
    skeleton = None
    for soldier in soldiers:
        template = library.object(soldier)
        if template is None or not template.skeleton:
            continue
        skeleton = read_skeleton(meshes, template.skeleton)
        if skeleton is not None:
            break
    if skeleton is None:
        return {"body": None}
    body = export_handsign_clips(machine, meshes, skeleton, out)
    if body["asset"]:
        write_gaits_manifest(out, {"handsign": body["asset"]})
    return {"body": body}


def write_hit_assets(machine: animstates.StateMachine, meshes: ArchivePool,
                     library: con_mod.ObjectLibrary, soldiers: list[str],
                     out: Path) -> dict:
    """The hit bundle, merged into `gaits/gaits.json` under one key, `hit`,
    the way `write_swim_assets` merges `swim`."""
    skeleton = None
    for soldier in soldiers:
        template = library.object(soldier)
        if template is None or not template.skeleton:
            continue
        skeleton = read_skeleton(meshes, template.skeleton)
        if skeleton is not None:
            break
    if skeleton is None:
        return {"body": None}
    body = export_hit_clips(machine, meshes, skeleton, out)
    write_gaits_manifest(out, {"hit": body["asset"],
                               "triggerShakes": trigger_shakes(machine)})
    return {"body": body}


# The soldier's camera-shake triggers, the third machine of four
# (`BFSoldier +0x31c`): `CameraShakeTriggers` -1 `CstNoShake`, 0
# `CstExplosion`, 1 `CstMachinegun`, 2 `CstHitShake`, 3 `CstDieShake` (the
# enum's names, lnxded `operator<<` 0x0829cf90, strings 0x086d4562..). Each
# picks the state `BFSoldierTemplate::init` looked up by a fixed name into
# `+0x1f4 + 4 * trigger` (`findState` at 0x0827aea7, 0x0827aef7, 0x0827af47
# and 0x0827af97: `BigExplosion`, `FireMachineGunShake`, `HitShake`,
# `DieShake`), and `triggerCameraShake(trigger, 1.0, 0)` (0x0827de20) enters
# it on that machine: `BFSoldier::handleDamage` with 2 on a blow he lives
# through (0x08270a69) and 3 on the killing one (0x08270b8c).
TRIGGER_SHAKES: dict[str, str] = {
    "CstExplosion": "BigExplosion", "CstMachinegun": "FireMachineGunShake",
    "CstHitShake": "HitShake", "CstDieShake": "DieShake",
}


def trigger_shakes(machine: animstates.StateMachine) -> dict:
    """`gaits.json` `triggerShakes`: per trigger, its state and the shake
    blocks the tree's own scripts give it (`State.camera_shake_extras`; vanilla
    `animations/AnimationStatesCameraShakes.con`, `HitShake` a 4.0 degree roll
    at 50 rad/s and a 1.5 degree pitch at 200, fading out at 5.0 a second). A
    state the tree does not declare, or one with no shake, is left out."""
    out: dict = {}
    for trigger, name in TRIGGER_SHAKES.items():
        state = machine.state(name)
        slots = state.camera_shake_extras() if state is not None else None
        if slots:
            out[trigger] = {"state": state.name, "cameraShake": slots}
    return out


def export_canopy(machine: animstates.StateMachine, meshes: ArchivePool,
                  textures: ArchivePool, objects: ArchivePool,
                  library: con_mod.ObjectLibrary, out: Path,
                  max_texture: int = 1024) -> dict:
    """`gaits/parachute.canopy.glb`: the chute itself, with its two clips.

    The `Parachute` template is an `AnimatedBundle` on its own six-bone
    skeleton (`animations/Parachute.ske`, `Bone01`..`Bone06`), which is exactly
    why `assemble.is_foreign_skeleton_part` drops it from every soldier bake —
    walking a soldier's skinned children would otherwise skin 13.5 m of canopy
    to his head. This is that geometry brought back on the skeleton it belongs
    to, with the two states `setIsParachuting` drives it through (PARA-5).

    Unlike the soldier, this skeleton is already Y-up — `Bone06` rests at
    (-0.029, 13.676, 0.0) and the mesh spans y 0 to 13.49 — so the bundle
    carries no pitch node, and `attach` below is the soldier template's own
    `addTemplate Parachute` offset, which every vanilla soldier writes as
    (0, 0.3, 0).
    """
    result: dict = {"asset": None, "clips": {}, "errors": {}}
    template = library.object(CANOPY_TEMPLATE)
    declared = any(
        ref.template.lower() == CANOPY_TEMPLATE.lower()
        for candidate in library.objects.values()
        if candidate.kind.lower() == "bfsoldier"
        for ref in candidate.children)
    empty = (template is not None and not template.skeleton
             and not template.geometry and not template.children)
    if (template is None and not declared) or empty:
        # A mod with no chute to draw: none declared, or (GCMOD) a `Parachute`
        # AnimatedBundle kept by name with no skeleton, geometry or children,
        # which the game draws as nothing. The viewer draws no canopy when
        # `gaits.json` names none.
        result["absent"] = ("Parachute template is empty" if empty else
                            "no soldier declares a Parachute and no template exists")
        # Still reported: the step passes on `absent`, the log says why.
        result["errors"][CANOPY_TEMPLATE] = f"absent: {result['absent']}"
        return result
    if template is None or not template.skeleton:
        result["errors"][CANOPY_TEMPLATE] = "no such template, or no skeleton"
        return result
    skeleton = read_skeleton(meshes, template.skeleton)
    if skeleton is None:
        result["errors"][CANOPY_TEMPLATE] = (
            f"skeleton unreadable: {template.skeleton}")
        return result

    builder = gltf.GlbBuilder()
    assembler = Assembler(meshes, textures, objects, library,
                          max_texture=max_texture, include_collision=False,
                          include_effects=False)
    report = Report(root=CANOPY_TEMPLATE, configuration="canopy", lod=0)
    joint_nodes, joint_roots = _joint_hierarchy(builder, skeleton)
    part_report: dict = {}
    mesh_node = build_skinned_part(builder, assembler, meshes, skeleton,
                                   template, joint_nodes, report, part_report)
    if mesh_node is None:
        result["errors"][CANOPY_TEMPLATE] = "no skinned geometry"
        return result

    for key, state_name in CANOPY_STATES:
        state = machine.state(state_name)
        ref = state.clip_3p() if state else None
        if ref is None:
            result["errors"][key] = f"no {state_name} state with a clip"
            continue
        animation = read_clip(meshes, ref.path)
        if animation is None:
            result["errors"][key] = f"clip unreadable: {ref.path}"
            continue
        frames, period = clip_timeline(animation, ref.speed, skeleton, ref.loops)
        tracks = timeline_tracks(frames, period, joint_nodes, ref.loops)
        if not tracks:
            result["errors"][key] = f"clip animates no bone of {template.skeleton}"
            continue
        builder.add_animation(key, tracks)
        result["clips"][key] = {
            "state": state.name, "clip": ref.path, "speed": ref.speed,
            "frames": animation.frames, "period": round(period, 4),
            "loop": ref.loops, "returnTo": state.return_to}
    if not result["clips"]:
        return result

    # Whichever soldier declares the child: the offset is the same on all of
    # them, and reading it beats writing it down.
    attach = next(
        (list(ref.position) for candidate in library.objects.values()
         if candidate.kind.lower() == "bfsoldier"
         for ref in candidate.children
         if ref.template.lower() == CANOPY_TEMPLATE.lower() and ref.position),
        [0.0, 0.3, 0.0])
    extras = {
        "canopy": CANOPY_TEMPLATE, "skeleton": skeleton.source,
        "attach": attach, "clips": result["clips"],
        "parts": part_report, "texturesMissing": sorted(report.missing_textures),
    }
    target = out / GAIT_ASSET_DIR / f"{CANOPY_ASSET}.glb"
    target.parent.mkdir(parents=True, exist_ok=True)
    # Same three.js bind-matrix rule as the pose files: the skinned mesh node
    # sits at the scene root, never under the joints.
    target.write_bytes(builder.build(joint_roots + [mesh_node], extras=extras))
    result["asset"] = f"{GAIT_ASSET_DIR}/{CANOPY_ASSET}.glb"
    result["attach"] = attach
    result["parts"] = part_report
    result["texturesMissing"] = sorted(report.missing_textures)
    return result


def write_parachute_assets(machine: animstates.StateMachine,
                           meshes: ArchivePool, textures: ArchivePool,
                           objects: ArchivePool,
                           library: con_mod.ObjectLibrary,
                           soldiers: list[str], out: Path,
                           max_texture: int = 1024) -> dict:
    """The parachute half of the shared assets: body clips, then the canopy.

    Both are weapon- and soldier-independent, so this runs once and merges its
    two keys into `gaits/gaits.json` — `write_gaits_manifest`, not an
    overwrite.
    """
    skeleton = None
    for soldier in soldiers:
        template = library.object(soldier)
        if template is None or not template.skeleton:
            continue
        skeleton = read_skeleton(meshes, template.skeleton)
        if skeleton is not None:
            break
    summary: dict = {"body": None, "canopy": None}
    changed: dict = {}
    if skeleton is not None:
        body = export_parachute_clips(machine, meshes, skeleton, out)
        summary["body"] = body
        changed["parachute"] = body["asset"]
    canopy = export_canopy(machine, meshes, textures, objects, library, out,
                           max_texture=max_texture)
    summary["canopy"] = canopy
    changed["canopy"] = canopy["asset"]
    if canopy.get("attach"):
        changed["canopyAttach"] = canopy["attach"]
    write_gaits_manifest(out, changed)
    return summary


def write_shared_gaits(machine: animstates.StateMachine, meshes: ArchivePool,
                       library: con_mod.ObjectLibrary, soldiers: list[str],
                       weapons: list[str], out: Path) -> dict | None:
    """Run `export_gait_clips` once, on the rig the soldiers actually share.

    Every vanilla soldier declares `animations/UsSoldier.ske` (two spellings
    of one file, since Refractor paths are case-insensitive) — 67 identical
    bones — so one joint hierarchy retargets onto all of them. A mod that
    ships two genuinely different rigs would need a bundle per rig; this
    reports the mismatch rather than silently exporting the first one's
    clips for all of them.
    """
    by_skeleton: dict[str, list[str]] = {}
    for soldier in soldiers:
        template = library.object(soldier)
        if template is None or not template.skeleton:
            continue
        by_skeleton.setdefault(template.skeleton.replace("\\", "/").lower(),
                               []).append(soldier)
    if not by_skeleton:
        return None
    skeletons = {
        key: read_skeleton(meshes, library.object(who[0]).skeleton)
        for key, who in by_skeleton.items()}
    signatures = {
        key: tuple((bone.name.lower(), bone.parent) for bone in sk.bones)
        for key, sk in skeletons.items() if sk is not None}
    if len(set(signatures.values())) > 1:
        print("warning: soldiers do not share one skeleton; shared gait clips "
              f"use {next(iter(by_skeleton))}: {sorted(by_skeleton)}",
              file=sys.stderr)
    skeleton = next(sk for sk in skeletons.values() if sk is not None)
    return export_gait_clips(machine, meshes, skeleton, weapons, out)


# -- skinned part assembly -------------------------------------------------- #

def _match_skn_vertices(mesh_positions, skn: skin_mod.Skin) -> list[int]:
    """sm vertex index -> skn vertex index. Positions are byte-identical in
    vanilla; the nearest-vertex fallback covers rounding at dict granularity."""
    index: dict[tuple, int] = {}
    for i, vertex in enumerate(skn.vertices):
        index.setdefault(tuple(round(c, 3) for c in vertex.rest), i)
    out = []
    for position in mesh_positions:
        key = tuple(round(c, 3) for c in position)
        found = index.get(key)
        if found is None:
            found = min(range(len(skn.vertices)),
                        key=lambda i: math.dist(skn.vertices[i].rest, position))
        out.append(found)
    return out


GLTF_INFLUENCES = 4   # one JOINTS_0 / WEIGHTS_0 pair


def pack_influences(joints: list[int], weights: list[float],
                    ) -> tuple[tuple[int, ...], tuple[float, ...]]:
    """One vertex's influences as glTF's four joint and weight slots.

    Up to four pass through in the skin's order, normalised. More than four
    keep the four heaviest, per joint, normalised over what is kept. Taking
    the first four in file order and normalising over all of them left the
    weights summing short of one, which pulls a vertex toward the origin. No
    vanilla skin has more than four; DC Final's US body carries up to 13 a
    vertex, bf1918's bodies 12, GCMOD's Mon Calamari 17.
    """
    if len(joints) > GLTF_INFLUENCES:
        merged: dict[int, float] = {}
        for joint, weight in zip(joints, weights):
            merged[joint] = merged.get(joint, 0.0) + weight
        heaviest = sorted(merged, key=lambda joint: -merged[joint])[:GLTF_INFLUENCES]
        kept = [joint for joint in merged if joint in heaviest]
        joints, weights = kept, [merged[joint] for joint in kept]
    total = sum(weights) or 1.0
    weights = [w / total for w in weights]
    return (tuple((list(joints) + [0] * GLTF_INFLUENCES)[:GLTF_INFLUENCES]),
            tuple((weights + [0.0] * GLTF_INFLUENCES)[:GLTF_INFLUENCES]))


def build_skinned_part(builder: gltf.GlbBuilder, assembler: Assembler,
                       meshes: ArchivePool, skeleton: ske_mod.Skeleton,
                       template: con_mod.ObjectTemplate,
                       joint_nodes: dict[str, int], report: Report,
                       part_report: dict, extend_binds=None) -> int | None:
    library = assembler.library
    geom = library.geometry(template.geometry)
    entry = meshes.resolve_ext(f"standardMesh/{geom.mesh_file}", (".sm",))
    if not entry:
        part_report.setdefault("missing", []).append(geom.mesh_file)
        return None
    mesh = stdmesh.parse(meshes.read(entry), entry)
    skn = read_skin(meshes, geom.skin)
    if skn is None or not mesh.lods:
        part_report.setdefault("missing", []).append(geom.skin)
        return None

    binds = pose_mod.refine_binds(skn)
    if extend_binds is not None:
        # The face: binds the skin cannot give alone (`face_binds`).
        binds = extend_binds(skn, binds)
    bone_map, anchor = pose_mod.remap_influences(skn, skeleton, binds)
    part_report.setdefault("anchors", {})[template.name] = anchor

    # The skin's joint list: every mapped bone in stable order.
    joint_bones: list[str] = []
    for name in bone_map:
        if name is not None and name not in joint_bones:
            joint_bones.append(name)
    joint_bones = [name for name in joint_bones if name in binds
                   and ske_mod.canonical(name) in joint_nodes]
    if not joint_bones:
        # Nothing to bind the part to: a skin with no joints would point every
        # vertex at a joint that does not exist, which three.js does not
        # survive. Leave the part off, as for an unreadable skin.
        part_report.setdefault("missing", []).append(f"{geom.skin} (no bindable bone)")
        return None
    slot = {name: i for i, name in enumerate(joint_bones)}

    def vertex_slots(skn_index: int) -> tuple[tuple[int, ...], tuple[float, ...]]:
        joints, weights = [], []
        for inf in skn.vertices[skn_index].influences:
            mapped = bone_map[inf.bone]
            if mapped is None or mapped not in slot:
                continue
            joints.append(slot[mapped])
            weights.append(inf.weight)
        if not joints and anchor in slot:
            # Every influence unmapped: ride the anchor rather than carry
            # zero weight, which three.js "repairs" into joint 0, weight 1.
            joints, weights = [slot[anchor]], [1.0]
        return pack_influences(joints, weights)

    primitives = []
    triangles = 0
    lod = mesh.lods[0]
    for material in lod.materials:
        tris = material.triangles()
        if not tris:
            continue
        positions = material.positions()
        matched = _match_skn_vertices(positions, skn)
        slots = [vertex_slots(i) for i in matched]
        triangles += len(tris)
        primitives.append(gltf.Primitive(
            positions=positions,
            normals=material.normals(),
            uvs=material.uvs(),
            indices=[i for tri in tris for i in tri],
            material=assembler.material_for(
                builder, template.geometry, material.name, report),
            joints=[s[0] for s in slots],
            weights=[s[1] for s in slots],
        ))
    if not primitives:
        return None

    skin_index = builder.add_skin(
        [joint_nodes[ske_mod.canonical(name)] for name in joint_bones],
        [binds[name] for name in joint_bones],
        name=template.name)
    mesh_index = builder.add_mesh(geom.mesh_file, primitives)
    part_report.setdefault("parts", []).append(
        f"{template.name} [{template.geometry}] {triangles} tris, "
        f"{len(joint_bones)} joints")
    return builder.add_node(gltf.Node(
        name=template.name, mesh=mesh_index, skin=skin_index,
        extras={"templateKind": template.kind, "geometry": template.geometry},
    ))


def joint_nodes_of(builder: gltf.GlbBuilder, skeleton: ske_mod.Skeleton,
                   locals_map: dict,
                   ) -> tuple[dict[str, int], list[int]]:
    """The skeleton's joint nodes at `locals_map`, plus the scene-root bones.

    A bone the locals leave alone holds its `.ske` rest — which is exactly what
    the static node transform falls back to, and what makes a recipe able to
    name only the bones a pose actually moves. Shared by both pose exports and
    by the rig; only the locals differ between them.
    """
    joint_nodes: dict[str, int] = {}
    children_of: dict[int, list[int]] = {}
    order: list[tuple[int, int]] = []  # (bone index, node index)
    for index, bone in enumerate(skeleton.bones):
        local = locals_map.get(ske_mod.canonical(bone.name),
                               (bone.rotation, bone.translation))
        node = builder.add_node(gltf.Node(
            name=bone.name,
            translation=local[1],
            rotation=gltf.quat_from_matrix(local[0]),
            extras={"joint": True},
        ))
        joint_nodes[ske_mod.canonical(bone.name)] = node
        order.append((index, node))
        if 0 <= bone.parent < index:
            children_of.setdefault(bone.parent, []).append(node)
    for bone_index, node_index in order:
        builder._nodes[node_index].children = children_of.get(bone_index, [])
    root_children = [node for (bone_index, node) in order
                     if skeleton.bones[bone_index].parent < 0]
    return joint_nodes, root_children


# -- the export ------------------------------------------------------------- #

def export_pose(soldier: str, weapon: str, *, machine, meshes, textures,
                objects, library, state: str, frame: int, max_texture: int,
                out: Path | None, gait_mode: str = "shared",
                split: bool = False, monolithic: bool = True) -> dict:
    result: dict = {"soldier": soldier, "weapon": weapon, "state": state}

    root_template = library.object(soldier)
    parts = soldier_parts(library, soldier)
    if not root_template.skeleton:
        raise PoseError(f"{soldier} declares no skeleton")
    skeleton = read_skeleton(meshes, root_template.skeleton)
    if skeleton is None:
        raise PoseError(f"skeleton unreadable: {root_template.skeleton}")

    gaits: dict[str, dict] = {}
    if state == DEFAULT_STATE:
        stance_locals, stance_report = collect_stances(
            machine, meshes, skeleton, weapon, frame)
        if PRIMARY_STANCE not in stance_locals:
            raise PoseError(stance_report[PRIMARY_STANCE]["error"])
        result["upperClip"] = stance_report[PRIMARY_STANCE]["upperClip"]
        result["stances"] = stance_report
        if gait_mode != "none":
            # In shared mode the frames live in the companion files that
            # `export_gait_clips` writes once per run, so a pair only needs
            # the metadata — which is also the expensive half skipped.
            gaits = collect_gaits(machine, meshes, skeleton, weapon,
                                  load_frames=(gait_mode == "embed"))
            # The frame payload stays out of the JSON; the rates and clip
            # paths are what a reader (and the viewer's readout) wants.
            result["gaits"] = {
                key: {name: value for name, value in entry.items()
                      if name not in ("lower", "upper")}
                for key, entry in gaits.items()}
            if gait_mode == "shared":
                assets = gait_assets(machine, weapon)
                if assets is not None:
                    result["gaitAssets"] = assets
    else:
        # The escape hatch for other stills (`--state Fire`, say): one
        # stance, no clips in the glb — exactly the old single-pose export.
        locals_map, _lower, upper_path = resolve_stance(
            machine, meshes, weapon, "Lb_Stand", state, frame)
        stance_locals = {
            PRIMARY_STANCE: pose_mod.align_clip_roots(skeleton, locals_map)}
        stance_report = {}
        result["upperClip"] = upper_path
    posed_by_stance = {
        key: pose_mod.worlds_by_name(
            skeleton, pose_mod.posed_worlds(skeleton, locals_a))
        for key, locals_a in stance_locals.items()}
    locals_map = stance_locals[PRIMARY_STANCE]
    posed = posed_by_stance[PRIMARY_STANCE]

    weapon_template = library.object(weapon)
    if weapon_template is None:
        raise PoseError(f"no such weapon template: {weapon}")
    weapon_skeleton = (read_skeleton(meshes, weapon_template.skeleton)
                      if weapon_template.skeleton else None)
    if weapon_skeleton is not None:
        main_index = weapon_skeleton.main_index(
            weapon_template.skeleton_main, weapon)
        attach = pose_mod.weapon_attachment(weapon_skeleton, main_index,
                                            clip_posed=True)
    else:
        # GrenadeAllies: its .ske is corrupt, so the grenade sits directly on
        # the hand bone rather than at its base bone's offset from it. The
        # clip-world yaw still applies — the hand it welds to is clip-posed,
        # and an identity attach re-expressed for that frame is just the yaw.
        attach = (pose_mod.CLIP_WORLD_YAW, (0.0, 0.0, 0.0))
        result["weaponSkeleton"] = "unreadable, attached at hand root"

    # The weld, as the numbers that go into the file. It is otherwise only
    # implicit in the baked node tree — a `K98 grip` node's own transform — and
    # a split tree has to carry it as data, because the weapon is a separate
    # document there. `recipe.trs` is the same conversion `gltf.Node` and
    # `build()` perform, so these are the floats in the glb.
    attach_trs = recipe_mod.trs(attach)
    result["weaponTemplate"] = weapon
    result["weaponAttach"] = {"bone": recipe_mod.WELD_BONE,
                              "q": attach_trs[:4], "t": attach_trs[4:]}

    if posed.get("bip01 r hand") is None:
        raise PoseError("posed skeleton has no Bip01 R Hand")
    metrics_by_stance = weld_metrics(
        library, meshes, parts, posed_by_stance, attach, weapon)
    result["metrics"] = metrics_by_stance[PRIMARY_STANCE]
    for key, metrics in metrics_by_stance.items():
        if key in stance_report and "error" not in stance_report[key]:
            stance_report[key]["metrics"] = metrics

    if out is None:
        return result

    builder = gltf.GlbBuilder()
    assembler = Assembler(meshes, textures, objects, library,
                          max_texture=max_texture, include_collision=False,
                          include_effects=False)
    report = Report(root=f"{soldier}+{weapon}", configuration="pose", lod=0)

    # Joint hierarchy: local transforms are exactly the posed locals.
    joint_nodes, root_children = joint_nodes_of(builder, skeleton, locals_map)

    part_report: dict = {}
    # Skinned meshes are deliberately NOT parented under the pitched root; see
    # the note on `skinned_roots` below.
    skinned_roots: list[int] = []
    for template in parts:
        node = build_skinned_part(builder, assembler, meshes, skeleton,
                                  template, joint_nodes, report, part_report)
        if node is not None:
            skinned_roots.append(node)

    weapon_report = Report(root=weapon, configuration="complex", lod=0)
    weapon_node = assembler.build_node(builder, weapon, weapon_report)
    if weapon_node is not None:
        wrapper = builder.add_node(gltf.Node(
            name=f"{weapon} grip",
            translation=attach[1],
            rotation=gltf.quat_from_matrix(attach[0]),
            children=[weapon_node],
            extras={"weapon": weapon, "weldBone": "Bip01 R Hand"},
        ))
        builder._nodes[joint_nodes["bip01 r hand"]].children.append(wrapper)

    # Bind-pose soldier meshes stand along +Z; pitch the root onto +Y the
    # same way the static soldier export does. The joints hang off this node,
    # so the pose is pitched through their world transforms.
    #
    # A recipe writes the same pitch as data, because the rig has a root of its
    # own and a pose's root is the pose's: the seat poses pitch the other way.
    root_name = f"{soldier} holding {weapon}"
    root_rotation = list(gltf.quat_from_ypr(0.0, -90.0, 0.0))
    root = builder.add_node(gltf.Node(
        name=root_name,
        rotation=gltf.quat_from_ypr(0.0, -90.0, 0.0),
        children=root_children,
        extras={"soldier": soldier, "weapon": weapon,
                "state": f"{UPPER_PREFIX}{state}{weapon}"},
    ))

    # One constant clip per stance, so a viewer can crossfade between them
    # with an AnimationMixer. Every clip carries every bone any stance
    # animates — a bone a stance's clips leave alone holds its `.ske` rest,
    # which is exactly what the static node transform falls back to — so
    # blending two clips never mixes a posed bone against an unposed one.
    # The weapon rides the hand joint; its weld transform is stance-
    # independent, so it needs no channels. The node hierarchy itself stays
    # posed at the primary stance: a viewer that ignores animations (or an
    # old deployed one) renders exactly the single-stance export.
    rest_by_name = {
        ske_mod.canonical(bone.name): (bone.rotation, bone.translation)
        for bone in skeleton.bones}
    animated = sorted(
        {name for locals_a in stance_locals.values() for name in locals_a}
        & set(joint_nodes))
    # `stills` is the same data the glb's animation tracks carry, kept so a
    # `--split` recipe can write it without re-deriving the fallback rule.
    stills: dict[str, dict] = {}
    for key, _lower, _upper in STANCES:
        locals_a = stance_locals.get(key)
        if locals_a is None:
            continue
        effective = {name: locals_a.get(name, rest_by_name[name])
                     for name in animated}
        stills[key] = effective
        if len(stance_locals) > 1:
            builder.add_animation(
                key, [(joint_nodes[name], (0.0, 1.0),
                       [effective[name], effective[name]]) for name in animated])

    # Locomotion, as real timelines. Each gait ships as `<gait>.lower` and
    # `<gait>.upper` — the engine's two independent state machines — so a
    # viewer plays both at full weight for a running soldier, or keeps the
    # aim `Ub_` pose over running legs the way the game does when a player
    # runs while pointing a weapon. Each clip covers only the bones its own
    # half animates, so the halves never contend for a channel, and a bone
    # neither touches keeps the node's static (standing) transform.
    #
    # In the default `shared` mode nothing is written here: the clips are in
    # the companion files and the viewer retargets them by bone name. `embed` puts
    # them back in the pose file, which costs +22% per file across 224 files
    # for data that has only 96 distinct values — see `export_gait_clips`.
    gait_clips_written: list[str] = []
    for key, _lower_state, _upper_family in GAITS:
        entry = gaits.get(key)
        if not entry or "error" in entry:
            continue
        if gait_mode == "embed":
            for half in ("lower", "upper"):
                frames, period = entry[half]
                tracks = timeline_tracks(frames, period, joint_nodes)
                if tracks:
                    builder.add_animation(f"{key}.{half}", tracks)
        gait_clips_written.append(key)

    result["soldierParts"] = part_report
    result["weaponParts"] = weapon_report.parts
    result["texturesMissing"] = sorted(
        set(report.missing_textures + weapon_report.missing_textures))

    out.mkdir(parents=True, exist_ok=True)
    target = out / f"{soldier}__{weapon}.pose.glb"
    # A skinned mesh node sits at the scene root with no transform of its own,
    # and never under `root`. glTF says a skinned mesh node's transform MUST be
    # ignored -- vertices are already in skin space -- but three.js does not
    # ignore it: GLTFLoader binds the skeleton with `mesh.matrixWorld` as the
    # bind matrix and the renderer still applies the same matrix as the model
    # matrix, so the node's world transform lands on the vertices *before*
    # skinning. Parenting these under the pitched root therefore rotates every
    # vertex 90 degrees out of skin space and the figure collapses, while the
    # file still measures correct against the spec formula. The joints keep the
    # pitch, which is what actually poses the mesh, so the render is upright
    # either way -- identical under a spec-exact reader and under three.js.
    roots = [root] + skinned_roots
    extras = {key: value for key, value in result.items()
              if key not in ("metrics", "stances")}
    if len(stance_locals) > 1:
        extras["stanceClips"] = [key for key, _lo, _up in STANCES
                                 if key in stance_locals]
    if gait_clips_written:
        extras["gaitClips"] = gait_clips_written
        extras["gaitSource"] = gait_mode
    if monolithic:
        target = out / f"{soldier}__{weapon}.pose.glb"
        target.write_bytes(builder.build(roots, extras=extras))
        result["glb"] = target.name
    if split:
        # Everything a viewer reads out of the monolithic glb's extras, plus
        # what only a split tree needs. The extractor's own report fields
        # (`soldierParts`, `weaponParts`, `texturesMissing`) stay in the
        # `.pose.report.json` beside it.
        doc = recipe_mod.document(
            kind="weapon", soldier=soldier, pose=weapon,
            rig=recipe_mod.rig_rel(soldier),
            root={"name": root_name, "q": root_rotation},
            joints=recipe_mod.joints_of(locals_map, joint_nodes),
            clips={key: recipe_mod.still_clip(effective, animated)
                   for key, effective in stills.items()},
            weapon=weapon,
            attach=result["weaponAttach"],
            state=state,
            upperClip=result.get("upperClip"),
            gaitAssets=result.get("gaitAssets"),
            gaits=result.get("gaits"),
            gaitClips=gait_clips_written or None,
            gaitSource=gait_mode if gait_clips_written else None,
        )
        result["recipe"] = recipe_mod.write(out, soldier, weapon, doc).name
    (out / f"{soldier}__{weapon}.pose.report.json").write_text(
        json.dumps(result, indent=2))
    return result


def weapon_has_upper_states(machine, weapon: str) -> bool:
    """Whether the state machine declares any upper-body state for `weapon`
    (`Ub_<anything><Weapon>`)."""
    suffix = weapon.lower()
    return any(name.lower().startswith("ub_") and name.lower().endswith(suffix)
               for name in machine.states)


def export_graft(soldier: str, weapon: str, *, machine, meshes, library,
                 out: Path | None) -> dict:
    """A weapon the state machine never names, as a graft recipe: the weld and
    nothing else.

    `BFSoldier::enableItem` (lnxded 0x08278460) raises a weapon by asking
    `setAnimationState(1, "Ub_{Stand,Crouch,Lie}RaiseWeapon" + <template>)`,
    and `BFSoldier::setAnimationState` (0x0826cee0) does nothing when
    `AnimationStateMachine::findState` misses (the `-1 < state` gate at its
    top). So a weapon with no `Ub_*<W>` state of its own is drawn in the hand
    of whatever upper-body state the soldier was already in -- the weapon he
    held before it, with that weapon's transitions still answering fire and
    reload. Desert Combat's `Mortar_weap` is the case: the machine declares
    only the seat's `Ub_/Lb_KneelMortar`. The recipe carries the weapon's own
    weld (its `.ske`, here `animations/ExpPack.ske`); the viewer takes the
    joints, clips and gaits from the pose held before
    (`viewer/pose-compose.js`).
    """
    if weapon_has_upper_states(machine, weapon):
        raise PoseError(f"{weapon} has upper-body states of its own: not a graft")
    root_template = library.object(soldier)
    if root_template is None or root_template.kind.lower() != "bfsoldier":
        raise PoseError(f"no such soldier: {soldier}")
    weapon_template = library.object(weapon)
    if weapon_template is None:
        raise PoseError(f"no such weapon template: {weapon}")
    weapon_skeleton = (read_skeleton(meshes, weapon_template.skeleton)
                       if weapon_template.skeleton else None)
    result: dict = {"soldier": soldier, "weapon": weapon, "graft": True}
    if weapon_skeleton is not None:
        main_index = weapon_skeleton.main_index(
            weapon_template.skeleton_main, weapon)
        attach = pose_mod.weapon_attachment(weapon_skeleton, main_index,
                                            clip_posed=True)
    else:
        attach = (pose_mod.CLIP_WORLD_YAW, (0.0, 0.0, 0.0))
        result["weaponSkeleton"] = "unreadable, attached at hand root"
    attach_trs = recipe_mod.trs(attach)
    result["weaponAttach"] = {"bone": recipe_mod.WELD_BONE,
                              "q": attach_trs[:4], "t": attach_trs[4:]}
    if out is None:
        return result
    doc = recipe_mod.document(
        kind="weapon", soldier=soldier, pose=weapon,
        rig=recipe_mod.rig_rel(soldier),
        root={"name": f"{soldier} holding {weapon}",
              "q": list(gltf.quat_from_ypr(0.0, -90.0, 0.0))},
        joints={}, clips={}, weapon=weapon, attach=result["weaponAttach"],
        graft=True,
    )
    result["recipe"] = recipe_mod.write(out, soldier, weapon, doc).name
    (out / f"{soldier}__{weapon}.pose.report.json").write_text(
        json.dumps(result, indent=2))
    return result


def export_rig(soldier: str, *, meshes, textures, objects, library,
               max_texture: int, out: Path) -> dict:
    """A soldier's rig: body, face, hands, skeleton, binds and textures.

    The soldier half of every pose, written once. A recipe carries what varies
    with the pose; this carries everything that does not — the skinned meshes
    with their `.skn` bind matrices, the skeleton and the textures that dominate
    the old files' bytes (578 KB of `USSoldier__K98.pose.glb`'s 995 KB bin chunk
    is six body textures, re-embedded in each of that soldier's 36 poses).

    Baked at `.ske` rest, which is exactly where a pose file fell back for every
    bone its stance left alone — so a recipe's `joints` overwrite the bones a
    pose moves and the rest of the body stands where it always did.

    The root carries the *standing* pitch, so the rig renders upright on its own
    in any glTF viewer. A recipe's `root` overrides it: the seat poses pitch the
    other way (`export_seat_pose`).
    """
    root_template = library.object(soldier)
    if root_template is None:
        raise PoseError(f"no such template: {soldier}")
    parts = soldier_parts(library, soldier)
    if not root_template.skeleton:
        raise PoseError(f"{soldier} declares no skeleton")
    skeleton = read_skeleton(meshes, root_template.skeleton)
    if skeleton is None:
        raise PoseError(f"skeleton unreadable: {root_template.skeleton}")

    builder = gltf.GlbBuilder()
    assembler = Assembler(meshes, textures, objects, library,
                          max_texture=max_texture, include_collision=False,
                          include_effects=False)
    report = Report(root=soldier, configuration="rig", lod=0)

    joint_nodes, root_children = joint_nodes_of(builder, skeleton, {})
    part_report: dict = {}
    skinned_roots: list[int] = []
    for template in parts:
        node = build_skinned_part(builder, assembler, meshes, skeleton,
                                  template, joint_nodes, report, part_report)
        if node is not None:
            skinned_roots.append(node)

    root = builder.add_node(gltf.Node(
        name=soldier,
        rotation=gltf.quat_from_ypr(0.0, -90.0, 0.0),
        children=root_children,
        extras={"soldier": soldier, "rig": True, "rigRoot": True},
    ))

    out.mkdir(parents=True, exist_ok=True)
    target = out / recipe_mod.rig_rel(soldier)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(builder.build([root] + skinned_roots, extras={
        "soldier": soldier, "rig": True,
        "soldierParts": part_report,
        "texturesMissing": sorted(set(report.missing_textures)),
    }))
    return {"soldier": soldier, "rig": recipe_mod.rig_rel(soldier),
            "bytes": target.stat().st_size,
            "soldierParts": part_report,
            "texturesMissing": sorted(set(report.missing_textures))}


# -- the face ----------------------------------------------------------------- #
#
# A soldier's head is an `AnimatedBundle` with a skeleton of its own
# (`ObjectTemplate.createSkeleton animations/UsFace.ske`: `Bip01 Spine3` ->
# `Neck` -> `Head` -> `face` and 24 bones under it) whose first three bones
# the soldier binds to their body's (`bindToSkeletonPart Bip01_Spine3 3`).
# A third state machine plays on it (`BFSoldier::playFaceAnimation`, lnxded
# `0x0826e160`): `AnimationStatesFace.con`'s `Face*` states, set from the
# body's states (`setOtherState c_AsmFaceState`) and from a shout's lip-sync
# symbols (`addSpeakConnectionSymbol`). The rig bakes the head rigid on
# `Bip01 Head` (`pose.remap_influences`), which is what the engine draws past
# the complex head's `setLodValue`; these files are the animated head that
# stands in for it up close:
#
#   faces/<Soldier>.face.glb     the head skinned to its face skeleton
#   faces/<Skeleton>.faceclips.glb  the face states' clips for that skeleton
#   faces/faces.json             the states, the body-state table, the symbols
#
# Nothing the pose tree already holds is rewritten. The body skeleton has its
# own `Bone07`..`Bone09` (a forearm helper chain), so every face bone below
# `Bip01 Head` is written as `Face_<name>`: a renderer hangs them under the
# body's head bone and no body clip can bind one by name.
FACE_DIR = "faces"
FACE_BONE_PREFIX = "Face_"
FACE_MANIFEST = "faces.json"
FACE_BASE_STATE = "FaceLook"    # `setDefaultAnimationStates`, lnxded 0x0826ce78


def face_bound_bones(face: ske_mod.Skeleton, body: ske_mod.Skeleton | None) -> int:
    """How many of the face skeleton's leading bones are the body's.

    The head's `addTemplate` says it: `bindToSkeletonPart Bip01_Spine3 3`,
    the bone and a count, in every vanilla soldier. `con.py` keeps the bone
    and not the count, so this counts the leading bones the body skeleton
    also has by name, which is the same three (`Bip01 Spine3`, `Neck`,
    `Head`): the fourth is `face`, which no body has.
    """
    if body is None:
        return 3
    count = 0
    for bone in face.bones:
        if body.index(bone.name) is None or not bone.name.lower().startswith("bip01"):
            break
        count += 1
    return count or 3


def face_head_part(library: con_mod.ObjectLibrary, soldier: str,
                   ) -> tuple[list[con_mod.ObjectTemplate], float | None] | None:
    """The soldier's animated heads and their `setLodValue`, or None.

    The head is the skinned child that declares a skeleton of its own. With
    `setRandomGeometries 3` the engine never makes the named template: it
    makes `<name>1`..`<name>3` by its round-robin counter (LOAD-6, KIT-2),
    so the list is every numbered head the mod declares, in order; the rig
    bakes the first.
    """
    root = library.object(soldier)
    if root is None:
        return None
    for ref in root.children:
        name = con_mod.instance_template_name(ref, library.object)
        child = library.object(name) if name else None
        if child is None or not child.geometry or not child.skeleton:
            continue
        if child.kind.lower() != "animatedbundle":
            continue
        if geometry_is_first_person(child.geometry):
            continue
        geom = library.geometry(child.geometry)
        if geom is None or not geom.skin:
            continue
        # The parachute is an AnimatedBundle with a skeleton too: the head is
        # the one the soldier binds to their own bones.
        if not ref.skeleton_part or is_foreign_skeleton_part(child, root):
            continue
        heads = [child]
        if ref.random_geometries and name == f"{ref.template}1":
            for n in range(2, ref.random_geometries + 1):
                other = library.object(f"{ref.template}{n}")
                geom = library.geometry(other.geometry) if other and other.geometry else None
                # A number the mod never declared draws nothing (KIT-3);
                # the list keeps its place so the roll still lands there.
                heads.append(other if geom is not None and geom.skin
                             and other.skeleton else None)
        return heads, ref.lod_value
    return None


def face_state_names(machine: animstates.StateMachine) -> list[str]:
    """Every state the face machine can be in: the ones a body state names,
    the ones a lip-sync symbol names, the base state, and whatever those
    return to or draw as an idle. In declaration order."""
    wanted: set[str] = {FACE_BASE_STATE.lower()}
    for state in machine.states.values():
        if state.face_state:
            wanted.add(state.face_state.lower())
        if state.speak_symbol:
            wanted.add(state.name.lower())
    grew = True
    while grew:
        grew = False
        for key in list(wanted):
            state = machine.state(key)
            if state is None:
                continue
            for other in [state.return_to, *state.idles]:
                if other and not other.startswith("_") \
                        and other.lower() not in wanted \
                        and machine.state(other) is not None:
                    wanted.add(other.lower())
                    grew = True
    return [state.name for state in machine.states.values()
            if state.name.lower() in wanted]


def face_manifest(machine: animstates.StateMachine) -> dict:
    """`faces.json` without its files: the states, the body-state table and
    the lip-sync symbols, as the scripts declare them."""
    states: dict[str, dict] = {}
    for name in face_state_names(machine):
        state = machine.state(name)
        ref = state.clip_3p()
        meta: dict = {"morph": state.morph_factor}
        if ref is not None:
            meta.update(clip=ref.path, speed=ref.speed, loop=ref.loops)
        if state.return_to:
            meta["then"] = state.return_to
        if state.idles:
            meta["idles"] = list(state.idles)
        if state.speak_symbol:
            meta["symbol"] = state.speak_symbol
        states[state.name] = meta
    body = {state.name.lower(): state.face_state
            for state in machine.states.values() if state.face_state}
    # A knife's fire is a clipless hub that hands to one of five swings
    # (`addRandomTransition`), and the bundles file the swing under the hub's
    # name (`SWING_ACTIONS`): the hub answers with the face its swings share.
    for state in machine.states.values():
        if state.face_state or not state.random:
            continue
        faces = {getattr(machine.state(name), "face_state", None)
                 for name in state.random}
        if len(faces) == 1 and None not in faces:
            body[state.name.lower()] = faces.pop()
    return {
        "format": "bf1942-faces/1",
        "base": FACE_BASE_STATE,
        "bonePrefix": FACE_BONE_PREFIX,
        "states": states,
        # body state (lower-cased, the weapon's own copy) -> face state
        "bodyStates": body,
        "symbols": {state.speak_symbol: state.name
                    for state in machine.states.values() if state.speak_symbol},
    }


def face_bind_locals(machine: animstates.StateMachine, meshes: ArchivePool,
                     skeleton: ske_mod.Skeleton, bound: int) -> dict:
    """The face bones' locals in the pose the skins were bound in: frame 0 of
    the base state's clip (`FaceLook`, `USFaceIdle60.baf`).

    Measured on all five nations' `*1Face.skn`: chained down from the skin's
    own `Bip01 Head` bind, those locals land every face bone on its recovered
    bind to 0.1 mm and the same rotation. `UsFace.ske`'s stored rest does
    not (it holds each face bone's Z offset with the other sign, 5 to 14 cm
    out), and no state ever shows it: the base state plays from the first
    frame the head is drawn. So the head is written at this pose, and a bone
    no clip names keeps its `.ske` rest.
    """
    state = machine.state(FACE_BASE_STATE)
    ref = state.clip_3p() if state else None
    animation = read_clip(meshes, ref.path) if ref else None
    if animation is None:
        return {}
    body = {ske_mod.canonical(b.name) for b in skeleton.bones[:bound]}
    return {name: local for name, local in animation.local_pose(0).items()
            if name not in body and skeleton.index(name) is not None}


def face_binds(skeleton: ske_mod.Skeleton, locals_map: dict):
    """`build_skinned_part`'s `extend_binds` for a head: a face bone whose
    bind the skin cannot give (no vertex it alone holds: `Bone08`, `Bone12`,
    `Bone34`, `Bone36` in vanilla) takes it from its nearest bound ancestor
    down the bind pose's own chain (`face_bind_locals`)."""
    def extend(skn, binds):
        out = dict(binds)
        by_canonical = {ske_mod.canonical(name): name for name in skn.bones}

        def bind_of(index: int):
            bone = skeleton.bones[index]
            name = by_canonical.get(ske_mod.canonical(bone.name), bone.name)
            if name in out:
                return out[name]
            if bone.parent < 0:
                return None
            parent = bind_of(bone.parent)
            if parent is None:
                return None
            local = locals_map.get(ske_mod.canonical(bone.name),
                                   (bone.rotation, bone.translation))
            return pose_mod.rt_mul(parent, local)

        for name in skn.bones:
            index = skeleton.index(name)
            if name in out or index is None:
                continue
            found = bind_of(index)
            if found is not None:
                out[name] = found
        return out
    return extend


def _face_rename(builder: gltf.GlbBuilder, skeleton: ske_mod.Skeleton,
                 joint_nodes: dict[str, int], bound: int) -> None:
    for index, bone in enumerate(skeleton.bones):
        if index >= bound:
            node = builder._nodes[joint_nodes[ske_mod.canonical(bone.name)]]
            node.name = f"{FACE_BONE_PREFIX}{bone.name}"
            node.extras = {"joint": True, "face": True}


def export_face_clips(machine: animstates.StateMachine, meshes: ArchivePool,
                      skeleton: ske_mod.Skeleton, bound: int,
                      target: Path) -> dict:
    """One face skeleton's clips, each under its state's name. A state plays
    over `1 / |speed|` seconds whatever its frame count (ANIM-2), so a viseme
    at 0.03 is a pose held, reached by its morph."""
    builder = gltf.GlbBuilder()
    joint_nodes, roots = _joint_hierarchy(builder, skeleton)
    _face_rename(builder, skeleton, joint_nodes, bound)
    body = {ske_mod.canonical(b.name) for b in skeleton.bones[:bound]}
    face_nodes = {k: v for k, v in joint_nodes.items() if k not in body}
    written: dict[str, dict] = {}
    errors: dict[str, str] = {}
    for name in face_state_names(machine):
        state = machine.state(name)
        ref = state.clip_3p()
        if ref is None:
            continue
        animation = read_clip(meshes, ref.path)
        if animation is None:
            errors[state.name] = f"clip unreadable: {ref.path}"
            continue
        frames, period = clip_timeline(animation, ref.speed, skeleton, ref.loops)
        tracks = timeline_tracks(frames, period, face_nodes, ref.loops)
        if not tracks:
            errors[state.name] = f"clip moves no face bone: {ref.path}"
            continue
        builder.add_animation(state.name, tracks, compact=True)
        written[state.name] = {"frames": animation.frames,
                               "period": round(period, 4),
                               "bones": len(tracks)}
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(builder.build(roots, extras={
        "faceClips": written, "skeleton": skeleton.source,
        "boundBones": bound, "errors": errors}))
    return {"clips": written, "errors": errors,
            "bytes": target.stat().st_size}


def export_face(soldier: str, *, machine, meshes, textures, objects, library,
                max_texture: int, out: Path, variant: int = 1) -> dict:
    """`faces/<Soldier>.face.glb`: the head skinned to its face skeleton, in
    its bind pose. Its `Bip01 Spine3` / `Neck` / `Head` nodes stand for the
    body's; everything under `Head` is `Face_*`. `variant` is the rolled
    head, 1-based; the second and third are `<Soldier>.face2.glb` and
    `.face3.glb`."""
    found = face_head_part(library, soldier)
    if found is None:
        raise PoseError(f"{soldier} has no animated head")
    heads, lod_value = found
    template = heads[variant - 1] if 0 < variant <= len(heads) else None
    if template is None:
        raise PoseError(f"{soldier} has no head {variant}")
    skeleton = read_skeleton(meshes, template.skeleton)
    if skeleton is None:
        raise PoseError(f"face skeleton unreadable: {template.skeleton}")
    root = library.object(soldier)
    bound = face_bound_bones(
        skeleton, read_skeleton(meshes, root.skeleton) if root.skeleton else None)
    builder = gltf.GlbBuilder()
    assembler = Assembler(meshes, textures, objects, library,
                          max_texture=max_texture, include_collision=False,
                          include_effects=False)
    report = Report(root=soldier, configuration="face", lod=0)
    locals_map = face_bind_locals(machine, meshes, skeleton, bound)
    joint_nodes, root_children = joint_nodes_of(builder, skeleton, locals_map)
    part_report: dict = {}
    node = build_skinned_part(builder, assembler, meshes, skeleton, template,
                              joint_nodes, report, part_report,
                              extend_binds=face_binds(skeleton, locals_map))
    if node is None:
        raise PoseError(f"{soldier}: head unreadable: {part_report.get('missing')}")
    _face_rename(builder, skeleton, joint_nodes, bound)
    rel = f"{FACE_DIR}/{soldier}.face{'' if variant == 1 else variant}.glb"
    target = out / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(builder.build(root_children + [node], extras={
        "soldier": soldier, "face": True, "head": template.name,
        "skeleton": skeleton.source, "boundBones": bound,
        "soldierParts": part_report,
        "texturesMissing": sorted(set(report.missing_textures)),
    }))
    stem = Path(template.skeleton.replace("\\", "/")).stem
    return {"soldier": soldier, "head": rel, "part": template.name,
            "skeletonPath": template.skeleton, "skeletonStem": stem,
            "bound": bound, "heads": len(heads),
            "lodValue": lod_value, "bytes": target.stat().st_size,
            "parts": part_report.get("parts", [])}


def write_face_assets(machine: animstates.StateMachine, soldiers: list[str],
                      meshes, textures, objects, library, out: Path,
                      max_texture: int) -> dict:
    """Every soldier's animated head, one clip bundle per face skeleton, and
    `faces/faces.json`. Touches nothing else in the pose tree."""
    manifest = face_manifest(machine)
    manifest["soldiers"] = {}
    manifest["errors"] = {}
    bundles: dict[str, dict] = {}
    for soldier in soldiers:
        try:
            row = export_face(soldier, machine=machine, meshes=meshes,
                              textures=textures,
                              objects=objects, library=library,
                              max_texture=max_texture, out=out)
        except PoseError as exc:
            manifest["errors"][soldier] = str(exc)
            continue
        key = row["skeletonPath"].replace("\\", "/").lower()
        if key not in bundles:
            skeleton = read_skeleton(meshes, row["skeletonPath"])
            rel = f"{FACE_DIR}/{row['skeletonStem']}.faceclips.glb"
            bundles[key] = {"asset": rel, **export_face_clips(
                machine, meshes, skeleton, row["bound"], out / rel)}
        entry = {"head": row["head"], "clips": bundles[key]["asset"],
                 "part": row["part"]}
        # The heads the soldier's `setRandomGeometries` rolls among, in the
        # roll's order; null for a number the mod declares no head for, or
        # one that will not read.
        rolled = [row["head"]]
        for variant in range(2, row["heads"] + 1):
            try:
                rolled.append(export_face(
                    soldier, machine=machine, meshes=meshes, textures=textures,
                    objects=objects, library=library, max_texture=max_texture,
                    out=out, variant=variant)["head"])
            except PoseError:
                rolled.append(None)
        if len(rolled) > 1:
            entry["heads"] = rolled
        if row["lodValue"] is not None:
            # `ObjectTemplate.setLodValue` on the head's `addTemplate`: the
            # head is drawn while `BFSoldier::getLevelOfDetail` is at or
            # under it (`updateVisibleSets`, lnxded 0x082707c0).
            entry["lodValue"] = row["lodValue"]
        manifest["soldiers"][soldier] = entry
    manifest["bundles"] = {b["asset"]: {"clips": b["clips"], "errors": b["errors"]}
                           for b in bundles.values()}
    target = out / FACE_DIR / FACE_MANIFEST
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(manifest, indent=1, sort_keys=True))
    return manifest


def write_rigs(soldiers: list[str], meshes, textures, objects, library,
               out: Path, max_texture: int) -> dict[str, dict]:
    """Every soldier's rig, once per run, before the poses that name them.

    Idempotent and cheap next to the poses: eight rigs for vanilla's eight
    soldiers, ~760 KB each, against the 327 MB of pose files that name them.
    """
    rigs: dict[str, dict] = {}
    for soldier in soldiers:
        try:
            rigs[soldier] = export_rig(
                soldier, meshes=meshes, textures=textures, objects=objects,
                library=library, max_texture=max_texture, out=out)
        except PoseError as exc:
            rigs[soldier] = {"soldier": soldier, "error": str(exc)}
    return rigs


def resolve_seat_pose(machine: animstates.StateMachine, meshes: ArchivePool,
                      upper_state: str, lower_state: str, frame: int,
                      ) -> tuple[dict[str, tuple[ske_mod.Matrix3, ske_mod.Vector3]],
                                 str, str]:
    """One seat's bone locals plus the two clip paths that made them.

    A seat pose names its state explicitly (`Ub_PassengerInWilly`,
    `Lb_PassengerInWilly`) where a stance builds an upper name from the
    weapon's grip, so both halves are looked up directly on the state
    machine. A passenger seat that omits `seatAnimationLowerBody` (rare, but
    the data has it) falls back to `Lb_Stand` — the engine does the same, the
    lower body is just standing legs under the seated upper body.
    """
    lower_st = machine.state(lower_state)
    if lower_st is None and lower_state != "Lb_Stand":
        lower_st = machine.state("Lb_Stand")
    lower_ref = lower_st.clip_3p() if lower_st else None
    if lower_ref is None:
        raise PoseError(f"state machine has no {lower_state} clip")
    upper_st = machine.state(upper_state)
    upper_ref = upper_st.clip_3p() if upper_st else None
    if upper_ref is None:
        raise PoseError(f"state machine has no {upper_state} clip")
    lower = read_clip(meshes, lower_ref.path)
    if lower is None:
        raise PoseError(f"lower clip unreadable: {lower_ref.path}")
    upper = read_clip(meshes, upper_ref.path)
    if upper is None:
        raise PoseError(f"upper clip unreadable: {upper_ref.path}")
    locals_map = lower.local_pose(frame)
    locals_map.update(upper.local_pose(frame))
    return locals_map, lower_ref.path, upper_ref.path


def seat_anchored(skeleton: ske_mod.Skeleton,
                  locals_by_name: dict[str, tuple],
                  standing: tuple[float, float, float] | None = None,
                  ) -> dict[str, tuple]:
    """Measure a seat pose's root from where a standing man's hips would be.

    A `.baf` root track is the one transform expressed in the clip's own world
    (`baf.ROOT_ALIGN`'s note), with the origin at the soldier's feet:
    `3PStandLower` writes `Bip01` 0.9992 m up for a man on the ground. A seat
    clip uses the same origin, and how far *it* puts the hips up is the pose's
    own sitting height: `3PWillySitLower` 0.8335 m, `3PSitM3a1PassLower`
    0.434 m, `3PSitHanomagPassLower` 0.297 m (a bench much lower than the
    rider's hips would be standing).

    `SeatObject::enter` (lnxded `0x083208d0`) parents the soldier to the
    `SeatObject` under an identity transform, and DICE placed every seat node
    so that a *standing* man's hips would land on it: the Hanomag's passenger
    seats are at y = 1.0 over a bench at 0.18, the M3A1's at 0.85 over 0.19,
    WillySeat at 0.6 over a cushion at 0.38, KubelwagenSeat at 0.25 over 0.0.
    Measured from the standing root, every one of those puts the pelvis 5 to
    12 cm above its seat surface, and every fighter pilot's helmet under his
    canopy. Dropping the root outright instead put the hips *on* the node and
    floated them 0.22 to 0.82 m high -- Hanomag and M3A1 passengers' heads
    through the roof, the pilots' through the glass.

    So the root keeps its rotation and its translation less `standing` (the
    aligned `Lb_Stand` root, `standing_root`). `None` drops the translation
    whole, which is the old anchoring, kept for a mod with no standing clip.
    """
    out = dict(locals_by_name)
    for bone in skeleton.bones:
        if bone.parent >= 0:
            continue
        key = ske_mod.canonical(bone.name)
        if key in out:
            rotation, translation = out[key]
            if standing is None:
                out[key] = (rotation, (0.0, 0.0, 0.0))
            else:
                out[key] = (rotation, tuple(
                    t - s for t, s in zip(translation, standing)))
    return out


def seat_root_offset(skeleton: ske_mod.Skeleton,
                     locals_by_name: dict[str, tuple]) -> list[float] | None:
    """A pose's aligned root translation, for the report."""
    for bone in skeleton.bones:
        if bone.parent < 0:
            key = ske_mod.canonical(bone.name)
            if key in locals_by_name:
                return [round(v, 5) for v in locals_by_name[key][1]]
    return None


def standing_root(machine: animstates.StateMachine, meshes: ArchivePool,
                  skeleton: ske_mod.Skeleton, frame: int,
                  ) -> tuple[float, float, float] | None:
    """The aligned root translation of `Lb_Stand` at `frame`: the reference
    `seat_anchored` measures a seat pose's root from. None when the state
    machine has no standing clip."""
    state = machine.state("Lb_Stand")
    ref = state.clip_3p() if state else None
    clip = read_clip(meshes, ref.path) if ref else None
    if clip is None:
        return None
    aligned = pose_mod.align_clip_roots(
        skeleton, clip.local_pose(min(frame, clip.frames - 1)))
    offset = seat_root_offset(skeleton, aligned)
    return tuple(offset) if offset else None


def export_seat_pose(soldier: str, upper_state: str, lower_state: str, *,
                     machine, meshes, textures, objects, library, frame: int,
                     max_texture: int, out: Path | None,
                     split: bool = False, monolithic: bool = True) -> dict:
    """A soldier posed in a seat — no weapon, one animation clip.

    The pose glb carries the soldier's body/head/hands skinned to the skeleton,
    baked at `frame` of the seat's `Ub_`/`Lb_` clips (frame 0 = cycle start, the
    engine's `int(phase * N) % N`). The node tree holds a single
    `AnimationClip` named `seat` so a viewer can play the full seated animation;
    the root node's static transform is the frame-0 pose for viewers that ignore
    clips.

    The filename comes from `seat_pose_name`: `Ub_PassengerInWilly` +
    `Lb_PassengerInWilly` -> `USSoldier__PassengerInWilly.pose.glb`, matching
    what `map.html` derives from `extras.seat` through the same rule.
    """
    result: dict = {"soldier": soldier, "upperState": upper_state,
                    "lowerState": lower_state}

    root_template = library.object(soldier)
    parts = soldier_parts(library, soldier)
    if not root_template.skeleton:
        raise PoseError(f"{soldier} declares no skeleton")
    skeleton = read_skeleton(meshes, root_template.skeleton)
    if skeleton is None:
        raise PoseError(f"skeleton unreadable: {root_template.skeleton}")

    locals_map, lower_path, upper_path = resolve_seat_pose(
        machine, meshes, upper_state, lower_state, frame)
    aligned = pose_mod.align_clip_roots(skeleton, locals_map)
    standing = standing_root(machine, meshes, skeleton, frame)
    result["rootOffset"] = seat_root_offset(skeleton, aligned)
    result["standingRoot"] = list(standing) if standing else None
    locals_map = seat_anchored(skeleton, aligned, standing)
    result["lowerClip"] = lower_path
    result["upperClip"] = upper_path

    if out is None:
        return result

    builder = gltf.GlbBuilder()
    assembler = Assembler(meshes, textures, objects, library,
                          max_texture=max_texture, include_collision=False,
                          include_effects=False)
    report = Report(root=f"{soldier}+seat:{upper_state}", configuration="pose",
                    lod=0)

    joint_nodes, root_children = joint_nodes_of(builder, skeleton, locals_map)

    part_report: dict = {}
    skinned_roots: list[int] = []
    for template in parts:
        node = build_skinned_part(builder, assembler, meshes, skeleton,
                                  template, joint_nodes, report, part_report)
        if node is not None:
            skinned_roots.append(node)

    # The rotation that stands a seat pose up and faces it down the vehicle.
    #
    # **Chosen by measurement in the map page, not derived.** This was
    # `ypr(180, 0, 0)`, which lays the soldier on his back with his knees in
    # the air — every seat pose, passengers included, from the day the seat
    # path was written; the comment it replaces reasoned about the *stance*
    # export's bind space, which is a different one (that export pitches the
    # other way and does not parent its skinned meshes under the root at all).
    # With the value below, loaded on Wake, the driver's pelvis sits 0.03 m
    # from `WillySeat`, his head 0.641 m above it, his knees 0.467 m forward
    # and his feet 0.224 m below the pelvis — and both hands solve onto the
    # wheel with zero error. See `SeatPoseOrientationTests` for why it is
    # pinned rather than computed.
    root = builder.add_node(gltf.Node(
        name=f"{soldier} in {upper_state}",
        rotation=gltf.quat_from_ypr(180.0, -90.0, 0.0),
        children=root_children,
        extras={"soldier": soldier, "upperState": upper_state,
                "lowerState": lower_state, "poseKind": "seat"},
    ))
    root_rotation = list(gltf.quat_from_ypr(180.0, -90.0, 0.0))

    # One looping animation clip per half — the lower and upper clips are
    # independent state machines with independent periods, mirroring how gaits
    # ship. A viewer drives both at full weight; bones neither half animates
    # hold the static (frame-0) node transform.
    lower_st = machine.state(lower_state) or machine.state("Lb_Stand")
    lower_ref = lower_st.clip_3p() if lower_st else None
    upper_st = machine.state(upper_state)
    upper_ref = upper_st.clip_3p() if upper_st else None
    lower_clip = read_clip(meshes, lower_ref.path) if lower_ref else None
    upper_clip = read_clip(meshes, upper_ref.path) if upper_ref else None
    # The same timelines, kept as recipe clips: a seat pose has no constant
    # stance still, so these are the whole of its animation either way.
    seat_clips: dict[str, dict] = {}
    for half, clip, ref, label in [
        ("lower", lower_clip, lower_ref, "seat.lower"),
        ("upper", upper_clip, upper_ref, "seat.upper"),
    ]:
        if clip is None or ref is None:
            continue
        frames, period = clip_timeline(clip, ref.speed, skeleton)
        # The same re-anchoring the static hierarchy got, every frame: a mixer
        # writes the clip's own root translation back over the node's and
        # would put the soldier's feet on the seat again.
        frames = [seat_anchored(skeleton, f, standing) for f in frames]
        tracks = timeline_tracks(frames, period, joint_nodes)
        if tracks:
            builder.add_animation(label, tracks)
            seat_clips[label] = recipe_mod.timeline_clip(
                frames, period, joint_nodes)

    result["soldierParts"] = part_report
    result["texturesMissing"] = sorted(set(report.missing_textures))

    out.mkdir(parents=True, exist_ok=True)
    pose_name = seat_pose_name(upper_state, lower_state)
    extras = {key: value for key, value in result.items()
              if key not in ("metrics", "stances")}
    if monolithic:
        target = out / f"{soldier}__{pose_name}.pose.glb"
        target.write_bytes(builder.build([root] + skinned_roots,
                                         extras=extras))
        result["glb"] = target.name
    if split:
        doc = recipe_mod.document(
            kind="seat", soldier=soldier, pose=pose_name,
            rig=recipe_mod.rig_rel(soldier),
            root={"name": f"{soldier} in {upper_state}", "q": root_rotation},
            joints=recipe_mod.joints_of(locals_map, joint_nodes),
            clips=seat_clips,
            upperState=upper_state, lowerState=lower_state,
            lowerClip=result.get("lowerClip"),
            upperClip=result.get("upperClip"),
        )
        result["recipe"] = recipe_mod.write(out, soldier, pose_name, doc).name
    (out / f"{soldier}__{pose_name}.pose.report.json").write_text(
        json.dumps(result, indent=2))
    return result


def weld_metrics(library, meshes, parts, posed_by_stance, attach, weapon,
                 ) -> dict[str, dict]:
    """How far each palm is from the weapon surface, in metres, per stance.

    The palm is the centroid of the hand-skin vertices weighted only to that
    hand bone, posed by the same skinning the export uses; the weapon is its
    principal geometry's vertex cloud under the weld transform. `naive` is
    the same distance with the weapon left at the soldier's origin — the
    number this whole feature exists to shrink. The weapon cloud and hand
    skins are resolved once and re-posed per stance.
    """
    metrics_by_stance: dict[str, dict] = {key: {} for key in posed_by_stance}
    geometry_name = weapon_main_geometry(library, weapon)
    # `ObjectTemplate.geometry` can name a template the mod never declares —
    # EoD's M79 points at a `M79` geometry that exists nowhere in its archives.
    # The engine draws nothing for such a reference, so a named-but-unknown
    # geometry has to read the same here as no geometry at all rather than
    # dereferencing None.
    geometry = library.geometry(geometry_name) if geometry_name else None
    entry = (meshes.resolve_ext(f"standardMesh/{geometry.mesh_file}", (".sm",))
             if geometry else None)
    if geometry is None or not entry:
        error = ("weapon has no third-person geometry" if geometry is None
                 else f"weapon mesh missing: {geometry.mesh_file}")
        for metrics in metrics_by_stance.values():
            metrics["error"] = error
        return metrics_by_stance
    mesh = stdmesh.parse(meshes.read(entry), entry)
    raw = [p for material in mesh.lods[0].materials
           for p in material.positions()]

    hand_skins: dict[str, tuple] = {}
    for side in ("R", "L"):
        hand_part = next(
            (t for t in parts
             if f"{side.lower()}ighthand" in t.name.lower().replace("left", "L")
             or (side == "R" and "righthand" in t.name.lower())
             or (side == "L" and "lefthand" in t.name.lower())),
            None)
        if hand_part is None:
            continue
        skn = read_skin(meshes, library.geometry(hand_part.geometry).skin)
        if skn is None:
            continue
        bone_index = next(
            (i for i, b in enumerate(skn.bones)
             if ske_mod.canonical(b) == f"bip01 {side.lower()} hand"), None)
        if bone_index is None:
            continue
        hand_skins[side] = (skn, bone_index)

    for key, posed in posed_by_stance.items():
        metrics = metrics_by_stance[key]
        hand = posed.get("bip01 r hand")
        if hand is None:
            metrics["error"] = "posed skeleton has no Bip01 R Hand"
            continue
        world = pose_mod.rt_mul(hand, attach)
        welded = [pose_mod.apply(world, p) for p in raw]
        metrics["weaponOrigin"] = [round(v, 4) for v in world[1]]
        metrics["handBone"] = [round(v, 4) for v in hand[1]]
        for side, (skn, bone_index) in hand_skins.items():
            positions = pose_mod.skinned_positions(skn, posed)
            palm = [p for vertex, p in zip(skn.vertices, positions)
                    if p is not None and len(vertex.influences) == 1
                    and vertex.influences[0].bone == bone_index]
            if not palm:
                continue
            centroid = tuple(
                sum(p[i] for p in palm) / len(palm) for i in range(3))
            metrics[f"palm{side}"] = round(
                min(math.dist(centroid, v) for v in welded), 4)
            metrics[f"palm{side}Naive"] = round(
                min(math.dist(centroid, v) for v in raw), 4)
    return metrics_by_stance


_pose_worker_context: dict = {}


def _init_pose_worker(chain_paths: list[str], levels: bool = False) -> None:
    chain = [Path(p) for p in chain_paths]
    meshes, textures, objects, _game = build_pools(chain, [])
    if levels:
        # The parent's pools had the levels' own templates and textures in
        # (`--kit-poses`); a worker's have to match them.
        level_paths = discover_levels(chain)
        add_level_objects(objects, level_paths)
        add_level_textures(textures, level_paths)
    library = build_library(objects)
    machine = state_machine(meshes)
    _pose_worker_context["machine"] = machine
    _pose_worker_context["meshes"] = meshes
    _pose_worker_context["textures"] = textures
    _pose_worker_context["objects"] = objects
    _pose_worker_context["library"] = library


def _export_pose_task(task_args: tuple) -> dict:
    (soldier, weapon, out_str, state, frame, max_texture, gait_mode,
     split, monolithic) = task_args
    out = Path(out_str) if out_str else None
    ctx = {**_pose_worker_context, "state": state, "frame": frame,
           "max_texture": max_texture, "gait_mode": gait_mode,
           "split": split, "monolithic": monolithic}
    try:
        row = export_pose(soldier, weapon, out=out, **ctx)
    except PoseError as exc:
        row = {"soldier": soldier, "weapon": weapon, "error": str(exc)}
    return row


def print_pose_row(row: dict) -> None:
    """One exported pair's palm distances, or its failure, to stderr."""
    status = "" if "error" not in row else f"FAIL {row['error']}"
    if row.get("level"):
        status = f"{status} (through {row['level']})".strip()
    m = row.get("metrics", {})
    print(f"{row['soldier']:22s} {row['weapon']:14s} "
          f"R {m.get('palmR', '-'):>7} L {m.get('palmL', '-'):>7}"
          f"  {status}".rstrip(), file=sys.stderr)


def export_rows(pairs: list[tuple[str, str]], *, args, chain: list[Path],
                context: dict, out: Path | None,
                levels: bool = False) -> list[dict]:
    """Export `(soldier, weapon)` pairs, one row each, failures included.

    In `args.jobs` worker processes when there is more than one pair, each
    building its own pools from `chain` (plus every level's own templates and
    textures when `levels`, to match a parent that loaded them); in this
    process otherwise, with `context`.
    """
    rows: list[dict] = []
    if args.jobs > 1 and len(pairs) > 1:
        tasks = [(s, w, str(out) if out else None, args.state, args.frame,
                  args.max_texture, args.gaits, args.split, args.monolithic)
                 for s, w in pairs]
        with ProcessPoolExecutor(
            max_workers=min(args.jobs, len(tasks)),
            initializer=_init_pose_worker,
            initargs=([str(p) for p in chain], levels),
        ) as executor:
            for row in executor.map(_export_pose_task, tasks):
                rows.append(row)
                print_pose_row(row)
        return rows
    for soldier, weapon in pairs:
        try:
            row = export_pose(soldier, weapon, out=out, **context)
        except PoseError as exc:
            row = {"soldier": soldier, "weapon": weapon, "error": str(exc)}
        rows.append(row)
        print_pose_row(row)
    return rows


def merge_matrix(out: Path, rows: list[dict], soldiers: list[str],
                 weapons: list[str], skipped: list[str], *, state: str,
                 frame: int) -> list[dict]:
    """Write `rows` into `out/poses-matrix.json`, merged with what it holds.

    Merge rather than overwrite. A mod extracted with `--own` wants two
    targeted passes, not the full cross product -- its own soldiers against
    every weapon their kits carry, then every soldier against its own weapons
    -- because the rest of the product is byte-identical to vanilla's poses.
    Overwriting leaves the second pass's rows describing a directory that
    holds both passes' `.glb` files, and the viewer believes the manifest, so
    the first pass silently vanishes from the UI.

    Keyed on (soldier, weapon) lowercased, this run winning, so re-running one
    pass refreshes its own rows and leaves the other's alone. Returns every row
    the file now holds.
    """
    matrix_path = out / "poses-matrix.json"
    merged: dict[tuple[str, str], dict] = {}
    if matrix_path.exists():
        try:
            previous = json.loads(matrix_path.read_text())
        except (OSError, json.JSONDecodeError):
            previous = {}
        for row in previous.get("pairs", []):
            merged[(str(row.get("soldier", "")).lower(),
                    str(row.get("weapon", "")).lower())] = row
        soldiers = sorted({*previous.get("soldiers", []), *soldiers}, key=str.lower)
        weapons = sorted({*previous.get("weapons", []), *weapons}, key=str.lower)
        skipped = sorted({*previous.get("weaponsWithoutTemplate", []), *skipped},
                         key=str.lower)
    for row in rows:
        merged[(row["soldier"].lower(), row["weapon"].lower())] = row
    rows = [merged[key] for key in sorted(merged)]

    out.mkdir(parents=True, exist_ok=True)
    matrix_path.write_text(json.dumps({
        "state": state, "frame": frame,
        "soldiers": soldiers, "weapons": weapons,
        "weaponsWithoutTemplate": skipped,
        "pairs": rows,
    }, indent=2))
    return rows


# -- the kits' (soldier, item) pairs, and a weapon only a level declares - #
#
# Shared with `extract_viewmodel.py`, which builds the first-person rig of
# every pair; `--kit-poses --kits --maps` poses the same pairs in third
# person.

def kit_pair_levels(kits: dict, levels: set[str] | None = None,
                    loadouts: dict | None = None
                    ) -> dict[tuple[str, str], list[str]]:
    """Every soldier/item pair a `kits.json` (extract_kits.py) hands out, once
    each ignoring case, in kit order, with the levels that hand it out
    (lower case, sorted; empty for a kit that names none). With `levels`,
    only kits that some level in it uses - a mod's kits.json also lists the
    kits of the vanilla levels it inherits and does not bake - and only those
    levels.

    A level's own copy of a kit (`levelVariants`) that changes its items
    hands those out on its levels: 234 of FHSWEurope's do, and their items
    were never asked for. The pair's levels are where a weapon only a level
    declares is looked for (`level_rig_hosts`).

    With `loadouts` (`loadouts.json`), every team soldier of a level is
    paired with every item that level's kits hand out, whichever side's kit
    it is: a dropped kit has no owner (KITDROP-6)."""
    found: dict[tuple[str, str], tuple[tuple[str, str], set[str]]] = {}
    bundles = rolled_bundles(kits)

    def add(soldiers, items, on: set[str]) -> None:
        # A kit a pad lays down is anyone's to take (`pickupSoldiers`).
        for soldier in soldiers:
            for item in items:
                # A rolled item is never held: each variant it can hand out
                # is (`Ub_StandAim<Bundle>N`, the arms that variant plays).
                held = [v for v in item.get("variants") or [] if v] or [item["template"]]
                for weapon in held:
                    key = (soldier.lower(), weapon.lower())
                    found.setdefault(key, ((soldier, weapon), set()))[1].update(on)

    for kit in kits.get("kits", []):
        used = kit.get("levels")
        on = {level.lower() for level in [*(used or []), *(kit.get("pads") or [])]}
        if levels is not None and used is not None and not on & levels:
            continue
        if levels is not None:
            on &= levels
        soldiers = [*(kit.get("soldiers") or []), *(kit.get("pickupSoldiers") or [])]
        # The kit's own items are handed out only on the levels that do not
        # run a copy of their own with items: Wolves' NR_MILORG_HeavyMG holds
        # its own MadsenLMG, so the stock copy's `Madsen` is held nowhere and
        # its MILORGSoldier pair was asked for a rig no level deals
        # (2026-10-21). A kit that names no level keeps asking as before.
        covered = {level.lower() for variant in kit.get("levelVariants") or []
                   if "items" in variant for level in variant.get("levels") or []}
        base_on = on - covered
        if base_on or not on:
            add(soldiers, kit.get("items") or [], base_on)
        # A level copy's rolled item is never held either (KIT-1): its own
        # `variants` when the row carries them, else what the kit's own roll
        # of that bundle hands out, else what any kit of the file rolls under
        # the name. A kits.json written before level rows carried `variants`
        # listed them by name alone, and a bundle only the level's copy adds
        # was asked for by its bare name: Kiew's `4German_OfficerMp40` rolls
        # `RandomP08P381..3` and `RandomSmokeItem4Ger1..6`, Berlin Outskirts'
        # `4Rus_OfficerPPS43Smoke` `RandomSmokeItem4RDG21..4` (loadouts.json
        # `levelKits`, which the page rolls).
        rolled = {item["template"].lower(): item for item in kit.get("items") or []
                  if item.get("variants")}
        for variant in kit.get("levelVariants") or []:
            if "items" not in variant:
                continue
            own = {level.lower() for level in variant.get("levels") or []}
            if levels is not None:
                own &= levels
                if not own:
                    continue
            add(soldiers, [item if item.get("variants") else
                           rolled.get(item["template"].lower())
                           or bundles.get(item["template"].lower(), item)
                           for item in variant["items"]], own)
    if loadouts is not None:
        # A dropped kit is anyone's (KITDROP-6: `c_PIDrop` takes the nearest
        # `Kit` with no team test), and the picker holds its weapons in his
        # own arms. So on each level every side's soldier (`loadouts.json`
        # `levels[<level>][<team>].soldier`) can hold whatever any kit the
        # level hands out puts in a hand, rolled variants as above: FHSW's
        # Russians on Kiew take a German officer's `RandomP08P381`.
        held: dict[str, dict[str, str]] = {}
        for (_soldier, weapon), on in list(found.values()):
            for level in on:
                held.setdefault(level, {}).setdefault(weapon.lower(), weapon)
        for level, teams in (loadouts.get("levels") or {}).items():
            level = level.lower()
            if levels is not None and level not in levels:
                continue
            soldiers = [team.get("soldier") for team in (teams or {}).values()
                        if isinstance(team, dict) and team.get("soldier")]
            add(soldiers, [{"template": weapon}
                           for weapon in held.get(level, {}).values()], {level})
    return {pair: sorted(on) for pair, on in found.values()}


def rolled_bundles(kits: dict) -> dict[str, dict]:
    """Per bundle name (lower case) any kit of `kits` rolls, an item row
    whose `variants` are every variant some kit's roll of it hands out."""
    seen: dict[str, dict[str, None]] = {}
    for kit in kits.get("kits", []):
        rows = [*(kit.get("items") or []),
                *(item for variant in kit.get("levelVariants") or []
                  for item in variant.get("items") or [])]
        for item in rows:
            if item.get("variants"):
                names = seen.setdefault(item["template"].lower(), {})
                names.update(dict.fromkeys(v for v in item["variants"] if v))
    return {name: {"template": name, "variants": list(variants)}
            for name, variants in seen.items()}


def kit_pairs(kits: dict, levels: set[str] | None = None,
              loadouts: dict | None = None) -> list[tuple[str, str]]:
    """The pairs of `kit_pair_levels`, in kit order."""
    return list(kit_pair_levels(kits, levels, loadouts))


# --- a weapon only a level declares ------------------------------------------
#
# A level's own scripts declare templates the mod's `objects/` never does, and
# its kits hand them out: 203 Hill's Russians throw a `GrenadeRus` and draw a
# `Shashka` that only `bf1942/levels/203_hill-1904/objects/` declares, whose
# mesh only its `StandardMesh/` holds, and whose states (`copyState2 GrenadeRus
# GrenadeAxis`) only its `animations/` include. A rig built from the chain
# alone reported each "no such weapon template" and the page drew the bare
# third-person glb without hands (2026-10-15: 90 of FHSWEurope's 2,463 pairs).
# Those rigs are built through the level's load instead: its scripts first
# (`extract_map.LevelFirst`, LOAD-2), its meshes and textures behind the
# chain's, its `animations/` ahead of them (`ArchivePool.add_level_root`).

def level_declared(chain: list[Path], level: str) -> set[str]:
    """The template names (lower case) the scripts a load of `level` runs
    create, read as text from its archives (`extract_loadouts._DECLARED`)."""
    from extract_loadouts import _DECLARED
    import extract_map as em
    game_dir = chain[0].parent.parent if chain else Path()
    paths = em.find_level_archives(game_dir, chain[0].name, level, chain=chain)
    if not paths:
        return set()
    files = em.load_level_files(paths, level)
    names: set[str] = set()
    for script in em.level_run_scripts(files):
        blob = files.read(script)
        if blob:
            text = con_mod.strip_comments(blob.decode("latin-1", "replace"))
            names.update(m.group(1).lower() for m in _DECLARED.finditer(text))
    return names


def chain_animates(machine, weapon: str) -> bool:
    """Whether some state of `machine` is the weapon's own: a state's name
    ends in the weapon's, trailing digits aside (`Ub_IdleKrag1`), case-blind.

    The states are named `<family><Weapon>` (`Ub_StandAimKrag`,
    `Lb_RunForwardKrag`), first and third person alike, so a machine with
    none ending in the name animates the weapon in neither view. A longer
    weapon name ending in this one (`JorgensenKrag`) also counts: the
    mistake that way round keeps the rig where it always was."""
    needle = weapon.lower()
    if not needle:
        return False
    return any(key.endswith(needle) or key.rstrip("0123456789").endswith(needle)
               for key in machine.states)


def level_animation_pool(chain: list[Path], level: str, meshes: ArchivePool,
                         ) -> ArchivePool:
    """The chain's mesh pool with `level`'s own `animations/` ahead of it,
    nearest mod and newest patch first: where a load of the level finds the
    state machine's includes (`level_rig_context`)."""
    import extract_map as em
    game_dir = chain[0].parent.parent if chain else Path()
    paths = em.find_level_archives(game_dir, chain[0].name, level, chain=chain)
    pool = ArchivePool()
    for path in reversed(paths):
        pool.add_level_root(path, ("animations",), label=f"{level} animations")
    pool.extend_from(meshes)
    return pool


class LevelAnimates:
    """`animates(level, weapon)`: does a load of `level` animate `weapon`?

    The level's state machine (`level_animation_pool`: its `animations/`
    ahead of the chain's) has a state of the weapon's (`chain_animates`).
    A level whose own animation files never mention the name is answered
    from the text, without building its machine; a machine built once is
    kept for the level's next weapon. Einunnabridge's Krag (2026-10-20):
    the chain declares the template and animates it nowhere, while the
    level's `singleShotWeaponsMod2.inc` copies the No4's states for it."""

    def __init__(self, chain: list[Path], meshes: ArchivePool,
                 machine_of=None) -> None:
        self.chain = chain
        self.meshes = meshes
        self._machine_of = machine_of or (lambda pool: state_machine(pool))
        self._texts: dict[str, str] = {}
        self._machines: dict[str, object] = {}

    def own_text(self, level: str) -> str:
        """Every file of the level's own `animations/`, lower-cased, joined."""
        if level not in self._texts:
            import extract_map as em
            game_dir = self.chain[0].parent.parent if self.chain else Path()
            parts: list[str] = []
            try:
                own = ArchivePool()
                for path in em.find_level_archives(game_dir, self.chain[0].name, level,
                                                   chain=self.chain):
                    own.add_level_root(path, ("animations",), label=level)
                for name in sorted(set(own.names())):
                    blob = own.try_read(name)
                    if blob:
                        parts.append(blob.decode("latin-1", "replace").lower())
            except Exception as exc:  # noqa: BLE001 - one unreadable level
                print(f"  {level}: level animations unreadable ({exc})", file=sys.stderr)
            self._texts[level] = "\n".join(parts)
        return self._texts[level]

    def __call__(self, level: str, weapon: str) -> bool:
        if weapon.lower() not in self.own_text(level):
            return False
        if level not in self._machines:
            try:
                self._machines[level] = self._machine_of(
                    level_animation_pool(self.chain, level, self.meshes))
            except Exception as exc:  # noqa: BLE001 - one unreadable level
                print(f"  {level}: level state machine unreadable ({exc})",
                      file=sys.stderr)
                self._machines[level] = None
        machine = self._machines[level]
        return machine is not None and chain_animates(machine, weapon)


def level_rig_hosts(pairs: list[tuple[str, str]], pair_levels: dict, library,
                    declared_by, *, chain_machine=None, animates=None,
                    ) -> tuple[dict[str, list[tuple[str, str]]],
                               list[tuple[str, str]]]:
    """Split `pairs` between the chain and the levels: `({level: pairs}, rest)`.

    A pair whose weapon the chain's library declares stays in `rest`. One it
    does not is built through the first level, in name order, that hands it
    out and whose load declares it (`declared_by(level)`, lower-case names);
    a pair no such level declares stays in `rest` too, and reports "no such
    weapon template" there: a kit naming a template nothing declares, which
    is the mod's data (Argyrokastro's `CarcanoSniper`, declared only by
    Nikolayevka). Two levels declaring the same weapon get the first one's
    rig: the viewer finds a rig by soldier and weapon, not by level.

    With `chain_machine` and `animates(level, weapon)` (`LevelAnimates`), a
    weapon the chain declares but whose states only a level adds is that
    level's too: no state of the chain's machine names it, and a level that
    hands it out animates it. Built from the chain, its rig had no clip and
    no arms (FHSWEurope's Krag, animated only by einunnabridge, 2026-10-20).
    A weapon some chain state animates stays the chain's."""
    hosts: dict[str, list[tuple[str, str]]] = {}
    rest: list[tuple[str, str]] = []
    # Keyed either way it was spelled (`kit_pair_levels` keeps the kit's).
    by_key = {(s.lower(), w.lower()): levels for (s, w), levels in pair_levels.items()}
    for pair in pairs:
        soldier, weapon = pair
        levels = by_key.get((soldier.lower(), weapon.lower()), [])
        if library.object(weapon) is not None:
            host = (chain_animated_host(levels, weapon, chain_machine, animates)
                    if animates is not None and chain_machine is not None else None)
        else:
            host = next((level for level in levels
                         if weapon.lower() in declared_by(level)), None)
        if host is None:
            rest.append(pair)
        else:
            hosts.setdefault(host, []).append(pair)
    return hosts, rest


def chain_animated_host(levels, weapon: str, chain_machine, animates) -> str | None:
    """The first of `levels`, in the order given, whose load animates a
    weapon the chain declares and its machine does not (`chain_animates`),
    or None (`level_rig_hosts`, `level_weapon_host`)."""
    if chain_animates(chain_machine, weapon):
        return None
    return next((level for level in levels if animates(level, weapon)), None)


def level_rig_context(chain: list[Path], level: str, meshes: ArchivePool,
                      textures: ArchivePool, objects: ArchivePool,
                      max_texture: int) -> dict:
    """`export_viewmodel`'s keywords for a rig as `level`'s load sees it.

    The chain's pools lent behind each of the level's own (`extend_from`
    shares the archives, it opens nothing): its scripts registered as a load
    runs them and its library built level first, its `StandardMesh/` and its
    images filling the chain's gaps (the bake's `mount_level_pools`), and its
    `animations/` ahead of the chain, where the state machine's includes find
    the copies only it ships."""
    import extract_map as em
    game_dir = chain[0].parent.parent if chain else Path()
    paths = em.find_level_archives(game_dir, chain[0].name, level, chain=chain)
    nearest = list(reversed(paths))   # nearest mod, newest patch first
    own_objects = ArchivePool()
    own_objects.extend_from(objects)
    em.add_level_run_objects(own_objects, chain, level)
    library = build_library(em.LevelFirst(own_objects))
    own_meshes = level_animation_pool(chain, level, meshes)
    for path in nearest:
        own_meshes.add_level_meshes(path, label=f"{level} meshes")
    own_textures = ArchivePool()
    own_textures.extend_from(textures)
    for path in nearest:
        own_textures.add_level(path, label=level)
    return dict(machine=state_machine(own_meshes), meshes=own_meshes,
                textures=own_textures, objects=own_objects, library=library,
                max_texture=max_texture)


KitPoseJob = tuple[str, tuple[str, ...]]


def kit_pose_plan(library: con_mod.ObjectLibrary,
                  machine: animstates.StateMachine,
                  levels: list[tuple[str, Path]], *, state: str = DEFAULT_STATE,
                  level_host=None, chain: list[Path] | None = None,
                  ) -> tuple[dict[KitPoseJob, list[str]], dict]:
    """The poses a player of this mod is ever seen in, as export jobs.

    Every kit a level binds, on every soldier a level dresses in it (the
    `game.setTeamSkin` beside the `game.setKit`), holding the first of
    `kit.pose_candidates` that poses -- the spawn weapon, else the next best.
    A job is a (soldier, candidates) pair, so kits that differ only in what
    they do not hold are one job: EoD's parachute twins, and FHSW's many
    variants of one loadout.

    A weapon the chain's state machine does not name can still be one a
    level declares, with its states in that level's own `animations/`:
    203 Hill's Japanese spawn holding `Arisaka30` (2026-10-15). With
    `level_host(kit_levels, weapon)`, such a weapon is a candidate too, posed
    through the level it names (`notes["hosts"]`, keyed on (soldier, weapon)
    lower-cased); without it, it is skipped as it always was, and the bots
    held whatever came next.

    Returns the jobs, each with the kits it stands for, and what could not be
    planned: live kits with nothing posable, and team skins that are not a
    `BFSoldier` template.
    """
    kits = kit_mod.collect(library)
    kit_mod.sweep_levels(kits, levels, library, chain=chain)
    posable = {name.lower(): name
               for name in machine.weapons(f"{UPPER_PREFIX}{state}")
               if library.object(name) is not None}
    jobs: dict[KitPoseJob, list[str]] = {}
    hosts: dict[tuple[str, str], str] = {}
    unposable: list[str] = []
    unknown: set[str] = set()
    for kit in sorted(kits.values(), key=lambda k: k.template.lower()):
        if not kit.live:
            continue
        own, hosted = posable, {}
        if level_host is not None:
            for name in [kit.primary, *kit.carried]:
                for held in kit.variants_of(name) or [name]:
                    if not held or held.lower() in posable or held.lower() in hosted:
                        continue
                    host = level_host(kit.levels, held)
                    if host is not None:
                        hosted[held.lower()] = host
            if hosted:
                own = {**posable}
                for name in [kit.primary, *kit.carried]:
                    for held in kit.variants_of(name) or [name]:
                        if held and held.lower() in hosted:
                            declared = library.object(held)
                            own[held.lower()] = declared.name if declared else held
        # One set per weapon a spawn can hand out: a kit whose spawn weapon
        # is rolled (`setRandomGeometries`) is seen holding each variant.
        sets = kit_mod.pose_candidate_sets(kit, own)
        if not sets:
            unposable.append(kit.template)
            continue
        for name in kit.soldiers:
            soldier = library.object(name)
            if soldier is None or soldier.kind.lower() != "bfsoldier":
                unknown.add(name)
                continue
            for candidates in sets:
                jobs.setdefault((soldier.name, candidates), []).append(kit.template)
                for weapon in candidates:
                    if weapon.lower() in hosted:
                        hosts.setdefault((soldier.name.lower(), weapon.lower()),
                                         hosted[weapon.lower()])
    return jobs, {"unposableKits": unposable, "unknownSoldiers": sorted(unknown),
                  "hosts": hosts}


def resolve_kit_poses(jobs, export) -> tuple[dict[KitPoseJob, str | None], dict]:
    """Pose every job with the first of its candidates that exports.

    A round at a time: every job's current candidate is exported (each
    distinct (soldier, weapon) once, across jobs and rounds), and a job whose
    candidate failed moves to its next one for the following round.
    `export(pairs)` returns a row per pair, with `error` when it failed.

    Returns the weapon each job resolved to (None when none of its candidates
    posed) and every row exported, keyed on (soldier, weapon) lowercased.
    """
    rows: dict[tuple[str, str], dict] = {}
    chosen: dict[KitPoseJob, str | None] = {}
    step = {job: 0 for job in jobs}
    while step:
        wanted: list[tuple[str, str]] = []
        for (soldier, candidates), index in step.items():
            pair = (soldier, candidates[index])
            if (soldier.lower(), pair[1].lower()) not in rows and pair not in wanted:
                wanted.append(pair)
        for row in export(wanted) if wanted else []:
            rows[(row["soldier"].lower(), row["weapon"].lower())] = row
        following: dict[KitPoseJob, int] = {}
        for job, index in step.items():
            soldier, candidates = job
            row = rows.get((soldier.lower(), candidates[index].lower()), {"error": "not exported"})
            if "error" not in row:
                chosen[job] = candidates[index]
            elif index + 1 < len(candidates):
                following[job] = index + 1
            else:
                chosen[job] = None
        step = following
    return chosen, rows


def level_weapon_host(levels, weapon: str, library: con_mod.ObjectLibrary,
                      declared_by, prefer: frozenset[str] | set[str] = frozenset(),
                      *, chain_machine=None, animates=None) -> str | None:
    """The level a weapon only levels declare is posed through, or None.

    The kit-pose library holds every level's own templates behind the
    chain's (`add_level_objects`), so a weapon whose template comes from a
    level's archive (`LEVEL_SOURCE`) is one no chain script declares; so is
    one it lacks altogether, which a level's load can still declare from a
    copy of the level further down the chain (Fall of Berlin's `Deploy_M-31`
    and its ammunition and flag, 2026-10-15). It is
    posed through the first of `levels` (the levels that hand it out; those
    in `prefer`, the exported ones, first, then by name) whose own load
    declares it (`declared_by(level)`, lower-case names), as its rig is
    (`level_rig_hosts`). A weapon no handing-out level declares has no host.

    A weapon the chain declares has none either, unless (with
    `chain_machine` and `animates`, `LevelAnimates`) no state of the chain's
    machine names it and a handing-out level's load animates it: it is
    posed through the first such level, in the same order, as its rig is.
    FHSWEurope's Krag had no third-person pose at all before (2026-10-20):
    no chain state, so not posable, and declared by the chain, so no host."""
    template = library.object(weapon)
    order = sorted(levels, key=lambda level: (level.lower() not in prefer,
                                              level.lower()))
    if template is not None and not LEVEL_SOURCE.match(template.source or ""):
        if chain_machine is None or animates is None:
            return None
        return chain_animated_host(order, weapon, chain_machine, animates)
    return next((level for level in order if weapon.lower() in declared_by(level)),
                None)


def kit_item_pairs(kits: dict, levels: set[str], library: con_mod.ObjectLibrary,
                   posable: dict[str, str], host, loadouts: dict | None = None
                   ) -> tuple[list[tuple[str, str]], dict[tuple[str, str], str]]:
    """Every (soldier, item) a `kits.json` hands out on `levels` that can be
    posed, as pose names: `(pairs, hosts)`.

    The same pairs the first-person rigs are built for (`kit_pair_levels`: a
    level copy's own items and each variant of a rolled one included). The
    player's third-person view on foot draws the body holding whichever of
    them is raised, so each needs its pose, not only the one a spawn holds.
    An item the chain's state machine names is spelled as it spells it; one
    only a level declares is posed through `host(levels, weapon)` and listed
    in `hosts` (keyed lower-cased); an item neither poses is left out, as
    `pose_candidates` leaves it out (a kit part, a pickup's ammo).

    With `loadouts`, each level's team soldiers holding whatever its kits
    hand out too: a dropped kit is anyone's (KITDROP-6), and the bots and the
    chase view draw the picker's own body holding it."""
    pairs: list[tuple[str, str]] = []
    hosts: dict[tuple[str, str], str] = {}
    seen: set[tuple[str, str]] = set()
    for (soldier, weapon), on in kit_pair_levels(kits, levels, loadouts).items():
        template = library.object(soldier)
        if template is None or template.kind.lower() != "bfsoldier":
            continue
        spelled = posable.get(weapon.lower())
        if spelled is None:
            where = host(on, weapon)
            if where is None:
                continue
            declared = library.object(weapon)
            spelled = declared.name if declared is not None else weapon
            hosts.setdefault((template.name.lower(), spelled.lower()), where)
        key = (template.name.lower(), spelled.lower())
        if key not in seen:
            seen.add(key)
            pairs.append((template.name, spelled))
    return pairs, hosts


def kit_pose_reuse(out: Path) -> dict[tuple[str, str], dict]:
    """The poses a `--delta` run may keep: (soldier, weapon) lower-cased ->
    the previous `poses-matrix.json` row, for every row without an `error`
    whose `<Soldier>__<Weapon>.pose.glb` and `.pose.report.json` are in `out`
    under the row's own spelling.

    The row is a copy with any `kits` list stripped: the run re-annotates the
    kits from its own jobs, exactly as a full run does, so a kit a new level
    adds reaches the matrix. The pose files themselves are deterministic, so
    what is on disk is what a rebuild would write; a changed exporter or
    chain is what the full (default) mode is for. A pair whose previous row
    is an error left no glb and is exported again, reporting the same
    finding a full run reports."""
    try:
        rows = json.loads((out / "poses-matrix.json").read_text()).get("pairs") or []
    except (OSError, ValueError):
        return {}
    reuse: dict[tuple[str, str], dict] = {}
    for row in rows:
        if not isinstance(row, dict) or "error" in row:
            continue
        soldier = str(row.get("soldier") or "")
        weapon = str(row.get("weapon") or "")
        stem = f"{soldier}__{weapon}"
        if not soldier or not weapon:
            continue
        if not ((out / f"{stem}.pose.glb").is_file()
                and (out / f"{stem}.pose.report.json").is_file()):
            continue
        reuse[(soldier.lower(), weapon.lower())] = \
            {key: value for key, value in row.items() if key != "kits"}
    return reuse


def never_animated(machine, weapon: str) -> str | None:
    """Why a level weapon with no stand-aim state is the mod's data, or None.

    A weapon no state of the level's machine (the chain's states plus the
    level's own animation files and hooks) so much as names was never
    animated by the mod: bryansk-1942's `SpawnradioDeploy`, a HandFireArms
    its own `Objects/` declares while its `animations/` only set the
    per-nation UseHandWeapon flags. A state that names the weapon and still
    poses nothing stays this reader's gap (the 203 Hill class)."""
    needle = weapon.lower()
    if any(needle in name for name in machine.states) or any(
            needle in name for name in machine.dropped):
        return None
    return ("no animation state in the chain or the level names it: the mod "
            "declares the weapon and animates it nowhere")


def kit_poses_exit(rows: dict[tuple[str, str], dict], unresolved: list,
                   wanted: list[tuple[str, str]]) -> tuple[int, list[dict], list[dict]]:
    """`(exit code, level failures, item failures)` of a `--kit-poses` run.

    2 when a weapon a level declares and hands out has no pose (a row posed
    through a level, `level`, with an `error`): that is this pipeline's gap,
    the 203 Hill class, and it stops the recipe. 1 for findings in the mod's
    data: a (soldier, kit) job none of whose candidates poses, or an item of
    `wanted` that does not (a stand-aim clip the install does not hold; for
    a level's weapon, `absent`: the level's state names a clip no archive
    holds). 0 otherwise."""
    level_failed = [row for row in rows.values()
                    if "error" in row and row.get("level") and not row.get("absent")]
    item_failed = [rows[(s.lower(), w.lower())] for s, w in wanted
                   if "error" in rows.get((s.lower(), w.lower()), {"error": "not exported"})
                   and not (rows.get((s.lower(), w.lower()), {}).get("level")
                            and not rows[(s.lower(), w.lower())].get("absent"))]
    code = 2 if level_failed else 1 if (unresolved or item_failed) else 0
    return code, level_failed, item_failed


_level_pose_state: dict = {}


def _init_level_pose_worker(state: dict) -> None:
    """A forked worker's start: the parent's pools, with a file handle of its
    own on every archive (`ArchivePool.reopen`)."""
    _level_pose_state.clear()
    _level_pose_state.update(state)
    for pool in state["pools"]:
        pool.reopen()


def export_level_poses(level: str, pairs: list[tuple[str, str]], *, chain: list[Path],
                       pools: tuple, options: dict, out: Path | None,
                       gaits_root: Path | None) -> tuple[list[dict], dict | None]:
    """Pose `pairs` as `level`'s load sees them (`level_rig_context`): the
    level's scripts first, its `animations/` ahead of the chain's, its meshes
    and images behind. Returns a row per pair, each naming the `level`, and
    the gait manifest of the posed weapons' grips written under
    `gaits_root/<level>` (`merge_level_gaits` takes it into the tree)."""
    meshes, textures, objects = pools
    try:
        context = level_rig_context(chain, level, meshes, textures, objects,
                                    options["max_texture"])
    except Exception as exc:  # noqa: BLE001 - one unreadable level
        return [{"soldier": s, "weapon": w, "level": level,
                 "error": f"{level}: level load failed ({exc})"} for s, w in pairs], None
    rows: list[dict] = []
    for soldier, weapon in pairs:
        try:
            row = export_pose(soldier, weapon, out=out, **context,
                              state=options["state"], frame=options["frame"],
                              gait_mode=options["gait_mode"], split=options["split"],
                              monolithic=options["monolithic"])
        except Exception as exc:  # noqa: BLE001 - counted, and it stops the recipe
            row = {"soldier": soldier, "weapon": weapon, "error": str(exc)}
            # The level's own machine has the state, and no third-person clip
            # survives on it: the clip it names is in no archive (ANIM-16), so
            # the game has no pose either. Latakia's `RPG29` copies the
            # Panzershreck's states with `3p/Panzershreck/3PStandAimUpper
            # Panzershreck.baf`, which nothing ships. The mod's data.
            state = context["machine"].state(f"{UPPER_PREFIX}{options['state']}{weapon}")
            if state is not None and state.clip_3p() is None:
                row["absent"] = "its third-person clip is in no archive"
            else:
                # The state was declared by a copy the engine deleted again:
                # palembang's level hooks clone the whole knife and single-shot
                # families for Deploy_47mmType1mobile_HandFireArms, and every
                # substituted clip path (`3p/Deploy_47mm.../...baf`) is in no
                # archive, so the clone never survives (ANIM-16). The game has
                # no pose either -- the mod's data, not this reader's gap.
                why = context["machine"].dropped.get(
                    f"{UPPER_PREFIX}{options['state']}{weapon}".lower())
                if why is None:
                    why = never_animated(context["machine"], weapon)
                if why is not None:
                    row["absent"] = why
        row["level"] = level
        rows.append(row)
    posed = [row for row in rows if "error" not in row]
    gaits = None
    if posed and options["gait_mode"] == "shared" and gaits_root is not None:
        try:
            gaits = write_shared_gaits(
                context["machine"], context["meshes"], context["library"],
                sorted({r["soldier"] for r in posed}, key=str.lower),
                sorted({r["weapon"] for r in posed}, key=str.lower), gaits_root / level)
        except Exception as exc:  # noqa: BLE001 - the poses stand without their grips
            print(f"  {level}: gait grips not baked ({type(exc).__name__}: {exc}); "
                  "its weapons play the Colt's torso", file=sys.stderr)
    return rows, gaits


def _export_level_pose_task(task: tuple) -> tuple[list[dict], dict | None]:
    level, pairs = task
    state = _level_pose_state
    return export_level_poses(level, pairs, chain=state["chain"], pools=state["pools"],
                              options=state["options"], out=state["out"],
                              gaits_root=state["gaits_root"])


def merge_level_gaits(out: Path, level_root: Path, manifest: dict,
                      weapons: list[str]) -> list[str]:
    """Take a level-posed weapon's grip into `out/gaits/`: its upper bundle
    when the tree has none of that name, its `weaponGrip` row, and its own
    rate and hand-over (`stateMachine`). A grip the tree already holds is the
    chain's and stays (the chain's clip folder of that name). Returns the
    weapons the level's machine gave no grip; their bodies play the Colt's
    torso, as any weapon without one does (`foot-body.js`)."""
    dest = out / GAIT_ASSET_DIR
    changed: dict = {"grips": {}, "weaponGrip": {},
                     "stateMachine": {"weaponSpeeds": {}, "weaponThen": {}}}
    gripless: list[str] = []
    machine = manifest.get("stateMachine") or {}
    for weapon in weapons:
        grip = (manifest.get("weaponGrip") or {}).get(weapon)
        bundle = (manifest.get("grips") or {}).get(grip) if grip else None
        target = dest / f"{grip}.gait.glb" if grip else None
        if grip is None or (bundle is None and not target.exists()):
            gripless.append(weapon)
            continue
        if not target.exists():
            dest.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(level_root / bundle, target)
        changed["grips"][grip] = f"{GAIT_ASSET_DIR}/{grip}.gait.glb"
        changed["weaponGrip"][weapon] = grip
        for key in ("weaponSpeeds", "weaponThen"):
            value = (machine.get(key) or {}).get(weapon)
            if value:
                changed["stateMachine"][key][weapon] = value
    if changed["weaponGrip"]:
        write_gaits_manifest(out, changed)
    return gripless


def export_hosted_rows(by_level: dict[str, list[tuple[str, str]]], *, args,
                       chain: list[Path], context: dict, out: Path | None) -> list[dict]:
    """Every level's pairs through its own load, one level a task, in forked
    workers when there is more than one level (each load is the chain's
    library again, so the workers are capped by its size); the levels' grips
    merged into `out/gaits/` after, in this process."""
    import tempfile
    options = {"state": args.state, "frame": args.frame, "max_texture": args.max_texture,
               "gait_mode": args.gaits, "split": args.split, "monolithic": args.monolithic}
    pools = (context["meshes"], context["textures"], context["objects"])
    levels = sorted(by_level)
    print(f"{sum(map(len, by_level.values()))} poses of weapons only a level "
          f"declares or animates, through {len(levels)} levels' loads", file=sys.stderr)
    with tempfile.TemporaryDirectory(prefix="level-gaits-") as scratch:
        gaits_root = Path(scratch) if out is not None else None
        tasks = [(level, by_level[level]) for level in levels]
        jobs = memory_capped_jobs(args.jobs, len(tasks), max(400 << 20, resident_bytes()),
                                  available_bytes())
        if jobs > 1:
            state = {"chain": chain, "pools": pools, "options": options, "out": out,
                     "gaits_root": gaits_root}
            with forked_workers(jobs, _init_level_pose_worker, (state,)) as executor:
                answers = list(executor.map(_export_level_pose_task, tasks))
        else:
            answers = [export_level_poses(level, pairs, chain=chain, pools=pools,
                                          options=options, out=out, gaits_root=gaits_root)
                       for level, pairs in tasks]
        rows: list[dict] = []
        for level, (answered, gaits) in zip(levels, answers):
            for row in answered:
                print_pose_row(row)
            rows += answered
            if gaits is not None and out is not None:
                weapons = sorted({r["weapon"] for r in answered if "error" not in r},
                                 key=str.lower)
                for weapon in merge_level_gaits(out, gaits_root / level, gaits, weapons):
                    print(f"  no 3P gait grip through {level}: {weapon}", file=sys.stderr)
    return rows


def extract_kit_poses(args, chain: list[Path], context: dict) -> int:
    """`--kit-poses`: plan, export, and write the matrix and gait files.

    Only the levels this mod ships are swept. A level it inherits has its
    dossier filed under the mod that ships it, and a page dressing that
    level's soldiers looks in that mod's tree: Desert Combat Final's copy of
    Wake is vanilla's Wake.

    With `args.kits` and `args.maps`, every item those kits hand out on the
    exported levels is posed as well (`kit_item_pairs`). A weapon only a
    level declares is posed through that level (`level_weapon_host`,
    `export_hosted_rows`), and one of those that fails exits 2
    (`kit_poses_exit`).
    """
    machine, library = context["machine"], context["library"]
    levels = [(name, path) for name, path in discover_levels(chain)
              if path.is_relative_to(chain[0])]
    exported: set[str] = set()
    if args.maps is not None:
        exported = {entry["name"].lower() for entry in json.loads(args.maps.read_text())}
    declared: dict[str, set[str]] = {}

    def declared_by(level: str) -> set[str]:
        if level not in declared:
            try:
                declared[level] = level_declared(chain, level)
            except Exception as exc:  # noqa: BLE001 - one unreadable level
                print(f"  {level}: level scripts unreadable ({exc})", file=sys.stderr)
                declared[level] = set()
        return declared[level]

    # A weapon the chain declares and only a level animates is posed through
    # that level too (`chain_animated_host`): einunnabridge's Krag.
    animates = LevelAnimates(chain, context["meshes"])

    def host(levels_of, weapon: str) -> str | None:
        return level_weapon_host(levels_of, weapon, library, declared_by, exported,
                                 chain_machine=machine, animates=animates)

    jobs, notes = kit_pose_plan(library, machine, levels, state=args.state,
                                level_host=host, chain=chain)
    hosts: dict[tuple[str, str], str] = dict(notes["hosts"])
    items: list[tuple[str, str]] = []
    if args.kits is not None and args.maps is not None:
        posable = {name.lower(): name
                   for name in machine.weapons(f"{UPPER_PREFIX}{args.state}")
                   if library.object(name) is not None}
        loadouts_path = (getattr(args, "loadouts", None)
                         or args.maps.parent / "_shared" / "loadouts.json")
        loadouts = (json.loads(loadouts_path.read_text())
                    if loadouts_path.exists() else None)
        items, item_hosts = kit_item_pairs(json.loads(args.kits.read_text()), exported,
                                           library, posable, host, loadouts)
        for key, level in item_hosts.items():
            hosts.setdefault(key, level)
    if args.soldiers is not None:
        keep = {s.lower() for s in args.soldiers}
        jobs = {job: kits for job, kits in jobs.items() if job[0].lower() in keep}
        items = [pair for pair in items if pair[0].lower() in keep]
    if args.weapons is not None:
        keep = {w.lower() for w in args.weapons}
        narrowed: dict[KitPoseJob, list[str]] = {}
        for (soldier, candidates), kits in jobs.items():
            kept = tuple(w for w in candidates if w.lower() in keep)
            if kept:
                narrowed.setdefault((soldier, kept), []).extend(kits)
        jobs = narrowed
        items = [pair for pair in items if pair[1].lower() in keep]
    soldiers = sorted({soldier for soldier, _ in jobs} | {soldier for soldier, _ in items},
                      key=str.lower)
    print(f"{args.mod}: {len(jobs)} (soldier, kit) poses to find for "
          f"{len(soldiers)} soldiers on its {len(levels)} levels", file=sys.stderr)
    if items:
        print(f"  and {len(items)} (soldier, item) poses the kits hand out on the "
              f"{len(exported)} exported levels", file=sys.stderr)
    for name in notes["unknownSoldiers"]:
        print(f"  team skin is no soldier template: {name}", file=sys.stderr)
    for name in notes["unposableKits"]:
        print(f"  kit carries nothing posable: {name}", file=sys.stderr)

    args.out.mkdir(parents=True, exist_ok=True)
    if args.split:
        report_rigs(write_rigs(soldiers, context["meshes"], context["textures"],
                               context["objects"], library, args.out,
                               args.max_texture))

    # `--delta`: a pair whose pose, report and clean matrix row are already in
    # the tree is kept, not exported — its previous matrix row stands in for
    # the export's (the outputs are deterministic, so they are equal), under
    # the pair's exact spelling: a respelled pair re-exports, because a full
    # run would write the new spelling beside the old file.
    reuse = (kit_pose_reuse(args.out)
             if getattr(args, "delta", False) else {})

    def export(pairs: list[tuple[str, str]]) -> list[dict]:
        """The chain's pairs in `export_rows`, a level's through its load."""
        kept: list[dict] = []
        if reuse:
            fresh: list[tuple[str, str]] = []
            for pair in pairs:
                row = reuse.get((pair[0].lower(), pair[1].lower()))
                if row is not None and row.get("soldier") == pair[0] \
                        and row.get("weapon") == pair[1]:
                    kept.append(dict(row))
                else:
                    fresh.append(pair)
            if kept:
                print(f"  --delta: {len(kept)} poses already in {args.out}, kept",
                      file=sys.stderr)
            pairs = fresh
        own = [pair for pair in pairs if (pair[0].lower(), pair[1].lower()) not in hosts]
        rows = export_rows(own, args=args, chain=chain, context=context, out=args.out,
                           levels=True) if own else []
        by_level: dict[str, list[tuple[str, str]]] = {}
        for pair in pairs:
            level = hosts.get((pair[0].lower(), pair[1].lower()))
            if level is not None:
                by_level.setdefault(level, []).append(pair)
        if by_level:
            rows += export_hosted_rows(by_level, args=args, chain=chain,
                                       context=context, out=args.out)
        return rows + kept

    chosen, rows = resolve_kit_poses(jobs, export)
    left = [pair for pair in items if (pair[0].lower(), pair[1].lower()) not in rows]
    for row in export(left) if left else []:
        rows[(row["soldier"].lower(), row["weapon"].lower())] = row

    # The kits each exported pose stands for, so the matrix says why it exists.
    kits_of: dict[tuple[str, str], set[str]] = {}
    for (soldier, _candidates), weapon in chosen.items():
        if weapon is not None:
            kits_of.setdefault((soldier.lower(), weapon.lower()), set()).update(
                jobs[(soldier, _candidates)])
    for key, row in rows.items():
        if key in kits_of:
            row["kits"] = sorted(kits_of[key], key=str.lower)

    posed = [row for row in rows.values() if "error" not in row]
    if args.gaits == "shared" and posed:
        # A level's weapons took their grips from their own load above; the
        # chain's machine names none of them.
        chain_posed = [row for row in posed if not row.get("level")]
        if chain_posed:
            write_shared_gaits(context["machine"], context["meshes"], library,
                               sorted({r["soldier"] for r in chain_posed}, key=str.lower),
                               sorted({r["weapon"] for r in chain_posed}, key=str.lower),
                               args.out)
    merge_matrix(args.out, list(rows.values()), soldiers,
                 sorted({r["weapon"] for r in posed}, key=str.lower), [],
                 state=args.state, frame=args.frame)

    unresolved = sorted((job for job, weapon in chosen.items() if weapon is None),
                        key=lambda job: (job[0].lower(), job[1]))
    fell_back = sum(1 for (s, c), w in chosen.items() if w is not None and w != c[0])
    code, level_failed, item_failed = kit_poses_exit(rows, unresolved, items)
    through = sum(1 for row in posed if row.get("level"))
    print(f"\n{len(posed)} poses for {len(chosen) - len(unresolved)}/{len(chosen)} "
          f"(soldier, kit) jobs, {fell_back} on a later candidate, {through} through "
          f"a level's load; matrix in {args.out / 'poses-matrix.json'}", file=sys.stderr)
    for soldier, candidates in unresolved:
        print(f"  unposed: {soldier} with none of {', '.join(candidates)} "
              f"(kits {', '.join(jobs[(soldier, candidates)])})", file=sys.stderr)
    for row in item_failed:
        print(f"  item unposed: {row['soldier']} + {row['weapon']}: "
              f"{row.get('error')}", file=sys.stderr)
    for row in level_failed:
        print(f"  level weapon unposed: {row['soldier']} + {row['weapon']} "
              f"(through {row['level']}): {row['error']}", file=sys.stderr)
    if unresolved or item_failed:
        print(f"kit-pose findings: {len(unresolved)} jobs and {len(item_failed)} "
              f"items with no pose (the mod's data)", file=sys.stderr)
    if level_failed:
        print(f"{len(level_failed)} pairs a level declares the weapon of and no "
              f"pose was built for: exit 2", file=sys.stderr)
    return code


# -- CLI -------------------------------------------------------------------- #

POSE_INDEX_FORMAT = "bf1942-pose-index/1"


def write_pose_index(out: Path) -> dict:
    """`index.json` in a poses tree: the stem of every pose it holds, split by
    kind -- `recipe` for a `<Soldier>__<Pose>.pose.json` recipe (the split
    tree, `pose-compose.js` composes it), `glb` for a monolithic
    `.pose.glb`.

    What the viewer resolves a (soldier, pose) pair through, case-blind and
    before it asks for any file: the engine finds a template whatever its
    case (LOAD-7), while a tree's files carry whichever spelling the
    extractor was handed -- FHSW's `GermanSoldier__MP40` for a kit that holds
    `Mp40`, its `FrenchSoldier__Mas36` for a level that dresses
    `frenchsoldier`. It also says which tree holds a pair at all, so a mod
    tree's own single-file pose is found ahead of vanilla's recipe for the
    same pair. Rewritten from the directory listing every run, so it is
    always the set of files actually there.
    """
    recipes = sorted(p.name[:-len(".pose.json")] for p in out.glob("*.pose.json"))
    glbs = sorted(p.name[:-len(".pose.glb")] for p in out.glob("*.pose.glb"))
    index = {"format": POSE_INDEX_FORMAT, "recipe": recipes, "glb": glbs}
    (out / "index.json").write_text(json.dumps(index, indent=1) + "\n")
    return index


def report_rigs(rigs: dict[str, dict]) -> dict[str, dict]:
    """Print the rig pass's summary to stderr; return it."""
    total = sum(rig.get("bytes", 0) for rig in rigs.values())
    print(f"rigs: {len(rigs)} soldiers, {total / 1048576:.1f} MB "
          f"(the poses that name them are what this replaces)",
          file=sys.stderr)
    for soldier, rig in sorted(rigs.items()):
        if "error" in rig:
            print(f"  error:  {soldier}: {rig['error']}", file=sys.stderr)
        elif rig.get("texturesMissing"):
            print(f"  {soldier}: {len(rig['texturesMissing'])} textures "
                  f"missing", file=sys.stderr)
    return rigs


def report_body(label: str, body: dict | None) -> dict:
    """Print a shared body bundle's summary to stderr; return it (or `{}`)."""
    body = body or {}
    print(f"{label} body clips: {len(body.get('clips', {}))} "
          f"-> {body.get('asset')}", file=sys.stderr)
    for name, why in sorted((body.get("absent") or {}).items()):
        print(f"  absent: {name}: {why}", file=sys.stderr)
    for name, why in sorted((body.get("errors") or {}).items()):
        print(f"  error:  {name}: {why}", file=sys.stderr)
    return body


def main() -> int:
    ap = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("pairs", nargs="*",
                    help="soldier weapon [soldier weapon ...]")
    ap.add_argument("--game-dir", type=Path, default=DEFAULT_GAME_DIR)
    ap.add_argument("--mod", default="bf1942")
    ap.add_argument("--out", type=Path,
                    default=Path(__file__).resolve().parent / "out")
    ap.add_argument("-j", "--jobs", type=int, default=1,
                    help="parallel workers for pose export (default: 1)")
    ap.add_argument("--match-side", action="store_true",
                    help="with --matrix: only pair soldiers with weapons of their side (Allied/Axis)")
    ap.add_argument("--match-faction", action="store_true",
                    help="with --matrix: only pair soldiers with weapons of their faction/nation")
    ap.add_argument("--state", default=DEFAULT_STATE,
                    help="upper-body state family (default: StandAim, which "
                         "also packs the crouch and lie stance clips; any "
                         "other family exports that single still)")
    ap.add_argument("--frame", type=int, default=0)
    ap.add_argument("--gaits", choices=GAIT_MODES, default="shared",
                    help="where the locomotion timelines go. shared (default): "
                         "one set of clip files under gaits/, retargeted by "
                         "bone name; embed: a copy inside every pose .glb; "
                         "none: stance stills only")
    ap.add_argument("--max-texture", type=int, default=1024)
    ap.add_argument("--matrix", action="store_true",
                    help="verify every soldier against every weapon")
    ap.add_argument("--export", action="store_true",
                    help="with --matrix: also write every .glb")
    ap.add_argument("--soldiers", nargs="*", default=None,
                    help="restrict to these soldiers (--matrix or --seat-poses; "
                         "default: every BfSoldier the mod declares)")
    ap.add_argument("--weapons", nargs="*", default=None,
                    help="with --matrix: restrict the columns to these weapons. "
                         "A mod's armoury is not vanilla's 28 — EoD declares 77 "
                         "weapons with a stand-aim state, and the full product "
                         "is a long run for a sample of it.")
    ap.add_argument("--shared-assets", action="store_true",
                    help="write every shared companion file and nothing else: the "
                         "lower bundle, one bundle per grip, the parachute body "
                         "clips, the canopy, the swim, death, explosion "
                         "and climb clips. The pose .glb files and "
                         "poses-matrix.json are not touched, which makes this "
                         "the whole re-extraction a change to the shared "
                         "timelines needs.")
    ap.add_argument("--gaits-only", action="store_true",
                    help="write only the gait files: gaits/lower.gait.glb "
                         "(the locomotion and stance loops and the stance "
                         "transitions), one bundle per grip (the torso halves, "
                         "the transitions' torsos, fire and reload) and their "
                         "keys merged into gaits/gaits.json. The pose .glb "
                         "files, the parachute, canopy, swim, death and "
                         "explosion bundles and poses-matrix.json are not "
                         "touched.")
    ap.add_argument("--parachute", action="store_true",
                    help="write only the parachute shared assets — the body "
                         "clip bundle (gaits/parachute.gait.glb) and the canopy "
                         "(gaits/parachute.canopy.glb) — and merge their two "
                         "keys into gaits/gaits.json. Both are weapon- and "
                         "soldier-independent, so this is the whole of them; "
                         "nothing else in the pose tree is touched.")
    ap.add_argument("--swim", action="store_true",
                    help="write only the swim body clips "
                         "(gaits/swim.gait.glb) and merge that one key into "
                         "gaits/gaits.json. Weapon- and soldier-independent — "
                         "every swim state names a clip under "
                         "animations/3P_NoWeapon/ — so this is the whole of it.")
    ap.add_argument("--die", action="store_true",
                    help="write only the death body clips "
                         "(gaits/die.gait.glb) and merge that one key into "
                         "gaits/gaits.json. Weapon- and soldier-independent, "
                         "so this is the whole of it.")
    ap.add_argument("--explosion", action="store_true",
                    help="write only the explosion body clips, a soldier a "
                         "blast throws (gaits/explosion.gait.glb), and merge "
                         "that one key into gaits/gaits.json. Weapon- and "
                         "soldier-independent, so this is the whole of it.")
    ap.add_argument("--climb", action="store_true",
                    help="write only the ladder's body clips "
                         "(gaits/climb.gait.glb) and merge that one key into "
                         "gaits/gaits.json. Weapon- and soldier-independent, "
                         "so this is the whole of it.")
    ap.add_argument("--faces", action="store_true",
                    help="write only faces/: each soldier's animated head, "
                         "the face states' clips and faces/faces.json. "
                         "Touches nothing else in the pose tree")
    ap.add_argument("--handsign", action="store_true",
                    help="write only gaits/handsign.gait.glb, the seven hand "
                         "signs a shout plays (RADIO-3), and merge its key "
                         "into gaits/gaits.json")
    ap.add_argument("--hit", action="store_true",
                    help="write only the hit body clips, the torso's flinch "
                         "when a soldier is hurt and lives "
                         "(gaits/hit.gait.glb), and merge that one key into "
                         "gaits/gaits.json. Weapon- and soldier-independent, "
                         "so this is the whole of it.")
    ap.add_argument("--seat-poses", action="store_true",
                    help="extract every passenger-seat pose (Ub_PassengerInX / "
                         "Lb_PassengerInX) the mod ships, one .glb per soldier per "
                         "pose. Named after the seat, not a weapon — "
                         "USSoldier__PassengerInWilly.pose.glb — so map.html looks "
                         "them up straight off extras.seat.poseAnimation.")
    ap.add_argument("--split", action="store_true",
                    help="also write the split tree: one poses/rigs/<Soldier>."
                         "rig.glb per soldier (the body, face, hands, skeleton, "
                         "binds and textures — the half every pose of that "
                         "soldier re-embeds) and one <Soldier>__<Pose>.pose.json "
                         "recipe per pose (the rest pose, the stance clips, the "
                         "weapon's hand attachment and the gait references). "
                         "The monolithic .glb files are written as well, so both "
                         "trees exist while the viewer migrates per consumer.")
    ap.add_argument("--kit-poses", action="store_true",
                    help="export the poses a player of this mod is ever seen "
                         "in: every kit a level binds, on every soldier a level "
                         "dresses in it, holding the weapon he spawns with (the "
                         "next item the kit carries when that one will not "
                         "pose). One pose per (soldier, kit) rather than the "
                         "full --matrix product, which for FHSW is tens of "
                         "thousands. Writes poses-matrix.json and the gait "
                         "companion files; --soldiers/--weapons narrow it")
    ap.add_argument("--kits", type=Path, default=None,
                    help="with --kit-poses and --maps: this kits.json "
                         "(extract_kits.py); every item its kits hand out on "
                         "a level in --maps is posed too, for the player's "
                         "third person")
    ap.add_argument("--maps", type=Path, default=None,
                    help="with --kit-poses --kits: the maps.json whose levels "
                         "are exported")
    ap.add_argument("--loadouts", type=Path, default=None,
                    help="with --kit-poses --kits --maps: also pose each level's "
                         "team soldiers with every item its kits hand out, a "
                         "dropped kit being anyone's (KITDROP-6); default "
                         "<maps dir>/_shared/loadouts.json when it exists")
    ap.add_argument("--delta", action="store_true",
                    help="with --kit-poses: keep every pose whose .pose.glb, "
                         "report and clean poses-matrix.json row are already "
                         "in --out and export only what is missing; the matrix "
                         "merges and the kept rows' kit lists are refreshed. "
                         "For adding levels to a finished tree — a changed "
                         "exporter or chain needs the full default run")
    ap.add_argument("--index-only", action="store_true",
                    help="write only --out's index.json (every pose's stem, "
                         "recipe or glb, which the viewer resolves pairs "
                         "through case-blind) from the files already there, "
                         "without reading the game. Every other mode writes "
                         "it too when it finishes")
    ap.add_argument("--split-only", action="store_true",
                    help="with --split: write the rigs and the recipes and no "
                         "monolithic .glb at all. This is the cutover — it is "
                         "only safe once every reader takes the recipe path.")
    ap.add_argument("--graft", action="store_true",
                    help="the pairs are weapons the state machine never names "
                         "(Desert Combat's Mortar_weap): write a graft recipe "
                         "per pair, the weld alone, which the viewer hangs on "
                         "the pose the soldier already held (export_graft)")
    args = ap.parse_args()
    if args.split_only:
        args.split = True
    args.monolithic = not args.split_only
    if args.split and args.gaits == "embed":
        # A recipe is the pose in data; an embedded gait timeline is megabytes
        # of it. The split tree's gaits are the shared companion files, and the recipe
        # names them the same way a monolithic glb's `gaitAssets` does.
        ap.error("--split writes the gaits as companion files: use --gaits shared "
                 "(the default), or drop --split")

    if args.index_only:
        if not args.out.is_dir():
            ap.error(f"--index-only: no such poses tree: {args.out}")
        index = write_pose_index(args.out)
        print(f"{args.out / 'index.json'}: {len(index['recipe'])} recipes, "
              f"{len(index['glb'])} glbs", file=sys.stderr)
        return 0

    if not args.matrix and not args.kit_poses and not args.seat_poses \
            and not args.parachute and not args.swim and not args.die \
            and not args.explosion and not args.hit and not args.handsign \
            and not args.climb \
            and not args.faces \
            and not args.shared_assets and not args.gaits_only and (
            not args.pairs or len(args.pairs) % 2):
        ap.error("give soldier/weapon pairs, or --matrix, or --kit-poses, "
                 "or --seat-poses, or --parachute, or --swim, or --die, "
                 "or --explosion, or --hit, or --climb, or --shared-assets, "
                 "or --gaits-only")
    if (args.kits is None) != (args.maps is None) or (args.kits and not args.kit_poses):
        ap.error("--kits and --maps go together, with --kit-poses")
    if args.loadouts is not None and (args.kits is None or not args.loadouts.exists()):
        ap.error("--loadouts needs --kits and --maps, and an existing file")
    if args.delta and not args.kit_poses:
        ap.error("--delta goes with --kit-poses")
    if args.delta and args.split:
        ap.error("--delta reuses monolithic .pose.glb files; it does not "
                 "know the split tree. Drop --split/--split-only")

    game_dir = args.game_dir.expanduser()
    chain = mod_chain(game_dir, args.mod)
    meshes, textures, objects, _game = build_pools(chain, [])
    if args.kit_poses:
        # A level binds kits it declares in its own archive (FHSW 1,397 of
        # them); they have to be in the library before the kits are collected.
        # The levels also hold the only copy of some weapons' textures.
        level_paths = discover_levels(chain)
        add_level_objects(objects, level_paths)
        add_level_textures(textures, level_paths)
    library = build_library(objects)
    machine = state_machine(meshes)

    context: dict[str, Any] = dict(
        machine=machine, meshes=meshes, textures=textures,
        objects=objects, library=library, state=args.state,
        frame=args.frame, max_texture=args.max_texture,
        gait_mode=args.gaits, split=args.split, monolithic=args.monolithic)

    if args.shared_assets:
        args.out.mkdir(parents=True, exist_ok=True)
        soldiers = soldier_templates(library)
        if args.soldiers is not None:
            keep = {s.lower() for s in args.soldiers}
            soldiers = [s for s in soldiers if s.lower() in keep]
        weapons = [w for w in machine.weapons(f"{UPPER_PREFIX}{args.state}")
                   if library.object(w) is not None]
        if args.weapons is not None:
            keep = {w.lower() for w in args.weapons}
            weapons = [w for w in weapons if w.lower() in keep]
        shared = write_shared_gaits(machine, meshes, library, soldiers,
                                   weapons, args.out)
        if shared:
            print(f"shared timelines: 1 lower + {len(shared['grips'])} grips "
                  f"for {len(shared['weaponGrip'])} weapons; families "
                  f"{[key for key, _lo, _up in SHARED_TIMELINES]}",
                  file=sys.stderr)
            for key, why in sorted(shared["errors"].items()):
                print(f"  error:  {key}: {why}", file=sys.stderr)
        chute = write_parachute_assets(
            machine, meshes, textures, objects, library, soldiers, args.out,
            max_texture=args.max_texture)
        body = chute["body"] or {}
        print(f"parachute body clips: {len(body.get('clips', {}))} "
              f"-> {body.get('asset')}", file=sys.stderr)
        for name, why in sorted((body.get("absent") or {}).items()):
            print(f"  absent: {name}: {why}", file=sys.stderr)
        for name, why in sorted((body.get("errors") or {}).items()):
            print(f"  error:  {name}: {why}", file=sys.stderr)
        print(f"canopy: {len(chute['canopy'].get('clips', {}))} clips, attach "
              f"{chute['canopy'].get('attach')} -> "
              f"{chute['canopy'].get('asset')}", file=sys.stderr)
        for name, why in sorted((chute["canopy"].get("errors") or {}).items()):
            print(f"  error:  canopy {name}: {why}", file=sys.stderr)
        if chute["canopy"].get("absent"):
            print(f"  absent: canopy: {chute['canopy']['absent']}", file=sys.stderr)
        swim = write_swim_assets(machine, meshes, library, soldiers, args.out)
        swim_body = swim["body"] or {}
        print(f"swim body clips: {len(swim_body.get('clips', {}))} "
              f"-> {swim_body.get('asset')}", file=sys.stderr)
        for name, why in sorted((swim_body.get("absent") or {}).items()):
            print(f"  absent: {name}: {why}", file=sys.stderr)
        for name, why in sorted((swim_body.get("errors") or {}).items()):
            print(f"  error:  {name}: {why}", file=sys.stderr)
        die = write_die_assets(machine, meshes, library, soldiers, args.out)
        die_body = report_body("death", die["body"])
        blast = write_explosion_assets(machine, meshes, library, soldiers,
                                       args.out)
        blast_body = report_body("explosion", blast["body"])
        hit = write_hit_assets(machine, meshes, library, soldiers, args.out)
        hit_body = report_body("hit", hit["body"])
        climb = write_climb_assets(machine, meshes, library, soldiers,
                                   args.out)
        climb_body = report_body("climb", climb["body"])
        # A mod that deletes the hand signs bakes none; data, not a failure.
        report_body("hand sign", write_handsign_assets(
            machine, meshes, library, soldiers, args.out)["body"])
        return 0 if (shared and body.get("asset")
                     and (chute["canopy"].get("asset")
                          or chute["canopy"].get("absent"))
                     and swim_body.get("asset")
                     and die_body.get("asset")
                     and blast_body.get("asset")
                     and hit_body.get("asset")
                     and climb_body.get("asset")) else 1

    if args.gaits_only:
        args.out.mkdir(parents=True, exist_ok=True)
        soldiers = soldier_templates(library)
        if args.soldiers is not None:
            keep = {s.lower() for s in args.soldiers}
            soldiers = [s for s in soldiers if s.lower() in keep]
        weapons = [w for w in machine.weapons(f"{UPPER_PREFIX}{args.state}")
                   if library.object(w) is not None]
        if args.weapons is not None:
            keep = {w.lower() for w in args.weapons}
            weapons = [w for w in weapons if w.lower() in keep]
        shared = write_shared_gaits(machine, meshes, library, soldiers,
                                   weapons, args.out)
        if not shared:
            return 1
        machine_meta = shared.get("stateMachine", {})
        print(f"gait files: 1 lower + {len(shared['grips'])} grips for "
              f"{len(shared['weaponGrip'])} weapons; transitions "
              f"{list(STANCE_TRANSITIONS + LOWER_ACTIONS)}; actions "
              f"{[UPPER_PREFIX + f for f in UPPER_ACTIONS]}", file=sys.stderr)
        for weapon, speeds in sorted(machine_meta.get("weaponSpeeds", {}).items()):
            print(f"  rate of its own: {weapon} {speeds}", file=sys.stderr)
        for grip, names in sorted(machine_meta.get("absent", {}).items()):
            print(f"  declared, no clip: {grip} {names}", file=sys.stderr)
        for key, why in sorted(shared["errors"].items()):
            print(f"  error:  {key}: {why}", file=sys.stderr)
        return 0

    if args.die:
        args.out.mkdir(parents=True, exist_ok=True)
        summary = write_die_assets(machine, meshes, library,
                                   soldier_templates(library), args.out)
        return 0 if report_body("death", summary["body"]).get("asset") else 1

    if args.faces:
        args.out.mkdir(parents=True, exist_ok=True)
        soldiers = soldier_templates(library)
        if args.soldiers is not None:
            keep = {s.lower() for s in args.soldiers}
            soldiers = [s for s in soldiers if s.lower() in keep]
        faces = write_face_assets(machine, soldiers, meshes, textures, objects,
                                  library, args.out, args.max_texture)
        print(f"faces: {len(faces['soldiers'])} heads, "
              f"{len(faces['bundles'])} clip bundles, "
              f"{len(faces['states'])} states, "
              f"{len(faces['bodyStates'])} body states name one",
              file=sys.stderr)
        for who, why in sorted(faces["errors"].items()):
            print(f"  error:  {who}: {why}", file=sys.stderr)
        return 0 if faces["soldiers"] else 1

    if args.handsign:
        args.out.mkdir(parents=True, exist_ok=True)
        summary = write_handsign_assets(machine, meshes, library,
                                        soldier_templates(library), args.out)
        return 0 if report_body("hand sign", summary["body"]).get("asset") else 1

    if args.hit:
        args.out.mkdir(parents=True, exist_ok=True)
        summary = write_hit_assets(machine, meshes, library,
                                   soldier_templates(library), args.out)
        return 0 if report_body("hit", summary["body"]).get("asset") else 1

    if args.climb:
        args.out.mkdir(parents=True, exist_ok=True)
        summary = write_climb_assets(machine, meshes, library,
                                     soldier_templates(library), args.out)
        return 0 if report_body("climb", summary["body"]).get("asset") else 1

    if args.explosion:
        args.out.mkdir(parents=True, exist_ok=True)
        summary = write_explosion_assets(machine, meshes, library,
                                         soldier_templates(library), args.out)
        return 0 if report_body("explosion", summary["body"]).get("asset") else 1

    if args.swim:
        args.out.mkdir(parents=True, exist_ok=True)
        summary = write_swim_assets(machine, meshes, library,
                                    soldier_templates(library), args.out)
        body = summary["body"] or {}
        print(f"swim body clips: {len(body.get('clips', {}))} "
              f"-> {body.get('asset')}", file=sys.stderr)
        for name, why in sorted((body.get("absent") or {}).items()):
            print(f"  absent: {name}: {why}", file=sys.stderr)
        for name, why in sorted((body.get("errors") or {}).items()):
            print(f"  error:  {name}: {why}", file=sys.stderr)
        return 0 if body.get("asset") else 1

    if args.parachute:
        args.out.mkdir(parents=True, exist_ok=True)
        summary = write_parachute_assets(
            machine, meshes, textures, objects, library,
            soldier_templates(library), args.out,
            max_texture=args.max_texture)
        body = summary["body"] or {}
        canopy = summary["canopy"]
        print(f"parachute body clips: {len(body.get('clips', {}))} "
              f"-> {body.get('asset')}", file=sys.stderr)
        for name, why in sorted((body.get("absent") or {}).items()):
            print(f"  absent: {name}: {why}", file=sys.stderr)
        for name, why in sorted((body.get("errors") or {}).items()):
            print(f"  error:  {name}: {why}", file=sys.stderr)
        print(f"canopy: {len(canopy.get('clips', {}))} clips, attach "
              f"{canopy.get('attach')} -> {canopy.get('asset')}",
              file=sys.stderr)
        for name, why in sorted((canopy.get("errors") or {}).items()):
            print(f"  error:  {name}: {why}", file=sys.stderr)
        return 0 if (body.get("asset")
                     and (canopy.get("asset") or canopy.get("absent"))) else 1

    if args.graft:
        args.out.mkdir(parents=True, exist_ok=True)
        failures = 0
        for soldier, weapon in zip(args.pairs[::2], args.pairs[1::2]):
            try:
                result = export_graft(soldier, weapon, machine=machine,
                                      meshes=meshes, library=library, out=args.out)
            except PoseError as exc:
                print(f"{soldier} + {weapon}: {exc}", file=sys.stderr)
                failures += 1
                continue
            print(f"{soldier} + {weapon}: graft -> {result['recipe']}", file=sys.stderr)
        return 1 if failures else 0

    if args.seat_poses:
        return extract_seat_poses(machine, meshes, textures, objects, library,
                                  args)

    if args.kit_poses:
        return extract_kit_poses(args, chain, context)

    if args.matrix:
        declared = machine.weapons(f"{UPPER_PREFIX}{args.state}")
        soldiers = soldier_templates(library)
        weapons = [w for w in declared if library.object(w) is not None]
        skipped = [w for w in declared if library.object(w) is None]
        if args.soldiers is not None:
            keep = {s.lower() for s in args.soldiers}
            soldiers = [s for s in soldiers if s.lower() in keep]
        if args.weapons is not None:
            keep = {w.lower() for w in args.weapons}
            weapons = [w for w in weapons if w.lower() in keep]
            skipped = [w for w in skipped if w.lower() in keep]
        if not soldiers or not weapons:
            ap.error("--soldiers/--weapons matched nothing in this mod's "
                     f"{len(soldier_templates(library))} soldiers / "
                     f"{len(declared)} {args.state} weapons")

        roster, _, _ = roster_mod.build(library, discover_levels(chain))
        target_pairs = []
        for soldier in soldiers:
            s_entry = roster.entry(soldier)
            s_sides = set(s_entry.get("sides", []))
            s_facs = set(s_entry.get("factions", []))
            for weapon in weapons:
                w_entry = roster.entry(weapon)
                w_sides = set(w_entry.get("sides", []))
                w_facs = set(w_entry.get("factions", []))
                if args.match_faction:
                    if not (s_facs and w_facs and (s_facs & w_facs)):
                        continue
                elif args.match_side:
                    if not (s_sides and w_sides and (s_sides & w_sides)):
                        continue
                target_pairs.append((soldier, weapon))

        if args.export and args.split:
            # Before the poses that name them, once per soldier rather than once
            # per pair: eight rigs for vanilla's eight soldiers against its 224
            # pairs, and a `-j` worker writing the same bytes is wasted work.
            report_rigs(write_rigs(soldiers, meshes, textures, objects, library,
                                   args.out, args.max_texture))
        rows = export_rows(target_pairs, args=args, chain=chain, context=context,
                           out=args.out if args.export else None)
        args.out.mkdir(parents=True, exist_ok=True)
        if args.export and args.gaits == "shared":
            shared = write_shared_gaits(
                machine, meshes, library, soldiers, weapons, args.out)
            if shared:
                print(f"shared gait clips: 1 lower + {len(shared['grips'])} "
                      f"grips for {len(shared['weaponGrip'])} weapons",
                      file=sys.stderr)
            chute = write_parachute_assets(
                machine, meshes, textures, objects, library, soldiers,
                args.out, max_texture=args.max_texture)
            body = chute["body"] or {}
            print(f"parachute: {len(body.get('clips', {}))} body clips, "
                  f"canopy {chute['canopy'].get('asset')}", file=sys.stderr)
        rows = merge_matrix(args.out, rows, soldiers, weapons, skipped,
                            state=args.state, frame=args.frame)
        failures = sum(1 for r in rows if "error" in r)
        print(f"\n{len(rows) - failures}/{len(rows)} pairs resolved; "
              f"matrix in {args.out / 'poses-matrix.json'}", file=sys.stderr)
        return 1 if failures else 0

    failures = 0
    pairs = list(zip(args.pairs[::2], args.pairs[1::2]))
    if args.split:
        args.out.mkdir(parents=True, exist_ok=True)
        report_rigs(write_rigs(sorted({s for s, _w in pairs}), meshes, textures,
                               objects, library, args.out, args.max_texture))
    if args.gaits == "shared":
        # A one-pair run still has to leave the companion files next to the pose, or
        # the viewer has a `gaitAssets` pointing at nothing.
        args.out.mkdir(parents=True, exist_ok=True)
        write_shared_gaits(machine, meshes, library,
                           sorted({s for s, _w in pairs}),
                           sorted({w for _s, w in pairs}), args.out)
    for soldier, weapon in pairs:
        try:
            result = export_pose(soldier, weapon, out=args.out, **context)
        except PoseError as exc:
            print(f"{soldier} + {weapon}: {exc}", file=sys.stderr)
            failures += 1
            continue
        m = result["metrics"]
        print(f"{soldier} + {weapon}: palm R {m.get('palmR')} m, "
              f"L {m.get('palmL')} m -> {result.get('glb')}", file=sys.stderr)
    return 1 if failures else 0


# The engine's own seat poses, for the seats that name none. `BFSoldierTemplate
# ::init` resolves all three by name (lnxded `0x0827acaf`/`0x0827acff`/
# `0x0827ad4f`, stored at template +0x294/+0x298/+0x29c) and
# `BFSoldier::setUseSeat` (`0x08271950`) spends them like this:
#
#   upper body := the seat's own `seatAnimationUpperBody`, else `Ub_SitInVehicle`
#   lower body := the seat's own `seatAnimationLowerBody`,
#                 else `Lb_StandInVehicle` when the seat is
#                      `c_SeatShowStandingSoldier`,
#                 else `Lb_SitInVehicle`
#
# Every driver's seat in the game takes the default pair: `WillySeat`,
# `KubelwagenSeat`, `ShermanBrowningSeat` and 50 others declare `seatFlags` and
# no animation at all, which is why the driver has never had a glb to load.
# These are exported under the same `<Soldier>__<Pose>.pose.glb` naming as a
# declared seat pose, so the viewer's lookup path is one path, not two.
DEFAULT_SEAT_POSES: tuple[tuple[str, str], ...] = (
    ("Ub_SitInVehicle", "Lb_SitInVehicle"),
    ("Ub_SitInVehicle", "Lb_StandInVehicle"),
)


LOWER_PREFIX = "Lb_"
STANDING_FLAG = "c_seatshowstandingsoldier"


def resolve_seat_states(template: con_mod.ObjectTemplate,
                        machine: animstates.StateMachine | None = None,
                        ) -> tuple[str, str]:
    """The (upper, lower) animation states one SeatObject actually plays.

    `BFSoldier::setUseSeat` (lnxded `0x08271950`) in full. The seat's own two
    strings win where it declares them; where it does not, the soldier
    template's three defaults do, and which lower default depends on one flag.
    This is not `Lb_Stand`: no path in `setUseSeat` reaches a standing-on-the-
    ground state, and the two branches that pick a default read template
    +0x294 (`Lb_SitInVehicle`) and +0x29c (`Lb_StandInVehicle`), resolved by
    name in `BFSoldierTemplate::init` at `0x0827acaf` and `0x0827ad4f`.

    **A name the state machine does not have falls back to the same default.**
    A seat may name a state the game never shipped: Road to Rome's two
    `M3GMCPassengerSeat`s ask for `Ub_PassengerInM3GMC`/`Lb_PassengerInM3GMC`,
    which no `AnimationStates` file in any mod declares — the mod's own
    `AnimationStatesMod.con` is read (vanilla's `AnimationStates.con` ends with
    `run AnimationStatesMod`, and it contributes XPack1's 178 other states), it
    simply never defines these two. The engine's own answer is to leave the
    slot alone: `setAnimationState` (`0x0826cee0`) calls `findState`
    (`0x08328610`), gets -1 and returns at `0x0826cf12` without writing, so an
    M3GMC passenger keeps whatever he was playing. We cannot export "whatever
    he was playing", and exporting nothing would draw an empty seat that the
    game fills, so each half that cannot resolve drops to the engine default
    for that half. The substitution is not silent: `discover_seat_poses`
    reports it and `seat-poses.json` records it.
    """
    def known(name: str | None) -> bool:
        return bool(name) and (machine is None or machine.state(name) is not None)

    upper = template.seat_animation_upper_body
    if not known(upper):
        upper = "Ub_SitInVehicle"
    lower = template.seat_animation_lower_body
    if not known(lower):
        standing = any(f.strip().lower() == STANDING_FLAG
                       for f in template.seat_flags)
        lower = "Lb_StandInVehicle" if standing else "Lb_SitInVehicle"
    return upper, lower


def seat_pose_name(upper: str, lower: str) -> str:
    """The asset name for one resolved pair, and the viewer's lookup key.

    The upper half names it, as it always has (`Ub_PassengerInWilly` ->
    `PassengerInWilly`), because in vanilla every seat that declares an upper
    declares the matching lower. A pair whose halves disagree — a Kettenkrad
    driver sitting in the Hanomag's legs, or the engine's own default upper
    over `Lb_StandInVehicle` — carries both, so two genuinely different poses
    cannot land on one file. `Lb_Stand` is treated as no lower at all, which
    is how a mod that declares only the upper half used to be named.
    """
    upper_suffix = upper[len(UPPER_PREFIX):] if upper.startswith(UPPER_PREFIX) else upper
    lower_suffix = lower[len(LOWER_PREFIX):] if lower.startswith(LOWER_PREFIX) else lower
    if lower_suffix in (upper_suffix, "Stand"):
        return upper_suffix
    return f"{upper_suffix}-{lower_suffix}"


def discover_seat_poses(library: con_mod.ObjectLibrary,
                        machine: animstates.StateMachine | None = None,
                        ) -> list[tuple[str, str]]:
    """Every (upperState, lowerState) pair the mod's seats resolve to.

    One entry per distinct pair, in declaration order, each run through
    `resolve_seat_states` — so a seat that declares nothing at all (every
    driver's seat in vanilla: `WillySeat`, `KubelwagenSeat`, 50 more) yields
    the engine's own `Ub_SitInVehicle`/`Lb_SitInVehicle`, which is the pose
    that was missing and the reason a driver was never drawn.

    A mod that pairs halves from two different seats (Black Medal's
    `Ub_PassengerInWilly` with `Lb_PassengerInHanomag`) keeps that pair rather
    than being corrected towards a matching one: it is what the game plays,
    and `seat_pose_name` now gives it a file of its own instead of colliding
    with the Willys'.

    Pass `machine` and a seat naming a state the game never declared drops to
    the engine's default for that half instead of producing a pose name that
    can only fail; the substitutions come back in `seat_substitutions`.
    """
    seen: list[tuple[str, str]] = []
    for template in library.objects.values():
        if template.kind.lower() != "seatobject":
            continue
        pair = resolve_seat_states(template, machine)
        if pair not in seen:
            seen.append(pair)
    return seen


def seat_substitutions(library: con_mod.ObjectLibrary,
                       machine: animstates.StateMachine,
                       ) -> list[tuple[str, str, str]]:
    """(seat, declared state, state used instead) for every name the game lacks.

    Worth printing rather than swallowing: a seat asking for a state no mod
    declares is a bug in that mod's content, and the reader should be told
    which pose the occupant is wearing in its place.
    """
    out: list[tuple[str, str, str]] = []
    for template in library.objects.values():
        if template.kind.lower() != "seatobject":
            continue
        upper, lower = resolve_seat_states(template, machine)
        for declared, used in ((template.seat_animation_upper_body, upper),
                               (template.seat_animation_lower_body, lower)):
            if declared and machine.state(declared) is None:
                out.append((template.name, declared, used))
    return out


# One seat pose's export: a fork of this process shares the archives, the
# machine and the library, and its own file handles come from `reopen`.
SEAT_WORKER_BYTES = 400 << 20
_seat_state: dict = {}


def _seat_pose_answer(task: tuple, context: dict) -> tuple:
    """`(result, error)` for one (upper, lower, soldier) export."""
    upper, lower, soldier = task
    try:
        return export_seat_pose(soldier, upper, lower, **context), None
    except PoseError as exc:
        return None, str(exc)


def _init_seat_worker(state: dict) -> None:
    _seat_state.clear()
    _seat_state.update(state)
    for pool in state["pools"]:
        pool.reopen()


def _seat_pose_task(task: tuple) -> tuple:
    return _seat_pose_answer(task, _seat_state["context"])


def extract_seat_poses(machine, meshes, textures, objects, library,
                       args) -> int:
    """Export one seat-pose glb per soldier per discovered pose name."""
    poses = discover_seat_poses(library, machine)
    if not poses:
        print("no seat poses found in this mod", file=sys.stderr)
        return 0
    substitutions = seat_substitutions(library, machine)
    for seat, declared, used in substitutions:
        print(f"{seat}: no {declared} in the state machine; using {used}",
              file=sys.stderr)
    soldiers = soldier_templates(library)
    if args.soldiers is not None:
        keep = {s.lower() for s in args.soldiers}
        soldiers = [s for s in soldiers if s.lower() in keep]
    args.out.mkdir(parents=True, exist_ok=True)
    if args.split:
        rigs = write_rigs(soldiers, meshes, textures, objects, library,
                          args.out, args.max_texture)
        report_rigs(rigs)
    # Every (pose, soldier) export is independent: it writes its own glb and
    # reads the archives, the machine and the library built above. With `-j`
    # above one they run in forked workers (`forked_workers`); the answers come
    # back in task order, so the log and the manifest read the same as a serial
    # pass.
    tasks = [(upper, lower, soldier) for upper, lower in poses for soldier in soldiers]
    context = dict(machine=machine, meshes=meshes, textures=textures, objects=objects,
                   library=library, frame=args.frame, max_texture=args.max_texture,
                   split=args.split, monolithic=args.monolithic, out=args.out)
    failures = 0
    manifest = []

    def report(task: tuple, answer: tuple) -> None:
        nonlocal failures
        upper, lower, soldier = task
        pose_name = seat_pose_name(upper, lower)
        result, error = answer
        if error is not None:
            failures += 1
            print(f"{soldier} / {pose_name}: {error}", file=sys.stderr)
            return
        manifest.append({"soldier": soldier, "pose": pose_name,
                         "upperState": upper, "lowerState": lower,
                         "glb": result.get("glb"),
                         "recipe": result.get("recipe")})
        if "error" in result:
            failures += 1
            print(f"{soldier} / {pose_name}: {result['error']}", file=sys.stderr)
        else:
            # A `--split-only` pass writes no glb, so name the recipe
            # instead: `-> None` on every line of a split run reads as a
            # failure and is not one.
            print(f"{soldier} / {pose_name} -> "
                  f"{result.get('glb') or result.get('recipe')}", file=sys.stderr)

    jobs = memory_capped_jobs(args.jobs, len(tasks), SEAT_WORKER_BYTES, available_bytes())
    if jobs > 1:
        print(f"{len(tasks)} seat poses in {jobs} workers", file=sys.stderr)
        state = {"pools": (meshes, textures, objects), "context": context}
        with forked_workers(jobs, _init_seat_worker, (state,)) as executor:
            for task, answer in zip(tasks, executor.map(_seat_pose_task, tasks)):
                report(task, answer)
    else:
        for task in tasks:
            report(task, _seat_pose_answer(task, context))
    (args.out / "seat-poses.json").write_text(json.dumps(
        {"poses": manifest,
         "substitutions": [{"seat": s, "declared": d, "used": u}
                           for s, d, u in substitutions]}, indent=2))
    total = len(soldiers) * len(poses)
    ok = total - failures
    print(f"\n{ok}/{total} seat poses resolved; "
          f"manifest in {args.out / 'seat-poses.json'}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    # Every glb this wrote moves its textures into the shared store
    # (optimise_mesh.py, features/mesh-asset-size); `--no-optimise` opts out.
    from optimise_mesh import run_then_optimise
    default_out = Path(__file__).resolve().parent / "out"
    code = run_then_optimise(main, default_out)
    # Whatever the mode wrote, the tree's pose index is rewritten from what
    # is on disk now (`write_pose_index`).
    pre = argparse.ArgumentParser(add_help=False)
    pre.add_argument("--out", type=Path, default=default_out)
    known, rest = pre.parse_known_args(sys.argv[1:])
    if known.out.is_dir() and not {"-h", "--help"} & set(rest) \
            and (any(known.out.glob("*.pose.glb")) or any(known.out.glob("*.pose.json"))):
        write_pose_index(known.out)
    raise SystemExit(code)
