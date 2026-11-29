# FinnWars mechanics retail and our other mods do not have

Surveyed 2026-11-29 from the install (`Mods/FinnWars`, 1.92d), read-only. Each
level was read from its base archive with its `_001`..`_010` patches over it.
Baseline: vanilla `bf1942`, `XPack1` and `XPack2` (`objects.rfa`, `game.rfa`,
`animations.rfa`, every level archive). "Our code" means
`tools/bf1942-models/bf42/`, the `extract_*.py` scripts and
`tools/bf1942-models/viewer/` as of `d545b4f5b`. A mechanic counts as unusual
only where neither retail nor our build already covers it. Several are vanilla
`.con` words put together in a way no shipped level does, so the exporter and
the page meet shapes they were never written for.

Archive paths below are paths inside the named `.rfa`. `objects.rfa` entries
start `objects/`. A level `L` lives in `bf1942/levels/L.rfa` (and its patches)
under `bf1942/levels/L/`. A test page is `map.html?mod=finnwars&map=<Level>`.

How these were found: `features/bf1942-engine-reference/surveys/mod_mechanics.py
--mod FinnWars` (words and patterns against the baseline), a word census of every
`.con`/`.inc` against the repo's code, the retail console registry
(`features/bf1942-in-the-browser/console-commands.json`), and a read of every
template the changelog names. The survey's `static-spawner` pattern does not
catch mechanic 1, because it only follows spawners that are children of a
placed template.

Ranked from most to least likely to break or look wrong for us.

---

## 1. Destructible obstacles and boulders placed as bare ObjectSpawners

**What it does in the game.** Tank obstacles (`tankobs_ste_M1`,
`panssarieste`) and boulders (`siirtolohkare`, `siirtolohkare2`) are not
statics. `StaticObjects.con` places an `ObjectSpawner` template directly. The
spawner holds a 150 HP `PlayerControlObject` with no seat. Explosives can
destroy that object, and it comes back 300 s later (obstacles) or 600 s later
(boulders). The changelog's "Cold bullet: patched some holes in the anti-tank
obstacle line" refers to these.

**Evidence.** `objects.rfa` `objects/MOVE_FILES/tankobs_ste/Objects.con`:

```
ObjectTemplate.create PlayerControlObject tankobs_ste_M1_PCO
ObjectTemplate.hitpoints 150
ObjectTemplate.create ObjectSpawner tankobs_ste_M1
ObjectTemplate.setObjectTemplate 1 tankobs_ste_M1_PCO
ObjectTemplate.holdObject 1
ObjectTemplate.minSpawnDelay 300
ObjectTemplate.team 1
```

`objects/MOVE_FILES/siirtolohkare/Objects.con` has the same shape, with
`minSpawnDelay 600`. So do `siirtolohkare2` and `panssarieste`. In a level, for
example `bf1942/levels/Frozen_Morning/StaticObjects.con`, the lines are
`Object.create tankobs_ste_m1`, then `Object.absolutePosition 302.36/109.97/636.24`.
No `setTeam` follows, so the spawner's own `team 1` picks the object. Hanko_Peninsula and
Viipuri_City place the same obstacles from `ObjectSpawns.con` pads instead
(`tankobs_spawner`, `siirtolohkare_spawner`). Viipuri and Holmon_Tolmays have
pads (`kivi`, `korsunreij_t`) whose object is itself the spawner
`siirtolohkare2`, a spawner that spawns a spawner. The `_indestr` SimpleObject
versions (about 220 lines) are ordinary statics.

**Levels.** 48 levels, about 3,570 placements (latest patch's `StaticObjects.con`):

- `siirtolohkare2`: 1,123 placements in 31 levels. The largest are Encounter_in_the_Woods (350), Karelian_Village (297), Cold_Bullet (116), Siiranmaki (60) and Storm_Over_Ilomantsi (43).
- `siirtolohkare`: 1,140 placements in 21 levels, including Encounter_in_the_Woods (350), Poppiuslinnake (289), Karelian_Village (200) and Summa (71).
- `panssarieste`: 743 placements in 16 levels, including Siiranmaki (216), Sohjananjoki (122), Poppiuslinnake (108), Viipuri (101) and Muolaa (63).
- `tankobs_ste_m1`: 549 placements in 18 levels, including The_Battle_of_Salla (96), Invasion_of_Tornio (68), Viipuri_Suburban (57), Frontal_Assault (45), Cold_Bullet (28) and Frozen_Morning (19).
- Radio stands (mechanic 13) are placed the same way in Encounter_in_the_Woods (6) and Syvari (1).
- Donner_Und_Blitzen places `saatana` 9 times this way.

**Our code.** Not built, as far as the code reads. `extract_map.py:3816`
`_place_template` calls `Assembler.build_node` on the placed template.
`build_node` resolves a spawner to the object it holds only for a child
(`bf42/assemble.py:3972-3990`, "A child ObjectSpawner is not a part"). A bare
`ObjectSpawner` root has no geometry and no children, so nothing is drawn.
`bf42/level.py:2298` `GAMEPLAY_KINDS` treats `objectspawner` as round
machinery, not scenery. `TemplateIndex.carried_spawners` (`extract_map.py:3590`)
also walks children only. The held-object law itself is built for a static's
child spawner (FHR-10, SPAWN-24, AI-121; `level-statics.js:844`
`buildHeldPads`, `spawned-craft.js:63`).

**Test.** Open `map.html?mod=finnwars&map=Cold_Bullet`, then Encounter_in_the_Woods.

- Correct: the anti-tank obstacle line and the boulder fields stand where the game draws them, with no holes.
- Drive a tank into an obstacle: it stops the tank.
- Blow one obstacle up with a satchel (`Kasapanos`) or an AT round: it takes 150 HP, shows its wreck effect and is gone. It stands again 300 s later, and a boulder 600 s later.
- Before baking, count the scene's nodes named after these four templates. The count should match the placement count above.

## 2. The self-flying SB-2 bomber, and the Murmansk train built on it

**What it does in the game.** A level pad spawns `Sb-2_autofly`, an
unmanned SB-2 that flies off on its own. It has no pilot seat. A
`c_ETRocket` engine pushes it flat out, and `automaticPitchStabilization` wings
keep it level. Eight seconds after it spawns, its `Bombstrike_Spawner` drops
ten `Bombstrike` bombs one second apart. Each bomb is a `PlayerControlObject` with 0.000001 HP. It
dies on impact and explodes through its armour effects. The bomber can be shot
down (1.92: "Made the automatic SB-2 bomber aircraft destroyable").
Murmansk_railroad redefines `Sb-2_autofly` in its own archive as the freight
train (`objects/tavarajuna`): the same unmanned rocket engine and stabilised
wings, with a smoke plume and no bombs.

**Evidence.** `objects.rfa` `objects/Vehicles/Air/Sb-2_autofly/Physics.con`:

```
ObjectTemplate.create engine Sb-2_autoflyengine
ObjectTemplate.setInputToRoll c_PIThrottle
ObjectTemplate.setEngineType c_ETRocket
ObjectTemplate.create wing sb-2Middle_Wing
ObjectTemplate.automaticPitchStabilization 1
```

`objects/Vehicles/Air/Sb-2_autofly/Objects.con`: `addTemplate bombstrike_spawner`
at `0.0/-2.0/0.0`. `objects/Vehicles/Air/Bombstrike/Objects.con`:
`ObjectTemplate.hitpoints 0.000001`, `ObjectTemplate.speedMod 100000`,
`ObjectTemplate.nrOfObjectToSpawn 10`, `ObjectTemplate.spawnDelayAtStart 8`.
Holmon_Tolmays `Conquest/ObjectSpawnTemplates.con` has
`ObjectTemplate.create ObjectSpawner pommarit` with
`setObjectTemplate 1 sb-2_autofly`, `MinSpawnDelay 30` and `MaxSpawnDelay 40`.
Murmansk_railroad `_001` `objects/tavarajuna/Objects.con`:
`ObjectTemplate.create playercontrolobject Sb-2_autofly`, with `addTemplate e_paska_juna`.

**Levels.** The bomber comes from pads in 5 levels: Holmon_Tolmays,
Olonets_Karelia, Operation_Tanne_Ost, Raatteentie and Siiranmaki. The train
re-skin is in Murmansk_railroad (1).

**Our code.** Not built. The `c_ETRocket` law is built (PHY-20: the engine
pins its own roll input to 1.0 every tick), but only for rounds.
`viewer/rocket-motor.js` is imported by `projectile-flight.js`,
`round-launch.js` and `torpedo-run.js` only. Nothing steps an aircraft
`PlayerControlObject` that nobody is aboard. The bomb's death on impact runs
through the collision-damage law, with the victim's `speedMod` times v²
(COL-3, COL-4). That law exists for occupied hulls.

**Test.** Open `map.html?mod=finnwars&map=Raatteentie` and wait at the
bomber's pad.

- Correct: the SB-2 appears, takes off unmanned and flies on.
- About 8 s after it spawns, ten bombs fall at 1 s intervals, each exploding where it lands (20 m radius).
- The bomber can be shot down. Another one comes 30 to 40 s later.
- In Murmansk_railroad, the freight train moves along on its own with its smoke plume. It does not sit parked.

## 3. Deployable guns and skis, and getting them back

**What it does in the game.** A kit item drops a mobile weapon: the Maxim,
the Sokolov Maxim, the L-39, the mortar, or a pair of skis. The hand weapon
throws an invisible projectile that carries an `ObjectSpawner`. After about 1 s
the spawner stands the gun or skis up as a vehicle. The gun has
`destroyOnExit 1`, so getting off destroys it. To get the item back first,
the player presses the seat's `c_PIPitch` control (arrow up or down in a land seat). That
swings `Mobile_harpatin`, a `RotationalBundle` 5.4 m behind the seat. Its
child `MobileAmmoDepot` starts 5 m below the pivot and swings up to the seat.
There it gives ammo type 17 (the deploy weapon's `AmmoType`), which puts the
item back in the kit. The player then climbs off, the gun vanishes, and they
can deploy again elsewhere.

**Evidence.** `objects.rfa` `objects/HandWeapons/Mobile_skis_hw/Objects.con`:
`ObjectTemplate.projectileTemplate Mobile_skisDeployProjectile`,
`ObjectTemplate.AmmoType 17`, and the spawner `Mobile_skisDeploySpawner` with
`SpawnDelayAtStart 1` and `spawnOffset 0/0.7/-0.1`.
`objects/Stationary_Weapons/Mobile_Maxim_gun/Objects.con`:

```
ObjectTemplate.destroyOnExit 1
ObjectTemplate.addTemplate Mobile_harpatin
ObjectTemplate.setPosition 0/0/-5.40
ObjectTemplate.create RotationalBundle Mobile_harpatin
ObjectTemplate.setMinRotation 0/-90/0
ObjectTemplate.setAcceleration 0/-20000/0
ObjectTemplate.setInputToPitch c_PIPitch
ObjectTemplate.addTemplate MobileAmmoDepot
ObjectTemplate.setPosition 0/-5/0
```

`objects/Stationary_Weapons/MobileRetrieve/Objects.con` has
`ObjectTemplate.create supplydepot MobileAmmoDepot`, then
`ObjectTemplate.radius 1` and `ObjectTemplate.addAmmoType 17 1 2.0 0`.
`Mobile_harpatin` is under `Mobile_Maxim_gun`, `Mobile_sokolov_gun`,
`Mobile_l39_gun` and `mobile_skis`.

**Levels.**

- The skis deploy is in the `FinSummer_Default_Winter_skis` kit and the `German_Default`, `German_Sniper`, `German_Soldier1` and `German_Soldier2` kits, which reach 57 levels.
- Mobile-gun kits come from kit pads: `Fin_ATgunner` (L-39) in Frontal_Assault, Honkaniemi, Kilpeenjoki, Road_to_Petroskoi, Siiranmaki and Suomussalmi, and `Fin_Mortar` and `Rus_Mortar` in Sortavala.

**Our code.** Partly built.

- The deploy round with its spawner is built for FH's mobile guns (`viewer/round-spawners.js:1-52`, `bf42/assemble.py:2956`).
- `destroyOnExit` is built (SEAT-38).
- A depot under a turning bundle is built only for a bundle that turns on its own, unmanned (SUP-23; `round-spawners.js:117` `depotOffsetAt`, on a round only). A depot under an input-driven bundle on a manned hull has no path.
- The seated soldier is served only by a depot on his own root (SUP-20, `supply.js:307`). That rule allows this trick.
- No code gives ammo type 17 back to the deploy weapon.

**Test.** Open `map.html?mod=finnwars&map=Frontal_Assault` and take the
`Fin_ATgunner` kit.

- Select the L-39 deploy item and fire: a mobile L-39 stands about 1 s later, 0.7 m off the ground, and the player can man it.
- Hold arrow up: the deploy item returns to the weapon bar.
- Press E: the gun vanishes. Deploy it again somewhere else.
- Exit without arrow up first: the gun vanishes and the item stays spent.
- Repeat with the skis on Battle_of_Goran (kit 6, `FinSummer_Default_Winter_skis`).

## 4. Skis: a standing rider on a car engine, poling with their arms

**What it does in the game.** FinnWars's `Kubelwagen` is not a car. It is a
pair of skis: a car-engine hull on four sprung wheels that draw nothing. The
rider stands (`c_SeatShowStandingSoldier`, with the seat animations
commented out). Their hands are IK-pinned to two poles. The poles hang on a
`RotationalBundle` that spins in pitch on the throttle input, so the arms pole
while W is held. Pads spawn the skis, and the `mobile_skis` deploy (mechanic 3)
uses the same hull with `DestroyOnExit 1`. Since 1.8 the skis have no minimap
icon, so they do not give players away.

**Evidence.** `objects.rfa` `objects/Vehicles/Land/Kubelwagen/Objects.con`:

```
ObjectTemplate.seatFlags c_SeatShowStandingSoldier
rem ObjectTemplate.seatAnimationLowerBody Lb_Hiihto
ObjectTemplate.addTemplate Suksi1
```

`Physics.con`:

```
ObjectTemplate.create RotationalBundle HandWheel
ObjectTemplate.setMaxSpeed 0/200/0
ObjectTemplate.setInputToPitch c_PIThrottle
ObjectTemplate.create AnimatedBundle Left_Sauva
ObjectTemplate.addSkeletonIK Bip01_L_Hand 0/0/0 -30/290/90
```

The engine is `c_ETCar` with `setTorque 2`. The front springs are
`c_PGFEngineGrip` and the rear `c_PGFRollGripWhenOccupied`, all with
`setStrength 25`.

**Levels.** `Kubelwagen` (skis) pads are in 12 levels: Battle_of_Goran,
Battle_of_Ladoga, Crossing_the_River, First_to_Fight, Frozen_Morning,
Honkaniemi, Kuhmo, Muolaa, Stalingrad, Suomussalmi, The_Lake and Winter_forest.
Kuhmo, Stalingrad and Suomussalmi also place skis as statics. The deployed skis
add 57 levels (mechanic 3).

**Our code.** Partly built.

- The standing seat flag is built (`extract_pose.py:4887`, `viewer/seat-ik.js:161`).
- Per-frame IK onto moving bundles is built (`viewer/seat-body.js:71`).
- The ground law for a `c_ETCar` hull is built (TANK-18..TANK-24).
- Not checked: a continuous, unclamped pitch spin on a throttle-bound bundle carrying the IK targets.
- Not checked: a car with no drawn wheels and 0.65 m ski meshes under it.
- The pad spawns are ordinary (SPAWN-9..SPAWN-11).

**Test.** Open `map.html?mod=finnwars&map=Frozen_Morning` and board the
skis at a pad.

- Correct: the soldier stands upright on two skis and is not seated in a car.
- Hold W: the arms pole in a circle and the skis glide. Release: the arms stop.
- A and D turn the front pair. Nothing floats above or sinks into the snow.
- The minimap shows no icon for empty skis.

## 5. Shovel: dig up a snow pile for cover

**What it does in the game.** Every shovel carries a second weapon on the
right mouse button. `Shovel_snow` throws a `pienilumikasa` (small snow pile)
projectile at 3 m/s after a 1.8 s dig. The pile rests where it lands, has
response physics and 9999 HP, and lives 250 s. Each life gets 12 piles. 1.91
changed "shovel and it's mechanics", and 1.92d fixed "soil spawned by the
shovel dropping through other objects".

**Evidence.** `objects.rfa` `objects/HandWeapons/Shovel/Objects.con`:

```
ObjectTemplate.addTemplate Shovel_snow
ObjectTemplate.create FireArms Shovel_snow
ObjectTemplate.setInputFire c_PIAltFire
ObjectTemplate.magSize 12
ObjectTemplate.fireDelay 1.8
ObjectTemplate.create Projectile Shovel_snowProjectile
ObjectTemplate.geometry pienilumikasa
ObjectTemplate.setHasResponsePhysics 1
ObjectTemplate.hitPoints 9999
ObjectTemplate.timeToLive CRD_NONE/250/0/0
ObjectTemplate.material 400
```

**Levels.** The shovel is in a kit in 70 levels.

**Our code.** Partly built. An alt-fire child `FireArms` under a hand weapon
is built for the bayonets (`viewer/bot-barrels.js:35`, SWB-12). A round that
comes to rest and lives out its `timeToLive` is built (`round-launch.js:205`,
`round-launch.js:894`). Not built: a resting round as a collider that stops
soldiers, vehicles or bullets. Material 400's damage tables are not checked
either.

**Test.** Open `map.html?mod=finnwars&map=Ayrapaa` and take any kit with a
shovel (slot 1).

- Right-click: after a 1.8 s dig, a snow pile lands about 1 m ahead.
- It stays put, does not drop through a trench or a log wall, and is still there 4 minutes later. At 250 s it is gone.
- Shoot at a soldier behind it: the pile stops the rounds.
- The 13th right-click does nothing.

## 6. Tunnel vision and the bleed screen

**What it does in the game.** The HUD darkens the screen's edges in red as
the player's health falls below 30. Below 15 a second full-screen red overlay
fades in. 1.92b reworked the bleed screen, and 1.92c made the tunnel vision
"less distracting".

**Evidence.** `menu.rfa` `menu/InGame` (MemeFile), read with `bf42/meme.py`:

- A `CullNode` on `Kit/IsAlive` draws a full-screen `VariablePictureNode` of `tunnel_vision.dds`. Its colour is 0.5/0/0, with alpha `Mul(Div(Sub(Soldier/SoldierHitPoints, 30), 30), -1)`.
- A `CullNode` on `Less(Soldier/SoldierHitPoints, 15)` draws `bleed2.dds`, with alpha `Mul(Div(Sub(HP, 15), 15), -1)`.
- The textures are `menu/Texture/tunnel_vision.dds` and `menu/Texture/bleed2.dds`. Vanilla's `menu/InGame` has neither.
- `game.rfa` `bf1942/Game/Init/Menu.con` sets `Game.setPlayerHitFlashTime 10` (vanilla 2).

**Levels.** All 72.

**Our code.** Not built. `viewer/hud.js` paints `hud-layout.json`, which is
`menu/InGame` flattened into 11 named regions (`hud.js:1-12`). Its colour
bindings are `var / div` only (`hud.js:414` `liveColor`,
`extract_hud_layout.py:349`), not a `Mul(Div(Sub(...)))` chain. No region holds
a full-screen overlay. Nothing in the code reads `PlayerHitFlashTime`.

**Test.** Open any level, for example Ayrapaa, and take damage step by step
(fall damage or a grenade).

- Correct: no tint at 30 HP or more. At 15 HP the screen edges are about half-dark red.
- Below 15 a red wash fades in, near full at 1 HP. Both clear on respawn.
- The hit flash lasts 10 (vanilla 2).

## 7. Destroyable and repairable wooden bridges held by a static

**What it does in the game.** `Woodbrdg_M1` is a static Bundle that holds
the intact bridge as a `PlayerControlObject` on a `holdObject 1` spawner, with
the wreck mesh beneath it. The bridge has 10 HP, so explosives drop it. It can
be repaired (`canBeRepairedAndDestroyed c_True`), and it respawns 300 s after
it is destroyed.

**Evidence.** `objects.rfa` `objects/Buildings/Common/Woodbrdg/Objects.con`:

```
ObjectTemplate.create Bundle Woodbrdg_M1
ObjectTemplate.addTemplate WoodbrdgSpawner
ObjectTemplate.addTemplate WoodbrdgWreck
ObjectTemplate.create PlayerControlObject Woodbrdg_PCO
ObjectTemplate.hitpoints 10
ObjectTemplate.canBeRepairedAndDestroyed c_True
ObjectTemplate.holdObject 1
ObjectTemplate.minSpawnDelay 300
```

**Levels.** 71 placements in 29 levels. Among them are Ayrapaa,
Battle_of_Goran, Crossing_the_River, Ihantala_Second_Day, Kollaa_Will_Hold,
Murmansk_railroad, Raatteentie, Sohjananjoki, Sortavala, Suomussalmi,
Taipale_River, The_Battle_of_Tolvajarvi and Vuoksi. Kuuterselka places one from
a pad (`silta`). `Woodbrdg_indestructible` (Casemate, Sohjananjoki) is a plain
static.

**Our code.** Partly built. A static's child spawner is baked as its held
object (`bf42/assemble.py:3972-3990`, the `heldSpawner` record) and given a pad
and delay on the page (`level-statics.js:844`, SPAWN-24). The repairable-death
escape is built in `viewer/armor.js:162`. Not checked: a held object with no
seat and no engine (built and tested on Tarawa's planes only), whether the
wreck under it draws only once it is gone, and the repair from destroyed back
to standing.

**Test.** Open `map.html?mod=finnwars&map=Crossing_the_River`.

- Correct: the intact bridge stands, and vehicles and soldiers can cross it.
- One satchel drops it: the bridge goes, the wreck shows and the river can no longer be crossed there.
- An engineer's wrench brings it back. Left alone, it stands again 300 s later.

## 8. Capture rules: a head count, and a misspelt team lock

**What it does in the game.** Many control points need two or more attackers
in the radius to start a capture (`minNrToTakeControl`): 102 template lines,
counted across base and patch archives. 15 of those lines, in 11 levels, ask
for three. 35 lines in 9 levels write `onlyTakableByTeam`, a misspelling of
`onlyTakeableByTeam`. The engine does not register it (FHR-6), so those points
can be taken by either side in retail, whatever the mapper meant. 1.92d's
first changelog line is about this: "Fixed min. players required on control
point capture mishaps on multiple maps".

**Evidence.** For example, Command_bunker `Conquest/ControlPointTemplates.con`
has `ObjectTemplate.onlyTakableByTeam 2`. Kollaa_Will_Hold
`_001/.../Conquest/ControlPointTemplates.con` has
`ObjectTemplate.minNrToTakeControl 3`. Counts: `minNrToTakeControl 1` 81,
`2` 87, `3` 15. The correct spelling appears in 5 levels.

**Levels.**

- Three attackers needed: Crossing_the_River, Invasion_of_Suursaari, Invasion_of_Tornio, Kollaa_Will_Hold, Lotinanpelto, Operation_Tanne_Ost, Sohjananjoki, Tali_Ihantala, Terenttila_Second_Line, Viipuri_Outskirts and Wilderness.
- Two needed: 36 levels.
- Misspelt team lock: Command_bunker, Hanko_Peninsula, Holmon_Tolmays, Kilpeenjoki (ctf, tdm), Leningrad, Olonets_Karelia, Road_to_Petroskoi, Sortavala and Terenttila_Second_Line.

**Our code.** Implemented. `bf42/level.py:1113` reads `minnrtotakecontrol`
and `:1115` reads `onlytakeablebyteam` only. `viewer/control-point-law.js:201`
starts a capture only with `count >= cfg.minNr` (AI-100, AI-115). The misspelt
word is ignored, as in retail.

**Test.**

- Open `map.html?mod=finnwars&map=Kollaa_Will_Hold` with bots. Stand alone, then with one teammate, in a 3-player point: no capture starts. With a third, the capture timer runs.
- Open Command_bunker: walk a Finn onto the point marked `onlyTakableByTeam 2`. Correct: it can be captured, as in retail. A rule that locked it to the Russians would be wrong.

## 9. Capture-gated vehicle pads (Donner und Blitzen, Poppiuslinnake)

**What it does in the game.** In Donner_Und_Blitzen, the first two Russian
boats spawn only after the Russians capture the first German point (1.92c).
In Poppiuslinnake, sandbag walls ("pushmap covers") stand only for whichever
side holds the point their pad belongs to. Both use the vanilla rule that a pad
spawns its template for its control point's current owner, and nothing when
that side has no template. Donner's version has a pad with only a team 2
object on a point team 1 starts with. Poppiuslinnake's version spawns a
`SimpleObject`, not a vehicle.

**Evidence.**

- Donner_Und_Blitzen `Conquest/ObjectSpawnTemplates.con` has `ObjectTemplate.create ObjectSpawner sturm` with `setObjectTemplate 2 type38raft`.
- Its `ObjectSpawns.con` has `Object.create sturm` with `Object.setOSId 1` and `Object.setTeam 2`.
- `ControlPointTemplates.con` has `ObjectTemplate.create ControlPoint Donner` with `team 1` and `objectSpawnerId 1`.
- Poppiuslinnake `Conquest/ObjectSpawnTemplates.con` has `ObjectTemplate.create ObjectSpawner push_mappi` with `setObjectTemplate 1 sandbagu_m1` (vanilla's `SimpleObject sandbagu_m1`). The same file has `pussi` for team 2.
- The pads are on points 1, 2 and 5. Two `pussi` pads have `setTeam 0`.

**Levels.** Donner_Und_Blitzen (1) and Poppiuslinnake (1, all three modes).

**Our code.** Partly built. Ownership switching for pads is built
(`viewer/hull-bodies.js:1585` `syncVehicleSpawnOwnership`, SPAWN-9..SPAWN-11).
The pad law stands vehicles, objects that draw nothing, and kits
(`round-spawners.js:33-52`). A pad that spawns a drawn `SimpleObject` is not
covered. The bake may also draw it as an always-present static through
`extract_map.py:3000` `union_spawned_objects`.

**Test.**

- Open `map.html?mod=finnwars&map=Donner_Und_Blitzen`. At the start, the two raft pads at the German point (618/75/233) are empty. Capture `Donner` as the Russians: two `Type38Raft`s appear. Lose it again: no more rafts spawn.
- Open Poppiuslinnake: sandbag walls stand at a point's pads only while the matching side holds it. They vanish within a second or two of the point changing hands, and the pads with `setTeam 0` never show sandbags.

## 10. The artillery kit: bombs from 200 to 3,950 m up

**What it does in the game.** The artillery kit's binoculars (`Artillery`)
fire an 8-round barrage of `ArtilleryBomb`s, with a 30 s reload ("Reworked the
artillery kit's mechanics", 1.82). The rounds leave from 20 barrel positions
200 m to 3,950 m above the viewer, in the camera's frame, at 35 m/s. They live
20 s, so the highest never land. 1.92 also made artillery spotting possible for
common infantry.

**Evidence.** `objects.rfa` `objects/HandWeapons/Artillery/Objects.con`:

```
ObjectTemplate.addFireArmsPosition 10/200/-5 0/0/0
ObjectTemplate.addFireArmsPosition 11/3950/0 0/0/0
ObjectTemplate.magSize 8
ObjectTemplate.reloadtime 30
ObjectTemplate.velocity 35
ObjectTemplate.velocityDependentOnHeat 1
```

`objects/Vehicles/Common/Weapons.con` has `ObjectTemplate.create Projectile ArtilleryBomb`,
`timeToLive CRD_NONE/20/0/0` and `radius 25`.

**Levels.** Artillery-kit pads (`artillery_kit`, `artillery_kit_rus`) are in
15 levels: Battle_of_Goran, Honkaniemi, Ihantala_Second_Day, Karelia_Isthmus,
Kilpeenjoki, Kuuterselka, Olonets_Karelia, Road_to_Petroskoi, Sohjananjoki,
Taipale_River, Teikari_Island, Terenttila, Terenttila_Second_Line, Terijoki and
The_Lake.

**Our code.** Implemented in principle. A hand weapon's barrels are
composed in the camera frame (`viewer/hand-aim.js:1-12`, XHIT-12), and heat is
built (GUN-14, GUN-15). Not checked: barrel offsets of kilometres, and the
round dying in the air at 20 s.

**Test.** Open `map.html?mod=finnwars&map=Kilpeenjoki` and take the
artillery kit at the Finnish base.

- Look at a spot about 300 m away and fire: bombs come down over the next few seconds, roughly ahead of where the player looks, 25 m blast each.
- Correct: no round appears at the muzzle.
- The eight-round magazine reloads in 30 s.

## 11. Aerosani (snowmobile): a propeller sled

**What it does in the game.** `Willy` is the aerosani: a land hull on sprung
skis with `c_PGFRollGrip`, pushed only by a `c_ETPlane` propeller. It has no
wing, and steers with front ski bundles on yaw. 1.92d added Russian AT mines on
Frozen_Morning so the aerosani can be stopped.

**Evidence.** `objects.rfa` `objects/Vehicles/Land/Willy/Objects.con`:

```
ObjectTemplate.create Engine WillyEngine
ObjectTemplate.setInputToRoll c_PIThrottle
ObjectTemplate.setEngineType c_ETPlane
ObjectTemplate.setTorque 12
ObjectTemplate.setNoPropellerEffectAtSpeed 150
ObjectTemplate.Grip c_PGFRollGripWhenOccupied
```

It also has `ObjectTemplate.create SimpleObject snowmobile_ski` and `lodsnowmobilePropeller`.

**Levels.** Frozen_Morning, Kuhmo (static), Stalingrad, Suomussalmi and
The_Lake (5). The_battle_of_Salla's `jeeppi` pad names `snowmobile`, which no
archive defines, so it spawns nothing in retail.

**Our code.** Implemented. FH's and FHSW's `NKL26` aerosan is the same
shape (`viewer/amphibious.js:66-80`, "The air screw", PHY-12). `seat-survey.js`
`rootDriveKind` hands a land hull pushed by a `c_ETPlane` to the land class.

**Test.** Open `map.html?mod=finnwars&map=Frozen_Morning`.

- Correct: the aerosani accelerates with W through the propeller's thrust and the propeller blurs.
- It steers with A and D.
- On the Russian side, an AT mine stops it.
- On The_battle_of_Salla, the `jeeppi` pad stays empty.

## 12. Armoured shield on skis (panssarikilpi)

**What it does in the game.** A one-man steel shield on skis. The soldier
lies behind it (`Ub_LieDownL39` upper body, FinnWars's own `Lb_panssarikilpi`
lower body), hands pinned to it, and pushes it along with a car engine. 1.91b
added "a lot of torque" and slowed it down.

**Evidence.** `objects.rfa` `objects/Vehicles/Land/Panssarikilpi/Objects.con`:

```
ObjectTemplate.seatFlags c_SeatShowStandingSoldier
ObjectTemplate.seatAnimationLowerBody Lb_panssarikilpi
ObjectTemplate.seatAnimationUpperBody Ub_LieDownL39
ObjectTemplate.addSkeletonIK Bip01_L_Hand 0/0.00/0 90/90/-90
```

**Levels.** Pads in 7 levels: Casemate, Poppiuslinnake, Summa, Suomussalmi,
Terenttila, Terenttila_Second_Line and The_Battle_of_Tolvajarvi.

**Our code.** Partly built, as for the skis (mechanic 4). The seat's named
animations come from the mod's state machine (`bf42/animstates.py`), and
`Lb_panssarikilpi` has to resolve there. Not checked.

**Test.** Open `map.html?mod=finnwars&map=Summa`.

- Correct: the soldier lies prone behind the shield, hands on it, and the shield slides on W.
- Their body moves with it and does not stand up through the plate.
- Rounds from the front hit the shield (20 HP).

## 13. Static manned objects and spawn objects

**What it does in the game.**

- Trench periscopes (`Periscope`, a standing seat with a 1P cockpit view) are placed as statics or from pads.
- Command_bunker places a `Maxim`, and Teikari_Island a `76rk27` gun, straight in `StaticObjects.con`.
- Radio stands (`Radio_Stand`, 50 HP) carry a `SpawnPoint` (group 73). Destroying one removes that spawn. Encounter_in_the_Woods and Syvari place them as bare spawners (mechanic 1).

**Evidence.** `objects.rfa` `objects/Vehicles/Land/Radio_stand/Objects.con`:

```
ObjectTemplate.create PlayerControlObject Radio_Stand
ObjectTemplate.hitpoints 50
ObjectTemplate.create SpawnPoint Radio_SoldierSpawn
ObjectTemplate.setGroup 73
```

The periscope is `objects/Vehicles/Land/Periscope/Objects.con`, with
`seatFlags c_SeatShowStandingSoldier`.

**Levels.**

- `Periscope` as a static: Frozen_Morning, Kilpeenjoki, Muolaa and Tienhaara. From pads: Battle_of_Goran, Hanko_Peninsula, In_the_Frontline, Raatteentie, Syvari, Terenttila and Terenttila_Second_Line.
- Radio stands: 9 levels, among them Encounter_in_the_Woods, Holmon_Tolmays, Honkaniemi, Rajamaki, Suomenlahti, Syvari and Tienhaara.
- A static `Maxim`: Command_bunker. A static `76rk27`: Teikari_Island.

**Our code.** Partly built. A `PlayerControlObject` in `StaticObjects.con`
is "unchecked" for FH too (`features/fh-mod-extraction/MECHANICS.md`, "Usable
buildings"). Spawn points on hulls are built (SPAWN-25, SPAWN-26, SPAWN-39).

**Test.**

- Open `map.html?mod=finnwars&map=Tienhaara`: the periscope can be entered and gives its own first-person view.
- On Encounter_in_the_Woods, the radio stand's spawn shows on the deploy screen. Blow the stand up (50 HP): the spawn disappears from the deploy screen.
- On Command_bunker, the static Maxim can be manned.

## 14. Mounted machine guns' own fire shake

**What it does in the game.** Every Maxim, DP, MG42, Browning and L-39 mount,
and the bomber guns, names a camera-shake state on fire. The L-39s use
FinnWars's own harsher `FireMachineGunShake_l39` and
`FireMachineGunShake_l39-44` (1.92: "Added a harsher camera shake to L-39").

**Evidence.** `objects.rfa`, for example
`objects/Stationary_Weapons/L39-Gun/Objects.con`, has
`ObjectTemplate.setFireCameraShakeAnimationState FireMachineGunShake_l39`.
That line appears 28 times in `objects.rfa`, and 32 times in level archives in
4 levels. The states are defined in `animations.rfa`
`animations/MGShakes.con`.

**Levels.** Every level with a mounted MG, which is most of the 72.
Ihantala_Second_Day carries its own `l39-44` copy.

**Our code.** Not built. `tools/bf1942-models/tests/test_weapon_words.py:77`
lists `"setfirecamerashakeanimationstate": OPEN` (1,460 uses across the mods).
No viewer file reads it. The states themselves are parsed
(`bf42/animstates.py:59-68`, CS-1).

**Test.** Open `map.html?mod=finnwars&map=Ihantala_Second_Day` and man an
L-39/44.

- Correct: each shot kicks the view hard, then it settles.
- A Maxim on Command_bunker shakes less, with the machine-gun shake.

## 15. Rifle chain: bolt-cycle states, the bayonet twin and per-level weapon sets

**What it does in the game.** Three parts:

- After every shot, a bolt-action rifle runs a separate `Ub_StandBoltAction<rifle>` state, the No4's reload clip at 0.6 speed, before it returns (`BoltActionAnimation.con`). 1.92d also says the rifle can no longer be switched away from mid-cycle.
- The bayonet rifle `Mosin-Nagant_bayonet_alt` sits in slot 1 with `SetWeaponLink 3`. It fires the slot-3 rifle's rounds, and stabs on the right button.
- Each level's own `animations/AnimationStatesSetUseAnim.con` switches whole weapon families' animation states off (`v_UseAnim_1939`, `_1941`, `_1941_rifles`, `_1944`, `_German`, `_Fin`) "to stabilize the game on network".

**Evidence.**

- `animations.rfa` `animations/BoltActionAnimation.con` has `AnimationStateMachine.createState Ub_StandBoltActionrndFinnSummer1944_Rifle1` and `AnimationStateMachine.addTransitionWhenDone _POSE_`.
- `animations/singleShotWeapons.inc` has `run AnimationStatesSetUseAnim`, then `if v_UseAnim_1939 == 1`.
- `objects.rfa` `objects/HandWeapons/WeapData/M91-30_bayonet.inc` has `ObjectTemplate.create HandFireArms Mosin-Nagant_bayonet_alt`, `ObjectTemplate.SetWeaponLink 3` and `ObjectTemplate.addTemplate Mosin-NagantStabFireArm`.
- Battle_of_Goran `_010` `animations/AnimationStatesSetUseAnim.con` has `echo 0 -> v_UseAnim_1939` and `echo 0 -> v_UseAnim_German`.

**Levels.** All levels. The bayonet twin is in 66, and the per-level switch in 71.

**Our code.** Implemented.

- The bolt chain: ANIM-7, ANIM-8, `viewer/arms-rig.js:387`, `viewer/soldier-actions.js:208`.
- The weapon link: FA-8, `bf42/con.py:3746`, `viewer/hand-weapon.js:256`.
- The bayonet stab: SWB-12.
- `if`/`var` blocks and a level's own `animations/` ahead of the chain: `bf42/animstates.py:390`, `extract_pose.py:3574`.
- `AnimationStateMachine.clearAllIdles` (19 uses) is not read.
- The mid-cycle switch lock has no word of its own in the data. If it exists, it comes from the play-once bolt state.

**Test.** Open `map.html?mod=finnwars&map=Battle_of_Goran`, take a Finnish
rifleman and fire the Mosin.

- Correct: the bolt clip plays at 0.6 speed after each shot.
- Press 1 mid-cycle: the bayonet rifle comes up only after the bolt finishes, with the same magazine count.
- Right-click: a stab.
- A German-family weapon has no 3P state on this level, so check that no soldier holds one.

## 16. Soldier movement and the walking bob

**What it does in the game.** FinnWars turns the walking view bob on at full
strength (`Soldier.cameraShakeFactor 1.0`; vanilla ships 0, BF1918 uses 0.8).
It also slows standing strafe to 3.0 m/s (vanilla 4.0).

**Evidence.** `objects.rfa` `objects/Soldiers/Common/CommonSoldierData.inc`:
`Soldier.cameraShakeFactor 1.0` and `Soldier.setStrafeSpeed 0 3.0`.

**Levels.** All 72.

**Our code.** Implemented (CS-14, CS-15, PHY-41; `bf42/con.py:2781`,
`bf42/con.py:2789`).

**Test.** On any level, walk forward in first person: the view bobs, stronger
than in BF1918. Strafe while standing: it is three quarters of the forward
walk speed.

## 17. Tanks that drown in deep water

**What it does in the game.** 29 vehicle templates take damage in deep
water. This is mostly the light tanks (BT-5, BT-7, T-26 variants and the StuG).
1.92a removed shallow-water damage from the M3A1.

**Evidence.** `objects.rfa` `objects/Vehicles/Land/bt-5/Objects.con`:
`ObjectTemplate.damageFromDeepWater 1` and
`ObjectTemplate.hpLostWhileDamageFromDeepWater 20`. Ilomantsi carries its own
StuG with the same lines.

**Levels.** Every level with those tanks.

**Our code.** Implemented (`viewer/armor.js:110-114`, HP-21; exported in
`bf42/assemble.py:92`).

**Test.** Open `map.html?mod=finnwars&map=Ilomantsi` and drive the StuG into
the lake. Correct: deep water costs 20 HP a second, and shallow fords cost
nothing.

## 18. Rain as placed effect statics (Viipuri Outskirts)

**What it does in the game.** Rain is 128 `sade` statics. Each is a looping
emitter of `vesipisarat` drops 16 m up, and a roof-rain sound object
(`kattosade`, `triggerRadius 101`) goes with it. The thunderstorm variant
(`ukkosade`) is commented out. A mod-wide snowfall effect, `e_Lumisade`, is
defined but no level uses it.

**Evidence.** Viipuri_Outskirts `Init.con` has
`run objects/effects/e_sade/effects.con` and `run sounds/kattosade.con`.
`StaticObjects.con` has 128 lines `Object.create sade`.
`objects/effects/e_Sade/Effects.con` has `ObjectTemplate.create Emitter Em_Sadepieni`
with `lodDistance 120`.

**Levels.** Viipuri_Outskirts (1).

**Our code.** Partly built. Placed effect statics are an ordinary bake
path. Not checked: 128 looping emitters with a 120 m LOD, and the roof-rain
sound object.

**Test.** Open `map.html?mod=finnwars&map=Viipuri_Outskirts`. Correct: rain
falls around the player in every part of the town, thins out past about 120 m,
and the rain-on-roof sound plays.

---

## Smaller differences worth a glance

- **Twin-turret T-26 arcs.** `T26-M31` limits its two turrets to -200..30 and -30..200 degrees, written as the bare `ObjectTemplate.MinRotation` (the reader maps both spellings, `bf42/con.py:131`). It is in 10 levels, for example Summa. Test: neither turret turns past its arc.
- **The Ju88 cockpit spawn.** Teikari_Island spawns players straight into the Ju88 (`setEnterOnSpawn 1`), as on FH's Tarawa (FHR-10, built).
- **Ground-dug T-26.** `stationary_t26-M33` is a hull with no engine, mass 25,000 and an 800 m LOD. It is in Kilpeenjoki only.
- **Six kits a side and random rifles.** Every level fills kit slot 5 (a 6th kit, like FHSW). The `rndFinn*_Rifle` kits roll one of three rifles through `setRandomGeometries 3` (KIT-1, KIT-2, built).
- **HUD settings in `Game/Init/Menu.con`.** `Game.setCrossHairSize 4` (vanilla 5). The chat and radio colours are swapped: the Axis is white, and the Allies are pink and red. `game.rfa` `Game/Init.con` adds `ControlMap.addKeyToTriggerMapping c_PIMenuSelect7 IDFKeyboard IDKey_7`, for the 7th item slot that only the unused bandage `Ensiside` (`itemIndex 7`) needs.
- **Not used anywhere.** The anti-personnel `Mine` (proximity `explodeNearEnemyDistance 3`), the held `MineInf` field, the bandage `Ensiside` (a one-shot self-heal depot) and `Ragdoll` are defined but no level's kit, pad or static uses them.

## Census: words FinnWars writes that no parser branch reads

Counted over every `.con`/`.inc` in the mod's archives and level archives,
comments and `beginrem` blocks excluded. "Read" means the word, or its `set`
twin, appears in any `.py` or `viewer/*.js` outside `tests/`. "Engine" is the
retail registry's verdict
(`features/bf1942-in-the-browser/console-commands.json`).

| Word | Uses | Levels | Baseline uses | Engine |
|---|---|---|---|---|
| `RayTracer.*` (8 words: `light`, `init`, `ambientIntensity`, `blockSize`, `onlyNearest`, `shadowsNearCamera`, `addIgnoreObject`, `sampleOffset`) | about 3,100 | 63 | 0 | unregistered (BattleCraft lightmap scripts) |
| `GeometryTemplate.shadowPrecision` | 63 | 62 | 0 | registered |
| `ObjectTemplate.positionalSpeedInLeft` | 52 | 1 (Stalingrad) | 0 | unregistered (a typo) |
| `ObjectTemplate.invisibleAtEndEffect` | 56 | 0 | 39 | registered |
| `ObjectTemplate.addPcoPosId` | 44 | 2 | 9 | registered |
| `ObjectTemplate.onlyTakableByTeam` | 35 | 9 | 0 | unregistered (FHR-6) |
| `ObjectTemplate.setFireCameraShakeAnimationState` | 32 in levels, 28 in `objects.rfa` | 4 | 19 | registered, `OPEN` in our tests (mechanic 14) |
| `ObjectTemplate.hasStartEffect` | 25 | 0 | 20 | unregistered |
| `ObjectTemplate.dragOffset` | 19 | 3 | 8 | registered |
| `AnimationStateMachine.clearAllIdles` | 19 | 1 | 6 | registered |
| `ObjectTemplate.addTemplateObjectTemplate` | 2 | 1 | 0 | unregistered (a typo) |
| `ObjectTemplate.setPrimaryBar` | 2 | 0 | 0 | unregistered |
| `Game.setPlayerHitFlashTime` | 1 | 0 | 1 | registered (10 here, 2 in vanilla) |
| `ObjectTemplate.spawnDelayAtConquestFlag` | 1 | 1 | 0 | unregistered |
| `ObjectTemplate.setMaxDev` | 1 | 0 | 0 | unregistered |
| `ObjectTemplate.projectileRotation`, `relativePositionIUpf`, `rotationalSpeedInUo`, `cvmChase1`, `AITemplate.addPluginT38Cover`, `bjectTemplate.intensity` | 1 each | 0 | 0 | unregistered (typos) |

Words FinnWars uses that the baseline never does, and that our code reads:

- `ObjectTemplate.minNrToTakeControl` (183, 45 levels)
- `damageFromDeepWater` and `hpLostWhileDamageFromDeepWater` (38 each, 5 levels)
- `canBeRepairedAndDestroyed` (3)
- `Soldier.cameraShakeFactor` and `Soldier.setStrafeSpeed`
- `ControlMap.create` and `ControlMap.addKeyToTriggerMapping`
- `ObjectTemplate.minRotation` and `maxRotation`

## Could not settle

- **Mechanic 1 against a real bake.** The verdict comes from reading the exporter. A trial bake was not run, because this survey did not write into `viewer/`. If the bake does draw them, the respawn and destruction tests still stand.
- **The SB-2's flight.** Retail behaviour for an unmanned `c_ETRocket` aircraft with `automaticPitchStabilization` wings comes from PHY-20 applied to an aircraft hull. That has not been checked on the lab server, and the bomber's speed, height and heading after spawn are unknown.
- **The retrieve swing.** Retail behaviour of an input-driven bundle's depot reaching a seated soldier rests on SUP-20 and SUP-23 (and GUN-2 for the swing). The seated soldier's absolute position against the depot's 1 m radius at full swing was not computed.
- **Where the mid-cycle switch lock lives.** No weapon word does it, so it is presumably the play-once bolt state. Not read in the binary.
- **Pads that spawn spawners.** `kivi` and `korsunreij_t` spawn the boulder spawner itself. Whether the engine's `spawnObject` runs a spawned `ObjectSpawner` as one was not read.
