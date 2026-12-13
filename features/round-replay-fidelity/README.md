# Round replay fidelity: the replay plays through the map's own machinery

The report (2026-09-27, after the first lab recording, `replay_20260927-001120`):
most replayed vehicles had no sound and no animation (a plane flew with its
parked model, propeller still; only some landing craft made a noise), and the
recording player, who spawned as assault, was drawn with a bazooka. The ask:
the replay should reuse every piece of the playable map (models, sounds,
physics, animation), and the recorder should capture what an honest replay
needs.

Manual checks for the owner: [MANUAL_TESTS.md](MANUAL_TESTS.md).

## What was wrong

| symptom | cause |
|---|---|
| a zook on an assault soldier | `replay-recording.js` gave **every** soldier the kit of the last `pickupKit` in the file (a bot's `Jap_AT`), and picked the weapon with a regex over the kit name |
| planes with a still propeller, no gear retraction, no engine sound | the replay drew bare clones of `models/<Template>.glb` and set their transform; no drive, no rig, no audio claim ever touched them |
| landing craft silent except near the destroyer | nothing claimed their audio; what was heard near the Hatsuzuki was the level's own sounds |
| shots pointed at whatever vehicle took damage next | the parser rewrote every fire event's direction toward the next damaged vehicle, and `place()` turned the soldier to face it |
| only the recording player's shots, one per trigger press | the recorder took shots from the local input (`Game::addPlayerInput`), which exists for the local player only |
| (after the first v4 round) a rifleman's left hand in mid-air beside his Garand (3:05.4, running after a shot) | the bots' body renderer, play's bots too: three's `PropertyMixer` writes a bone only when its own value changed, so a bone the new state's clip holds still (a run's clavicles and left hand) was written once and then left to `MorphBlend`, which read its own last frame back as the clip and froze the bone in the shot's pose, the hand 27 cm off the rifle. `MorphBlend.restore` (soldier-actions.js) puts the mixer's pose back on the bones before the mixer runs; 4.8 cm, every arm bone on the clip |
| (after the first v4 round) the recording player running a metre above the ground | so was every soldier, the bots too. A soldier's sample is the engine's soldier origin, which the template's `setCharacterHeight -1.00` puts a metre over his feet, and the body renderer, the camera and the plain fallback stand a man on his feet. `replay-recording.js` `standOnFeet` lowers a soldier's samples by `CHARACTER_HEIGHT` (capture README §12); his first-person eye is 1.65 m over the ground again, not 2.65 |
| (after the first v4 round) a Defgun's shot looked like the gun being hit | a replay hides the level's own placed vehicles but left their hulls in the collision index, so a round leaving the replayed Defgun's barrel started inside the hidden baked one and burst there; and when the level's collider arrived after the replay was built, the replay's rounds lost the "skip my own hull" tag and its hull cast. `replay-gunfire.js` `syncReplayCollision` now takes the baked vehicles without a deck out of the rounds' way (a carrier's deck stays, it is a parked plane's ground) and re-arms both on whatever collider the guns hold |
| (after the first v4 round) "in the defgun I can see the rounds impacting at the correct location, but the defgun points to a random spot"; the AA gun the same | nothing turned a gun. The rounds flew their recorded rays, but a v4 file's parts were all keyed 0 and left unused, so every turret sat at its rig's rest: the Defgun's barrel 90 degrees off its rounds, skandia's AA gun 33 (up to 115), a bot's 134. `replay-aim.js` now aims each manned gun from the recording (below), on the seat's own `TurretRig` (`pointAlong`, within the axes' limits), after the drive's rig; a v5 file's parts still win |
| (a public Kursk round, `replay_20260927-140921`) a medic killing with his Mp18 at 1:52.9 drawn with a bazooka, right again after a seek | he had died in an AT kit. `killBot` builds the dead man a fresh body at once, in the kit he died with, and a stretch with nothing of him to draw left no life bound, so the new life thought he had no body and kept that one. `bindLife` now discards whatever body he has whenever the life changes |
| (the same round) an engineer's wrench never turned while he repaired | a wrench, a medic's pack and the plunger fire no round, so no `f` record ever started the torso's fire, though the recording has the engine's `Ub_FireRepairPack`. A weapon the recording writes no rounds for now fires from the recorded torso state, started again each time the one-shot runs out while the state still says fire (`ReplaySoldiers.recordsRounds`, `bot-visuals.js` `botFireHeld`) |
| (found beside it) no reload ever played; every death was a guess | a reload is only a torso state too (`Ub_StandReload<W>`), and nothing read it; it now starts the torso's reload as the recording enters it (`botReloaded`). A body's record ~0.1 s after the kill names the die state the engine chose (`Lb_DieHead`, `Lb_DieChestStand`, `Lb_DieLie`), and `killBot` plays that one (`recordedDeath`) instead of rolling its own |
| (the same round) the Stuka's bomb drop was one bomb, falling nose-down | the rack has a barrel under each wing, 6.6 m apart, and every barrel launched from the recorded point, so the two bombs lay on top of each other; and a replayed hull's rounds had no platform velocity, all a `velocity 0` release has, so they fell from a standstill and turned to face the ground. Each barrel now keeps its muzzle's offset from the recorded point (`recordedLaunch`) and every hull round leaves with the hull's recorded velocity |
| (the gun-aim work beside it) one Hatsuzuki round lit all three of its mounts | `fire` fired every gun of the round's FireArms name; it now fires the mount nearest where the round left (`nearestGroup`), the one the aim lays for it |
| (checking the bombs in the page) a paused replay's bombs went on falling and burst; at 4x they fell at a quarter of the round's speed | the page advances its rounds (`GunFire.advance`, on the world's tick) and its effects on its own clock, whatever the replay is doing. `GunFire` and `EffectPlayer` take a `timeScale`, 1 in play, and the replay sets its playback rate there every frame (0 while paused or dragged), and 1 again when it closes |
| (the same round) the four Flak 38s by the German base, and every Axis AA gun on every level, missing | the template is `flak38`, declared in `Objects/Vehicles/Land/Flak_38/`, and the models catalogue took a template as its folder's thing only on an exact name match, so no `models/flak38.glb` existed: the replay hid the level's baked Flak 38s and had nothing to draw in their place. `extract_models.py` `folder_key` compares without separators, which admits `flak38` and nothing else in vanilla, XPack1 or XPack2 |
| a soldier in the sea walking on the seabed | the replay's stand-in soldier gave the body renderer no swim state (`swimClips` returned null), so it drew his gait. `replay-bodies.js` `swimState` hands it the recorded lower state (v4 on), or in a v3 file the engine's own test on his origin (`swim.js`): a swimmer's origin is pinned 0.4 m under the surface. Soldier 1091 of replay_20260927-001120 now swims at 72.3 s, head and shoulders out, his rifle stowed; a death in the water is the swim death |
| (replay_20260927-140921) a man a blast threw ran on through the air, and, killed in it, fell with a standing death where the score stream found him, a corpse left hanging in the air | nothing baked `AnimationStatesExplosionFly.con`'s twenty states and the renderer had no path for them; and a replayed corpse is left where it is made. `extract_pose.py --explosion` bakes them into `gaits/explosion.gait.glb`; `SoldierActions.followHeld` holds the legs in the recorded state by name, and the torso where the recorded torso is the explosion's own (a thrown man's is often a hit or his aim), his weapon stowed (`c_AsmHideWeapon`), a sample early so his legs never run (`FLIGHT_LEAD`: the state is on the record a tenth after his samples leave the ground). A dead man still in the air is drawn by his body until the recording lands him (`recordedFlight`), and his corpse is the landing, `Lb_ExplosionLandFront` / `Back`, where he came to rest; his cry stays at the blow. All eight thrown men of that round were dead: soldier 3 flies 27 m from 30.8 s and lies on his face at 33.0 s, soldier 24 tumbles, bounces and lands on his back at 55.2 s |
| a pilot who bailed out fell standing, with no canopy | the parachute bundle was bound but nothing entered it for a replayed man or a bot, and only the human's body drew a canopy. The recorded parachute states hold the legs the same way (the glide's torso is his own aim, fire and reload, `Ub_ParachuteOpen`'s `addTransitionWhenDone Ub_StandAim`); the canopy (`parachute.canopy.glb`, `foot-body.js` `canopyAsset`) is out while the recorded state bit `0x10` is (`setIsParachuting`), opening while his legs do, idle after, hung at his origin plus the template's `addTemplate Parachute` 0/0.3/0. Soldier 22 falls from 70.8 s, opens at 72.8 s, fires his No4 under the canopy at 78.8 s and lands at 84.5 s; a man killed under his canopy rides it down and is left where it lands (`Lb_ParachuteDeadHitGround`). A page bot's own `Parachute` (a fall from a plane, the chute pulled) takes the same path |
| (a public Midway round, `replay_20260927-203459`, 6:20) El Zilcho's Zero firing and silent; so was every aircraft and hull machine gun | a gun patch made of loops (every MG's: `CAMG1`, `brownmlp`, `MG42_fire`) sounds only while its group fires (`vehicle-audio.js`, `group.firing`, the trigger in play), and a replayed gun has no trigger, only recorded rounds; one-shot guns (cannons, AA, bombs) were the only ones heard. `replay-hulls.js` `holdSound` holds `group.sounding` a round and a half at the gun's rate (0.2 s at least) past each round while the replay runs, and the rack opens on it. The rack also asks every mount of a name, not the first: a destroyer's third Browning left the shared patch shut, in play too |
| (the same round, 9:58) "Rut appears to kill Niconan but it shows as a team kill" | a public server hands a leaver's pid to the next to join, and the replay knew each pid by its last holder: pid 11 was Omen on the Axis when Rut's bazooka killed him (score kind 3, a kill), switched to the Allies in the same tick, left, and was Niconan (Allies) by the round's end. The log compared those final sides and printed "Rut killed a teammate / Niconan is no more". The parser keeps every pid's sessions (join, leave, each change of side from `setTeam` and the player records; `playerAt`, `nameAt`, `teamAt`), stamps each kill with the sides as the file stood at its line, and the score kind decides a team kill (`deathLines` `how.teamKill`). Chat lines, the card, the scoreboard (whose tally forgets a leaver's score), the tags, the kill log, the highlights and the server log's rows name whoever held the pid then: 3star's "lunch time" is 3star's, not "BF Udo Mayer: 3star: lunch time" |
| (the same round) the PT boats, their rafts, the Kubelwagens, the Stationary MG42s and the B17 silent | a level's `sounds.vehicles` covers the templates its own spawners place, and this server spawns others. `_shared/vehicle-sounds.json` (`extract_vehicle_sounds.py`, every vehicle template of the mod, the levels' own entries) is the rack's fallback for a template the level lacks (`page-audio.js` `sharedVehicleSounds`) |
| (the same round) both carriers, the Yamato, both Hatsuzukis, a Fletcher, eight Daihatsus and two LCVPs missing; the PrinceOW and the Fletcher2 appearing from nowhere at 405 s | the file began 41 s after the join (a recorder before bf42plus `0254e92` kept none of the join's objects), and each stayed beyond the 520 m view distance, so the sampler never named it; the replay hides the level's own vehicles. `replay-standins.js`: a hull the file sees late (41 of them: everything on the airfield first seen at 8.7 s, the PrinceOW, the LCVPs) lives from its first trace in the part and engine records, where it was first seen, when its engine never ran in between; a root nothing ever names is matched to the level vehicle whose parts it has, and stood in by it (18: a place holds one hull, so the unnamed destroyer takes the pad the Fletcher2 does not; the carrier removed at 389 s and made again at 499 s is the Enterprise). Both are drawn solid while nobody drives them (capture README §19) |
| (the same round) a respawned Enterprise carried a frozen Corsair, SBD and two LCVPs on her deck | a ship's `models/<Ship>.glb` bakes the craft its spawners launch, which a level detaches (`detachSpawnedCraft`); a replayed ship kept them, doubling the recorded craft and counting their seats among hers. `ReplayHull` drops them (`spawned-craft.js` `spawnedCraftUnder`) |
| (the same round) three soldiers never died and had no kit (806, 814, 740) | their players held them from the file's first record, and the recording first saw them 8.5 s in; a soldier took his player only from a control record at or after his first sighting. The owner is now whoever's hold on that id overlaps the life, and a kit picked up before the first sighting finds him through what his player controls |
| (the same round) no radio | nine RadioMessage events (0x3A) were read by nobody. They go through the page's own `comms.receive` with the recording player as the listener: the game's line (`[D5] Rut: Enemy armor spotted!`), team radio in his side's voice, a shout in the speaker's voice at the speaker; a line a seek rebuilds is not heard again |
| (the same round) twelve `special` events read by nobody | SpecialGameEvent type 0 is a refill: lnxded `GameServer::triggerSpecialGameEvent` (0x081591a0) sends it to the client of a player a depot resupplies, whose soldier plays `SoldierRefillAmmo.ssc` (`BFSoldier::triggerRefillAmmoSound` 0x0827ebc0). The recording player's refills play `Ammorefill` at him, full to 10 m and gone at 15 m (`page-audio.js` `playRefillSound`); one log row a visit |
| (the same round) ten "round playing" rows | the server sends every client the status again whenever someone joins; a row is now a change |
| (the same round) MoonGamers' messages were drawn with spaces the game does not show | its lines separate words with byte 0x80, which the game draws as nothing: they read as one word, `*Donotsteal/destroyequipment...` (the owner, 2026-09-28). `chatText` drops the byte rather than leave a browser font to draw it |
| (a public Bocage round, `replay_20260928-133433`, 3:04) "heaps of phantom smoke trails left by tanks and bazooka shots", two by the barn at the Axis bridge base | every seek clears the page's rounds (`GunFire.clear`), and `clear` walked the round list to stop each round's attached bundle only after emptying it (a line added 2026-09-15 below the `length = 0`, so it never stopped anything). A tank shell's `e_PanzShootTrail` (41 models), a rocket's `e_rocketFume` and a torpedo's wake are looping emitters with no life of their own (ttl -1), so each round in the air at a seek smoked on where it had been; a dragged timeline seeks every frame and re-fires the rounds of the last half second each time. `clear` now stops `run` and `wake` before dropping the round. Headless, scrubbing 174.3 to 179 s and playing on at 184 s: five stranded `e_PanzShootTrail` at (757..761, -933..-949) before, none after |
| (the same round) "mines linger for longer than they actually existed on the server"; an enemy jeep drove over one and nothing happened | the page fired every recorded `f` through its own guns, the 26 `Landmine` rounds included, so it laid a LandmineProjectile of its own beside each recorded one. The page's mine lies for the template's `timeToLive 360` (a fuse round), and its proximity fuse asks only the page's own vehicles (`guns.nearObjects`), never a replayed hull; the recorded mine had gone off under the Kubelwagen (its ghost ends in the tick the hull dies: 14126 at 87.13 s, 14204 under the Willy at 118.63 s). The two grenades, the pack, the landmine, the floating mine and the binoculars' marker are the six networked rounds (capture README section 13): the server flies them and the recording carries each as an object, so the replay draws them from the recording alone (`replay-props.js` `networkedRounds`, `roundIsRecorded`; soldiers in `ReplaySoldiers.flash`, hulls in `ReplayHull.fire`). Their torso, report and a hull's gun sound still play. Headless, 139 to 150 s at 4x: 117 rounds of the page's own before, none after |
| (the same round) four landmine blasts and a pack's at 187.46 s where nothing went off | a dead engineer's dropped kit expires 30 s after him and the server deletes its pool with it, his laid mines and packs included, unexploded (kit 14434, killed at 157.5 s). The props played a round's end effect whenever it stopped being drawn; `wentOff` now takes one only when its ghost ended while the object lived on (not within 0.25 s of its destruction), within the view distance of the recording player |
| (a Secret Weapons + Road to Rome round, `4dbzkzc6sv`, 0:11) "they enter a machine gun, and their player model entirely disappears"; in first person no HUD, the chip "MG 42 / driver" | a replay built every hull from `<models root>/<Template>.glb` with the mod's root alone, and a mod's model tree holds what the mod adds or changes: the Stationary MG42, flak 38, AA mount, Willy, Spitfire and every hand weapon of that round are vanilla's files, a 404 under `models/mods/xpack2/` (401 of the 415 templates the two trees share, on the published site; the local tree had been filled with copies that morning, which is why it drew locally). No model, no hull; no hull, no seat for the gunner, no sight for the camera and no gun for the HUD, and the gun is not there either. `pose-bases.js` `modelUrls`/`weaponUrls` ask the mod's tree and then vanilla's, the order the poses already took (`poseBases`); `ReplayAssets.model` (hull and wreck, each root's own catalogue for the level's variant), the hand gun (`handGun`), a dropped round's weapon, the HUD's weapon block and `damage.json`, and the first person's arms rig and its rig index do the same. `tests/test_replay_manned_gun.py`: every manned emplacement of vanilla, RtR and SW, on a mod tree that holds only what the mod adds, entered by a soldier: hull built and crewed, gunner seated where the seat draws one (SEAT-25: not at a Defgun or Wasserfall), first person at the seat's camera with the gun's HUD |
| (a vanilla Berlin round, `8t224pppqe`, 0:59) BF6, who spawned a medic, drawn with a scout's K98Sniper while the Mp40 he fired played | a soldier life carried one kit, and the last `pickupKit` of the life won. BF6's soldier 899 lived the whole round: German_Medic at his spawn (21.07 s), a dropped German_Scout taken at 169.67 s, so the scout kit was painted back over him from 21 s on. The recording had it right (the shots name `Mp40`). A life now keeps every kit it took in time order (`life.kits`, read with `kitAt(life, t)`; `kitTemplate` is the spawn kit), and the body (`bindKit`), the HUD, the status chip, the feed's fire rows and the scout heuristic ask for the kit at the time. Classified viewer-side; regression `ReplayKitSwapTests` |
| (a Berlin server round, `8t224pppqe`, 1:27, reported by BF6) "When I knifed you at 1:27 (1P view), the damage animation didn't play for your soldier and there was no injury sound" | **viewer-side, and every hurt soldier of every replay.** The data has the hit: BF6's `f` KnifeAxis at 86.90 s (its `KnifeProjectile` lives inside one tick, so no `pn`/`pd`), Player's soldier 891 at 30 -> 14 hit points in the same sample (`a`, last hitter pid 1), and his body recorded in `Ub_HitChestStand` 86.90-87.93 s over `Lb_StandRelax`. Nothing read either: a replayed soldier's hit points drove the HUD and the hit marks (BF6's mark at 86.90 s was drawn), but no grunt and no flinch, and the pose glbs had no hit clip to play. Retail, `BFSoldier::handleDamage` (lnxded `0x08270980`) on a blow he lives through: sound trigger 0x13 `c_SstHitDamage` (FF-6), `triggerCameraShake(2)`, and the upper machine alone to `Ub_Hit{Chest,Back}{Stand,Crouch}` / `Ub_HitLie` by pose and DIE-3's chest-or-back test, skipped in a blast's flight and while the weapon is not ready. Over the whole file 70 soldier drops were survived and 61 have the hit state recorded within a sample (the other 9 are a second blow while the first flinch still holds, or a reload); the replay played none of the 70. Now `replay-bodies.js` `hurt` takes each drop as playback crosses it: the grunt at his head in his side's tongue (`playSoldierHurtSound`, without the page bots' 0.9 s world cooldown, so a grenade that hurts three men is three grunts), and the recorded torso state on his body (`botHit` -> `SoldierActions.hit`, from the new `gaits/hit.gait.glb`, `extract_pose.py --hit`, also in `--shared-assets`); a v3 file with no body states takes the chest state of his stance. Checked headless on the local page following BF6 in first person: `Ub_HitChestStand` drawn on Player's body 86.92-87.92 s, one grunt at 86.907 s at his position; 149.5-156 s following Player, all five drops in it grunted (three at 154.93 s). Bundle baked for bf1942, xpack1 and xpack2 (5 clips, 224 KB). Since (2026-10-29, later): the victim's own first-person shake plays, `HitShake` on his trigger machine from the tree's `gaits.json` `triggerShakes` (ledger CS-12, CS-13; `replay-camera.js` `hurt` / `shakeView`), checked following Player in first person, the view turned by exactly the shake from 86.916 to 87.133 s; the hit bundle is baked and published for desertcombat, fh, fhsw and fhsweurope too (dc_final local, EoD parked); a body swap mid-flinch resumes it (`SoldierActions.resumeRecorded`). `soldier-locomotion-animation` section 10 has the rest |
| (Bocage, `replay_20260928-133433`, reported 2026-11-01 while following a shell in the creator's slow motion) "the round hits the tank, then it explodes a few ticks later ... it should explode on impact" | the hull blew up and turned to its wreck when playback crossed its recorded hit points reaching zero, and that sample trails the round that took them: the page's Tiger round struck a Willys at 67.895 s and the recording had it dead at 68.061 s; a Panzershreck's struck an M10 at 430.683 s, dead at 431.047 s. A fifth of a second at speed; seconds under bullet time. A round of the replay's that strikes a replayed hull the recording has dead within 0.45 s after it (`DEATH_LEAD`) now kills it there (replay.js `noteRoundHits`, ReplayHull `struck`): the death bundle and the wreck on the strike, once, and whole again if playback goes back before it. A hull that burns down seconds after its hit (a Kubelwagen hit at 322 s, dead at 324 s) keeps its recorded death, as does one the page's round never touches. Measured in the page: both die on the strike's frame; `tests/test_replay_rounds.py` `test_a_hull_dies_on_the_round_that_kills_it` |

## What the replay reuses now

Every recorded object is presented by the code that presents the same object
in play; the recording writes the state the physics would have written.

| recorded | the map's own | how the replay drives it |
|---|---|---|
| vehicle (every hull) | `seats.js` `VehicleOccupancy` and its drive class (`Aircraft`, `GroundVehicle`, `TrackedVehicle`, `Ship`) on a clone of the template's glb | the recorded pose into `VehicleState`, then `presentKinematic` (new, `vehicle-base.js`): throttle spool, propeller spin and blade/disc swap, surface servos, gear on the airframe's own altitude thresholds (`Aircraft.autoGear`), wheels rolled at the hull's speed (a tracked hull's per side), `applyRig` |
| engine note, gun reports | `page-audio.js` `claimVehicleAudio` onto the one `VehicleAudioRack` | claimed while the root seat is held (v4: while the recorded engine runs); guns while anyone is aboard; cut on the kill |
| a vehicle's shot | `GunFire.fireShot` on the hull's own gun group | v4: the named FireArms along the recorded ray; v3: the seat's guns on the pressed trigger. Rounds are marked `replay` and `guns.onImpact` bills nothing |
| damage | `vehicle-damage.js` `activeTier`/`deathTier`, `EffectPlayer` | the template's `addArmorEffect` tiers at the recorded hit points; its death bundle when playback crosses the kill, or when the replay's own round that kills it strikes (`noteRoundHits`); the wreck glb |
| soldier | `bot-visuals.js` (a second instance the replay owns) | an actor per player through the renderer's own inputs: uniform, **his own kit's** weapon and packs, gait from his speed, stance, fire, death and corpse, seated body in the hull he rides |
| a soldier's shot | the weapon glb's FireArms through `GunFire` (as `bot-rounds.js`), `playWorldShot` | flash, casing, tracer or rocket from the drawn weapon, down the recorded direction; the world fire patch at the shooter |
| footsteps, death cry | `page-audio.js` `botFootstepTick`, `playSoldierDeathSound` | per actor |
| dropped kit, thrown grenade, laid mine or pack | the kit's `__pickup.kit.glb` (`kit-drops-page.js`'s mesh), the weapon glb's projectile mesh and end effect | shown where the recording has it lying, and never flown by the page's guns as well; a round whose ghost ends where it lay, in range and not with its kit, plays its projectile's end effect (`e_ExplGranade` for a grenade and a landmine) |
| control points, tickets | `hoistCaptureFlag` (the flag's cloth, the minimap marker, the flag bar), the HUD's `ShowTicket` counter (`extras.tickets`), `round-state.js` | each point's recorded owner (`cp`) on the level's point it matches (by template, shown name, or place); the recorded tickets (`tk`, bf42plus `e692f14` on), else the page's own round run over the recorded deaths and owners from the round's start and called an estimate; no counter for a join mid-round without `tk`. The page's own round stands aside while a replay has the page |
| layer | `level-load.js` `?mode=` | from the recording's SetLevel mode file (`coop.con` plays `SinglePlayer/`) unless `?mode=` says otherwise; the briefing screen is accepted on its own and opens no spawn screen |

## Recorded, and derived

| quantity | v3 recording | v4 and v5 recording |
|---|---|---|
| hull pose | recorded, 10 Hz | recorded, 10 Hz |
| velocity, turn rates | derived from the poses (`replay-kinematics.js` `motionAt`) | same |
| throttle, revs, engine on/off | **derived**: an aircraft's from speed, climb and the take-off roll; a ship's from its speed; a land engine's revs from its own gearbox ladder (`EngineState`) and the speed | recorded: the PhysicsEngine's revs and the Engine's running flag (`g`); an aircraft's law engines are each set from their own record (`Aircraft.presentEngines`, which is what the note reads: vehicle-sound-coverage D14) |
| stick (flaps, rudder, steering) | **derived** from the turn rates, in the game's signs | same |
| turret traverse, gun elevation | not recorded: the rig's rest (a press's ray is the hull's axis, not the barrel's) | v5: recorded (`j`), put on the nodes, eased into each next sample as the hull's pose is (`sampleAt`). v4: the parts, all keyed 0, decoded per hull (`replay-aim.js` `decodeKeyedParts`) and used for a gun where one carries its own rounds, every 0.1 s; else **derived** from the rounds (`f`): each is where its gun pointed, held until the gun must turn to the next as late as its `setMaxSpeed` allows |
| who fired, what, where | the recording player's trigger presses only | every round the client fires, bots included (`f`) |
| stance, held weapon, firing pose | not recorded: standing, kit primary | recorded animation states and item (`st`, `anim`) |
| swimming | **derived**: his origin more than 0.35 m under the water (`swim.js` `SWIM_LEAVE_DEPTH`), stroke from his motion along his heading | recorded: the lower swim state (`st`) |
| blown off his feet | not recorded: drawn in his gait | recorded: both halves' explosion states (`st`) and his flight (`s`), the landing a dead man comes to rest in |
| a bail-out | not recorded: drawn in his gait | recorded: the parachute states and the chute's state bit `0x10` (`st`); the canopy is derived from the bit, as the engine's child object is not replicated |
| crew and seats | from every player's controlled object; a seat id resolves to its hull (the ids after the hull's own) | the hull and seat are in the player record |

## Recording format (bf42plus)

`sila-skandia/bf42plus` `src/replay.cpp`; the tables are in
`features/round-replay-capture/README.md` §11.3 (the decoded events), §14
(every round, the player record, the named events), §15 (parts, engines,
bodies) and §16 (the first v4 round, and v5's part numbering). The reverse
engineering behind them is there too, with addresses.

## Verification (2026-09-27)

- `tests/test_replay_models.py` (16 tests, node harness over the viewer's own
  modules): each soldier keeps his own kit (the zook report as a regression
  test), seat ids resolve to hulls, deaths from the score stream, round-end
  tallies from raw 0x31, every v4 record, the flown propeller law on a
  replayed `Aircraft` (idle blade parked; disc, turned propeller and gear up
  under power), the stick's signs, the gearbox shifting on the engine's own
  thresholds.
- Headless Chromium on `replay_20260927-001120` (v3), the owner's machine:
  44 hulls built on their drive classes; at t=102 the Aichi Val in flight at
  37 m/s, gear up, propeller turning, engine claimed; Daihatsus claimed and
  sounding; five hulls live on the rack, the audio context running; all 31
  players drawn in their own kits (UsMarine_AT bots with bazookas, Jap_Scout
  bots with the K98 sniper, the recording player with the BAR); the
  recording player's Defgun shot fired the `DefgunGunBarrel` group and its
  patch; a dropped Jap_AT kit lying where 1091 died.
- A synthetic v4 file (the same recording plus hand-written v4 records): the
  Sherman's recorded running engine claimed its note at revs 0.6, its recorded
  `ShermanGunBarrel` shot fired that group only, its tower turned with the
  recorded part; the recording player crouched, fired and drew the Colt while
  the recorded held item was 2, and the BAR again at item 3.
- The first v4 round in the game (`replay_20260927-075756`, 279 s): every
  record there, 791 rounds from 24 shooters, and every vehicle round names a
  gun its hull's model has. Its part records were keyed 0 (a child
  networkable has no id), which v5 fixes (capture README §16).
- bf42plus `9451721` (v5, with the hit indicator named) builds clean under
  `tools/build-linux.sh` (MSVC under Wine) and is installed in the game
  folder; `dsound_old.dll` is `1e45a5d`. Every event the game sends a client
  is now decoded: `0x3C` was the last one dumped raw (capture README §11.3).
- The guns aimed (`replay_20260927-075756`): the drawn barrel's world
  direction against each recorded round's, through `ReplayHull` on the
  models' own node trees in node and in the page headless. Before, at rest:
  the Defgun 90 degrees off (67 to 90), skandia's AA gun 33 median (up to
  115), bot 240's AA gun 134, the Hatsuzuki's gun 95, a Sherman's cupola
  Browning 62 and its main gun 6. After, on the decoded parts: 0.05 to 0.08
  on the Defgun, 0.05 to 0.75 on skandia's AA gun, 0.06 on the bot's, and
  medians of 0.05 to 0.38 on every other gun on an aim rig that fired (a
  quickly swept MG up to 10.7, its part sampled 0.1 s from the round).
  Between rounds the barrel is on the decoded part (0.00). From the rounds
  alone (a file with no part that matches) it is exact at every round and
  holds between them: on the Defgun session that is within 0.3 degrees of
  the recorded aim while the gunner holds his aim, and up to 95 off
  mid-traverse, where he turned early and slowly and the fallback late and
  fast. `tests/test_replay_models.py` `ReplayGunAimTests` pins the decode,
  both sources, the rig's limits and that a v5 file's parts win.
- Knockback and bail-out, headless Chromium on `replay_20260927-140921`
  (v5), the page's own renderer, stepped at 30 frames a second: soldier 3's
  legs enter `Lb_ExplosionForward` at 30.8 s with his weapon stowed and his
  torso on its own machine, his body is drawn flying after his death at
  32.78 s, and his corpse is `explosionLandFront` at 33.0 s where he landed
  (546.6, 84.2, -587.0); soldier 24 goes `BounceFront`, `Forward`,
  `BounceFront`, `Backward` with both halves and lands on his back at 55.2 s;
  soldier 22 is `Lb_ParachuteFall` from 70.8 s, `Lb_ParachuteOpen` under the
  `open` canopy from 72.8 s, the glide with his No4 out, `Ub_Fire` at 78.8 s
  and the bolt after it, `Lb_ParachuteHitGround` with the canopy gone at
  84.5 s, and on his feet at 85.0 s. On `replay_20260927-075756` (v4) nid
  775, first on the record already in `Lb_ParachuteOpen` (52.71 s, no fall
  before it), the opening and the canopy start on that frame, and he fires
  his Panzershreck under the canopy at 55.7 s: every state is entered by its
  own name, and the canopy asset is asked for with the first body drawn.
  `tests/test_replay_models.py` `ReplayKnockbackAndParachuteTests` pins the
  same over a synthetic v5 file and a page bot's `Parachute`;
  `tests/test_explosion_assets.py` the bundle.

## Every record and event, cross-checked (replay_20260927-203459)

The Midway round of 2026-09-27 (MoonGamers, a public server, 883 s, v5,
begun 41 s after the join) holds every record kind and 23 event kinds. Each,
and where the replay presents it:

| record / event | count | presented by |
|---|---|---|
| `h`, `end` | 1, 1 | the format; the file's clean close |
| `serverInfo`, `serverName`, `challenge`, `setLevel`, `gameRules` (`ago`) | 1 each | the level, mod and server name; the challenge and the rules (friendly fire, ticket ratio, crosshair) change nothing drawn |
| `roster` | 1 (11 players) | the players' first sessions; a known player's side and `local` |
| `createPlayer`, `destroyPlayer`, `setTeam` | 10, 8, 3 | each pid's sessions (four ids passed to a new player; one side switched in the tick of a kill) |
| `p` | 1953 | who controls what, and each player's side as it changes |
| `o`, `s`, `d`, `createObject`, `destroyObject` | 517, 8379, 462, 260, 780 | object lives, their range and removals; removals of objects never seen feed the stand-ins |
| `jn`, `j`, `g` | 56, 5863, 6756 | turrets, engine notes and propellers; the traces a late or unnamed hull is carried back by |
| `a` | 1117 | hit points, damage tiers, wrecks and the kill's explosion |
| `f` | 2155 | every round, from its own gun, sounding while its rounds leave |
| `fire` (the input edge) | 255 | the replay log only (`f` has the rounds) |
| `st`, `anim` | 6367, 1 | stance, held weapon, fire, reload, swim, blast and chute states |
| `score` | 286 | the kill log (kinds 3, 4, 5 here), spawns and attacks in the replay log |
| `control`, `enterVehicle`, `exitVehicle`, `pickupKit`, `projPool` | 173, 114, 99, 95, 114 | who controls what, the seats, each soldier's kit, the grenades and mines lying about |
| `chat` records, `chat` fragments | 47, 140 | the chat box as shown (the fragments are v2's) |
| `cp`, `tk`, `clock` | 56, 125, 88 | the flags, the recorded tickets, the round clock |
| `hitFrom` | 41 | the recording player's red hit wash in his own first person |
| `radio` | 9 | the message log's radio lines and voices |
| `special` (type 0) | 12 | the recording player's refill sound |
| `gameStatus` | 10 | a replay log row for a change of status only |

## What a server recording adds (2026-10-05)

Three things the server recorder writes or settles
([server-replay-recorder](../server-replay-recorder/README.md), "What it
writes") that a client's file lacks. Client files are the main source, so
each is optional data or a rule a client file passes through unchanged except
where said. Checked by parsing 12 client recordings and 9 server recordings
before and after: in every client file the only fields that moved are the
kill lines' new `inferredWeapon` / `inferredFrom`, those kills' replay-log
rows, and an empty `rec.lods`. The server files also gained the `fake` mark
on their rounds. Tests: `ReplayServerOnlyTests` in
`tools/bf1942-models/tests/test_replay_models.py`.

The recordings: the client files `replay_20260927-075756`, `-140921`,
`-190946`, `-203459`, `replay_20260928-133433`, `-161948`, `-214112`,
`replay_20260929-063209`, `-063300`, `replay_20261001-144253`,
`replay_20261004-085232` and `replay_20261005-071010`; the server files
`replay_1791148138` (the parity round, the same round as `-071010`; server
time = client time + 72.475 s), the seven soak rounds
`replay_17911{01345,03311,05832,08228,10875,13496,15588}`, and the probe
build's `replay_1791066665`.

### A bot's AI LOD

`lod` records (`[pid, lod]` on change, AI-136) go into `rec.lods`, and
`lodAt(rec, pid, t)` gives a bot's LOD at a time. It is null for a client
file, a human, or a time before the bot's first record. While the followed
player is alive at LOD 1 or 2, his card carries an `AI LOD 1` or `AI LOD 2`
tag. The tag's title says the server ran him in less detail, so a sliding
hull is the server's doing, not a recording fault. LOD 0 shows nothing. A
body no longer moves with no walk cycle: the server leaves such a bot's lower
state resting while he runs, and the replay reads his legs from his speed
there instead (`lowerHeldByLod`, soldier-locomotion-animation section 11).

LOD 1 is tagged as well as LOD 2 because it is simplified too. Measured on
the parity round's server file after the pre-game (every bot reads 0 in
pre-game and 2 from the round's start; only a human's approach moves one):

| LOD | on-foot samples in a moving lower state | ground hulls over 4 m/s, more than 10 degrees off heading |
|---|---|---|
| 0 | 36% of 340 | 0.1% of 2,950 |
| 1 | 10% of 166 | 17% of 2,409 |
| 2 | 0.1% of 2,878 | 22% of 100,914 |

### Kills that name no weapon

A kill whose score event has weapon -1 can come from a bot's fake fire
(AI-134), a crew lost with its hull, or a crash. The owner's BF109 kill of a
Sherman crewman at server 231.064 s is a crash: his plane hit the Sherman, 16
s after his last burst. For such a kill the parser stores a guess as
`inferredWeapon`, never as `weapon`, and `inferredFrom` says where the guess
came from:

1. `round`: the killer's last `f` from 5 s before the kill to 0.1 s after
   it. A client is sent a kill before the round that made it: in 802 of
   1,796 named kills in client files, the killer's last round of that weapon
   (up to 0.25 s on) came after the kill line. The name is the one the kill
   log uses (chat-log.js `killStamp`): the hull the round hangs under for a
   seated man (`BF109`, `PanzerIV` for its coaxial MG42), else the hand
   weapon.
2. `seat`: else the hull he held in the 0.5 s up to the kill. This covers
   the BF109 crash, where his control had passed to the free camera 0.07 s
   before the kill.

A kill that names its weapon keeps it, and a server log's weapon (`killsOf`)
still wins. The game's message log, the timeline, the card's "killed by" and
the creator panel's kill and death rows print a guess with a `?`:
`skandia [BF109?] Will Rolfe`. The replay log row says `with BF109
(inferred)`. Tallies, medals and hit marks read `weapon` only, so they never
count a guess.

The window was chosen on the kills that do name a weapon, by running the rule
as if they named none. In client files, the gap from a named kill back to
the killer's last round of that weapon is 0.07 s at the median, 3.0 s at
p90 and 5.5 s at p95, and 94.5% are within 5 s (1,796 kills). In server
files it is 3.0 s at the median, 5.3 s at p90 and at most 9.8 s (105 kills;
artillery and bombs, whose crews are seated, so the seat rule takes the
rest). On the client
files, with the round rule alone, widening the window from 4 to 5 s added 7
right guesses and no wrong ones, and widening it to 7.5 s added 15 right and
5 wrong. The shipped rule:

| | named kills guessed right | wrong | no guess | weapon -1 kills given one |
|---|---|---|---|---|
| 12 client files | 1,708 of 1,832 (93.2%) | 37 (2.0%) | 87 | 238 of 250 |
| 8 server files (new recorder) | 103 of 105 (98.1%) | 0 | 2 | 335 of 336 |

Almost every wrong guess is a thrown or placed weapon: a grenade or a mine
that killed after the killer had gone back to his gun. In the parity pair the
client and server files make the same guess for all six kills they share. The
probe build's file (`replay_1791066665`) guesses 5 of 13 right because its
round ids resolve to the wrong lives (`BinocularsProjectile` for a Priest).

### Neutral points in a client file

The server recorder's README (Still open) said a client writes -1 for a
neutral point it was never sent a side for, so a client file would never show
a neutral point's first capture. No recording bears that out. In all 12
client files, a point read -1 only until the join's update, 0.30 to 0.86 s
after first sight, and that update included 0 for a neutral point (all three
El Alamein outposts in `-071010` at 11.71 s). The first capture of a neutral
outpost already showed: East_outpost at 21.29 s in `-071010` is the server's
93.63 s.

The parser now also covers the case the README described. A point still -1
more than 2 s after first sight was never sent a side, so its first side is a
capture from neutral (`CP_JOIN_SETTLE`). A side arriving inside the 2 s is
how the round stood at the join. No recording has such a point, so no file's
captures changed.

Ground truth is the capture's own score. An ATTACK score event (kind 1) goes
to every man who raises a flag from neutral. The server event log of the
parity round has 10 ATTACK clusters, one for each of the server file's 10
captures, each capture 2.05 to 2.13 s ahead of its log line.

| file | captures | ATTACK clusters | matched |
|---|---|---|---|
| `-071010` (parity client) | 3 | 3 | 3 |
| `replay_1791148138` (parity server) | 10 | 10 (event log 10) | 10 |
| `-133433` (Bocage, conquest flags) | 8 | 9 | 8 |
| `replay_20261001-144253` | 54 | 54 | 53 |
| the other 9 client files | 107 | 101 | 101 |
| the 7 soak rounds | 117 | 116 | 116 |

There are more captures than clusters where two points fell in one tick,
such as the two Bridge points of Bocage or the three 1st_Line_Bunkers. The
only ATTACKs without a capture are at a join: 13.0 s in `-133433` and 12.0 s
in `-144253`, 0.5 s after the client's database completed. They arrived in
the burst of events the server held while the client loaded, so the capture
took place before the client had the point. The side the point was sent a
moment later is already the captor's, and no client file can say which point
it was or when it fell.

### Kits in a server file (2026-10-05)

Server files marked soldiers and hulls as kits. In the soak round
`replay_1791103311`, 561 of 650 lives carried `kit`, including every
`BritishSoldier` and `GermanDesertSoldier` life and the Shermans, PanzerIVs,
Kubelwagens and Willys. So `rootOf` found no hull under a seat, `markRounds`
skipped the rounds, and soldiers wore a soldier's template as their kit.

The kit mark was only half of it. A server file ends no life by event. The
soak rounds have no createObject or destroyObject at all, and the parity round
has them only while a client is connected. Its `d` means the object left the
server's registered map, and a soldier boarding a vehicle does that too. So
every object that ever held an id was folded into the first life on that id,
under the first object's template. A 2,500 s file with three rounds on one map
reuses most ids. Kit 789 (`German_AT_Desert`, 731 s, after a round restart)
went into soldier 789's life from 21.7 s. The pickup then marked that life by
id, and the template spread made every `BritishSoldier` a kit. Kit 1286 at
1229 s went into Sherman 1286's life the same way.

The fix, in `parseRecording`:

- In a server file (header `plus` starting with `server-replay-recorder`), a
  new life starts when an `o` carries a registry key (`gid`) other than the
  open life's, or when an `o`, a createObject or a pool names a different
  template. The old life ends there. The same key after a `d` is the same
  object, for example a soldier getting out of a vehicle. A client file's
  lives are read as before.
- A pickup marks the life its id names at the pickup's time (`t + 0.5`, the
  rule that already bound a soldier's kit), not every life of that id.
- A man, a camera, a control point, anything with hit points, and anything
  of their templates is never a kit, whatever id a pickup names. Every
  soldier and hull carries `maxhp`; no kit in any recording does. A soldier's
  kit binds only to a life marked as a kit. A guard on "a life some player
  controlled" failed: seat 1511 of hull 1510 has no `o` of its own, so a
  hold on it found the kit that last had the id.

Checked by parsing every recording with the old and the new parser. In the 12
client files and the two test fixtures, every parsed field and every life are
identical. The server files, lives by class:

| file | lives | kit | soldier | hull | round |
|---|---|---|---|---|---|
| `replay_1791103311` (soak) | 650 -> 883 | 561 -> 304 | 0 -> 304 | 53 -> 221 | 1 -> 19 |
| the other six soak rounds | 3,727 -> 4,845 | 3,143 -> 1,643 | 0 -> 1,643 | 336 -> 1,275 | 38 -> 74 |
| `replay_1791148138` (parity) | 494 -> 557 | 344 -> 121 | 44 -> 121 | 70 -> 125 | 0 -> 154 |
| `replay_1791066665` (probe build) | 477 -> 580 | 396 -> 125 | 0 -> 125 | 47 -> 129 | 3 -> 170 |
| the 11 earlier rounds and the Wake projPool round | unchanged | | | | |

After the fix, in all 22 server files, every life marked as a kit has a
template that a pickupKit or createPlayer names (the `o` written for that id).
Every pickup resolves to a kit life, and every soldier's kit is a kit
template. Before the fix, 2,644 kit lives in 9 rounds had a non-kit template.
In the parity pair, all 308 lives that both files hold (server time = client
time + 72.475 s) agree on template and class. Before the fix, 178 disagreed:
8 hulls, 150 rounds and 20 soldiers were kits on the server side. The client
file's 57 other rounds have no server life, because that server file has no
`projPool`. Test: `ReplayServerKitTests` in `test_replay_models.py`. Run on
the old parser, it reproduces the bug.

## The torso bent to the aim (2026-11-01)

Entry 1 of `replay-feature-sweep-2026-11-01`. A man firing at an aircraft
stood level with his rounds leaving above his head, and a man firing across
himself stood square. Retail bends the third-person body to the aim (ledger
ANIM-5, `FUN_004fb150` -> `FUN_004f7ca0(pitch)`); the rounds and the camera
leave along the body raised by 2.5 x the recorded aim pitch and turned by
3 x the twist (VIEW-14, `AIM_PITCH_SCALE`, `AIM_TWIST_SCALE`).

**What draws it.** `replay-gait.js` `bendTorso` turns `Spine Root` (the bone
the whole torso hangs below and the legs do not) by the camera's own turn off
his body, `body x Euler(pitch, twist, 0, 'YXZ')`, carried into the bone's
parent frame: the twist about the body's up, the pitch about the right the
twist left. `replay-bodies.js` `place` sets `actor.aim` from `aimAt` (null in
a seat, dead or with no body record), and `bot-visuals.js` bends after the
rig's step whenever a body carries `aim`; play's own bots carry none. The
plain fallback rig (`replay-actors.js` -> `setGaitPose`) takes the same aim.
Clamped to 60 drawn degrees (the live page's clamp for remote soldiers,
`netcode-render.js`). Off lying down, swimming, and in a blast's or the
chute's held pose; the on/off eases at 12 a second (`TWIST_EASE_HZ`), cut on
a seek or a body just built. The angles are not eased again: `aimAt` already
eases each record into the next on the replay clock, so a pause or a seek
draws the same bend and the chest is not a beat behind the rounds.

**The trap.** three's mixer writes a bone only on change, so the bend is
taken off (`unbendTorso`) before anything reads the bones -- the mixer, the
morph's capture, a body swap's bone copy -- and put on after. Bending over
the last frame's pose instead winds 10 degrees a frame into 64 degrees in ten
(`tests/test_replay_aim_bend.py`).

**Two things that were never drawn.** The twist `twistTorso` added on
2026-10-19 reached neither body the page draws: the map's soldiers are
`bot-visuals.js` bodies, which had no twist at all, and the fallback rig
looked the bone up as `Spine Root` where GLTFLoader names it `Spine_Root`, and
was handed a body record with no `twist` field. Both now go through
`findBone` and `aimAt`.

**Checked in the page** (Bocage, `replays/replay_20260928-133433.ndjson`,
`?shots`, paused, the torso root's world rotation with the bend against the
same frame with `actor.aim` cleared):

| Moment | Rounds' pitch | aimAt x 2.5 | Drawn bend |
|---|---|---|---|
| pid 11, Thompson up, 14.30 s (seek) | 46.2 | 46.25 | 46.25 up, twist 0 |
| the same, played in from 12.3 s | 46.2 | 46.25 | 46.25 |
| the same burst, played in from 3.0 s to 15.63 s | 9.6 | 9.75 | 9.75 |
| pid 0, BAR down, 74.00 s | -27.9 | -27.12 | -27.12, twist -1.57 |
| the same, played in from 66 s to 74.17 s | -28.1 | -28.24 | -28.24, twist -4.08 |
| pid 21 prone, MP40 at 52 degrees, 64.50 s | 51.7 | 52.0 | 0 (untouched) |

Sixty paused frames held each bend to 0.02 degrees (the drawn group's
present-alpha yaw), and twelve seconds of forward play draw the same bend as
a seek: nothing compounds. Before and after: the sweep's screenshots,
`up-thompson-before.png` / `-after.png`.

Not done: the third-person lean (`soldier+0x3ec x 90`, eased at 3/s from the
`+0x416` movement bits, `subsystems/handweapon-view-and-deviation.md`). `st`'s
state bits are that same register, but which of its bits feed the lean has
not been read out of `FUN_004fb150`; only `0x10`, `0x20` and `0x2000` are
named (`round-replay-capture`). Left until those bits are.

## Nobody in a seat taken before the file began (2026-11-09)

A creator cutting skandia's Mustang bomb on a Tiger (Bocage, `wxprh7ze6n`,
a bf42plus 2.0 client file from MoonGamers) asked why nobody was flying the
plane. The file has BF6 (pid 6, the recording player) in the Mustang's seat
0 from its first `p` row to their death at 371.75 s, and no soldier of
theirs until the respawn at 386.05 s. The same holds for every player who
was in a vehicle when the file began: 21 of the 34 began seated (Onzz's
Panzer IV, Tom's B17, Kipyoep's Panzer IV, two Willys...), and each has a
soldier only after their first death. The file opens with the join's events
and the roster but none of the held `createPlayer` / `createObject` records
(`round-replay-capture` section 18, bf42plus `0254e92`), so it was written by
an older build; a seated soldier is not in the sampler's view either way.

Which seat a player sits in is in the data. Where a player is seated and has
no soldier life yet, `replay-bodies.js` `seatStandIn` draws one: their
side's soldier (their first recorded life's template, else the one most of
the side wear) in the kit of their first recorded life, riding the hull's
own track, from the hull's start to their first death or their first
recorded soldier, whichever comes first. At 268 s BF6 is drawn in the
Mustang's cockpit as a US medic, and six more players seated at that moment
in the same file got bodies. Verdict: recorder-side gap (no soldier in the
file), drawn by the viewer from the seat rows.

Tests: `tests/test_replay_seat_standin.py` (a pilot seated from the start
drawn until their first death, nothing between death and respawn, the
recorded soldier winning once there is one, a side's soldier for a player
never seen on foot, nobody invented for a player on foot).

## Players' report on Berlin (q8uwcxrjcg, 2026-11-27)

Five reports from players who watched
`map.html?mod=bf1942&map=berlin&replay=/stats/recordings/q8uwcxrjcg.ndjson`
(a server recording, two players, 32 deaths). Each was checked against the
file first, then against what the page drew (headless, live and local).

| Report | The data | The page | Fixed by |
|---|---|---|---|
| Deaths "show a standing soldier dying" | 30 of 32 deaths carry the engine's own die state. Crouched or prone men's states flip to `Lb_CrouchToStand` 0.07 s before a standing die state (761 at 4104.29: `Lb_Crouch`, `Ub_HitChestCrouch`, `Lb_CrouchToStand`, `Lb_DieChestStand`; 689 likewise into `Lb_DieHead`) | Played exactly that: he stood up and fell from his feet | `deathStance`, `lateRiseAt` (replay-recording.js): a rise begun within 0.25 s of the die state is not his stance. The body holds the stance it rose out of, and a standing death plays crouched (`dieChestCrouch`, `dieBackCrouch`) or lying (`dieLie`), replay-bodies.js `familyOfDeath`. Over five other recordings it moves 0 to 4 deaths each, all crouched men |
| MP40/MP18 reloads incomplete | Third-person state `Ub_StandReloadMp40` 1.93 s; the magazine refills 4.27 s after it began (536 at 3195.06, its `am` at 3199.33) | First person followed the third-person state and cut `1PReloadMp40` (4.55 s; Mp18 4.35 s) at 1.93 s, into a run. Third person was right: `3PReloadMp40.baf`, 1.92 s | replay-viewmodel.js `holdReloads`: the arms run their own reload clip; body states inside it take the arms when it ends, a raise or the weapon put away at once. Every magazine weapon's 1P reload outlasts its 3P state (Thompson 4.76 s, Garand 5.0, BAR 4.0, Colt 4.0, Panzershreck 5.56), so it was all of them, not just the two named |
| A round timer | `clock` events every 10 s and `simStart` carry the server's `worldTime` (`roundClock`), and the time limit (`timeLimitAt`: an end on that clock, 0 none) | Shown only as 10 px grey `ROUND m:ss` in the bar, and hidden under 830 px | Where retail draws it: the ticket bar's middle cell, `Time/Time` (`menu/InGame` top 28, ledger HUD-31), the limit minus the game time as `%.2d:%.2d`, With no limit retail leaves it empty; there it counts the time played up from 00:00 instead (the players' follow-up, 2026-11-27: "players just want a reference point"), so Berlin reads 02:11 at 3300 s. The extractors carry the leaf now; `hud.js` and the spawn screen fall back to vanilla's for an older layout; the play page feeds it from its own round (`?gameTime=`) and the replay from the recording. Published: the HUD and spawn layouts of every tree that has one (17 files) |
| Rearm "like a chain-link fence" | `SpecialGameEvent 0` refills, right | The refill played `barbwire1.mp3`: Berlin's two `stebarbwire_m1_static` one-shots stand within 6 m of an ammo box, and the depot-give detector (page-audio.js `isDepotGive`) took any one-point `_static` emitter there for the depot's loop, so it also silenced the wire | A one-shot (`loop: false`, `randomPlay`) is never the depot's give; `playRefillSound` borrows a depot's sample only when it is `Ammorefill` |
| Empty tanks hum | Every hull's engine is off unless driven | The T34 driven when the round reset at 3148 s kept its engine note for the rest of the round. `engineAt` OR-ed the running flag over every engine id the root ever had, and the old engine's last row was "running" | `engineAt` takes only the engines of the object holding the root id (the newest first-written set, within the life) |
| The camera switches to the killer | | `followKiller` handed a hand-picked player on to his killer (the 2026-10-06 request) | Removed: a player followed by hand stays followed through his death; the Auto camera still goes on to the killer, and is the opt-in for it (round-replay-ux, "The killer") |

`audit_replay_states.mjs` over 3150..4400 s fails five lower states on both
the live code and this change alike (`Lb_Stand` 527 of 728 live, 499 local;
`Lb_CrouchToStand` 93 and 78 of 145; the rest within the same noise between
runs). Every miss is under 0.2 s (median 0.05 s): one-tick `Lb_Stand` blips
between strafes and the crouch-spam transitions of two players dodging, which
the state's morph blends over rather than snaps to. Every episode of 0.2 s or
more was drawn, reloads 36 of 36. Not a dropped state; left as it is.

### Drawing the medic bag again (T-0041.2, 2026-12-13)

At 3395.491 s in the same Berlin recording, the medic uses the bag, switches
to slot 3 at 3395.657 and draws the bag again at 3395.924. The first-person
rig was still playing the old use clip 0.433 s in. `armsTrack` now ends a
one-shot at a change of item. All 211 recorded raises start at frame zero,
up from 177. A separate selection at 3412.762 carries only a hit state before
death. `test_replay_viewmodel.py` checks the interrupted use, the new raise
and the next use.

### Ending a heal (T-0041.3, 2026-12-13)

The medic reaches 30 HP at 3225.601 s. His torso stays in `Ub_FireMedPack`
until he changes items at 3225.668, and the replay kept his loop until
3225.96. The patient's copy of the same 1.48 s sample could outlast it.

`ReplaySoldiers` now follows the recorded visit through its last heal
(SUP-21), with one copy in the medic's own ears. Elsewhere the patient's
voices fade together when healing ends. A full medic can still treat
someone else. For recordings without visits, the torso and nearby health
gains supply the evidence (SUP-34). All 106 Berlin visits were quiet by
their last heal in first person. `test_replay_event_sounds.mjs` also checks
a single tick, an unfinished visit, an additional patient and a client file.

## Open

- ~~**Server files mark hulls and soldiers as kits.** `parseRecording` marks a
  life as a kit by network id whatever the time (`kitIds`), then marks every
  life of a kit's template (`kitTemplates`). In a server file, a later object
  on a kit's old id becomes a kit, and its template then makes every life of
  that template a kit. In the soak round `replay_1791103311`, Shermans,
  PanzerIVs, Kubelwagens, Willys (`Willy`) and `BritishSoldier` /
  `GermanDesertSoldier` lives carry `kit`. None of the 12 client files has a life like that. The
  weapon guess works around it (`hullLike`), but whatever else skips a
  `kit` life (`rootOf`, `markRounds`, the props) still does.~~ Fixed
  2026-10-05: server files folded every object on a reused id into one life.
  See [Kits in a server file](#kits-in-a-server-file-2026-10-05).
- A kill by a grenade or a mine that went off after the killer went back to
  his gun gets the gun (most of the 37 wrong guesses in client files). The
  `f` of the throw is there; telling a fuse's kill from a shot's would need
  the round's flight.
- A capture made while the client loaded (the join-time ATTACKs above) is
  not shown.
- The AI LOD shows only on the followed player's card. A sliding hull under a
  bot nobody follows is not marked.
- **A round begun after the join with the new recorder** (bf42plus
  `0254e92`, installed 2026-09-27 22:52): the file should open with every
  player's `createPlayer`, every standing object's `createObject`, the pools
  and the kits, each with `ago` (MANUAL_TESTS.md step 4). Until then the
  stand-ins are what such a file gets.
- A soldier alive at a late file's start whose kit went by before it (723, dead
  at 3.6 s) has no kit in the file, so his body has no kit weapon; the new
  recorder's held createPlayer and pickupKit give it.
- **A v5 round**, for the turrets: MANUAL_TESTS.md step 2.
- The round-end tallies (`roundStats`) are the whole round's; a check that
  compares each player's `f` count with his `fired` tally would measure how
  many remote taps the client drops (§14's open item).
- ~~Aim pitch is recorded (positive up, 0.4 of the aim, capture README §16) but
  not drawn: `bot-visuals.js` has no aim pitch.~~ Drawn 2026-11-01, with the
  twist: see [The torso bent to the aim](#the-torso-bent-to-the-aim-2026-11-01).
- A dead bot's free camera is never replicated; the follow camera stays on
  his body until it is removed.
- Kits dropped before the join, and a round's end effect when the round goes
  out of range rather than off, are approximations.
- `gaits/explosion.gait.glb` is in the three vanilla trees (and their two
  hard-link mirrors), but no tree's `gaits.json` names it yet, and a page
  reads the bundle only through that key: `extract_pose.py --explosion
  --out viewer/models/poses`, and with `--mod XPack1` / `--mod XPack2` into
  `models/mods/xpack1/poses` / `xpack2/poses`, merges the one key in place
  (and rewrites the glb with the same bytes); then publish the glb and the
  three manifests.
- A man killed in free fall (`Lb_DieHitGround`) is left a corpse where he
  died, in the air: a corpse does not follow his recorded body down. None in
  the recordings so far.
- Soldier 22's torso reads `Ub_ParachuteHitGround` through his whole free
  fall (70.77 to 72.76 s), where the server's `handlePlayerInput` sets
  `Ub_ParachuteFall` (`template+0x1e8`); drawn as recorded.
- The human's own canopy (`foot-body.js` `syncFootBody`) hangs at his feet
  plus 0/0.3/0, a metre under the bots' and a replay's, which hang it at his
  origin (`CHARACTER_HEIGHT` over the feet), where the risers meet his
  shoulders in the page (soldier 22). Not checked in play.

## The replayed rounds' hull cast (2026-11-10)

The owner, on the editor's bullet chase over Manchuria in slow motion:
"really laggy. The moment it zooms out it's fine", and not in the filmed
Short. Measured in the page: 27 fps over the shoulder, 5 fps through the
chase and the hold, 27 again after. Not the recording's 10 Hz. The world's
tick ran `guns.advance` three times a frame (catch-up), and each tick swept
50 tracers of the planes' strafing; each sweep's `collider.cast` cost 415
microseconds, of which the terrain march, the static index and the moved
hulls were 2, and `dynamicCast` (replay-gunfire.js, the replayed hulls) 384:
it walked every hull life of the round (4,661) for the 157 drawn and ran
three.js's recursive `intersectObject` over each one's hundreds of meshes.
Now the drawn hulls are listed once per replay clock change, each with its
root's position and `hullRadius`, and a ray is tested against that sphere
(3 m slack for a frame's motion) before the raycast: 2.8 microseconds a
cast, 59 of 60 random rays agreeing with the old result before the centre
moved to the root (a placed gun's group stays at the origin), 11 of 11
after; the chase at 24 ms a frame.

