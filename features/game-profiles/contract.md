# Signed-in game profile contract

Owner: skandia. New routes below coexist with the existing retail control-file profiles.

## Authentication and integration requirement

Use the existing native device-code sign-in (`/stats/game/link`, `/stats/game/link/token`) and `Authorization: Bearer <bf42_...>`; **not** the bf42-site identity JWT. All routes use `GameToken` and require `profile:read`; adding a name additionally requires **`profile:write`**. Existing `profile:read` is read-only and must not silently gain writes. Newly consented game connections must explicitly grant `profile:write`; old connections can read but must reconnect to add names. There is no anonymous fallback, account-id parameter, or claim of verified player identity.

Registration: add `builder.Services.AddScoped<api.GameProfiles.GameAccountProfileService>();`. The existing `IClock` and NodaTime JSON configuration are reused. The existing game-token authorization registration includes `GameTokenAuthenticationHandler.ProfileWritePolicy` (`GameProfileWrite`), requiring `GameSignInRules.ProfileWriteScope` (`profile:write`). Newly issued `GameSignInRules.Scopes` and the existing consent page explicitly include linked-name changes. The profile routes add no tables; sign-in consent adds the nullable `GameDeviceCodes.ApprovedScopes` column so legacy and mixed-version approvals keep their original grants. Do not upgrade stored tokens’ scopes.

## Routes and JSON

Timestamps below are UTC ISO-8601 (`Instant`). Raw names are exact opaque identifiers: never trim, case-fold, decode, or normalize request names. `displayName`/`serverDisplayName` are display-only decoded labels. Send the selected raw alias on every stats/leaderboard request; changing the picker must issue a fresh request and discard stale responses.

### GET `/stats/game/profile/aliases?page=1&pageSize=50`

`page`: 1..1000; `pageSize`: 1..100 (default 50). Returns 200:

```json
{"items":[{"playerName":"RawName","displayName":"RawName","linkedAt":"2026-12-01T12:00:00Z"}],"page":1,"pageSize":50,"hasMore":false}
```

Lists only the signed-in account's existing `UserPlayerNames`, shared with the dashboard/export/erasure. Aliases are self-selected labels, not ownership proof; different accounts may choose the same alias.

### POST `/stats/game/profile/aliases`

Body: `{"playerName":"RawName"}`. Requires both read/write scopes. Returns 200 with the linked alias (same shape as an `items` element); idempotent for that account + exact name. Names not yet observed in `Players` are permitted by the existing store (no player FK). Reject blank, control characters, or >128 UTF-16 code units with 400; preserve all other bytes/text exactly, including spaces. No endpoint accepts another account's user id. Writes are limited to 100 linked aliases via this API (409 when full); existing larger accounts remain readable. The JSON request body is capped at 8192 bytes (413 above that limit).

Account validity is rechecked inside the same non-deferred SQLite transaction as alias lookup/count/insert. If account erasure or deactivation commits after the initial controller check but before this transaction starts, the request returns 401 and cannot recreate an erased alias. Missing, inactive, and tombstoned accounts are rejected before even an idempotent existing-alias response.

### GET `/stats/game/profile/stats?playerName=RawName&page=1&pageSize=10`

Requires that exact raw alias to be linked to the authenticated account (404 otherwise). `page`: 1..1000, `pageSize`: 1..20 (default 10). Returns 200:

```json
{
  "playerName":"RawName","displayName":"RawName",
  "summary":{"hasStatistics":true,"kills":42,"deaths":21,"kd":2.0,"rounds":7,"source":"bfstats-monthly-aggregates","mayLagRecentRounds":true},
  "recentRounds":{"items":[{
    "roundId":"round-key","startTime":"2026-12-01T12:00:00Z","endTime":"2026-12-01T12:30:00Z","isActive":false,
    "serverGuid":"server-key","serverName":"RawServer","serverDisplayName":"RawServer","mapName":"Bocage",
    "leaderboardSource":"master-observed-session-totals","isFinal":false,
    "recordingAvailable":true,"recordings":[{"slug":"abcdefghij","title":"Published replay","url":"https://replay.bfstats.io/abcdefghij"}]
  }],"page":1,"pageSize":10,"hasMore":false}
}
```

Summary sums the existing monthly aggregates for the exact alias across all stored months, not the current page; pending aggregation can yield `hasStatistics:false` and zeros. KD is null when deaths are zero (no infinity). Recent rounds come from non-deleted observed sessions joined to non-deleted `Rounds`, newest round start then round id descending. Unknown end time remains null; inactive does **not** mean a final scoreboard was recorded. Recording references use existing BF1942 public, non-missing recordings linked by `StatsRoundId`; never local files, guessed links, unlisted recordings, or an upload availability claim. At most five references per round; availability means at least one published recording reference exists, not that the round is downloadable locally.

### GET `/stats/game/profile/rounds/{roundId}/leaderboard?playerName=RawName&page=1&pageSize=50`

Requires a linked exact alias that actually appears in a non-deleted session in this non-deleted round; otherwise 404. `page`: 1..1000, `pageSize`: 1..100 (default 50). Returns 200:

```json
{"roundId":"round-key","source":"master-observed-session-totals","isFinal":false,"players":{"items":[{"rank":1,"playerName":"RawName","displayName":"RawName","score":50,"kills":20,"deaths":10}],"page":1,"pageSize":50,"hasMore":false}}
```

One row per exact raw player name; sums non-deleted sessions (rejoins), ordered score descending, kills descending, deaths ascending, raw player name ascending. `rank` is the 1-based ordinal in this observed ordering, not an official finish placement. This is always labeled master-observed, never guaranteed final. No observation history, unbounded roster, or recording payload is loaded.

## Errors

401 unauthenticated/missing or inactive account; 403 valid token lacking the required scope; 400 invalid name/pagination/body; 404 alias not linked or round unavailable to that alias; 409 alias limit/concurrent change; 413 request body too large. Error bodies use `{"message":"..."}` except authentication middleware’s standard empty 401/403 and framework validation problem details. Successful profile responses are `Cache-Control: no-store` (MVC may also include `no-cache`).
