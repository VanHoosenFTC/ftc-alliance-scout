# AGENTS.md

ftc-alliance-scout is an alliance scouting web app for FIRST Tech Challenge,
built on the [FTC Events API](https://ftc-events.firstinspires.org/api-docs/index.html).
It defaults to the BIOBUZZ season (`FTC_SEASON=2026`).

## Layout

- `src/`: the backend, a Cloudflare Worker in plain JavaScript (ES modules, no
  runtime npm dependencies). It serves `static/` through Workers assets, proxies
  the FTC Events API with Basic auth kept server-side, and builds team
  summaries: record, OPR (least squares over qualification match scores) and
  past or upcoming events, with each past event's match results for the team.
  `/api/teams/search` matches teams by number prefix or name against the
  season's full, paged team list. `index.js` routes `/api/*`, `ftc.js` is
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
- `tests/*.test.js`: Vitest tests for `src/`, with the FTC API mocked; `tests/setup.js`
  stubs `fetch` and `caches` and fails a test on any unstubbed upstream call.
  Tests never call the real API.

## Setup for a fresh checkout

```bash
npm ci
```

The app needs FTC API credentials in `.dev.vars` (`FTC_API_USERNAME`,
`FTC_API_TOKEN`; see `.dev.vars.example`). `.dev.vars` is gitignored; when
deployed, the Worker reads them from Worker secrets. In a factory worktree, copy
it from the main checkout: `[ -f ../../.dev.vars ] && cp ../../.dev.vars .dev.vars`.
Without it the pages still load, but `/api/team/*` returns 503.

## Dev server

```bash
npx wrangler dev --port <port>
```

It serves http://localhost:<port> (Wrangler's default is 8787).

## Validation

```bash
bash factory/checks.sh
```

This runs `npm ci` and Vitest with coverage over `src/**`. It fails if line
coverage or branch coverage is below **90%**. New behaviour in `src/` needs tests
to keep both numbers up. The minimums and the measured files are set in
`checks.sh`, not in `vitest.config.js`, and factory jobs can't change them.

To run the tests on their own: `npm test`.

## Conventions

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
