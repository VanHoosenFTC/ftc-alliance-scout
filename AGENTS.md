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
  It remains until #7 removes it; the Worker below is its port.
- `src/`: the same HTTP API as a Cloudflare Worker in plain JavaScript (ES
  modules, no runtime npm dependencies). `index.js` routes `/api/*`, `ftc.js` is
  the API client (Basic auth from Worker secrets, responses cached with the Cache
  API for `CACHE_TTL`, or `CACHE_TTL_FINAL` for matches and rankings of ended
  events), `summary.js` holds the analytics and summaries, and `teams.js` the
  team list and search. `index.js` writes one JSON log line per `/api/*` request
  (route, team, status, time and each FTC call), plus a `console.warn` for each
  FTC 429, and never logs credentials. The team list is cached per isolate: in
  memory for an hour, with single-flight loading, so it is best effort.
- `wrangler.toml`: the Worker config. Workers static assets serve `static/` with a
  single-page-app fallback; only `/api/*` runs the Worker first. `[vars]` holds
  `FTC_SEASON`, `CACHE_TTL` and `CACHE_TTL_FINAL`; `[observability]` enables
  Workers Logs.
- `package.json`: dev tools only (`wrangler`, `vitest`, `@vitest/coverage-v8`),
  with `package-lock.json` committed.
- `static/`: the front end in plain HTML, CSS and JavaScript, with no build step.
  `app.js` holds the views and `attachTeamPicker(input, { onSelect })`, a reusable
  team autocomplete for any text input; `styles.css` holds the design tokens in
  `:root`.
  `index.html` has a static footer that credits the FTC Events API; it must stay
  outside `<main id="app">` so it shows on every view.
- `tests/test_server.py`: `unittest` tests for `server.py`, with the FTC API mocked.
  `tests/*.test.js`: Vitest tests for `src/`, ported from them; `tests/setup.js`
  stubs `fetch` and `caches` and fails a test on any unstubbed upstream call.
  Tests never call the real API.

## Setup for a fresh checkout

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
npm ci
```

The app needs FTC API credentials in `.env` (`FTC_API_USERNAME`, `FTC_API_TOKEN`;
see `.env.example`). `.env` is gitignored. In a factory worktree, copy it from the
main checkout: `[ -f ../../.env ] && cp ../../.env .env`. Without it the pages
still load, but `/api/team/*` returns 503.

The Worker reads the same credentials from `.dev.vars` in local dev (see
`.dev.vars.example`; gitignored) and from Worker secrets when deployed. In a
factory worktree: `[ -f ../../.dev.vars ] && cp ../../.dev.vars .dev.vars`.

## Dev server

```bash
PORT=<port> python3 server.py
```

It serves http://localhost:<port> (default 8000) and listens on 127.0.0.1 only.

The Worker, with the same pages and API:

```bash
npx wrangler dev --port <port>
```

## Validation

```bash
bash factory/checks.sh
```

This sets up `.venv`, compiles `server.py` and runs the tests under coverage. It
fails if line coverage or branch coverage is below **90%**. New behaviour in
`server.py` (or any new Python module) needs tests to keep both numbers up. Don't
use `# pragma: no cover` to dodge the threshold. `.coveragerc` decides what is
measured, and factory jobs can't change it.

When `package.json` exists, `checks.sh` also runs `npm ci` and Vitest with
coverage over `src/**`, with the same 90% line and branch minimums. The minimums
and the measured files are set in `checks.sh`, not in `vitest.config.js`.

To run the tests on their own: `.venv/bin/python -m unittest discover -s tests`
and `npm test`.

## Conventions

- Keep `server.py` standard library only. Dev tools go in `requirements-dev.txt`.
- Keep `src/` free of runtime npm dependencies: Workers and Web-standard APIs only.
  Dev tools go in `devDependencies`.
- Stay within the Workers free plan: no paid bindings (Durable Objects, Queues,
  D1, KV, R2 and the like), and at most 50 outbound API calls per request
  (`MAX_OUTBOUND` in `src/ftc.js`).
- The Worker reads credentials only from Worker secrets or `.dev.vars`, never from
  `wrangler.toml`.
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
