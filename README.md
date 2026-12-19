# ftc-alliance-scout

Alliance scouting app for FIRST Tech Challenge, built on the
[FTC Events API](https://ftc-events.firstinspires.org/api-docs/index.html).
It defaults to the **BIOBUZZ** season (2026–2027).

## Setup

1. Request an API key at https://ftc-events.firstinspires.org/services/API.
2. `cp .env.example .env` and fill in `FTC_API_USERNAME` and `FTC_API_TOKEN`.
3. `python3 server.py`, then open http://localhost:8000

You only need Python 3.9 or newer. There are no other dependencies.

## Run the Cloudflare Worker locally

`src/` holds the same backend as a Cloudflare Worker, which serves `static/` as
Workers static assets. `server.py` stays until it is retired (#7).

1. `cp .dev.vars.example .dev.vars` and fill in `FTC_API_USERNAME` and `FTC_API_TOKEN`.
   When deployed, set them as Worker secrets (`npx wrangler secret put FTC_API_TOKEN`).
2. `npm ci`
3. `npx wrangler dev`, then open the URL it prints (http://localhost:8787 by default).

## Tests

```bash
bash factory/checks.sh
```

This creates `.venv`, installs the dev dependencies (`coverage`) and runs the
`unittest` suite. It also runs `npm ci` and the Worker's Vitest suite. It fails if
line or branch coverage drops below 90% in either.

To run the Worker tests on their own: `npm test`.

## Software factory

GitHub issues labeled `factory` can be built automatically. Run `/factory run`
in Claude Code; `AGENTS.md` has the details.

## How it works

- `server.py` serves `static/` and calls the FTC API server-side, so your key never
  reaches the browser. Responses are cached in memory (`CACHE_TTL`, 120s by default).
  The Worker does the same with its secrets, caches responses with the Cache API, and
  keeps the season's team list in memory per isolate for an hour.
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

Both backends serve the same endpoints. Add `?season=YYYY` to the team endpoints to use a
different season. The Worker returns 400 for a `season` that isn't a number.
