# Capture countdown in recordings

During a capture, the viewer shows the seconds left at the foot of the pole.
The holder's flag stays at full height until the recording marks the point
neutral. A neutral pole stays bare until the recording gives it an owner.
A cancelled capture simply clears the countdown. Flags still wave normally.

Player feedback on 2026-12-15 led us to remove the raising and lowering
animation introduced for T-0015.3 on 2026-11-29. The images in `shots/` show
that earlier version.

## What drives the display

- `replay-round.js` reads recorded ownership changes (`cp`) and calls
  `capture.js`'s `hoistCaptureFlag` to change the flag.
- `capture-rings.js` supplies capture progress in all replay modes. Server
  recordings supply timers (`cpt`, read by `replay-capture.js`). Client
  recordings use the estimate from player positions. See
  [AI-100 and NET-16](../bf1942-engine-reference/ledger.md).
- `map.html` calls `flag-pole-timer.js` after `captureRings.tick()`.
  The label sits 1.1 m above the base, uses the team's map colour, rounds
  seconds up and disappears beyond 300 m. The timer has no role in live play.

## Verification

Run `python3 tools/bf1942-models/tests/test_flag_pole_timer.py` to check
the countdown, label position, visibility, cleanup and unchanged flag height
and ownership.

With the Hellendoorn server recording at
`tools/bf1942-models/viewer/replays/hellendoorn-5txd9vj8ap.ndjson`, run
`python3 tools/bf1942-models/serve_viewer.py` and then run the browser check
from the repository root.

```sh
OUT=/tmp node features/replay-flag-pole/pole_probe.mjs http://localhost:5273 webgl
OUT=/tmp node features/replay-flag-pole/pole_probe.mjs http://localhost:5273 remaster
```

Both renderers kept the flag anchor at 8.2 m through these changes.

| Point | Recording time | Flag | Countdown |
|---|---|---|---|
| Hellendoorn | 96 s, then 105 s | Bare through a cancelled capture | 9s, then hidden |
| Hellendoorn | 112.5 s, 116 s, 119.5 s | Bare | 9s, 5s, 2s |
| Hellendoorn | 125 s | Axis | Hidden |
| AxisBase | 659.5 s | Axis | 5s |
| AxisBase | 669.5 s | Bare | 5s |
| AxisBase | 675 s | Allies | Hidden |
