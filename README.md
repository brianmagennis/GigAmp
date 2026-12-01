# GigAmp

[gigamp.app](https://gigamp.app) lists the gigs in your city over the next few weeks and
lets you hear two tracks from every act on the bill, so you find bands you did not know
and go and see them. A personal project, shared with friends. Cities: Vancouver,
Belfast and Glasgow.

## How it works

    scraper/scrape.py      Songkick metro pages, plus Do604 (Vancouver) or the Skiddle API
                           (Belfast, Glasgow), inside the city's radius -> docs/data/raw/<city>.json
    scraper/enrich.py      match acts on Spotify, rank songs by Last.fm -> docs/data/<city>.json
    scraper/healthcheck.py fails the run when a source has gone stale -> GitHub emails the owner
    scraper/keepalive.py   reads one row so the free Supabase project is never paused
    docs/                  the site: static, served by GitHub Pages from /docs
    .github/workflows/refresh.yml   runs the three scripts daily and commits docs/data

No step calls an LLM or a paid API. Songkick and Do604 are scraped pages; Skiddle,
Last.fm and Spotify are free tiers. Spotify is in Development Mode, which has a daily
request quota, so `GIGAMP_MAX_CALLS` in the workflow caps lookups per run and a new
city's acts fill in over several days. Until an act is looked up its show is listed
without tracks.

`docs/data/` is written by CI. Never edit it by hand and never copy a folder over the repo.
`docs/data/health.json` records, per city and source, when listings were last fetched and
the last error, plus how many Spotify calls each of the last 14 runs made.

## The site

- **All Gigs** is always the complete list for the chosen city, window and filters.
- **For You** ranks, never filters. It is built only from what a visitor does in their
  browser: opening a ticket link, starring a show, playing a track, opening a bill
  (weighted in that order, recent actions counting for more). It does not exist until
  there are three such signals. Nothing is asked.
- One card design everywhere; no act appears twice across the For You rails.

Settings are in `docs/config.js`; the genre vocabulary shared by pipeline and site is
`docs/genres.json`. `scraper/cities.json` holds each city's centre and radius, timezone,
sources, venue aliases, `venue_denylist` (rooms never listed) and `big_venues` (rooms
unticked by default, alongside anything named arena or stadium).

## Sign-in (optional)

Nobody needs an account to see gigs or play tracks. Signing in (Supabase, email magic
link) only copies stars and the For You log to an account so they follow someone between
devices. It is off until `supabaseUrl` and `supabaseKey` are set in `docs/config.js`.
Tables and policies are in `supabase/schema.sql`; setup steps in `supabase/README.md`.

## Working on it

Pull first (CI commits to `main` every day), edit, commit in small commits, push.

    python3 -m pytest tests/test_gigamp.py          # scraper: parsers, filters, health check
    python3 tests/make_fixture.py                    # OVERWRITES docs/data with a synthetic city
    node tests/browser_test.mjs                      # the real page in headless Chromium
    node tests/selector_test.mjs                     # For You ranking across simulated visitors
    git checkout docs/data                           # put the real listings back

The two node suites need `playwright` resolvable from the repo (`npm i playwright` in a
scratch folder and symlink `node_modules`; it is not vendored). Run them in a copy of the
repo if you would rather not touch `docs/data` at all.

## Secrets (GitHub Actions)

`SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `LASTFM_API_KEY`, `SKIDDLE_API_KEY`, and
`SPOTIFY_REFRESH_TOKEN_BRIAN` for the Friday playlist sync in `sync/`.
