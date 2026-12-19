# ftc-alliance-scout

Alliance scouting app for FIRST Tech Challenge, built on the
[FTC Events API](https://ftc-events.firstinspires.org/api-docs/index.html).
It defaults to the **BIOBUZZ** season (2026–2027).

## Setup

1. Request an API key at https://ftc-events.firstinspires.org/services/API.
2. `cp .env.example .env` and fill in `FTC_API_USERNAME` and `FTC_API_TOKEN`.
3. `python3 server.py`, then open http://localhost:8000

You only need Python 3.9 or newer. There are no other dependencies.

## Tests

```bash
bash factory/checks.sh
```

This creates `.venv`, installs the dev dependencies (`coverage`) and runs the
`unittest` suite. It fails if line or branch coverage drops below 90%.

## Software factory

GitHub issues labeled `factory` can be built automatically. Run `/factory run`
in Claude Code; `AGENTS.md` has the details.

## How it works

- `server.py` serves `static/` and calls the FTC API server-side, so your key never
  reaches the browser. Responses are cached in memory (`CACHE_TTL`, 120s by default).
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

Add `?season=YYYY` to use a different season.
