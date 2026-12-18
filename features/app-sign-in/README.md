# App sign-in: the relay app signs in through the browser

The relay app (the local app that joins a BF1942 server for the viewer)
needs the player's bfstats.io account to list and switch their game profiles
(`features/game-profiles`) and to join with the active profile's player name,
without depending on a signed-in viewer tab.

Chosen 2026-10-25: the browser hand-off (the GitHub CLI and VS Code pattern),
because it is the least friction: a player already signed in on bfstats.io
clicks Allow once. Rejected: a sign-in window inside the app (no password
manager, the player types credentials into the app).

## The flow

1. The app makes a PKCE pair (`verifier`, 32 random bytes base64url;
   `challenge` = base64url(SHA-256(verifier))) and a random `state`, and
   starts a one-shot HTTP listener on `127.0.0.1:<random port>`.
2. It opens the default browser at
   `https://bfstats.io/auth/app?client=bfstats-relay&device=<hostname>&redirect_uri=http://127.0.0.1:<port>/callback&state=<state>&code_challenge=<challenge>&code_challenge_method=S256`.
3. The site's `/auth/app` page sends a signed-out visitor through the normal
   sign-in and back. Signed in, it shows the request: "Allow bfstats Relay
   on <device> to use your account?" with what it can do (read and change
   your game profiles, see your account name), Allow and Deny. It never
   redirects without the click.
4. Allow: the page calls the API to mint a one-time code, then sends the
   browser to `<redirect_uri>?code=<code>&state=<state>`. Deny:
   `<redirect_uri>?error=access_denied&state=<state>`.
5. The app's listener checks `state`, answers with a small "Signed in, you
   can close this tab" page (or the error), closes, and exchanges the code.

## API contract

All under `stats/auth/app`. The app sends no cookies; tokens travel in
bodies and the `Authorization` header.

| method | path | auth | body | answer |
|---|---|---|---|---|
| POST | `/stats/auth/app/authorize` | first-party bfstats.io Bearer (signed-in user) | `{ client, device, redirectUri, state, codeChallenge, codeChallengeMethod }` | `{ code, redirectUri }` |
| POST | `/stats/auth/app/token` | none | `{ code, codeVerifier, redirectUri }` | `{ accessToken, expiresAt, refreshToken, refreshExpiresAt, user: { id, username } }` |
| POST | `/stats/auth/app/bf42-site/identity` | `bf42-site` Bearer | | `{ id, displayName, isAdmin, aliases: string[] }` |
| POST | `/stats/auth/app/refresh` | none | `{ refreshToken }` | same shape as `token` (the refresh token rotates) |
| POST | `/stats/auth/app/revoke` | none | `{ refreshToken }` | 204 (signs this app out) |
| GET | `/stats/auth/app/sessions` | the site's Bearer | | `[{ id, client, device, createdAt, lastUsedAt, expiresAt }]` |
| DELETE | `/stats/auth/app/sessions/{id}` | the site's Bearer | | 204 (revokes that app's sign-in) |

Rules:

- **`client`** is `bfstats-relay`, `bfv-site` (features/bfv-through-bfstats),
  `bf42-site` or `bfstats-shorts` (features/replay-shorts). An unknown
  client returns 400. The Allow page uses the first-party bfstats.io
  sign-in. App tokens cannot authorize another client.
- **`device`** is free text the app sends (its hostname), cut to 64
  characters and shown on the Allow page and in the sessions list.
- **`redirectUri`** for Relay and Shorts is `http://127.0.0.1:<port>/callback`
  or `http://localhost:<port>/callback`, port 1024–65535. For BattleView
  Vietnam it is `https://bfv.bfstats.io/auth/callback` or the local site
  callback. For Remastered it is exactly `https://bf42remastered.com/auth/callback`.
  The API and the Allow page both enforce the registered addresses.
- **The code** is single use, lives 2 minutes, and is bound to the user, the
  client, the redirect URI and the challenge. Only `S256` is accepted.
  `token` with a wrong verifier, a different redirect URI or a used or
  expired code is a 400 `invalid_grant`.
- **The app's refresh token** is the existing `RefreshToken` machinery
  (rotation, reuse detection revoking the family), in its own family per
  app sign-in. It is marked with the client and device so it can be listed
  and revoked, and it is never set as a cookie. It lasts the configured
  `RefreshToken__Days` (60), extended on every refresh.
- **The access token** uses the standard API audience for Relay, Shorts and
  BattleView Vietnam. Remastered's access token is scoped to its identity
  endpoint and expires after `Jwt:SiteAccessTokenMinutes` (15 by default).
- **Rate limits:** `authorize` per user, `token` and `refresh` per address,
  in line with the auth endpoints' existing limits.
- **Account erasure** revokes and removes app sessions; the account export
  lists them (without token material).

## BF1942 Remastered website

The Remastered Worker exchanges the code using PKCE and keeps both tokens
server-side. Its identity request validates the signed RS256 token, issuer,
audience, expiration and exact client. The audience is
`https://bf42remastered.com`. The signing key stays with bfstats.io.

Identity returns the current account's ID, display name, admin status and
linked in-game aliases. It checks the account's current role and the configured
admin rule on each request. The token response and identity both show `skandia`
for admins and `Player` for other accounts. The only admin alias is `skandia`.
For other accounts, aliases come from the dashboard's linked player names
(`UserPlayerNames`). The endpoint trims the names, removes blanks and values
containing `@`, and keeps the first spelling of duplicate names regardless of
case. Accounts without eligible links get `[]`. The account username, email,
and imported game profile settings stay on bfstats.io.

The consent page explains that signed-in players can choose the public callsign
shown with their reports, ideas and comments. The Worker uses the verified
account ID to link those posts to an account for admins. Dashboard aliases are
self-entered and do not establish account ownership.

An inactive or erased account, unusable token or revoked sign-in family
returns 401. The Worker can refresh an expired token through the standard
app refresh endpoint.

## Site

- `/auth/app`: the Allow page. Clear about which device and what it grants.
  Uses the V4 design.
- Dashboard: a "Signed-in apps" list (device, client, signed in, last used)
  with Sign out per row. It can sit beside the Game profiles tab or in
  account settings.

## How it is built

The API is `api/AppSignIn/` (controller, `AppSignInService`, the pure checks in
`AppSignInRules`, DTOs in `Models/`); migration `AddAppSignIn`.

- **Codes** live in `AppAuthorizationCodes`: the SHA-256 of the code (never the
  code), user, client, device, redirect URI, challenge, created, expires (2
  minutes), used, and the sign-in it was exchanged for. The first `token` call
  claims the code with one conditional update (`UsedAt` still null), whatever
  it brings, so a wrong verifier spends it and two racing exchanges cannot both
  pass. A second exchange of the same code also revokes the sign-in the first
  one issued (RFC 6749 4.1.2). `authorize` deletes the user's spent and lapsed
  codes. Times are NodaTime `Instant`s as ExtendedIso text, so expiry is
  compared in code, not SQL.
- **App refresh tokens** are rows of the existing `RefreshTokens` table with
  three new nullable columns: `Client`, `Device` and `FamilyId` (the first
  token's id, copied by every rotation). Cookie tokens keep all three null and
  behave exactly as before. `RefreshTokenService` keeps one validation core
  with a kind check first: `ValidateAsync` (the cookie refresh and logout)
  refuses a token with a client, `ValidateAppAsync` (the app refresh) refuses
  one without, both as "invalid" and with no side effects, so a token shown at
  the other endpoint neither rotates nor revokes anything. Reuse detection
  (revoked token presented: revoke the chain) and rotation are the shared
  machinery; `RotateAsync` carries client, device and family over.
  Sharing one validation would have been nearly harmless (a cookie is
  HttpOnly, an app token only ever lives in the app, and either one already
  grants the same access token), but the cookie refresh would have turned an
  app token into a browser cookie outside the Signed-in apps list, and a
  cookie token sent to the app refresh would have been rotated away from the
  browser that holds it. The kind check rules both out for the price of one
  comparison.
- **Sessions** are the user's app families with a live token: `id` is the
  family id (stable across refreshes), `createdAt` the family's first token,
  `lastUsedAt` its latest (the last refresh), `expiresAt` the live token's.
  `DELETE sessions/{id}` and `revoke` revoke every token of the family.
- **Access tokens** include the app's client claim. Remastered tokens also
  identify the refresh family for live sign-out checks.
  `user.username` is the account's username, masked email or `Account <id>`.
- **Errors:** 400 `{ error: "invalid_request" | "invalid_grant", message }`;
  `refresh` answers 401 `{ error: "invalid_grant" }` for any unusable token;
  `revoke` is 204 even for an unknown token.
- **State** must be 1-256 unreserved characters (`A-Z a-z 0-9 - . _ ~`): it
  rides back in a query string. A base64url or hex state passes. **Device**
  is trimmed, stripped of control and format characters, collapsed, cut to
  64; a blank one shows as "Unnamed device".
- **Rate limits** are ASP.NET limiter policies (Program.cs): `authorize` 20 per
  10 minutes per user, `token` 20 per 10 minutes per address, `refresh` and
  `revoke` 60 per 10 minutes per address. `UseRateLimiter` moved after
  `UseAuthentication` so a policy can see the user; the existing policies
  partition by address and are unaffected.
- **No CSRF check** on these routes: they read no cookies. `authorize` and
  `sessions` need the site's Bearer header, which a cross-site page cannot send.
- **Account erasure** removes the codes along with every refresh token; the
  export's `sessions` rows now carry `client` and `device` (no token material).

The site: `ui/src/views/v4/AppSignInV4.vue` at `/auth/app`, its checks in
`ui/src/utils/appSignIn.ts` (the same rules as `AppSignInRules`), calls in
`ui/src/services/appSignInService.ts`. Signed out, it sends the visitor to
`/auth/login?returnTo=<this page>`, which comes back after either sign-in. A
request the API would refuse shows an error page and never offers a way to
the address it named. The dashboard's "Signed-in apps" tab
(`MmSignedInAppsPanel.vue`, `/v4/dashboard?tab=apps`) sits beside Game
profiles.

Tests: `tests/api/AppSignIn/` (rules, service against SQLite with the real
`RefreshTokenService`, controller), `ui/e2e/app-sign-in.spec.ts` (the Allow
page with the loopback caught by a Playwright route, Deny, refused requests,
the dashboard list and Sign out). `scripts/app-sign-in-e2e.mjs` plays the app
against a running site with a real loopback listener:

```bash
# an API with a throwaway database and the dev sign-in (see features/replay-feed, "Trying it locally")
cd api && ASPNETCORE_ENVIRONMENT=Development E2E_SEED=true DB_PATH=/tmp/app-sign-in.db \
  Jwt__PrivateKey="$(base64 -w0 ../.e2e/jwt-e2e.pem)" RefreshToken__Secret="$(cat ../.e2e/refresh-secret)" \
  Jwt__Issuer=http://localhost:9222 Jwt__Audience=http://localhost:5173 \
  dotnet run --no-launch-profile --urls http://localhost:9222
# the site, proxying /stats to it
cd ui && API_PORT=9222 npm run dev
node scripts/app-sign-in-e2e.mjs --site http://127.0.0.1:5173
```

## Tasks

- [x] API: authorize, token, refresh, revoke, sessions; migration for the
      code store and the refresh token's client/device columns; tests
- [x] Site: `/auth/app` Allow page; Signed-in apps list on the dashboard; e2e
- [x] Relay app: sign-in flow, token store, profile list and switching,
      name from the active profile (2026-10-25, against a stand-in API)
- [ ] End to end on this PC against a local API, then live

Needs the real API and site to check:

- the Allow page's redirect back to the loopback (a browser on https
  sending a top-level navigation to `http://127.0.0.1`);
- the real token, refresh and revoke answers (field names, `expiresAt`
  format, the 400/401 split);
- the real `RefreshToken` family revocation;
- that an app's access token works on `stats/account/game-profiles`.
