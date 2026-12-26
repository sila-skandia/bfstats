# Native game profile: linked account names + public website reads

Owner: skandia. The approved architecture reuses existing website endpoints. **There is no authenticated statistics, recent-round, or scoreboard feed.** Native login gates the UI and manages linked aliases; player/round/report/recording data remains public. The existing retail control-file profile API (`GameProfilesController`/`GameProfileService`) is independent and unchanged.

The exact native route and response contract is [native-v2-contract.md](native-v2-contract.md).

## Existing linked-name routes, not a second alias store

- `GET /stats/auth/player-names`: existing `AuthController.GetPlayerNames`, current account only; returns an array of `{id,playerName,createdAt,player}` ordered by creation time. `player` may contain existing website enrichment or be null. No native pagination envelope or `linkedAt`/`displayName` fields are added.
- `POST /stats/auth/player-names`: existing `AuthController.AddPlayerName`, body `{"playerName":"RawName"}`. Existing exact link -> 200; new link -> 201. Both use the existing `UserPlayerNameResponse`. Unknown/unobserved player names are allowed. Preserve the single-name action's exact raw text; bulk is not exposed to game tokens.

Only these two actions explicitly accept `Bearer,GameToken`. The default authentication scheme and unrelated `/stats/auth/*` actions are unchanged. Native `Authorization: Bearer <bf42_...>` uses existing device-code sign-in (`/stats/game/link`, `/stats/game/link/token`), **not** the bf42-site identity JWT. Website JWT behavior is preserved.

Native GET requires `profile:read`; POST requires both `profile:read` and `profile:write`. Read-only existing connections must reconnect and explicitly consent before adding aliases. Do not silently upgrade stored token scopes. Aliases are self-selected labels, not verified player ownership; different accounts may select the same raw name. No account-id parameter is accepted.

A small `GameLinkedNamesAccessAttribute`/filter adds game-only scopes/admission around the existing actions. Successful aliases responses have `Cache-Control: no-store`. Native requests reject missing/inactive/tombstoned accounts; POST rechecks account validity inside the same non-deferred SQLite transaction as the existing alias lookup/write. Erasure/deactivation committed before that transaction cannot recreate aliases. The previous native write limits remain: at most 100 links (existing idempotent names allowed at the limit), nonblank names <=128 UTF-16 code units without controls, and <=8192-byte bodies including chunked requests. Native errors: 401 account/token invalid, 403 missing scope, 400 malformed name/body, 409 native limit/contention, 413 oversize body. The website path retains its existing validation/write behavior.

## Public statistics and replay

Use existing `GET /stats/players/{playerName}`, `GET /stats/rounds?playerNames=...`, `GET /stats/rounds/{roundId}/report`, and `GET /stats/rounds/{roundId}/recordings`; see the native contract for their **existing**, non-wrapper shapes and caveats. Sessions are not rounds. Render the last canonical report snapshot as observed, never guaranteed-final, preserving rank/team/teamLabel/timestamp; unavailable selected-player observations must not become invented zeros.

## Scoped cleanup / composition

The unpublished `GameAccountProfileController`, `GameAccountProfileService`, wrapper-only DTOs and corresponding feed tests have been removed after the existing alias path's native compatibility was exercised. Removed Program registration: `builder.Services.AddScoped<api.GameProfiles.GameAccountProfileService>();`. **No new registration is needed**: MVC TypeFilter resolves the existing scoped `PlayerTrackerDbContext` for the compatibility filter. Default authentication, existing game policies/consent, private RecordingStats ingestion/storage, account erasure, primary migrations and recording upload routes are unchanged.
