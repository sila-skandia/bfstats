# Shared profile UI — first slice

The existing bfstats.io player-details page is the design and data reference. Do not extend the first bitmap-font prototype as a separate visual product.

## Source of truth
- `ui/src/views/v4/PlayerDetailsV4.vue`: identity, lifetime kills/deaths, K/D and playtime strip.
- `ui/src/styles/modern-minimal.css`: the first `.mm` block only. Alternate/seasonal palettes must not overwrite the base export.
- Geist and Geist Mono are already the web fonts. This study embeds their installed OFL Latin WOFF2 assets and includes the license. Native font assets/rendering are not changed.
- `ui/src/services/playerStatsApi.ts`: `GET /stats/players/{exact encoded name}`.
- `ui/src/services/serverDetailsService.ts`: `GET /stats/rounds/{roundId}/report`.
- `ui/src/services/recordingsService.ts`: `GET /stats/rounds/{roundId}/recordings`.

## Deliverable and boundaries
`index.html` is a self-contained design study, mirrored as native design-study `player-profile/v2.html`. In-game / Web / Tokens switch the presentation of the same components. The web switch is a proposed shared first slice, not a copy of every existing website module or a deployed replacement page.

`tokens.json` is an extracted draft, not a production design system already wired into both renderers. Keep web CSS authoritative until a tested export/import path exists. Vue and native Unreal remain separate renderers; do not embed a website to achieve token reuse.

First slice: linked-name selector, lifetime kills/deaths, K/D, playtime, recent rounds, inspected round and last observed scoreboard. Game panes scroll inside the viewport; web uses document scrolling. Larger game row type is a platform adapter, not another colour palette.

Army/arsenal displays, streaks, current form, achievements, social modules and seasonal promotion are intentionally omitted from this iteration. Do not populate unavailable values with invented data.

`reference-snapshot.json` contains bounded real public data read from bfstats.io, including six recent sessions and one round's last observed scoreboard. This is not a live signed-in account. The linked-name selector has one real reference name; sign-in/state controls only simulate UI states. Watch remains disabled because local-disk discovery is not wired in the HTML. Recordings are reported absent only for the round whose recordings endpoint was actually checked; other rounds say not checked.

## API alignment before native implementation
Keep mandatory native authentication and exact linked-name authorization, but delegate stats computation to the existing player-detail service rather than maintaining a second aggregate query. Reuse `IPlayerStatsService.GetPlayerStatistics` and the existing rounds/report read service. The first native adapter currently sums monthly rows independently; reconcile it before adding more fields.

Concrete alignment work before the next native pass:
- Website lifetime kills/deaths/playtime come from its canonical profile service. The new game summary omits playtime, although the data already exists; expose it through the shared projection rather than inventing an enrichment metric.
- `totalSessions` counts nondeleted player sessions, not monthly `TotalRounds`. Do not relabel one as the other.
- `recentSessions` is the latest ten sessions by last observation. Paginated round history instead uses `GET /stats/rounds` with plural `playerNames`, round start ordering and distinct rounds. The six sessions in this bounded study happen to have distinct round IDs; that is asserted by the study test, not assumed generally.
- The existing `/stats/rounds/{roundId}/report` exposes timestamped observed scoreboards with teams. The first game leaderboard sums sessions by alias instead. Reuse the report projection and retain `last observed / not guaranteed final`; session sums and snapshots are not interchangeable.
- The website's current zero-death K/D fallback displays kills to two decimals. The prototype now follows that existing rule and tests it. The earlier native API's null ratio still needs adapter alignment; no production endpoint was changed here.
- W/L in the existing session contract is inferred from ticket/team evidence, not authenticated final match truth. Do not raise it to a verified result when porting the UI.

Profile reads should be one authorized projection of the existing services. Alias writes, public recording references and private recording extraction remain separate concerns. Do not copy unrelated wrapper bugs into the native adapter: the round filter is `playerNames`, and round-list pagination must follow the actual response fields, not a guessed `currentPage` alias.

## Verification
The public player and round requests returned 200. Prototype JS passes node syntax checking. Browser checks exercise real snapshot totals, round selection, scoreboard expansion, web/tokens variants, signed-out/loading/error/empty states and retry without runtime errors. Viewports checked: 1440×1000, 1280×720 and 390×844. Evidence is retained in the native repository's `artifacts/local-evidence/player-profile-v2/`.

No website production page, native HUD source, installed module, API deployment, private database configuration or production data was changed in this design iteration. Keep the previous study and native candidate for comparison until this direction is approved.
