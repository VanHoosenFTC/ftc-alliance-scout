# ftc-alliance-scout

Alliance scouting app for FIRST Tech Challenge, built on the
[FTC Events API](https://ftc-events.firstinspires.org/api-docs/index.html).
It defaults to the **BIOBUZZ** season (2026–2027).

## Setup

The backend in `src/` is a Cloudflare Worker, which serves `static/` as Workers
static assets.

1. Request an API key at https://ftc-events.firstinspires.org/services/API.
2. `npm ci`
3. `cp .dev.vars.example .dev.vars` and fill in `FTC_API_USERNAME` and `FTC_API_TOKEN`.
4. `npx wrangler dev`, then open the URL it prints (http://localhost:8787 by default).

## Tests

```bash
bash factory/checks.sh
```

This runs `npm ci` and the Vitest suite. It fails if line or branch coverage
drops below 90%.

To run the tests on their own: `npm test`.

## Software factory

GitHub issues labeled `factory` can be built automatically. Run `/factory run`
in Claude Code; `AGENTS.md` has the details.

## How it works

- The Worker calls the FTC API server-side with its secrets, so your key never
  reaches the browser. Responses are cached with the Cache API (`CACHE_TTL`, 120s by
  default). The season's team list is loaded on a schedule into Workers KV, and team
  search reads it from there without calling the FTC API. Matches and rankings of ended events are cached for a day (`CACHE_TTL_FINAL`), and
  each API request writes one JSON log line, readable in Workers Logs or `npx wrangler tail`.
- On first visit you choose a team, which is saved in `localStorage`. After that the app
  opens on that team's home page.
- **OPR** is calculated per event by least squares over qualification match final
  scores, because the FTC API doesn't provide it.
- **Record** counts every scored match the team played, qualification and playoff.

## API

| Endpoint | Description |
|---|---|
| `GET /api/config` | Season and whether credentials are configured |
| `GET /api/team/:num` | Team info (also checks the team is registered) |
| `GET /api/team/:num/summary` | Team, season stats, and past and upcoming events with rank, record and OPR |
| `GET /api/teams/search?q=` | Teams in the current season only, by number prefix or name substring; up to 10 results. Returns 503 until the scheduled job has loaded the team list for the first time |

Add `?season=YYYY` to the team endpoints to use a different season. A `season` that
isn't a number returns 400.

## Deployment

The app deploys as one Cloudflare Worker; `wrangler.toml` holds its config.

1. Log in: `npx wrangler login`.
2. Before the first deploy, create the KV namespace for the team list:
   `npx wrangler kv namespace create TEAM_LIST`. Paste the `id` it prints into the
   `[[kv_namespaces]]` entry in `wrangler.toml`, replacing the id there, which belongs
   to this repo's own Cloudflare account. Skip this step if you deploy to that account.
3. Set the FTC API credentials as Worker secrets:
   `npx wrangler secret put FTC_API_USERNAME` and `npx wrangler secret put FTC_API_TOKEN`.
   The first deploy or secret put creates the Worker named in `wrangler.toml`.
4. Deploy with `npx wrangler deploy`. Or connect the GitHub repo in the Cloudflare
   dashboard with Workers Builds, so every push to `main` deploys.

Custom domains are the `routes` entries with `custom_domain = true` in
`wrangler.toml`. The hostnames must be on a zone in your own Cloudflare account, so
edit them for a fork. Cloudflare creates the DNS records and certificates on deploy.
The Cache API only works on a custom domain, not on `workers.dev`.

Settings that aren't secret (`FTC_SEASON`, `CACHE_TTL`, `CACHE_TTL_FINAL`) are
`[vars]` in `wrangler.toml`.

### Team list schedule

A Cron Trigger (`[triggers]` in `wrangler.toml`) runs the Worker every 10 minutes. Each
run fetches up to 40 pages of the season's team list, which keeps it under the free
plan's 50 subrequests, and saves its progress in KV. The complete list in KV is replaced
only when a walk has fetched the last page, so search never sees a partial list. A
complete list is reloaded every 6 hours, and runs in between make no FTC calls and no KV
writes. A fresh deploy fills the list within a few runs (about 125 pages, so 4 runs).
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
