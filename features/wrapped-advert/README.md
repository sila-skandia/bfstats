# Wrapped advert

Christmas-at-the-front banners that advertise Wrapped 2026 on the three busiest pages: the
landing page, a player's page and a server's page. Added 2026-12-03, the day the Player Wrapped
crunch was opened to every player.

## What shows where

One component, `ui/src/components/v4/MmWrappedBanner.vue`, placed by each page with a `context`.

| Page | Player Wrapped banner | Server Wrapped strip beneath |
|---|---|---|
| Landing (`LandingPageV4`) | "Your 2026 at the front, unwrapped" with a player-name box | one link per server that has a Wrapped |
| Player (`PlayerDetailsV4`) | "<name>'s 2026, unwrapped", links straight to that player's Wrapped | one link per server that has a Wrapped |
| Server (`ServerDetailsV4`) | the same name box as the landing page | "Open Server Wrapped", only when this server has one |

- **The name box** suggests players from `/stats/Players/search` as you type. Enter takes the
  highlighted suggestion, else a case-insensitive exact match, else the first suggestion, else
  what was typed: names are stored case-sensitively, so what the search knows beats what was typed.
- **A player's page** shows the banner only when the player's `lastPlayed` falls in the Wrapped
  year or later. An old name would land on an empty Wrapped.
- **Server Wrapped is not for every server.** The strip asks `GET /stats/wrapped/servers`
  (cached five minutes) instead of fetching a whole Wrapped to learn whether one exists. It lists
  the `ServerWrapped:AllowedGuids` allowlist, marked `featured`, plus every server an all-servers
  crunch has stored a Wrapped for. The landing and player pages name only the featured few; a
  server's own page links its Wrapped whichever way it got one.
- **The landing page hides it in fullscreen table mode.**

## Season and dismissal

`ui/src/composables/useWrappedAdvert.ts` holds both.

- The banners show from 1 December 2026 until 16 January 2027 (UTC) and then stop on their own.
  Next year: bump `WRAPPED_ADVERT_YEAR`.
- The close button hides every Wrapped banner on the site for that browser
  (`localStorage` key `bfstats.wrappedAdvert.2026.dismissed`).

## Look

Dark pine ground, a candy-stripe ribbon along the top edge, a string of twinkling fairy lights,
two layers of falling snow, a red call to action with a gold edge, and a pulsing "New" tag. All
CSS; `prefers-reduced-motion` stops every animation. On a phone the banner drops its second
sentence and tagline so the server table stays close to the top.

## Art

Both pictures were generated locally with Draw Things (`krea_2_turbo_q8p.ckpt`, 8 steps); the
sources, sidecars and seeds are in `art/`.

- **The site logo in a Santa hat** (`ui/src/assets/wrapped/logo-santa.webp`, `@2x`). A rough red
  hat was painted over the helmet of `clippy_my_boi.webp` (`art/hat_init.png`), refined by two
  img2img passes (seeds 3101 at 0.5, then 3102 at 0.7, `art/hat_gen_b.png`), and only the hat was
  cut from the result and laid over the untouched original logo. Everything below the hat brim is
  the real logo, pixel for pixel. `art/logo_santa_1024.png` is the full-size composite.
- **The backdrop** (`advert-backdrop.webp`, and `-sm` for phones): a Sherman in the snow under a
  string of lights, txt2img seed 3201 at 1600x512 (`art/backdrop_a.png`).

## Tests

- `ui/e2e/wrapped-banner.spec.ts` pins the browser clock inside and outside the season.
- `WrappedServiceTests.GetWrappedServersAsync_ListsOnlyTheServersWrappedIsEnabledFor`.

## Discord card

`discord-card.png` (1600x900) is the announcement picture for posting in a Discord channel: the
same backdrop, Santa-hat logo and palette as the banners, with the five things a Wrapped holds.
It is drawn from `art/discord-card.html`; to redraw after an edit, open that file headless at
1600x900 with the Playwright in `ui/node_modules` and screenshot the page.
