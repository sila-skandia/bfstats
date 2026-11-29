# The flag on its pole as the capture's clock, in replays

Status: **built** 2026-11-29. The page's own addition, not retail's, asked for
by the owner on T-0015.3 (`features/browser-play-feedback-2026-11-29`). It
replaces the Objective rings that used to count a Conquest flag's capture
down. Those rings are now drawn only in ObjectiveMode
(`features/capture-progress-rings`).

## What retail does

Nothing on the pole. The server runs a capture as two timers.
`ControlPoint::gettingControl` 0x08283f20 counts the get timer (+0x16c) down and
`losingControl` 0x08284030 counts the lose timer (+0x168) down, and both set the
state (+0x17c). They touch nothing else. No timer reaches a client (NET-16).
When a point changes hands, the client swaps the whole cloth mesh
(`setTeamGeometry`, `capture.js` `hoistCaptureFlag`). So a retail player sees a
flag change colour in one frame and never sees it move.

## What a replay draws

- **Being run down:** the holder's cloth comes down the pole, from the top
  to the foot, over `timeToLoseControl`.
- **Being taken:** the taker's cloth goes up from the foot over
  `timeToGetControl`. On a neutral (bare) pole it is the taker's cloth that
  rises.
- **Seconds left:** a label at the pole's foot shows them, rounded up, in the
  side's map colour (`MINIMAP_TEAM_TINT`). It is drawn over the scene and is
  hidden beyond 300 m.
- **When the capture stops:** the cloth goes back to the top in the holder's
  colours, whether the capture landed or failed. The recorded change of
  owner is still `hoistCaptureFlag`'s, on the frame it lands.

Where the progress comes from is what the rings used:

- In a server recording it is the server's own timers (`cpt` rows,
  `replay-capture.js`).
- In a client recording it is the estimate over the players' positions
  (`capture-rings.js` `createCaptureEstimate`).

`capture-rings.js` `progressFor` gives it ungated by mode. Live play, solo or
in a room, is untouched.

The cloth hangs from one anchor per pole (`<point>_flag`, kind `flagAnchor`,
at the point's flag height, 8.2 m on the flagbase poles). Every side's cloth
is skinned to that anchor's joints, so the slide moves the anchor and the
swap is `showTeamCloth`. On a level baked before team cloths, the pole keeps
the cloth it has: it still slides, but its colours do not change before the
capture lands.

Code: `viewer/flag-pole-slide.js`, called once a frame after
`captureRings.tick()` (`map.html`). Ours, and labelled in the code:

| Value | What it is |
|---|---|
| `POLE_FOOT` 1.8 m | the anchor's lowest point, so the 1.4 m sheet clears the ground |
| `LABEL_HEIGHT` 1.1 m | how high above the pole's foot the label stands |
| `LABEL_RANGE` 300 m | the distance beyond which the label is hidden |

## How it was checked

- **Unit test:** `tools/bf1942-models/tests/test_flag_pole_slide.py`. It checks
  lowering, the neutral pole, raising, the capture landing, and the pole
  going back as it was when the replay ends.
- **Real page:** a headless run of the Hellendoorn server recording
  `5txd9vj8ap` (`pole_probe.mjs`). `XP2_HELLENDOORN` is neutral, and the Axis
  take it from 110.9 s to 120.9 s.

  | Time | Anchor height | Label |
  |---|---|---|
  | 105 s | bare pole | none |
  | 112.5 s | 2.87 m | 9s |
  | 116 s | 5.11 m | 5s |
  | 119.5 s | 7.35 m | 2s |
  | 125 s | flown at the top | none |

  Frames are in `shots/hellendoorn_taken_webgl.png` and
  `shots/hellendoorn_taken_remaster.png` (WebGPU).
