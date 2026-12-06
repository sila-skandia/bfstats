# Discord callback spent-code replay

`bfstats/Exceptions` paged at 13:43 UTC 12-06 on one Chrome
`POST /stats/auth/login` at 13:41:28Z.

The same browser had already signed in 15 seconds earlier (HTTP 200 / 612ms,
TraceId `3b5e53cb8ecf71d1e3e72c06fdce257c`). The second request
(TraceId `61364d60bc3eee0d9fc0b365edbcc34a`) sent the same one-time Discord
authorization code; Discord answered `400 invalid_grant` ("Invalid code in
request"). The API returned 401 in 167ms. Not SQLITE_BUSY, not a slow hop,
not a bot.

`/auth/discord/callback?code=` stayed in history because:

- `useAuth` listens for `discord-auth-success` from `App.vue` (via
  `useSignalR`) and `router.push('/v4/dashboard')`, leaving the callback URL
  with the code behind it.
- `DiscordCallback` then `router.push` the return path as well.

Back onto the callback re-ran `onMounted` and POSTed the spent code.
`DiscordAuthService` logged that as **Error**, which matches the Seq
`@Level in ['error']` half of `alert-244`. `AuthController` then
`LogWarning(ex, "Authentication failed")`, which matches
`@Exception is not null`.

## Change

- Strip `?code=` immediately with `history.replaceState`, then
  `router.replace` (and keep `location.replace` for a cross-site return).
- Do not `router.push` the dashboard from `useAuth` while the callback
  (or start) route owns the destination.
- A module-level spent-code set skips a remount of the same code.
- Discord 4xx token exchange is `LogWarning`; 5xx stays `LogError`.
- Login `UnauthorizedAccessException` is a Warning without attaching `ex`,
  same idea as logout CSRF (`features/logout-csrf-cors-mismatch`).

E2E: `ui/e2e/discord-callback.spec.ts`.
