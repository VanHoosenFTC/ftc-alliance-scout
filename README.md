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
  default), and the season's team list is kept in memory per isolate for an hour.
  Matches and rankings of ended events are cached for a day (`CACHE_TTL_FINAL`), and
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
| `GET /api/teams/search?q=` | Teams in the current season only, by number prefix or name substring; up to 10 results |

Add `?season=YYYY` to the team endpoints to use a different season. A `season` that
isn't a number returns 400.

## Deployment

The app deploys as one Cloudflare Worker; `wrangler.toml` holds its config.

1. Log in: `npx wrangler login`.
2. Set the FTC API credentials as Worker secrets:
   `npx wrangler secret put FTC_API_USERNAME` and `npx wrangler secret put FTC_API_TOKEN`.
   The first deploy or secret put creates the Worker named in `wrangler.toml`.
3. Deploy with `npx wrangler deploy`. Or connect the GitHub repo in the Cloudflare
   dashboard with Workers Builds, so every push to `main` deploys.

Custom domains are the `routes` entries with `custom_domain = true` in
`wrangler.toml`. The hostnames must be on a zone in your own Cloudflare account, so
edit them for a fork. Cloudflare creates the DNS records and certificates on deploy.
The Cache API only works on a custom domain, not on `workers.dev`.

Settings that aren't secret (`FTC_SEASON`, `CACHE_TTL`, `CACHE_TTL_FINAL`) are
`[vars]` in `wrangler.toml`.
