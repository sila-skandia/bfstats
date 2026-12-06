# Hand-weapon part placement

**Status:** fixed in the exporter (`bf42/pose.py` `hand_weapon_part`,
`bf42/assemble.py`), and live in all eleven trees: weapon models re-extracted
or patched, 3,651 baked poses and 547 levels patched in place
(`patch_weapon_parts.py`). The rollout record is at the end.

![FHSWEurope British soldier with the SG44 rifle-grenade, the baked pose before (left: hands empty, the rifle reversed behind his arm) and after](sg44-before-after.png)

## The report (2026-11-28)

The owner, watching the Secret Weapons recording `5txd9vj8ap` (Hellendoorn):
"they're holding the knife on their sleeve, not in their hand".

## What was wrong

A hand weapon's `.ske` is rooted at `Bip01 R Hand`, and the engine draws each
of its parts at the hand times `rest(root)^-1 . rest(bone)`: the main geometry
at the main bone (`useSkeletonPartAsMain`), a part declared with
`bindToSkeletonPart <bone>` at that bone. A third-person pose welds the weapon
with `pose.weapon_attachment(clip_posed=True)`, which is `W . CLIP_WORLD_YAW`:
the weapon's geometry meets its skeleton through a half turn about Y.

The model exporter placed a bound part at the bone's parsed rest relative to
the main bone (`skeleton.relative`, in the Z-mirror convention `ske.parse`
reads). Against geometry that meets the skeleton through a half turn, that is
the right place mirrored in X. Welding the weapon at the part's own bone gives
the parsed rest conjugated by the X mirror instead (yaw x Z mirror);
`tests/test_weapon_grip.py` holds the identity for the two SW knives and the
Johnson's magazine.

The two differ only for a part off the weapon's YZ plane or turned about an
axis other than X. Most parts are on it (a K98's clip, a Thompson's drum), so
the fault hid. Secret Weapons' `CommandoKnife` and `EliteKnife` are the
extreme case: `Base` (the main bone) sits at the hand's origin, and the whole
blade hangs off `Mag`, 6 cm to the side of it. The blade went to the wrist.

`extract_viewmodel.py` had found the same rule for first-person rigs
(`_under_grip`, FHSW's bolt rifles' GUNBODY roll) and set every bound part
itself, so first person was right all along. It now uses the shared function.

## How it was checked

Right palm to the nearest weapon vertex, standing aim (the pose exporter's
palm, the weapon welded each way; `weld_metrics` measures the main geometry):

| Weapon | Parsed rest (before) | At its own bone (after) |
|---|---|---|
| XPack2 `EliteKnife` (German Elite) | 10.5 cm | 1.1 cm |
| XPack2 `CommandoKnife` (British Commando) | 11.8 cm | 1.3 cm |
| bf1918 `Axe` | 11.4 cm | 3.0 cm |
| FHSWEurope `SG44Grenade` | 7.0 cm | 3.0 cm |
| FHSWEurope `M18_57mm_RLR` | 6.0 cm | 2.0 cm |
| vanilla `KnifeAllies` (single bone, unaffected) | 1.4 cm | 1.4 cm |

Side magazines, in the weapon's own frame (x is across the gun): before, the
Johnson's (+0.089 m) and the FG42's (`Gewehr42`, +0.069 m) stood on one side
and the MP18's (-0.110 m) on the other. After, all three are on the same side
(-0.124, -0.133, -0.145 m), the left, where the real guns carry them.

On the live page after the rollout the blade is at (0.0915, 0.0205, 0.0766)
in the hand's frame, the engine's place, the handle in the fist.

The live page before the fix (`5txd9vj8ap`, 42 s, the studio probe): the blade
0.121 m from the hand bone at (-0.0256, -0.0034, 0.1183) in the hand's frame,
which is the old weld exactly; the engine's place is (0.0915, 0.0205, 0.0766),
beside vanilla's knife bone at (0.0867, 0.0213, 0.0634).

## Blast radius

Every hand weapon with a bound part off its centre plane, measured as the
largest vertex move of any part (5 mm threshold, `features` scratch survey):
bf1942 15 weapons, XPack1 18, XPack2 21, bf1918 72, DC Final 27, Desert
Combat 26, EoD 27, FH 60, FHSW 201, FHSWEurope 209, GCMOD 15. The biggest:
FHSW's `SG44Grenade` family (2.2 m: the whole rifle hangs off GUNBODY, so it
was mirrored about the main bone), the M18 recoilless rifle (45 cm), the
Johnson's magazine (21 cm), the FG42's (20 cm), the knives (13 cm).

They reach three kinds of published file:

- the weapon models (`<Weapon>.glb`, through the content store), which the
  recipe poses weld at load: re-extracted;
- the baked poses (`<Soldier>__<Weapon>.pose.glb`), which carry their weapon
  inside: patched;
- the level bakes, whose kit pickups carry their weapons: patched.

## `patch_weapon_parts.py`

Brings a glb baked before the fix to the bytes a re-bake would write, without
the re-bake. A bound part's node holds `P . B` (its `.con` placement times the
bone's rest), so it is right-multiplied by `B^-1 . rule(B)`, with `B` read from
the weapon's `.ske` through the mod's templates and the main bone found as the
exporter finds it. That is exact whatever `P` is: a few FHSW and GCMOD
grenades give a bound part a position of its own (FHSW's `MillsGrenadePigg`
at x = -0.266, GCMOD's `FragnadeSimple` at x = 1.0), where conjugating the
whole node would have thrown it up to 2 m. Checked against fresh bakes: the
SW knife models agree to 1e-7, an FHSWEurope `SG44Grenade` pose to 2e-7.

The exporter marks a part it placed by the rule (`extras.handWeaponPart`), and
the patcher marks what it moves, so a second run changes nothing. First-person
rigs are skipped.

## Rollout (2026-11-28)

The owner, asked whether it was really a bug in the other mods: "if it's a
bug it's a bug", so every tree. The picture at the top settled it for FHSW:
its rifles hang their whole body off GUNBODY, 0.23 m from the main bone, and
the baked poses held them reversed behind the arm with empty hands.

Every live file was patched or re-extracted against what is live, staged in
`~/.cache/weapon-parts-stage` and published with `publish-mesh-delta.py
--root <stage> --hash`; the local trees here are partial and their manifests
had drifted from the live ones, so nothing was published from them.

| Layer | How | Count |
|---|---|---|
| Weapon models, vanilla, XPack1, XPack2, FH, GCMOD | re-extracted (`extract_models.py`), optimised, stored, rows merged into the live manifest | 15 + 18 + 21 + 60 + 15 weapons |
| Weapon models, EoD, DC, DC Final, bf1918, FHSW, FHSWEurope | the live glbs patched (a re-extract would have added or dropped per-level variants the live rows do not list) | 27 + 28 + 77 + 72 + 207 + 215 glbs |
| Baked poses | the live `.pose.glb` patched, by store blob where the tree's index maps it | 3,651 poses (bf1942 112, XPack1 154, XPack2 184, EoD 9, DC 3, DC Final 28, GCMOD 8, FH 130, bf1918 382, FHSW 1,268, FHSWEurope 1,383) |
| Level bakes | the live `scene.glb` patched (its kit pickups), `.gz` and `.br` rewritten | 547 levels, 124,289 parts (bf1942 7, XPack2 4, FH 9, DC 18, DC Final 21, EoD 49 of 50, bf1918 92, FHSW 120, FHSWEurope 227); XPack1 and GCMOD place no such kit |

Which weapons: those whose parts move 5 mm or more. A level was taken when its
`scene.json` places or spawns such a weapon or a kit that carries one; the
patcher then moves every hand-weapon part in it, the sub-5 mm ones too. A
level with only sub-5 mm parts keeps them until its next bake.

The re-extracted models carry committed exporter work that had not been
published: `fireArms.ammoType`, `barrelsDeclared` and `addRootSpeed`, which
the page's HUD already reads.

## Retail tie-break (2026-12-06)

The rule above was found by measuring grips. The server binary now settles it.
`AnimatedBundle::updateAnimations` (lnxded; Mac 000c6938) sets each child bound
with `bindToSkeletonPart` to `rotateToRef2Axis . L . rotateToRef2Axis`. L is the
bone's **local** matrix: `+8` of its bone record, which `Skeleton::transform`
(0x08349160) leaves alone while it writes the skeleton-space matrix to `+0x48`.
`rotateToRef2Axis` is diag(-1, 1, -1): a half turn about Y, set up by the static
initializer at 0x0826F730. Neither the bone nor the root is tested by name.
`useSkeletonPartAsMain` (0x0826DEC0) only sets a flag and reads no argument. A
flagged bundle (a `HandFireArms` root, since `FireArmsTemplate` derives from
`AnimatedBundleTemplate`) stands itself at
`rotateToRef2Axis . (bone 1) . (bone 0)`, using bone 1 whatever the script
names.

In the parsed convention that is `pose.hand_weapon_part` of the bone's own
transform. `assemble._bind_pose` now places every rigid bound part that way.
`is_hand_weapon_skeleton` and its `Bip01 R Hand` test are gone, and so is the
"relative to the main bone" step.

- **Base game and both expansions:** all 223 bound parts are unchanged, because
  each sits directly under the main bone.
- **Mods:** about 40 parts move.
  - GCMOD's grenades, A295, Flechette, Kylan and Razor bind their whole body to
    the main bone itself: 11 to 15 cm.
  - FH's Springfield sniper roots at `dummyROT` and binds below `BaseNo4`: 16
    and 21 cm.
  - FH's and FHSWEurope's Stens, G43s and VK1-5 have a main bone that isn't
    orthonormal, so inverting it was inexact: 0.2 to 4 cm.
  - DC's M203 roots at `Bip01 R Ha`, so the old name test missed it: 0.4 cm.

The exporter marks such a node `handWeaponPart: "local"`. `patch_weapon_parts.py`
moves a node marked `true` (the 2026-11-28 rule) or unmarked on to this rule.
It hasn't been run: the mods' published models take it at their next import or
patch.
