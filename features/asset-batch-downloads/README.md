# Browser load performance and asset prefetch

What opening a level in the browser costs today, measured on the live site, and
what was changed: the page now reads the level's own asset list and asks for all
of it at once instead of discovering the files one glb at a time.

Everything below was measured on 2026-10-20 against `play.bfstats.io` from
Skandia's laptop, opening the 2:16 vanilla Aberdeen replay
(`/stats/recordings/bcv83r7jc8.ndjson`), with the browser cache cleared first.

## What one replay open asks for

| | requests | unique files | bytes (unique) |
|---|---|---|---|
| textures (`/textures/**/*.webp`) | 672 | 310 | 35.3 MB |
| HUD and shared art (`/maps/_shared/**/*.png`) | 535 | 521 | 4.4 MB |
| audio (`/maps/_shared/**/*.mp3`, `/models/sounds/`) | 187 | 187 | 2.5 MB |
| glb (`/glbs/*.glb` and `/models/**/*.glb`) | 73 | 62 | 5.2 MB |
| json (manifests, scene, reports) | 80 | 61 | 1.0 MB |
| page modules (`/play`, `/vendor`, root `.js`) | 360 | 356 | 3.4 MB |
| **total** | **1,920** | **1,516** | **51.8 MB** |

The 1,920 request count is with the cache disabled, which also disables
in-flight coalescing: 103 URLs are requested twice for 404 extra requests and
16.8 MB of duplicated transfer. A real first visit transfers the 51.8 MB of
unique files.

Timing of the same load:

- The first 240 requests start inside the first second (page shell, then the
  scene). Asset traffic then runs in waves until 21 s: bursts of 140 to 185
  requests in flight at 6 s and 8.5 s, separated by gaps where the page has no
  textures outstanding because it has not parsed the glb that names them yet.
- Last asset response lands at 63 s (the tail is a trickle of sounds and
  reports while the replay plays).
- Bytes completing inside the 1.5 s to 21.5 s window run at 3.0 MB/s.
- Per-request latency, from `PerformanceResourceTiming`: textures p50 235 ms,
  p90 842 ms; glb p50 483 ms; json p50 486 ms; page modules p50 170 ms.

Compare that with the floor. The same 310 textures, fetched straight from this
machine with `curl`/`urllib` at 4, 16 and 48 parallel, move 35.3 MB in 6.3 s,
8.0 s and 5.4 s. The link tops out at about 6 MB/s and does not care about the
request count. Bytes are about 6 s of that load; the page spends about 20 s,
and the difference is the dependency chain in the page, not the network.

## The pipe the bytes come down

The edge caches what it is configured to cache, and the configuration is
extension-based:

```
$ curl -sI https://play.bfstats.io/textures/3a/3a81b1e3....webp
cf-cache-status: HIT            cache-control: public, max-age=31536000, immutable
ttfb 54 ms

$ curl -sI https://play.bfstats.io/maps/aberdeen/scene.glb        (8.9 MB)
cf-cache-status: DYNAMIC        cache-control: public, max-age=300, s-maxage=86400
ttfb 497 ms

$ curl -sI https://play.bfstats.io/glbs/90d09c2d....glb
cf-cache-status: DYNAMIC        ttfb 502 ms

$ curl -sI https://play.bfstats.io/maps/maps.json
cf-cache-status: DYNAMIC        ttfb 504 ms
```

`nginx.conf` sets `s-maxage=86400` on `/models/` and `/maps/` and
`immutable` on `/textures/` and `/glbs/`, but Cloudflare only applies its own
extension list without a rule, and `.glb`, `.json` and `.ndjson` are not on it.
Every glb and every json request reaches the single Hetzner node through the
tunnel, at 0.45 to 0.50 s time to first byte instead of 0.05 s. That is 62 glb
and 61 json requests per level open, each of them an origin round trip, so
about 5 MB of the 52 MB comes off the node for every viewer.

Warm visits are cheaper but not free. A second open with the browser cache
enabled made 904 network requests and transferred 0.28 MB: nearly all of them
are 304 revalidations (`/maps/` is `max-age=300`, and every page module is
`no-cache` by design, so a deploy cannot leave a stale module against a fresh
page). 904 round trips at 50 to 500 ms each, in waves, is what a returning
player waits through.

## Why a batch endpoint is not the fix

The obvious answer is a server endpoint that answers a list of paths with one
response. It does not fit this deployment:

- The mesh container has a 64 Mi memory limit (`deploy/app/mesh-deployment.yaml`,
  and `deploy/PRODUCTION_ISSUES.md` records what happens when that is
  overrun). Concatenating a batch means holding it in a buffer, and nginx's
  njs runtime has nothing better than a full in-memory copy. Three concurrent
  4 MB batches would eat a third of the container.
- A dynamic batch response is uncacheable by definition (a query string, an
  unknown type), so every batch would be served from the origin. Textures are
  the one asset class the edge caches well today (HIT, 54 ms), and this change
  would move 35 MB per view onto the node.
- It still transfers the same bytes. On the 6 MB/s link measured above, the
  request count is not what costs the 14 extra seconds.

What works with both constraints is a list of files that already exist as
static, immutable, edge-cacheable objects, asked for in parallel as early as
possible. That is what the page does now.

## What changed

`viewer/asset-prefetch.js` reads `<maps>/<level>/assets.json` as a level
opens, and fetches everything it names at low priority with
`cache: 'force-cache'`, up to 64 at a time, into the browser's HTTP cache. The
page's own loads then find each texture and glb already there, so the requests
all leave at once instead of in the level's dependency waves.

`tools/bf1942-models/capture_level_assets.mjs` writes that file. The set
cannot be derived from the tree offline without re-implementing the page's
model resolution (which mod tree, which level paint, which cockpit or wreck
variant, which pose), so the capture records it from the page itself: one
headless local load of the level, every same-origin asset response kept,
written as root-absolute paths so the prefetch's request is the same URL the
page will later ask for and therefore a cache hit.

```
python3 serve_viewer.py 5299 &
node capture_level_assets.mjs --level aberdeen --base http://127.0.0.1:5299
node capture_level_assets.mjs --level berlin --base https://play.bfstats.io \
  --url 'https://play.bfstats.io/map.html?mod=bf1942&map=berlin&replay=/stats/recordings/4xhtpkm8bv.ndjson'
```

`--url` captures whatever page shape the level is served through. A replay
loads the vehicles and poses a plain open does not, so capture the shape people
open. `viewer/maps` is volume-only, so the manifest publishes like any other
level file: `scripts/publish-mesh-delta.py maps --hash`.

A level with no `assets.json` loads exactly as before, and any entry that
fails only costs that entry. Aberdeen's plain capture came out at 892 files and
57.0 MB (the level's own files plus the shared HUD and sound art the page
touches while it loads); the replay-shaped one at 1,174 files and 53.3 MB,
including all 318 textures the replay asks for.

## Measured effect

First the shipped numbers, measured on `play.bfstats.io` minutes after the
deploy (d8b1e57), Aberdeen replay, browser cache cleared, edge cache warm:

| | shipped, with the manifest |
|---|---|
| `assets.json` fetched at | 4.4 s |
| textures, by second started | 6: 206, 7: 437, 9: 282 |
| texture responses served from cache | 607 of 925 |
| last texture response | 10.0 s |
| last response of any kind | 11.2 s |
| requests over 4 s | 1 |

Against the same replay before the change (50.7 s and 53.5 s on the same
figures), the texture set lands in one burst and the level's slowest single
file is a shade over 4 s rather than tens of seconds.

One caveat from the first run after the deploy: the pipeline purges the
Cloudflare cache, so the first visits served every HUD png, lightmap and tree
sheet cold from the node. That run took about two minutes to finish loading,
with hundreds of requests of 5 to 37 s. That is the deploy purge, not the
prefetch, but a cold edge and the prefetch together do put 1,174 requests on
the node at once, so a post-deploy spot check is worth doing on any change to
the concurrency here.

Before shipping, the mechanism was measured the same way with a script that
does what the module does (read the manifest, fetch every entry at
`cache: 'force-cache'`, `priority: 'low'`, 64 at a time) injected into the live
page at 5.5 s:

| | no manifest | manifest prefetched |
|---|---|---|
| resource entries | 1,899 | 2,572 |
| network requests | 1,510 | 1,755 |
| transferred | 51.7 MB | 52.3 MB |
| texture requests, by second started | 7: 165, 9: 88, 10: 54, 11: 18, 14: 71, 15: 190, then 36 to 50 s | 8: 210, 9: 353, 11: 213, 12: 53, 13: 16 |
| last texture response | 50.7 s | 13.4 s |
| last response of any kind | 53.5 s | 15.1 s |

The bytes are the same, which is the point: the twenty-second texture storm
and the thirty seconds of trickle after it were the page waiting on its own
dependency chain, and asking for the set up front removes that wait.

Local A/B runs are useless for this, for the record: `serve_viewer.py` is
HTTP/1.1, so the browser caps it at six connections and the prefetch queues
behind its own first six requests. With 80 ms of emulated latency the local
baseline reproduced the production shape (waves at 6, 9, 10, 13 and 15 s) and
the prefetch made no difference at all, because the server could not carry the
requests any faster than the page was issuing them.

## The edge and the deploy purge

The deploy itself was half the problem, so it changed too (same commit as
this doc's follow-up, `da013398`).

Every viewer deploy purged `mesh.bfstats.io` and `play.bfstats.io` whole. That
existed to invalidate about 375 code files the edge was allowed to hold for a
day (`CDN-Cache-Control: max-age=60, stale-while-revalidate=86400`), and it
took every texture, glb, level and vendor file with it. The first visits after
today's deploy spent about two minutes on requests of 5 to 37 s each, because
one node was refilling thousands of files.

The code files now send `CDN-Cache-Control: public, s-maxage=60,
must-revalidate`, so the edge holds each for a minute and then revalidates
against nginx, which answers 304. No stale copy can be served, a deploy is
live in every PoP within a minute of the rollout, and the purge is gone from
the mesh stage. The UI stage's `purge_everything` is scoped to the UI hosts
now, since the zone carries mesh and play as well. Verified live after the
rollout: `/map.html` and every module answer `cache-control: no-cache` with
`cdn-cache-control: public, s-maxage=60, must-revalidate`, `/textures/` and
`/maps/_shared/` stay `HIT`.

`/maps/_shared/` (HUD art, fonts, loading pictures, sounds, the shared tables)
also moved from `max-age=300` to `max-age=3600` in the browser. Those files
change when an extractor runs, not when a level is re-baked, and their
revalidation was most of the 904-request warm load.

One thing this does not fix, because it is a Cloudflare setting and not a
header: `.glb`, `.json` and `.ndjson` are still `DYNAMIC`, so every glb and
every manifest still reaches the node. A Cache Rule on the zone, matching
`(http.host eq "play.bfstats.io" or http.host eq "mesh.bfstats.io")` and
setting cache eligibility on with edge TTL "respect origin", would take those
off the origin and cut their time to first byte from 0.5 s to 0.05 s.

## What the remaining ten seconds are

About 52 MB at the 6 MB/s this laptop gets from the edge is 8.7 s of pure
download, so the floor for this level on this link is around nine seconds.
Everything left above that is the page's own work plus the edge rule in item 1
below. The only way past it is fewer bytes, see item 4.

## Retries

A failed download used to be final. three gives a material whose texture
failed no map, so it draws white. On a connection that dropped out for a few
seconds, a level opened with white buildings, no rivers (the water textures)
and flat ground (the detail texture). It looked like a broken bake while every
file on the server was intact (2026-11-02, Meuse River Line on a stalling
line).

`viewer/asset-retry.js`, installed first on every viewer page by
`asset-retry-install.js`:

- Wraps `fetch`. A GET or HEAD that throws, or answers 5xx, 408, 429 or one of
  Cloudflare's 52x, is retried after 0.5, 1.5 and 4 s. A 404 or any other final
  answer is returned at once, so optional-file probes stay fast. POSTs and
  aborted requests are never retried.
- Resumes a body that breaks part way. It asks for the file again and skips the
  bytes already delivered, so the reader and its progress bar see one stream.
  This only happens for a static file (ETag or Last-Modified) whose second copy
  carries the same validator. A live stream or event stream passes through
  untouched.
- Treats such a body that sends nothing for 20 s (`STALL_MS`) as broken: the
  request is let go (its reader cancelled, which ends it) and resumed as above.
  A dead connection does not always error. WebKit sat 45 s on a 16 KB search
  map whose body stopped after 4 KB (a phone replay of FHSW Europe's
  Stalingrad Urban Area, 2026-12-06), and a browser with no read timeout of
  its own waits on the socket. A slow stream that is still alive gets bytes
  well inside the window. A timer that fires a quarter of the window late was
  held by the page itself (a long task, a tab in the background), so the wait
  starts over rather than cutting a stream that kept sending. API answers and
  live streams carry no validator and are never timed.
- Replaces three's `ImageLoader.load`, which handles loose textures, cube maps
  and glb textures on browsers without `createImageBitmap`. An `<img>` cannot
  see a status, so after an error it sends a HEAD: 404/403/410 fails at once,
  anything else is retried. The loading manager still counts one file per
  image.

Measured headless on Meuse River Line, with the first request of every third
texture aborted (297 dropped): 292 textures failed to load without the module,
none with it. `tests/test_asset_retry.py` covers the contract.

The stall, against a local server whose first answer sends 4 KB of a 16 KB
file and then holds the socket open, with a 3 s window: WebKit 26 and
Chromium 141 both let the silent request go at 3.0 s (the server saw its
socket close), asked again 0.5 s later and read the file whole and correct at
3.5 s.

## Still open

1. Edge cache rule. A Cloudflare Cache Rule for `play.bfstats.io` and
   `mesh.bfstats.io` set to cache everything and respect origin headers would
   take the 62 glb and 61 json requests per level off the origin and cut their
   time to first byte from 0.5 s to 0.05 s. This is configuration, not code,
   and it is the largest single win left.
2. Cache lifetimes for level art. `/maps/` at `max-age=300` makes a returning
   player revalidate 631 shared files. The HUD pack and the level's json are
   content-stable between deploys; a longer browser TTL with a cache-busted
   name (or a purge on publish, which the pipeline already does) removes most
   of the 904 warm requests.
3. Fewer requests, if that is still wanted. With the prefetch in place the
   page asks for the right thing at the right time, so a per-level pack becomes
   a pure request-count change: chunked (4 MB) static files written beside the
   level, served immutable, consumed through a `LoadingManager` URL modifier.
   It needs the Cloudflare rule from item 1 to be worth anything, because a
   pack file is an unknown extension and would otherwise be DYNAMIC.
4. Bytes. 35 MB of the 52 MB is lossless WebP textures. Nothing on the request
   side changes what a 10 Mbit phone spends: lossy WebP or KTX2 at the same
   look would cut that several times over, and it is the only remaining lever
   for a bandwidth-bound client.
5. Page modules. 356 module requests, all revalidated on a warm visit. A
   single bundled build would take that to a handful, at the cost of the
   per-file debugging this tree is built around.

## Non-goals

- Re-baking or re-publishing any level. The change reads a file that sits
  beside the level and falls back when it is absent.
- A dynamic batch API in the mesh pod. The memory limit rules it out, see
  above.
- Touching the texture codec. That is item 4, and it changes every glb's
  bytes.
