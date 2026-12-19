# AGENTS.md

ftc-alliance-scout is an alliance scouting web app for FIRST Tech Challenge,
built on the [FTC Events API](https://ftc-events.firstinspires.org/api-docs/index.html).
It defaults to the BIOBUZZ season (`FTC_SEASON=2026`).

## Layout

- `server.py`: the backend, Python standard library only. It serves `static/`,
  proxies and caches the FTC Events API (Basic auth stays server-side), and
  builds team summaries: record, OPR (least squares over qualification match
  scores) and past or upcoming events, with each past event's match results for
  the team. `/api/teams/search` matches teams by number prefix or name against
  the season's full, paged team list, which it caches in memory for an hour.
- `static/`: the front end in plain HTML, CSS and JavaScript, with no build step.
  `app.js` holds the views and `attachTeamPicker(input, { onSelect })`, a reusable
  team autocomplete for any text input; `styles.css` holds the design tokens in
  `:root`.
  `index.html` has a static footer that credits the FTC Events API; it must stay
  outside `<main id="app">` so it shows on every view.
- `tests/test_server.py`: `unittest` tests for `server.py`, with the FTC API mocked.
  Tests never call the real API.

## Setup for a fresh checkout

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
```

The app needs FTC API credentials in `.env` (`FTC_API_USERNAME`, `FTC_API_TOKEN`;
see `.env.example`). `.env` is gitignored. In a factory worktree, copy it from the
main checkout: `[ -f ../../.env ] && cp ../../.env .env`. Without it the pages
still load, but `/api/team/*` returns 503.

## Dev server

```bash
PORT=<port> python3 server.py
```

It serves http://localhost:<port> (default 8000) and listens on 127.0.0.1 only.

## Validation

```bash
bash factory/checks.sh
```

This sets up `.venv`, compiles `server.py` and runs the tests under coverage. It
fails if line coverage or branch coverage is below **90%**. New behaviour in
`server.py` (or any new Python module) needs tests to keep both numbers up. Don't
use `# pragma: no cover` to dodge the threshold. `.coveragerc` decides what is
measured, and factory jobs can't change it.

To run the tests on their own: `.venv/bin/python -m unittest discover -s tests`.

## Conventions

- Keep `server.py` standard library only. Dev tools go in `requirements-dev.txt`.
- Any string from the API that is rendered with `innerHTML` in `app.js` goes
  through `esc()`.
- Credentials never leave the server: not in responses, logs or the front end.

## Software factory

`/factory run` builds every open GitHub issue labeled `factory` through
intake → spec → build → gate → review → approve, one PR per issue. State is in
`factory/jobs/` (gitignored); `factory/bin/job` is its only writer. Checks:
`factory/checks.sh`. Dashboard: `cd factory && python3 -m http.server 8100`, then
open http://localhost:8100/dashboard.html (port 8000 is the app's default).

Each job works in its own git worktree, a full checkout of the repo at
`.worktrees/<job-id>` (gitignored). A tool run from the repo root that doesn't
read `.gitignore` sees those copies too; exclude `.worktrees/` in its config.
