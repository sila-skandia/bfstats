# Game sign-in: BF1942 Remastered connects to a bfstats.io account

BF1942 Remastered (the Unreal game, `bfstats-unreal`) lets a player who signs in
with bfstats.io view their linked player statistics, synchronize aliases and upload
recordings. Playing stays anonymous. Explicitly consented stats uploads
are separate from sharing a replay publicly: derived player and round statistics
are public, but recording files and uploader identity are not exposed. The server
keeps extracted gameplay data, not the recording file. The game never sees a password
and has no embedded browser.

Chosen 2026-12-02: the device-code flow (RFC 8628), not the relay's loopback
hand-off (features/app-sign-in). A game can't count on a free local port or a
firewall that lets the browser reach it, and a short code also works when the
browser is on another device (a phone).

## The flow

1. The game calls `POST /stats/game/link` with the computer's name and gets a
   secret device code (kept by the game), a short user code (`BCDF-GHJK`), the
   verification address and the poll interval.
2. It shows the code, opens `<site>/link?code=<user code>` in the player's
   browser and shows the address as text too.
3. `/link` on the site requires the normal sign-in. It shows "Connect BF1942
   Remastered on <device> to your account?", the code and what the game can
   do. Before Connect, it discloses: "Derived player and round statistics are public."
   It also explains that recording files and uploader identity are not exposed;
   stats extraction does not publish the recording. Connect approves; Cancel denies.
4. The game polls `POST /stats/game/link/token` every `interval` seconds. Once
   approved it gets a long-lived token (`bf42_...`) scoped to
   `recordings:upload profile:read profile:write stats:upload`, and the account's
   id, public name and actually granted scopes. Existing tokens retain their stored grants.
5. The game uploads with `POST /stats/game/recordings` (the feed's own upload,
   multipart, the same checks) and signs out with `POST /stats/game/sign-out`.
6. The dashboard's Signed-in apps tab lists "Connected games" with Remove.

## API contract

All under `stats/game`. The game sends no cookies.

| method | path | auth | body | answer |
|---|---|---|---|---|
| POST | `/link` | none, 10 per 10 min per address | `{ device }` | `{ deviceCode, userCode, verificationUri, verificationUriComplete, expiresIn, interval }` |
| POST | `/link/token` | none, 300 per 10 min per address, and the per-code interval | `{ deviceCode }` | 200 `{ accessToken, tokenType: "Bearer", scope, user: { id, name } }`, or 400 `{ error, message }` |
| GET | `/link/{userCode}` | the site's Bearer, 30 per 10 min per account | | `{ userCode, device, expiresAt }` |
| POST | `/link/approve` | the site's Bearer and the site's origin | `{ userCode, consentVersion: 1 }` | same as above; 409 `consent_changed` for a stale consent page |
| POST | `/link/deny` | the site's Bearer and the site's origin | `{ userCode }` | same as above |
| GET | `/connections` | the site's Bearer | | `[{ id, device, scope, createdAt, lastUsedAt }]` |
| DELETE | `/connections/{id}` | the site's Bearer | | 204 |
| GET | `/me` | game token with `profile:read` | | `{ id, name, scope }`, no-store |
| POST | `/recordings` | game token with `recordings:upload` | multipart as `POST /stats/recordings` | 201, the recording's detail |
| POST | `/sign-out` | game token | | 204 |

Token errors are RFC 8628's: `authorization_pending`, `slow_down` (the
interval grows by 5 s each time), `access_denied`, `expired_token`, and
`invalid_grant` for an unknown or already-claimed device code. The site's code
look-ups answer 400 for a malformed code, 404 for an unknown one, 410 once it
has expired and 409 once it was approved or denied.

## Rules

- **Consent rollover:** approval requires the explicit current consent-page version.
  `GameDeviceCodes.ApprovedScopes` freezes grants in the same conditional update as
  approval; token exchange never substitutes current defaults for old approval.
  Legacy and old-instance approvals leave it null and receive only
  `recordings:upload profile:read`, including mixed-version rollouts.
  A stale consent page must reload before it can approve. The additive nullable
  consent column is the only primary-schema change; observation data stays separate.
  Stats uploads require `stats:upload`; alias writes require `profile:write`.
  See [profile routes](../game-profiles/contract.md) and
  [private ingestion](../recording-stats/README.md).

- **Codes:** ten minutes. The user code is eight letters from RFC 8628's
  base-20 consonant alphabet (`BCDFGHJKLMNPQRSTVWXZ`, about 34 bits), typed
  in any case with or without the dash. Both codes are stored only as SHA-256
  and compared in fixed time after the indexed look-up.
- **Once:** approve and deny are one conditional update each (only while the
  code is undecided), so a code is decided once; the poll that takes the token
  claims the code with another (`ClaimedAt` still null), so a device code
  yields one token.
- **The token** is 32 random bytes with a `bf42_` prefix, stored as SHA-256,
  with its scopes. Its scheme (`GameToken`) is not the default one, so only the
  endpoints that name it accept it; every other endpoint sees a string that is
  not a JWT and answers 401, and the game endpoints refuse a site JWT. The JWT
  handler leaves a `bf42_` header alone rather than parse it. Each game
  endpoint's policy requires its scope claim. The principal carries no role.
- **CSRF:** approve and deny need the site's Bearer header (which a cross-site
  page cannot send) and the same Origin/Referer check as the cookie
  endpoints (`Cors:AllowedOrigins`; with it unset, as in local dev, any origin
  passes, as for the cookie endpoints).
- **Revocation:** sign-out, Remove on the site and account erasure revoke or
  delete the token; the next call with it is a 401, which the game reads as
  "signed out here". `lastUsedAt` is written at most every five minutes.
- **The public name** is the username, else the first linked player name, else
  `Account <id>`; never the address.
- **Housekeeping:** each start deletes up to 100 of the oldest codes that
  lapsed more than an hour ago.

## Config

`GameSignIn:VerificationUri` (default `https://bfstats.io/link`): the page
the game sends the player to. Point it at the local site for local testing
(`GameSignIn__VerificationUri=http://localhost:5173/link`).

## How it is built

`api/GameSignIn/` (rules, service, controller, the token's authentication
handler, the two entities and the DTOs); migration `AddGameSignIn` (two new
tables, nothing else changed). The site: `ui/src/views/v4/GameLinkV4.vue` at
`/link`, `ui/src/components/v4/MmConnectedGamesPanel.vue` in the dashboard's
Signed-in apps tab, calls in `ui/src/services/gameLinkService.ts`, the code's
normal form in `ui/src/utils/gameLink.ts`.

Tests: `tests/api/GameSignIn/` (the rules; the service against SQLite: happy
path, slow_down, expiry, a code approved once, a device code claimed once,
deny, sign-out and Remove revoking, the public name; the scheme and the scope
policies; the controller's CSRF refusal and RFC answers).

## Trying it locally

```bash
cd api && ASPNETCORE_ENVIRONMENT=Development E2E_SEED=true DB_PATH=/tmp/game-sign-in.db \
  Jwt__PrivateKey="$(base64 -i ../.e2e/jwt-e2e.pem | tr -d '\n')" RefreshToken__Secret="$(cat ../.e2e/refresh-secret)" \
  Jwt__Issuer=http://localhost:9431 Jwt__Audience=http://localhost:5431 Cors__AllowedOrigins=http://localhost:5431 \
  Recordings__Path=/tmp/game-recordings Recordings__MinFreeBytes=0 Recordings__MinFreeFraction=0 \
  GameSignIn__VerificationUri=http://localhost:5431/link dotnet run --no-launch-profile --urls http://localhost:9431
cd ui && API_PORT=9431 npx vite --port 5431 --strictPort
```

Then start the game with `-Bf42AccountUrl=http://localhost:9431` and choose
SIGN IN in its menu.

## Formats

The game records the same `.ndjson` the feed takes (format v6, `plus:
"unreal-1.0"`, `engine: "unreal"`); the feed's own inspector reads it. The
game gzips it and sends it as the `recording` part with a small `meta` part.
Storage is the API's recordings volume; there is no object store and so no
presigned upload: the game streams the body to the API like the browser does.
