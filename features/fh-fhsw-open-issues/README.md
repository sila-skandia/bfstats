# FH and FHSW open issues

Status: opened 2026-10-12, after the first hand-testing round of FHSW 0.81 in
the map viewer. This page is the list of what is still known to be wrong, what
was fixed without being looked at in the page, and what rests on reading the
game rather than watching it. One row per issue; close a row by naming the
commit, do not delete it.

The round's fixes are in the git log of 2026-10-12 (`7a70f201` to `d3c5aa45`)
and in the folders each row points at. The engine facts behind them are ledger
rows in [bf1942-engine-reference](../bf1942-engine-reference/ledger.md).

## What is installed and baked

* FHSW 0.81 on this PC (`Mods/FHSW`, chain FHSW -> FH -> bf1942), 143 levels.
  The earlier folder was a half-synced mix with no sound archive; anything
  extracted from it before 2026-10-12 is void.
* Ten levels baked locally and not published: battle_of_foy, berlin-1945,
  gold_beach-1944, hungary_forest-1945, midway-1942, monster_des_stahles,
  moscow_outskirts-1941, pakfront, prokhorovka-1943, ramelle_neuville-1944.
  `Battle_of_Antarctica` is not in the 0.81 client.
* Instant Battle lists four of them (Foy, Berlin, Gold Beach, Prokhorovka):
  the game's own rule lists a level only when it ships `SinglePlayerAllied.con`
  or `SinglePlayerAxis.con`. The other six ship no single-player layer, no
  pathfinding maps and no co-op game type, and open by URL
  (`map.html?mod=fhsw&map=<Level>`).
* mesh.bfstats.io still serves the bake of the broken install.

## How to re-measure

| Check | Command (from `tools/bf1942-models`) | What it answers |
|---|---|---|
| Weapon conformance | `python3 conformance_weapons.py --mod fhsw --levels battle_of_foy,berlin-1945,gold_beach-1944,prokhorovka-1943` | What a hand weapon's scripts declare beside what the trees carry and the page reads |
| First-person rig motion | `python3 audit_viewmodel_motion.py --mod fhsw` | Rigs whose clips turn the rifle in the hands, drop a part, or do not return. **Clean as of 2026-10-18**: 4,338 rigs played, 0 findings, 516 `AUTHORED` |
| Dropped weapon words | `python3 census_weapon_words.py --mod FHSW` and `tests/test_weapon_words.py` | FireArms words the script reader has no branch for |
| Vehicles and kits in the page | `flock /tmp/claude-1000/chromium.lock node audit_behaviour.mjs --mod fhsw --levels <level> --port 5310 --json <out>` | Drives, fires and spawns per level; one level per run (15 to 45 minutes) |
| Static audit | `python3 audit_mod.py --mod fhsw --audit sound models animation` | Guns under another weapon's script, level paint, rig motion |

## Open: a player sees it

Ranked by how soon a player meets it. "Seen" is how the issue is known.

| Id | Where | What is wrong | Seen | Lead |
|---|---|---|---|---|
| FHX-1 | Moscow Outskirts | Seven tanks on or beside `trainplatform_m1` do not move (T34_AP, T34-57, T34_ste, ValentineII_RR, KV-3Proto; BT7_AP in a revetment, T35 inside sandbags) | behaviour audit; page probe had T34_AP at 0.45 m/s | **Closed** by `ec110fbd` (2026-10-14): a static a parked hull stands on is a surface its wheels ride. Re-measured 2026-10-17 (page audit, node harness): T34_AP 25.5 m, T34-57 21.9 m, KV-3Proto 25.9 m in 6 s; the harness on `ac45ecd9` reproduces the stall. The rest is the level: ValentineII_RR is stopped by `LocomotiveSteam_M1_1` ahead and reverses; BT7_AP faces into its revetment and reverses out; T35 is ringed by 1 m sandbags (pad delay 9999); T34_ste is immobile by its own `Physics.con` (`setTorque 0`, `setAcceleration 0/0/0`). The platform pads field team 1's template only, so they stand once the Axis holds the point (SPAWN-2, SPAWN-12) T35 settled 2026-10-17: its col0 vertices meet the sandbags' vertical faces 0.33 m above its origin, so the push is horizontal and no spring lifts (collision-response 5.5, 6.4); the page's 1.78 m / 1.07 m equal the vertex-to-wall distances. Retail cannot climb out either. |
| FHX-2 | Prokhorovka | TB3 and TB3_T-40_SP72: dead or reversed controls, guns do not fire. Bf109-G6 dives 250 m hands-off | behaviour audit | **Closed** `8f5257a4` (2026-10-17): the TB3s' guns already fired on main; the dead or reversed controls were the audit dropping a ground-rolled TB3 at 70 m/s with its `TB3Airbreak` regulators at their stop. The audit now holds the flight 3 s and probes a heavy airframe 2.25 s; both TB3s fly and every seat fires. The Bf109-G6 dive is FHSW's data under AI-60; one offset line was misread (`setPositionOffset -0.5/0-0.42/0.569`, stream-read as (-0.5, 0, 0.42), CON-16; `9bb84e85`, needs the Bf109 re-extract and re-bake). Retail's hands-off attitude is not recorded |
| FHX-3 | Every level | A spent grenade, Panzerfaust, rifle grenade, satchel or smoke stays in hand and can be selected again: `changeWeaponWhenNoAmmo` (49 weapons) and `cantSelectWhenNoAmmo` (47) are honoured only for the explosives pack, by name (`hand-weapon.js`) | conformance tool | **Closed** `67b71244` (2026-10-17): the kit's item list is its `addTemplate` order (`Kit::Kit` 0x08295f60), and `selectBestLoadedWeapon` (0x08273a80) raises its first item with ammo when the held item is spent and says `changeWeaponWhenNoAmmo`, or at the end of a thrown weapon's hide time (FA-14). `cantSelectWhenNoAmmo` refuses an empty raise (`HandFireArms::enable` 0x08293bd3). `viewer/kit-select.js`; glbs patched with `patch_weapon_stats.py`. Page, Foy scout: two grenades thrown, the Greasegun comes up |
| FHX-4 | Berlin (Russian tank hunter) | The Molotov (`Molli`) leaves the hand with no wind-up: it declares `fireDelay 0.8` and no `fireOnce`, and `hand-fire.js` runs the wind-up only for `fireOnce` | read in code | **Closed** `27cd534e` (2026-10-17): a `fireDelay` weapon winds up whether or not it is `fireOnce` (FA-13: lnxded 0x0828a090, 0x08288890; client 0x0053d85a). Page, Berlin tank hunter: round and report 0.83 s after the trigger |
| FHX-5 | Foy, Gold Beach, Prokhorovka | Rifle grenades (`K98Grenade`, `GarandGrenade`, `No4Grenade`, `SG44Grenade`) are treated as hand throws: the round starts at the fist, the report plays at the click 0.8 s before the round, the rifle is hidden once the grenades are gone | read in code | **Closed** `27cd534e` (2026-10-17): the report already left with the round (`71d1770e`). A launcher's round now leaves from the eye plus `projectilePosition` (XHIT-12), and only a `hideDuringFireTime` weapon leaves the hand; nothing in the engine hides a weapon for running dry (FA-14). As a consequence every hand grenade's report now leaves with its round too |
| FHX-6 | Every level with lightmaps | Shadowed walls are darker than retail (Ramelle wall: retail 36/37/31, ours 26/26/22), and a vanilla-built mesh steps in brightness at its LOD distance: its farther LODs carry lightmap UVs of (0, 0), so they are drawn lit while LOD 0 is lightmapped | owner's report; `04a1677c` | By our reading of the client (LM-1) retail would sample the atlas's black corner on those LODs, which it does not show: there is a per-LOD gate we have not found. See [level-lighting-laws](../level-lighting-laws/README.md) |
| FHX-7 | Berlin | `RandomGerSeizedRifle10` (VG-1), prone reload: the rifle body turns 104 degrees against a still left hand | rig motion audit | **Closed**, mod data (2026-10-17): FHSW ships `1pLieReloadVG-1.baf` as a byte copy of the K98's `1pReloadK98.baf` while the weapon channel plays `VG-1Reload.baf`; the two files, read from the archive without the exporter (`viewmodel_source_motion.py`), combine to 104 degrees, as the rig plays. The audit accepts it in its `AUTHORED` table (`81cba1e2`) |
| FHX-8 | Gold Beach, Berlin, Foy | Reload clips flagged and not read: the Solothurn rifles (`HF_S18-*`, 110 degrees standing, at rest prone), rifle grenades (rifle 0.25 to 0.41 m from both hands), `M18_57mm_RLR`, Piat (`BOMB` ends 1.73 m off), Panzerschreck rocket (0.87 m, vanilla's is under the limit) | rig motion audit | **Closed**, mod data (2026-10-17): every flag reproduces from the archive bytes: the rifle-grenade hand-over-hand regrip, the Garand/G43/SG44 grenade fitting, the S18 set down on its bipod, the M18 on the shoulder, the Piat bomb and Panzerschreck rocket being loaded. Regrips are cleared by the audit's new unheld measure, the rest by `AUTHORED` (`81cba1e2`, `81434717`). The remaining open rig findings are being classified the same way |
| FHX-9 | Gold Beach, Moscow, Hungary | Towed guns (`45mmATGunmobile`, `Pak36mobile`, `IG37HEATmobile`, Nebelwerfer, `Flak18/36NoShieldAA`) can tumble when woken in play. `3f74baca` only stops the load settle writing the tumble back | behaviour audit; trace in [vehicle-collision-physics](../vehicle-collision-physics/README.md) | **Closed** `b33a425a` (2026-10-17): the body's root part was the first hull part the tree walk met, the left trail leg, not the mesh the engine's search finds (COL-15). Towed guns now settle in about 4 s with a 0.008 m first hop and recover from a shove; the hop came from the leg, which the engine never stands on the ground |
| FHX-10 | Gold Beach, Berlin, Moscow, Prokhorovka | The driver is thrown out or killed mid-drive: GmcAmmo, Nebelwerfer, PantherBunker, 45mmATGunmobile, PantherD, IL2, Ju87G | behaviour audit (`harness.exception`) | **Closed** except Nebelwerfer (2026-10-17): the TB3s crashed or bombed themselves once the pilot's seat was emptied (`8f5257a4`); the PantherBunker gunner died of his own shell's splash, retail-faithful (HFD-12; new info cause `veh.crew-killed-by-own-fire`, `e966f497`); GmcAmmo, 45mmATGunmobile, PantherD, IL2 and Ju87G do not reproduce. Nebelwerfer died 3 of 8 runs, only after GmcAmmo; the audit now names the killing blow (`aa5243b1`) Nebelwerfer not reproduced in 4 audits on main (2026-10-17), with a ring catching every soldier-sized hit. |
| FHX-11 | Single vehicles | SdKfz251/9 immobile (Prokhorovka); Zis3 and Flak18/36mobile guns do not fire (Hungary, Moscow); Cavalry_Nagant steers reversed (Prokhorovka); exit refused on ZIS-30 | behaviour audit | **Closed** (2026-10-17): SdKfz251/9 (46 m), SdKfz7Tractor-Pak43_41, the Zis3 (fires and aims; its four ammo guns are FH's selector trick) and the ZIS-30 exit do not reproduce. Flak18/36mobile's seat 1 is the deploy seat, right button only, whose rounds carry an ObjectSpawner and two killer charges: a mechanic the page lacks (683 FHSW guns), now its own row. Cavalry_Nagant turns right under D; the audit's verdict read a collision spin 2026-10-17: the deploy seat works (FHX-24); Cavalry_Nagant's turn under full lock is retail (TANK-14, lab), its centreline drive spring's side fixed `4689be00`; the steer verdict's collision spin is fixed in the audit (`169a1522`). Open: at speed the retail horse leans out of the turn and spins down, the page's leans in. Retail measured 2026-10-17 from the lab run's server recording (TANK-14): the lean reaches -5.0 degrees away from the turn centre at 109 deg/s, mean -1.23 over every sample above 4 m/s, and the speed falls 10.7 -> 4.5 m/s as the turn tightens. Not attempted here: the drive spring is shared by every ground vehicle. |
| FHX-12 | Every level | Bots and other soldiers never stab or use an alternate fire. The third-person clips are baked (`918e5197`, `945da4f1`); the bot code has no melee notion | read in code | **Closed** `f1c5865b`, `d7868664` (2026-10-17): retail's AI has no melee rule; the fire plan re-picks its weapon by range (`choseWeapon` 0x085cf0e0, AI-156), so a knife comes out inside 1.5 m, and the trigger is the AI template's `weaponFire` (AI-157), so a bayonet stabs on the right button. Desert Combat bots had made 55 of 57 kills with knives. A relay or room player's stab is heard, and drawn on a relay remote; a room remote's thrust waits on the room carrying kits |
| FHX-13 | Every level | A bullet's fly-by (`projectile.ssc`, `bulletair1..7`) is played to nobody since `af04b2b5` took it off the launcher. It belongs to a round passing a listener, which is not modelled | read in code | **Closed** in code `c464792d` (2026-10-17): a sample's `trigger Volume` line marks the effect it waits on (SND-37); the page waited on the whole volume. Bots' ray bullets now fly their round's script past the listener (`passing-rounds.js`). The six trees take the flag with the sound re-extract (2026-10-17) |
| FHX-14 | Hungary Forest | Hungarian voices 404 (`voices/hun/*.mp3`) | behaviour audit | **Closed**, not reproduced (2026-10-17): `0bafde8e` added Hungarian and the FHSW voices step re-ran on 2026-10-15; local and live trees serve `voices/hun`. FHSW's `ctf-sounds.json` predated it; its `ctf_voices` step is re-run. The voice extractors now take every language the chain's soldiers declare and each line from its own script's path (`2fa51779`), and an unvoiced soldier is silent (`1e95472a`) |
| FHX-15 | Foy | With the knife in hand the player's third-person body still reports `M1Garand` | page probe | **Closed** `f3991834` (2026-10-17): two raises in one tick left a stale pose load running in `foot-body.js` `ensureFootBody`, which swapped the body back when it landed |
| FHX-16 | Three and four of one gun in range | The world-fire pool is three patches per weapon name and three of `shells.ssc` within 10 m: a fourth shooter is dropped or takes the oldest | read in code | **Closed** `c464792d` (2026-10-17): one sample buffer (file, 3D, loop, stream) holds 8 instances across every object; a one-shot steals the oldest, a loop the farthest and only for a nearer play (SND-38). World fire is 8 patches per weapon under that rule, effect scripts 8 per script |
| FHX-17 | Sticky charges, Panzerfaust30 | `isSticky 1` (Haft-Hohlladung and two more) does not stick; `delayToUse 1` has no reader | conformance tool | **Closed** `dc6ba096` (2026-10-17): `isSticky` (ProjectileTemplate+0x1ab, tested at 0x0831ef16) attaches the round to the struck object at the contact point and keeps its fuse running; glbs patched with `patch_round_depots.py`. `delayToUse` (FireArmsTemplate+0x244) is read by no game code in either binary |
| FHX-18 | Gold Beach | `beach_spawnpoint_4` is 1.1 m under the terrain. Pakfront's `t_34` spawn is authored 2.1 m under it in the level's own `ObjectSpawns.con` | audits | **Settled** `b421a2a5` (2026-10-16): retail stands a spawned soldier or hull at the point's pose and the terrain lifts it out on its first tick (ledger SPAWN-28); the page already lifts a soldier spawn onto the ground (`spawn-safety.js` `resolveSpawn`), so the authored depth is harmless in both |
| FHX-19 | Ramelle, Moscow | Bots stall | behaviour audit | **Root-caused, parked: owner's call** (2026-10-17). FHSW 0.81 ships no single-player layer, AI.con, strategic areas or search maps for Ramelle or Moscow, so retail runs no bots there. The page's two stand-ins stall: the nearest-enemy-flag fallback leaves the side holding every capturable flag idle, and the painted nav map cuts Ramelle's streets and bridge (13.3% agreement with the baked map in FHSWEurope's copy of the level, with which the bots route cleanly). Generated bot data is a separate project |
| FHX-20 | World objects | Grenades and rockets in flight, deployed weapons, mines and the CTF flag do not wear the level's alternative-path textures; the parachute canopy is not repainted on an in-page level switch | read in code | **Closed** `7d600f93` (2026-10-17): the client's texture load walks the level's alternative paths for every texture-creating TextureManager slot (LOAD-20: `0x00642340` via `0x006429d0`). Round clones, replay props, deployed weapons, CTF flags, canopy copies, cockpits and the effect libraries wear `wearPagePaint`, and the level switch repaints what the page kept. Aberdeen's Willys interior: 0 of 3 level textures before, 3 of 3 after |
| FHX-21 | FHSW Centurion, CenturionCS, AT17 (Operation_Varsity, Siegfried_Line-1945, Desert_Hill) | The `*_FireExtinguisher_PCO` seat's right button does nothing: `TankFireExtinguisher15/25_Alt` (FHSW `Common_Extinguisher/Weapons.con`, `c_PIAltFire`) throws an `invisible 1` round at `velocity 0` that carries `Extinguisher_repairpoint` for 7.5 s and plays `Extinguisher7.ssc`. Retail draws nothing; the page builds no gun group for it (`gun-groups.js` placeholder guard), so neither the sound nor the repair point happens | behaviour audit, minor `veh.fire-tool-unmodelled` (2026-10-16) | **Closed** `ebf6010f` (2026-10-16): the round's SupplyDepot children ride `projectile.depots` (`assemble.py`; `patch_round_depots.py` wrote them into 1,063 finished glbs of fh, fhsw and fhsweurope); the page keeps the group, flies the round as an undrawn body and stands the depot on it while it lives (`map.html` `guns.onRoundDepots`, `supply.js` `SupplyField.add`). Behaviour audit, Desert_Hill's three Centurions: the extinguisher seat fires once on the right button and the world gains one depot (`roundDepots: 1`), no finding; new cause `veh.round-depot-missing` |
| FHX-22 | FHSW Operation_SpringAwakening (`rusbase_su_01`, ISU152 5.7 m); FHSWEurope battle_of_iwo_jima (`m4_poa`, Sherman-POA_USMC 0.64 m) | A pad the level placed under the terrain. The page stands the ISU152 on the ground; the Sherman's wheels start 1.3 m under an 8-degree beach and the load settle's springs throw it 7 m up and 9.7 m down the slope (a node trace of the body world's settle, `hull-bodies.js` `settlePlacedVehicles`, 2026-10-16) | behaviour audit, minor `veh.pad-under-ground` | **Closed** `b421a2a5` (2026-10-16): retail hops a buried hull out and drops it beside its pad (server-lab recording of the ISU152: +11.38 m in the first tick, peak 119.24 at 0.40 s, rest 112.2; ledger SPAWN-28). The page lifted it 25.7 m because static (`hasMobilePhysics 0`) parts met the ground; they no longer do, and its settle now matches the recording to 0.01 m. The Sherman hops 4.6 m and rests 4 m down the beach. Behaviour cause `veh.pad-under-ground` is info, retail-faithful |
| FHX-23 | FHSW `DeployedMortar` (the mortar a kit deploys) | `lodDeployedMortar` is missing from `DeployedMortar.glb` and from its cockpit glb, so the deployed mortar has nothing to aim or fire with. Predates the 2026-10-16 batch | static audit, play-breaking `vehicle-part-missing` (`v_static`, `audit_play.py` vehicles; FHSW's only remaining `v_static` failure, 2026-10-16) | **Closed** `2a9af3a0` (2026-10-16): the exporter was right; the tree's glb predated the 2026-10-14 `CreateInvisible` subtree fix (12 nodes, a fresh export 49). 77 FHSW model glbs, FH's EnterpriseElevator and XPack2's Goblin and Natter were re-extracted with the new `mod_pipeline.py reextract`; level scenes were already current. `verify --mod FHSW --no-gates` passes all seven steps |
| FHX-24 | FH and FHSW mobile guns, artillery, torpedoes, spawn posts | A round that carries an ObjectSpawner spawns nothing: 683 FHSW FireArms (every mobile gun's deploy and killer rounds, e.g. `Flak18/36mobile_Transform_PCO1`; `PenetrateExplosion*`; `TorpedoRedDummyPCO`; `AdvancedPost_*`). The page drops them as placeholder guns (`gun-groups.js`), so a deploy seat does nothing | FHX-11 investigation, behaviour audit minor `veh.fire-tool-unmodelled` | **Fixed in code** (2026-10-17): rounds stand their object, a vehicle, a logic object (supply crates, timed spawn posts) or a kit (SPAWN-29..32); the killer charge bursts at the end of its life and kills anyone still seated (AI-76); the node pool grows; `teamOnVehicle` and the hold's offset apply; the audit judges the deploy sequence. Page, Moscow: the static stands at 4 s, enterable, its 88 fires. Commits `ad984525`..`6076afe7`. Trees: the overnight re-bake and `patch_round_spawners.py`. Open: the retail lab comparison (the probe never reached the gun); bots unaware of grown nodes. `TimeLimitedSpawn` posts on the deploy screen is **scoped** (2026-10-17): the page cannot offer them because `assemble.py` `logic_object_record` writes only a COUNT, `spawnPoints: N`, and the deploy list is `spawnFlags(extras)` built once from `scene.json`, joining a `SpawnPoint`'s `setGroup <n>` to a `ControlPoint`'s `spawnGroupId <n>` (`spawn-flags.js`). To offer a stood post the record needs each point's local position, rotation and group, and the viewer needs to add and remove a group's spawns at run time as the post is stood and dies. That is an exporter change, so it wants a re-bake and was left out of the 2026-10-17 asset batch rather than landed half-way through it |
| FHX-25 | FHSW, FHSWEurope | A dead soldier's kit and the kits on weapon tables draw nothing: no pickup glbs were exported | FHV-5 page check | **Fixed in code** `71ae01ad`, `71173713` (2026-10-17); the trees take the kits step in the overnight run. Audit cause `kit-pickup-not-exported` |
| FHX-26 | Every tree | Textures the game cannot find were filled by routes it does not have (other levels, basenames); reflection cubes with a missing face were filled the same way; model paint per level matched by basename | texture-route research (LOAD-21..27) | **Fixed in code** (2026-10-17): misses draw `texture/defaultTexture` as in retail; Caen's Shermans wear the Canadian paint; desert levels gain their Africa-painted vehicles. Vanilla, XPack1, XPack2 and FH re-baked; FHSW and FHSWEurope overnight; the model trees' models step is still to run |
| FHX-27 | FHSW Midway-1942 | `B26_T` does not move: on entry its hull drops 3.12 m, its engines go under the water level, the water gate holds the revs at 0 and it loses about 20 hp/s. The level's `APrunway_Comp_Dummy` (ObjectiveMode `ObjectSpawns.con`, y 134, 3 m above the runway) carries four Obstacle-class planes that cut the bomber's tail, and the body-statics pass pushes the hull down until the fin clears (collision-response 5.5; OBS-2/3 veto an obstacle's response only above |vRel|^2 0.1). The SBD's short damaged roll is likely the same | behaviour audit 2026-10-17 (agaud) | **Settled, retail-faithful** (2026-10-17, no commit: nothing to change). Retail pushes it too. The Obstacle veto of OBS-2/OBS-3 lives in `handleCollision`, and the per-hit path calls no handler below the 0.1 squared-relative-speed gate, where the response runs anyway: `ResponsePhysics::checkObjectVsObject` `0x08259690` loads 0.1f at `0x08259e3d` and the `je` at `0x08259e4c` reaches the handler path `0x0825a1f6` only above it, the fall-through going to `impulseOn` (OBS-10, collision-response.md 6.2). So a hull at rest inside an obstacle plane is pushed out one penetration depth a tick in the real client as in the page, and the fresh spawn is awake besides (COL-10). The level's `APrunway_Comp_Dummy` is FHSW's own authoring. The SBD's short damaged roll is the same mechanism |
| FHX-28 | FHSW Monster_des_Stahles | The `E16A1` on the Oyodo catapult (holdObject 1) never leaves the hold at full throttle (0.6 m, 0 m/s), while the Yamato's `A6M2-N` on the same kind of hold releases. Wrecks of B25-A, F1M2 and F2A-3 settle 12 to 17 m below their deck spawn, possibly through the deck | behaviour audit 2026-10-17 (agaud) | **Fixed** (2026-10-17). Not the hold: the E16A1 did release, in 0.1 s, and then sat still at full throttle because the page was flying the wrong engine. FHSW hangs an observer station inside the aircraft, a nested `PlayerControlObject` (`E16A1_PCO1`) carrying a `torque 0.01` dummy engine and a self-repairer, and `aircraftSpec` took every `c_ETPlane` Engine in the subtree. A nested PCO is its own object (AI-121's `getEngineFromChildsAndSiblings` never searches into one), so its engines, wings and gear are not the airframe's. Probe `sim_vehicles_harness.mjs catapult`, before: released 0.1 s, moved 7.3 m, top 0 m/s; after: released 1.47 s, moved 57.5 m, top 14.0 m/s, with the level's A6M2-N, F1M2, A6M5c and Kate bit-identical. 114 exported aircraft carry a plane Engine under a nested PCO, the FHSWEurope TB3 parasite carriers among them (the slung I-153's 19 torque added to the mothership's four of 2.6, which bears on FHX-2). Guard `tests/test_flight.py test_a_crew_stations_engine_is_not_the_airframes`. Still open on this level: the wrecks settling below their deck spawn. (A Catfish that looked driveless was the probe boarding a different copy, FHX-29, withdrawn) |
| FHX-29 | ~~FHSW Monster_des_Stahles~~ | ~~`F4F-3S_Catfish` resolves no drive at all~~ | probe `sim_vehicles_harness.mjs catapult`, 2026-10-17 | **Withdrawn, never a defect** (2026-10-18). The probe's own bug: `mount()` seats a bot in the nearest FREE candidate of a template, and the battleships carry eight Catfish, so it boarded `F4F-3S_Catfish_7` while the probe watched the held record of a different copy — one still parked under the `spawners` group, which has no vehicle instance because nobody is in it. Following the craft the bot actually boards: instance present, rootKind `air`, released at 1.47 s, 31.3 m, top 14.4 m/s, in line with the F1M2's 30.6 m and 12.7 m/s. The probe now resolves the held record from the seated candidate |
| FHX-30 | FHSW Iron_Monster (`Flak18/36mobilestatic#seat1`), Tunis-1943 (`94mmAA#seat0`); FHSWEurope stashuv_area (towed Flak 18/36 x2), sector115-1946 and invasion_of_usa-1948 (`94mmAA#seat0`), invasion_of_usa-1948 (`AMX50_APCR`, 47 shots no spawner), rush_to_baghdad (`Howitzer105mm#seat0`, 33 shots no spawner) | `veh.deploy-hull-survived`: the deploy seat's killer charge never destroys the hull it was thrown from (the static stood at 0.3-4.4 s, hull never died), so the mobile gun and its deployed static coexist. The FHX-24 killer mechanic (AI-76) runs but the charge's damage does not finish the hull | behaviour audit `--quick`, 2026-10-19 batch (the 5 new FHSW levels) and stashuv_area before it | **Fixed in code** (2026-10-27; viewer `0c42b0f6`, `5e4e6f3d`, `1dc9ca07`, audit `6bb3b8e2`, `096eb7ac`, `122d4fe4`). Four causes, none of them the charge's damage. (1) **Audit, deploy-seat class:** a seat was a deploy seat whenever one gun's round carried a spawner and another burst at end of life, so the 94mmAA (an AP shell's held `PenetrateExplosion9cmInvis` beside the AA flak shell) and HanomagM (its mine's undrawn icon) were judged as mobile guns; and the towing tractors (`c7p-wz1897`/`wz1917`/`wz36`, `M3A1-BoforsM1936`, every `*_SpawnerGunBarrel` family) unhitch on Fire and re-hook on Alt, and their re-hook killer is `material2 613` against the tractor's 30/34, which has no damage-mod cell (DMG-1): retail never kills the tractor. Now `round-spawners.js deployRole` reads it from data: a deploy seat DROPS (<10 m/s) a round whose spawner lets go a drawn PCO, and the hull is owed its death only when a dropped killer is lethal to it by the material table (613 on the guns' 32 is 999x). (2) **Audit, unfielded hull:** every deploy-hull-survived on a Flak/Bofors/85mm static or mobile (iron_monster, kharkov_winter, pakfront x3, stashuv) tested a node the pad or round pool had not stood (`padAbsent`), which `splashTargets` never finds; the audit stands it first (`__standPad`). (3) **Viewer, killer flight:** the charges say `setHasMobilePhysics 0` / `setHasCollisionPhysics 0` (the Projectile constructor sets both bits, 0x0831faa9); the page flew them at 1 m/s and swept them, so a static standing in front ended the charge on contact (`dieAfterColl`, no effect) and it never burst. Exporter writes `hasMobilePhysics`/`hasCollisionPhysics` false, `projectile-flight.js` neither moves nor sweeps such a round. (4) **veh.round-spawner-missing** was the audit sampling live rounds every 4 frames: a shell into a wall a few metres out is gone before a sample (rush_to_baghdad Howitzer105mm: 0 sampled, 2 launched, 1 stood). The page now counts launches (`state().launched`), and only the shots of guns that carry a spawner count (a Hummel's selector fires APHEDS, which carries none). The spawners are `PenetrateExplosion*` / `ArtyEffectPCO*`: 1 hp PCOs held on the shell (`holdObject 1`, abandon clock 10 s / 20 m), the incoming sound and burst effect (`ProjectileMortar.ssc`, `e_ExplMedRocket`) and, for `PenetrateExplosion*`, a 14 m explosion where the shell dies; the page stands them and was right. **veh.immobile** (fall_weiss `c7p-wz1917` 1.4 m/s, prokhorovka `SdKfz7Tractor-Flak18/36` 0 m): the tractor drove on the towed gun's Engine (torque 2.03, the last Engine `collectChassis` walked; the towed gun is baked under the hook as spawner-held objects) and took the gun's carriage for its hook Spring's wheel; both now skip spawned objects (`spawned-craft.js traverseOwn`): 8.6 and 12 m/s after. After, quick audit: fall_weiss's three C7Ps `veh.deploy-sequence` info, kharkov Bofors mobile and M3A1 info, iron_monster static info (killer at 3.0 s, static at 4.1 s), pakfront 85mm x3 info, Brummbar/Howitzer105mm/94mmAA/DeployedMortar/HanomagM no finding. **Data (2026-10-28):** blast radius measured over every tree's model glbs and exported levels (remote-only levels read from the volume): vanilla, xpack1, xpack2 and FH have no round the page moves that clears a bit. FHSW: 15 model templates re-extracted (`mod_pipeline.py reextract`), 3 levels patched (arnhem-1944, moscow_outskirts-1941, ramelle_neuville-1944). FHSWEurope: the 15 earlier re-extracts, 8 more models and 31 pose/rig glbs (the AP mine spawner rounds, BAKA, Delorean, KA52, searchlight) and 19 levels (6 restored from remote-only first) patched with `patch_round_physics.py` (JSON chunk only, by rename). Rounds left alone on purpose: `magType 2` markers (spotters, binoculars: never fire) and rounds living under 0.05 s (yell, jumper, bravery, Komet fumes). Published. Open: stashuv_area's SdKfz7 tractor is wrecked by its own damage clock during the drive test (the same template drives 42 m and deploys clean on prokhorovka, so the level's pad); eastern_blitz's absent `c7p-wz1897` drives 9.8 m (two pad variants at one spot). Also fixed alongside: `veh.round-depot-missing` on stalingrad_redsquare `Stationary_Dp1928` (a 0.01 s horn round's depot, now counted), and rheinuebung's battleships no longer read as deploy seats. See [fhsweurope-extraction](../fhsweurope-extraction/README.md) 2026-10-27 FHX-30. |
| FHX-32 | FHSW Operation_Hailstone | 8 of 12 sampled soldier spawns (`alliedbase_*`, `island_*`, `aabase_*`) drop the tester swimming: feet settle 1.4 m under the 45 m water plane. Measured 2026-10-19: the collider is healthy (heightmap dim 2048 loads; `surfaceHeight` on open sea answers the water level on Midway-1942 the same), but NOTHING covers those coordinates — no placement, no skipped row in `scene.json` within 120 m, only pad vehicles (AichiVal y 55, Ha-Go 50.8) floating at pad height over open water. Spawn names suggest objects a spawner stands later (the Truk fleet / airfield) that the bake or the page never stood; same level also raised `veh.audio-not-built` (AichiVal) and `air.diverges` (`Avenger_WingFold` — folded wings may be retail-faithful non-flight) | behaviour audit `--quick`, 2026-10-19 second batch | **Fixed in code** (2026-10-19). Not a spawner: the bake read the wrong layer files. The level's only game type runs `ObjectiveMode/SoldierSpawns_8km`, `ObjectSpawns_8km` and `ControlPoints_8km` (root `ObjectiveMode.con` and the `GameTypes/` copy agree); the canonical `SoldierSpawns.con` / `ObjectSpawns.con` / `ControlPoints.con` beside them are stale pre-8km copies, 4096 m off on z, that no script runs — `alliedbase_spawn1` is authored at z 6934.53 (terrain 55.1 m, dry; the authored y is 55.32) and was baked at the stale z 2838.53 (sea floor 21.4 m, 23.6 m under the water). `parse_game_type` recorded only the DIRECTORY of runs whose basename is exactly canonical, so the `_8km` files were invisible and `load_gameplay_objects` read the stale ones; the 4096 shift also explains the floating pads (AichiVal's pad moved x-identical, z −2828.6 → −6924.6, 6 m from the `axisbase` flag). Fixed in `bf42/level.py`: `GameType.files` records the full run path(s) per layer ingredient (variants matched by canonical-name prefix; two files of one ingredient concatenate in run order, the `ObjectSpawnsAllied/Axis` family), `composed` covers them, and `compose_game_type_layers` corrects a same-named stale directory layer **in place** so `info.gameplay` heals too. Scratch re-bake: 23 soldier spawns (was 15), 5 control points (was 3), 69 pads (was 45), all at `_8km` coordinates, and the AichiVal pad joins the `axisbase` flag 6 m away. **Verified headless** on the scratch bake (the audit's own teleport-and-settle measurement, scratch tree on :5340): 23/23 spawns grounded, dry, not swimming — `alliedbase_spawn1` feet 55.30 on ground 55.06, `aabase_spawn1` 48.01 on 45.93, `island_*` 50.8–58.3, all over the 45 m water — and the deploy screen spawns a player normally. **Re-bake owed (full bake, pads are in the glb; main session publishes), exactly four exported levels:** FHSW Operation_Hailstone, Air_Raid_Alert_-Kure-1945, Operation_Kikusui_day2 (its CoOp runs `SinglePlayer/*_8km` and gains a composed layer; its ObjectiveMode pads 47 → 69); FHSWEurope air_raid_kure-1945 (its kikusui_day2 is not exported). The other variant family found by the all-mods survey, `ObjectSpawnsAllied`/`Axis` (vanilla/FH/FHSW/FHSWEurope Battle_of_Britain, Reichsbahn, ortona, yellow_sea, 17 bf1918 levels), changes NO baked scene: those SinglePlayerAllied/Axis scripts ship no `GameTypes/` entry anywhere, so `load_game_types` never reads them — the concatenation handling is correctness for the parser only (unit-tested). No other installed level runs a variant-named layer file |
| FHX-33 | FHSW Warsaw_Uprising, FHSWEurope warsaw_uprising (`Chwat`) | `veh.no-engine-sound`: engine audio null, engineControl Chwat (the captured armoured car) | behaviour audit `--quick`, 2026-10-19 second batch; FHSWEurope overnight 2026-10-27 | **Closed** 2026-10-28, retail-faithful. `Chwat` is a level template (FHSW `Warsaw_Uprising.rfa` `objects/Chwat/`, which FHSWEurope underlays); its `Physics.con` creates `Engine ChwatEngine` with no `loadSoundScript`, and nothing else in the level or either mod's objects archives binds it: the engine is silent in retail. The extract is right (`engine: null`; its tracks, gun base and remote MG keep the Hetzer scripts they load). Accepted in `audit_behaviour_accepted.json` with that evidence; the static sound audit reads only the objects archives, so it cannot vouch for a level-local template (the `C47Radio_150` precedent) |
| FHX-31 | FHSW Simusyu_To-1945 (`FordGPASpawn01`); FHSWEurope battle_over_hokkaido-1945 and battle_of_palembang (`Horse-Type38FieldGun_HEAT`), el_alamein (`SdKfz251-Pak38`, `UniversalCarrier-6PdrATgun`, `Ju88A`), kharkov_winter-1941 (`UniversalCarrier-45mmATGun`), moscow_outskirts-1941 (`SdKfz251-leFH18`), stashuv_area (`SdKfz251-Pak40`, `Zis22-ML-20`), pakfront (`Zis22-A-19`), karelia (`Plank_10m_m1_e`), operation_rattrap (`Ratte_`), the_storm (`NKL26`), operation_kikusui_day1/day2 (`Yahagi_1945`, `Bunker_Hill`, `P51H`) | `veh.off-its-pad`: a pad vehicle stands metres from its pad at load (4 to 19 m) | behaviour audit `--quick`, 2026-10-19 batch and 2026-10-27 overnight | **Closed** 2026-10-28, five causes (section "FHX-31: pad vehicles off their pads" below). (1) Towed guns: what a child ObjectSpawner holds was taken for hull parts and flipped the tractor (`0375c190`). (2) The round-spawn pool parked inside a tractor was settled with it and shoved it off (`5a6b4233`). (3) The Ford GPA: the parked body had no float term and sank to the bed (`94820295`, `5a568d03`). (4) Ju88A and Ratte: spawners stood in the air drop their hull (SPAWN-28), retail-faithful, now `veh.pad-over-ground`. (5) Karelia's planks: two are placed by the level, not a pad; the audit skips them. (4) and (5) `c38b93a3`. (6) Standing a pad's other side up left the live hull beside it (Eastern Blitz `c7p-wz1897`), `c7900cb7`. (7) The NKL26 aerosan rolls off its pad on RollGrip skis, as the engine's grip law has it: `veh.rolls-off-pad` (info). (8) Kikusui day 2's P51H was the exporter reading an `Active` block onto the spawner above it (`2517a031`, two levels re-baked); its ships rise to their draft (`106217bc`); its stalled bots took human-only points and stood inside a parked plane (`5639fcae`, `ec8e5c8e`) |
| FHX-34 | FHSW, FHSWEurope (`Us_ColaBottleFighter`..`3` on 11 / 13 exported levels), DesertCombat (`Iraq_AA` on Bocage, `US_MP5`), DC Final (`US_MP5`, 8 levels), 7 more FHSW desert kits on Sand_Storm and Soletschnogorsk-1941 | A kit only ever reachable by walking over it — laid by an ObjectSpawner inside a placed object's own template tree (`FH_cola_m1`, the cola vending machine, a static) — was outside `extract_kits.py`'s scope: no `kits.json`/`loadouts.json` row, so a replay carrying one 404'd `models/<kit>.glb` in every tree (an unpicked kit life read as a hull) and a picked-up one dressed nothing and dropped no bag | replay-404 audit (`audit_replay_assets.mjs`), 2026-10-19, stashuv_area recording `9m9vhvfggv`; census `surveys/census_pickup_kits.py` (16 missing rows over 1,150 pickup-only kits on the nine exported trees) | **Fixed in code** (2026-10-19, this branch): `bf42.kit.static_templates` reads every statics file into `level_pads`, `spawner_laid_kits` (nee `round_spawner_kits`) walks a placed object's own spawners as it walked deploy rounds, the row carries `"pickupOnly": true` (the deploy screen reads only `loadouts.json` `levels[..].slots`, so it never offers one), and `replay-recording.js` `markKits` marks an unpicked standing kit by the loadouts kit table, drawing its pickup bag where it stands. Verified headless on the real `9m9vhvfggv` through the viewer's own parser against two staged local fhsweurope copies over HTTP (`tests/cola_fetch_check.mjs`): on the published manifests the three lives parse as hulls and all six `models/**/Us_ColaBottleFighter*.glb` fetches 404; on the scratch kits/loadouts they mark as kits, no model fetch happens, and the three `Kit_ColaBottle*__pickup.kit.glb` GET 200. The same table marks nine more standing kits of this recording (sniper/medic/spotter kits nobody picked up) that were silently hulls. The trees still carry the old manifests: each heals on its next `kits`+`loadouts` (+`poses_kit`, `viewmodels`, registry) pass with `--force-steps` |
| FHX-35 | FHSW Salerno-1943 (`birds_and_trees`) | The level's ambience emitter is not baked: `Sounds/Birds_and_Trees.ssc`'s first patch loads `Bird_sings_1.wav` (in no archive) then `Bird_sings_3.wav` (FHSW `sound/44khz/`, resolves); the reader takes only the first sample's file and drops the area when it does not resolve | gate classification 2026-10-20 (`level-sound-template-not-baked`, `level-template-defined-not-baked`) | **Open.** `bf42/level.py` (~3783, the area's sample) and `extract_map.py` (~1147): use the first sample `resolve_sound` finds. A `sounds` layer patch (`patch_scene.py --layer sounds`), not a full bake; how many other levels lose an emitter this way is not measured |
| FHX-36 | FHSW Air_Raid_Alert_-Kure-1945 (`niinii2`, `siren`) | Placed in `StaticObjects.con`, defined in the level's `Sound/Siren.con` and `Sound/niinii2.con`; the level ships the wavs under its own `Sounds/44Khz/` and `Sounds/22khz/`, which `extract_map.resolve_sound` never tries | gate classification 2026-10-20 (`level-template-defined-not-baked`) | **Open, retail not determined**: whether the engine resolves `@ROOT/Sounds/@RTD/x.wav` into a level's own folder has no ledger row. Settle in the binary first (skill `bf1942-knowledge`), then `resolve_sound` and `audit_bake.level_sound_templates` (which looks under `/sounds/` only) |
| FHX-37 | FHSW (22 dirs), FHSWEurope (148 dirs) | Level directories holding only `load.webp` (1.9 MB and 12.8 MB in all) for levels nobody exported (`apennines`, `battle_at_river_don`, ...): written 2026-10-19 13:29 by the loading step, not leftovers of the 2026-10-14 rebake | completeness `level-dir-without-scene` | **Open.** `extract_loading_assets.py` (~883-917) adds every `.rfa` of the levels folder to its targets; keep it to `maps.json` rows when the tree has one (maintenance respects the exported set). Whether these went to the volume is not checked; diff before the next publish |
| FHX-38 | FHSWEurope latakia-2016, battle_of_kyoshu-if1945 | The scene's default `gameplayMode` is Conquest, a layer with control points and no soldier spawns; the level's only game type is CoOp, so the page opens a mode nobody can spawn in (6 `control-point-spawn-group-empty` rows on latakia) | gate classification 2026-10-20 | **Open.** `bf42/level.py` `find_gameplay_mode` (~1225) takes the first directory with ControlPoints/SoldierSpawns and ignores the game types; prefer a layer a game type runs. Scene-layer change; re-bake or patch only these two exported levels |
| FHX-39 | FHSW (50 templates), FHSWEurope (49) | What a launcher fires is not in the model tree (`BorgwardIV`, `Goliath`, `FritzXGuided`, `Hs293Guided`, the `Remote*` flights): the launchers' glbs exist, their rounds' vehicles do not, so a replay draws nothing for them | completeness `chain-template-not-extracted` | **Open.** The trees' models step ran before `cf735fc2` (2026-10-19 18:06) added `weapon_fielded_templates` to `select_templates`. `mod_pipeline.py reextract --mod <M> --templates-file <the 50>` in both trees, then publish |
| FHX-40 | FHSWEurope battle_of_antarctic (`3German_AT_WinterPanzerschreck_JetPack`, `3German_CloseQuartersMp40_JetPack`) | The two kits' pickup bags are null: the bag's geometry is declared only in that level (`objects/Items/GerEliteKit/Common/Geometries.con`), and the base kit row looks its pickup up in the mod-wide library | static `kit-pickup-not-exported` (2 of 16 rows; the other 14 are geometries the install never declares) | **Fixed** (the base row builds its bag with the declaring level mounted, `pickup_template` placing it where the geometry is declared; `Kit_Axis_JetPack__pickup.kit.glb` is in the tree). Guarded since 2026-10-21 by the `kits` audit's `kit-pickup-not-built` |
| FHX-41 | FHSW (75 skin materials), FHSWEurope (85) | A level's first-person paint with alpha-0 texels lands on a rig material that is OPAQUE (the mod's own texture has no alpha): `aa_allies_02_o`, `Pnzshrck_o` on Supercharge-1942 and Desert_Hill, `Amerun_Z`, `b25_fus_m1`. Retail alpha-tests every StandardMesh draw (SM-15), so the cut-outs draw solid | static `opaque-material-cutout-texture` (the rest of its 466/502 rows are paint carriers whose target is already MASK or BLEND, an audit false positive) | **Open.** `extract_viewmodel.py` `build_level_skin` (~1517) sets `alpha_cutoff` when the image has alpha-0 texels, and `viewer/level-skin.js` `wearSkin` (~92) copies the carrier's `alphaTest` with the map; then `extract_viewmodel.py --level-skins-only` |
| FHX-42 | FHSWEurope, 58 of the 68 scenes that list `texturesMissing` (e.g. july26's `Gato_Hull_m1_Material15`) | The scene carries no `texture/defaultTexture` image for its misses, so a miss draws untextured where retail draws defaultTexture; every FHSW scene has it. The FHSWEurope bakes predate `a4ec3bd3` (2026-10-17). Separately, model exports (`engine_textures=False`, `I507/8/9.glb`, Lionfish's `Lionfish_Hull01_H` which ships only as `Lionfish_Hull01_H .dds` with a space) draw a miss flat white | static `untextured-texture-in-install-but-unresolved` research, 2026-10-20 | **Open.** Full `scene`-layer re-bake of the affected exported FHSWEurope levels (maps.json rows only), optimise, publish; the model-export rule is `bf42/assemble.py`. A 2026-10-29 re-bake of 214 levels (a hand-rolled `extract_map.py` process pool, not `mod_pipeline.py`) was never published, and was dropped from this PC on 2026-11-05 (owner's call): against the live scenes, some levels lost their per-placement `_lod1`/`_lod2` rungs (fall_of_singapore 63,773 -> 46,804 nodes; iwo_jima's bunkers and trenches), cause not found. Re-bake through `mod_pipeline.py` and compare node counts with the live scene before publishing |
| FHX-43 | FHSW Moscow_Outskirts-1941 (`T34-57`, 0.30 m into `Plank_10m_m1`/`trainplatform_m1`); FHSWEurope battle_of_iwo_jima (`Chi-ha-ShortBarrel_Pillbox_HEAT`, 0.15 m into `Stones_Pacif_L_m1`, `SW_trench_cover_m1`) | A hull still sunk into the static it stands on after the load settle | static `hull-sunk-in-static` (major) | **Open, measured harmless for one.** FHX-1's 2026-10-17 page audit drove the T34-57 21.9 m in 6 s, so the residual does not stop it; the pillbox (a dug-in tank) is not measured. `surveys/census_hulls_on_statics.mjs --trees <id> --levels <l>`, then the behaviour audit on the hull |
| FHX-44 | FHSW liberation_of_caen (five `*_tombstone_m1`), soletschnogorsk-1941 (`T34_spawnpanzer`, `kv1_spawnpanzer1..3`, `pushcage2`, `lilimarlene`), todtenbruch-1944, hungary_forest-1945; FHSWEurope flak_tower, siegfried_line-1945 (`Flakturm_Eleva`) | Templates a level places and some archive of the level defines, not baked. Since the audit reads the level along the chain (2026-10-20) these are 20 FHSW rows (11 before); `_level_defs` counts every `.con` in the archives, whether a script runs it or not (Zitadelle's `wracked_pantherd` folder, Flak Tower's `run flakturm_elevator_m1/go` against a `Flakturm_Elevator/` folder are not run) | static `level-template-defined-not-baked` | **Open, needs a look per row.** Rule fix first: count only files reachable from `Init.con` and the mode's GameTypes script through live `run`/`include` lines (`audit_mod._level_defs`); what is left is a bake defect in `extract_map.py`. Flak Tower's glb still has 22 `Flakturm_Elevator_*` nodes, so the bake may build from files nothing runs (not verified) |
| FHX-45 | FHSW and FHSWEurope gated levels (10 and 8, the 2026-10-19 popularity pick) | No level of either gate run had a full behaviour sweep: the gate drove `--levels all` (114 and 86 levels) under one 7,200 s budget and finished 2 and 6 ungated levels | scorecards of c1325b94 | **Fixed in code** (this branch): the sweep drives the run's levels on 7,200 s a level and keeps the levels it finished. **Owed:** the sweep itself, `gates --mod <M> --levels <the 10/8> --scorecard-dir ../../features/mod-extraction-pipeline/scorecards` without `--reuse` (a saved `behaviour.json` would be reused; the sweep is 15 to 45 min a level, up to 103 min for a 92-template level, and holds the Chromium lock for 5 to 8 h a mod) |
| FHX-46 | FHSW, FHSWEurope (`Avenger_WingFold`, `AvengerBomber_WingFold`, `Avenger_DC_WingFold`, FHSWEurope's `Avenger_TinyTim_WingFold`; the FM-2's flaps) | `air.diverges`: hands off at full throttle from 70 m/s level the folding-wing Avengers fell 356 m in 7 s, nose 0.74 down (FHSWEurope operation_a; FHX-32's Hailstone run raised the same). Both ailerons, the main lifting pair, hang under `AvengerWingFoldingLeft`/`Right`, a LandingGear placed folded that spreads at 0 m and revs 0.01. The page read every Wing's mount once at the rest pose, folded, and drove every LandingGear from the first gear's lever (the legs: 26 m, revs 0.95), so the wings stayed folded on a deck and their lift stayed folded in the air | behaviour audit, overnight 2026-10-28 (`~/.cache/overnight-beh/operation_a.json`) | **Fixed in code** (2026-10-28): page defect, not retail. Retail lifts each Wing along its absolute transformation, posed by its parents (AIRGND-10), and each LandingGear keeps its own lever (PHY-25): a parked Avenger is folded, and opening the throttle on the deck spreads it in 7.5 s. `aircraft.js` `aircraftSpec` `gears` (one channel per distinct gear law, `c_PILandingGear:<n>`), `autoGear` per channel, `posedMountOf` / `Aircraft.poseSurfaces` (a Wing under a turning part posed every tick, its lift point PHY-28's). Guard `tests/test_flight.py` `test_a_folding_wing_spreads_on_its_own_gear_and_lifts_as_it_is_posed`. The B6N_WingFold folds only drawn ailerons and flew already. Note in [fhsweurope-extraction](../fhsweurope-extraction/README.md) "FHX-46" |
| FHX-47 | FHSWEurope operation_kikusui_day1 (`HellcatFB`; `Hellcat`, `Hellcat20mm`, `Hellcat_CP` share the body) | `air.diverges`: hands off, full throttle 7 s from 70 m/s level, dy -271 m, nose.y -0.47, 120 m/s | behaviour audit, overnight 2026-10-28 | **Retail-faithful, accepted** (2026-10-28). It is not FHX-46: no Wing hangs under a turning part. `HellcatEngine` sits 0.5612 m over the root with no `setCenterOfMassOffset`, and the engine's thrust goes on the root at the engine's absolute position (PHY-12, PHY-21), so full throttle pitches the nose down. In node, the same airframe with the engine moved onto the thrust line falls 82 m instead of 208 m. Accepted per template in `audit_behaviour_accepted.json` |
| FHX-48 | FHSWEurope rheinuebung-1941 (`PrinzEugenbots` deck, `bot_1`) | A deck bot in Change to her helm 43 m away moves only 1-2 m in 20 s; retail's LOD 0 bots walked 10 m and more there (lab runs `20261028-145725-*-lod0-bai`, `*150617*`, recorder `bai` rows). Not the seat-reach rule (a97acaac, AI-161) | overnight behaviour audit, 2026-10-28 | **Open.** Suspects: the bot's local path on a deck the level's infantry map does not cover, a rail or turret in the way, the walk target's height. Agent stopped at the owner's wrap-up before a cause |
| FHX-49 | vanilla El_Alamein (`bot_6`) | `bots.stuck`: in about half the runs a bot stands in Change 37 m from the B17; the baseline before a97acaac does the same | ship-bot agent, 2026-10-28 | **Open, pre-existing flake.** Check whether it is FHX-48's walk problem |
| FHX-50 | Every tree (level bakes) | The bake keeps a mesh's LAST collision layer; the engine probes col0 vertices (COL-23). A horse spring probes a 3-vertex point where retail probes a 16-vertex 0.4 m disc; under FHSW `greencammo_m1` the page horse still rolls 9 deg where retail rolls under 0.6 deg (c24f2ae9 merged wheel pushes, 14 -> 9 deg) | tent/horse agent, 2026-10-28 | **Open, owner's call:** an exporter change plus a re-bake of exported levels (suggested task `task_f4f6fca5`) |
| FHX-51 | Every mod with level-defined radio-guided rounds (FHSW/FHSWEurope `RadioStuka`, `RadioBetty_60`, `RadioTB3`; DC) | The page fires the radio-guided round as a plain projectile instead of launching the aircraft, so the Stuka's engine and siren are never heard; the gun itself is silent in retail too (ffa57fc3, `veh.gun-silent-by-data`) | audio agent, 2026-10-27 | **Open:** the launched-vehicle feature (desert-combat-parity WP5; FHX-39 for the models) |
| FHX-52 | Relay, every mod level | No `contentCrc32.con` row for mod levels (`bf1942/<level>/gpm_*`): the relay sends a content Ack of 0. Harmless while `serverContentCheck` is off; a server with it on closes the relay (reason 0x1b) | segfault agent d9cf5d82, 2026-10-28 | **Open.** The agent harvesting the rows launched the Windows client under Wine per level and was stopped (it opened windows on the owner's desktop). Needs the rows computed from the archives (or the server), never by running `BF1942.exe` |
| FHX-53 | Relay, aircraft bomb racks | About one release in three is placed one tick of flight late (1.1-1.9 m): when the rack counter steps on a tick the server sent no update for, nothing on the wire tells the cases apart (a5750eca) | relay launch agent, 2026-10-28 | **Open, wire limit.** Guns are exact (0.00-0.01 m) |
| FHX-54 | server1 (bfsmd, Linux) with any FHSWEurope level | Under server1's soft open-files limit (1024) an FHSWEurope level does not load (the server exits 0); with a higher limit the server's sockets land past fd 1023 and `select()`'s fixed fd set corrupts a saved register, so the first client's ConnectAcceptAck crashes it (NET-17). The lab preloads `lab/lowfd/lowfd.so` | segfault agent d9cf5d82, 2026-10-28 | **Open, owner's call:** raise server1's limit AND preload the shim, or keep FHSWEurope off it |
| FHX-55 | Desert Combat (`dc_medina_ridge`, 607 samples) and EoD (6 levels, 1.13 M samples; eclipse and hill937 are 0x77 almost everywhere) | Terrain material maps hold bytes above 15; the server keeps 4 bits per sample (TERR-18, 7eaba652). The six in-scope trees are patched and live. On EoD's eclipse the correct reading makes about 79% of the map material 7 (outside the combat area, CA-5) | material agent, 2026-10-28 | **Parked tree, owner's call.** Lab-check EoD's combat area before `patch_scene.py --layer terrainMaterials` there |
| FHX-56 | Physics, small residuals | (a) a parked FHSW/FHSWEurope `A6M2b` chatters as in retail (AIRGND-11) but its yaw creep is 1 deg where retail's is 22 deg; (b) the PBY-5's float bob dies out sooner than retail's (run 20261028-012921); (c) ships still read their spin in the body frame (`Ship.spinIsWorld` false; the world frame broke the Wake LCVP beaching test) and falling wrecks are left out of the terrain push-out (AIRGND-12, 29948248); (d) a wreck frozen on a carrier deck does not move with the carrier (b04c36c0) | aircraft-ground, float and selector agents, 2026-10-28 | **Open, low.** Each needs its own measured change |
| FHX-57 | FHSWEurope stalingrad_urban_area-1942 (`Flak18/36mobile#seat1`) | One overnight `veh.deploy-hull-survived` (static stood at 4.13 s, hull lived) that never reproduced (3 of 3 clean runs after de9ef665) | FHX-30 agent, 2026-10-28 | **Watch.** The audit now records the pool state, refusal reasons and hull hp when a deploy misbehaves, so a recurrence explains itself |
| FHX-58 | ~~FHSWEurope: the 96 levels imported before 2026-10-27~~ | ~~Never given the quick behaviour check~~ | lead session, 2026-10-28 | **Withdrawn, owner's call** (2026-10-28): not needed. The list stays in `behaviour_new.deferred_backlog` of `tools/bf1942-models/out/mod-pipeline/fhsweurope/state.json` |
| FHX-59 | Local disk, FHSWEurope tree | The scene glbs of 109 published FHSWEurope levels are still on this PC (about 14 GB); `evict_levels.py --mod fhsweurope --apply` makes them remote-only (restorable with `evict_levels.py restore`) | lead session, 2026-10-28 | **Done** (2026-10-28, owner's call): 110 levels evicted, 14.46 GB; 11 kept local (the 10 on `local_levels.json` and testfield_fhsweu, not on the volume); disk 48 -> 62 GB free |

### Gate rows that are the mods' own data or the audit's error (2026-10-20)

Classified from the scorecards of `c1325b94`. Fixed at the audit with a unit
test, now accepted with the line that authors them: the killer cages and spawn
breakers that render `0 px` (one 0.02 m triangle, `audit_render_rules.mjs`),
`spawn-buried`, `ship-off-waterline`, `soldier-spawn-buried`,
`marker-below-ground` and `spawn-at-origin` at their spawner's authored pose
(SPAWN-28, SHIP-2; Tulagi's kits read through CON-18), paratrooper drop points,
`static-floating`/`object-outside-world` authored in FHSW's copy of an
FHSWEurope level (`Game.level_archive` reads the chain), spawner templates the
install never creates, control points no placed spawn point can fill,
`soldier-nation-unknown` for soldiers `languages.json` voices, neutral points'
cloth, `setMinimapIcon 0` and icons no menu archive ships, seatless spawn
carriers, `_TEXTURE_*` packs counted as levels.

Still open at the audit (rule wrong, not yet fixed; owner and corrected rule):

* `bolt-rifle-no-bolt-clip` (51/67): every hit is a knife, mine, deploy item,
  revolver or semi-auto. `audit_mod.py` (~2174) matches by name; flag only
  velocity >= 150 with a fire clip returning to a bolt state and no `bolt` clip.
* `texture-in-install-but-unresolved` (Zitadelle `customtexts/lfrfs1_s`, Midway
  `Texture/HANgarROof3_S`): `_install_has_texture` uses `resolve_ext`'s
  basename fallbacks the engine does not have; test the exact path. Neither is
  in any archive: retail draws defaultTexture.
* `untextured-texture-in-install-but-unresolved`, Zitadelle: the material is
  `water`; the water skip runs after the `missing` branch.
* `texture-opaque-black` (Warsaw `Tx05x07`, Leyte's night sky): the sources are
  near-black (max RGB 8; mean 0.06); `_source_is_uniform` cannot resolve
  terrain tiles or sky faces.
* `report-template-in-install-but-unresolved` (59/37): spawners the levels
  redefine empty (`SubDummy_Spawner` is empty in the chain itself) and
  geometry-only names; `_install_has_object` reads the chain library only.
* `kit-worn-textures-missing` (`texture/undefined`, `ssh-68_2`: in no archive),
  `kit-pickup-not-exported` (14 rows, geometries never declared; since
  2026-10-21 the `kits` audit's accepted `kit-pickup-geometry-undeclared`),
  `land-model-draws-nothing` (`Bench_01_Object`, its mesh ships only in an
  unexported level, never placed), `kit-item-no-viewmodel` (`5JapteishintaiDeploy_47mm`
  is in `viewmodels/absent.json`; `chi4`'s Yellow Sea variant deals a rig that
  exists).
* `weapon-in-table-under-another-script` (B17G, B40, ChurchillVCS, ...): the
  per-level records are right; the audit checks them against global bindings.
  `weapon-script-ok-but-not-in-table` (`cal50_AA_Shield_ShipAdd`, never placed),
  `engine-script-ok-but-no-layers` (`Lion45+10000`: Kikusui_day2 comments out
  its engine; retail is silent).
* `control-point-spawn-group-empty` left open: Bocage `village_south` (its spawn
  points are under a `run gerbridgespawn` that `objects/objects.con:10` comments
  out), Eagle's Nest `AXIS_Tunnel`, Bastogne and Fall of Berlin (spawns only in
  `singleplayer/`), Operation Da `port_darwin`. All read as the mods' data;
  the audit does not follow `run` reachability yet.
* `level-thumbnail-unnamed` (four FHSWEurope levels ship no `Menu/thumbnail.*`
  anywhere in the chain), `level-briefing-empty` (`Menu/Init.con` without a
  `setMultiplayerBriefingObjectives` line): mod data, still raised.

## Fixed, not yet looked at in the page

Each landed on offline evidence because the one headless browser was held by a
long audit. A hand test or a short page probe closes the row.

| Id | Fix | Commit | What would confirm it |
|---|---|---|---|
| FHV-1 | Bolt rifles no longer spin on reload or bolt (about 40 FHSW rifles; every first-person rig in five trees re-exported) | `d758adb2` | **Confirmed** in the page 2026-10-17 (`tests/perf/fprigprobe.cjs --case k98-hungary`): the K98 body turns at most 0.35 degrees against the left hand in fire, bolt and reload |
| FHV-2 | Vanilla-built buildings no longer draw black from their first LOD distance (a regression of `cdb82376`, in for about two hours) | `04a1677c` | **Confirmed** (`lodblack.cjs`): no lightmapped mesh with one-point lightmap UVs (Berlin 0 of 1,642, Wake 0 of 245); Berlin's city block and Wake's towers stay lit from 6 to 60 m |
| FHV-3 | Fog range follows the client's view-distance rule; it moved on most levels of every tree | `3459a62d` | **Confirmed** (`fogprobe.cjs`): the page's fog equals the rule (Wake 75..450, Omaha 25..250, Foy 37.5..300); the Wake frame sits beside the retail capture |
| FHV-4 | Prone knife swing, sniper rifles' reload clip, 17 restored grenade and smoke rigs | `26d9523d`, `d8a71698` | Sniper reloads and 14 restored thrown rigs **confirmed**; the prone knife played the standing swing (the rig has only numbered variants), fixed `5ccddadf` |
| FHV-5 | Level paint on dropped kits, seat bodies, replay soldiers and the multiplayer room | `b4a3021b` | **Confirmed** on bots, seat bodies, replay players and room remotes (`levelpaint.cjs`, `roompaint.cjs`). Dropped kits: FHSW and FHSWEurope exported no pickups (`--no-pickups` from `69dd658f`), fixed `71ae01ad` with one pickup per distinct bag and the page using a level's own copy of a kit (`71173713`); confirmed on Edson's Ridge in a scratch tree (the Springfield kit wears GENERAL_US_NIGHT). Vanilla, FH and XPack2 repaint no pickup image, per the install |
| FHV-6 | Casing tick and clip ping from a bot's gun | `07480dd6`, `07fb80ee` | Casing tick **confirmed**; a bot's first clip ping and first reload were dropped (only the report was preloaded), fixed `6f3c2396` |

## Read from the game, not watched in it

A retail capture or a bf42plus recording made in FHSW settles each. On
2026-10-17 the server lab settled four of them with relay soldiers pressing
the buttons (`lab-firearms.md`); FHR-2 and FHR-6 need the client.

| Id | Claim | Basis | Settled by |
|---|---|---|---|
| FHR-1 | `Knife_M1Bayonet_ID2` (slot 2 of the bayonet kits) and 30 more FHSW melee weapons have no swing: the copied animation state names a clip folder no archive holds, and the client deletes a copy left with no clip | Client code and four mods' recorded state tables (ANIM-16); no FHSW recording | **Refuted** (2026-10-17, lab runs 093245, 095052, 100430 under `~/.cache/agfhr/lab/runs/`): the copied knives swing. `copyState` (lnxded `0x08327c70`) never renames a state's random-transition names (`+0xc`), so a copied hub hands to its source's swings (`Ub_FireKnifeAllies1..5`); vanilla's German `KnifeAxis` swings them too. Exporter fixed `6633e1fe`; rigs and poses re-extracted with the knife pairs. See `lab-firearms.md` |
| FHR-2 | The shooter hears a casing tick 70 ms after every round, besides the casings that ring once after the clip | Client disassembly (SND-34) | Client only; the binary reading was re-read independently on 2026-10-17 and holds (`FireArms__Fire` message 0 at `0x0053dcbd`..`0x0053dd05`, EffectBundle `0x00568f70`, `shells_High.ssc` `Time Ramp 0.07`). Capture recipe in `MANUAL_STEPS.md` |
| FHR-3 | A magazine run dry waits for the reload key unless the weapon writes `autoReload 1` (89 of 312 in FHSW) | lnxded (FA-7) | **Verified** on the server (2026-10-17, run 093245): a held Greasegun fires 30 rounds in 3.87 s, then nothing for 6.1 s held and on three more pulls; the reload starts 0.03 s after the reload key. A Garand's clicks 9 and 10 fire nothing. The page already does this |
| FHR-4 | A bayonet rifle fires on the left button and thrusts on the right; the two block each other for their fire cycles | Scripts and lnxded (SWB-12, FA-11) | **Verified** on the server from taps (2026-10-17, run 093245): a right tap 0.02-0.09 s after a rifle round, a left tap 0.2 s after a thrust and a right tap 1 s into a reload are all dropped. Held buttons are not representative: the client sends a `fireOnce` weapon's button only on a fresh press (ZOOM-1). The page matches |
| FHR-5 | FHSW's Allied grenade throws without its pin pull (`copyState2 GrenadeAllies taimatu` leaves a clipless state first) | Script order and ANIM-16 | **Verified** in the server's table (2026-10-17, run 100430): `WeaponFireGrenadeAllies` has no clip and sits at 25356, after `WeaponFiretaimatu`; the body throw has both clips and the grenade leaves 0.96-1.0 s after the press. Whether the pin pull is visibly missing is a client drawing question |
| FHR-6 | A first-person casing shows through the ground: no gun's mesh particle declares collision (EMT-13) | Data in five mods | Client only; the reading was re-read independently on 2026-10-17 and holds (the `EmitterTemplate` constructor clears flag bytes `+0x4dc`..`+0x4e2` at `0x0050b75f`..`0x0050b783`). Capture recipe in `MANUAL_STEPS.md` |

## Not audited

* Vehicles on pakfront.
* ~~Midway-1942 and Monster des Stahles: `audit_behaviour.mjs` cannot redeploy on
  an ObjectiveMode map ("cannot respawn: deploy-closed" for every vehicle).~~
  Closed 2026-10-17 (`0a975718`): the harness took the first flag, a flying-boat
  seat that refuses once the boat is sunk, and the wreck pass ends the round by
  sinking the objective dummies, which is retail (OBJ-2/3, ROUND-11). Midway has
  a full run; Monster des Stahles' run was finishing; pakfront and the other
  baked levels still have no full run on current main (2 to 3 h each).
  Monster des Stahles has no control points and no soldier spawns, only ships.
* The six levels without single-player data have never had a bot on them.
* The 1,834 weapon properties the conformance tool lists as declared and not
  acted on, beyond the rows above (HUD ammo-bar positions, `ammoType`,
  `addRootSpeed`, the round's effect words).

## Parked

* Owner's call (2026-10-17), not to be done in a maintenance round: generated
  bot data (FHX-19), the Desert Combat and DC Final knife-swing pose re-run
  (`poses_shared`, needed by `f1c5865b`'s knife), and the voice re-runs in
  bf1918, EoD, GC, Pirates, Interstate and bg42 that `2fa51779` makes stale.
  FHSWEurope ships the AI layer for Moscow_Outskirts-1941 and
  Ramelle_Neuville-1944; Ramelle's is on the same terrain, so it is the ground
  truth for any painter.
* Generated bot data for the levels that ship none (pathfinding grids from the
  heightmap and static collision, strategic areas from the Conquest control
  points), listed in the menu as experimental. Agreed in principle on
  2026-10-12 and not started.
* The eight more FHSW levels another session began baking at 22:38 on
  2026-10-12 (Guadalcanal, Iwo_Jima, Karelia, Kharkov_Winter-1941,
  Meuse_River_Line-1944, Supercharge-1942, Desert_Rose-1942,
  Battle_Of_Orel-1943) are not covered by anything on this page.
* The kits census restricted to baked levels (a further 4 to 5 times faster,
  but 25 kits lose their rows for unbaked levels): the owner's call.
* `extract_vehicle_sounds.py` takes about 32 minutes on FHSW, single process.

## FHX-31: pad vehicles off their pads (2026-10-27)

Every case was measured twice: the load settle in node from the pad's pose
(`surveys/trace_pad_settle.mjs`, the page's own body world, 6 s), and the
behaviour audit in the page (`audit_behaviour.mjs --only vehicles --quick`).

**Towed guns.** FHSW's tractors (`SdKfz251-Pak38`, `-Pak40`, `-leFH18`,
`UniversalCarrier-45mmATGun`, `Zis22-ML-20`, `T-20-45mmATGun`, the horse
teams) hang a `Spring`, a `RotationalBundle` hook and a second `Spring` off
the hull, and under them a Bundle of two ObjectSpawners (`holdObject 1`) that
hold the dummy gun; a third spawner beside the hook places a repair box. The
assembler inlines each held object under the spawner's parent with
`extras.heldSpawner`, and `describeVehicleParts` walked into them, so the gun's
trail, wheels and box were hull parts. In retail `spawnObject` makes each a
root of its own (SPAWN-30); `solveImpulse` (`0x08258d30`, read 2026-10-27)
moves the root of the part it is given, so the gun's contacts lift the gun and
never the tractor. With them in the tractor's body, the 251-Pak38 on El
Alamein's `APCPAK_Ger_Spawner` (a pad level with the ground) hopped 3.2 m,
pitched nose-up past vertical and came down 4.3 m away. Fixed `0375c190`: a
held subtree is no part of its carrier. The census of the five trees' model
glbs: 466 FHSWEurope and 333 FHSW massive roots hold a collidable object; none
is left with no part of its own.

| Pad (node trace, 6 s) | Before | After |
|---|---|---|
| el_alamein `SdKfz251-Pak38` | flipped (up axis -0.83), 7.4 m off | 0.08 m off, +0.63 m (on its springs), asleep |
| stashuv_area `SdKfz251-Pak40` | 4.1 m off, listing (up 0.98/0.21) | 1.6 m off, level |
| kharkov_winter `T-20-45mmATGun` (x2) | rocking, 0.2 m off, awake at 6 s | 0.003 m off, asleep |
| moscow_outskirts `SdKfz251-leFH18`, stashuv `Zis22-ML-20`, hokkaido `Horse-Type38FieldGun_HEAT` | 0.1 to 0.6 m | unchanged |

The variant loaded for a pad's other side (kharkov's `UniversalCarrier-45mmATGun`)
settles through the same spec and is checked in the page only.

**The Ford GPA.** FHSW Simusyu_To's `lcvpspawner` stands `FordGPASpawn01`
on the sea. FH's `FordGPAFloater` / `FordGPAFloater2` (hullHeight 0.3 / 0.1,
lift 4..6 / 3..6) keep it up in retail: every FloatingBundle runs its
`updatePhysics` on the root while awake, parked or driven (`amphibious.js`
header, `body-float.js`). The parked body world had springs and no float term,
so the jeep settled on the bed 19 m down. Fixed `94820295` and `5a568d03` (floats from `floatNodesOf`, PHY-39's parent drag): the spec carries the
float nodes in the body frame and `ParkedVehicle.accumulate` posts
`floatAcceleration` at each, nothing while asleep. Guard: a jeep with four such
floats over a 20 m sea rests at -0.07; without them it sinks to -19.4.

**The round-spawn pool.** `loadRoundSpawnPool` parks each object a gun's
round can stand (the 6pdr's static gun, its repair box) on the pad of the gun
that throws it, invisible, until a round stands it. The load settle took them
for hulls: on El Alamein two pool guns and two repair boxes parked inside the
`UniversalCarrier-6PdrATgun` shoved it 3.9 m off `APCPAK_UK_Spawner` (7.8 m in
one audit run); before `0375c190` it never came to rest and hovered 1.35 m
over the ground at its pad. Retail has no such object until a round makes it
(SPAWN-30). Fixed `5a6b4233`: the load and deck settles leave out
`roundSpawned` nodes. The page then stands the carrier 0.47 m from its pad,
as the node settle does.

**A hidden pad variant.** Checked in the page on Operation Spring Awakening
(2026-10-28): of 315 hulls, 140 are a pad's absent side, and none is in the
body world or enabled in the static index, at load or 600 ticks later
(`syncVehicleSpawnOwnership`). The Cavalry_K98 the cavalry round found inside
the live Cavalry_Nagant's barn was the audit driving the absent variant, not
a collision the page keeps.

**Standing the other side up.** The audit stands a pad's absent side up
(`__standPad`, `level-statics.js` `standPadNode`, 6bb3b8e2) to drive it, and
the node joined the pad's live set beside the hull already there: two hulls in
one spot. Eastern Blitz's absent `c7p-wz1897`, driven out of the live
`sdkfz251-lefh18` on its `towed_artilleryspawner`, made 9.8 m. A pad fields one
object at a time (SPAWN-11), so standing one up now takes away a live sibling
still within 3 m of the pad (`c7900cb7`); one driven off stays. After it the
C7p drives 13.1 m until something ahead stops it, backs 5.9 m and steers
(`blocked`, no finding). Stashuv's `SdKfz7Tractor-Flak18/36` settles level on
its pad in node (0.34 m up, asleep at 5 s) and in the page drives 15.1 m to an
obstacle, backs 8.3 m and steers, with no damage-clock wreck in the run of
2026-10-28 (on the FHX-30 commits).

**Free wheels on a slope.** The Storm's three `SONKL` pads stand an `NKL26`
aerosan each, 9 m apart. Its four ski `Spring`s are all `c_PGFRollGrip`
(flags 2) and it has no ground engine, so nothing holds it parked:
`PhysicsSpring::updatePhysics` turns only a `RollGripWhenOccupied` wheel (8)
into ContactGrip while the seat is empty, and RollGrip asks back only the speed
along the wheel's axle (AIRGND-2). On the pads' gentle slope two sleds roll
4.7 and 4.1 m down in the load settle and are still rolling at 0.3 m/s after 8 s
(node trace); the third never comes to rest and keeps its pad pose. The page
plays the engine's law: classed as `veh.rolls-off-pad`, retail-faithful
(`audit_verdicts.mjs` `rollsFreely`, from the hull's own wheels' grip flags,
`__vehicles().grips`). Not watched in retail. Driven, the page flew it as an
aeroplane until 2026-10-28 (its one Engine is a `c_ETPlane` pusher prop); it is
now a land hull pushed by that prop (fhsweurope-extraction, "The NKL26 aerosan
drove as an aeroplane").

**Operation Kikusui (2026-10-28).** Three findings on day 2, one on day 1.
- `P51H_1` 38.9 m under `Lionspawner`: no deck. The CoOp layer runs FHSW's
  `Singleplayer/ObjectSpawnTemplates.con`, where `Lionspawner`'s only
  template line is remmed; the `ObjectTemplate.Active AirP51H_SP67Spawner`
  block after it reopens a spawner the mod declares, and `parse_spawn_templates`
  ignored `active`, so its P51H landed on Lionspawner and stood 1.5 m under
  the sea. In retail that spawner fields nothing. Fixed in the exporter
  (`2517a031`); a census of every installed level archive found no other
  spawner it changes. Re-baked with `mod_pipeline.py run --levels
  <level> --force-steps --only-steps levels flag_cloth optimise` for
  FHSWEurope `operation_kikusui_day2` and FHSW `Operation_Kikusui_day2` (not
  published): each scene.json loses the one CoOp pad (FHSWEurope
  `modes.CoOp.objectSpawns` 35 -> 34, `objects.spawners` 67 -> 66; FHSW
  69 -> 68) and the P51H's `sounds.vehicles` row; the level's file list is
  unchanged.
- `Bunker_Hill` 6.9 m over `cv2spawner`, and day 1's `Yahagi_1945` 4.2 m over
  `CL_Yahagi`: the spawners stand the ships 8 m and 5.8 m under the sea and
  they rise to their draft, as retail's FloatingBundles carry a ship born at
  its pad (`hull-bodies.js` `floatPlacedVehicles`). The audit now lets a ship
  stand any height over or under its pad (`106217bc`).
- `bots.stalled`, 4 of 8: two Axis bots each life stood on the Kanoya points,
  which are `OnlyForHuman`, beside Betties whose Bakas they could not reach;
  `BFEnvironment::isEligibleSpawnpoint` refuses a bot such a group (SPAWN-27),
  and the page did the reverse (refused bots the `OnlyForAI` points). One bot
  stood up inside the KI-100 that `Ja_KI-100_Spawner` parks on
  `axis_ai_spawn1` (a `setAIEnterOnSpawn` point) and never left it. Fixed
  `5639fcae`, `ec8e5c8e` and the bot's first life, which took the human path: a bot is
  offered `OnlyForAI` points and never `OnlyForHuman` ones (his first life
  too), and one stood up inside a parked land hull's drawn box looks through
  it until he is clear of its footprint (8c55f5b0's carried-point rule; a
  cast up from inside meets only back faces, so the box finds the hull,
  `hull-bodies.js` `hullAround`; ships are left out, a deck being inside its
  ship's box). The page audit's bots run after it: no `bots.stalled`; the
  Kanoya points stand nobody, the KI-100 bot walks out, the Bunker Hill
  deck bots make 68 to 1264 m in 120 s. Left: one `bots.stuck` (minor), the
  KI-100 bot 4.5 m out of the plane and 45 m short of the Ki-201 it wants.

**Pads in the air.** El Alamein's `DEF_HeavyBomber_Spawner` (Allied
`Wellington(II)`, Axis `Ju88A`) stands 6.6 m over an apron with no static
under it; Operation Rattrap's `RatteSpawner` stands 16 m up. `spawnObject`
asks the ground nothing (SPAWN-28), so the hull is born there and falls: the
Ju88A lands 4.5 m under the pad, the Ratte 15.1 m. The page does what retail
does; the audit reports it as `veh.pad-over-ground`, retail-faithful
(`audit_verdicts.mjs` `padGroundVerdict`). Whether the fall costs hit points in
retail was not checked.

**Karelia's planks.** Of six `Plank_10m_m1_e`, four come from
`plank_10m_m1_espawner` pads and two are placed by the level itself, 4.0 and
5.6 m from the nearest pad. `__vehicles` now says `pad`, and the audit compares
only a pad's hull with its pad.

fhsweurope-extraction item 7 (IS-2 hovering 0.46 m) was the load settle not
yet existing; `settlePlacedVehicles` has stood every pad hull on its springs
since SPAWN-28.

In the page (`audit_behaviour.mjs --only vehicles --quick`, 2026-10-27/28),
after the fixes: no `veh.off-its-pad` on battle_over_hokkaido-1945, karelia,
el_alamein (Ju88A now `veh.pad-over-ground`), kharkov_winter-1941,
moscow_outskirts-1941, stashuv_area or operation_rattrap (Ratte
`veh.pad-over-ground`); pakfront's `Zis22-A-19` stands on its pad (4.8 m off
on the parent commit). Battle_of_Palembang and FHSW Simusyu_To are remote-only
here (their `scene.glb` is on the volume), so the audit skips them: the horse
team is the hokkaido template, and the Ford GPA rests on its node guard only.

Other lanes: the tractors that tow a deployable gun
(`SdKfz251-Pak38`, `-Pak40`, `-leFH18`, `Zis22-ML-20`) read
`veh.immobile` and `veh.deploy-hull-survived` in the same runs; both are the
mobile-gun deploy (FHX-30). Whether a fall from a pad in the air costs hit
points was not checked.

## The 24th CM pack (2026-12-08)

`第24回CM祭PACK`, a Japanese community pack, is FHSW 0.81 content: eight
levels whose `Init.con` runs FHSW's chain (FHSW -> FH -> bf1942). They were
installed into `Mods/FHSW` and baked with `mod_pipeline.py run --mod FHSW
--levels ...`, then published with the dossiers, map images and loading art.

| Level | Notes |
|---|---|
| Attack_on_Pearl_Harbor-1941 | The level's own `Akagi` engine turns at 0/0/0 and loads a Shokaku engine script the archive does not ship (CON-14), so the carrier is moored and silent, as in retail. Its three `99a_spawn02` pads stand at 450 m, so an unboarded `AichiVal` falls from them (SPAWN-28, SHIP-8). Both are accepted in the gate (f483d7fd2) |
| Battle_of_Coral_sea-1942 | Its copy of FHSW's `AtagoPeteSpawner` fields `F1M2-Supply_CTP`, which had no model until d2302ebab |
| Battle_of_Ferihegy | Five flags only the SinglePlayer layer declares (4c36c2dda) |
| Begleitgrenadier-1944 | Binds both teams' kits in `Init/BegleitInfantry`, which its `Init.con` runs; it had no loadout until `kit.expanded_init` (row in the pipeline README's corpus). Ten kits, three of them the level's own |
| Escape_from_Hell-1945 | Nothing level-specific |
| Leyte_of_Kamikaze | Ships no AI data, so no bots. `A6M8c_Kamikaze`'s one bomb gun destroys the plane (`destroyVehicleWhenNoAmmo 1`). Each escort carrier's `Avenger` waits in the hangar under the deck until the elevator lever turns `GambierBayPlaneSelector`, so it cannot roll at rest, as in retail; accepted in the gate (a825ad9b7). Verified against recording `v4fphsqabv`: its hangars and fortress gun, which the level declares itself, drew nothing in the replay until the level's own placed objects were exported (below); the live replay audit now has no unaccepted major |
| Project_Danny | Ships no AI data, so no bots |
| Road_To_Ramelle-1944 | Seven flags only the SinglePlayer layer declares. `Allied_Home_Base` is authored under the ground (f97ffb7ed). `CivTrck`'s driver gun is a horn |

**Commits.**
- Dossiers: bb851c3f1, 8bc233c03.
- Level bake: a341bb1ee, 30a30988d, 4c36c2dda, 6ca2db480, 15112b565.
- Pipeline: 739f1070d.
- Behaviour gate: 4e6061b60, f97ffb7ed, f483d7fd2.
- Model catalogue: d2302ebab.
- Search maps: 2e302646a.
- Moored ships out of the boat maps: d996a3062. Thumbnails shot without the stage's button: b82d23126. Kits bound in a script `Init.con` runs: aaf6217b8. A file written again under another spelling: 339975dff. Tarawa's room parts skip without FH's glbs: 04446baaf. The audit's horn, lever and kamikaze readings: ab6472326, a825ad9b7. No damage to an object the round has not fielded: 58c1c5946. A level's own placed objects as models, and a subset re-extract that no longer overwrites `damage.json`: the commit that adds this line. Each has its row in [the pipeline README's regression corpus](../mod-extraction-pipeline/README.md).

**What the pack moved in the rest of FHSW and FHSWEurope.**
- **Flags.** Every game type's flags are now read (4c36c2dda). This re-baked Omaha_Charlie-Sector-1944, Arctic_Convoy-1942 and Midway-1942, with 63 levels in eleven trees measured.
- **Catalogue.** It gained 201 FHSW rows (154 the pack's, 47 fielded by levels' own spawner copies elsewhere) and 16 in FHSWEurope.
- **Spellings.** 25 files on this Mac's case-insensitive disk had kept another spelling than their rows', 23 in FHSW and 2 in FHSWEurope. They are now published under the rows' spellings.
- **Replays of levels with their own objects.** A replay draws hulls from the models catalogue, which held none of the objects a level declares and places itself. 75 such templates on 19 levels in seven trees are now exported per level and live, among them Leyte's hangars and fortress gun and Pearl Harbor's five battleships, with 14 chain templates the stale FHSW, GCMOD and Secret Weapons catalogues lacked: 89 rows.
- **Arctic_Convoy-1942.** Its search maps are drawn for a 4096 m world inside an 8192 m one, so they are refused as retail refuses them (2e302646a). Its moored ships are no longer painted into the boat maps. Its Ar196s no longer die at load from the Tirpitz's parked shell objects drowning under her.

**This Mac's FHSW install is not the one the live tree was built from.** Its
archives lack content for about a dozen levels the live tree has. Tulagi_Island,
Kiew, Nuenen-1944, Cretan_Village, A_Day_of_Zitadelle, Soletschnogorsk-1941 and
Todtenbruch-1944 name loading pictures no archive here holds. Soletschnogorsk and
Todtenbruch's `randomGerman_Helmets1`/`3` and Cretan Village's smoke pickups
resolve no mesh. The kit variants of The_Attack_on_Carentan-1944,
Operation_Lilliput, Spurning_Fate-1945 and Stashuv_Area are not found. The
CrossOver bottle holds the same archives. A run here therefore rewrites FHSW's
tree-wide lists without them: `kits.json`, `viewmodels/skins.json`, the
`maps.json` loading rows, and `_shared`'s vehicle tables, HUD pack and damage.

The pack was published as live plus what it adds: every live entry unchanged,
the pack's levels, kits, vehicles, sounds and rigs added. The local tree took
the same merged lists.

**Behaviour gate** (`v_behaviour_new`, `--quick`, the eight and the three re-baked levels).

| Finding | What it is |
|---|---|
| `air.no-throttle` | Leyte's `Avenger`, stowed in the hangar by the plane selector (above). Accepted |
| `air.roll-damaged` | Leyte's `AvengerBomber` and Danny's `Bf110-A`. This is the audit's taxi test over the level's ground, not the page |
| `bots.stuck` | One bot each on Road_To_Ramelle and Arctic_Convoy. Bot behaviour is secondary |
| Other minors | The horn, the elevator lever, the kamikaze, and the Ar196 drift were fixed as above |

No blockers or majors remained open. The quick gate is a sample, not a scorecard tier.
