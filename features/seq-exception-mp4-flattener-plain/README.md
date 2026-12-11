# Seq Exceptions: Mp4Flattener Warning on a progressive Shorts link copy

Webhook: `bfstats/Exceptions` at 2026-12-07 21:00:07Z.
Alert window 20:49:37Z–20:59:37Z.

## What fired

One Warning with `@Exception` on `bf42-stats-6cf8445f96-rddjm`:

`A Short's fragmented video was kept as it came`

```
System.IO.InvalidDataException: a moov with no mvex
  at api.Shorts.Mp4Flattener.TracksOf
  at api.Shorts.Mp4Flattener.PlanAsync
  at api.Shorts.Mp4Flattener.FlattenAsync
```

TraceId `73b6a359d301f3061cd992b43abd6ccc`. `PUT /stats/shorts/eqx3m2nzue/link-video`
from `node` (scripts/action-roll.mjs), 38,953,802 bytes, HTTP 200 in 14,208 ms.
Quota SELECTs 0–1 ms; UPDATE `LinkVideoBytes` 0 ms. The wall is `ReceiveAsync`.
The Short was stored (`Short eqx3m2nzue has a new Link video`).

Seq `bfstats/Exceptions` is `(is_bot = false AND @Exception is not null) OR
@Level in error/fatal`. `LogWarning(ex, …)` pages it even though the level is
Warning and the request succeeded.

## Why "a moov with no mvex"

The action-roll link copy is ffmpeg `libx264` with `-movflags +faststart`:
`ftyp`, a full `moov`, one `mdat`. No `mvex`, no `moof` fragments. Discord
needs that layout (features/replay-shorts, "Studio shares embed in Discord").

`SetLinkVideoAsync` always calls `FlattenAsync`. `PlanAsync` parsed the `moov`
and called `TracksOf`, which requires `mvex` (the fragment defaults). A
progressive file is not fragmented; the documented contract is return null
("needed nothing"). Throwing turned that into the catch that logs the Warning
with the exception attached.

The same throw fired on a second `FlattenAsync` of a file the flattener had
already rewritten (the rewritten `moov` has no `mvex` either). The existing
test flattened twice and did not notice, because it used the logger only to
print lines on a failed first pass.

## Fix

Skip `TracksOf` when the `moov` has no `mvex`. `PlanAsync` then returns null
(`fragments == 0` / `tracks.Count == 0`) and `FlattenAsync` returns false
with no log. A cut-off fragmented file still throws from a later box read
and still logs the Warning.

Do not change `ReceiveAsync` / `PlacePart` / `SetLinkVideo` / `FlattenAsync`'s
catch for files it truly does not understand. Do not live-probe
`PUT /stats/shorts/{slug}/link-video`.

## Sibling Slow (not this pager)

The same PUT is Slow `ElapsedMilliseconds >= 10000` (14.2 s body wait) plus
`GET /stats/shorts/eqx3m2nzue.hd.mp4` 156,411,306 bytes / 10.3 s / HTTP 200
(body send). Same class as the 20:53–20:58 shorts parts uploads of this take.
No SQLITE_BUSY. No HTTP 5xx. Collection `#10260 20:58:49 90 / 5198ms`. Hourly
last 20:13:14. Live lastUpdated 21:01:15, 90 servers.
