# Replay Shorts filmed in Unreal

The nightly can film its Shorts in the Unreal port (the `bfstats-unreal` checkout beside this one) instead of the page.
The page still decides everything a Short shows and says; Unreal only renders the 3D view and plays the sound.

1. **Plan.** `node scripts/shorts-runner.mjs --plan ...` runs the nightly's picker and director as ever but keeps no video.
   For each frame it writes `plan/f####.png` beside the Short's `meta.json`: the overlay layer (lower third, inset map,
   badges, cards, fades, vignette), transparent where the 3D view was, with a `bf42plan` text chunk holding that frame's
   replay time, camera, lens, where the view sat in the frame, the CSS filter, the chased round and the kill shot the round
   cam held back to fire at its landing's time (`held`: the recorded shot's time and pid, and the time it left; Unreal fires
   it then too, so its report sounds at the muzzle where the bullet cam starts). `plan.json` says how many frames, the hit and
   the poster frame.
2. **Film and compose.** `tools/bf1942-unreal/capture/film_shorts.py --plans <out>` in `bfstats-unreal` opens each recording
   in the Unreal game under its shared editor slot, films each take with the plan's clock, camera and round
   (`bf42.Replay.Script`) and the game's own sound, and lays the overlay layer over it with the plan's filter. It writes
   `short.mp4`, `poster.jpg` and `unreal.json` beside `meta.json`, and each recording's `cover.jpg`. The runner writes
   `<slug>/recording.json` for each recording it plans, so one with no Short and no cover yet is opened for its cover alone.
3. **Upload.** `node scripts/shorts-runner.mjs --upload-filmed --out=<short dir>` for each Short composed (`--replace` first
   takes down a live nightly Short of the same kill, for a suite filmed again in Unreal; the nightly's own picks are never
   live, so it never needs it), and
   `scripts/recording-covers.mjs --filmed=<out>` sends the Unreal cover of a coverless recording.

## The switch

`scripts/shorts-nightly.sh` reads the engine from `~/.config/bfstats/shorts-engine` (`unreal` or `browser`; no file is
`browser`). `SHORTS_ENGINE=browser` overrides it for one run. With `unreal`, a recording Unreal could not film (its level not
imported in the port, the editor slot still busy after `SHORTS_UNREAL_WAIT` seconds, default two hours, or a failure) is filmed
in the browser that night as before, so the night never goes without Shorts.

Switch to Unreal:

```bash
echo unreal > ~/.config/bfstats/shorts-engine
```

Back to the browser:

```bash
echo browser > ~/.config/bfstats/shorts-engine
```

The gap list against the browser, feature by feature, and the filming details are in `bfstats-unreal`'s
`features/unreal-shorts/README.md`.
