# Round replay: performance

The 2026-09-29 request: the replay stutters and lags on the owner's laptop,
and it reads the whole recording to put the battle marks on the scrubber.
Should uploads be post-processed on the server into a highlights file, or
the replay's own overheads cut?

## Status

Done (2026-09-29), in two passes; phones on 2026-11-13 ("Phones" below);
a phone's sound and a full server's frame on 2026-11-14 ("A phone at a
full server" below); a phone's memory on 2026-12-05 and 2026-12-06 ("A
phone's memory" below).
The 2026-09-29 passes: the overheads first, then what the first
pass left open (the samples' memory, the hulls built before the round shows,
the drag). The overheads were the replay's own. Nothing server-side.

## Measured

The 45-minute public Bocage round `replay_20260928-161948`: 47 MB (11.6 MB
gzipped, as the API serves it), 8,290 lives, 562 hulls, 1,225 kits and
rounds, 495,154 position samples, 36 players. Headless Chromium on ANGLE
Vulkan on the owner's laptop, `tests/perf/replayperf.cjs`, the unmodified
main and this change served side by side.

| | Before | First pass | Second pass |
|---|---|---|---|
| Ready to watch | 10.3 s, then 4.3 s frozen on the first frame | 4.2 s | 3.6 s |
| Times the file is parsed | 2 | 1 | 1 |
| Memory of the parsed round | 178 MB | 178 MB | 85 MB (48 MB of heap, 37 MB of typed arrays) |
| Playback at 1x, 30 s | 33 ms a frame (30 fps), 39% of frames over 33 ms | 17 ms (58 fps), 0.3% over 33 ms | the same |
| The replay's share of a frame | 9-12 ms | 3-3.5 ms | 2.9 ms |
| Made again on the GPU after a seek | ~150 textures, ~700 buffers, a program linked | the bodies' bone textures | the same |
| A drag along the timeline | 25 ms a frame, 60 frames over 50 ms | 22 ms, 8-13 over 50 ms | 17 ms (59 fps), none over 50 ms |

Under node, the same round: who stands apart (`standoutsOf`) 6,981 to
206 ms, the highlights model 934 to 164 ms, the parse 984 to about 550 ms,
where every player is (`whereIs` for 36) 2.5 to 0.1 ms.

## What it was

1. **Every question about a life walked all of them.** `lifeAt` and `rootOf`
   scanned the 8,290 lives on every call, and they sit under `whereIs`,
   `playerStatusAt`, `crewOf` (each hull, each frame), each soldier's
   `place`, and the parse's own last passes.
2. **Every hull life of the round stayed in the scene.** 562 hulls of 63,650
   nodes, most of them gone at any moment. Three r169 recomposes every node's
   matrix each frame whether it is drawn or not: half the page's frame.
3. **The standouts were read in one piece, in a frame.** The first frame after
   the round was ready took 4.3 s.
4. **The file was parsed twice**, once to learn its level before the level
   loaded and again to play it.
5. **The battles re-scanned the round's activity at every step**: 12,000
   events at each of 5,464 half-second clusterings.
6. **A body's dispose freed what every other body was drawing with.**
   `skeletonClone` shares the cached pose's geometry, and the page's shading
   gives each body new materials over the cache's textures. Freeing both, and
   the last material of the skinned program, made the frames after a seek
   upload them all again and link the program. In play, each corpse did the
   same when it expired.
7. **A drag along the timeline rebuilt every body at every step**, and then,
   once that was fixed, every body whose life or held item differed at the
   step's instant, replayed every death crossed (cry, fall, corpse) and fired
   the last 0.6 s of rounds again, reports and all.
8. **Per frame:** every recorded round walked (19,744), dead hulls updated
   only to be hidden again, and the stage's size read after the frame's own DOM
   writes, a forced layout.
9. **Every sample was an object.** 495,154 of them as `{ t, p: [3], q: [4] }`,
   216 bytes each: 107 MB of the 178 MB the parsed round took, and the moving
   parts' 175,714 `{ t, q }` another 25 MB.
10. **All 562 hulls were built before the round showed**: a 0.4 s long task,
    for hulls most of which the viewer never reaches.

## What changed

| File | Change |
|---|---|
| `replay-recording.js` | Lives indexed by id and soldiers by player (`soldierLivesOf`), built on first use and again when lives are added; `rootOf` steps down the twelve ids below a seat; `hpAt` by halves. Every answer is the walk's, including a damaged file's ids that are not whole numbers. |
| `replay-chapters.js` | `playerStatusAt` asks the index, and finds a man's last death by halves in his own lines. |
| `replay-battles.js` | Clustering looks at the window's run of the activity only; `standoutSteps` reads who stands apart a few seconds at a time (`standoutsOf` runs it through). |
| `replay-highlights.js` | The standouts read within 3 ms of each frame until done; the battle map says "Reading the round" meanwhile. |
| `replay.js` | The replay's root walks only its visible children. The rounds a frame fires are found by halves. A hull put away and outside its life is skipped. `recordingInfo`'s parse is handed to the open that follows, and the text is let go once read. A seek during a drag moves the men instead of rebuilding them. |
| `replay-hulls.js` | `putAway`, set by `hide`. |
| `replay-bodies.js` | `jump`: the corpses go, the living stay and are placed afresh. |
| `bot-visuals.js` | `disposeCorpses`. |
| `foot-body.js` | `disposeFootBodyScene` frees only the skeleton the clone owns, as `undress` already did for the kit (single player's corpses too). |
| `replay-ui.js`, `replay-markers.js` | The stage's size as the ResizeObserver keeps it. |

The second pass:

| File | Change |
|---|---|
| `replay-recording.js` | `SampleTrack`: a life's samples as eight numbers each in one Float64Array (`t, x, y, z, qx, qy, qz, qw`), a moving part's as five, the numbers the file wrote. It reads like the array it replaces (`length`, `at`, `some`, `every`, `find`, `filter`, `forEach`, `map`, iteration), each read made on the spot; `sampleAt`, `positionAt`, `latestIndex` read the numbers in place, and `sampleInto` answers into a caller's room for the lookups of every frame. |
| `replay-kinematics.js`, `replay-battles.js`, `replay-hulls.js` | `poseAt`, `headingAt` and the moving parts read through `sampleInto`. |
| `replay-camera.js`, `replay-chapters.js`, `replay-battlemap.js`, `replay-standins.js`, `gait-select.js` | `keys.at(i)` for `keys[i]`, the same on a plain array. |
| `replay.js` | A hull is built when the round first has it (`buildHulls`), within 4 ms of a frame while the timeline is dragged; the rest are built ahead, 1.5 ms a frame, until every one is. What a hull is (air, sea, tank) is its template's, surveyed once (`hullKind`, replay-hulls.js `modelKind`), so the standouts know who flies before his plane is built. A seek while dragging fires no rounds again. |
| `replay-bodies.js` | While the timeline is dragged, a man keeps the body he has whatever his life or item at the step, and nobody dies on the way; the seek the drag ends on builds each as he is. |

## Phones

The 2026-11-13 report: on a phone the live replay had become unwatchable,
"the lowest of low FPS", where it used to be watchable. On a phone a replay
has to do one thing, scrub and play the round, and the page drew it as a
desktop draws it.

### Measured

The 30-minute Liberation of Caen round `c8z2nt8m7u` (23 MB), at 900 s,
headless Chromium on the owner's M5 Max with a 390x844 phone's screen (3x,
touch), `scratchpad` probes beside `tests/perf/replayperf.cjs`. CPU throttled
4x stands in for a phone's CPU; a phone's GPU cannot be measured here, so its
share is the canvas and the draw calls.

| | Before (prod) | Phone profile |
|---|---|---|
| Canvas | 780x1688, 4x MSAA (5.3 M samples) | 585x1266, no MSAA (0.74 M) |
| Draw calls a frame | 430-460 | 250 |
| Frames a second asked of the GPU | 60 | 30 |
| Frame at 4x CPU throttle | 44 ms | 35 ms |
| Script a drawn frame at 4x | 34.5 ms | 29 ms |
| DOM elements | 21,060 (19,469 of them the hidden replay log) | 1,326 |
| Level nodes the matrix walk visits a frame | 10,437 | ~760 (the shown ones) |
| A forced layout a frame | yes (the minimap read `clientWidth`) | no |

The October 20 build (`067338626`) on the same round, same probe: 38 ms at 4x,
so the CPU side grew some 15 % since; the page was already drawing a phone
the desktop's canvas then. Nothing composited over the canvas (no
full-screen `backdrop-filter`) costs a frame.

### What changed

| File | Change |
|---|---|
| `replay-phone.js` (new) | Who is on the profile (a coarse pointer on a screen whose short side is under 600 px, in a replay; `?phone=0/1`), the profile's numbers, and the frame gate. |
| `map.html` | On the profile, no MSAA unless chosen (`?aa`, OPTIONS > VIDEO), a pixel ratio of at most 1.5, the profile's video settings when none are stored, and the animation loop drawing 30 frames a second (`?fps=` lifts it). |
| `video-apply.js` | `ratioCap` (held only while no DISPLAY MODE is chosen) and `initial` settings. |
| `shown-walk.js` (new), `replay.js` | The level's root walks only shown nodes at every depth while nothing above has moved: the placed vehicles' `spawners` group, the collision meshes and the LOD rungs not chosen are skipped. Every replay, not only a phone's. Checked in the page against three's own forced walk at three instants and camera modes: every shown matrix bit-identical. |
| `map-surfaces.js` | The minimap's stage size from a ResizeObserver, not `clientWidth` read after the frame's DOM writes (a forced layout every frame, every page). |
| `replay-ui.js` | The replay log's rows are built when the log is first opened. |

The profile: VideoLow.con's LOD (0.6) and effects (0.3), no reflections,
75 % view distance; lightmaps stay (a level lit flat reads badly) and
textures drop one mip, not three. A stored OPTIONS > VIDEO wins over all of
it, DISPLAY MODE over the ratio cap.

### Open

- The replay's own frame (`the soldiers`, the hulls) and three's render of
  what is shown are the CPU that is left, about 10 and 11 ms of the 35 at 4x.
  The scene walk was cut again on 2026-11-14 ("A phone at a full server").
- The minimap is still painted every drawn frame (about 6 % of the script).

## A phone at a full server

The 2026-11-14 report, a Samsung phone on Firefox: the sound cut in and out,
and the frame rate was poor; Low was better, the sound still cut.

### Measured

The 30-minute Liberation of Caen round `c8z2nt8m7u` (a full server), at
900 s and 1,300 to 1,500 s, headless Chromium on the owner's M5 Max with a
390x844 phone's screen (3x, touch), CPU throttled 4x; every
`AudioBufferSourceNode.start` counted and traced to its caller, its gain
read each quarter second.

| | Before | After |
|---|---|---|
| Sources playing at once (median / p95) | 75-78 / 85-107 | 21-32 / 39-46 |
| Of them, loops | 55-80 | 8-31, all audible |
| Vehicle loops at zero gain | 53 of 62 | 1-2 (fading out) |
| Audio context's base latency (Chromium) | 5.3 ms | 21.3 ms (`playback`) |
| Replay subtrees in the draw (900 s) | 74 | 13 (61 wholly out of view) |
| Matrix walk + multiplies, 10 s at 900 s | 1,982 ms | 1,035 ms |
| `projectObject`, 10 s | 721 ms | 495 ms |
| Forced layout (`clientHeight`), 10 s | 264 ms | 0 |
| Idle at 4x, 900 s / 1,300 s | 0.4 % / 0.8 % | 2.8 % / 4-10 % |
| rAF interval at 1,300 s | 33 ms (every frame late) | 16.7 ms (time to spare) |

The audio thread's cost grows with every playing source whatever its gain
(an `OfflineAudioContext` of looping sources through a gain and an
equal-power panner into a compressor: 12 sources 0.41 % of real time, 66
sources 2.21 %, 100 sources 3.12 % on Chromium; WebKit 0.36 / 1.29 / 1.90 %).
On this machine that is nothing. On a phone running Firefox, with every core
already drawing the round, it is the margin: the buffer runs dry and the
sound cuts.

### What it was

1. **Every vehicle loop ran muted.** The vehicle rack builds the nearest
   five hulls, each a dozen loops: rev bands, near and far hand-overs, gun
   and part loops between presses. The page kept every one running and set
   its gain to zero. The game stops a loop whose volume is zero and starts
   a new instance when it rises (`SoundPatch__updateSample` 0x00802a40,
   ledger SND-27, SND-33). 53 of the 62 were silent, and each cost the audio
   thread a resampler, a gain and a panner every render quantum.
2. **The audio context ran at the browser's lowest latency**
   (`interactive`). A replay answers no key press, but Firefox on Android
   gave it a buffer of a few milliseconds, which a busy phone cannot refill
   in time.
3. **Every hull alive was walked and frustum-tested.** 73 hulls at 900 s,
   their wrecks, collision meshes and LOD rungs included, against a far
   plane of 177 m: three walks every shown node's matrix and tests every
   shown mesh, then draws none of those out of view.
4. **The soldiers' bodies group was walked whole.** bot-visuals.js culls a
   body out of view by hiding its rig, but three's walk enters hidden
   nodes, and `walkShown` does too once anything above has moved, which on
   a moving tree is always: 3,053 nodes a frame for 640 shown.
5. **A forced layout on every minimap paint.** `fitCanvas` read the
   minimap's `clientHeight` after the frame's DOM writes.
6. **Auto quality never stepped on a phone that could not keep up.** Slow
   was 75 % of the target, 22.5 of 30 fps. A 120 Hz phone that misses the
   30 fps gate draws every fifth refresh, 24 fps, so Auto read it as fine.

### What changed

| File | Change |
|---|---|
| `engine-audio.js` | `#parkLoop`: a loop at zero for `LOOP_PARK_S` (six of the gain's time constants, 0.3 s) stops its source; once its volume rises, and it holds a pool voice, a new one starts. `trigger Volume` and `trigger Release` layers keep their own starts; a released patch's loops never restart. `snapshot()` reports `parkedLoops` and each layer's `parked`. Every patch on every page: vehicles, guns, parts, single player too. |
| `replay-phone.js`, `page-audio.js`, `map.html` | `audioLatencyHint`: a phone replay's audio context is made with `latencyHint: 'playback'`, the browser's largest buffer. `?latency=interactive\|balanced\|playback\|<seconds>` picks for any page. A recording taps the graph (`replay-clip.js`), not the speakers, so a Short's sound stays in step with its picture. |
| `draw-cull.js` (new), `map.html`, `replay.js`, `replay-hulls.js` | `hideOutsideView`: for the length of the main draw, a child of the replay's root whose bounding sphere lies wholly outside the view frustum is hidden, then put back. The shadow pass draws first, from everything; remaster mode is not culled (its shadows are its render's). A hull is placed by its `root` (`userData.cullAt`), the radius measured once over its shown meshes and never under 20 m. `?cull=0` turns it off; `window.__drawCull` under `?shots`. |
| `shown-walk.js`, `replay.js`, `replay-bodies.js` | `walkVisibleOnly`: a walk that never enters a hidden child, marks one passed over while its parent moved as stale, and walks it whole the first frame it is shown. The replay's root and its soldiers' bodies group. |
| `map-canvas-fit.js` | The minimap's box height from the ResizeObserver that already kept its width. |
| `replay-quality.js`, `map.html` | `PHONE_SLOW`: on the phone profile Auto steps below 90 % of the target (27 of 30). |

### Checked

- In the page, the same paused frame with the cull off and on at 600, 900,
  1,200 and 1,500 s: the 3D picture is the same. The pixels that differ are
  the blinking flag marks and the grass's sway, which two frames with the
  cull off differ by as much.
- In the page, every shown node under the replay's root and its bodies'
  group against three's own forced walk, at five instants: the same nodes
  differ under the new walk and the old one (164, 72, 111, 104, 160; parts
  the replay moves after the draw), so the new walk changes no shown
  matrix.
- `test_sound_voice_rules.mjs`: a loop out of its distance band is not
  stopped while its gain fades, is stopped after, starts a new source as it
  comes back, keeps its source through a dip shorter than the fade, never
  restarts once its patch is released, and starts again on `restart()`.
- `test_replay_phone.py`: the visible-only walk is three's to the bit on a
  tree that moves every frame, nodes shown again after their parent moved
  included; the cull hides behind, past the far plane and off to the side,
  keeps a ship reaching into view and one just past the far plane, follows
  a hull's `cullAt`, and puts everything back; the latency choice; a 120 Hz
  phone at 24 fps steps to Reduced, where 75 % alone did not.
- Not measured: a real phone running Firefox. Playwright has no Firefox
  build on this machine, and no headless browser can show a phone's audio
  thread running dry. The numbers above are the load that was removed.

## A phone's memory

The 2026-12-05 report, relayed by the owner: on an iPhone 17 the Strasbourg
Day Two recording "loads in a loop" and never plays. The owner's guess was
the phone holding on to an old version of the page, with no way to
hard-refresh.

It was not an old page. `map.html` is served `no-cache`, every module it
imports sits under a hashed `/_v/<hash>/` path, and the site has no service
worker, so a phone that loads the page again gets the current one. A page
that loads itself again and again is iOS's memory limit. Safari's page
process is killed, with no event the page can see, once it holds more than
its limit, and Safari loads the page again, until it gives up with "A
problem repeatedly occurred" (WebKit bug 300782). Apple publishes no limit.
A WebKit engineer put it at about 1.5 GB on most iPhones, and at 4 GB and
more on an iPad with 8 GB (WebKit bug 268816, 2024); reports have a page
killed at about 1.5 GB on an iPhone 12 Pro and 3 GB on a 15 Pro (WebKit bug
277848), and at 2,048 MB on a 17 Pro on iOS 26 (Apple's developer forums,
2026). Since 2024 WebKit charges a page for the IOSurfaces and Metal
resources its GPU process makes for it (webkit-changes, March 2024): the
page's WebGL textures, and the bitmaps they were decoded into, count
against the page's limit.

### Measured

Playwright's WebKit as an iPhone 15 Pro (402x874, 3x, touch) on the owner's
M5 Max, on the phone profile as a phone gets it. A recording opens from its
start, plays, is sought to 60 s, and is watched for 170 s in all. macOS's
`footprint` reads WebKit's page process and its GPU process together every
250 ms, and the kernel keeps each one's own peak (`phys_footprint_peak`).
The GPU process holds about 250 MB of its own before a page draws anything;
what is over that is the page's, which is what iOS charges the page. "Peak"
is the highest the two reached together, "playing" their median while the
round plays, "GL textures" what the page allocated.

Day Two, twice each, before (the live site) and after (this change):

| Strasbourg Day Two, iPhone | Before | After |
|---|---|---|
| Peak, page and GPU process | 3,377 and 3,290 MB | 2,278 and 2,258 MB |
| Kernel's peaks, page / GPU process | 1,339 / 2,120 and 1,258 / 2,126 MB | 1,105 / 1,191 and 1,243 / 1,125 MB |
| Playing | 3,016 and 3,020 MB | 2,057 and 2,142 MB |
| Once WebKit's memory warning has freed what it can | 2,740 MB | 1,536 MB |
| Playing on after it | 2,775 MB | 1,740 MB |
| GL textures | 846 MiB | 343 MiB |

A phone near its limit is warned before it is killed, and WebKit lets go of
what it can: here about 350 MB of the page's malloc (garbage, caches) and
the GPU process's pooled block of 144 MB. `notifyutil -p
org.WebKit.lowMemory` sends a Mac's WebKit the same warning, 30 s into the
round. What the warning cannot free is what iOS holds against the limit:
before, 2,740 MB less the GPU process's own 250 is about 2.5 GB, over every
limit above, so the page was killed and opened again; after, about 1.3 GB,
and 1.5 GB as the round plays on, under the 17 Pro's 2,048 MB and at the
1.5 GB of the smallest.

An iPad (the 7th generation's 810x1080 at 2x) on Day Two keeps the desktop's
textures (a tablet is not a phone, `replay-phone.js`): peak 3,248 MB before,
2,925 after, playing 2,931 and 2,539, its decoded bitmaps let go (530 MiB).
An iPad with 8 GB is held to 4 GB and more.

### What it was

1. **A level's colour textures were held at the size of their files, on a
   phone that draws them a mip down.** Day Two's 64 terrain tiles are
   1024 x 1024 where Strasbourg's are 512, and the page held 846 MiB of
   textures on the GPU for it, against 540 for Strasbourg. The phone
   profile's TEXTURE QUALITY, 60 %, keeps the sampler off every colour map's
   top mip (`texture-quality.js`; the game's texture manager drops that mip
   at 60 %, ledger VID-5), so three quarters of those bytes were never drawn.
2. **Every decoded bitmap was kept after its upload.** three keeps a
   texture's image to upload it again if it must, and WebKit keeps an
   ImageBitmap's pixels in its GPU process beside the texture made from
   them: 127 MiB of pixels for Day Two, about 130 MB of the GPU process.
3. **Every glb decoded its own copy of a shared file.** A level's textures
   are shared by address (`textures/<hash>.webp`), but each glb is parsed on
   its own and decodes every image it names. On Day Two 143 of 870 decodes
   were a file already decoded; FHSW Europe's kits are 81 soldier glbs
   wearing the same uniforms, and on Sector 318 it was 1,627 of 3,008.
4. **A bitmap nothing drew was kept for good.** Sector 318's replay held
   2,021 bitmaps no upload had read (451 MiB): uniforms the level's skin
   paints over, vehicles not yet on. Day Two held 12 MiB of them.
5. **The briefing screen's canvas stayed for the whole round.** Hidden once
   READY is pressed, it kept the pane's size: 1206 x 2622 on a phone at 3x,
   12 MiB of pixels.
6. **Nothing told the player.** iOS gives a page no event before it ends
   it, and Safari opens it again at once: the player saw the level load,
   and load.

### What changed

| File | Change |
|---|---|
| `texture-budget.js` (new) | `LoadMipDrop`, a GLTFLoader plugin. With a drop set, a glTF image whose every texture is a colour map that reads mips is fetched as three's ImageBitmapLoader would fetch it (the manager's URL, its credentials and headers, the page's retrying `fetch`) and decoded straight to half its size: `createImageBitmap` is asked for the size the file's header gives, halved, so no full-size bitmap is made, and no more than four decode at once. Normal maps, textures without mips, compressed ones and anything 64 px or under keep their size. three's `<img>` route (an iPhone's Chrome or Firefox, which three takes for a Safari older than 17) is made smaller once it loads. A file is decoded once while its bitmap lives, and every glb that names it holds that one. `createReleaser`: a bitmap that has been uploaded, and that no upload has read for a second, is closed, and its texture holds a `ReleasedImage` of its size; one no upload has read at all is closed 15 s after it was made, or after the last level load ended (`holdUndrawn`), never during one. Every WebGL context's `texImage2D` and `texSubImage2D` are watched: an upload that meets a released image is put off, the file is fetched again (textures are immutable for a year, so from the browser's cache) and decoded the same way, and the GL texture it was for is filled and its mips made, the context's binding and unpack state left as they were. `setLoadMipDrop(n, { release })`: a drop of 0 with `release` lets the bitmaps go and keeps the size. |
| `replay-phone.js` | `phoneMipDrop`: on a phone (the profile's own test, `?phone=0/1` winning), in a replay and in play, one mip; anywhere else none. `isTablet`: a coarse pointer on a screen whose short side is 600 CSS px or more, or Safari on an iPad, which calls itself a Mac but counts its touch points. `touchDevice`: `'phone'`, `'tablet'` or null. |
| `map.html` | `setLoadMipDrop(phoneMipDrop(renderQuery), { release: touchDevice !== null })`, before the renderer makes its context and the first glb is parsed. On a phone or a tablet, `watchPageEnds` from the start, and the notice before the level loads. |
| `glb-loader.js` | Registers `LoadMipDrop`; with no drop set it does nothing. |
| `level-load.js` | `holdUndrawn(warmups.level)`: no unread bitmap is let go while a level loads, as its warm-up uploads at the end what it parsed all along. |
| `texture-quality.js` | `textureMinLod`: a texture loaded a mip down has that mip counted, so 60 % draws its new top mip, the mip 60 % draws of the full texture. `applyTo` remembers the GL texture it set the sampler on, not only the version: a context brought back (`gl-context.js`) gives every texture a new GL texture at the same version, and those kept the sampler's defaults, so a page at 20 to 60 % drew every top mip after a restore. |
| `reload-loop-guard.js` (new) | A running page on a phone or a tablet keeps a note in localStorage (its address, when it last checked in, every 2 s, and whether it is on screen), takes it away on `pagehide`, and marks it off screen when it is put away. The next page at the same address that finds a note on screen and under a minute old waits 5 s for it to be written again (the same page still running in another window, an iPad's two side by side), and only then takes it for a page ended under the player. That page says so before it loads anything: "Your phone closed this replay", that the browser stopped the page, most likely for the memory the level needs, and that the replay plays on a computer; Try again loads it, Back goes to the menu. The words are logged once (`[phone]`). A reload, a link, Back and a closed tab leave no note; `?shots` never watches. |
| `briefing-screen.js`, `progress.js` | `release()`: once the load overlay has faded and hidden, the briefing's canvas is sized to nothing; the next briefing lays it out again. |
| `hud-sprites.js` (new), `hud-feed.js`, `map.html` | The HUD's sprite pack, loaded eight files at a time: on a desktop the whole pack, as before, what a screen waits on first; on a phone or a tablet (`lazySprites`) only a sprite a surface asks for, by `sprite(name)`, the pack's `sprites.get(name)` or `pending(name)`, once, and never one the manifest does not list or one that failed. A surface without its picture already draws without it and tries again on its next paint, and the HUD repaints as each lands. |
| `collision-table.js` (new), `hull-bodies.js`, `level-load.js`, `map.html` | The collision a level's bodies read. A level whose `maps.json` row names its own file (`collision`, `levelCollision`) reads that, else the tree's `_shared/collision-meshes.json` as before, and one that cannot be read falls back to the shared file. Either is held with its collision layers as typed arrays (`v` and `n` as `Float32Array`, `f`, `vm` and `fm` as `Uint32Array` when every value fits, which every reader copies them into anyway), and what a level file says of itself (`from`, `roots`, `meshIndex`) is dropped once read. `ensure`: at the load, before any body is built, every node under the level's root (its scene, the round's spawn pool, the pads' other vehicles) is checked against `meshIndex`, and if any needs a mesh the level's file lacks, the shared file is read into the same table, once. `cover`: each body asks again as it is described, and a body the load could not foresee (a hull a server seats a player in that the level never places) has the shared file read in for the next one, said once in the console. A level left while its file or the shared one was still arriving leaves the next level's table alone. |
| `extract_level_collision.py` (new), `mod_pipeline.py` (`level_collision`), `extract_map.py`, `scene_layers.py` | Each level's share of its tree's shared file, `<level>/collision-meshes.json`, named in its row. What the level stands up: its statics (every game type's), every mode's flags and both sides of every spawner, walked through children, random geometries, the spawners a tree carries and every gun's round to what its spawners stand up; and what the page loads with it, from the files it loads: every geometry of its `scene.glb`'s nodes, its `scene.json`'s spawns, and every geometry of the models parked with it at the load (each pad's vehicles, and what every round stands up, breadth first, from the model file `variantUrls` picks), each the tree's, else the live site's. This PC's archives are not always the ones the levels and models were exported from. The small tables go whole, with `meshIndex`, every mesh the shared file has, and `from`, the shared file's sha256 and size. `load_level(terrain=False)` loads a level whose archive ships no terrain, for a reader that wants only its templates. The pipeline runs it after the bake's own passes (`flag_cloth`, `optimise`), never beside a step that writes glbs. |
| `scripts/publish-mesh-delta.py` | `collision_source_problems`: a publish that sends a tree's shared collision file or any of its level files sends nothing while a level file of that tree was cut from another copy of the shared file, or names none. |
| `page-audio.js`, `vehicle-audio.js`, `effect-audio.js`, `map.html` | On a phone or a tablet (`lazySounds`), the load fetches every sample a hull or an effect will play, as before, and decodes none: `prefetchSound` holds the MP3 bytes, and the first `soundBuffer` for the sample decodes them, in milliseconds, and lets them go. `VehicleAudioRack.prime(templates, { load })` and `effectAudio.prefetchAll(load)` take the fetch; effect audio asks `pageAudio.soundBuffer('_shared', ...)`, so a prefetch and its decode share a key. A desktop decodes at the load, as before. |
| `test_flight.py`, `test_ground.py`, `test_ship.py`, `test_tank_law.py`, `test_room.py` | Their harnesses copy the viewer's module graph by list: `texture-budget.js` added, and `release-geometry.js` to the room's, which runs `level-statics.js`. |
| `release-geometry.js` (new), `level-statics.js`, `level-load.js`, `map.html`, `replay.js` | A replay lets the level's parked vehicles go once it hides them for good (`hideBakedVehicles`, `releaseParkedVehicles`). Every mesh under the level's spawners group keeps its node, name, place and userData, and draws an empty geometry that keeps the old one's name and userData (a collision primitive is still one, its defence material still named) with one shared material that samples nothing. The old geometries and materials are disposed, their GPU buffers and the renderer's compiled state with them, and so is every texture only they sampled, except the level's own paint, which the replay's hulls wear (`levelSkins`, read before the release). A geometry, material or texture anything outside the group draws with is left whole. The static index keeps its own copy of the collision triangles, so what a round or a wheel meets does not change. The VEHICLES box that would show them again is greyed, its title saying why. |
| `map.html`, `level-load.js`, `replay-assets.js` | A page opened on a recording (`?replay=` read, not refused, not a proving ground: `replayLevel`) lets the parked vehicles go as its level loads (`releaseParkedAtLoad`): after the collider and the vehicles' bodies have read them, and before the remaster sets its shadows up over the level (which batched them as shadow casters: features/remaster-browser, "A replay that never moved"), the visibility pass and the warm-up, which compiled their materials and uploaded their textures for a page that never draws them. The level's paint is read first and kept for that level's root (`levelSkins`, the same map handed back to the replay after), so the replay's hulls still wear it. The replay's own call at its load lets go only what came since, and a recording dropped onto a page lets them go then, as before. |
| `replay.js`, `replay-gunfire.js`, `map.html` | On a phone or a tablet (`hullWindow: 60`) a hull is built ahead only when its life comes within a minute of the playhead, and every 2 s each built hull that is not drawn, not the one looked out of, and more than a minute from the playhead is let go (`ReplayHull.dispose`: its sounds, its guns, its nodes) and goes back on the list to build. A seek builds what it lands among at once, as the first frame does. `hullsVersion` counts every hull built or let go, and the drawn hulls a round is cast against (`drawnHulls`) and the minimap's marks are kept for it, not for the count of hulls, which stays the same when one is let go as another is built. A computer builds and keeps every hull, as before. |
| `shared_parts.py` (new), `extract_vehicle_sounds.py`, `vehicle-audio.js`, `page-audio.js`, `mod_pipeline.py`, `audit_mod.py` | A tree's vehicle sound table is written with its repeated parts once: every object or list that stands in two or more places and is 40 bytes or more as JSON goes in the table's `shared` list, with `{"$": n}` in each of its places, and an entry refers only to entries before it. 1, 1.0 and true stay three values. The page (`unpackSharedTable`) and the tools (`read_packed`) put the parts back, each one object wherever it stands, and read a table written before as they always did. The Unreal port reads the same files (bfstats-unreal `bf42ue/source.py` `unpack_shared`, and its viewer copy's `unpackSharedTable`), there since its 3d7c78fa. |

The release waits one second after the last upload that read a bitmap. A
level's warm-up (`level-warmup.js`) uploads every sampler of every image in
one go, and a model that comes on later uploads its own the frame it is
first drawn; an upload after the wait meets a released image and is filled
from the file (3 to 9 on Day Two, every one filled). A level's bitmaps all
wait the time out together, just as the first frames compile their
shaders: at 5 s Day Two's peak (the earlier 2 s sampler's) was 2,204 MB, at
1 s 1,990.

Tried and taken out: the warm-up's uploads put up a few at a time (32 MiB a
frame), so the bitmaps behind could be let go before the next were made.
Day Two's peak was no lower (2,447 and 2,314 MB stepped, 2,257 and 2,364
not): the decodes, not the uploads, hold it.

Lightmaps keep their size (159 MiB on Day Two). They are 8-bit TGAs
coloured by `Palette.pal`, with no mips (ledger LM-1, LM-5), and the page
draws their top mip at every TEXTURE QUALITY. The game's MEDIUM preset
draws lightmaps at 60 % (VID-8), and whether its texture manager dropped a
lightmap's mips there is unread (VID-5): a smaller one would be a look the
game is not known to have had.

### FHSW Europe and FHSW

A mod's level carries more than its textures, and three of the extra loads
grew with the size of the mod, not the level:

1. **Every level read its tree's whole collision file.** FHSW Europe's
   `_shared/collision-meshes.json` is 108 MB of JSON, FHSW's 95: the
   collision of every vehicle and emplacement the mod declares, fetched for
   every level and held parsed, 239 MB of a page for FHSW Europe's (measured
   alone in WebKit: a blank page fetches the file and keeps it, `footprint`
   before and after). A level stands up a few dozen of those vehicles. Each
   level now reads its own share: Sector 318's is 12.2 MB, held in 3 MB as
   typed arrays (74 MB parsed). The tree's file, when a level reads it after
   all, is held the same way, in 72 MB.
2. **Every sound was decoded at the load.** The load primes every sample a
   hull or an effect can play, so that none is fetched mid-round (a hull's
   samples fetched as it drove into view were still arriving two minutes
   in). It decoded them too: Sector 318's 19 MB of MP3 were 282 MiB of PCM
   before the first frame. A phone or a tablet now fetches them at the load
   and decodes each the first time it plays: 85 MiB at the load, and 124
   after 90 s of play against 284. As many sounds started (513 against 521,
   the round's own variation from run to run), and none started without its
   sample.
3. **The HUD's whole sprite pack was fetched.** FHSW Europe's pack is 4,780
   files, 82 MiB. A phone or a tablet now fetches only the sprites a surface
   asks for: Sector 318's load made 4,024 requests (563 MB) against 8,208
   (629 MB).

A level's own collision file holds what its load stands up and what the
page loads with it. This PC's FHSW Europe archives are not all the ones its
levels and models were exported from on the Linux PC: Fall Gelb, Road to
Ramelle and Sector 318 ship no `StaticObjects.con` here, Operation Lilliput
no `SinglePlayer` folder, and the `SdKfz251-Pak40_Complex` here is the
Falke's, where the export a pad loads has the 251's cockpit. Cut from their
own load alone, four levels lacked 52 meshes the page loads at the load (the
crates and ladders in a barn, a halftrack and a truck of the single-player
spawns, a pad's halftrack), and the page would have read the whole tree's
file for them at every load. The cut reads each level's `scene.glb` and
`scene.json`, and the model files the page parks with it, from the tree,
else from the live site.

Every tree's levels read their own file since 2026-12-05. A level without
one is a level whose archive this PC does not have (FH's Road To Ramelle,
Kasserine Pass and Truk in the vanilla packs and EoD, 79 of vanilla's
community maps), and reads its tree's file, as before:

| Tree | Levels | With their own file | Median | Largest | The tree's file |
|---|---|---|---|---|---|
| FHSW Europe | 274 | 274 | 4.4 MB | 19.2 MB | 108.4 MB |
| FHSW | 140 | 140 | 5.1 MB | 26.2 MB | 95.1 MB |
| BF1918 | 133 | 133 | 0.5 MB | 3.2 MB | 8.7 MB |
| FH | 10 | 9 | 0.7 MB | 1.2 MB | 7.9 MB |
| EoD | 239 | 237 | 0.6 MB | 2.0 MB | 5.2 MB |
| GC | 30 | 30 | 0.3 MB | 1.0 MB | 3.7 MB |
| DC Final | 48 | 48 | 0.5 MB | 1.2 MB | 3.0 MB |
| Finnish Wars | 72 | 72 | 0.2 MB | 0.4 MB | 2.5 MB |
| Secret Weapons | 32 | 30 | 0.3 MB | 0.8 MB | 2.4 MB |
| Desert Combat | 35 | 35 | 0.4 MB | 1.0 MB | 2.3 MB |
| Road to Rome | 29 | 27 | 0.3 MB | 0.8 MB | 1.9 MB |
| BF1942 | 102 | 23 | 0.3 MB | 0.8 MB | 1.6 MB |

Sector 318's replay, three runs each of the live site before and after
these three (the iPhone above, the warning 130 s in). One page's runs
differ by as much as the change, so each column is three:

| Sector 318, iPhone | Before | After |
|---|---|---|
| Playing | 2,781, 3,219 and 3,562 MB | 2,407, 3,134 and 3,170 MB |
| Once the warning has freed what it can | 2,238, 2,537 and 3,309 MB | 1,970, 2,345 and 2,841 MB |
| Playing on after it | 2,907, 2,699 and 3,950 MB | 2,095, 2,592 and 3,328 MB |

### What a replay holds

After those, Sector 318's page still came to 2 to 2.8 GB with its GPU
process once the warning had freed what it could: over a phone's limit. A
heap snapshot of the same page as an iPhone in Chromium (V8's own snapshot:
WebKit's is too large for Playwright to carry) charged each object to the
one thing that keeps it alive (its dominator, weak references left out).
938 MB of the JavaScript heap:

| What | MB |
|---|---|
| The replay's hulls, with the models they are cloned from | 264 |
| The level's scene graph | about 100 |
| The renderer's state for some 45,000 materials | 99 |
| The guns: the round collider 38, the gun groups 37 | 85 |
| The page's sounds (the tree's vehicle sound table 51) | 72 |
| The soldiers | 66 |
| The recording | 36 |
| The combat world | 27 |

Three of those held what the page would never use:

4. **The level's parked vehicles stayed whole in a replay that never draws
   them.** A replay draws the recording's own hulls and hides the level's
   for good, and the level's spawners group kept 15,511 meshes: 167 MiB of
   geometry arrays, 13,026 materials, 10,850 of them compiled by the
   renderer, and 336 textures nothing else samples, 109 MB on the GPU at a
   phone's size.
5. **Every hull of the round was built, and kept.** Sector 318's recording
   has 324, some 300 KB of nodes each: 69 MB of the page, for the 99 any one
   minute of the round shows (measured in the page: each step of the
   playhead, the hulls built and the heap after a collection).
6. **The tree's vehicle sound table was 113 MB of JSON.** A replay fields
   vehicles the level does not place, so it reads FHSW Europe's
   `_shared/vehicle-sounds.json` for their engines and guns: 2,777 vehicles,
   whose 7,752 guns share 516 layer lists and the same few burst-end patches,
   and whose turrets share their traverse sounds. 2 MB of it is distinct.
   The page downloaded all of it, parsed it, and kept 51 MB of objects.

Each is let go now, or written smaller (the rows from `release-geometry.js`
on, under What changed). Every tree's table, packed and checked to read back
as the table the page reads now, key for key:

| Tree | Vehicles | The table | Packed |
|---|---|---|---|
| FHSW Europe | 2,777 | 113.4 MB | 2.31 MB |
| FHSW | 2,530 | 103.6 MB | 2.17 MB |
| FH | 486 | 16.7 MB | 0.59 MB |
| BF1918 | 307 | 9.3 MB | 0.58 MB |
| EoD | 188 | 5.2 MB | 0.41 MB |
| DC Final | 169 | 4.5 MB | 0.42 MB |
| Desert Combat | 150 | 3.8 MB | 0.37 MB |
| Finnish Wars | 137 | 3.8 MB | 0.28 MB |
| GC | 169 | 3.2 MB | 0.35 MB |
| Secret Weapons | 83 | 2.7 MB | 0.25 MB |
| Road to Rome | 73 | 2.4 MB | 0.25 MB |
| BF1942 | 64 | 2.1 MB | 0.21 MB |

270.7 MB in all, 8.2 packed. Parsed and kept in node (the heap in use
before and after, a different count from the page's snapshot above), FHSW
Europe's table takes 87.8 MB, the packed one 3.1 MB with its parts put back.

Sector 318's replay as the iPhone above, one run each: the live site; these
three, the parked vehicles let go at the replay's load; and the same with
them let go at the level's load. Each opened at the round's start, sought to
60 s and played for 330 s, the warning 300 s in. The two processes'
footprints were read from the kernel (`proc_pid_rusage`, the number
`footprint` gives; `footprint` itself hung on this Mac for these runs, up to
its 20 s timeout a call, and stalled the page's routes behind it):

| Sector 318, iPhone | Live | These three | Let go at the level's load |
|---|---|---|---|
| Peak, page and GPU process | 4,725 MB | 3,287 MB | 3,517 MB |
| Playing | 3,690 MB | 2,714 MB | 2,605 MB |
| Once the warning has freed what it can | 2,868 MB | 2,093 MB | 2,439 MB |
| Playing on after it | 3,042 MB | 2,235 MB | 2,583 MB |
| Kernel's peaks, page / GPU process | 3,746 / 1,271 MB | 2,877 / 1,105 MB | 2,897 / 1,126 MB |
| GL textures at their most | 482 MiB | 371 MiB | 371 MiB |
| Hulls built of 324, 150 s and 290 s in | 324, 324 | 93, 104 | 93, 104 |
| The round playing from | 137 s | 78 s | 80 s |

The last two columns are the same page within a run's variation, the GL
textures the same to the byte. Nothing awaits between the level showing
and the replay opening, so the replay's own release came 0.2 s after the
load, before the warm-up's first compile. Letting them go at the load keeps
that order whatever comes between. Less the GPU process's own 250 MB, the
page plays on at 2.0 to 2.3 GB: about a 17 Pro's 2,048 MB, and over the
1.5 GB of an older phone, which the guard's notice tells
(`reload-loop-guard.js`).

### Twenty recordings

The live site before any of this (2026-12-05, the runs ending a minute
before the first of these commits) against the live site after all of it
(2026-12-06, the tables packed), as the iPhone above: twenty recordings of
the game, Secret Weapons and four mods, each opened at its start and watched
until the round had played 20 s (170 s at most), then sought to 60 s. Peak
is the page and its GPU process together at their highest over the whole
run (sampled every 250 ms), playing their median while the round plays, and
GL textures the most the page allocated. Every run loaded once and played,
with no error thrown on the page.

| Recording | Peak, MB | Playing, MB | GL textures, MiB |
|---|---|---|---|
| BF1942 Strasbourg Day Two | 3,371 to 2,302 | 3,008 to 1,760 | 846 to 325 |
| BF1942 Strasbourg | 2,626 to 2,224 | 2,400 to 1,674 | 540 to 256 |
| BF1942 Stalingrad | 1,802 to 1,420 | 1,637 to 1,156 | 239 to 83 |
| Secret Weapons Mimoyecques | 2,634 to 1,716 | 2,453 to 1,314 | 683 to 188 |
| BF1942 Aberdeen | 2,185 to 1,612 | 1,615 to 1,142 | 252 to 71 |
| FHSW Europe Battle of Palembang | 4,587 to 3,703 | 4,077 to 2,162 | 868 to 186 |
| Finnish Wars Command Bunker | 1,859 to 1,464 | 1,724 to 1,342 | 132 to 34 |
| FHSW Europe Sector 318 | 6,439 to 3,503 | 6,234 to 2,525 | 1,384 to 371 |
| FHSW Europe Market Garden | 4,425 to 2,731 | 4,070 to 2,344 | 1,029 to 252 |
| Finnish Wars Casemate | 1,738 to 1,281 | 1,611 to 1,118 | 142 to 39 |
| FHSW Europe Golf Hotel | 4,664 to 2,834 | 4,472 to 2,230 | 990 to 322 |
| Secret Weapons Hellendoorn | 2,176 to 1,620 | 1,858 to 1,404 | 360 to 96 |
| DC Final Bocage Day 3 | 3,244 to 2,046 | 2,724 to 1,766 | 617 to 170 |
| DC Final Al Nas | 2,407 to 1,687 | 2,055 to 1,569 | 299 to 86 |
| BF1942 Berlin | 1,781 to 1,496 | 1,496 to 1,190 | 207 to 80 |
| BF1942 Midway | 2,857 to 1,986 | 2,213 to 1,742 | 433 to 102 |
| FHSW Europe Battle of Foy | 4,676 to 3,458 | 4,196 to 2,659 | 978 to 273 |
| FHSW Europe Operation Coronet | 8,126 to 3,363 | 5,103 to 2,536 | 1,203 to 293 |
| FHSW Europe Stalingrad Urban Area | 4,044 to 2,310 | 3,246 to 1,826 | 608 to 192 |
| FHSW Battle of Stalingrad | 3,673 to 1,827 | 2,969 to 1,464 | 503 to 148 |

The median recording plays at 1,708 MB with its GPU process, against
2,589. Less the GPU process's own 250 MB, every recording outside FHSW
Europe plays at 0.9 to 1.5 GB, and FHSW Europe's at 1.6 to 2.4 GB.

One run of the forty waited: Stalingrad Urban Area after, playing from 71 s
against 30 s before. Its load sat 45 s on the bots' 16 KB Infantry search
map, whose body stopped after 4 KB without an error until WebKit gave up on
it and the retry resumed it. A replay has no bots, and nothing but the bots
reads those maps, so a page that spawns none no longer asks for them
(`level-load.js`, the page's `spawnsBots`). And a static file's body that
sends nothing for 20 s is let go and resumed instead of waiting on the
browser (`asset-retry.js`, `STALL_MS`; features/asset-batch-downloads,
"Retries"). On the deployed build (`/_v/008da73588bf/`) the same replay
asks for none of its seven search-map files (the index, two maps and the
strategic pair's four), loads once and plays with no error. Served the same
way from this PC and run in turn, two of each, the change costs no memory:
the page process plays at 1,353 and 1,835 MB before it against 1,145 and
1,546 after (runs of one build differ by that much), the GPU process at 693
to 700 MB in all four, and playing starts from 17.5 and 22.0 s against 15.2
and 15.7.

### Checked

- `test_collision_table.py`, through `collision_table_harness.mjs`: a level
  with its own file reads only that, its layers held as typed arrays of the
  same values; a level's own scene needs nothing more, and what a scene needs
  beyond the cut is named; the load reads the shared file in before any
  body, once; another level reads its own file afresh; a body built later
  asks, and the next one has it; a level file that cannot be read, and a
  level whose row names none, read the shared file; a level left before its
  file or the shared one landed leaves the next level's table alone; a
  shared file that cannot be read is asked for once; the page checks the
  level at the load and each body.
- `test_extract_level_collision.py`: the walk through children, LODs and
  wrecks, a random child's numbered alternatives, spawners and guns' rounds;
  the cut (the meshes the reached geometries load, the coarse layers cut,
  the small tables whole, `meshIndex`, `roots`, and `from` before them); a
  level's statics, flags and both sides of every mode's spawners; what the
  bake placed, spawned and drew, read from the tree, else from the live
  site, and a site that cannot be asked fails the level rather than cutting
  it without its bake; what a round stands up, the model the page loads for
  a template, read from its tree, the store or the live site, and the pads
  and the rounds breadth first; the file, the row's key, and the index
  written the way it was.
- `test_publish_level_collision.py`: level files cut from the shared file
  beside them go; a shared file extracted again stops the publish until its
  levels are cut again, as does a level file that names no shared file;
  vanilla's tree at the root is checked too; a tree whose shared file is not
  here, and a publish that sends no collision file, are not.
- `test_hud_sprites.py`, through `hud_sprites_harness.mjs`: a desktop loads
  the whole pack eight at a time, what a screen waits on first; a phone
  loads only what a surface asks for, eight at a time, and never asks again
  for one that was lost; a pack that could not be read loads nothing; the
  page loads lazily on a phone or a tablet.
- `test_page_audio_prefetch.py`, through `page_audio_prefetch_harness.mjs`,
  `test_vehicle_audio.mjs` and `test_effect_audio.mjs`: a phone's prime
  fetches and the first use decodes; a refused prefetch is fetched afresh on
  use; the hulls' prime on a phone decodes nothing, and elsewhere the prime
  is the decode; an effect's samples are fetched once each, however many
  scripts share them, and a bundle's first play primes its script from the
  bytes in hand; the page primes lazily on a phone or a tablet.
- A context lost and brought back (`WEBGL_lose_context`) on Day Two, in
  WebKit and in Chromium: 625 to 632 textures filled again from the cache,
  none failed, and the frame after it the frame before it.
- `test_texture_budget.py`, through `texture_budget_harness.mjs`: which
  sources drop; the sizes; decoding in one step, and a browser that resizes
  only bitmaps, or never; the decode slots; the plugin on a stand-in parser,
  its clones sharing the small image; a file decoded once while its bitmap
  lives, and again once it is gone; the `<img>` route end to end through
  the page's own releaser; a release only after an upload and the wait; an
  unread bitmap let go after its time, and not while a level loads or until
  the load's own wait has passed; the refill's GL calls, and the binding
  and unpack state left as they were; WebGL 1, and two textures on one
  fetch; three tries; the wrong size back, a lost context, a deleted
  texture, an image the page swapped, `blob:` and `data:` URLs; every WebGL
  context watched once a drop is set, and none before; a tablet's bitmaps
  let go at full size; `textureMinLod`; `phoneMipDrop` on a phone, a laptop
  and a tablet, and with `?phone=`.
- `test_reload_loop_guard.py`, through `reload_loop_guard_harness.mjs`: the
  note's address (the query sorted, `t` dropped); which notes are an end
  (on screen, at this address, under a minute old); the note kept every
  2 s, taken away on `pagehide`, marked off screen and back; a page whose
  note is written again within the wait is not an end, nor a twin at the
  same address in another window, in either window; the words, a tablet's
  too. In WebKit: a first load and a reload say nothing, and a reload
  leaves no note behind; a page whose process is ended under it, opened
  again at the same address, is told only after the wait, loads nothing
  behind the notice (an `alertdialog` over the whole screen, Back focused,
  its buttons 44 px tall, its words logged once), goes to the menu on Back
  and loads the level on Try again; of two windows at one address, the
  second waits the 5 s, sees the first's note written again and loads with
  no notice, and the first is never told.
- `test_load_briefing_js.py`: the briefing's canvas let go once the overlay
  hides after READY, not while it fades.
- `test_replay_phone.py`: `isTablet` on a coarse pointer, an iPad calling
  itself a Mac, a laptop and a phone; `touchDevice`.
- `test_release_geometry.py`, through `release_geometry_harness.mjs`: every
  mesh under the group emptied and its geometry disposed; every material
  only the group draws disposed, and every texture only those sample;
  every node as it was, a collision primitive still one; what is drawn
  outside the group left whole; the emptied group measures and casts to
  nothing; a second pass lets nothing go twice; the level lets its
  spawners group go; the replay hides the level's vehicles for good, lets
  them go and keeps the paint its hulls wear; a page opened on a recording
  (read, not refused, not a proving ground) lets them go as its level
  loads, after the collider and the bodies and before the remaster's
  shadows, the visibility pass and the warm-up; the level's paint read before the
  release is the map handed back after, its textures whole though nothing
  draws them, each level's root its own.
- `test_replay_hull_window.py`, through `replay_hull_window_harness.mjs`, on
  real hulls of a recording of five lives: a phone builds only what comes
  within a minute; a hull the playhead leaves is let go (its guns released,
  its nodes off the scene) and what it nears is built; the hull looked out
  of is kept; it looks every 2 s, not every frame; a hull let go is built
  again, a new one, when the playhead comes back; a drag builds nothing
  ahead; a computer builds and keeps every hull; only a positive number of
  seconds is a window; the rounds strike a hull built where one was let go;
  map.html gives a phone or a tablet a minute and a computer every hull.
- `test_shared_parts.py`, through `shared_parts_harness.mjs`: a table packed
  reads back as it was built, through the tools and through the page; a
  repeated part is written once, a part once-only or short stays where it
  stands, and 1, 1.0 and true stay apart; an entry refers only to entries
  before it; a table written before is read as it was; the extractor writes
  it packed and reads it back; each shared part is one object in the page;
  the tables in this PC's trees round-trip.
- The packed tables, published on 2026-12-06 once the page that reads them
  was live (`/_v/0f6775aa594f/`), after checking that no live table had
  changed since it was packed: each live file the packed one byte for byte,
  read back by the tools and by the deployed page's own `unpackSharedTable`
  as exactly the table it replaced. This PC's copies are packed the same
  way, each from its own content, so a later publish of a whole tree sends
  no unpacked table back. A checkout older than this change misreads a
  packed table (its page takes the parts' `{"$": n}` for sounds, for a hull
  its level does not place; `audit_mod.py`'s sound audit raises): a worktree
  that links this PC's trees takes main first.
- `test_search_maps_for_bots.py`: the load asks for a level's search maps
  only when the page spawns bots, which only `?botCount=` does, and only
  the bots' code (`nav-map.js`, `bot-units.js`) reads them.
  `test_asset_retry.py`'s stall cases: a body silent after 2 bytes is let
  go and resumed whole; a slow one that keeps sending is never cut; silent
  on every try fails once the retries are spent, each request let go;
  silent while a resume skips is let go too; a page held past the window
  is not a stall; a live stream is never timed. In WebKit 26 and Chromium
  141 against a local server that sends 4 KB of 16 KB and holds the socket:
  let go at the window, asked again 0.5 s later, read whole.
- Not measured: a real iPhone. WebKit on a Mac is the same engine with the
  same split between the page and its GPU process; the limit, and how much
  of the GPU process iOS charges the page, are the phone's own.

## Quality on the fly

The owner's follow-up the same day: on every device, when a replay cannot
hold its frame rate, lower the quality on its own, with the level shown under
the bar's "..." menu where the viewer can change it.

`replay-quality.js` keeps a ladder below the viewer's own settings, each rung
a cap over OPTIONS > VIDEO and a share of the canvas's pixel ratio, all live
through `video-apply.js` `setRuntime` (nothing stored; the options screen
shows `videoApply.chosen`, the frame draws `videoApply.settings`):

| Rung | Pixel ratio | Caps |
|---|---|---|
| Full | the page's | none |
| Reduced | x0.85 | graphics 2, effects 2, no shadows, view 90 % |
| Low | x0.7 | graphics 1, effects 1, no reflections or shadows, view 75 % |
| Lowest | x0.5 (never under 0.5) | Low's, view 50 %, textures 40 % |

Anti-aliasing (the WebGL context's) and lightmaps (the level's build) are not
on it. A cap only lowers: a setting chosen below it stays.

Auto reads the median interval of the drawn frames over 4 s (at least five
frames, so a page at 1 fps is judged over five seconds; a gap over 3 s is not a
frame) while the replay
plays undisturbed: not loading, paused, dragged, hidden, or within 2 s of a
seek (`replay.seek` holds it). Under 75 % of the target (60, or a phone's 30)
it steps down one rung and waits 2 s for the page to settle. The rung is then
judged over twice the window (8 s, ten frames at least), so one stall at a few
frames a second does not read as the rung making it worse. A rung that buys
under 8 % more frames is undone and Auto stops there: the frame rate is held
down by something the ladder does not lower (a CPU busy with the round, a
display or browser capped at 30). It never steps back up on its own.

The menu's Quality row reads `AUTO · LOW` while Auto picks and the rung alone
when pinned, with the last measured rate in its title; a click steps Auto,
Full, Reduced, Low, Lowest and round, kept in this browser
(`bf42-replay-quality`). `?quality=auto|full|reduced|low|lowest` picks for
the page; `?shots` and `?dpr` (screenshots, the Shorts runner, benches) draw
at Full unless they ask, and `replayperf.cjs` asks for Full.

Checked headless on the Caen round: software GL at 1280x720 x2, Auto stepped
to Lowest as the rate rose 5, 6, 8, 10 fps; Metal at 6x CPU throttle, Reduced
bought nothing (15 fps either side), so Auto put Full back and stopped. On a
phone's screen the row cycles every rung, the canvas following (1.5, 1.275,
1.05, 0.75), and a pinned rung survives a reload. `test_replay_phone.py` runs
the governor on synthetic pages (GPU-bound, crawling at 1-3 fps, enough at
Low, CPU-bound, fast,
a phone at 26 of 30, busy only, pinned) and the cap.

### Recording draws at Full

The studio records the canvas itself (replay-clip.js `captureStream`, the
9:16 crop measured from the canvas when the take starts), so a lowered
drawing is a lowered Short. The owner, 2026-11-13: exporting and recording
a Short must be at full quality by default. So a take (replay-creator.js
`record`, Post as a Short included) calls `ctx.filming(true)` before its crop
is measured, and `stopRecording` calls it off; map.html `setFilming` then
pauses Auto, lifts its cap, and lifts a phone's lean profile (the desktop's
pixel ratio, the stored OPTIONS > VIDEO or HIGH, no 30 fps gate: the
recorder takes 60), synchronously, so the crop is the full canvas's. The
frame loop ends it if no take is running. After the take the page goes back
to the rung and profile it had, and Auto lets it settle before reading.
Anti-aliasing stays as the page was opened (a phone's off): it is the WebGL
context's.

Checked on a phone's screen pinned at Lowest (ratio 0.75, canvas 292x633): a
9:16 take drew at ratio 2, 780x1688, its source 780x1386, Auto paused, 60
frames a second; after it, Lowest again.

## A highlights file on the server

Not done. Playback needs the whole recording anyway, and what the marks and
the heat strip are made of now costs about 0.2 s of the browser's time, a
tenth of it before the round shows and the rest between frames. A second
upload would save that at the price of a derived file to keep in step with
the viewer's rules (a new medal or threshold means reprocessing every upload),
and a recording opened from disk would still work it out itself. A summary on
the server would pay only for marks on the feed's cards, which today would
mean downloading every recording.

## Rules for replay code

- Never walk `rec.lives` per frame or per player: `lifeAt`, `rootOf` and
  `soldierLivesOf` answer from the index.
- A time-ordered list is searched by halves (`latestAt`, `firstWhere`).
- A life's samples are a `SampleTrack`: read one with `keys.at(i)`, never
  `keys[i]`, and what `sampleInto` answers is read at once, never kept (the
  next call writes over it).
- A hull may not be built yet: ask `player.hullOf(life)` for one that must
  exist, `player.hullKind(life)` for what it is.
- Whatever is built per life of the round hangs under `player.root`, whose
  matrix walk visits only the visible (effects.js has the same group).
- Work over the whole round is done at the load or between frames in slices,
  never in one frame.
- A clone's dispose frees what the clone owns, never what it shares with a
  cache.
- A change meant only to be faster must leave `tests/perf/replaydump.mjs`'s
  output byte-identical.
- A tree that moves every frame (the replay's root, its bodies) walks with
  `walkVisibleOnly`: `walkShown` enters every hidden child once anything
  above has moved.
- Never keep a Web Audio source running at zero gain: a muted source costs
  the audio thread what an audible one does. Loops park
  (`engine-audio.js` `#parkLoop`).
- A phone is a viewer, not a creator: whatever a replay adds per frame is
  measured on the phone profile too (`?phone=1` on a desktop), and what a
  phone does not need to scrub and watch stays off it.
- A phone's memory is the page's limit, not the phone's: iOS reloads a page
  over it in a loop, and charges the page for its GPU process's textures
  and bitmaps. Whatever a phone holds for the round (textures, bitmaps,
  canvases, decoded sound) is measured on the phone profile in WebKit,
  page and GPU process together (`footprint`), on the heaviest level with
  a recording, and no decoded copy is kept once the GPU has it.
- A replay's load waits on nothing a replay does not use: the bots' search
  maps, names and tables load only on a page that spawns bots.
- What a page loads for every level of a mod grows with the mod, not the
  level. A mod's whole collision file, HUD pack or bank of samples is cut to
  the level, or fetched or decoded as it is first used, on a phone or a
  tablet (`collision-table.js`, `hud-sprites.js`, `prefetchSound`), and
  measured on the mod's heaviest level (FHSW Europe's Sector 318).

## Open

- The bodies' states (`rec.stances`, 15.7 MB) and the engines' records
  (13.9 MB) are still objects. The first-person HUD and weapon
  (replay-hud.js, replay-viewmodel.js) read the stances as arrays, and were
  being changed in another session when this was done.
- The frame a drag lets go on builds every body afresh: one frame of up to
  about 100 ms, as a click on the timeline has.

## Verification

- `test_replay_models.ReplayLifeIndexTests`: 14,722 indexed answers against
  the walks they replace, over a hull id reused by its respawn, seats found by
  the recorded root and by id, a kit under a hull, a death, a respawn, and a
  stand-in pushed after the first question.
  `test_replay_highlights`: the standouts read in pieces are the one-piece
  timeline. The bf1942-models suite (4,009) and the API's (706) pass.
- `replaydump.mjs`, before against after: byte-identical on five recordings
  (Wake co-op, Midway, both Bocage rounds, a 23 MB round), 38 MB of answers
  for the 45-minute one, the poses, motion, headings, moving parts and gaits
  among them since the second pass.
- In the page, before against after: the same hulls, crews, soldiers, bodies
  and props drawn at 1,300 s, 2,300 s, mid-drag and after it; paused at five
  exact instants, the same sets of hulls (their positions to the millimetre
  and their crews), props, soldiers (place, stance, seat, death) and camera.
- The GPU's geometries and textures over 300 s at 4x with seeks level off as
  the round brings in new models, the programs flat at 42. The old dispose
  kept the count lower by freeing what was still in use.
- Single player: `botfight.cjs --runs fight --realtime 30` with 16 bots runs
  clean on both builds.
