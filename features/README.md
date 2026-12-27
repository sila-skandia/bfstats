# Feature folders

Each folder holds one piece of work: the design, what was built, how it was
checked and what is open. This page lists every folder in one line, so you can
find the right one without opening forty.

The retail game's behaviour is recorded in
[bf1942-engine-reference](bf1942-engine-reference/README.md), in the ledger and
the subsystem notes. The `bf1942-knowledge` skill,
[`.claude/skills/bf1942-knowledge/SKILL.md`](../.claude/skills/bf1942-knowledge/SKILL.md),
maps each topic to its ledger prefixes, notes and folders, and says which copy
wins when they disagree.

When you add a folder, add its line here.
`tools/bf1942-models/tests/test_features_catalogue.py` fails until you do.

In the BF1942 tables, the kind says what a folder is. *research* reads the
retail game, *build* records what the viewer or pipeline built, *fix* is one
bug found and fixed, *design* is a plan, *tracker* follows many items, and
*pipeline* is extraction or publishing tooling. The question is the one the
folder answers.

## BF1942 in the browser

### The engine corpus and the big picture

| Folder | Kind | The question it answers |
|---|---|---|
| [bf1918-extraction](bf1918-extraction/README.md) | tracker | Which BF1918 levels are in the viewer within the 15 GB budget, which of the WWI mod's custom mechanics (animals, gas, trains, airships) work, and what is still open? |
| [bf1942-engine-reference](bf1942-engine-reference/README.md) | research | What does the retail engine do? The ledger, subsystem notes, symbols and tools |
| [bf1942-knowledge-map](bf1942-knowledge-map/README.md) | design | Why the docs stay where they are, and how a session finds what the repo knows |
| [bf1942-in-the-browser](bf1942-in-the-browser/README.md) | build | How were the play site's Instant Battle screen, console and Escape menu built? |
| [single-player-campaign](single-player-campaign/README.md) | build | How does SINGLEPLAY > CAMPAIGN play retail's 16 missions in order, with the score rule, final grade, results screen and DONE/REPLAY/CONTINUE, saved per side in the browser? |
| [bf1942-3d-models](bf1942-3d-models/README.md) | research | The first per-topic studies: HUD, kits, seats, game modes, spawns, sounds, formats |
| [bf1942-parity-round-2026-09-19](bf1942-parity-round-2026-09-19/README.md) | tracker | What did each parity wave land, what is still open, and who owns it? |
| [desert-combat-parity](desert-combat-parity/README.md) | tracker | How much of Desert Combat works, what each fix package changed, what the real game confirmed, and what is open? |
| [browser-play-feedback-2026-11-06](browser-play-feedback-2026-11-06/README.md) | tracker | What did a first-time player's walkthrough video of play.bfstats.io report as broken, and what did each investigation find? |
| [bf1942-corpus-sweep-2026-09-18](bf1942-corpus-sweep-2026-09-18/README.md) | tracker | Which gaps found by the 09-18 corpus audit are still open, and why? |
| [retail-parity-cross-check-2026-11-12](retail-parity-cross-check-2026-11-12/README.md) | tracker | Does every retail value the browser game cites survive a second decompile and our own binaries, and what did the cross-check change? |
| [retail-inverse-gap-audit-2026-11-12](retail-inverse-gap-audit-2026-11-12/README.md) | tracker | What does retail do that our game has never built, and what should we build next? |
| [parity-lab](parity-lab/README.md) | build | How do I record a real bot round and compare it with the viewer? |
| [server-replay-recorder](server-replay-recorder/README.md) | build | How does the lab server record the whole round itself, and what layout does it read? |
| [vehicle-instance-refactor](vehicle-instance-refactor/README.md) | build | Who owns vehicle, seat and page state now, and where did map.html code move? |
| [unreal-reimagining](unreal-reimagining/README.md) | design | How will BF1942 be ported to Unreal Engine 5, and in what order? |

### Extraction, level bakes and publishing

| Folder | Kind | The question it answers |
|---|---|---|
| [fh-mod-extraction](fh-mod-extraction/README.md) | tracker | How does Forgotten Hope get into the viewer, which FH maps change the game rules (push maps, one-way flags), and what did reading them change? |
| [fh-fhsw-open-issues](fh-fhsw-open-issues/README.md) | tracker | What is still wrong on the Forgotten Hope and FHSW levels after the 2026-10-12 hand-testing round, which fixes were never looked at in the page, and which rest on reading the game rather than watching it? |
| [bf1918-extraction](bf1918-extraction/README.md) | tracker | What does the WWI mod BF1918 do that the exporter or the page missed (the periscope's and scoped MGs' `vehicleFov`, the bayonet rifles' set-less `WeaponLink`, the deployed mortars' `destroyOnExit`), and what re-runs to get it live? |
| [fhsweurope-extraction](fhsweurope-extraction/README.md) | tracker | Why do FHSWEurope's tanks lose their towers, its Hungarians speak American, its loading pictures and icon come out wrong, and its bridge and pad vehicles misbehave, and which of those are fixed, measured or still open? |
| [finnwars-extraction](finnwars-extraction/README.md) | tracker | How did FinnWars 1.92d and its 72 levels get into the viewer, which of its own mechanics (skis, aerosani, shovels, capture-gated spawns) does the page handle, and what is still open? |
| [infantry-extraction](infantry-extraction/README.md) | tracker | Which recordings use Infantry 1.3, and how does the viewer handle its changes to the stock maps, kits and animations? |
| [gcmod-extraction](gcmod-extraction/README.md) | tracker | How did Galactic Conquest's 30 levels get into the viewer, which of its craft stuck in their hangars or lost their yaw, and what is still open? |
| [fhswe-mechanics-audit](fhswe-mechanics-audit/README.md) | fix | Which mechanics did the owner's FHSWEurope and FHSW play-test of 2026-10-14 turn up (a plane sunk into its hangar floor, streaked buildings, seat spawns, ammo selectors, sights, seaplanes, torpedoes, rearm points, the loading pause), how far does each reach over every tree's exported levels, and what now gates it? |
| [level-bake-layers](level-bake-layers/README.md) | pipeline | Which layer and command ship a given level-data change without a full re-bake? |
| [level-reflection-cube-and-water-depth](level-reflection-cube-and-water-depth/README.md) | fix | Why did most mod levels' water draw flat and unreflecting, and why was the depth map mirrored? |
| [level-archive-mounts](level-archive-mounts/README.md) | fix | How does a level bake find another level's meshes, a level's own textures and templates, and the spawn points buildings carry? |
| [terrain-edge-wrap](terrain-edge-wrap/README.md) | build | What does the engine draw past the heightmap's edge, and how does the viewer repeat the terrain and the sea there without a re-bake? |
| [level-lighting-laws](level-lighting-laws/README.md) | fix | Why did a level read flatter and lighter than retail, and what are the engine's combines for terrain detail, lightmapped statics and `materialDiffuse`? |
| [remaster-browser](remaster-browser/README.md) | build | What does the browser game gain from a WebGPU renderer behind one OPTIONS > VIDEO toggle (real-time sun shadows, reflective water, explosions that light their surroundings, every surface still drawn with the engine's own combine), and what does it cost? |
| [retail-look-parity](retail-look-parity/README.md) | fix | Why did the page read bland and lossy next to retail, which textures did the bake halve, and what does retail at its highest texture setting draw? |
| [terrain-tile-grid](terrain-tile-grid/README.md) | fix | How big is the patch each Tx tile covers, which tiles does the engine draw, and why was Medina Ridge's ground scrambled? |
| [mesh-asset-size](mesh-asset-size/README.md) | pipeline | How are mesh assets made smaller losslessly, and how is each phase deployed? |
| [mesh-lod-chains](mesh-lod-chains/README.md) | build | Which LODs does retail draw for a static mesh, and at what distances? |
| [mesh-mod-assets](mesh-mod-assets/README.md) | pipeline | Where do mod extracts live, how are they published, and how is audio compressed? |
| [community-maps](community-maps/README.md) | build | How does a map made for the stock game get its own Community Maps entry in the Custom Game picker? |
| [level-side-audit](level-side-audit/README.md) | pipeline | Does every exported level deal its own kits, with weapons that sound, draw and fly, and fly its side's flag everywhere? |
| [mod-extraction-pipeline](mod-extraction-pipeline/README.md) | pipeline | How is any mod extracted into the viewer with the recipe as code, and how much confidence does a level's tier carry? |
| [static-validation-coverage](static-validation-coverage/README.md) | tracker | Of the defects found by play-testing extracted mod content, how many would a file-parsing check at bake time have caught, and which checks close the rest? |
| [swrtr-asset-audit](swrtr-asset-audit/README.md) | fix | What was missing or wrong in the Road to Rome and Secret Weapons trees that a replay of a SW round showed, and what keeps it from coming back? |
| [sw-rtr-behaviour](sw-rtr-behaviour/README.md) | build | What do Secret Weapons and Road to Rome do that the viewer did not (jetpack, stab, level-redeclared vehicles), and what was found faithful? |
| [pose-asset-dedup](pose-asset-dedup/README.md) | pipeline | How are soldier poses split into rigs and recipes, and what remains before cutover? |
| [mesh-site](mesh-site/README.md) | pipeline | How is mesh.bfstats.io built, deployed, published to and cached? |
| [bf1942-cockpit-graft-hosts](bf1942-cockpit-graft-hosts/README.md) | fix | Why did some vehicle cockpits render distorted, and how are graft hosts kept? |
| [con-reader-spellings](con-reader-spellings/README.md) | fix | Why did DC's `setGeometry` parts draw nothing and its AC-130 come out small, and how does the con reader take a word and a mesh scale the way the console does? |

### Rendering

| Folder | Kind | The question it answers |
|---|---|---|
| [mesh-viewer-advanced-tab](mesh-viewer-advanced-tab/README.md) | build | Where are the model viewer's textures off, opacity, wireframe, hit-region overlay and part inspector, and how are the overlay and pop-out drawn? |
| [mesh-viewer-fidelity-defects](mesh-viewer-fidelity-defects/README.md) | research | What does retail do for tree collision, sniper fire/scope and tank driving/HUD? |
| [mesh-viewer-neutral-depth](mesh-viewer-neutral-depth/README.md) | build | What maps each mock element to code, and how do crew stations work? |
| [tree-foliage-billboards](tree-foliage-billboards/README.md) | fix | Why did trees render as bare sticks, and how are far billboards drawn? |

### Soldiers: movement, animation, cameras

| Folder | Kind | The question it answers |
|---|---|---|
| [viewer-swimming](viewer-swimming/README.md) | build | When does a soldier swim, float or drown, and how is it modelled? |
| [ladder-climbing](ladder-climbing/README.md) | build | How does a soldier grab, climb and leave a ladder, retail and viewer? |
| [viewer-parachute](viewer-parachute/README.md) | build | What happens in retail when a soldier bails out and opens his parachute? |
| [viewer-soldier-stance-and-blast](viewer-soldier-stance-and-blast/README.md) | build | What does a blast cost a soldier by stance, and which aim clips play? |
| [playable-map-death-and-prone](playable-map-death-and-prone/README.md) | build | How does a vehicle death reach the spawn screen, and why does prone slide? |
| [soldier-locomotion-animation](soldier-locomotion-animation/README.md) | build | How do soldiers get real walk and run animation from the game's .baf clips? |
| [soldier-death-animations](soldier-death-animations/README.md) | build | Which death animation does a killed soldier play, and how do rounds meet capsules? |
| [viewer-soldier-camera](viewer-soldier-camera/README.md) | research | What does the C key do to a soldier on foot and under a parachute? |
| [viewer-foot-first-person](viewer-foot-first-person/README.md) | build | Why could a soldier on foot not switch to third person from 2026-09-26 to 2026-10-15? |
| [soldier-third-person-camera](soldier-third-person-camera/README.md) | build | How does a soldier on foot go to third person (F10, F9 back), aim and reload there? |
| [first-person-level-paint](first-person-level-paint/README.md) | fix | Why were a winter level's gloved hands drawn bare and its soldiers in summer uniforms, and what else does a level's alternative texture path repaint on the arms, the bodies and their kits? |
| [viewer-third-person-soldier](viewer-third-person-soldier/README.md) | build | How is the third-person soldier body and parachute drawn and animated? |
| [bf1942-mouse-input](bf1942-mouse-input/README.md) | build | How does retail turn mouse movement into soldier look and turret traverse rates? |

### Weapons, projectiles and damage

| Folder | Kind | The question it answers |
|---|---|---|
| [grenade-viewmodel-and-throw](grenade-viewmodel-and-throw/README.md) | fix | Why was the held grenade misplaced and the thrown one invisible? |
| [viewmodel-motion-audit](viewmodel-motion-audit/README.md) | build | Which first-person clips turn the weapon in the hands, and how is that found offline? |
| [kit-drops](kit-drops/README.md) | build | What happens to a dead soldier's kit, and who can pick it up? |
| [dc-mortar-and-kit-pads](dc-mortar-and-kit-pads/README.md) | build | How does Desert Combat's mortar deploy, and how do a map's kit pads hand out the M82 and Stinger kits? |
| [fhsw-random-kit-items](fhsw-random-kit-items/README.md) | fix | Which weapon does an FHSW `Random*` kit item hand a spawn, and why did FHSW soldiers wear vanilla uniforms? |
| [muzzle-effects-parity](muzzle-effects-parity/README.md) | build | Where do a gun's muzzle flash and casings come from, and how big are they? |
| [level-effects](level-effects/README.md) | build | How does a level ship its own effects, and what does a spawn effect (a ruined objective, a raft) stand up? |
| [flak-proximity-fuse](flak-proximity-fuse/README.md) | fix | Why did AA shells pass through planes, and how does the proximity fuse work? |
| [bf1942-blast-and-bounce](bf1942-blast-and-bounce/README.md) | build | How much does a blast hurt a soldier, and why do fused rounds bounce? |
| [plane-bombs-and-torpedoes](plane-bombs-and-torpedoes/README.md) | design | How do retail plane bombs and torpedoes behave, and how were they built? |
| [rocket-flight](rocket-flight/README.md) | build | How does a rocket fly: its gravity, its motor, and where does it land? |
| [dc-engine-reads](dc-engine-reads/README.md) | build | What do Desert Combat's `blastAmmoCount`, gun stabilization and `hasCollisionPhysics 0` really do? |
| [damage-parity](damage-parity/README.md) | build | Does a hand-weapon hit cost what retail charges, by body part and range? |
| [hand-weapon-barrels-sight-and-heat](hand-weapon-barrels-sight-and-heat/README.md) | build | Why did a shotgun fire a slug, what does a scope with no picture draw, how does a hand MG overheat, what opens the cone on a swing, and how does a shot shake the view? |
| [hand-weapon-part-placement](hand-weapon-part-placement/README.md) | fix | Why did Secret Weapons' knives sit on the soldier's sleeve, and where does a weapon's bound part (a side magazine, a knife's blade) belong against its body? |
| [vehicle-rounds-hit-soldiers](vehicle-rounds-hit-soldiers/README.md) | fix | Why could AA and vehicle rounds not hit soldiers directly? |
| [gun-hull-recoil](gun-hull-recoil/README.md) | build | Why did firing a Sherman's cannon across the hull not move the tank, and what does `fireingForce` do? |
| [vehicle-gun-deviation](vehicle-gun-deviation/README.md) | fix | Why did every vehicle and stationary gun fire with no deviation, and what cone does a seat gun run? |
| [viewer-collision-damage](viewer-collision-damage/README.md) | research | What does retail do when vehicles collide, burn and are destroyed? |
| [viewer-demolitions-and-spawn-safety](viewer-demolitions-and-spawn-safety/README.md) | fix | How do ExpPack and detonator work, and why did soldiers spawn inside buildings? |
| [viewer-healing-packs](viewer-healing-packs/README.md) | fix | How do the medic pack and wrench heal and repair, and how fast? |
| [viewer-combat-playtest-fixes](viewer-combat-playtest-fixes/README.md) | build | Which combat playtest bugs were fixed, and why does the B17 out-accelerate fighters? |

### Vehicles and seats

| Folder | Kind | The question it answers |
|---|---|---|
| [flyable-vehicles](flyable-vehicles/README.md) | research | How do BF1942 aircraft fly, take input and sound, per the shipped data? |
| [pilot-mouse-look](pilot-mouse-look/README.md) | build | Why does a pilot's view move only while the mouse-look key is held? |
| [bf1942-ships-research-2026-09-22](bf1942-ships-research-2026-09-22/README.md) | research | How do retail ships float, sink, steer and carry deck spawns? |
| [viewer-ships](viewer-ships/README.md) | build | How do ships float, steer, sink, beach and spawn soldiers in the viewer? |
| [submarine-dive-and-hud](submarine-dive-and-hud/README.md) | build | How does a submarine dive on the arrow keys, and what do its gauges, periscope and deep view show? |
| [carrier-destroyer-parity](carrier-destroyer-parity/README.md) | design | How should carrier deck planes, davits, beaching and destroyer turrets be fixed? |
| [maps-viewer-drivable-decks-and-reload-sound](maps-viewer-drivable-decks-and-reload-sound/README.md) | build | How do driven vehicles mount bridges and repair pads instead of hitting them? |
| [bf1942-seat-defects-2026-09-20](bf1942-seat-defects-2026-09-20/README.md) | fix | Why did tanks list, lose their 1P interior, crosshair and sound? |
| [vehicle-entry-team-rule](vehicle-entry-team-rule/README.md) | fix | When may a player or bot get into a vehicle someone else crews? |
| [teamonvehicle-is-a-bool](teamonvehicle-is-a-bool/README.md) | fix | Why did Midway spawn two Japanese fleets, and what does teamOnVehicle mean? |
| [vehicle-camera-toggle-sweep](vehicle-camera-toggle-sweep/README.md) | build | Which seats may cycle camera views, and what is the aircraft nose cam? |
| [artillery-spotting](artillery-spotting/README.md) | build | How does a scout's marker let an artillery gunner watch their shells land, and what of it does the viewer do? |
| [vehicle-radar](vehicle-radar/README.md) | build | What is the radar scope on Desert Combat's jets and anti-air hulls, and what does it show? |
| [bf1942-camera-pivot](bf1942-camera-pivot/README.md) | fix | Where does a vehicle seat's first-person eye sit, and what does setPivotPosition do? |
| [engine-axis-poses-nothing](engine-axis-poses-nothing/README.md) | fix | Why did Desert Combat's Humvee wheels orbit the hull, and does an Engine's axis ever pose it? |
| [vehicle-chase-and-tracks](vehicle-chase-and-tracks/README.md) | fix | Which node frames a seat's chase view, and how do a tank's track belts scroll? |
| [flag-cloth-and-ship-chase](flag-cloth-and-ship-chase/README.md) | fix | Why did a vehicle's flag hang upside down, and why did a PBR's front view sit under the water? |
| [bf1918-armoured-train](bf1918-armoured-train/README.md) | build | How does BF1918's armoured train stay on its rails, and what of its cars and couplers does the viewer do? |

### Collision

| Folder | Kind | The question it answers |
|---|---|---|
| [vehicle-collision-physics](vehicle-collision-physics/README.md) | research | How was vehicle collision researched and ported, and what evidence backs collision-response.md? |
| [viewer-ground-hull-collision](viewer-ground-hull-collision/README.md) | build | How do ground vehicles hit static buildings, and where does it diverge from the engine? |
| [tank-ground-law](tank-ground-law/README.md) | build | How does the server move a tank each tick, and does the page's tank match it to the millimetre? |
| [ground-drive-census](ground-drive-census/README.md) | fix | Does every land hull of every tree drive, turn the right way and stand level on flat ground, and which ones do not? |
| [aircraft-ground-law](aircraft-ground-law/README.md) | build | How does the server stand a plane on its wheels each tick, and does the page's taxi and takeoff roll match it to the millimetre? |
| [aircraft-flight-law](aircraft-flight-law/README.md) | build | Does the page's plane fly as the server's does tick by tick, and how does it take a correction a round trip late? |
| [ship-ground-law](ship-ground-law/README.md) | build | How does the server move a ship each tick, and does the page's Daihatsu match it to the millimetre? |
| [car-ground-law](car-ground-law/README.md) | build | How does the server move a wheeled car each tick, and does the page's Willys and Kubelwagen match it to the millimetre? |
| [articulated-hull-collision](articulated-hull-collision/README.md) | fix | Why did a lowered landing-craft ramp leave an invisible wall, and how was it fixed? |
| [sphere-sweep-plate-edges](sphere-sweep-plate-edges/README.md) | fix | Why did soldiers slide under thin plates, and what changed in the sphere sweep? |
| [barbed-wire-parity](barbed-wire-parity/README.md) | build | What does barbed wire do to soldiers and vehicles, and how is it modelled? |

### Bots

| Folder | Kind | The question it answers |
|---|---|---|
| [bf1942-ai-research-2026-09-21](bf1942-ai-research-2026-09-21/README.md) | research | How does retail BF1942's bot AI sense, decide, path, aim and scale difficulty? |
| [bf1942-ai-spec](bf1942-ai-spec/README.md) | design | What does each bot layer do, and where does every AI constant come from? |
| [bot-doctrines](bot-doctrines/README.md) | build | How do bots get orders, and how do I add or compare a doctrine? |
| [dogfight-doctrine](dogfight-doctrine/README.md) | research | Which of Boelcke's 1916 rules, and the WWII and jet doctrine after them, does the Refractor flight law reward, what can the dogfight school measure of each, and how would it teach them? |
| [dogfight-recordings](dogfight-recordings/README.md) | build | How are real dogfights found in the round recordings players upload, and played back in the dogfight school's theatre to learn which manoeuvres win? |
| [dogfight-school](dogfight-school/README.md) | build | How do I learn a dogfighting move and its counter: watch it flown on BF1942's own flight law, then fly against a bot ace who uses it? |
| [battle-schools](battle-schools/README.md) | build | How would the dogfight school's approach carry over to tank against tank, infantry and the other match-ups; how does the tank school's MATCHUP show where to aim, the two guns and how steady each hull is, on any mod; and which real tank fights do the recordings hold? |
| [tank-doctrine-1918](tank-doctrine-1918/README.md) | build | Which written rules did WWI tank crews and the men who fought tanks get in 1917-18, which of them does BF1918's engine reward, and how does the tank school's RULES card read each on a pairing, Villers-Bretonneux first? |
| [tank-doctrine-1991](tank-doctrine-1991/README.md) | build | Which written rules did tank crews of the 1991 Gulf War and the men who fought them have, which of them does Desert Combat's own data reward, and how does the tank school's RULES card read each on a pairing, the 73 Easting first? |
| [dogfight-doctrine-1991](dogfight-doctrine-1991/README.md) | build | What did Blesse, Boyd and the F-16 manual tell jet pilots, what does Desert Combat's data make of each rule on the two jets on stage, and how did Desert Combat get arenas of its own in both schools? |
| [dogfight-lessons-jets](dogfight-lessons-jets/README.md) | build | How does the dogfight school fly its lessons on a jet (the hands, the pace, the cannon, the fight at the Spitfire's size), how is a lesson re-tuned for jets, and where does each lesson stand? |
| [dogfight-lessons-gcmod](dogfight-lessons-gcmod/README.md) | build | Which dogfight lessons does Galactic Conquest get (never race a TIE; four guns to one), what is a GCMOD fight (its craft, lasers and hulls), why the brake does not work, and where do a mod's lessons live? |
| [bot-garrison](bot-garrison/README.md) | build | Why do bots post one guard per flag, and where is it tuned? |
| [bot-weapons](bot-weapons/README.md) | build | Why did bots never reload or show rockets, and how do bot triggers fire? |
| [bot-gunner-aim](bot-gunner-aim/README.md) | build | How do retail bots aim and fire mounted guns, and why do AA bots miss? |
| [bot-stance-variety](bot-stance-variety/README.md) | build | Which pose does a retail bot take, and when may it change it? |
| [bot-body-animation](bot-body-animation/README.md) | build | Why did bots snap prone, and how do their bodies show stance, fire, reload? |
| [bot-friendly-fire](bot-friendly-fire/README.md) | build | Do retail rounds hit teammates, and how is friendly damage priced? |
| [bot-stalemates](bot-stalemates/README.md) | fix | Why did bot tanks and soldiers stop fighting at Bocage's bridges? |
| [bot-desert-combat](bot-desert-combat/README.md) | fix | Why could bots not board DC's A-10 variants or stood frozen in Change, and which DC hulls have no AI? |
| [instant-battle-bot-settings](instant-battle-bot-settings/README.md) | build | How do the Instant Battle bot controls map onto botCount and botSkill? |
| [bot-map-generation](bot-map-generation/README.md) | research | Which levels in every mod and the community maps lack bot data, which are worth generating it for (contained on-foot and air first), how would it be generated by rule, and how is the result verified without a human watching? |
| [recording-ml](recording-ml/README.md) | research | What can be learned from round recordings about how good pilots fly, how tank commanders fight and which tactics win, how much data is there, and which models (and which not) should do it? |

### Game modes, spawns, HUD and menus

| Folder | Kind | The question it answers |
|---|---|---|
| [proving-ground](proving-ground/README.md) | build | How does THE RANGE tab (the proving ground) put a battle's kits and vehicles on an empty white floor, and how do its arcs, range tags, landing marker and hit zones teach a weapon? |
| [bf1942-map-player-capture](bf1942-map-player-capture/INVESTIGATION.md) | research | How does retail control-point capture work, and why did Bocage's neutral flags not capture? |
| [mode-script-statics](mode-script-statics/README.md) | build | Which statics do mode scripts place beyond StaticObjects.con, and in which modes? |
| [viewer-score-and-bleed](viewer-score-and-bleed/README.md) | build | How are scores awarded and tickets lost and bled in a retail round? |
| [authentic-spawn-map](authentic-spawn-map/README.md) | build | How are the spawn screen and minimap built from the game's own menu data? |
| [deploy-screen-spawn-points](deploy-screen-spawn-points/README.md) | build | Why were spawn rings missing, and where do ship deck spawns come from? |
| [vehicle-spawner-pads](vehicle-spawner-pads/README.md) | build | Which side's vehicle does a pad spawn, when does it come back, and when does a carried spawn die? |
| [briefing-screen](briefing-screen/README.md) | build | How is the briefing screen drawn from game assets and gated before spawning? |
| [mobile-four-finger-controls](mobile-four-finger-controls/README.md) | research | What should each of the four fingers control on the map page's touch layout? |
| [bf1942-madness-mod](bf1942-madness-mod/README.md) | design | Why does a Bar 1918 fire artillery rounds on Desert Rose, and can a mod keep that quirk on purpose? |
| [crosshair-hit-marks](crosshair-hit-marks/README.md) | build | When do crosshair hit marks appear, and why do tank shells land off-cross? |
| [hit-direction-wash](hit-direction-wash/README.md) | build | How does retail draw the red damage wash and hit-direction arc? |
| [vehicle-crew-names](vehicle-crew-names/README.md) | build | When does the HUD list who shares your vehicle, and what does it show? |
| [nametags](nametags/README.md) | build | Who gets a name tag over his head, when, and in what colour? |
| [minimap-friendly-arrows](minimap-friendly-arrows/README.md) | build | How are teammates and vehicles marked on the minimap and spawn map? |
| [capture-progress-rings](capture-progress-rings/README.md) | build | How does the page ring a control point being taken, which retail never does, and how close is its estimate to the server? |
| [replay-flag-pole](replay-flag-pole/README.md) | build | How does a replay show a flag being taken, when retail never moves a flag on its pole? |
| [hud-text-baseline-and-minimap-size](hud-text-baseline-and-minimap-size/README.md) | fix | Why was the minimap too wide and HUD text drawn too high? |
| [vehicle-hud-level-art](vehicle-hud-level-art/README.md) | fix | Why did the Flettner's HUD show the flak gun, and how does a level's own menu art and vehicle HUD reach the pack? |
| [scoreboard-row-colour-and-alignment](scoreboard-row-colour-and-alignment/README.md) | fix | What colours and vertical alignment do retail scoreboard rows use, and why? |
| [round-end-winner-screen](round-end-winner-screen/README.md) | build | What does retail do when a round ends: winner, debriefing, medals, cue, delay, reset? |
| [ctf-mode](ctf-mode/README.md) | build | How does retail Capture the Flag play, and how does the page draw, score and replicate it? |
| [viewer-demokit-icon](viewer-demokit-icon/README.md) | fix | Why did the ExpPack and Detonator show the medkit icon? |
| [viewer-map-focus-and-hint-line](viewer-map-focus-and-hint-line/README.md) | fix | Why were controls dead after closing the map, and where did the hint line go? |
| [multiplay-front-end](multiplay-front-end/README.md) | build | How is the MULTIPLAY server browser drawn from the game's own menu files? |
| [menu-background-movie](menu-background-movie/README.md) | fix | Why was there no looping movie behind the front end's tabs, and where does it come from? |
| [radio-and-chat-log](radio-and-chat-log/README.md) | build | How do retail radio commands and the top-left message log behave? |
| [viewer-profile-controls](viewer-profile-controls/README.md) | build | Where do key and joystick bindings come from, and how is a profile imported? |

### Sound

| Folder | Kind | The question it answers |
|---|---|---|
| [vehicle-sound-coverage](vehicle-sound-coverage/README.md) | fix | Why do tank machine guns honk or vehicles go silent, and what guards it? |
| [hand-weapon-sound-edges](hand-weapon-sound-edges/README.md) | build | What does a hand gun play when a burst stops and when its magazine is changed? |
| [world-vehicle-audio](world-vehicle-audio/README.md) | build | How do bot-driven hulls, others' gunfire and footsteps make positional sound? |
| [ambient-sound-parity](ambient-sound-parity/README.md) | fix | Why was Wake's surf audible everywhere, and how does retail attenuate level ambience? |
| [sound-mix-parity](sound-mix-parity/README.md) | fix | Why were weapons buried under the level's bed, and how loud does the engine play a script `volume`? |
| [flyby-bullet-cracks](flyby-bullet-cracks/README.md) | fix | Why does an FHSW gun or aircraft have no bullet sounds, and do passing rounds crack as they fly past the listener? |
| [sound-listener-parity](sound-listener-parity/README.md) | build | Where is the retail sound listener, and which vehicle sounds ride on it? |
| [sound-hardware-path](sound-hardware-path/README.md) | build | Did the retail game have an EAX or Creative hardware sound path, what do its SOUND options do, and how is the hardware path emulated? |
| [bf109-cockpit-and-vehicle-gun-audio](bf109-cockpit-and-vehicle-gun-audio/README.md) | fix | Why was the bf109 cockpit a smear and second vehicles' guns silent? |

### Netcode, recording and replay

| Folder | Kind | The question it answers |
|---|---|---|
| [netcode-play-multiplayer](netcode-play-multiplayer/README.md) | design | How is browser multiplayer built on the engine's authoritative-server model? |
| [server-authoritative-multiplayer](server-authoritative-multiplayer/README.md) | design | Can joining a server make the server's stream the absolute source of truth, in a browser multiplayer mode separate from single player? The evening of live play that showed the page substituting its own world, what was measured against the server, and the seam that would end it |
| [round-replay-capture](round-replay-capture/README.md) | research | What does the server send a client, and what does a recording hold? |
| [round-replay-merge](round-replay-merge/README.md) | build | How are per-side recordings of one round merged, and when is merging refused? |
| [round-replay-fidelity](round-replay-fidelity/README.md) | build | Why does a replayed object look or sound wrong, and what drives it? |
| [round-replay-hud](round-replay-hud/README.md) | build | How faithfully does the replay place the crosshair and HUD in first person? |
| [round-replay-minimap](round-replay-minimap/README.md) | build | How does the replay minimap show both teams, and by which rules? |
| [round-replay-highlights](round-replay-highlights/README.md) | build | How does the replay find battles, streaks and top plays worth watching? |
| [replay-shorts](replay-shorts/README.md) | build | How are Shorts picked from recordings, rendered, uploaded and shown in the feed? |
| [action-roll](action-roll/README.md) | research | Can one continuous take pass the camera from action to action across a round, for a long video set to a song? |
| [match-recap](match-recap/README.md) | build | Can a round's key moments the recorder saw well, faded one into the next, end on its angriest chat, as a weekly video? |
| [round-replay-fronts](round-replay-fronts/README.md) | build | How does a viewer find the fighting, roam between fronts and swap to the men in a fight? |
| [round-replay-ux](round-replay-ux/README.md) | build | How does a viewer watch a replay: cameras, timeline, keys, layout, phones? |
| [round-replay-resilience](round-replay-resilience/README.md) | fix | Why could the replay freeze in first person, and how does it recover now? |
| [replay-state-audit](replay-state-audit/README.md) | build | How many of the states a recording holds for each soldier does the replay draw? |
| [intel-gpu-msaa-hang](intel-gpu-msaa-hang/README.md) | fix | Why did replays hang Intel GPUs under Linux and crash Firefox, and why is MSAA off there? |
| [video-options](video-options/README.md) | build | What does each of the game's OPTIONS > VIDEO settings change in the client, and which does the viewer honour (view distance, quality, lightmaps, anti-aliasing, render scale)? |
| [replay-creator-view](replay-creator-view/README.md) | build | How does the replay's creator view work, who can open it, which round does the bullet cam ride, and how is a clip cut? |
| [replay-feature-sweep-2026-11-01](replay-feature-sweep-2026-11-01/README.md) | research | What does retail BF1942 have that the replay or its recorders do not, ranked for implementation, with each entry's brief and the files it shares? |
| [pak40-shell-impacts](pak40-shell-impacts/README.md) | fix | Why did a Pak40 shell in a server recording vanish at the ground with no hit (Strasbourg, Caen), and how does the replay link a round made down the barrel to its collision now? |
| [sw-hellendoorn-replay](sw-hellendoorn-replay/README.md) | fix | What did the first Secret Weapons replay (Hellendoorn) show broken: projectile tracking, shotgun pellets, vehicle impact materials, reload, heal, knife and footstep sounds, the jet pack, the hotel's kits, first-person parachute strings and the pack draw delay, and how was each fixed? |
| [replay-accuracy](replay-accuracy/README.md) | build | How accurate was each player in a recorded round, from the server's tally or rebuilt from the recording? |
| [replay-spotlight](replay-spotlight/README.md) | build | How does a kill in the replay's timeline play from just before it with the killer and the one they killed lit, the rest dulled and their rounds flying as tracers (the match-up and its breakdown before it, in its history)? |
| [replay-load-batching](replay-load-batching/README.md) | fix | Why did a replay keep fetching small files for minutes after it showed, and how does it ask for them up front now? |
| [replay-feed](replay-feed/README.md) | build | How are shared recordings uploaded, listed, grouped into rounds and deployed? |
| [replay-on-stats-pages](replay-on-stats-pages/README.md) | build | Where do shared replays show on bfstats.io's server and player pages, and how are they matched to them? |
| [dogfights-on-stats-pages](dogfights-on-stats-pages/README.md) | build | How do recorded dogfights show in full on bfstats.io's server and player pages, and how does the landing page's server list show a few Shorts, replays and dogfights per server without pushing the list down? |
| [recording-stats-round](recording-stats-round/README.md) | build | How is a shared recording tied to the bfstats.io round it was recorded in, and where do round reports and session lists show it? |
| [recording-stats](recording-stats/README.md) | build | How are private player-uploaded recordings reduced into bounded, untrusted combat observations in a separate SQLite database without changing master-server totals or publishing a replay? |
| [recording-combat-stats](recording-combat-stats/README.md) | build | How does the upload pipeline capture weapon kills by player, and what data does Unreal need for synced accuracy and medals? |
| [recording-source](recording-source/README.md) | build | How does the replay feed tell server recordings (the whole battlefield) from player recordings (one client), mark them and filter to either? |
| [gameplay-recordings](gameplay-recordings/README.md) | pipeline | How do I publish a recording and share a link that opens the replay? |

### Game data on the stats site

| Folder | Kind | The question it answers |
|---|---|---|
| [map-dossier](map-dossier/README.md) | pipeline | How does the stats site turn a server's map name into a briefing? |
| [service-record](service-record/README.md) | build | How are a player's sessions attributed to armies and drawn as a service record? |
| [bf1942-map-thumbnails](bf1942-map-thumbnails/README.md) | pipeline | Where do map thumbnails come from, and how is one addressed and served? |
| [map-loading-art](map-loading-art/README.md) | pipeline | How does a map's loading screen end up dimmed behind a stats page header, for every mod? |
| [forum-signatures](forum-signatures/README.md) | build | How are the player and server forum signatures drawn from the mesh viewer's posed soldiers, tanks and aircraft, per mod? |
| [wrapped-music](wrapped-music/README.md) | pipeline | Where does the Wrapped background music come from, and how do I add tracks? |
| [wrapped-advert](wrapped-advert/README.md) | build | Where do the Christmas Wrapped banners show, when do they stop, and how was the Santa-hat logo made? |

### Performance

| Folder | Kind | The question it answers |
|---|---|---|
| [mesh-viewer-performance](mesh-viewer-performance/README.md) | build | Why does the map page stutter while firing, and which hot-path rules prevent it? |
| [bot-fight-performance](bot-fight-performance/README.md) | build | Where does frame time go in a 16-bot fight, and what is left? |
| [twelve-bot-performance-sweep](twelve-bot-performance-sweep/README.md) | build | Why did twelve bots on Bocage cut sound, show black squares and stutter? |
| [mod-level-frame-cost](mod-level-frame-cost/README.md) | build | Where is the browser game slower than retail on an M5 Max, vanilla against FHSW and EoD, and what is the frame spent on there? |
| [bot-path-budget](bot-path-budget/README.md) | build | The bots' path search as the engine's time slice: a per-tick node budget shared by all bots, the search resumed across ticks, and no re-search of an unreachable goal every tick. |
| [batched-level-statics](batched-level-statics/README.md) | build | A level's repeated statics drawn as `BatchedMesh` batches, their cull, LOD, alpha-LOD and terrain-shade rules kept per instance: Varsity's 4,700 draws and 11 ms frame floor. |
| [webgl-context-restore](webgl-context-restore/README.md) | fix | How does the map page keep playing when the GPU takes its WebGL context, without a reload? |
| [replay-performance](replay-performance/README.md) | build | Why did long replays stutter, and what rules keep replay code fast? |
| [asset-batch-downloads](asset-batch-downloads/README.md) | build | Why does opening a level take twenty seconds of downloads, and what asks for its assets at once? |
| [loading-download-progress](loading-download-progress/README.md) | build | How does the loading screen show that files are still downloading while its bar waits? |
| [app-sign-in](app-sign-in/README.md) | In progress | The relay app signs in to bfstats.io through the browser (PKCE, loopback redirect, an Allow page), so it can list and switch game profiles itself |
| [game-sign-in](game-sign-in/README.md) | Done | BF1942 Remastered signs in with a device code (RFC 8628): /link on the site, a scoped game token, recording uploads from the game, Connected games on the dashboard |
| [game-profiles](game-profiles/README.md) | In progress | BF1942 profiles (player name, control maps) imported once on the site's profile page and kept on the bfstats.io account, so the viewer and the relay use them on any machine |
| [play-site-load-speed](play-site-load-speed/README.md) | build | Why did play.bfstats.io take seconds to show its menu and flash the mesh site, and how is its code cached? |

## The stats site

### Tournaments

- [public-tournaments-v2](public-tournaments-v2/README.md): Public Tournaments — V2 Redesign
- [tournament-ui-spec](tournament-ui-spec/TOURNAMENT_UI_SPEC.md): Tournament API Specification
- [tournament-ui-backend-features](tournament-ui-backend-features/README.md): Tournament UI Backend Features - Navigation Redesign
- [tournament-leaderboard-implementation](tournament-leaderboard-implementation/TOURNAMENT_LEADERBOARD_IMPLEMENTATION.md): Tournament Leaderboard Implementation Plan
- [tournament-rounds-update](tournament-rounds-update/TOURNAMENT_ROUNDS_UPDATE.md): Tournament Rounds Update - Summary
- [tournament-comments](tournament-comments/README.md): Tournament Comments
- [tournament-rules-xss-prevention](tournament-rules-xss-prevention/TOURNAMENT_RULES_XSS_PREVENTION.md): Tournament Rules XSS Prevention Strategy
- [team-sign-ups](team-sign-ups/TEAM_SIGN_UPS.md): Tournament Team Registration Feature Plan
- [admin-tournament-changes](admin-tournament-changes/ADMIN_TOURNAMENT_CHANGES.md): Admin Tournament Controller Changes
- [api-schema-changes](api-schema-changes/API_SCHEMA_CHANGES.md): Tournament Match Results API Schema Changes
- [api-change-quick-reference](api-change-quick-reference/API_CHANGE_QUICK_REFERENCE.md): API Schema Changes - Quick Reference
- [logging-strategy](logging-strategy/LOGGING_STRATEGY.md): Tournament Leaderboard - Logging Strategy

### Players, servers and rounds

- [player-details-redesign](player-details-redesign/plan.md): Player Details Page Redesign
- [api-testing](api-testing/api-test-example.md): Enhanced Player Details API
- [player-trend-inspector](player-trend-inspector/README.md): Player trend inspector
- [player-relationships](player-relationships/README.md): Player Relationships - Graph Database Integration
- [player-alias-detection](player-alias-detection/DI_CONTAINER_FIX.md): Dependency Injection Container Fix
- [similar-players](similar-players/SIMILAR_PLAYERS_ALGORITHM.md): Similar Players Algorithm (ClickHouse-era)
- [server-population-trend](server-population-trend/README.md): Server population trend
- [servers-search-and-merge-basket](servers-search-and-merge-basket/README.md): Servers search + manual merge basket
- [leaderboard-server-filters](leaderboard-server-filters/README.md): Leaderboard server filters
- [game-trends-api](game-trends-api/GAME_TRENDS_API.md): Game Trends API
- [omnisearch-fts5](omnisearch-fts5/README.md): Omnisearch — FTS5 trigram index
- [round-report-resilience](round-report-resilience/README.md): Round report resilience
- [achievements](achievements/achievements.md): Battlefield 1942 Achievements & Badge Design Prompts
- [test-achievement-response](test-achievement-response/test-achievement-response.md): Testing the Enhanced Achievement Response
- [arcade-trivia-games](arcade-trivia-games/README.md): BFStats Arcade: Operation Intel (Trivia & Guessing Minigames)
- [landing-page-redesign](landing-page-redesign/README.md): Landing Page Redesign — Command Center (V3)
- [landing-live-data-freshness](landing-live-data-freshness/README.md): Landing page: show the last snapshot, chase the next one, say nothing

### Site-wide UI and accounts

- [shared-profile-ui](shared-profile-ui/DESIGN.md): Shared website/native profile tokens and inspector design reference

- [v4-migration](v4-migration/README.md): V4 Theme Migration — Modern-Minimal Replaces Legacy
- [admin-v4-migration](admin-v4-migration/README.md): Admin V4 Migration — `/admin/data` to Neutral Depth
- [account-deletion-and-legal](account-deletion-and-legal/README.md): Account deletion, data export, and legal pages
- [seo-featured-servers](seo-featured-servers/README.md): Name-first, prerendered `/bf1942-servers` pages so SiMPLE, MoonGamers, CHASABA, ECHO and FHSW searches land here
- [battleview-install-page](battleview-install-page/README.md): `/battleview`, installing the client and server recorders, linked from the header
- [early-access-sidecar](early-access-sidecar/README.md): `/sidecar`, bfstats Sidecar's install page and downloads for the Early Adopter role, shared by link only
- [recorder-update-notice](recorder-update-notice/README.md): after a share, a recording from an old BF42++ tells its uploader to update; `/battleview`'s update note and Discord links
- [blog](blog/README.md): `/blog`, markdown posts drawn like `/battleview`; the `/blog-post` skill formats a draft into one
- [oauth-implementation](oauth-implementation/OAUTH_IMPLEMENTATION_GUIDE.md): OAuth 2.0 Clean Implementation Guide
- [username-password-auth](username-password-auth/README.md): First-party username + password sign-in next to Discord
- [password-reset](password-reset/README.md): forgotten passwords: a one-time link through Cloudflare Email Service, or a Discord notice to the owner when the account has no email
- [bfv-through-bfstats](bfv-through-bfstats/README.md): bfv.bfstats.io signs in, uploads and gets Shorts through bfstats; a recording's game read from its header picks its checks and its disk
- [bfv-asset-access](bfv-asset-access/README.md): bfv's site owner pushes assets over Tailscale: the operator's API proxy impersonates them, RBAC allows only exec into bfv-files-0
- [discord-oauth-backend-setup](discord-oauth-backend-setup/DISCORD_OAUTH_BACKEND_SETUP.md): Discord OAuth Backend Setup Guide
- [discord-oauth-quick-start](discord-oauth-quick-start/DISCORD_OAUTH_QUICK_START.md): Discord OAuth - Quick Start
- [logout-csrf-cors-mismatch](logout-csrf-cors-mismatch/README.md): Logout CSRF vs leftover old-domain.example CORS origin
- [discord-alerts](discord-alerts/discord-alerts-setup.md): Discord Alerts Setup

### Graph analytics (Neo4j)

- [neo4j-analytics](neo4j-analytics/implementation-plan.md): Neo4j Analytics Implementation Plan
- [community-detection-neo4j-lock](community-detection-neo4j-lock/README.md): Community detection vs Neo4j relationship sync

### Performance

- [perf-audit-2026-08](perf-audit-2026-08/FINDINGS.md): Live-site performance audit — landing / player details / server details
- [perf-cold-cache-2026-08-16](perf-cold-cache-2026-08-16/CLOUDFLARE.md): Cloudflare changes — bfstats.io
- [perf-latency-au](perf-latency-au/README.md): Perceived-speed work for distant clients (AU → Finland)
- [arcade-trivia-performance](arcade-trivia-performance/README.md): Arcade trivia performance
- [wrapped-crunch-performance](wrapped-crunch-performance/README.md): Player Wrapped crunch performance
- [slow-api-wrapped-population](slow-api-wrapped-population/README.md): Slow `GET /stats/wrapped/player/{name}` — population snapshot rebuilt on the request path
- [slow-api-achievements-instr](slow-api-achievements-instr/README.md): Slow `GET /stats/gamification/achievements` — PlayerName / AchievementId `instr()` scan
- [slow-api-merge-candidates-network-graph](slow-api-merge-candidates-network-graph/README.md): Slow API: merge-candidates + player network-graph
- [slow-api-round-report-observations](slow-api-round-report-observations/README.md): Slow `GET /stats/rounds/{id}/report` — unbounded leftover observations
- [slow-api-rounds-duplicate-name](slow-api-rounds-duplicate-name/README.md): Slow `GET /stats/rounds` — duplicate exact `serverName`
- [slow-api-rounds-mapname](slow-api-rounds-mapname/README.md): Slow `GET /stats/rounds` — MapName `instr()` scan
- [slow-api-rounds-servername](slow-api-rounds-servername/README.md): Slow `GET /stats/rounds` — ServerName `instr()` scan
- [slow-api-server-banner-rounds](slow-api-server-banner-rounds/README.md): Slow API: server banner `Rounds` lookup
- [slow-api-server-proximity](slow-api-server-proximity/README.md): Slow `GET /stats/relationships/servers/{guid}/proximity`
- [slow-api-server-proximity-lookback](slow-api-server-proximity-lookback/README.md): Slow `GET /stats/relationships/servers/{guid}/proximity` — unbounded history

### Production incidents and monitoring

- [seq-dashboards](seq-dashboards/README.md): Seq dashboards — traffic + process health
- [replay-usage-metrics](replay-usage-metrics/README.md): Replay usage metrics in Seq (who watches and uses the replay system), and where Seq keeps its data
- [seq-exception-api-recreate-connection-refused](seq-exception-api-recreate-connection-refused/README.md): Seq Exceptions: notifications connection refused during API Recreate
- [seq-exception-bflist-404-banner](seq-exception-bflist-404-banner/README.md): Seq Exceptions page from banner BFList 404s
- [seq-exception-collection-shutdown](seq-exception-collection-shutdown/README.md): Seq Exceptions: stats collection MemoryCache dispose on Recreate
- [seq-exception-ranking-shutdown](seq-exception-ranking-shutdown/README.md): Seq `bfstats/Exceptions` — ranking shutdown cancellation
- [seq-exception-signal-noise](seq-exception-signal-noise/README.md): Seq `bfstats/Exceptions` signal noise
- [seq-exception-signalr-idle-timeout](seq-exception-signalr-idle-timeout/README.md): Seq exception: SignalR idle timeout
- [seq-exception-whitespace-buddy-name](seq-exception-whitespace-buddy-name/README.md): Seq Exceptions: whitespace-only buddy player name
- [seq-liveservers-bflist-timeout](seq-liveservers-bflist-timeout/README.md): Seq: liveservers waits 30s on BFList before using last-known-good
- [seq-liveservers-single-server](seq-liveservers-single-server/README.md): Seq: single-server liveservers waits on BFList then 500s
- [observability-monitoring](observability-monitoring/README-observability.md): Observability Stack Setup
- [production-snippets](production-snippets/PRODUCTION_SNIPPETS.md): Production Snippets

### Engineering and testing

- [worktree-pre-pr-verification](worktree-pre-pr-verification/README.md): Verifying a worktree before it becomes a PR
- [isolated-e2e-worktrees](isolated-e2e-worktrees/README.md): Isolated E2E runs across git worktrees
- [verify-on-macos](verify-on-macos/README.md): verify.sh and bootstrap on a Mac: bash 3.2, no util-linux, Docker in a VM
- [verify-test-selection](verify-test-selection/README.md): verify.sh runs only the suites and test files a change can reach
- [e2e-real-data-fixtures](e2e-real-data-fixtures/README.md): Real-data E2E fixtures, isolated per worktree
- [dotnet-analyzers](dotnet-analyzers/README.md): .NET analyzers and warnings-as-errors
- [code-quality-refactoring](code-quality-refactoring/FINAL_STATUS.md): Code Quality Refactoring - Final Status
- [cursor-pr-auto-review](cursor-pr-auto-review/README.md): Automatic Claude review of Cursor SRE pull requests

### Single files

- [competitive-rankings.md](competitive-rankings.md): Competitive Rankings Feature for Data Explorer
- [grafana-background-job-correlation.md](grafana-background-job-correlation.md): Background Job Correlation Dashboard
- [neo4j-backfill-testing.md](neo4j-backfill-testing.md): Neo4j Back-fill Testing Guide
- [neo4j-daily-sync.md](neo4j-daily-sync.md): Neo4j Daily Relationship Sync
- [neo4j-empty-names-fix.md](neo4j-empty-names-fix.md): Neo4j Empty Player Names Issue
- [neo4j-paging-fix.md](neo4j-paging-fix.md): Neo4j Sync Paging Fix
- [neo4j-testing-summary.md](neo4j-testing-summary.md): Neo4j Back-fill Testing Summary
- [neo4j-whitespace-fix.md](neo4j-whitespace-fix.md): Neo4j Player Name Whitespace Issue
- [player-map-details.md](player-map-details.md): Player Map Details Feature
- [player-server-map-detail-integration.md](player-server-map-detail-integration.md): Player Server Map Detail Integration
