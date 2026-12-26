# ftc-alliance-scout

ftc-alliance-scout helps FIRST Tech Challenge teams self-scout their past matches
and build winning strategies for upcoming matches. Pick your team to see its record,
OPR and match results event by event, then plan alliances with predicted scores and
strategy notes. It is built on the
[FTC Events API](https://ftc-events.firstinspires.org/api-docs/index.html) and
defaults to the **BIOBUZZ** season (2026–2027).

## Features

Self-scouting:

- **Team picker** with autocomplete by team number or name. Your team is saved in
  `localStorage`, so the app opens on it next time.
- **Top nav** with "My team" and "Alliance builder".
- **Team page** with the season record and npOPR (non-penalty OPR), the team's
  **season npOPR rank** against all teams by best npOPR (for example
  "npOPR rank #167 of 6,236 teams · top 3% · best npOPR 98.3"), and an
  **npOPR-by-event chart** with labelled points.
- **OPR history view**, opened from the "OPR history" link under the rank line: the
  team's world OPR rank in every supported season, as a percentile chart (best at the
  top, a gap for a season without a rank), a table of rank, best npOPR and event per
  season, and the team's best season.
- **Past events**, newest first, each with the team's rank, record, npOPR and match
  results. **Upcoming events** are listed too.
- **Live events**, shown only while one is live, with the event's completed matches.

Strategy:

- **Upcoming-match predictions**: a live event card lists the team's upcoming
  qualification matches, each with a predicted score from the npOPRs at that event.
- **Alliance builder** with two Red and two Blue slots. Open it empty from the nav, or
  prefilled from any match row. Each panel shows every team's npOPR, auto and teleop
  OPR, plus the alliance sums.
- **Prediction bar**: a predicted score for each alliance with a red/blue bar.
- **Strategy notes** for each alliance, rule-based from the npOPRs and grouped as
  Game plan, Autonomous, Teleop and Defense.

## Run it locally

The backend in `src/` is a Cloudflare Worker, which also serves the front end in
`static/` as Workers static assets.

1. Install Node.js 22 or later (with npm), and request an FTC Events API key at
   https://ftc-events.firstinspires.org/services/API.
2. Clone the repo and install the dev tools:
   ```bash
   git clone https://github.com/VanHoosenFTC/ftc-alliance-scout.git
   cd ftc-alliance-scout
   npm ci
   ```
3. `cp .dev.vars.example .dev.vars`, then fill in `FTC_API_USERNAME` and
   `FTC_API_TOKEN`. `.dev.vars` is gitignored: never commit it.
4. `npx wrangler dev --test-scheduled`, then open http://localhost:8787.
5. Fill the local team list by requesting `http://localhost:8787/__scheduled`, for
   example with `curl http://localhost:8787/__scheduled`, until the `wrangler dev`
   log shows `"status":"complete"`. This takes a few requests. Team search returns
   503 until then.

Local dev keeps its KV data in `.wrangler/`.

### OPR rank schedule

The same 10-minute cron runs the OPR walk after the team-list walk, sharing one FTC
client, so the two together stay within 50 subrequests. Each run works on one season,
newest first (2026, then 2025 back to 2019): it loads the season's event list (reloaded every
6 hours until every event is final), then fetches the matches of up to 20 events and
computes every team's npOPR (non-penalty OPR, as FTCScout ranks by) at each. A live event
is fetched at most once an hour; upcoming events are skipped. An ended event is fetched
again once it has ended, then every 6 hours for a 3-day grace period after its end date
(UTC), so late or corrected results still count; the first fetch after the grace period
makes it final, and it is never fetched again. A one-time repair (a `version` in the walk
state) treats every event stored by the older walk as not final, so each one is fetched
once more, 20 a run. Progress is kept in KV under `opr:<season>:walk`, and each team's
best npOPR under
`opr:<season>`. A run makes at most 2 KV writes, a run that hits an FTC error makes 1 (the
walk key, with its state as it was before the run), and a run with nothing to do makes none,
so it stays inside the Workers free plan (no paid bindings, well under 1,000 KV writes a
day). After a deploy, backfilling the past seasons' events takes about 60 hours
of runs. Each run writes one JSON log line with `"task":"opr-rank"`, its `status`,
`events`, `eventsLeft` and `ms`. Never add `--remote` for local dev: it
runs against production resources. Without `.dev.vars`, the pages still load but team
data (`/api/team/*`) returns 503.

### Tests

```bash
npm test
```

runs the Vitest suite. Before you open a pull request, run the full check, the same
one the software factory runs:

```bash
bash factory/checks.sh
```

This runs `npm ci` and Vitest with coverage over `src/`. It fails if line or branch
coverage drops below 90%. Tests mock the FTC API and never call it. The front end in
`static/` has no tests.

### Backtest the rating model

`src/rating.js` rates each team by npOPR pulled toward a prior from its earlier events,
and `src/backtest.js` replays a season's completed events in date order, predicting
every qual match from earlier data only. It compares the rating with two npOPR
baselines: npOPR from this event's earlier matches, and each team's npOPR at its
last event. With FTC credentials in `.dev.vars`:

```bash
npm run backtest -- --season 2025 --max-events 50
```

prints one line per fetched event, then a table of each model's predicted and skipped
matches, winner accuracy, score MAE and margin MAE, on its own matches and on the
matches all three predicted. Responses are cached in `.backtest-cache/` (gitignored),
so a rerun makes no API calls; delete the season's folder to refetch. The app doesn't
use the model yet.

## Contributing

To make a change by hand:

1. Fork the repo (or create a branch, if you have write access) and make your change.
2. Add Vitest tests in `tests/` for any new `src/` behaviour, so line and branch
   coverage stay at or above 90%. Tests mock the FTC API and never call it. For a
   `static/` change, check it by hand in `npx wrangler dev`.
3. Run `bash factory/checks.sh`.
4. Open a pull request against `main` that describes the change and links any issue.

`AGENTS.md` describes the layout and conventions. The main ones:

- No runtime npm dependencies in `src/`: Workers and Web-standard APIs only.
- Stay within the Workers free plan: no paid bindings, and at most 50 subrequests
  (outbound calls) per invocation.
- Credentials come only from Worker secrets or `.dev.vars`, and never leave the
  server: not in responses, logs or the front end.
- Any API string rendered with `innerHTML` in `static/app.js` goes through `esc()`.

## Request a feature or report a bug

Found a bug or have an idea? [Open a GitHub issue](https://github.com/VanHoosenFTC/ftc-alliance-scout/issues).

- A maintainer applies the `factory` label to issues that are ready to build.
- The software factory then builds each labeled issue as its own pull request (one PR
  per issue), which a maintainer reviews.
- The factory may ask questions on the issue first and label it `factory:needs-info`.
  Replying helps it move.

Tips for a good issue:

- **Bug**: the steps to reproduce it, the team number or event, and what you expected
  to happen.
- **Feature**: the problem it solves for a team.

For maintainers: run `/factory run` in Claude Code to build the labeled issues;
`AGENTS.md` has the details.

## How it works

- The Worker calls the FTC API server-side with its secrets, so your key never
  reaches the browser. Responses are cached with the Cache API (`CACHE_TTL`, 120s by
  default). The season's team list is loaded on a schedule into Workers KV, and team
  search reads it from there without calling the FTC API. Matches and rankings of ended events are cached for a day (`CACHE_TTL_FINAL`), and
  each API request writes one JSON log line, readable in Workers Logs or `npx wrangler tail`.
- On first visit you choose a team, which is saved in `localStorage`. After that the app
  opens on that team's home page.
- **OPR** is calculated per event by least squares over qualification match
  non-penalty scores (each alliance's final score less the points the other alliance's
  fouls gave it), because the FTC API doesn't provide it, so the app shows it as
  **npOPR**. Match scores and records still include penalties. Auto and teleop OPR use
  the score details' auto and teleop points, which leave penalties out. OPR can be
  negative, because it is a least-squares estimate. Displayed npOPR numbers keep their
  sign, but predicted scores (builder and upcoming matches) and strategy notes count a
  negative npOPR as 0.
- **Season OPR rank** compares a team's best event npOPR (OPR without penalty points, as
  FTCScout ranks) this season with every other team's. A scheduled job computes every
  team's npOPR at every event of the season into
  Workers KV (`opr:<season>`), and the summary reads the team's rank from there in one KV
  read. Teams tie when their best npOPRs are equal, `top N%` rounds up, and only teams with
  an OPR at some event are counted. The OPR history view shows the same rank for every
  supported season from one KV read per season; a season the job hasn't ranked the team
  in shows "No rank".
- **Record** counts the scored qualification and playoff matches the team played; practice
  matches are left out.

## API

| Endpoint | Description |
|---|---|
| `GET /api/config` | Default season, the supported `seasons`, and whether credentials are configured |
| `GET /api/team/:num` | Team info (also checks the team is registered) |
| `GET /api/team/:num/summary` | Team info and the season's events in date order, each with its details and `status` (`upcoming`, `live` or `completed`) but no stats; `oprRank` is the team's season rank by best event npOPR (`{ rank, of, topPercent, bestOpr, event }`), or `null` until the scheduled job has ranked the team. It makes two FTC calls however many events there are |
| `GET /api/team/:num/event/:code` | One of the team's events: details, status, rank, record, npOPR (`opr`, and `oprRank` at the event), auto/teleop OPR and the team's matches; a live event also lists `upcomingMatches` with predicted scores (npOPR sums). `:code` must be 1 to 16 letters or digits (else 400) and is matched without regard to case against the team's own event list (404 when the team isn't listed at it). The team page and the alliance builder request each live and completed event this way, in parallel |
| `GET /api/team/:num/history` | The team's season OPR rank in every supported season, newest first: `{ team, seasons: [{ season, rank, of, topPercent, bestOpr, event }] }`, with every field but `season` `null` where the team has no rank. One KV read per season and no FTC calls; it ignores `?season=` beyond validating it |
| `GET /api/teams/search?q=` | Teams in the current season only, by number prefix or name substring; up to 10 results. Returns 503 until the scheduled job has loaded the team list for the first time |

Add `?season=YYYY` to the team endpoints to use a different season. Only the supported
seasons are accepted: 2026 down to 2019. Any other number returns 400, and a `season`
that isn't a number returns 400 too. Team search always covers the current season.

## Deployment

The app deploys as one Cloudflare Worker; `wrangler.toml` holds its config.

1. Log in: `npx wrangler login`.
2. Before the first deploy, create your own KV namespace for the team list:
   `npx wrangler kv namespace create TEAM_LIST`. Replace the `id` in the
   `[[kv_namespaces]]` entry in `wrangler.toml` with the `id` it prints.
3. Set the FTC API credentials as Worker secrets:
   `npx wrangler secret put FTC_API_USERNAME` and `npx wrangler secret put FTC_API_TOKEN`.
   The first deploy or secret put creates the Worker named in `wrangler.toml`.
4. Optionally, turn on the hidden admin view (see [Admin view](#admin-view)):
   `npx wrangler secret put ADMIN_PATH`, with a long, URL-safe random string. For local
   dev, set `ADMIN_PATH` in `.dev.vars` instead. Leave it unset or empty to keep the view off.
5. Deploy with `npx wrangler deploy`. Or connect the GitHub repo in the Cloudflare
   dashboard with Workers Builds, so every push to `main` deploys.

Custom domains are the `routes` entries with `custom_domain = true` in
`wrangler.toml`. The hostnames must be on a zone in your own Cloudflare account, so
edit them for a fork. Cloudflare creates the DNS records and certificates on deploy.
The Cache API only works on a custom domain, not on `workers.dev`.

Settings that aren't secret (`FTC_SEASON`, `CACHE_TTL`, `CACHE_TTL_FINAL`) are
`[vars]` in `wrangler.toml`.

### Previews

With Workers Builds, each non-production branch gets a Preview with its own
workers.dev URL (`preview_urls = true`). Previews don't inherit production settings:
they use `[previews.vars]` and a separate `PREVIEW_TEAM_LIST` namespace, bound as
`TEAM_LIST` in `[[previews.kv_namespaces]]`. Crons don't run in Previews, so that
namespace needs a one-time copy of production's `teams:<season>` key for search to
work. Preview FTC secrets are set in the Preview base config
(`npx wrangler preview base-config secret`). The season OPR rank is absent in Previews
(`oprRank` is `null`) because no cron fills `opr:<season>` there. A fork creates its own preview namespace
and replaces the `id` in `[[previews.kv_namespaces]]` with it. Never point `previews`
at production resources.

### Team list schedule

A Cron Trigger (`[triggers]` in `wrangler.toml`) runs the Worker every 10 minutes. Each
run fetches up to 40 pages of the season's team list, which keeps it under the free
plan's 50 subrequests, and saves its progress in KV. The complete list in KV is replaced
only when a walk has fetched the last page, so search never sees a partial list. A
complete list is reloaded every 6 hours, and runs in between make no FTC calls and no KV
writes. A run that hits an FTC error writes the walk key once, with its cursor and teams
as they were before the run, so the next run resumes from the same page. A fresh deploy
fills the list within a few runs (about 125 pages, so 4 runs).
Each run writes one JSON log line with `"task":"team-list"` and its `status`.

Until the first walk finishes, team search returns 503. To run the first load by hand
right after a deploy:

1. `npx wrangler dev --remote --test-scheduled`
2. Request `http://localhost:8787/__scheduled` repeatedly, for example with `curl`, until
   the log line shows `"status":"complete"`.

`--remote` runs the scheduled handler on Cloudflare against the production KV namespace.
For local dev, run `npx wrangler dev --test-scheduled` without `--remote` and make the
same `/__scheduled` requests: they fill the local KV that `wrangler dev` keeps in
`.wrangler/`.

### OPR rank schedule

The same 10-minute cron runs the OPR walk after the team-list walk, sharing one FTC
client, so the two together stay within 50 subrequests. Each run works on one season,
newest first (2026, then 2025 back to 2019): it loads the season's event list (reloaded every
6 hours until every event is final), then fetches the matches of up to 20 events and
computes every team's npOPR (non-penalty OPR, as FTCScout ranks by) at each. A live event
is fetched at most once an hour; upcoming events are skipped. An ended event is fetched
again once it has ended, then every 6 hours for a 3-day grace period after its end date
(UTC), so late or corrected results still count; the first fetch after the grace period
makes it final, and it is never fetched again. A one-time repair (a `version` in the walk
state) treats every event stored by the older walk as not final, so each one is fetched
once more, 20 a run. Progress is kept in KV under `opr:<season>:walk`, and each team's
best npOPR under
`opr:<season>`. A run makes at most 2 KV writes, a run that hits an FTC error makes 1 (the
walk key, with its state as it was before the run), and a run with nothing to do makes none,
so it stays inside the Workers free plan (no paid bindings, well under 1,000 KV writes a
day). After a deploy, backfilling the past seasons' events takes about 60 hours
of runs. Each run writes one JSON log line with `"task":"opr-rank"`, its `status`,
`events`, `eventsLeft` and `ms`.

### Admin view

A hidden, read-only page shows how far both walks have got: each walk's status,
progress, next refresh, an estimate of the runs left, the last error and the last run's
numbers. It lives at `/api/<ADMIN_PATH>`, where `ADMIN_PATH` is a Worker secret, and is
off when the secret is unset or empty; any other path is an ordinary 404. The page reads
at most 8 KV keys (the team-list walk and list, and each season's OPR walk and ranks),
makes no FTC calls and writes nothing.

To feed it, each walk run that writes KV also stores a small `lastRun` record in its walk
key (the complete list, for the team list's last run): start and finish
time, run time, result status, pages or events fetched, FTC calls, 429s, other FTC
errors, subrequests used and KV writes. Beside it goes `lastError` (time and HTTP status,
or `null`). `lastError` stays until a newer error replaces it.
