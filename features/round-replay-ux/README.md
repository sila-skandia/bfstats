# Round replay: the viewing experience

A replay (`map.html?replay=...`, features/round-replay-capture and
features/round-replay-fidelity) plays a recorded BF1942 round back through the
map's own vehicles, soldiers, sounds and effects. The playback was right; the
way you watch it was not. The report, after watching one:

- the follow camera is rigid: no zooming out, no roaming around the player;
- the raw replay log is useful for seeing what the recorder captures, but the
  kills should read the way the game's own kill and chat log does;
- the slider needs Esc before the mouse reaches it (the view held the pointer
  lock), and the timeline has nothing on it: no chapters, no thumbnails.

This is the redesign: the patterns it takes from modern games' replay and
demo viewers, the controls, the layout, and what it leaves out.

## Status

Built (2026-09-27). The design below is what was built; "What was built" at
the end has the files, the decisions made on the way and what is still open.

## Patterns adopted

| Pattern | Taken from | Here |
|---|---|---|
| Orbit camera locked on a player, drag to orbit, wheel to zoom | Fortnite replay's third-person and drone-follow cameras, Rocket League's player camera, Overwatch's third-person spectating | The default camera. Always centred on the followed player, or on the hull he rides; once he dies, the death cam over where he fell, then his killer ("Deaths" below). W/S zoom, A/D orbit, Q/E tilt, so the keyboard alone can roam around him. Wheeled in all the way, it goes through his eyes. |
| Camera modes on number keys and one cycle key | CS2 spectating (jump cycles first person, third person, free roam), Fortnite's camera picker | 1 orbit, 2 first person, 3 free. C cycles: the game's own camera key. |
| First person through the player's eyes | CS2 / Valorant POV spectating | On foot: his recorded eye height by stance, heading, torso twist and aim pitch (`st`), laid on each round's own axis (features/round-replay-hud). In a seat: the seat's own Camera node, the same eye the page's cockpit view uses. His own body is hidden so the camera is not inside his head. His HUD is the game's: the cross at the centre, his health, his ammunition, his vehicle's. |
| Free camera, mouse look only while the right button is held | Unreal-style fly cameras, Fortnite's drone-free, Rocket League's fly cam | WASD, Q/E down/up, Shift fast. The pointer is locked only while the right button is down. |
| Timeline with event markers | Rocket League goal markers, Valorant and CS2 demo timelines (kills per round), YouTube chapters | Kills and deaths (the followed player's stand out), vehicles destroyed, flag captures, round start and end. Hover for a tooltip, click to jump just before the event. |
| Hover thumbnails | YouTube / Twitch storyboard previews | A small frame is grabbed from the 3D canvas as playback passes each chapter and every 5 s of recording time, never by re-rendering; hovering shows the frame nearest the time. The first pass through a stretch has none yet. |
| Transport keys | YouTube and every video player | Space, arrows for 5 s steps, `,` `.` for the previous/next marker (video editors' marker keys), `-` `=` for speed. |
| Player list is the scoreboard | BF1942's own Tab scoreboard (Axis left, Allied right), clickable like Overwatch and Valorant replay portraits | Tab opens it; click a name to follow. ↑ ↓ step through players without it. A player card over the timeline says whom you follow and what he is doing. |
| Kill feed and chat as the game draws them | The play page's own message log | `comms.js` / `chat-log.js`, the log the play page draws: `killer [weapon] victim` under the killer's flag, `[point] Axis captured the control point`, chat, the centre kill message when the followed player dies, and, in first person on the recording player, the game's red hit-direction wash. The raw replay log stays as a debug panel (L). |
| Name tags you can click | Spectator name tags (CS2, Fortnite) | Players near the camera carry their name (within 35 m, fading out by 60; since features/round-replay-highlights); clicking one follows him. |
| Chrome that gets out of the way | Netflix / YouTube idle fade; Overwatch, Fortnite and Rocket League hide-HUD keys | While playing, the bar fades after a few idle seconds (a thin progress line stays); H hides the whole HUD for clean shots, the game's message log, minimap and ticket plate with the replay's panels. |
| Shortcuts overlay | YouTube and GitHub's `?` | `?` lists every key. |

## Controls

Everything works with the mouse directly: no Esc, no pointer lock for the
timeline or any button.

| Action | Mouse | Keys |
|---|---|---|
| Play / pause | play button | Space |
| Back / forward 5 s | step buttons | ← / → (Shift: 15 s) |
| Previous / next surge of the fighting (features/round-replay-fronts) | marker buttons, click a marker | `,` / `.` (Shift: the followed player's own events) |
| Seek | click or drag the timeline | Home / End |
| Speed (0.25x to 8x) | speed button | `-` / `=` |
| Orbit around the player | drag with either button | A / D, Q / E tilt |
| Zoom in / out; all the way in goes through his eyes | wheel | W / S |
| Reset the orbit | | R |
| Camera: orbit, first person, free | mode buttons | 1, 2, 3; C cycles. In an aircraft, C (or 2 again) goes from the cockpit to the nose cam before the next camera ([round-replay-hud](../round-replay-hud/README.md), "The nose cam") |
| The game's cameras: inside, chase, front chase, fly-by ("The game's outside views" below) | | F9, F10, F11, F12; on foot F10 only |
| First person: look around, back to the orbit | drag (springs back), wheel out | 1 |
| Free camera: look | hold the right button (pointer locked while held), or drag | |
| Free camera: move | wheel moves along the view | W A S D, Q / E down / up, Shift fast |
| Follow previous / next man in this fight, else player (features/round-replay-fronts) | arrows on the player card, click a name tag | ↑ / ↓ |
| Players (scoreboard) | Players button | Tab |
| Name tags (the players near the camera) | menu (...) | N |
| Chat sounds (remembered in this browser) | More (...) > Chat sounds | |
| Battle map, Auto camera, battle markers (features/round-replay-highlights) | Map, Auto buttons; markers in the menu | M, 4, B |
| Replay log (debug) | Log button | L |
| Hide the HUD: the replay's chrome, the message log, the minimap, the counters | menu (...) | H |
| Fullscreen | button | |
| The frame on screen as the recording's cover (features/replay-feed) | menu (...), for its uploader or an admin | F |
| Open another recording | upload button, or drop the file anywhere (see "Opening a recording") | |
| Shortcuts | ? button | ? |
| Close a panel | click outside | Esc; with nothing open, Esc is the game's menu as before |

The play page's own keys do nothing in a replay unless they are listed
above: WASD never reaches the soldier or the free-fly camera, Caps Lock and
Enter never open the spawn screen, M no map, F1..F8 no radio. The console
(`~`) still opens, and the Escape menu still comes up when no replay panel is
open, because that is how the game is left.

## Layout

```
+----------------------------------------------------------------+
| game message log (kills,               game minimap + tickets  |
|  flags, chat) - the page's own                                  |
|                                         [replay log, L: debug  |
|                                          panel under the map]  |
|                                                                 |
|                      (the action)                               |
|                                                                 |
|               [ < flag  Name   Sherman - driver  hp  > ]        |
| ==x=====|===x=====*==========|========x===================     |
| > << >> |< >|  2:33 / 4:39  round 2:28    [orbit|1P|free] 1x  Players Log ? [] |
+----------------------------------------------------------------+
```

- Top left and top right stay the game's: the message log where the game
  puts it, the minimap and ticket plate where the game puts them.
- Bottom: the replay bar, the timeline across its full width and one row of
  controls under it. It fades while playing and idle.
- Bottom centre, just above the bar: the player card.
- On demand: the scoreboard (Tab) and the shortcuts (?) as centred overlays,
  the replay log (L) docked on the right under the minimap.
- The site's nav bar goes, as it does in a match: the replay owns the screen.

The chrome takes its look from the game's own screens (the spawn screen and
the scoreboard): translucent dark plates, khaki heading strips, olive-edged
buttons with upper-case labels, and the message log's team colours (Axis
red, Allies blue).

## Left out, and why

- **An auto-director or kill cam** (the camera cutting to the action on its
  own): it needs a model of what is interesting; the chapters and the
  scoreboard get you there by hand. (Since built: the Auto camera,
  features/round-replay-highlights.)
- **A heading-locked chase camera for vehicles**: the orbit stays level and
  world-aligned so it never swings on its own; first person is the view
  locked to the vehicle.
- **The level's flags following the recording**: the page's own flags and
  minimap bar still show the round's opening ownership; the captures are in
  the message log and on the timeline. Driving the page's capture machinery
  from a recording is its own piece of work.
- **Scores**: the scoreboard shows kills and deaths, which the recording has;
  a score needs the game's score rules.
- **The game's own canvas scoreboard reused for Tab**: its rows are painted,
  not clickable. The DOM scoreboard copies its layout and colours instead.
- **Thumbnails for stretches not yet played**: that would take a re-render
  per thumbnail.
- **Reverse playback**: seeking is cheap; stepping back with ← does the job.

## What was built

### Files

| File | What it is |
|---|---|
| `viewer/replay-camera.js` | `ReplayCamera`: the orbit, first person and free camera, `focusLife`, and the death cam (`deathAt`, `killerToFollow`). |
| `viewer/replay-chapters.js` | Pure: the chapters, the kill lines (a v3 file's missing weapons filled from the server log), each player's state and tally at a time, the roster, the message-log events, next and previous chapter. |
| `viewer/replay-feed.js` | `ReplayFeed`: writes the recording into the page's message log as playback crosses it, rebuilds it after a seek, and raises the hit wash. |
| `viewer/replay-timeline.js` | `ReplayTimeline`: the scrubber, the marks, the tooltip, the grabbed frames. |
| `viewer/replay-ui.js` | `ReplayUi`: the bar, the player card, the scoreboard, the name tags, the replay log, the shortcuts, the input layer and the key map. |
| `viewer/replay.js` | Wires them: `follow`, `feedRate`, `afterRender`, `tagTargets`, the first-person body hiding; the controller's `afterRender`, `feedRate`, `active`. |
| `viewer/replay-recording.js` | Additive: `rec.kills`, `rec.captures`, `rec.controlPoints`, `rec.roundStarted`, `player.leftT`; the flag rows now fire on a capture. |
| `viewer/replay-server-log.js` | Additive: each server row carries `pid`, `victim`, `weapon`, `vehicle`, `scoreType`, `winner`. |
| `viewer/comms.js` | Additive: `setRadioShown`, `chatLine`, `lexicon`, and `onCapture`'s optional list of points. |
| `viewer/map.html` | The replay's context (the message log, the flag sprites, the hit wash, the keyboard owners, the pointer release), the post-render hook, the message log's clock, the gamepad gate, the nav bar hidden for `?replay=`. |

### Decisions made on the way

- **The in-game feed is `comms.js`.** `hud-feed.js` is the HUD painter and
  its sprite pack; the kill, flag and chat log a player sees is `comms.js`
  over `chat-log.js`. The replay writes into that one (`onKill`,
  `onCapture`, `chatLine`), so the lines are the game's own: the lexicon's
  weapon names (`[Bar 1918]`, `[Panzerschreck]`), the flags, the team
  colours, the five-second expiry per section, the centre message when the
  followed player dies. The flag sprites for the card and the scoreboard come
  from `hud-feed.js`'s pack.
- **Chat sounds** are on by default. More (...) > Chat sounds switches the
  crackle off or on for global and team chat in replays. The choice stays in
  this browser (`bf42-replay-chat-sounds`). If storage is blocked, it lasts
  for the current replay. The switch leaves the text and radio calls alone.
  During playback `ReplayFeed` calls `comms.playCrackle` once for each new
  player line (RADIO-12). Server notices, continuation fragments in older
  recordings and lines restored by seeking are silent.
- **The log runs on the recording's clock.** The page ticks it at
  `dt x feedRate()`: the replay's speed while it plays, nothing while it is
  paused or dragged, 1 with no replay open. A seek clears it and replays the
  last minute's lines with the timers stepped between them, so the log shows
  what it showed at that instant.
- **Captures were missed.** A point is taken through neutral (2, then 0 as
  the flag comes down, then 1), and the parser only noticed a direct 2-to-1
  change, which neither test recording has. Their captures now show: Landing
  Beach and South Base to Axis at 195.5 s and 236.5 s in
  `replay_20260927-075756`, Landing Beach to the Allies at 43.5 s in
  `replay_20260927-001120`.
- **The hit wash.** `rec.hitsTaken` (HitFromPosEvent 0x3C) exists only for
  the recording player. In his own first person each hit raises the HUD's own
  `HitFromDir` wash and arc (`soldier-hud.js` `triggerHitIndicator`), octant
  = sector + 1, alpha = strength / 255 held at 0.75. Which side sectors 1-3
  are is not confirmed: they are drawn clockwise from ahead (1 front-right, 2
  right), the HUD's own order. If the recorder's sectors turn out to count
  the other way, it is `(8 - sector) % 8 + 1` in `replay-feed.js`.
- **First person in a seat** is the seat's Camera node, the cockpit view's
  eye. For the root seat of a hull with a drive, the vehicle's own
  `<Template>.cockpit.glb` is grafted through its drive (`loadCockpit`, the
  flown vehicle's path) the first time anyone looks out of it, so a pilot's
  view is the SBD's own cockpit. Gunners look out of their seat on the
  outside model; their guns turn only in a v5 recording (v4's parts are not
  usable).
- **Name tags in first person** are his own side only, as the game's friend
  tags are; the orbit and the free camera tag everyone near.
- **The server log's rings on the level** are drawn only while the replay log
  is open: they are debug overlay, and the default view stays clean.
- **The page's input.** The replay's input layer sits over the 3D canvas, so
  the page's click-to-fly never sees a click; a click made while the level
  was still loading has its pointer lock released when the replay opens. The
  replay's keys are read on the window's capture phase and never reach the
  page's own handler. The gamepad is not polled during a replay (its buttons
  would open the spawn screen and the score board). The free camera asks for
  the pointer lock on its own layer while the right button is held, so the
  page's lock handler ignores it.
- **The site bar** goes from the loading screen on for a `?replay=` URL, as
  for a match; a recording dropped onto a flythrough takes it down when it
  opens.
- **Frames for the timeline** are grabbed with `createImageBitmap` on the
  WebGL canvas right after the frame renders (`map.html` `draw`), when
  playback passes a chapter (0.35 s after it) and once per storyboard slot
  (5 s, or duration / 120 for long rounds), 176 px wide. Nothing is
  re-rendered for them.
- **The camera is placed before the bodies are drawn** (the 2026-09-27
  report: the followed player vanished at some angles and came back as the
  orbit went round). The bots' renderer culls each body against the camera
  as it stands when it draws him. The replay drew its bodies first and placed
  the camera last, and before the replay ran at all the page's free camera
  had re-aimed it down -Z (`applyLook`; the effect listener's ear read
  baked it into the camera's matrices). Every body was culled from the half
  of the orbit facing +Z: 9 of 16 angles round skandia at 138 s in
  `replay_20260927-075756`. `ReplayPlayer.update` now places the camera
  after the hulls and before the soldiers, and `frameCameras` skips the free
  camera while a replay is open. The second change also turns the audio
  listener's facing with the view.

### Verification

- `tests/replay_harness.mjs` (`ReplayUxTests` in `tests/test_replay_models.py`):
  the kill lines and the team-kill merge, captures through neutral, the
  chapters and their words, next and previous, player states and tallies,
  the message log driven, rebuilt and washed (the page's log stood in), and
  the camera's three modes (distances, keys, wheel, the eye and lens, the
  free camera's travel, the dead player's first person), and the followed
  body drawn from all 16 angles of the orbit through `ReplayPlayer.update`
  and the bots' own cull (9 of 16 culled before the fix).
- Headless Chromium on both test recordings through `page.mouse` and
  `page.keyboard`: Caps Lock, Enter and M open nothing; Tab opens the
  replay's board and not the page's; Escape closes a panel, then opens the
  game menu; a drag orbits without a pointer lock; the timeline seeks on a
  click and scrubs on a drag; its tooltip shows a grabbed frame (not black);
  `,` and `.` step chapters; `=` and `-` step speed; the chrome fades while
  playing idle and returns on a move; the hit wash fires in first person at
  275.2 s; the v3 recording's kill lines carry the server's weapons (the
  recording player's `[Defgun]` kills at 145.7 s); a 390 px wide view wraps
  the bar; and `map.html?map=wake` without a replay has none of this, with
  no errors.

In the Berlin replay (2026-12-13 check) the feed requested 39 sounds for
39 player lines. In Chromium the first line at 52:39.131 played the
published `voices/radiomess.mp3`. Switching chat sounds off kept the line
visible and silent across a reload. The replay model tests cover both
channels, server messages, seeking, older fragments and storage.

### Open

- The free camera's pointer lock while the right button is held is checked
  in code only: headless Chromium never grants a lock (the drag falls back to
  pointer deltas, which is what ran).
- The soldier's torso twist (`st`) is not applied to the first-person
  heading; only the recorded heading and the aim pitch (x 2.5) are.
- (Since done, `replay-round.js`: the level's flags, the minimap's markers
  and flag bar, and the game's ticket counter follow the recording; see
  `features/round-replay-fidelity`.)
- Touch (one finger orbits, two pinch) was laid out at phone width but not
  driven on a device. (Since done in headless Chromium's touch emulation, not
  yet on a device: see "Phones".)

## Opening a recording (2026-09-27)

The request: "a simple and intuitive way to upload recordings to replay them.
Right now you have to open the same map." A dropped recording used to play
only over the level already on screen, and said "open it with ?map=" for any
other; a `?replay=` URL needed the file under the served `replays/`.

- **REPLAY** on the front end's tab row (`play/index.html`, where a bare
  `map.html` sends you, and the in-level Escape menu: INTRO's plate, which
  the site otherwise leaves undrawn), **Open recording** in the site bar of
  a flythrough, the upload button on the replay bar, or files dropped
  anywhere on either page. The picker takes the recording and its `ev_*.xml`
  server log together. The CONTROLS screen keeps its own drop (a profile
  folder).
- The page reloads as
  `map.html?mod=<mod>&map=<level>&replay=local:replay_<stamp>`. From there it
  is the `?replay=` path unchanged: the recording's mod, level and game type
  (a co-op round loads the level's `SinglePlayer` layer), the game's loading
  screen, the briefing accepted on its own. Nothing leaves the machine.
- **Nothing is kept (2026-09-27).** Recordings run to tens of megabytes: you
  open one, watch the round, and it is gone. The file crosses the reload in
  the browser's own store (IndexedDB `bf42-mesh-replays`, keyed by file name),
  alone: opening one clears whatever was there. The page that plays it reads
  it and deletes it in the same transaction, then holds it in memory for as
  long as the round is watched. Every other page clears what a reload that
  never finished left behind. A refresh, or the back and forward buttons,
  says the recording was only held for the page that opened it: open the
  file again.
- Before leaving the page it checks the file is a bf42plus recording (its
  first line is the `h` header, whatever the extension), that its mod has maps
  in this viewer (`serverInfo.mod`, now `rec.mod`), and that the level is
  extracted for that mod. Each refusal says which, on the panel, with Choose a
  file. A recording that names no level is recognised by its flags, or asks
  which it was (see "A recording that names no level").
- **The date.** The loading screen carries a line over the plate, `REPLAY ·
  27 SEP 2026, 14:09 · <server>`, and the replay bar `RECORDED 27 SEP 2026,
  14:09` after the clock (its tooltip the seconds, the server and the file).
  The time is the header's `start` as written: the recording PC's local clock,
  no zone. The tab reads `Kursk replay · 27 Sep 2026, 14:09`.
- A `local:` recording that is not held says so over the level (the URL names
  it), with the site bar back.
- **A nicety never stops the page.** The loading screen's line, the panel's
  error, the bar's date and Open button and the opener itself are extras: one
  that throws (a module the browser still holds from before a deploy was the
  2026-09-27 case, `overlay.note is not a function`) is a console warning.
  The highlights (features/round-replay-highlights) are the same: one that
  throws while opening is left out, one that throws in a frame is switched off
  rather than stop the frame drawing.

| File | What it is |
|---|---|
| `viewer/replay-open.js` | The store, the picker, the drop, the panel, the checks, the reload URL, the recording's summary and date, the bar's additions (`decorate`). |
| `viewer/replay.js` | `local:` reads, `recordingInfo` (one parse for the level, mode, mod, date and server), `ctx.opened(player)`; the stage's own drop is gone. |
| `viewer/replay-recording.js` | `rec.mod`, from the ServerInfoEvent (0x1A raw, `serverInfo` named). |
| `viewer/progress.js` | `note(text)`: the line over the loading plate, kept across loads. |
| `viewer/map.html`, `viewer/shell.css` | The button, the opener installed before the level loads, the loading screen's line. |
| `viewer/play/front-end.js`, `viewer/page-console.js`, `viewer/play/nav-strip.js` | REPLAY on the front end's and the Escape menu's tab rows (`label` draws the site's word on a slot's own plate), and the front end's drop. |

Verified: `tests/test_replay_open.py` (the date, the summary from v2, v3 and
named-event files, keys, the reload URL) and `tests/test_load_briefing_js.py`
(the note); in headless Chromium, the picker from a Wake flythrough to Kursk
(the splash line, the bar, the title, a reload), the bar's button with a
recording and its server log (aligned on 80 of 136 events), a drop, the four
refusals (not a recording, a lone server log, Anzio not extracted, a
DesertCombat recording), Escape closing the panel without the game menu, a
`local:` name the browser does not have, and the co-op layer. Since the
store holds nothing: a leftover cleared by a plain load, the store empty while
the opened round plays, a refresh saying so with the level still loading; a
`progress.js` without `note` served to the page (the Kursk replay loads, one
warning), and a highlights layer throwing every frame (switched off, the
replay plays on).

## A recording that names no level (2026-09-27)

The report: "replay_20260927-190946.ndjson does not say which level it was
recorded on", and once it was played on Tobruk by hand, every player was
`player 18` and the Shermans wore the wrong paint. The recorder had begun that
file 20 s after the join, so it has none of the join's events
(`features/round-replay-capture` §18, fixed in the recorder since bf42plus
`ea600c1`). What the viewer does with a file like it:

- **The level from its flags** (`replay-level.js`). Every recording has its
  `cp` records, each flag's template and position, and every extracted level
  has its flags in scene.json (`controlPoints`, and each game type's). The
  level with every recorded flag within 1 m, under the same template, is the
  one. Failing that, the level with the most is taken if it has three in four
  and no other level has as many. The search reads the recording's own mod's
  levels, then vanilla's and the packs' (a pack's copy of a vanilla level is
  read once). It skips a level smaller than where the flags stand, reads at
  most 72 scene files, and stops at the first full match. That file is
  Tobruk, in 0.3 s on this PC.
- **Otherwise it asks.** The panel lists every level the viewer has: the
  recording's mod first, then vanilla and the packs, then the rest, with the
  level on screen chosen. Play loads it; Close, Escape or another file drops
  the question. This replaces "plays on the level on screen".
- **Names.** The recorder's `roster` names everyone. A file without one names
  whoever talked: the chat box prints `Name: text`, or `Name [allies]: text`
  on the side channel (`speakerOf`). Everyone else a player record shows keeps
  his side, with no name and no bot flag. In that file, 9 of the 28 are named,
  the recording player among them.
- **The level's paint.** A replayed hull was `models/<Template>.glb` in the
  game's own textures. Tobruk's `textureManager.alternativePath Texture/Africa`
  paints its vehicles desert, so its Shermans came out olive. A hull now takes
  the level's variant where models.json lists one (a level archive's reskin:
  `Sherman.Kasserine_Pass.glb`). Over the rest it takes any colour texture the
  level's own bake read from somewhere other than `texture/` (`levelSkins`,
  `wearLevelSkin`): the bake's Sherman wears `texture/Africa/sherma_i`. The
  bake's textures are at the bake's resolution, about half the model's.

| File | What changed |
|---|---|
| `viewer/replay-level.js` | New: the flags of a recording and of a scene.json, and the search. |
| `viewer/replay-open.js` | The search, the level question (`askLevel`), maps.json read once a page. |
| `viewer/replay-recording.js` | `roster`, names from the chat, every player's side. |
| `viewer/replay-chapters.js`, `viewer/replay.js` | The roster's `local` first when choosing whom to follow; only a known human counts as the human. |
| `viewer/replay-assets.js`, `viewer/map.html` | The level's variant and paint (`ctx.levelRoot`). |

Verified: `tests/test_replay_open.py` (the search over three vanilla levels
and a pack, one flag moved, three moved, a tie, the budget, no flags; names
from the chat and from a roster; the paint and the variant files). In headless
Chromium on the real file: Open recording on Aberdeen, "Finding the level",
then Tobruk; the tab reads `Tobruk replay · 27 Sep 2026, 19:09`; the camera
follows the recording player, named by his own chat; all five replayed
Shermans wear `texture/Africa`. A copy with the flags taken out asks, with
Aberdeen chosen, and plays on Tobruk when that is picked.

## Waiting to spawn (2026-09-27)

The request: a replay opens on the recording player, who can take a while to
spawn (8.5 s on Midway's `replay_20260927-203459`, 48 s on Tobruk's), so count
his card down to it and mark it on the timeline.

- **A spawn** is the moment a player takes control of a new soldier
  (`spawnsOf`): the soldier is made as he takes it, or first seen while he
  still holds it, which is how a spawn beyond the recording's range shows.
  A soldier he was already in when the recording found him is no spawn it saw.
  On all four recordings the recording player's spawns are exactly his
  soldiers' lives.
- **The card**, while he is not in the round yet, on the spawn screen or dead,
  reads `spawns in 0:07` (`respawns in` after a death, beside who killed him).
  The chrome stays up through the wait and fades as usual once he is in.
- **The timeline** marks each of the recording player's spawns with a green
  arrow, named for the flag he spawned at when one stands within 200 m
  (`skandia spawned at Airfield`). A jump lands a second before it; `,` and
  `.` step onto them like any event, and with Shift they count as his own.
- **The camera.** His spectator camera sits wherever the game left it, and
  before a first spawn that is the world's origin: an empty grey corner of
  Midway. While he waits with no body of his to watch, the orbit is over where
  he will appear, framed as it will frame him there, so the spawn itself moves
  nothing. First person on a camera still at the origin is that orbit too.

| File | What changed |
|---|---|
| `viewer/replay-chapters.js` | `spawnsOf`, `nextSpawn`, the `spawn` chapter and its words. |
| `viewer/replay-timeline.js` | The spawn glyph and mark. |
| `viewer/replay-ui.js` | The card's countdown; the chrome held through the wait. |
| `viewer/replay-camera.js` | The orbit over a coming spawn; an unplaced camera is no view. |

Verified: `tests/test_replay_models.py` (`test_when_he_spawns`: his own, one
beyond range, two that were no spawn; the countdown's target; the chapters,
their words and marks; the camera through the wait). In headless Chromium on
Midway: the card reads `spawns in 0:07` at load, over the Airfield spot where
he appears at 0:00; ten green marks; `killed by Kerem [Panzerschreck]` then
`respawns in 0:07` at 90 s.

## Deaths: the death cam and the killer (2026-10-06)

The report: following a player who dies "snaps you to a random spot". Once his
body was cleared (about 10 s), or straight away after a death in a vehicle,
the orbit went to his next spawn, read off that soldier's first sample. After
a vehicle that sample can be anywhere: 1.2 km from the fight at 120 s of
Bocage's `replay_20260928-133433`. The request: go to his killer, and where
there is none, put a death cam over where he died, as solo play does.

- **The death cam** (`deathAt`, `deathTarget`) holds from his death until he
  is back on foot or in a seat he took since. It is framed as the page's own
  (`local-player.js` `DEATH_CAM`, `soldier-view.js` `corpseCam`). On foot, the
  camera is 4.2 m back and 1.8 m over his drawn pelvis, on the far side from
  where his killer stood, so the killer is beyond the body in the frame. With
  no killer it is behind the way he fell. A drawn body falls up to 3 m from
  his recorded place, so the camera follows the corpse, then holds where it
  came to rest once the corpse is cleared. Killed in a hull, the camera looks
  straight down on the hull from 30 m (7.5 x its radius for a bigger one),
  nose to the top of the frame. A drag or the wheel still moves the shot. The
  orbit's own tilt and zoom come back after it, behind whoever it is on. First
  person shows the death cam too: the recording player's own camera flies to
  wherever his spawn screen points once he dies.
- **The killer**: a player followed by hand stays followed through his
  death; the death cam holds on him until he is back. Only the Auto camera
  goes on to his killer once its death beat (`DEATH_HOLD`, 2.8 s) has run.
  (From 2026-10-06 to 2026-11-27 a hand-picked player was handed on to his
  killer too, `killerToFollow`; players reported it as the camera switching
  without being told to, so Auto is the opt-in for it.)
- **The wheel**: in the orbit on a man or his seat, one more step in once the
  zoom is at its closest (1.5 m off a soldier) goes through his eyes, and
  `First person` flashes. Wheeling out comes back, as before. On a death
  there are no eyes, so the zoom only stops.

On the four staged rounds no death goes to a spawn any more. 71 to 81% of
deaths hand on to the killer; the rest have no killer or a dead one.
Two readings of a player's state needed care. A man whose new seat the
recording cannot place yet reads dead for a tenth of a second (pid 28 at
147.4 s, Bocage). One the recording only ever saw in a seat reads `spawning`
once he dies, his free camera an id it never made (pid 19 at 7 s of
`replay_20260928-214112`). So `deathAt` ends a death only when he holds a
living soldier, or something known that he took after it and that is not a
camera.

| File | What changed |
|---|---|
| `viewer/replay-camera.js` | `deathAt`, `killerToFollow`, the death target and its framing; the wheel into first person. |
| `viewer/replay.js` | `followKiller`, each frame before the camera. |
| `viewer/replay-bodies.js`, `viewer/bot-visuals.js` | `pelvisOf`, `corpseOf`: the drawn body the death cam centres on. |
| `viewer/replay-director.js` | `DEATH_HOLD` exported. |
| `viewer/replay-ui.js` | The wheel's flash and the shortcut's words. |

Verified: `tests/test_replay_models.py` (`test_the_death_cam_and_the_killer`
covers the framing, the hold past the corpse, the respawn, the hand-off and
when it does not happen, the wreck shot, and the wheel both ways;
`test_when_he_spawns` now expects the death cam where the spawn's place was).
In headless Chromium on Bocage: skandia shot at 224.2 s gets the death cam
over his body with SoldierHEad's windmill beyond it, then `Killer:
SoldierHEad` at 227.0. pid 5's killer-less death at 210 holds until his spawn
at 221. pid 26's Kubelwagen death is straight down from 30 m. In first person
through skandia's death at 319, the view is the death cam, then his killer's
eyes. Wheeling in on a man in the orbit goes to first person on the step
after the closest zoom.

## Phones (2026-09-28)

The report: on a phone the bar's controls are not all there, even with the
phone on its side, so first person and the free camera cannot be reached;
there is no way to go fullscreen or to put the controls away ("maybe a tap to
slide up the control bar").

What was wrong:

- **The bar could not fold.** It was one row that only wrapped under 720 px.
  At 844×390 (a phone on its side) the camera group, a flex item with
  `overflow: hidden`, shrank to its first two buttons: Free and Auto were cut
  off, and "Map" ran into "Players". A 1024 px desktop window lost Auto the
  same way. Under 720 px the row wrapped, but fullscreen was hidden there, and
  every button was 28 px tall.
- **The card was half the view wide at most.** Anchored at `left: 50%`, its
  width was capped at the half of the view to the right of that, so a phone cut
  the countdown to "spawns in 0".
- **Touch had no way to hide or summon the chrome** but the idle fade, and
  nothing hid it while paused. The free camera looked round on a finger but
  moved only on W A S D. N, B and H had no button.

What it does now:

- **The bar folds to its own width** (container queries on `.rp-bar`): the
  recording's date goes first, then the labels, then Log and Open (into the
  menu), the round clock, the 5 s steps, and at last the view's controls take a
  second row. Controls keep their size; the date takes the room left over; a
  control that still does not fit wraps rather than going off the edge. On a
  touch screen the targets are 38 to 46 px.

  | View | Bar |
  |---|---|
  | 1280 and up (mouse) | one row, everything, labelled |
  | 932×430, 844×390 | one row: transport, clock, speed, the four cameras, Map, Players, menu, fullscreen |
  | 667×375 | the same without the 5 s steps |
  | 390×844, 360×740 | two rows: playback over the cameras and the panels |

- **The menu (...)**: Name tags (N), Battle markers (B), Hide the HUD
  (H), and the Replay log and Open a recording once the bar has folded them
  away; the recording's date heads it once the bar has dropped it.
- **A tap on the view** (a finger lifted within 350 ms, having moved under
  10 px) slides the bar and the card away, or back, paused or playing. A drag
  orbits and leaves the chrome as it is. A tap that closes a menu or a panel
  does nothing more. Playing untouched, the chrome goes after 4 s on a touch
  screen (2.8 s with a mouse). Out of the hidden HUD, a tap brings
  everything back.
- **Fullscreen is always on the bar.** The page goes fullscreen, not the
  stage, so Open recording's panel still shows over it, and a phone (its
  shorter side under 600 px) turns to landscape (`screen.orientation.lock`).
  Safari on an iPhone has no fullscreen for anything but a video: there the
  button hides the HUD instead, and a tap brings it back.
- **The free camera on a touch screen**: a finger down on the left 40% of the
  view is a thumbstick, its ring where the thumb went down, full speed at
  48 px. The speed is the square of the push, 60 m/s at full (twice the keys').
  Another finger looks; a pinch flies ahead or back, as the wheel does. A
  faint ring marks its place while the free camera is on.
- **The battle map** pinches, about the point between the fingers; a finger's
  tap has 10 px of slop, a click 4; its hint speaks of taps and pinches on a
  touch screen. On a phone on its side the map keeps its list beside it, and
  the map and the scoreboard start at the top of the view.
- With a mouse nothing moved: a move brings the chrome back, a click on the
  view never hides it, the keys are the same.

| Touch | Does |
|---|---|
| tap the view | chrome away / back |
| drag | orbit; first person: look round; free: look |
| pinch | orbit: zoom; free: fly ahead / back |
| left thumb (free camera) | fly |
| ... | name tags, battle markers, hide the HUD |

| File | What changed |
|---|---|
| `viewer/replay-ui.js` | The folding bar, the menu, the tap, the thumbstick, fullscreen and its fallback, touch sizes, the card's width. |
| `viewer/replay-camera.js` | `stick` (the thumbstick's push), a free camera's pinch. |
| `viewer/replay-highlights.js` | `toggleMarkers`; the Auto caption, the reel and a phone's ticker clear the card at its measured height; the battle map on a phone on its side; touch sizes. |
| `viewer/replay-battlemap.js` | The pinch, the finger's slop, the hint. |
| `viewer/replay-open.js` | The date and Open fold with the bar. |

Verified: `tests/test_replay_models.py` (the thumbstick: 60 m in a second
full ahead, 15 at half, 60 to the side; a pinch apart by e flies 24 m ahead).
Headless Chromium with touch emulation on the Midway round, input through
CDP's touch events, at 844×390, 932×430, 667×375, 390×844 and 360×740:
nothing cut off; a tap hides and brings back the chrome, paused and playing;
a drag orbits without it; a pinch zooms the orbit; the free camera's thumbstick
flies 82 m in 1.2 s; the menu's switches; the hidden interface and back;
fullscreen and landscape; a tap on the view closes the scoreboard and does no
more; the battle map pinches from 1x to 3x. With the fullscreen flags forced
off (an iPhone), the button hides the interface and a tap brings it back. At
1024, 1280, 1440 and 1920 with the mouse and keys: the fade and the return, a
click, H, N, Escape, F.

Open: not yet on a device. Safari on iOS in particular (the fallback, the
container queries, `touch-action`) was emulated, not driven.

## A phone watches a video (2026-11-14)

The report, on a Samsung phone: the timeline drew the whole round, so its
marks ran together; tapping a kill on it brought up a box that closed
before anything in it could be tapped. The owner's direction: a phone is
for watching a round like a video, not for recording and cutting it, and
its controls can be very different from the desktop's, simple, built round
playing and scrubbing through the action.

What was wrong:

- **A 30-minute round across 360 px.** 36 to 59 marks merged into one
  another, and a finger landed on whichever was nearest.
- **The tooltip could not be reached by a finger.** Lifting a finger fires
  `pointerleave`, which started the tooltip's 350 ms hide, so its Kill shot
  and Spotlight buttons were gone before a second tap. A tap on a mark
  jumped there straight away instead of showing what it was.
- **The creator's studio was on a phone** for anyone signed in with it,
  with its Kill shot, clip strip and panel.
- **The bar carried a desktop's controls**: the 5 s steps, the free
  camera's thumbstick, the replay log, Open a recording and Shot lines,
  and up to four highlight cards stacked over the view (two over the player
  card on a phone on its side).

What it does now (`ReplayUi.phone`, `replay-phone.js` `phoneViewer`: a
coarse pointer on a screen whose short side is under 600 px, `?phone=0/1`
wins, with or without `?replay`):

- **The timeline shows ten minutes round the playhead** (`WINDOW_SPAN`),
  following it, held at the round's ends. The marks, the track, the
  dogfights and the fronts' lanes lie on a strip as wide as the round at
  that scale, slid under the bar (`slideTo`, `ReplayLanes.slide`), so
  they are laid out once, not every frame. The window's two clocks sit
  under its ends, and under the timeline the whole round with the window
  on it: a finger there goes anywhere in the round. A round no longer than
  12 minutes is shown whole.
- **A finger on the timeline waits to see what it is.** A drag scrubs, the
  window held still under it so the finger's place is the time; a tap off
  the marks goes there; a tap on a mark (18 px of reach) opens what
  happened there and keeps it open, with Watch (from just before it) and
  Spotlight on a kill, until a choice or a touch anywhere else, which does
  nothing more.
- **A double tap on the view skips**, as in a video player: 10 s back on
  its left third, 10 s ahead on its right, 10 s more for each tap that
  follows, with the total shown. One tap still shows or hides the chrome
  (on the sides it waits 300 ms to be sure).
- **The bar**: previous surge, play, next surge, the clock, the speed; Orbit,
  First person, Auto; the battle map, the players, the menu, fullscreen.
  The 5 s steps, the free camera, the replay log, Open a recording and Shot
  lines are left off. The menu keeps name tags, battle markers, hide the
  HUD and quality.
- **No creator's studio** (`ReplayCreator.grant`), and so no Kill shot.
- **One highlight card at a time**, the newest; on its side, beside the
  player card instead of under it.

With a mouse or on a tablet nothing changed: checked at 1440x900, the strip
is the bar, the knob at the playhead's share, the hover tooltip as before.

| File | Change |
|---|---|
| `replay-timeline.js` | `WINDOW_SPAN`, `windowStart`, the strip and `slideTo`, the window's clocks, the whole-round overview, a finger's tap, drag and pinned tooltip (`touchDown`, `touchMove`, `touchUp`, `pinTip`), Watch. |
| `replay-lanes.js` | The lanes at the timeline's scale, slid with it; a canvas no wider than 8,192 device pixels. |
| `replay-ui.js` | `phone`, `rp-phone`, `phoneTap` (the double tap), the overview in the bar, the phone's CSS; `closeFloating` closes a pinned tooltip. |
| `replay-phone.js` | `phoneViewer`. |
| `replay-creator.js` | No grant on a phone. |
| `replay-highlights.js` | The lanes' windowed CSS; the ticker's width on a phone on its side. |

Checked headless (Chromium, touch, 390x844 and 844x390, the 30-minute
Liberation of Caen round): a tap on a mark opens it and it is still open
850 ms later; Watch goes to just before the mark (909 s to 678 s) and
closes it; a drag across 30 % of the bar scrubs 3 minutes; a tap on the
overview at a tenth goes to 3:01; double taps skip +10, +20 and -10 s; a
tap in the middle hides the chrome; no creator button. `test_replay_phone.py`:
the window at the round's start, middle and end and a short round whole;
who is a phone's viewer.

Open: not yet on a device; Firefox on Android in particular was emulated
in Chromium.

## No HUD, and F for the cover (2026-09-29)

The request: H as a no-HUD key that takes the chat and the minimap away too,
and F to make the scene on screen the recording's cover.

- **H hid only the replay's own chrome.** The message log (`#comms-canvas`),
  the HUD painter's canvas (the ticket plate, the gauges, the hit wash) and
  the minimap belong to the page, outside the replay's root, and stayed up.
  `setBare` now also sets `replay-bare` on the page's root, and the replay's
  style hides those layers, and the flythrough's debug panel, with
  `visibility`: the painters keep their size and their pixels and come back
  as they were. The lens flare stays; it is part of the picture. The server
  log's rings on the level follow the replay log, and go with it.
- **A panel asked for brings the HUD back.** Tab, ?, L, M and T opened their
  panels inside the hidden HUD, where nothing showed; now the HUD comes back
  with that panel up. Escape goes through `setBare`, so the page's layers
  come back with the replay's.
- **F is the cover's key.** A shared recording's uploader or an admin sets
  it there and then (the test More > Use this frame as the cover already
  had; the item now shows F); on a recording opened from disk F picks the
  frame Share sends. Anywhere else F says why not: "Only its uploader or an
  admin can set the cover" on a shared recording, until the feed says this
  viewer may, and "Covers are for recordings in the REPLAY feed" on a plain
  link. A cover is the 3D canvas alone, so it never carries the HUD.
- **Fullscreen has no key.** The first cut kept F for fullscreen wherever no
  cover could be set; the owner: the bar's button is enough, use F for the
  frame. The shortcuts list reads F as the cover.

| File | What changed |
|---|---|
| `viewer/replay-ui.js` | `replay-bare` and its style; a panel's key brings the HUD back; `useFrameKey`; the words. |
| `viewer/replay-social.js` | `takeCover` on F and the menu; the frame F picked goes to Share. |
| `viewer/replay-battlemap.js` | The map brings the HUD back. |

Verified in headless Chromium on the Midway round at 1280x720: H leaves the 3D
view and its notice alone on screen, the message log, the HUD canvas and the
minimap hidden with their pixels intact, and Shift+H brings all of it back;
so does Escape, and Tab, M, L and T bring it back with their panel up; under H
an open log reads shut to the level's rings. Against a stubbed feed API: as the
uploader, F and Shift+F each PUT a 640x360 JPEG of the view with no HUD in it
and the notice reads Cover set; as a viewer, F sends nothing; from disk, F
reads Cover chosen and the Share dialog shows that frame. On a phone without
page fullscreen (844x390, touch), the fullscreen button hides the whole HUD
and a tap brings it back.

## The game's outside views (2026-11-01)

Entry 8 of [replay-feature-sweep-2026-11-01](../replay-feature-sweep-2026-11-01/README.md).
Retail gives every seat four views (ledger CVM-1): inside, chase, front chase
and fly-by, on F9 to F12. The replay had its own orbit, first person and
free camera, and nothing of the game's outside views.

### What it does

`replay-camera.js` has three more modes, `chase`, `front` and `flyby`, on
F10, F11 and F12. F9 is first person (`pov`), and pressed again in an
aircraft it is the nose cam, as 2 already was. The bar's 1-4 and C cycle are
unchanged; a game view lights none of the bar's mode buttons (the studio
has a Game view button since 2026-11-01).

- **In a seat** the view is `vehicle-camera.js`'s `VehicleCamera` over the
  recorded hull as drawn that frame, with the seat's own Camera node as its
  eye (`seatOf`, the same node first person looks out of). The subject is a
  stand-in carrying the hull root's pose and the recording's velocity
  (`replay-kinematics.js` `motionAt`).
- **The chase and front chase are the engine's law** (CVM-2, `outsideLaw`):
  the eye at the seat Camera plus `rel`, `rel` eased by `1 - exp(-2 dt)`
  toward `(-/+fwd + 0.3 up) * 1.2 R` of the hull's root axes, less (chase) or
  plus (front) 0.6 s of its velocity, at least 1 m over the ground or the
  sea, looking at the Camera with world up. `R` is the root's bounding radius
  as `chase-camera.js` `boundingRadius` walks it (`hullChaseRadius`): 6.02 m
  for the Tiger, 12.44 m for the Mustang. Every seat takes this law, as
  `?chase=engine` does on the play page. The play page still gives a seat
  whose Camera rides no turret its older viewer framing (`chaseLawFor`); the
  replay does not, because the binary has one law.
- **The fly-by is the engine's mode 14** since 2026-11-01 (CVM-5, below):
  until then it was the page's composed tripod (`VehicleCamera.plant`).
- **`rel` is carried from what was on screen.** Into an outside view from
  the orbit, first person or a clip's camera, the view starts at the last
  output and eases out, which is the engine's swoop out of the cockpit
  (it stores `rel` from its last matrix in every mode). A seek settles it at
  rest at once (`outsideStep`: a jump of the clock over 0.25 s).
- **It runs on the round's clock**, not the wall clock: paused, it holds
  still; in slow motion it eases slowly, as the game's camera runs on game
  time.
- **A seat's `CVM*` words gate each view** (`seatOutsideModes`, from the
  Camera node's `extras.cameraView.cvm` through `seat-view.js`
  `seatViewModes`). An F key for a view the seat does not allow is refused
  with a notice ("Chase: not from this seat") and the view stays as it was.
  A mode the seat refuses but the camera is already in (a mode carried from
  another seat, a kept clip) shows the seat's inside view, which is
  `Camera::setViewMode`'s own fallback to mode 3. Vanilla refuses nothing;
  FinnWars locks 67 cameras.
- **On foot** every outside mode is the soldier's chase
  ([soldier-third-person-camera](../soldier-third-person-camera/README.md)):
  CVM-2's offset at the page's `FOOT_CHASE_RADIUS` 2.5 m, 0.5 m over his
  right shoulder, anchored on his eye where first person stands, pulled in
  front of a wall (the guns' collider), and looking at the point his
  recorded aim first meets (`aimDistance`), so the frame's centre is where
  he aimed. F11 and F12 are refused on foot ("not on foot"), as the page
  refuses them. His body is drawn.
- The outside views use the render view's 1 rad lens (57.3 degrees, VIEW-8)
  with a 0.2 m near plane; the creator's lens hook applies to them, as it
  does to the orbit. No first-person HUD is drawn over them, and the hull's
  interior is not grafted.
- Drags and the wheel do nothing in an outside view: the engine's chase
  looks at the seat Camera and takes no mouse, and the fly-by is a tripod.

### Files

| file | change |
|---|---|
| `viewer/replay-camera.js` | `CAMERA_MODES` gains the three; `cameraKey` (F9-F12), `outsideModesAt`, `seatOf`, `placeOutsideOrInside`, `placeOutside`, `outsideRig`, `outsideLaw`, `placeFootChase`, `lifeVelocity`; `hullChaseRadius`, `seatOutsideModes`; `outsideShot` for probes |
| `viewer/replay-ui.js` | F9-F12 in the key map (`cameraKey`), the notices, a line in the shortcuts |
| `tests/replay_outside_views_harness.mjs`, `tests/test_replay_outside_views.py` | the views under node over a parsed recording: the CVM-2 rest positions, the swoop, a seek, the fly-by, a seat with `CVMChase 0`, the foot chase, F11 and F12 refused on foot, the creator's cameras |

### Verified

Node (`python3 -m unittest test_replay_outside_views`, 8 tests): a tank at
5 m/s with `R` 3.5 m rests at `rel = (0, 1.26, 7.2)` in the chase, `1.2 R +
0.6 v` behind, looking at its Camera to 0.000 degrees; the front chase after
a seek rests at `(0, 1.26, -7.2)`; the first chase frame is 8.1 m from the
Camera where the orbit was 8.0 m (the swoop); the fly-by stands 114 m off
looking at the hull; a seat with `CVMChase 0` offers `[front, flyby]`,
refuses F10 and shows its inside view when put in the chase; on foot the
chase is anchored on first person's eye and settles at `(0.5, 0.9, 3.0)`
looking at the aim point 300 m out.

Headless Chromium on Bocage (`replay_20260928-133433`, served from this
worktree), through the real keydown:

| subject | view | camera to the seat Camera | off its axis | notes |
|---|---|---|---|---|
| Tiger, pid 8, 40-66 s | chase | 13.3 m | 0.00 deg | 1.2 R is 7.2 m; the rest is the 0.6 s lag of a tank on the move |
| | front | 14.6 m | 0.00 deg | ahead, looking back at the gun |
| | fly-by | 92 m | 0.00 deg to the hull | tripod beside the road |
| | F9 | 0 | | first person, his body hidden, the seat's lens |
| | `CVMChase 0` set on the node | F10 refused, mode unchanged; the chase mode shows the inside view; F11 to the front chase works; the words put back, F10 works |
| Mustang, pid 25, 100-119 s | chase | 52 m | 0.00 deg | R 12.4 m: 15 m plus 0.6 s at about 60 m/s |
| | front | 48 m | 0.00 deg | |
| | fly-by | 164 m | 0.00 deg to the hull | |
| | F9, F9 | | | cockpit, then the nose cam |
| skandia, pid 3, 203-215 s | chase | 2.2 m off his eye at 205 s, 5.6 m running | | over the right shoulder, the BAR in frame, looking at his aim point 49 m out |
| | F11, F12 | refused, the chase kept | | |
| | 2, 3 | first person (his zoom lens), the free camera as before | | |

No camera faults in any step. Screenshots of each step were looked at: the
chase and front chase frame the Tiger centred on its turret, the fly-by
watches the Mustang cross the sky, the soldier's chase shows him from behind
his right shoulder.

### Open

- The recording's `gameRules` carries `extViews` (`game.serverExternalViews`)
  and `replay-recording.js` does not keep it yet. `seatOutsideModes` reads
  `rec.extViews` and treats it as on until that line is added (one line
  beside `noseCam`).
- ~~The engine's chase at aircraft speed hangs 50-70 m behind (the 0.6 s
  lag). That is CVM-2 as read; the play page's aircraft keep the older
  17 m framing, so the two differ for planes until the page adopts the law.~~
  The page adopted it on 2026-11-01 (CVM-6, below).

## The fly-by, the aircraft chase and the camera after a wreck (2026-11-01)

Three readings of `bf1942_lnxded.static`, each checked against the client
where the constants could be found, and what each changed.

### The fly-by is one tripod (ledger CVM-5)

Mode 14 plants a tripod when the view is entered, at the seat Camera plus
`(hull forward * 1.2 R + 0.3 * velocity) * 3.2` (0.4 times `Camera+0x198`,
which both constructors set to 8.0 and nothing changes), at least 1 m over
the terrain, and keeps it: a second is written only after `8 * 60` = 480 s
in the mode, so in practice the tripod stands for as long as the view is
held, and leaving the mode and coming back plants again. The eye looks at
the seat Camera with world up, 0.5 m over the terrain at least. There is no
side offset, no alternation and no replant when the hull is far: the page's
composed fly-by (`VehicleCamera.plant`, 3.2 s ahead, 38-64 m aside,
replanting at 300 m) was ours.

- `chase-camera.js` `flybyPlant` and `flybyStep` are the law; the replay's
  `outsideLaw` runs it for every seat (`flybyLaw`, `outsideShot.flyby` for
  probes), on the round's clock: a seek plants afresh.
- The play page runs it for every seat on the engine law (`seat-camera.js`
  `flybyLaw`): turret seats, ships and, now, aircraft. A seat on the old
  framing (a car's driver, `chaseLawFor`) keeps the page's tripod, as it
  keeps the page's chase.
- `rel` is carried from the tripod, so F10 after F12 eases in from it, as
  the engine's does.

### An aircraft's chase is the law (ledger CVM-6)

`getTransformation` has no branch by vehicle kind: the chase reads the
root's bounding radius, its matrix and its world velocity, whatever it is,
and no vanilla aircraft writes a `CVM*` word (the only ones in the three
packs are `SoldierCamera`'s and `CVMExternTrace 1` on the artillery and the
ships). So the 50-70 m chase behind a plane at cruise is retail.
`chaseLawFor(option, ridesTurret, floats, flies)` now gives `rootKind 'air'`
the law on the play page; `?chase=legacy` still shows the old 17 m framing.

### The camera after a wreck (ledger CAM-4, sweep entry 16)

When a hull whose template sets `cameraDelayTime` dies with a player in it,
the server puts him out and parks his soldier's camera `cameraDelayDistance`
behind the hull along its heading for that long (view mode 17, back to
first person after). Vanilla's one such template is Secret Weapons'
WasserfallRocket (5 s, 15 m). The exporter writes both words into
`extras.physics`; `replay-camera.js` `tempCameraAt` finds a hull the
followed man left within a second of its end and holds `placeTempCamera`'s
view in first person and the game's outside views (not the orbit or the
free camera, which are the viewer's). Not drawn: the look point's 0.1 a
frame ease and the early end on input channel 9 or 10.

### Verified

- Node: `test_chase_camera` (24, three new: the constants, the plant, the
  480 s hold, aircraft on the law), `test_replay_outside_views` (9: the
  tank's fly-by plants `-(1.2 R + 0.3 v) 3.2` = 18.24 m ahead on the first
  frame and does not move while the tank drives past; a synthetic rocket
  ride, cameraDelay 5 s / 15 m, destroyed at 6 s 416 m out, holds the camera
  at 401 m looking along the rocket until 11 s, then his eyes; the orbit
  never takes it). The whole replay set (585) passes.
- Headless Chromium, the replay (Bocage, `replay_20260928-133433`, this
  worktree's server): the Tiger's fly-by stood 25.7 m ahead and moved 0 mm in
  5 s while the tank drove to 11 m of it; the Mustang (pid 25, R 12.4 m) at
  66.7 m/s planted 111.7 m ahead, matching the law to 0 m, held 240 frames,
  the plane passing 34 m from it and receding to 360 m.
- Headless Chromium, the play page (El Alamein, a Spitfire put in level
  flight): the chase on the law at 52 m/s sat 46 m behind (the law's rest is
  43 m; the plane was slowing), against 18 m under `?chase=legacy`; F12
  planted 77 m ahead and held through the pass (camera moved 0 m in 4 s);
  F10 after it started 96 m out, from the tripod. Screenshots looked at: the
  plane centred in both views.

## Opening a replay indoors (2026-12-16)

On Arnhem recording `93kmkqhqzc`, the map finished loading while the replay
was still fetching models. The viewer showed an empty room with the clock
running from zero. Once the downloads finished it jumped to 63.241 s, still
in that room. The followed player first appears at 66.721 s.

The level loading screen now shows replay progress and keeps its existing
timeout and Escape action. The viewer draws the opening frame underneath
while the clock waits. Client recordings open on the recorder's first
controlled soldier position in the played round. On Caen `c8z2nt8m7u`,
play starts at 25.362 s and the recorder first appears at 47.596 s.
An opening vehicle stays in view. Server recordings keep the three-second
lead-in after a wait of more than a minute unless the followed soldier
spawns in the opening three seconds. A link's `t` still takes precedence. The loader
prioritises the opening players' current poses and worn kit parts, starting
with the followed player.

In the on-foot orbit, a wall between the player and the requested camera
position pulls the camera in. In tight spaces it also rises as far as the
ceiling permits. It eases back to the selected zoom once clear.

Checked with `test_replay_played_round`, `test_replay_body_warm` and
`test_replay_outside_views`. In Chromium with the published Arnhem recording,
the soldier was visible on opening and the camera followed him outside.
At 2:55, 4:00 and 16:28 the orbit showed the player where a wall previously
filled the centre of the frame.

## Switching players (2026-12-16)

A control change can reach the recording before the next seat snapshot.
The camera now uses the snapshot only for the object it names. Otherwise
it could stay on a spectator camera or a vehicle the player had left while
the minimap already showed the soldier on foot.

At 76.721 s on Arnhem, 10 of the 27 players in the list had a current
position. The arrows now cycle through players with a position recorded
since they came into view, checking the current fight first. A stationary
vehicle can have just its initial position. When nobody else is visible
the selection stays put. The scoreboard still lets viewers choose anyone.

