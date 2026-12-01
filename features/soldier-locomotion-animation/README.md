# Soldier locomotion animation

**Status: on `main` since 2026-09-16.** `02cc5f5a` added the extractor and the
pose page, and `644ebed2` added the replay's gait selection in
`viewer/gait-select.js`. This line used to call the work a prototype on branch
`claude/soldier-locomotion-anim`.

The replay player renders every soldier as one rigid mid-run still that never
changes while the figure translates across the map. This is the investigation
of why, and a working end-to-end prototype of the fix on the pose page.

---

## 1. The answer: the animation is real, baked, and already parsed

Every question about "does BF1942 ship skeletal animation" was already settled
in this repo before this session. Recording it here because it is the load-bearing
fact and it is spread across four files:

- **`.baf` is baked keyframe data, not runtime IK.** `bf42/baf.py` carries a
  complete, measured reverse-engineering of the format: per-bone, per-frame
  quaternion + translation, RLE-compressed, 1.15 fixed point for rotations and
  `1/2^precision` for positions. Nothing is procedural. There is a clip to play.
  *Corrected 2026-09-29: "nothing is procedural" holds for the clip data only.
  At run time the engine adds a third-person aim pitch and lean, ledger ANIM-5
  and lines 375 to 399 of
  [`handweapon-view-and-deviation.md`](../bf1942-engine-reference/subsystems/handweapon-view-and-deviation.md),
  and IK that keeps a seated soldier's hands on the controls,
  [`skeleton-ik.md`](../bf1942-engine-reference/subsystems/skeleton-ik.md).*
  *Corrected 2026-09-29: positions divide by `2^precision - 1`, not
  `2^precision`. Ledger BAF-1 records it, and `bf42/baf.py` has matched the
  engine since 2026-09-16.*
- **`animations.rfa` holds 1,154 `.baf` clips**, 1,153 of which parse cleanly
  with this repo's own reader (the one failure,
  `Weapons/MedPack/MedPackFire.baf`, is corrupt in the shipped game). **None has
  a single frame.**
- **`bf42/animstates.py` already replays the state machine** that says which
  clip a given (state, weapon) plays, including the `copyState` / `copyState2`
  donor sharing — which is why the K98 correctly answers with the **No4's**
  `3PRunUpperNo4.baf`, and the prototype gets that for free.
- **`bf42/gltf.py` already writes multi-keyframe skinned clips.** The flags in
  every level scene are a real 49-frame `.baf` playback.

So there was never a format gap or an extraction gap. The gap was that
`extract_pose.py` sampled **one frame** of **three idle states** and wrote them
as deliberately constant two-key clips. `features/bf1942-3d-models/parity-audit/animation.md`
§"Gap 2" states this exactly; this work is that gap closed for locomotion.

### The playback rule

From the engine, via `features/bf1942-engine-reference/ledger.md` **ANIM-1**:
`AnimationStateMachineInstance::updateState` advances a **normalized** phase by
`dt * speed`, and `applyOnSkeleton` slerps frames `int(phase * N) % N` and `+1`.

Two consequences the extractor now depends on:

- **`speed` is cycles per second, so a clip's period is `1 / |speed|`** — the
  frame count sets resolution, not duration. 13-frame `3PRunLower` at 1.60 is a
  0.625 s stride; 24-frame `3PWalkLower` at 1.00 is a 1 s one.
- **The cycle wraps frame N-1 back to frame 0.** The export therefore writes
  N+1 keyframes with the last repeating the first, so a three.js `LoopRepeat`
  action seams exactly where the engine's `%` does.

Rates come from the state machine after `animations/3pAnimationsTweaking.con`
has replaced them (ledger ANIM-3), which `animstates.py` already honours.

### The clips are in place; there is no root motion to strip

Measured on `3PRunLower.baf`: the `Bip01` root translation stays at
(-0.02, +0.01, -0.93) +- 3 cm across all 13 frames. The X/Y wobble is body sway,
the Z is the vertical bob, and there is no forward drift — the engine moves the
object and the clip animates in place. A replay player can translate the figure
along its recorded path and play the clip on top with nothing to cancel out.

The bob has **two minima per cycle**, which is what identifies the 13-frame run
clip as a **full two-step stride** rather than a single step.

---

## 2. Two clips per gait, not one

The engine runs the lower and upper body as **two independent state machines
with independent phases**. Their bone sets are disjoint — 11 lower (`Bip01`,
pelvis, legs, `Spine Root`) against 44 upper (`Bip01 Spine` out to the
fingertips), 55 together, which is exactly the 55 the existing stance clips
cover.

The export mirrors that: each gait ships as `<gait>.lower` + `<gait>.upper`.
Two `AnimationMixer` actions at full weight compose rather than contend, and
nothing has to be resampled.

This is not a stylistic choice. A composite clip needs one period, and the two
halves do not always share one:

| state pair | lower | upper |
|---|---|---|
| `Lb_RunForward` / `Ub_RunForward<W>` (3P) | 1.60 | 1.60 |
| `Lb_StrafeLeft` / `Ub_StrafeLeft<W>` | 1.30 | 1.00 |
| `Lb_RunForward` / `Ub_RunForwardThompson` (**1P**) | 1.60 | **1.40** |

A 1.6-against-1.4 pair only repeats after 7 lower cycles (5 s). Splitting the
halves also gives the replay viewer what it will actually need: **running legs
under an aiming upper body**, which is what the game shows and what one fused
clip cannot express.

> Doc nit for the engine ledger: **ANIM-3** cites `Ub_RunForwardThompson` as
> "0.7 -> 1.40". 1.40 is the **`set1pAnimationSpeed`** value; the third-person
> state is `set3pAnimationSpeed Ub_RunForwardThompson 1.60`. Both lines are in
> the shipped tweak files; the ledger entry names only one.

---

## 3. What was built

### Extractor

**`tools/bf1942-models/extract_pose.py`**

- `GAITS` table: `run` / `walk` / `crouchwalk` / `crawl` ->
  (`Lb_RunForward`, `RunForward`) and so on. Table-driven; adding
  `Lb_StrafeLeft`, the jumps, the deaths or the ladder is one row each.
- `clip_timeline(animation, speed, skeleton)` — every frame aligned into mesh
  space via the existing `pose.align_clip_roots`, plus the period `1/|speed|`.
  A negative speed reverses the frames after frame 0, which is what
  `Lb_RunBackward` (the forward clip at -1.60) means.
- `timeline_tracks(frames, period, joint_nodes)` — N+1 evenly spaced keys, the
  last repeating the first.
- `resolve_gait` / `collect_gaits` — the same shape as the stance path, but a
  gait a mod lacks is **reported, not raised**, so one missing crouch clip never
  fails a pair.
- `gait_grip` / `gait_assets` — which shared bundle a weapon's clips live in,
  and the two paths a pose file names.
- `export_gait_clips` / `write_shared_gaits` — the companion files, written once per
  run (section 5), with `_joint_hierarchy` and `_write_clip_bundle` building a
  clips-only `.glb`.
- The `.glb` gains `gaitClips`, `gaitSource`, `gaitAssets` and a `gaits` block
  in its top-level `extras` (clip paths, resolved state names, speeds, frame
  counts, periods), which the viewer reads through `gltf.userData`. The
  manifest rows carry the same, so the companion files can be fetched in parallel
  with the pose rather than after it.
- `--gaits {shared,embed,none}` picks the layout; `none` restores the previous
  stance-only output exactly.

**`tools/bf1942-models/bf42/gltf.py`** — `add_animation` now hemisphere-aligns
consecutive keyframe quaternions. `quat_from_matrix` picks its branch from the
matrix alone, so a bone crossing a branch boundary mid-cycle emitted a sign flip
that a spec-literal reader would interpolate the long way round. three.js
happens to slerp defensively, so this was latent rather than visible, but the
flipped value was also what any direct accessor reader saw. No-op for constant
and single-key tracks (the flags and spin clips benefit too).

### Viewer

**`tools/bf1942-models/viewer/poses.html`** — a **Motion** row
(`idle` / `walk` / `run`, keys Q/W/E, `?motion=` in the URL) beside the existing
Stance row. The gait is resolved from the pair: standing walks or runs, kneeling
and prone have one forward clip each in vanilla (`Lb_CrouchForward`,
`Lb_LieForward`) so both speeds land on it, as in the game.

The stance blend was generalised into one `poseBlend` over a flat weight map
covering stance clips and both halves of every gait, so a stance-to-gait switch
crossfades with the weights summing to 1 on every bone at every instant. The
on-demand render loop stays hot while a gait plays and returns to on-demand at
idle. Re-fitting the camera is still once-per-landing — the figure's bounds
breathe with the stride, and a per-frame fit reads as jitter.

A readout under the row names the resolved states, the frame count, the period,
the speed and the steps/second, and both source `.baf` paths.

Section 5's dedup then moved the clips out of the pose file: the page loads a
pose's mesh and skeleton, loads its two clip files (cached for the session),
and hands the clips to the same `AnimationMixer`, which binds them onto that
pose's own bones by name.

**`tests/test_gaits.py`** — 23 tests: period from speed, frame-count
independence, per-frame root alignment, reversed playback, the wrap keyframe and
its spacing, independent half-periods, error-not-raise on a missing or corrupt
clip, the quaternion hemisphere alignment, and for the dedup — grip resolution
through a donor, metadata without frame decoding, one lower bundle per run, one
upper bundle per *grip* rather than per weapon, a bundle carrying no geometry,
and channels targeting uniquely named joints so name binding is unambiguous.
Full suite: **725 pass** (717 after the first pass, 702 before any of this).

---

## 4. Verification (first pass: clips embedded per pose)

Loaded in the browser against a freshly extracted full matrix
(**224/224 pairs, all four gaits, zero errors** — 8 soldiers x 28 weapons, which
is what the page's "224 pose pairs" counts).

Sampling `Bip01 L Foot` / `Bip01 R Foot` / `Bip01 Pelvis` world positions while
`run` plays:

- feet swing in antiphase, stride length ~0.79 m in Z;
- feet alternate in height, peak lift 0.475 m against the other foot's 0.12 m;
- pelvis bobs 0.9165..0.9609 m — **two peaks per cycle**, so 2 steps per stride;
- the pose at 630 ms matches the pose at 0 ms: the cycle wraps at 0.625 s.

Mixer weights read `gait:run.lower = 1`, `gait:run.upper = 1`, stances at 0;
returning to idle restores `stance:<stance> = 1`. Switching pair mid-gait keeps
the gait, and `GermanSoldier + K98` correctly resolves `Ub_RunForwardK98` to
`3PRunUpperNo4.baf` — the `copyState` donor sharing survives the new path.

### Against `soldier.js`

`soldier.js`'s `STEP_PERIOD.run = 0.36` is **not** an animation rate — its own
comment says so: it is `setRunFrequency 0.36` from
`Objects/Soldiers/Common/Sounds/SoldierSound.inc`, the **footstep sound** clock,
and the same comment already notes that the locomotion clips are in-place and
played at a rate the movement speed drives.

The extracted animation gives **0.3125 s per step** (0.625 s / 2). So the two
shipped clocks are 15% apart and the engine does not synchronise them. Same
shape for the others: walk 0.5 s/step animated against `setWalkFrequency 0.66`,
crawl and crouch 0.5 s against 0.6 and 0.5.

Nothing here needs changing — but **a future "footsteps in the replay" feature
must drive audio off `STEP_PERIOD`, not off the animation phase**, or the sound
will drift against the feet. Worth a line in `soldier.js` if anyone wires the
two together.

---

## 5. Second pass: the dedup, shared clip files

The first pass embedded a private copy of all eight clips in every pose file:
**+267 KB per file, +22%**, and a 224-pair tree of **320.7 MB**. That is
1,792 embedded clips carrying only **96 distinct values**, because neither
half of a gait varies per pose. The second pass moved them out.

### What is actually shared, verified rather than assumed

| | varies with | distinct sets |
|---|---|---|
| lower body | nothing | **1** (4 clips) |
| upper body | the weapon's *grip* | **23** (4 clips each) |

Both premises were measured against the game before any code moved:

- **All 8 vanilla soldiers declare the same rig.** `BritishSoldier`,
  `GermanSoldier`, `GermanDesertSoldier`, `JapaneseSoldier` and
  `RussianSoldier` name `animations/UsSoldier.ske`; `USSoldier`,
  `USMarineSoldier` and `CanadianSoldier` name `animations/USSoldier.ske` —
  two spellings of one case-insensitive path, 67 bones, identical hash. So one
  joint hierarchy retargets onto all of them. `write_shared_gaits` re-checks
  this per run and warns if a mod ships two genuinely different rigs.
- **`Lb_RunForward` takes no weapon**, so the lower half is weapon-independent
  by construction.
- **28 weapons resolve to 23 grips, not 28.** `copyState`'s donor argument has
  K98 / K98Sniper / No4 / No4Sniper share one clip set, Bazooka / Panzershreck
  another, Colt / WalterP38 a third. Every weapon resolves to the *same* donor
  folder on all four gaits, and weapons sharing a folder share the playback
  rate — checked across all 28, and asserted in the tests.
- **Name-based retargeting is unambiguous here.** The 55 bones a gait touches
  all exist in every pose file, and none of them is a duplicated node name.
  (A pose file does have one duplicate — the soldier's `Thompson` prop bone
  against the weapon node — but no gait clip targets it, and the bone comes
  first in node order so it keeps the plain name anyway.)

### Layout

```
viewer/models/poses/
  <Soldier>__<Weapon>.pose.glb     mesh + skeleton + 3 stance clips
                                   extras.gaitAssets -> its two clip files
  gaits/lower.gait.glb              67 joints, 4 clips, no geometry   67 KB
  gaits/<Grip>.gait.glb             67 joints, 4 clips, no geometry  227 KB x 23
  gaits/gaits.json                  grip map + weapon -> grip
```

A clip file is joints and animations, nothing else — no meshes, no materials, no
skin. `gltf.py`'s `build` now omits an empty `meshes` array rather than
emitting `[]`, because glTF 2.0 gives every top-level array `minItems: 1`.

Retargeting needs no track rewriting. three.js derives a clip's track names
from the nodes its channels target, and binds them against whatever root the
`AnimationMixer` holds — here, the pose's own scene. The clip file's bone names
*are* the interface.

`extract_pose.py` gains `--gaits {shared,embed,none}`, default `shared`.
`embed` restores the first pass's layout (kept because it is the reference the
equivalence check below compares against, and because a single self-contained
file is occasionally what you want); `none` is stance stills only. The
per-pair pass also stops decoding frames it will not write — `resolve_gait`
takes `load_frames=False` — since the metadata is all a pose file needs.

### Results

```
                      embed        shared
224 pose glbs        314.6 MB     262.1 MB
gait files               -        5.1 MB   (24 files)
tree total           320.7 MB     269.1 MB      -51.6 MB  (-16.1%)
gait bytes            57.1 MB       5.1 MB      -52.0 MB  (-91.1%)
distinct clips          1,792           96
```

A pose file is back to within ~1.5 KB of its no-gait size (the `gaits` and
`gaitAssets` extras). Extraction takes 80 s for the full matrix, up from 70 s —
the companion-file pass is a few seconds and the per-pair saving does not quite cover
it.

The win shows up in requests too, not just bytes: browsing six soldiers across
five weapons in one session fetched **5** clip files — `lower` once, plus one per
distinct grip. Panzershreck reused Bazooka's; all six soldiers reused
Thompson's.

### Still on the table

`add_animation` allocates a fresh time accessor per track even though every
track in a clip shares one timeline. A 44-bone upper clip therefore carries 44
identical time accessors; the clip files are ~227 KB against ~106 KB of real
sampler payload, so better than half of a bundle is accessor and bufferView
JSON. Sharing one input accessor per clip would take roughly a third of that
back. Not done here — it changes `add_animation` for the flag and spin clips
too, and it is a different change from the dedup.

---

## 5a. Verifying the dedup changed nothing but the layout

A refactor of the loading path can look perfect in a screenshot and still be
subtly wrong, so this was checked three ways.

**The data is byte-identical.** For 5 pairs across 5 soldiers and 5 grips, all
4 gaits and both halves — 40 clips — the clip file's sampler payload (keyframe
times, quaternions, translations) was compared against the same clip from an
`--gaits embed` build, **keyed by the bone name each channel targets** so that
different node numbering between the two layouts cannot hide a difference.
**40/40 byte-identical.**

**The retargeting is exact across soldiers.** One gait sampled at 16 fixed
phases of its cycle, on six soldiers holding the Thompson — US, Russian,
Japanese, Canadian, German Desert, US Marine — comparing every coordinate of
six bones at every phase:

```
max |difference| vs USSoldier:  RU 0   JP 0   CA 0   GermanDesert 0   Marine 0
```

Zero, exactly, everywhere. One clip, six different pose files, six different
skeleton instances.

**The negative control passes.** Same soldier, different grips: the lower-body
bones are identical (`0`, they share `lower.gait.glb`) while the upper-body
bones genuinely differ — Thompson against No4 by 0.10 m, against Bar1918 by
0.21 m, against Bazooka by 0.28 m. If retargeting were silently failing to
apply the upper bundle, that would read `0` too. And the two donor pairs the
state machine says share a bundle do read `0`: K98 against No4, Bazooka
against Panzershreck.

**The motion is still a real gait**, sampled deterministically over one full
cycle (`__poseInspector.sampleCycle`, which settles the weights and parks both
halves at exact clip times, so it never waits on the render loop):

| gait | period | stride L/R | foot lift | pelvis height | bob | peaks | foot antiphase |
|---|---|---|---|---|---|---|---|
| run | 0.625 s | 0.80 / 0.82 m | 0.354 m | 0.924 m | 0.051 m | 2 | -0.97 |
| walk | 1.000 s | 0.74 / 0.78 m | 0.132 m | 1.012 m | 0.048 m | 2 | -0.90 |
| crouchwalk | 1.000 s | 0.74 / 0.70 m | 0.146 m | 0.704 m | 0.099 m | 2 | -0.98 |
| crawl | 1.000 s | 0.42 / 0.39 m | 0.077 m | 0.158 m | 0.039 m | 2 | -0.93 |

Every row is physically sensible and distinct: pelvis height descends
standing > running (a forward-leaning run) > kneeling > prone; a run lifts the
feet 35 cm against a walk's 13 cm; and the crawl has the smallest foot lift
but by far the largest hand swing (0.38 m against the run's 0.10 m), because a
prone crawl is pulled along by the arms. Two pelvis peaks per cycle on all
four confirms each clip is a two-step stride.

Suite: **725 tests pass** (717 before the dedup, 702 before any of this).

> Measurement note for anyone repeating this: the Browser pane throttles
> `requestAnimationFrame` hard when it is not on screen, so anything that waits
> on a crossfade to settle reads stale weights. That is why `sampleCycle`
> applies the target weights itself instead of sleeping. An `idle` switch that
> appears not to take is the same artifact — it lands as soon as the pane
> renders a few frames.

---

## 6. Carrying this into the replay viewer

*Corrected 2026-09-29: this heading used to end "(not done here)". 644ebed2
carried points 2 to 5 into the replay viewer on 2026-09-16, with
`viewer/gait-select.js` picking idle, walk or run from the recorded motion. It
seeds each soldier's phase from his network id rather than reading
`random_start`, and it picks no stance, for the reason section 7 gives. It
faded in a fixed 0.2 s rather than reading `morph_factor` until point 5 was
finished on 2026-09-29.*

1. ~~**Deduplicate the clips first.**~~ Done — section 5. The replay viewer can
   load one `lower.gait.glb` plus one bundle per grip actually present in the
   round, and share them across every soldier on the map.
2. **Pick the state from the recorded motion.** The replay already has per-tick
   positions; ground speed plus the recorded stance selects
   `idle / walk / run / crouchwalk / crawl` the same way `GAIT_FOR` does here.
   The full `Lb_` vocabulary (85 states) is enumerated in the parity audit if
   turns, strafes, jumps and deaths are wanted later.
3. **Keep the halves split.** A soldier running while aiming is
   `run.lower` + `Ub_StandAim<W>` — the engine's own composition, and only
   possible because the export does not fuse them.
4. **Phase-offset each soldier** so a squad does not march in lockstep. The
   engine has a primitive for exactly this: `setUserRandomStartTime`, a start
   phase of `(rand & 0xff) / 255` (ledger ANIM-6). `animstates.py` already
   parses it into `State.random_start`.
5. **Use the engine's own crossfade rate** rather than a fixed one. Ledger
   ANIM-4: the blend weight ramps `w += dt * morphFactor`, so a fade is
   `1 / morphFactor` seconds, and `State.morph_factor` is already parsed. The
   `map.html` viewer already reads this from extras for its stance fades.
   Done 2026-09-29 for the replay's plain soldier (`replay-gait.js`): each
   half enters its gait with its state's morph from the bundles'
   `extras.states` through the bots' `MorphBlend` (legs 2.0, torso 0.5 into a
   walk or run, 0.7 back to a stand); the fixed 0.2 s is left only as the
   constructor default for a state with no morph. The map's own replay bodies
   already did this (`bot-visuals.js`). `test_replay_models.ReplayGaitMorphTests`.
6. **Do not sync footstep audio to the animation phase** (section 4).

### Noticed in passing, not investigated

Re-extracting a pose `.glb` from current `main` pulls the Thompson's
muzzle-flash emitter geometry into the file (`em_MuzzThomp`,
`em_MuzzThomp_glow`, `e_MuzzThomp`, `Em_shell9mm1P`, `e_shell9mm`,
`Thompson muzzle 1`), which `poses.html` renders as a **permanent orange flash
hanging off every weapon**. It reproduces with `--no-gaits`, so it is not from
this work — it is the assembler's effects support reaching the pose export,
against shipped assets that predate it. Whoever re-extracts the pose tree next
will see it; `extract_pose.py` presumably wants the same
`geometry_is_first_person`-style filter for effect emitters.

The detached-hand bug in `replay.js` was not investigated (out of scope), and
nothing in the pose/skinning path here pointed at a second cause — the pose
export builds one skeleton per file and never clones it, so it cannot reproduce
the symptom.

---

## 7. Stance capture (2026-09-16)

**Confirmed, not assumed: the current recorder cannot tell crouch or prone
from standing.** A replay-viewer gait selector (`tools/bf1942-models/viewer/
gait-select.js`) can therefore only ever answer idle/walk/run. This section is
the evidence for that, and what a *future* recorder change would need — no
change to bf42plus was made here; that needs a real build+install+play cycle
on the LAN server, which only the project owner can run (this repo's own
convention for BF1942 asset/tooling work — see this file's own history of
being verified live rather than assumed).

### What the recorder actually samples

`bf42plus/src/replay.cpp`'s per-object sampler (`sampleObjects`, called from
`replay_onFrame` at up to 10 Hz) keeps exactly this much state per networked
object:

```cpp
struct ObjectState {
    Pos3 pos;
    Quat rot;
    int occupant;   // declared, never written past its -1 default
    bool seenThisSample;
    bool hasArmor;
    float hitPoints;
    int lastHitPlayer;
};
```

and writes `pos`/`rot` (from `getAbsoluteTransformation()`) and the Armor
fields (`readArmor`, via `IObject::queryComponent(IID_IArmor, IID_IArmor)`,
`IID_IArmor = 0xc4a4`) to the `s`/`a`/`o` records
(`features/round-replay-capture/README.md` sec 9). There is no third
category. Grepping all of `bf42plus/src` and `bf42plus/include` for
`pose|crouch|prone|stance|c_Sst` turns up nothing but coincidental substring
matches on `distance`. `viewer/soldier.js`/`physics.js`'s own
`POSE_FLAG_CROUCH`/`POSE_FLAG_PRONE`/`poseFromFlags` — the client's real
0x20/0x40 stance bits, reverse-engineered independently of this recorder for
the standalone movement viewer — describe a byte the *retail client* reads
internally; bf42plus's recorder never reads or writes anything resembling it.
So: every recording made with the recorder as it ships today (format v1
through v3) has no field to read a stance out of, for any life, full stop.

This also settles a subtler question worth stating explicitly: **even a
perfect speed-based classifier could not recover stance from position alone**,
because the speed bands overlap. `soldier.js`'s `GAIT_SPEED` gives crouch a
top speed of 2 m/s — identical to standing walk's 2 m/s — and prone tops out
at 1 m/s, which is not obviously distinguishable from a standing soldier
moving slowly for some other reason (e.g. mid-turn, or the first tick of
acceleration). Stance is not merely unrecorded; it is not recoverable
after the fact from what *is* recorded. It has to be captured at the source.

### Two candidate reads, and the precedent to hold either one to

Hit points are the recorder's one precedent for adding a field that is not
position/rotation, and the bar it set is worth restating exactly, because a
stance field should clear the same bar before it ships: `readArmor` does not
trust a hardcoded offset blind. `armorVtableMatches` disassembles the actual
getter machine code at four vtable slots (5, 7, 11, 30) *every time a new
vtable is seen* and only then trusts the fixed offsets `+0x38`/`+0x3C`/`+0xF0`/
`+0x14` — checked once per vtable, cached, and logged (`debuglogt`) the one
time it fails. The offsets themselves were cross-checked against the Linux
dedicated server's symbolised binary before being trusted at all. Nothing
below should ship without the same two things: a runtime signature check
before trusting an offset, and a second binary (or a live LAN server session)
to check it against.

**Path A — the pose-flags byte.** `soldier.js`'s `poseFromFlags` cites a real
engine function, `0x005013f8` (`pose = (flags & 0x20) ? 1 : (flags & 0x40) >>
5`), that takes a flags byte and returns a pose index — so the bits exist in
BF1942.exe. What is *not* established is where that byte lives between
frames. `features/bf1942-engine-reference/ledger.md` **PHY-1** is the direct
caution here: tracing the jump bit (0x80) of the same byte led to "a word at
`[esp+0x2c]`" inside `BFSoldier::handlePlayerInput` — a stack temporary,
recomputed every call from the crouch/prone/action inputs of that frame, not
demonstrated to be parked anywhere `sampleObjects`'s separate, later,
once-per-10Hz-tick walk over `ObjectManager_getAllRegisteredObjects()` could
independently re-read. Crouch and prone (0x20/0x40) were not traced by that
entry and may sit differently than jump does — genuinely open — but "the byte
`poseFromFlags` reads" and "a field on the live object" are not yet known to
be the same claim, and treating them as interchangeable without checking
would be exactly the kind of assumption this document's confidence ladder
exists to catch.

**Path B — the lower-body animation state.** `ledger.md`'s "Soldier camera
shake / view bob" section already places and cross-checks something more
promising: a `BFSoldier` holds four `AnimationStateMachineInstance`s, 68 bytes
each, at a fixed offset confirmed on *both* binaries — `+0x2c0` on the client
(the binary bf42plus hooks), `+0x294` on the Linux dedicated server — slot 0
being the lower body, the exact machine that owns every `Lb_Stand`/
`Lb_Crouch*`/`Lb_Lie*` state (the same vocabulary `extract_pose.py`'s `GAITS`
table and `bf42/animstates.py` already resolve gait names through on the
extraction side). If that instance exposes its current state's name or id at
some sub-offset — not yet located; the ledger's own account of this struct
stops at "a fourth [slot] that... nothing here has read" — a recorder could
read it the same way `sampleObjects` already walks live objects: downcast the
generic `IObject*` to `BFSoldier` via its template's class id
(`CID_BFSoldierTemplate = 0x9493`, `bf42plus/src/bf/generic.h:6`), then read
the lower-body instance's state and map its name to a stance exactly the way
gait names are already mapped to clips — a name lookup, not a bit test. This
is more speculative than Path A (the field to read is not yet found at all)
but more likely to be *stable* if found, since it is the same kind of
per-instance state a gait itself already comes from, rather than a
per-frame-recomputed input flag.

**Either path is `open`, not `working`**, in this document's own terms
(`features/round-replay-capture/README.md`'s confidence ladder). Neither
should be wired into `replay.cpp` without first: (1) confirming on a live
session (Ghidra bridge or the LAN server, per `round-replay-capture/
README.md` sec 6) that the candidate field is populated and stable across at
least one full crouch/stand and prone/stand cycle while the object is *not*
being polled via `handlePlayerInput`, the way `armorVtableMatches` confirms
Armor's vtable before every read; and (2) a real build+install+play recording
that shows the new field changing exactly when the recording player's own
stance changes and not otherwise. Both are out of scope here.

### What the recorder change would look like, once a field clears that bar

One more value per soldier object, written only on change — the same shape
`a` (hit points) already uses, not a new record kind: e.g. a stance code
(0 stand / 1 crouch / 2 prone, matching `physics.js`'s own `poseFromFlags`
encoding so the two conventions do not diverge) appended to the `s` record's
per-object tuple, or its own `st`-keyed record parallel to `a`. Format version
bumps to 4. Whichever field wins, `gait-select.js`'s job gets strictly easier,
not harder: with a real stance signal, gait selection stops being "infer
idle/walk/run from position deltas and hope" and becomes "read the stance,
then use the matching one of `GAIT_SPEED`'s four (not two) speed tables" —
the hysteresis and heading-direction logic this module already has would
carry over unchanged.


## 8. The stance capture landed, then silently did not (2026-10-18)

Section 7's recorder change shipped: the recorder writes `st` rows per soldier
(`[nid, lower state, upper state, aim pitch, torso twist, held item, bits]`)
and, once per file, the engine's own state table as an `anim` row
(`[index, name, flags]`). `replay-recording.js` `bodyAt` reads a soldier's two
state indices through that table, so stance stops being inferred.

**Every FHSW and FHSWEurope round recorded before today has the `st` rows and
no `anim` row**, which is worse than having neither: the viewer believes it has
a stance signal and resolves every index to nothing.

Measured on the live recordings, same recorder build (`v5`, `plus 2.0`) in all
four:

| recording | mod | `anim` rows | `st` rows |
|---|---|---|---|
| `9m9vhvfggv` stashuv_area | fhsweurope | **0** | 15,309 |
| `nnnzjz8myz` road_to_ramelle | fhsweurope | **0** | 16,978 |
| `4xhtpkm8bv` berlin | bf1942 | 1 | 6,789 |
| `4dbzkzc6sv` raid_on_agheila | xpack2 | 1 | 2,458 |

The cause is a sanity bound in the recorder, `bf42plus` `src/replay.cpp`
`writeAnimStates`:

```cpp
if (!begin || end < begin || (end - begin) / 4 > 4096) return;
```

It guards a raw pointer read, and 4,096 is far under what a mod builds. The
state tables, counted with `extract_pose.py`'s `state_machine` over each mod
chain: **bf1942 1,395, FHSWEurope 58,059** — forty-two times vanilla, because
FHSW copies the lower-body states per weapon in hand
(`LowersNormalWeapons.inc`: 924 `Lb_RunForward*`, 6,439 `Lb_Crouch*`). Vanilla
and both expansion packs clear the bound; the FHSW family never has. The guard
returns, `g_animStatesWritten` stays false, the caller retries it every sample
tick for the whole round, and nothing is ever logged. Cross-check that the two
sides are the same object: `4xhtpkm8bv` carries exactly 1,395 states, the count
measured independently from the install.

### What it costs the replay

`bodyAt` resolves both indices to null and falls through to its defaults, so
for every soldier at every moment: `stance: 'stand'`, `lower: null`,
`upper: null`. Nobody crouches or goes prone; `firing`, `reloading`, `stabbing`
and `zoomed` never become true; `replay-viewmodel.js` cannot read a
first-person weapon state.

Locomotion is **not** broken by this, which is why it took a while to find:
`setGaitPose` takes its family from `gait-select.js` `selectGait`, which is
speed-based and needs no table. Verified against `9m9vhvfggv` — over 40 soldier
lives it returns run 9,782 / walk 2,560 / idle 2,072, with ground speeds up to
the engine's 6 m/s.

The visible symptom is narrower than "soldiers slide" and follows from the two
facts together. A crawling man travels `1 x walkSpeedFactor` = 0.33 m/s and a
slow crouch-walk 0.67, both under `gait-select.js`'s 1.0 m/s walk band, so they
select **idle** — the standing idle clip while the body translates. He slides.
14% of the samples above fell in that band. A man running is drawn correctly
and upright whether or not he was actually crouched.

### The fix, and what it does not fix

`MAX_ANIM_STATES` is now `1 << 18` in `writeAnimStates`, which clears a table
larger again than FHSW's while still bounding the loop. The table line it
writes for FHSWEurope is ~2.6 MB of a ~34 MB file; `writeLine` is a plain
`fwrite` with no cap.

This only helps rounds recorded from now on. **The uploaded FHSW-family
recordings cannot be repaired** — the state names were never written, and
nothing in the mesh pipeline, a re-bake or a re-publish touches them.

So that the next one is not silent, `replay-recording.js` now warns once per
file when `rec.stances` is non-empty and `rec.animStates` holds nothing,
naming what cannot be read. It warns and carries on; a recording with no
stance signal at all (pre-`st` files) is not affected, because it has no
stances either.


### Making the next one self-diagnosing (2026-10-18)

Working out which recorder wrote a file took counting `anim` rows across four
recordings, because the header could not say. It carries `plus`, out of
`src/version.h`, a hand-bumped literal that CI does not stamp and that no
commit moves: **every file ever recorded reads `"plus":"2.0"`**, the broken
builds and the fixed one alike. It dates nothing.

Two changes so the file answers for itself:

- The header gains `build`, the compiler's `__DATE__ " " __TIME__`. It moves
  with every build, so a file can be placed either side of a recorder change.
  Its *absence* dates a file too — anything without it predates 2026-10-18.
- `writeAnimStates` no longer returns in silence when it refuses the table. It
  writes `{"k":"anim","skipped":<states>,"limit":<bound>,"states":[]}`, so the
  refusal and its size are in the file rather than inferred from a missing row.

The viewer reads both (`rec.recorder`, `rec.recorderBuild`,
`rec.animStatesSkipped`), names them in the warning above, and puts the
recorder line on the `RECORDED ...` stamp's tooltip in the replay bar — with a
second line only when the state table is missing. Tooltip rather than bar:
it is wanted about twice a year, when one file behaves unlike its neighbours,
and never while watching a round.

Neither change repairs an existing file. `plus` stays as it is; it is the
version people quote, and `build` is the one machines should read.


## 9. What the stance was for (2026-10-18)

With the table captured, `replay_20261018-233939` (FHSW, recorder build
`Oct 18 2026 13:34:34`) is the first round that can be checked against the
engine's own answer rather than a guess. Two things the replay was getting
wrong fell straight out of it, and neither was the extractor.

### The crouch that drew as a stand

`setGaitPose` took its family from `gait-select.js`, which returns
idle/walk/run and says in its own header why: it was written when no stance
was recorded. `buildGaitRig` matched it and bound three families, so
`crouch`, `crouchwalk`, `crawl` and `lie` sat in the bundles unbound --
`FAMILY_HALVES` has named all seven since the clip files were baked.

The speed bands are the trap. A crouch-walk travels `2 x walkSpeedFactor` =
0.67 m/s and a crawl `1 x` = 0.33, both under the standing walk band of 1.0,
so a crouching man read as standing still while he translated: he slid.
Measured against his recorded lower state, 73 of 73 crouching samples drew
idle.

`remote-gait.js` already held the rule, with a band per stance, for the live
netcode path. It now exports `replayGait(speed, body)` and the replay calls
it, so the two cannot drift; `replay-actors.js` passes `bodyAt`'s record, and
a recording with no table passes null and reads on speed alone as before.
After, on the same file:

| | before | after |
|---|---|---|
| `crouch -> idle` | 73 | 2 |
| `crouch -> crouch` | 0 | 71 |
| `crouch -> crouchwalk` | 0 | 1 |

### The body that faced the wrong way

Reported from the same round at 1:56: the carbine's rounds land on the
building, the soldier faces to the right of it.

A round leaves along the body turned by `AIM_TWIST_SCALE` times the recorded
twist, and `replay-camera.js` `viewQuaternion` builds the view on exactly
that. The drawn body took the sample quaternion alone. Over eight rounds of
that burst (t=114.43-115.60) his sample yaw held at **-18.19 degrees for the
whole burst** while the rounds tracked the target, and `shot - body` came to
**-2.99 +- 0.03** times the recorded twist -- 21 to 23 degrees of body facing
the wrong way. The legs were planted and the torso was turning; only the
torso was never drawn turning.

`twistTorso` now turns `Spine Root` -- the one bone the legs' clips drive that
every torso bone hangs below, so the torso turns and the feet stay -- by the
same constant, about the **body's** up rather than the world's, which is
`viewQuaternion`'s own rule for a man lying on a slope.

The trap worth knowing: three's `PropertyMixer` writes a bone only when its
value changed since it last wrote it, so on a frame whose clip holds the torso
still nothing rewrites it, and a turn applied over the previous frame's would
compound into a spin. The base pose is cached and refreshed only when the bone
is not what the twist last left there. `test_replay_models.ReplayTorsoTwistTests`
holds ten frames at one twist to catch exactly that.

Correction (2026-11-01): none of this reached the page. The map's replayed
soldiers are `bot-visuals.js` bodies, which had no twist; the fallback rig
matched the bone as `Spine Root` where GLTFLoader loads it as `Spine_Root`,
and its body record carried no `twist`. The twist and the aim pitch are now
drawn on both by `replay-gait.js` `bendTorso`, with the bend taken off before
the mixer rather than a cached base (`round-replay-fidelity`, "The torso bent
to the aim").

## 10. Playing the recorded lower state, not a guess at it (2026-10-29)

Four reports from one player, all in the third-person follow camera, on
`8t224pppqe` (berlin, server recorder v5, `"plus":"server-replay-recorder/3"`,
185 s, `anim` table of 1395 states). He is "BF6", pid 1, Axis, his soldier net
id 899, alive from 21.07 to the end. Replay bar time is recording `t`.

Every one of the four is **in the data and drawn wrong: viewer-side.** None
needs the recorder. The data came from `body_states.mjs --nid 899` and a
per-tick dump of his `s` and `st` rows (velocity in his body frame against the
recorded lower and upper state). What the page drew came from a probe that
plays the window at 0.25x to 2x and reads `window.replay.soldiers.bodies
.botVisuals.get('replay:1')` every animation frame: the rig, the family, each
half's state, its morph weight, and the feet and hand in body space. It ran on
the live page (the code before this change) and on the worktree's.

The root of three of the four: replayed soldiers are drawn by the bots'
renderer (`bot-visuals.js`), which picked the gait family from **its own drawn
speed** (a one-pole over the drawn position) against the standing walk and run
bands (`remote-gait.js`), and started the stance chains where the stance
**flag** changed. The recording names the engine's lower state on the tick it
was entered. The speed and the flag were guesses at that state.

| # | Report | The data | What was drawn (live) | Verdict |
|---|---|---|---|---|
| 1 | 0:26-0:27: jumps, draws the knife mid-air, the body shows the knife's standing pose and flashes | `Lb_RunJump` from 26.86 to 27.73. The upper is `Ub_RunJumpMp40`, then at 27.00 `Ub_StandRaiseWeaponKnifeAxis` (the draw), then the stab (`Ub_FireKnifeAxis`, `Ub_FireKnifeAllies5`). Item 3 to item 1 at 27.00 | `run` through the jump, since the bundles carry no jump clip. At 27.00 `hold` **threw the body away**: nothing was drawn until the knife's pose loaded (27.30 here, at whatever the fetch took). Then a new body on `stand.lower`/`stand.upper`, morphing out of the skeleton's rest pose, with the speed estimate back at 0, so `walk` at 27.33 and `run` at 27.46 | viewer-side |
| 2 | 0:34: slides into prone from a run | The dive: `Lb_RunStandToLie` / `Ub_RunStandToLieKnifeAxis` at 35.83, moving at 6 m/s. `Lb_LieToStand` at 36.46 (he never reaches `Lb_Lie`), `Lb_CrouchToStand` at 36.84, `Lb_RunForward` at 36.92 | The flag-driven chain read the replay's fixed `stateSpeed 1` as "not a dive". So it played the slow lie-down, `Lb_StandToLie` then `Lb_CrouchToLie`, then `crawl.lower` at 6 m/s. That is the glide. The get-up started at 36.84, where the flag stands (`Lb_LieToStand` still carries `c_AsmIsLying`), 0.38 s late, and the run came back at 37.28 | viewer-side |
| 3 | 0:39: starts moving left from a stand, the legs lag | `Lb_Stand` to 39.30. `Lb_StrafeLeft` at 39.33 (0.9 to 1.7 m/s), `Lb_RunForward` at 39.39 (6 m/s, 33 degrees left of his facing) | `stand`, then `walk` at 39.388 and `run` at 39.555, each with its own morph: the legs start 0.22 s behind the body | viewer-side |
| 4 | The run drops to a walk and back | `Lb_RunBackward` for about 28 s of his round. The backward speed sits on the 4.0 m/s run band | over 22-184 s, 313 family changes, 61 of them run, walk, run. 124 frames drew no body at all (every weapon change). The forward run was drawn while he backed off | viewer-side |

### What changed

- **The gait family is the recorded lower state's** (`remote-gait.js`
  `recordedGait`). Strafes and jumps are `run`, forward:
  `Lb_StrafeLeft 3PRunLower.baf 1.3`, and `Lb_RunJump`'s
  `addTransitionWhenDone Lb_RunForward`. Every `*Backward` state is its
  family's clip at a negative rate (`Lb_WalkBackward 3PWalkLower.baf -1.0`,
  `Lb_CrouchBackward -0.8`, `Lb_LieBackward -0.8`), so it plays backwards
  (`SoldierActions` `reverse`). Turning round is entering a state, at the
  run's morph. A name the table does not know, such as a mod's own state, or
  a file with no table, still falls back to the speed bands. `replayGait`
  reads it first too, so the plain replay rig agrees.
- **The stance chain starts at the recorded state that starts it**
  (`recordedStanceEntry`, read in `captureBotPresentationTick`).
  `Lb_RunStandToLie` is the dive, `Lb_StandToLie` lying down backwards, and
  `Lb_LieToStand` the get-up on the tick it was entered. A state that only
  continues a chain (`Lb_StandToLie -> Lb_CrouchToLie`, `Lb_LieToStand ->
  Lb_CrouchToStand`) starts nothing. The flag only starts a chain the 30 Hz
  rows skipped, such as a twelfth-of-a-second `Lb_StandToCrouch`.
- **A weapon change swaps the body as a bot's does** (`replay-bodies.js`
  `hold` names `heldWeapon`, `bot-visuals.js` `followHeld`). The old body
  stays drawn until the new one has loaded, and the new one goes on from it
  (`rig.adopt`). It takes the bones where they were drawn and both machines
  where they stood, and each half carries on in its state at its clip time.
  The legs' clips are the same for every grip, so the lower half carries on
  exactly. The torso changes grip and is carried over at `AnimationState`'s
  default morph (5.0, 0.2 s). The engine cuts it to the draw instead, which
  the bundles do not carry (below). A swap while the timeline is dragged
  waits for the drag to end (`swapDeferred`), as a new life does.

### After, on the same windows

| | live (before) | worktree (after) |
|---|---|---|
| 27.00, the knife | no body 27.00-27.30, then `stand` from the rest pose, `walk`, `run` | the body stays drawn. At 27.02 the knife body takes over on `run.lower` at full weight. The feet are continuous across the swap (left foot y 0.36 to 0.35) and the right hand moves 0.1 m to the knife grip |
| 35.83, the dive | `Lb_StandToLie`, `Lb_CrouchToLie`, `crawl.lower`. Get-up at 36.84, run at 37.28 | `Lb_RunStandToLie` at 35.833, `Lb_LieToStand` at 36.467, `Lb_CrouchToStand` at 36.80, `run` at 36.925 |
| 39.33, the strafe | `walk` 39.388, `run` 39.555 | `run` at 39.333 |
| 22-184 s, the follow cam | 313 family changes, 61 run, walk, run. 124 frames without a body | 91 family changes, 0 run, walk, run. 0 frames without a body |

### The jump, the backward run and the draw (2026-10-29, later)

The bundles now carry them, and each half plays the recorded state by name.

- **Baked** (`extract_pose.py`): the lower bundle gains `LOWER_ACTIONS`,
  after the transitions: `Lb_RunJump` (`3pJumpRunLower.baf` 1.18, once,
  morph 100, then `Lb_RunForward`), `Lb_StandJump` (`3pJumpStandLower.baf`
  1.1, once, morph 4), `Lb_RunJumpBackward` (`3pJumpRunLower.baf` -1.2,
  once, morph 50, then `Lb_RunBackward`) and `Lb_RunBackward`
  (`3PRunBackLower.baf` -1.6, a loop). Each grip gains four `UPPER_ACTIONS`:
  `Ub_RunJump` (`3PJumpRunUpper<W>.baf` 1.22, morph 100), `Ub_StandJump`
  (`3pJumpStandUpper<W>.baf` 1.1), `Ub_RunBackward` (`3PRunBackUpper<W>.baf`
  -1.6, a loop) and `Ub_StandRaiseWeapon`, the draw (`3PDeploy<W>.baf` -1.6,
  morph 10000, then `_POSE_`). Names, rates and loop flags are read from the
  state machine (`bf42/animstates.py`), not typed in.
- **Played** (`soldier-actions.js` `followRecorded`, `RECORDED_STATES`;
  `remote-gait.js` `recordedClip`; `bot-visuals.js`): a replayed man's
  recorded state that is one of those eight, on a body whose bundle has its
  clip, is entered by name on the tick the recording enters it, with its own
  morph. A one-shot runs out and follows its `then`. A loop holds until the
  recording leaves it, and then the half goes back to its base unless a fire
  or a stance chain has taken it meanwhile. An upper state names the item it
  belongs to, so the knife's draw is not played by the MP40 body still drawn
  while the knife's loads. A tree baked before these clips binds none of them
  and draws as it did. `rig.adopt` carries the recorded states over, so a
  swapped body does not restart a jump.
- **Re-baked and published**: the gait bundles of every in-scope tree:
  vanilla 24, xpack1 26, xpack2 32, desertcombat 49, fh 46, fhsw 71, and the
  poses-only gcmod 13, bf1918 13, pirates 8 and interstate 3. dc_final's 49
  were re-baked locally, and it is unpublished. That is 285 published bundles,
  167 MB (334 and 195 MB with dc_final's), and 205 new blobs on the volume,
  0.14 GB with their `.gz`. Every
  tree's live `poses/index.json` names the new shas. EoD and FHSWEurope were
  left alone: EoD is parked and FHSWEurope is outside the standing
  exception. fhsw's `ColtDual.gait.glb` is a grip only a level declares, so
  `--gaits-only` does not see it, and it keeps its old bake. The mod trees
  also picked up bundle drift the old bakes predated (the knife swings,
  extras): vanilla's `KnifeAxis` had no `Ub_Fire`, so the knife's stab drew
  nothing live until now.
- **Checked on 8t224pppqe**, pid 1, by reading
  `botVisuals.get('replay:1').rig.anim` every frame. Before is main with the
  live assets; after is this change with the re-baked ones:

  | | before | after |
  |---|---|---|
  | 26.87, `Lb_RunJump` / `Ub_RunJumpMp40` | `run.lower` / `run.upper` | `Lb_RunJump` / `Ub_RunJump` at 26.87. The jump runs out at 27.72 onto `run.lower`, against the recorded 27.73 |
  | 27.00, `Ub_StandRaiseWeaponKnifeAxis` | `run.upper`, MP40 body to the window's end | knife body at 27.007, `Ub_StandRaiseWeapon` at 27.028, the stab (`Ub_Fire`) at 27.334 |
  | 51.33, `Lb_RunBackward` / `Ub_RunBackwardKnifeAxis` | `run.lower` / `run.upper` reversed | `Lb_RunBackward` / `Ub_RunBackward` at 51.326 |
  | 52.27, a stab while backing off | `run.upper`: no swing in the live `KnifeAxis` bundle | `Ub_Fire` over `Lb_RunBackward` |

  The draw only lands when the knife's pose is already in the cache. A cold
  load takes longer than the 0.33 s the draw lasts, and then the new body
  arrives after the recording has left the draw. (Closed in the next
  section: the kits are loaded when the replay opens, and a late body goes
  in where the recording stands.)

### The draw in every pose, a body that loads late, a swap mid-stab (2026-10-29, later still)

- **The draw in every pose.** The scripts declare three draws per item,
  `Ub_StandRaiseWeapon<W>`, `Ub_CrouchRaiseWeapon<W>` (`3PDeploy<W>.baf`) and
  `Ub_LieRaiseWeapon<W>` (`3PLieDeploy<W>.baf`), each -1.6, once, morph 10000,
  then `_POSE_`, in every tree (vanilla 28 items each, FHSWEurope 972). The
  only other draw is `Ub_<Pose>ResetRaiseWeapon<W>`, a thrown item's re-raise:
  in every tree it declares no clip and `returnToState`s the same pose's
  `RaiseWeapon<W>` (bf1942 6 of 6 .. FHSWEurope 258 of 258), so it bakes
  nothing and `recordedClip` plays the draw it returns to. `Ub_LowerWeapon`
  is clipless and goes to `Ub_Stand`. `UPPER_ACTIONS` gains `CrouchRaiseWeapon`
  and `LieRaiseWeapon`, `RECORDED_STATES` both. 8t224pppqe enters a draw 152
  times: 99 standing, 49 lying, 4 crouched. `recordedClip` also reads an item
  with a hyphen now (Desert Combat's `AKS-74U`), which `\w+` refused.
- **A stance change during the draw takes the legs only.** The recording has
  pid 1's upper machine in `Ub_CrouchRaiseWeaponMp40` from 58.72 to 59.15
  while the legs go `Lb_CrouchToStand`, `Lb_RunForward`, `Lb_RunBackward`: the
  item is not ready, as a reload is not (`isReadyToUse`), so
  `stanceChanged` leaves a recorded draw on the torso.
- **A body that loads late goes in where the recording stands.**
  `replay-recording.js` `stateEntries` finds when each recorded state was
  entered (the first row of its run; a row is written for every aim change),
  `replay-bodies.js` hands each half's time in it to the renderer
  (`recordedLowerAt`, `recordedUpperAt`), and `followRecorded` enters a
  recorded state that far in, or not at all once a one-shot is over.
- **Every item of every kit is loaded when the replay opens**
  (`replay-bodies.js` `warmKits`, bot-visuals.js `warmHeld`): the pose pair
  and gait clips of each `[soldier template, team, weapon]` the file's lives
  carry in `life.kits`, three at a time, into the caches the swap reads.
  8t224pppqe has 28 such pairs. `&nowarm` leaves the cache cold for a check.
  **Since 2026-11-01 the load waits for them** (`warmAt`, called from
  `replay.js` `load`), at most ten seconds, those of the men alive where the
  replay opens (a link's `?t=`) first, the status line counting them in.
  `warmKits` used to start only with the first frame, behind the models'
  load: a fresh page's first seek drew no soldier at all until the pairs came
  in. Reported as "ilw's body isn't drawn at 2:15" of ymdy248edr: every body
  was missing, 0 of 19 for 2.5 s on the live site, and a second seek drew
  them in 0.3 s. Measured headless at 40 ms and 20 MB/s: ready 23.0 s and a
  jump to 2:09 drawn after 2.3 s, before; ready 26.5 s and drawn after 0.4 s,
  after. Worn kit pieces (helmets) still load on demand; there is no warm for
  `soldier-dress.js`. Test: `tests/test_replay_body_warm.py`.
- **A swap mid-action resumes it.** `rig.adopt` carries an action the old body
  was in at the state's own time on the new grip (not the old clip's time) and
  with the new grip's loop flag, and then sets `resumePending`: on its first
  step the new body enters the torso action the recording is still in
  (`remote-gait.js` `recordedAction`: a fire, its end, a stab, a reload or
  bolt, a hit flinch; the knife's random swing `Ub_FireKnifeAllies5` is the
  fire) at the recording's time in it, unless the torso already has one.

Checked on 8t224pppqe pid 1 headless, every animation frame, with each
`poses/` request held 0.4 s (0.2 s for the mid-stab case) to stand in for a
production fetch on a cold cache. Before is HEAD (2e4ff614) on the re-baked
bundles; after is this change:

| | before | after |
|---|---|---|
| 27.00, the knife's draw, cold | MP40 body to 27.98, `run.upper`; the draw and the stab never drawn | `warmed 28/28`; knife body at 27.000, `Ub_StandRaiseWeapon` 27.017, `Ub_Fire` 27.333 |
| 27.37, the stab, knife body loading (`&nowarm`, 0.2 s) | knife body at 27.93, `run.upper` | knife body at 27.800, `Ub_Fire` resumed 0.43 s in, out at 27.850 (recorded swing 27.367-27.883) |
| 58.72, `Ub_CrouchRaiseWeaponMp40` | `crouchwalk.upper`, then `stand.upper` at the stand-up | `Ub_CrouchRaiseWeapon` 58.733, held through `Lb_CrouchToStand` and the run until `Ub_Fire` at 59.133 |
| 94.77, pid 244 `Ub_LieRaiseWeaponGrenadeAllies` | `lie.upper` | `Ub_LieRaiseWeapon` 94.783-95.383, against the recorded 94.767-95.400 |

**Re-baked and published** (`--gaits-only`, `--hit`, and the level-only grips
through their level's load): bf1942 23 bundles, xpack1 25, xpack2 31,
desertcombat 49, fh 46, fhsw 72, fhsweurope 85 (the jump, backward run and
draw it never had, eleven level-only grips through `remagen_jet`,
`muurola-1944`, `gv_battle_of_ilza-1939`, `einunnabridge`, `bryansk-1942`,
`hell_in_warsaw`, `iwo_jima`, `battambang-1941` and `ilomantsi-1944`), gcmod
12, bf1918 12, pirates 7, interstate 2: 364 glbs, 225 MB, every changed one
gaining exactly `Ub_CrouchRaiseWeapon` and `Ub_LieRaiseWeapon` (fhsweurope also
the four of the earlier pass) and losing nothing. The hit bundle is new for
desertcombat, fh, fhsw and fhsweurope; every hit tree's `gaits.json` gains
`triggerShakes`. fhsw's `ColtDual` grip is declared only by
`operation_kikusui_day2`, which fhsw does not export; it was re-baked through
that level's archive (read, not exported) to keep the published bundle
current. dc_final's 49 are local only. The volume took 204 new blobs (408
files with their `.gz`, 0.15 GB) and 187 tree files; each staged index is the
live one with only gait rows moved or added, and every staged manifest
matches the live copy. fhsweurope's live `poses/index.json` has no sha table,
so its bundles went up at their plain paths and its index was not sent.

### The victim's hit shake

`BFSoldier::handleDamage` triggers `CstHitShake` on a blow he lives through,
which enters `HitShake` on his trigger machine (ledger CS-12; the trigger's
end and re-arm CS-13). The tree's own blocks ride `gaits.json`
`triggerShakes` (`extract_pose.py` `trigger_shakes`, written with the hit
bundle): vanilla's `HitShake` is a 4.0 degree roll at 50 rad/s and a 1.5
degree pitch at 200 rad/s that cut in and fade out at 5.0 a second;
FHSWEurope's fades at 1.0. `replay-camera.js` `hurt` enters it for the
followed man when `replay-bodies.js` `hurt` takes a drop he lives through on
foot, steps it on the replay's clock, and `shakeView` puts it on the camera
around the render and his arms' near pass with the page's own
`fire-shake.js` `CameraShake` and `applyViewShake`, in his first person on
foot only. Checked on 8t224pppqe following Player (pid 0) in first person
through BF6's knife at 86.90: the shake starts at 86.916, the camera is
turned by exactly the shake each frame (2.996 degrees at 86.933, 3.688 at
86.950, falling to 0.204 at 87.117), and it ends at 87.133.

### Still open

- ~~**The strafe leg turn** is not drawn and is not a gap~~ It was a gap: the
  engine code beside the state machine exists, and section 12 reads and builds
  it.
- **The strafe and backward rates are approximate.** `Lb_StrafeLeft` plays the
  run clip at 1.3 against the forward run's 1.6, and the anim table carries
  names and flags, not rates. The run is drawn at 1.6.
- **A late body's draw that the recording is past is skipped, not shortened.**
  The engine draws on the body it has; the replay has no body for the new
  item until it loads. With the kits warmed this is a body whose pair failed
  to load.
- **The other trigger shakes** (`CstExplosion`, `CstMachinegun`,
  `CstDieShake`) are in `triggerShakes` and not played in the replay's first
  person, and the followed man's own fire kick (the upper machine's, which
  the page's own player has) is not played either.
- **fhsweurope's `wz30nosz` grip** (`l-39lay`, declared by `karelia`,
  `ilomantsi-1944` and `mannerheim_line-1940`) and the ten other grips only a
  level declares were re-baked through a level's load
  (`extract_pose.merge_level_gaits`); `--gaits-only` alone still cannot see
  them.


## 11. Bots that slide at AI LOD 1 and 2 (2026-11-02)

Report: "Sometimes, bots will translate from one position to the next, and no
animation renders. This is true in 1P and 3P." No time was given. Same
recording as section 10, `8t224pppqe` (berlin, server recorder v5, `anim`
table at 15.06 s, 79 soldiers with `st` rows, human BF6 pid 1, the rest bots).

**What the data says.** A sweep of every soldier life past 15.1 s, on foot,
speed from his own samples, against his recorded lower state and his `lod`
(seconds of round):

| AI LOD | moving > 2 m/s in a moving lower state | moving > 2 m/s in `Lb_Stand` / `Lb_StandRelax` |
|---|---|---|
| 0 | 558 | 2 |
| 1 | 5 | 224 |
| 2 | 2 | 335 |

66 runs of a second or more, 553 s in all, every one at LOD 1 or 2 for most
of its length. Among them pid 233 Michael Brünig (nid 790) 21.27-37.50, pid
255 Frederik Gruber (nid 1089) 97.56-120.30, pid 247 Markus Kaiser (nid 1002)
63.50-85.23, pid 230 Rudolf Brand (nid 1274) 155.70 to the end, pid 224
Daniel Wilms (nid 883) 25.36-40.52. Nid 790 runs at 5 m/s from 21.27 with
`Lb_Stand`, then `Lb_StandRelax` from 27.29, while his upper state keeps
changing (`Ub_IdlePanzershreck1`, `Ub_StandAimPanzershreck`): the server
runs his torso but leaves his legs resting. This is AI-136: the server
simulates a bot far from every human in less detail and does not move its
lower machine off a resting state. LOD 1 does the same here (the ledger's 10%
was measured on another round). The motion is in the data; the state is the
server's resting one, not his gait.

**What the page drew.** Playing 24-34 s on the live page, following pid 233,
sampling every drawn bot's family against its drawn speed: 199 of 324 samples
over 2.5 m/s drew `stand` (pid 233 in all 65, pids 230, 224 and 226 the
rest). Until section 10 the speed bands walked these bots; since the recorded
lower state wins outright, their resting state froze the legs. **Viewer-side**
(the viewer trusted a state the server does not keep up at that LOD). A file
recorded before the state table has no `st`, reads the bands, and was never
affected; the first person sees other bots through the same renderer, hence
the report in both views.

**The fix.** `replay-recording.js` `lowerHeldByLod(rec, pid, lower, t)`: a
resting lower state (`Lb_Stand`, `Lb_StandRelax`, `Lb_Crouch`, `Lb_Lie`) of a
bot at AI LOD 1 or 2 is not his gait. `replay-bodies.js` `place` then hands
the renderer no recorded lower state, and `replay-actors.js` hands
`replayGait` a body without one, so the speed bands pick the legs with the
recorded stance (a resting `Lb_Lie` at 1.2 m/s crawls). A state that moves, a
transition, a jump or a blast's knockback is kept at any LOD, as is everything
at LOD 0, for a human (no `lod`) and in client files. After, on the same
window with the local viewer: 0 of 327 moving samples drew `stand`; pids 233,
230 and 224 drew `run`, pid 226 `crawl`. Test:
`ReplayServerOnlyTests.test_a_resting_lower_state_at_ai_lod_is_not_his_gait`.

Still open: the card's `AI LOD` tag (`round-replay-fidelity`) still explains a
sliding hull, which is unchanged; a bot hull at LOD 2 is not touched here.

## 12. The strafe lean: legs toward the side he moves to (2026-11-04)

Report: "From 0:22 to 0:24 when we spectate Player in 3P your soldier uses the
front walking animation to go from left to right ... it should be a side walk
animation." Same recording, `8t224pppqe` (berlin), Player pid 0, net id 891.

**What the data says.** `st` carries his state bits (`+0x3e6`, column 7):
`0x49` (forward, right) 22.80-23.65 s, `0x41` (forward) to 24.80, `0x48`
(right) 25.26-26.39, `0x49` again after. His samples: 22.9-23.4 he runs at
6 m/s 33 degrees right of his facing under `Lb_RunForward`; 25.36-26.49 he
moves at 4 m/s 90 degrees right under `Lb_StrafeRight`. Both are side steps
the user means: the first a diagonal, the second a straight strafe.

**What the page drew.** `run.lower` with the feet 7.9 degrees right of his
facing (the clip's own toe-out) at 23.2, 24.2 and 25.8 s alike, whatever his
travel. **Viewer-side**: the data has it.

**Why it was missed.** Retail has no sideways clip. `Lb_StrafeRight` plays
`3PRunLower.baf`, the forward run, and a diagonal stays in `Lb_RunForward`,
so the drawn clip was right, and section 10's "still open" took that as the
whole of it. The turn is engine code beside the state machine:
`BFSoldier::updateAnimations` (lnxded `0x0826e630`, client `FUN_004fb150`)
reads the state bits into a lean, eases it at 3.0 a second, turns the
skeleton's root `lean x 90` degrees about his up and each of `Bip01 Spine`,
`Spine1`, `Spine2` back `lean x -30`. The lean is +-0.8 on a straight strafe,
+0.5 right or -0.4 left on a diagonal (flipped backing): the legs 72 degrees
off his facing, 45 or 36 on a diagonal, the chest square to his aim. Ledger
ANIM-21 has the arithmetic and the addresses. The Mac client's symbols
(`recorpus.py BFSoldier::updateAnimations --build mac`) named the block; our
lnxded decompile confirmed it line for line.

**The fix.** `viewer/strafe-lean.js`: `strafeLeanTarget(bits)`, the engine's
ladder; `strafeLeanAt(rows, t)`, the eased lean worked out from the recorded
rows at `t` (a seek or a pause draws the same pose); `leanBody` /
`unleanBody`, the four bone turns about the body's up and their removal
before the mixer runs (three writes a bone only when it changes). The map
page's bodies get it from `replay-bodies.js` (`actor.strafeLean`) through
`bot-visuals.js`; `replay.js`'s own bodies through `replay-actors.js` and
`replay-gait.js` `setGaitPose`. While the lean is on the aim bend carries the
pitch alone, as the engine's does.

**After**, same file, local viewer, following Player:

| t | bits | lean | feet off facing | travel off facing |
|---|---|---|---|---|
| 23.2 | forward + right | 0.5 | 52.9 (45 + 7.9) | 33.8 |
| 24.2 | forward | 0 | 7.9 | 0.1 |
| 25.8 | right | 0.8 | 79.9 (72 + 7.9) | 89.5 |

`audit_replay_states.mjs` now counts it (`lean`, `features/replay-state-audit`):
on 8t224pppqe the live page drew 0 of 200 side steps, the local viewer 200 of
200, with 23 taps excused that are too short for the engine's own lean to
cross over from the other side. Tests: `tests/test_strafe_lean.py`,
`tests/test_audit_replay_states.py`.

Still open: the live page draws its remote soldiers (`netcode-render.js`)
without the lean. Neither it nor `net-relay.js` reads a soldier's state
bits today, so the lean's input would have to come off the wire first.

---

## Reproduce

```bash
cd tools/bf1942-models
python3 extract_pose.py USSoldier Thompson --out ./viewer/models/poses   # one pair
python3 extract_pose.py --matrix --export --out ./viewer/models/poses -j 8   # all 224, ~80 s
python3 extract_pose.py --matrix --export --gaits embed --out ./out-embed    # the old layout
python3 -m unittest discover -s tests -p "test_*.py" -q
```

Then serve `viewer/` and open `poses.html`; keys 1/2/3 for stance, Q/W/E for
motion.

## 11. A mod's lower states carry the weapon's name (2026-11-10)

Reported on `3cqup373fj` (FHSWEurope, manchuria-1945, recorded 2026-11-08 by
an updated BF42++, `anim` table of 28,403 states): at 3:06 soldiers still
glide, and one who stops and sets off again runs properly for a moment before
gliding. **In the data and drawn from a guess: viewer-side.**

- **The data** (`body_states.mjs --at 186 --window 8`): thirteen soldiers
  with rows in the window, every one of them in a state the viewer did not
  name. FHSW registers its lower machine per kit item, as the engine does the
  torso's: `Lb_RunForwardArisaka`, `Lb_RunForwardMosinNagant`,
  `Lb_StrafeRightTT33`, `Lb_CrouchArisaka`, `Lb_RunJumpSVT40`,
  `Lb_WalkForwardLowerNormal_JPN`. 7,170 of the table's 28,403 states are
  lower states; vanilla has 85, all weapon-free. The table still holds the
  vanilla names (`Lb_RunForward` is index 14891) but no soldier is ever in
  them. The transitions (`Lb_LieToCrouch`, `Lb_RunStandToLie`), the swim, the
  ladder, the blast and the parachute keep vanilla's names.
- **What the page drew.** `recordedGait` matched the vanilla names exactly, so
  every one of those states returned null and the legs fell to the speed
  bands, the path section 10 replaced for vanilla: a beat late, unable to say
  backward, and run -> walk -> run on the backward run's speed. The audit
  (`audit_replay_states.mjs`, live, 170-200 s) judged only the 18 `Lb_Stand`,
  the transitions and `Lb_Lie` episodes and skipped the rest, since a state
  with no family has nothing to be judged against; it was blind to every FHSW
  soldier on foot. A playing probe of the live page following pid 17 from
  176 s drew `run.lower` for his `Lb_RunForwardArisaka`, so the speed path
  does draw a run for a followed man; what it does for the rest of the field
  was not measured before the change.
- **The fix** (`remote-gait.js` `lowerBase`): a recorded lower state is read
  as the vanilla gait or transition state it extends, the longest vanilla
  name it begins with, unless what follows is one of vanilla's own
  continuations (`Lb_CrouchTurnLeft`, `Lb_StandInVehicle`) or a mod's seat or
  mount (`Lb_StandATgunGunner`, `Lb_StandVehiclePushRun`), which stay their
  own. `recordedGait`, `recordedStanceEntry`, `recordedClip` (so
  `Lb_RunJumpSVT40` plays the jump clip and `Lb_RunBackwardArisaka` the
  backward run) and `lowerHeldByLod` (a bot resting in `Lb_CrouchArisaka`)
  all read through it. Vanilla names read as themselves, so 8t224pppqe is
  unchanged.
- **Measured** (`audit_replay_states.mjs --recording 3cqup373fj --from 170
  --to 200 --serve viewer`): 69 of 69 lower-state episodes drawn across 38
  states, 30 of them weapon-suffixed (`Lb_RunForwardArisaka` 3 of 3,
  `Lb_RunBackwardArisaka` 4 of 4, `Lb_RunJumpSVT40` 3 of 3,
  `Lb_CrouchStrafeLeftArisaka` 2 of 2...). The two `bolt` torso misses are on
  the live page too and are a separate FHSW finding
  (`features/fhsweurope-extraction/README.md`, 2026-11-10).
- **Tests**: `test_remote_gait.py`
  `test_a_mods_weapon_named_lower_state_is_the_vanilla_state_it_extends`.

## 13. A grip's weapons that swing another clip (2026-11-13)

Report, on `3cqup373fj` (manchuria-1945, FHSWEurope, recorded 2026-11-08 by
Jan Paul): at 9:15 (t = 555) "they knife someone but there's no knife
reaching". Jan Paul (pid 27) stabs `ahalol`, the gunner of a 15 cm Type96
howitzer 1.2 m away, and the page drew him standing with his arm down.

- **The data was complete.** The file has the anim table (28,403 states, build
  stamp `Oct 18 2026 13:34:34`, after bf42plus `3979cd2`), the stab as
  recorded torso states (`Ub_FireKnifeAllies1` at 554.47, `Ub_FireKnifeAllies4`
  at 555.52), the `f`/`fire` rows for the swings and the kill
  (`score` kind 3, weapon `scoldID7`, 555.64). The stab direction in the
  `fire` rows, (0.852, 0, -0.524), points exactly at the gunner's seat
  (+1.02, -0.62 m). Nothing recorder-side.
- **The page did not draw it.** `audit_replay_states.mjs --from 553 --to 558`:
  `upper fire 1 of 2 drawn`, the miss being `Ub_FireKnifeAllies4`, 555.55-556.45,
  drawn `stand.upper`. Instrumenting `SoldierActions.fire` on the live page
  (a route handing the page an edited `soldier-actions.js`): for Jan Paul it
  ran in the standing stance and returned at once on
  `rig.has('Ub_Fire') === false`.
- **Why.** The Russian knife `scoldID7` aims on the `KnifeAxis` grip
  (`gaitAssets.grip`) and swings the Allied knife's five
  (`Ub_FireKnifeAllies1..5`, the hub it copied never being renamed:
  `features/con-reader-spellings`). A grip bundle held one clip a name, so
  `export_gait_clips` baked `Ub_Fire` from the grip's first weapon (the Axe:
  `3pFirekatanaA.baf`, `weapons: [Axe, katana, pick]`) and logged every other
  weapon of the grip as `plays X, not the grip's Y` and left it out. 180 such
  errors in FHSWEurope's `gaits.json`, 42 of them knives, bayonets and clubs
  (`scoldID7`, `scold`, `scoldWrenchID5`, `Nailclub`, `GermanShovel`,
  `Knife_SVT40Bayonet`, `Knife_Type30Bayonet`, `Knife_SG98Bayonet`,
  `PuukkoKnife`, ...); FHSW has 24. Vanilla, FH, DC, EoD, bf1918 and gcmod have
  none. Every one of those weapons' stabs was invisible in a replay and in the
  chase view.
- **The fix.** `extract_pose.py` (`SWING_VARIANT_SEP`) bakes each further clip a
  grip's weapons swing, or thrust, as `Ub_Fire~2`, `Ub_LieFire~2`, ... with its
  own `states[...]["weapons"]` and rate. `soldier-actions.js`
  `weaponSwingClips`, called by `foot-body.js` `footBodyClips`, hands a body the
  variant that lists the weapon in his hand under the plain name, so
  `SoldierActions`, the bot rig and the chase view are unchanged.
  FHSWEurope's `KnifeAxis.gait.glb` now carries ten variants (Allied 22
  weapons, JPN 13, GER 24, RUS 12, FRE, POL, GER43, ITA, FIN), `scoldID7` on
  `Ub_Fire~2`.
- **Checked** on the live page with the re-baked bundle and the new modules
  routed over it: Jan Paul's `Ub_Fire` is drawn from 554.4 and again from 555.5
  (the stroke that kills), `rig.has('Ub_Fire')` true. Tests:
  `test_gait_actions.py`
  `test_a_weapon_swinging_another_clip_gets_a_variant_of_its_own`,
  `test_soldier_actions.py` `test_a_weapon_gets_the_swing_variant_that_lists_it`.
- **Published in both trees** (2026-11-13): FHSWEurope and FHSW, 134-138
  gait files each, live sizes matching the local ones. `--gaits-only` does not
  see a grip only a level declares; those carry no knife.
- **The gliding at 4:40 was not reproduced.** Jan Paul's life there (nid 1782):
  recorded `Lb_RunForwardPPSh` at about 5.8 m/s, with 0.5 s of
  `Lb_RunBackwardPPSh`/`Lb_StrafeLeftPPSh` at 2.8 m/s around 279.2-280.1; a
  sweep of every soldier life in the file finds no moving soldier recorded in a
  standing state for 0.5 s or more at that time (143 such runs in the round,
  all blast flights, `LieToCrouch` get-ups and seated or mounted men);
  `audit_replay_states.mjs --from 270 --to 295`: every lower state drawn; the
  page, played from 4:36 with Jan Paul followed, draws `run.lower` throughout
  and his legs stride in the frames.

## FHSW's run stopped after one stride (2026-12-01)

On an FHSW or FHSWEurope level a replayed soldier or a bot ran one stride and
then slid, upright in the run's last frame. `lower.gait.glb` is baked from
`Lb_RunForwardLowerNormal`, whose script line is `addAnimation
<path> 1.6 1.6`: the rate in the loop word's place. The engine reads that word
as a bool off the front of its text, so it loops (ledger ANIM-29);
`ClipRef.loops` compared strings and said one-shot. The recorder and its
`anim` table were right.

- `animstates.py` `ClipRef.loops` takes the number at the front and
  `c_AsmPlayLooping`; `extract_viewmodel.py` `clip_loops` is the same rule.
- `bot-visuals.js` repeats a `.lower`/`.upper` clip whatever its bundle says
  (the local and remote bodies always did).
- `lower.gait.glb` re-baked in both trees (`--gaits-only`); `run.lower` is the
  one clip that moved, 13 keys to 14. No other tree has a gait baked as a
  one-shot (every `*.gait.glb` read).
- `audit_replay_states.mjs` gained `frozen`.
