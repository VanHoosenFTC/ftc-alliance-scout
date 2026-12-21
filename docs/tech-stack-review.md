# Tech stack review

A study for issue #66: what to change so ftc-alliance-scout is more reliable,
cheaper to run, easier to observe and easier to maintain. Nothing here is
implemented; each item in the [Ranked shortlist](#ranked-shortlist) is written
so it can be filed as its own `factory` issue.

Line links are relative to the repo and were checked against commit `3dbacf1`
(the merge of PR #69). If the code has moved on, open the same path at that
commit to see the lines as cited.

**Cloudflare and GitHub docs were checked on 2026-12-21.** Every limit or price
below links to the page it comes from. Figures the repo can't show, such as
traffic, are marked **estimate** and show their inputs and arithmetic.

## The stack today

The issue's stack summary was written before several changes landed. This is
the stack as the code has it now.

**Worker routes and their costs.** `src/index.js` routes `/api/*`
([src/index.js:17-25](../src/index.js#L17-L25)); everything else is a static
asset ([wrangler.toml:17-21](../wrangler.toml#L17-L21)). A cached FTC call
reserves 3 subrequests (Cache API `match`, `fetch`, `put`) and gives back what it
doesn't use ([src/ftc.js:55-61](../src/ftc.js#L55-L61),
[src/ftc.js:81-88](../src/ftc.js#L81-L88)).

| Route | FTC calls | Subrequests, cold cache | KV |
| --- | --- | --- | --- |
| `/api/config` | 0 | 0 | none |
| `/api/teams/search` | 0 | 0 | 1 read of `teams:<season>` ([src/teams.js:113-116](../src/teams.js#L113-L116)) |
| `/api/team/:n` | 1 | at most 3 | none |
| `/api/team/:n/summary` | 2 ([src/summary.js:302-304](../src/summary.js#L302-L304)) | at most 6 | 1 read of `opr:<season>` ([src/opr.js:155-159](../src/opr.js#L155-L159)) |
| `/api/team/:n/event/:code` | 1, then 0 (upcoming), 3 (completed) or 4 (live) ([src/summary.js:332-336](../src/summary.js#L332-L336), [src/summary.js:165-168](../src/summary.js#L165-L168)) | at most 3, 12 or 15 | none |
| `/api/team/:n/history` | 0 | 0 | 1 read per supported season, 3 by default ([src/opr.js:176-178](../src/opr.js#L176-L178)) |
| `/api/<ADMIN_PATH>` (hidden) | 0 | 0 | at most 8 reads ([src/admin.js:144-146](../src/admin.js#L144-L146)) |
| cron, every 10 minutes | team-list pages, event list and event matches, all `cache: false` | at most 50, shared by both walks | see below |

**What changed since the issue was written.** The summary no longer computes
stats for every event inside one 50-subrequest budget. It returns event details
only, and the front end asks for each live or completed event's stats in its own
request, so its own Worker invocation
([static/app.js:259-271](../static/app.js#L259-L271)). Each event gets its own
budget of 50 and needs at most 15. **The issue's "about 4 events on a cold cache,
up to 14 on a warm one" is out of date**: every event now gets stats, however
many the team has. Also new since the issue: the OPR walk on the cron, the
hidden admin view (the issue's #52, now [src/admin.js](../src/admin.js)), the
History view and its route, and `static/app.js` at 1,105 lines rather than about
850.

**Cache API TTLs.** `CACHE_TTL` is 120 seconds and `CACHE_TTL_FINAL` one day
([wrangler.toml:24-27](../wrangler.toml#L24-L27)). The long TTL applies to the
matches, rankings and score details of completed events only
([src/summary.js:166](../src/summary.js#L166)); team info, event lists and live
data use 120 seconds. Freshness is checked against the `X-Cached-At` and
`X-Cache-Ttl` headers the entry was stored with
([src/ftc.js:82-84](../src/ftc.js#L82-L84)), and each entry is stored with
`max-age` equal to its TTL ([src/ftc.js:97-104](../src/ftc.js#L97-L104)), so it
is evicted when it goes stale. The Cache API works only on the custom domains,
not on `workers.dev` Previews ([wrangler.toml:8-12](../wrangler.toml#L8-L12)),
and each data center has its own copy
([Cache API docs](https://developers.cloudflare.com/workers/runtime-apis/cache/)).

**`TEAM_LIST` KV namespace** ([wrangler.toml:30-32](../wrangler.toml#L30-L32)).
Keys: `teams:<season>` (the complete team list) and `teams:<season>:walk` (the
walk cursor) ([src/teams.js:10-11](../src/teams.js#L10-L11)); `opr:<season>` (every
team's best npOPR) and `opr:<season>:walk` (each event's state and npOPRs)
([src/opr.js:15-16](../src/opr.js#L15-L16)). Previews bind a separate
`PREVIEW_TEAM_LIST` namespace with a one-time copy of the team list
([wrangler.toml:43-54](../wrangler.toml#L43-L54)).

**`MAX_OUTBOUND`.** 50 subrequests per invocation
([src/ftc.js:6](../src/ftc.js#L6)), counting every `fetch` and every Cache API
`match`/`put`. With fewer than 3 left a call skips the cache; with none left it
throws a 503 `ApiError` ([src/ftc.js:55-61](../src/ftc.js#L55-L61)). On the request
path it no longer limits anything in practice (15 is the most a route needs); it
shapes the cron, where both walks share one client
([src/index.js:100-105](../src/index.js#L100-L105)). KV operations are not
counted: Cloudflare counts them against a separate limit of 1,000 operations on
internal services per invocation
([Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests)).

**The cron** ([wrangler.toml:36-37](../wrangler.toml#L36-L37)) runs the team-list
walk, then the OPR walk. The team-list walk fetches up to 40 pages per run and
rebuilds the list every 6 hours ([src/teams.js:6-7](../src/teams.js#L6-L7)). The OPR
walk fetches up to 20 events' matches per run, refreshes live events hourly and
ended events for a 3-day grace period, then marks them final
([src/opr.js:8-13](../src/opr.js#L8-L13)). It makes at most 2 KV writes per run
([src/opr.js:143-147](../src/opr.js#L143-L147)).

**Hidden admin view.** A read-only page at `/api/<ADMIN_PATH>` that shows both
walks' progress, their last run's subrequests, FTC calls, 429s and other errors,
and KV writes ([src/admin.js:54-67](../src/admin.js#L54-L67)), from KV reads only.
It knows nothing about request-path traffic.

**Front end.** Plain HTML, CSS and JavaScript, no build step: one classic script,
[static/app.js](../static/app.js), loaded from
[static/index.html:84](../static/index.html#L84). It has no tests.

**Tests and checks.** Vitest with `fetch` and `caches` stubbed
([tests/setup.js:23-30](../tests/setup.js#L23-L30)) and the `node` environment
([vitest.config.js:6](../vitest.config.js#L6)). `factory/checks.sh` runs `npm ci`
and Vitest with 90% line and branch coverage over `src/**` only
([factory/checks.sh:11-12](../factory/checks.sh#L11-L12),
[factory/checks.sh:61-64](../factory/checks.sh#L61-L64)).

**Ops.** Workers Logs is on ([wrangler.toml:40-41](../wrangler.toml#L40-L41)), with
one JSON line per `/api/*` request ([src/index.js:145-153](../src/index.js#L145-L153)),
a `console.warn` per FTC 429 ([src/index.js:142-144](../src/index.js#L142-L144)) and
two lines per cron run ([src/index.js:81](../src/index.js#L81),
[src/index.js:93](../src/index.js#L93)). Workers Builds makes a Preview per branch
([wrangler.toml:43-46](../wrangler.toml#L43-L46)). There is no `.github/` folder:
no CI workflow and no Dependabot. There is no linter or formatter config.

## Reliability

### What happens when the FTC API is slow, down or rate limited

Every FTC call goes through `ftcGet` in `src/ftc.js`. Traced through the code:

- **Slow.** `fetchUpstream` awaits `fetch` with no timeout
  ([src/ftc.js:111-120](../src/ftc.js#L111-L120)). Cloudflare sets no time limit
  on a subrequest while the client stays connected
  ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests)),
  and the browser's `api()` has no timeout either
  ([static/app.js:25-30](../static/app.js#L25-L30)). An event card shows
  "Loading event data…" for as long as the FTC API takes. On the cron, a hung
  call holds the run for up to the 15-minute cron wall-time limit
  ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/#duration)),
  so the next 10-minute tick can start while it is still running.
- **Down.** A network failure becomes a 502 `ApiError`
  ([src/ftc.js:121-122](../src/ftc.js#L121-L122)); an HTTP error keeps the
  upstream status ([src/ftc.js:126-131](../src/ftc.js#L126-L131)). `fetch()` turns
  the `ApiError` into that status for the client
  ([src/index.js:133-136](../src/index.js#L133-L136)). A summary failure shows the
  error view. On the event route a failed matches call fails the whole event
  ([src/summary.js:168](../src/summary.js#L168)), while failed rankings, score
  details or schedule calls are swallowed and leave `rank`, `autoOpr`/`teleopOpr`
  or `upcomingMatches` empty with no sign that anything failed
  ([src/summary.js:220-238](../src/summary.js#L220-L238),
  [src/summary.js:259-266](../src/summary.js#L259-L266)).
- **Rate limited (429).** Handled like any other HTTP error, plus one
  `console.warn` per 429 ([src/index.js:142-144](../src/index.js#L142-L144)). There
  is no retry and `Retry-After` is ignored. On the cron both walks keep their saved
  state and resume on the next run
  ([src/teams.js:85-91](../src/teams.js#L85-L91),
  [src/opr.js:132-137](../src/opr.js#L132-L137)), which is already a sensible
  ten-minute back-off.
- **The cache does not help when the API fails.** A fresh hit is served without
  calling the API ([src/ftc.js:81-88](../src/ftc.js#L81-L88)). A stale hit is
  ignored: the code fetches upstream and rethrows the error
  ([src/ftc.js:90-96](../src/ftc.js#L90-L96)). The entry would be evicted anyway,
  because it is stored with `max-age` equal to its TTL
  ([src/ftc.js:100](../src/ftc.js#L100)). So during an outage, completed events
  keep working for up to a day in data centers that cached them, and everything
  live or summary-level fails within 2 minutes.

### Stale data, retries or background precompute

- **Serve stale data: yes** (R1, with a timeout in R2). It costs no extra
  subrequests, because the `match` is already made, and it covers the most
  common failure: a short FTC outage or rate limit during an event.
- **Retry: no, not on the request path.** A retry costs another subrequest and
  adds load exactly when the FTC API is rate limiting us, and the front end
  already sends every event request at once, so one page load can fail on several
  events together. The cron already retries ten minutes later, which is enough.
- **Precompute in the background: for completed events only** (R4). The OPR walk
  already fetches `{season}/matches/{code}` for every event of the season
  ([src/opr.js:124-131](../src/opr.js#L124-L131)) but keeps only each team's npOPR
  ([src/opr.js:127](../src/opr.js#L127)) for the season rank. Records, match lists,
  ranks and auto/teleop OPR are still computed per request.

### Is the subrequest budget still the main cause of missing stats?

No. Since the event route split, each event is its own invocation that needs at
most 15 of the 50 subrequests, so the 503 at
[src/ftc.js:56-58](../src/ftc.js#L56-L58) can't fire on the request path. Missing
stats now come from FTC failures: a failed matches call fails that event's card,
and the front end leaves it out of the season numbers with a note
([static/app.js:526-529](../static/app.js#L526-L529)); a failed rankings or scores
call silently drops those fields. How often each happens is not measurable from
the repo, but every request's log line has each FTC call's status and a
`rateLimited` flag ([src/index.js:145-153](../src/index.js#L145-L153)), so a Workers
Logs query can answer it (O1).

### Would precomputing event stats into KV on the cron fit the free plan?

For completed events, yes; for live events, no. Free-plan KV allows 100,000 reads
and 1,000 writes per day, 1 GB of storage and 25 MiB per value
([KV limits](https://developers.cloudflare.com/kv/platform/limits/)).

- **Completed events (estimate).** Inputs: about 900 events in a season (assumed;
  the walk's event list would give the real number) and one KV write per event when
  it goes final. That is 900 writes spread over the season. A busy weekend that
  ends 150 events (assumed) adds about 150 writes on the day they go final, on top
  of the cron's current ≤ 300 a day (see [Cost](#cost)): 450 of 1,000. Storage at
  about 25 KB per event (60 trimmed matches × about 400 bytes, assumed) is
  900 × 25 KB ≈ 22 MB per season, about 66 MB for three seasons, well under 1 GB.
- **Live events (estimate).** A live event's stats need matches, rankings and
  scores, 3 uncached calls, so a run with the full budget refreshes at most
  50 / 3 ≈ 16 events. With 150 live events (assumed) one refresh cycle takes
  150 / 16 ≈ 10 runs, 100 minutes, far too slow for a live event, and writing each
  event once per cycle costs 150 writes × 14 cycles a day ≈ 2,100 writes, over the
  1,000-a-day limit. Live events stay on the request path.

### Single points of failure

1. **The FTC Events API and our one credential.** Every route except config,
   search, history and admin needs it. One API key serves every user, so if FIRST
   rate limits or revokes it, the whole app fails at once. R1 and R4 soften this;
   nothing removes it.
2. **The Workers Free daily request limit.** Past 100,000 Worker requests a day,
   until the reset at 00:00 UTC, Cloudflare stops running the Worker and returns
   **Error 1027**
   ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/#daily-requests)).
   That page describes a fail mode toggled per *route*: fail open bypasses the
   Worker, fail closed returns the 1027 error page. This app is served on
   *custom domains*, not routes ([wrangler.toml:9-12](../wrangler.toml#L9-L12)), so
   there is no route to toggle and no origin to fall through to: every request
   that reaches the Worker, which is every `/api/*` request
   ([wrangler.toml:21](../wrangler.toml#L21)), fails, so team pages, search and the
   builder stop working. Static pages keep loading, because requests to static
   assets are free and don't invoke the Worker
   ([static assets billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/));
   that page describes a different over-limit status for `run_worker_first` paths,
   so the exact status the browser gets should be confirmed from the Workers
   metrics if it ever happens. Either way the app's data is unavailable for the
   rest of the UTC day. See [Cost](#cost).
3. **The cron.** If it stops, search keeps serving the last team list and the
   season ranks freeze, and nothing tells anyone: the admin view shows it only if
   someone opens it. O2 adds a health check.
4. **The `TEAM_LIST` namespace.** Search returns 503 without `teams:<season>`
   ([src/teams.js:116-120](../src/teams.js#L116-L120)). The rank lookups already
   degrade to `null` ([src/opr.js:155-162](../src/opr.js#L155-L162)).
5. **The custom domain.** The Cache API works only there
   ([wrangler.toml:8](../wrangler.toml#L8)), so on `workers.dev` every call goes
   upstream.

### R1. Serve stale cached FTC data when the API fails

- **Problem:** A stale cache entry is never used, even when the FTC API is down:
  `fetchCached` fetches upstream and rethrows the error
  ([src/ftc.js:90-96](../src/ftc.js#L90-L96)), and the entry is evicted at its TTL
  anyway because it is stored with `max-age=${ttl}`
  ([src/ftc.js:100](../src/ftc.js#L100)). Live and summary data disappear
  2 minutes into an outage ([wrangler.toml:26](../wrangler.toml#L26)).
- **Change:** Give each entry a bounded stale window by storing it with
  `max-age` of its TTL plus that window, and keep deciding freshness from
  `X-Cached-At`/`X-Cache-Ttl` as now ([src/ftc.js:82-84](../src/ftc.js#L82-L84)).
  The window depends on the TTL: 30 minutes (`STALE_SHORT`) for entries stored with
  `CACHE_TTL` (live matches, schedules, event lists and team info), and 7 days
  (`STALE_FINAL`) for entries stored with `CACHE_TTL_FINAL` (completed events,
  which no longer change). When the upstream call fails with a 429, a 5xx or a
  network error (502), return the entry if it is still within its window, instead
  of throwing. Mark the call `cache: "stale"` in the request's log line. A 401 or
  404 still throws. Past the window the entry has expired, and `cache.match`
  returns nothing for an expired entry
  ([Cache API docs](https://developers.cloudflare.com/workers/runtime-apis/cache/)),
  so the call fails
  exactly as it does today and the page shows the same error.
- **Alternatives considered:** `stale-if-error` headers (the Cache API ignores
  them on `cache.put`/`cache.match`:
  [Cache API docs](https://developers.cloudflare.com/workers/runtime-apis/cache/));
  a KV copy of every response (would blow the 1,000 writes a day); retrying (see
  above).
- **Effect:** Reliability: short outages and 429 bursts no longer break pages that
  were viewed recently in that data center. Cost: no extra subrequests or
  requests; cache storage is free. Observability: `stale` in the logs shows how
  often we rely on it. Maintenance: a few lines in `ftc.js` and their tests.
  Trade-offs: during an outage a live event can show data up to 2 minutes (TTL)
  plus 30 minutes (window) old, and a completed event data up to 1 day plus
  7 days old, with no notice in the UI (a "showing cached data" notice is a
  possible follow-up). For completed events that is harmless; for live events
  32 minutes is the bound we accept in exchange for not breaking the page. Data
  centers that never cached the call still fail.
- **Effort:** S
- **Risk:** Low. The freshness logic already ignores `max-age`; the main risk is
  serving stale data for a non-transient error, so the status list must stay
  narrow.
- **Fits the rules:** Yes. The worst case per call stays 3 subrequests (match,
  fetch, no put on failure).

### R2. Time out slow FTC calls

- **Problem:** `fetch` to the FTC API has no timeout
  ([src/ftc.js:114-120](../src/ftc.js#L114-L120)) and neither does the browser's
  `api()` ([static/app.js:25-30](../static/app.js#L25-L30)). A slow API leaves cards
  on "Loading event data…" ([static/app.js:283](../static/app.js#L283)) and can hold
  a cron run open for minutes.
- **Change:** Pass `signal: AbortSignal.timeout(FTC_TIMEOUT_MS)` (for example
  8 seconds, a named constant in `ftc.js`) and turn a timeout into a 504
  `ApiError` "FTC API timed out", which R1 then answers from a stale entry when it
  has one.
- **Alternatives considered:** a timeout in the browser only (frees the user but
  not the Worker, and the cron still hangs); `Promise.race` with a timer (leaves the
  fetch running).
- **Effect:** Reliability: a slow API gives a fast error or stale data instead of
  an endless spinner, and cron runs end in time for the next tick. Cost: none.
  Observability: 504s become visible in the log line's call statuses.
  Maintenance: small. Trade-offs: a genuinely slow but working response over the
  limit is lost; 8 seconds is generous for a JSON API.
- **Effort:** S
- **Risk:** Low. Needs a test with a fake slow `fetch`.
- **Fits the rules:** Yes.

### R3. Say when part of an event's data failed to load

- **Problem:** Failed rankings, score details or schedule calls are swallowed
  ([src/summary.js:220-238](../src/summary.js#L220-L238),
  [src/summary.js:259-266](../src/summary.js#L259-L266)). The card then shows no
  rank, no auto/teleop OPR or no upcoming matches, which looks the same as data
  that doesn't exist yet.
- **Change:** Add `unavailable: ["rankings" | "scores" | "schedule", ...]` to the
  event response when those calls fail, and have the event card show one muted
  line such as "Rank unavailable right now".
- **Alternatives considered:** failing the whole event (loses the record and
  npOPR, which did load); leaving it as is.
- **Effect:** Reliability: no change to what loads, but users can tell missing data
  from absent data. Cost: none. Observability: the field is easy to count in
  logs. Maintenance: a small response-shape change in `summary.js` and `app.js`.
  Trade-offs: one more field for the front end to handle.
- **Effort:** S
- **Risk:** Low.
- **Fits the rules:** Yes. Any new text in `innerHTML` is our own, and API strings
  keep going through `esc()`.

### R4. Precompute completed events into KV with the OPR walk

- **Problem:** Every completed event's stats are recomputed on request from three
  FTC calls (up to 12 subrequests with the events lookup;
  [src/summary.js:166-238](../src/summary.js#L166-L238)), cached per data center for
  a day at most ([wrangler.toml:27](../wrangler.toml#L27)). Meanwhile the OPR walk
  already fetches every event's matches ([src/opr.js:126](../src/opr.js#L126)) and
  throws away everything but the npOPRs ([src/opr.js:127](../src/opr.js#L127)).
- **Change:** When the walk marks an event final
  ([src/opr.js:128](../src/opr.js#L128)), also fetch its rankings and score
  details and write one key, `event:<season>:<code>`, with the trimmed matches,
  rankings rows and every team's npOPR and auto/teleop OPR. `teamEvent` reads that
  key first for a completed event and builds the team's view from it, falling back
  to the FTC API when the key is missing.
- **Alternatives considered:** precomputing live events (doesn't fit; see above);
  one key per team and event (many more writes); a longer `CACHE_TTL_FINAL` (still
  per data center, still lost on eviction).
- **Effect:** Reliability: completed events, most of what a team page shows,
  work during FTC outages and in every data center. Cost: up to 3 fewer FTC
  calls per completed event request; about 900 writes and 66 MB over three
  seasons (estimate above); the walk fetches 3 calls per final event, so it
  backfills more slowly. Observability: the admin view can count stored events.
  Maintenance: the event shape is built in two places unless `eventSummary` is
  split so both paths share it. Trade-offs: a correction published after the grace
  period would not be picked up.
- **Effort:** M
- **Risk:** Medium. KV values must stay small, and the walk's per-run event count
  drops, which slows the one-time backfill after a deploy.
- **Fits the rules:** Yes. KV is allowed within its free-plan limits, and the walk
  stays inside the shared 50-subrequest budget.

## Cost

### Free-plan limits that apply

| Limit | Free plan | Source |
| --- | --- | --- |
| Worker requests | 100,000 a day, reset at 00:00 UTC; static assets are free and don't count | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#daily-requests), [static assets billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) |
| CPU time | 10 ms per HTTP request and per cron invocation | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time) |
| Subrequests | 50 per invocation; Cache API calls share the quota | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests), [Cache API limits](https://developers.cloudflare.com/workers/platform/limits/#cache-api-limits) |
| Cron Triggers | 5 per account (we use 1) | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits) |
| KV reads | 100,000 a day | [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/) |
| KV writes, deletes, lists | 1,000 a day each | [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/) |
| KV storage | 1 GB; 25 MiB per value | [KV limits](https://developers.cloudflare.com/kv/platform/limits/) |
| Workers Logs | 0.5 GB ingested a day, 7 days retention | [Observability pricing](https://developers.cloudflare.com/observability/pricing/), [Workers Logs limits](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#limits) |
| Workers Builds | 3,000 build minutes a month, 1 concurrent build | [Builds limits](https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/) |

On the free plan nothing is billed: going over a KV limit makes those operations
fail for the rest of the UTC day ([KV pricing](https://developers.cloudflare.com/kv/platform/pricing/)),
and going over the request limit returns errors. Workers Paid starts at $5 a
month and includes 10 million requests and 30 million CPU ms a month
([Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)),
with up to 10,000 subrequests per invocation
([Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests)).

### Use that doesn't depend on traffic

- **Cron:** 144 runs a day (every 10 minutes). Counted below as requests to be
  conservative.
- **KV writes (estimate):** the OPR walk writes at most 2 keys per run
  ([src/opr.js:143-147](../src/opr.js#L143-L147)), so at most 2 × 144 = 288 a day
  while any event is due; the team-list walk writes about one list every 6 hours
  plus one cursor write per extra run when the list needs more than 40 pages
  ([src/teams.js:94-107](../src/teams.js#L94-L107)), assumed under 10 a day. Total
  about 300 of 1,000 a day, whatever the traffic.
- **KV reads from the cron (estimate):** up to 2 (team list) + 3 (one per season
  checked by the OPR walk, [src/opr.js:91-92](../src/opr.js#L91-L92)) = 5 per run,
  5 × 144 = 720 a day.
- **KV storage (estimate):** a synthetic 7,000-team list in the stored shape is
  about 860 KB of JSON, and a 900-event `opr:<season>:walk` about 460 KB; one team
  list plus three seasons of OPR keys is under 3 MB of 1 GB.
- **CPU (estimate, to verify).** The heaviest work is parsing JSON from KV: search
  parses the whole team list on every request
  ([src/teams.js:116](../src/teams.js#L116)), and each cron run can parse both walk
  keys and the team list ([src/teams.js:60-63](../src/teams.js#L60-L63)). On a
  laptop (Node 26, Apple M5, warm) parsing the synthetic 860 KB list took 1.1 ms
  and the 460 KB walk key 1.1 ms. Assuming Workers is 2 to 4 times slower on a
  cold isolate, that is 2 to 5 ms of the 10 ms limit for one search request. It
  fits, but it is the first place to look if `Exceeded CPU limit` ever appears. C2
  measures it.

### How close a peak event weekend gets (estimate)

The repo holds no traffic data, so this works backwards: how many users a day
fit, under these **assumed** per-user numbers for one event day:

| Action | Times a day | Worker requests each | Requests | KV reads each | KV reads |
| --- | --- | --- | --- | --- | --- |
| App load (`/api/config`) | 2 | 1 | 2 | 0 | 0 |
| Pick a team (`/api/team/:n`) | 1 | 1 | 1 | 0 | 0 |
| Team page: summary + 4 events | 4 | 5 | 20 | 1 | 4 |
| Alliance builder: 4 slots × (summary + 4 events) | 3 | 20 | 60 | 4 | 12 |
| Search keystrokes that send a request | 6 | 1 | 6 | 1 | 6 |
| History view | 1 | 1 | 1 | 3 | 3 |
| **Total per user** | | | **90** | | **25** |

The 4 events per team assumes a mid-season team with 4 live or completed events;
the builder cost comes from [static/app.js:809-821](../static/app.js#L809-L821).

- **Requests:** (100,000 − 144 cron) / 90 ≈ **1,100 users a day**.
- **KV reads:** (100,000 − 720 cron) / 25 ≈ **4,000 users a day**.
- **KV writes:** about 300 a day regardless of users (above).

Requests run out first. A scenario: a peak Saturday with 150 events (assumed) of
25 teams each is 3,750 competing teams. If 10% of them have one person using the
app, that is 375 users × 90 = 33,750 requests, plus 144 cron runs ≈ 33,900, about
**34% of the daily limit**. If 30% do, 1,125 users × 90 ≈ 101,250 requests: **over
the limit**, and `/api/*` fails for everyone until 00:00 UTC. The real number is in
the Workers dashboard's invocation count for the last event Saturday
([metrics and analytics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/)),
and should be checked against these figures.

Workers Logs is unlikely to be the limit: assuming about 3 KB ingested per
request (our JSON line plus the invocation log's attributes), 100,000 requests a
day is about 300 MB of the 500 MB daily allowance (estimate).

### The change that buys the most headroom

C1: stop re-requesting data the browser already has. The alliance builder reloads
the viewed team's summary and every event even though the team page just loaded
them, and completed-event responses are `no-store`
([src/index.js:13](../src/index.js#L13)), so every repeat view is a new Worker
request.

### C1. Reuse loaded teams and let browsers cache completed events

- **Problem:** Every `/api/*` response is `Cache-Control: no-store`
  ([src/index.js:10-15](../src/index.js#L10-L15)), and the builder loads each slot
  from scratch ([static/app.js:809-821](../static/app.js#L809-L821)), including the
  team whose page the user just opened from a match row. Under the estimate above,
  60 of a user's 90 daily requests come from the builder.
- **Change:** For a completed event's `/api/team/:n/event/:code` response, send
  `Cache-Control: private, max-age=3600` instead of `no-store`; keep `no-store`
  for summaries, live events and everything else. In `app.js`, have the builder use
  the already-loaded summary and events for the team the user came from.
- **Alternatives considered:** a batch endpoint for several events (runs into the
  50-subrequest cap again); edge-caching responses with Workers caching (requests
  served from it are still billed as requests:
  [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/));
  R4 alone (cuts FTC calls, not Worker requests).
- **Effect:** Reliability: fewer requests and FTC calls in a burst, so fewer 429s.
  Cost (estimate): reusing slot 1 saves 5 of a builder open's 20 requests; if half
  of the remaining 12 event requests are completed events seen earlier in the
  session, that saves 6 more, so 9 a builder open instead of 20 (27 a day instead
  of 60); one repeat team-page view saves 4. That is 90 − 33 − 4 = 53 requests per
  user, and (100,000 − 144) / 53 ≈ 1,900 users a day, about 70% more headroom.
  Observability: fewer log lines; browser cache hits are invisible to us.
  Maintenance: small changes in `index.js` and `app.js`. Trade-offs: a correction
  to a completed event can take up to an hour to show in a browser that cached it.
- **Effort:** S
- **Risk:** Low. Only completed events, whose server cache is already a day long,
  get a browser cache.
- **Fits the rules:** Yes.

### C2. Measure CPU time and keep search under the limit

- **Problem:** Search parses the whole team list from KV on every request
  ([src/teams.js:113-128](../src/teams.js#L113-L128)), and the team-list walk does
  the same on every cron run just to read `loadedAt`
  ([src/teams.js:63-64](../src/teams.js#L63-L64)). Estimated at 2 to 5 ms of the 10 ms
  CPU limit, unmeasured.
- **Change:** First, read `$workers.cpuTimeMs` for `/api/teams/search` and the cron
  in Workers Logs ([Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/))
  or the CPU P99 on the metrics page. Only if search's P99 passes about 5 ms: keep
  the parsed list in module scope for a few minutes per isolate (keyed by
  `loadedAt`), and store `loadedAt` as KV metadata or a small key so the cron
  doesn't parse the list to check its age.
- **Alternatives considered:** splitting the list into per-prefix keys (more
  writes); a search index built by the walk (more code); doing nothing (fine if the
  measurement is low).
- **Effect:** Reliability: avoids `Exceeded CPU limit` errors as the list grows.
  Cost: fewer KV reads with the memo. Observability: the measurement itself.
  Maintenance: AGENTS.md says "There is no in-memory cache"
  ([AGENTS.md:85](../AGENTS.md#L85)); that line would change. Trade-offs: an
  isolate can serve a list a few minutes older than KV.
- **Effort:** S
- **Risk:** Low.
- **Fits the rules:** Yes. An in-memory memo is not a binding and needs no
  dependency.

## Observability

**What exists.** One JSON line per `/api/*` request with route, team, event,
status, total time and every FTC call's path, cache hit or miss, status and time
([src/index.js:145-153](../src/index.js#L145-L153)); a warning per FTC 429
([src/index.js:142-144](../src/index.js#L142-L144)); two lines per cron run; and
each walk's `lastRun` and `lastError` in KV ([src/teams.js:36-47](../src/teams.js#L36-L47)),
shown in the admin view ([src/admin.js:54-67](../src/admin.js#L54-L67)). Workers
Logs stores these for 7 days, and the Workers metrics page shows invocations,
error rate and CPU and wall time percentiles, free
([metrics and analytics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/)).

**What is missing.**

- **Alerting:** none. Nobody is told when the error rate rises or the cron stops.
- **Error tracking:** Workers Issues, which groups uncaught exceptions, failed
  invocations, 5xx responses and logged errors, is not enabled
  ([Issues](https://developers.cloudflare.com/workers/observability/issues/)).
- **Uptime checks:** none. Cloudflare Health Checks are not available on the Free
  plan ([Health Checks](https://developers.cloudflare.com/health-checks/)).
- **A view of FTC errors and cache hit rate:** the data is in every log line, but
  there is no saved query. The admin view covers the walks only, not request
  traffic.

**What is free.**

- Workers Logs: 0.5 GB a day, 7 days retention
  ([Observability pricing](https://developers.cloudflare.com/observability/pricing/)),
  with Query Builder for ad hoc and saved queries.
- Workers metrics and analytics, as above.
- Workers Issues: free during its open beta
  ([Issues](https://developers.cloudflare.com/workers/observability/issues/)).
- Notification monitors on a log query, sent by email or webhook; which datasets
  a monitor can use depends on the plan, so the Workers Logs dataset has to be
  checked in the dashboard
  ([Monitors](https://developers.cloudflare.com/notifications/monitors/),
  [Workers Logs alerts](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)).
- Workers Analytics Engine: 100,000 data points written a day free
  ([Analytics Engine pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/)).
  Not needed now: the log lines already carry the fields.
- **Not free:** Workers Logpush (Workers Trace Events to an external
  destination such as R2) is available on the Workers Paid plan only, so it is out
  of reach on our plan
  ([Logpush](https://developers.cloudflare.com/workers/observability/logs/logpush/)).
  On Paid it includes 10 million request logs a month, then $0.05 per million
  ([Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)),
  and each event's `logs` and `exceptions` fields share a 16,384-character limit
  before they are truncated
  ([Logpush limits](https://developers.cloudflare.com/workers/observability/logs/logpush/#limits)).
  This review recommends nothing that needs Logpush.
- A health endpoint and a status line in the admin view: ours to build (O2).

### O1. Turn on Workers Issues and add saved queries and an alert

- **Problem:** Errors and FTC 429s are logged
  ([src/index.js:142-153](../src/index.js#L142-L153)), but nothing groups them or
  tells anyone, and the cache hit rate is never looked at.
  [wrangler.toml:40-41](../wrangler.toml#L40-L41) enables logs only.
- **Change:** Add `[observability.issues] enabled = true` (Issues needs Wrangler
  4.134.0 or later; the lockfile has 4.176.0). In the dashboard, save Query
  Builder queries for FTC call status counts and the share of `ftc[].cache = "hit"`
  by route, and a monitor that emails when 429 warnings or 5xx responses pass a
  threshold in 15 minutes.
- **Alternatives considered:** a third-party error tracker (needs an SDK, a runtime
  dependency); Analytics Engine counters (more code for data the logs already
  have); Logpush (paid).
- **Effect:** Reliability: problems are found during the event, not after.
  Cost: free (Issues during beta). Observability: the main gap closed.
  Maintenance: one config line plus dashboard setup that lives outside the repo,
  so it should be written down. Trade-offs: Issues' pricing after beta is unknown;
  an alert threshold needs tuning to avoid noise.
- **Effort:** S
- **Risk:** Low.
- **Fits the rules:** Yes.

### O2. Add a health endpoint, an uptime check and a status line in the admin view

- **Problem:** A stopped cron or a broken team list shows only if someone opens
  the admin view ([src/admin.js:136-146](../src/admin.js#L136-L146)), and it has no
  one-line verdict; nothing checks that the site is up.
- **Change:** One function computes the app's health from KV only: the team list's
  age, each walk's last run time and `lastError`. `/api/health` returns it as JSON,
  200 when the team list exists and the last walk run is under 30 minutes old,
  503 otherwise; it never calls the FTC API. The admin view shows the same result
  as a status line at the top. A scheduled GitHub Actions workflow (every 15
  minutes) requests `/api/health` and fails on a non-200, which emails the
  maintainer.
- **Alternatives considered:** Cloudflare Health Checks (not on the Free plan); a
  third-party uptime service (another account); checking a team page (spends FTC
  calls on every probe).
- **Effect:** Reliability: a stopped cron is noticed within 15 minutes.
  Cost (estimate): 96 requests and about 300 KV reads a day, under 0.3% of each
  limit. Observability: one URL tells whether the backend is healthy.
  Maintenance: a small route, tested like the others. Trade-offs: GitHub turns off
  scheduled workflows in public repos after 60 days without repository activity,
  so a quiet off-season can silence the check.
- **Effort:** S
- **Risk:** Low. The endpoint reveals walk timing but no secrets or paths.
- **Fits the rules:** Yes.

## Maintenance

| Item | Position | Recommendation |
| --- | --- | --- |
| Split `app.js` into ES modules, no build step | **Yes** | M3 |
| Front-end tests | **Yes** for Vitest unit tests of pure modules; **later** for Playwright smoke tests; **no** to jsdom for now | M4 |
| JSDoc types with `// @ts-check` | **Later** | M6 |
| Linter or formatter | **Yes** to a linter in CI; **no** to a formatter | M5 |
| GitHub Actions workflow running `factory/checks.sh` on PRs | **Yes**, first | M1 |
| Dependabot for the dev tools | **Yes**, after CI | M2 |
| `AGENTS.md` conventions | **Keep** every rule; trim the Layout section, which costs more than it is worth | M7 |

On the conventions ([AGENTS.md:270-286](../AGENTS.md#L270-L286)):

- **No runtime npm dependencies in `src/`:** keep. The Worker needs nothing the
  platform lacks, and it keeps deploys and audits trivial.
- **Workers free plan, KV allowed:** keep, with a written trigger to revisit:
  sustained requests above about 70,000 a day, or the need for live-event
  precompute. Paid is $5 a month and lifts the request, CPU and subrequest limits
  ([Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)).
- **At most 50 subrequests:** keep while on Free; it is the platform limit, not a
  choice. `MAX_OUTBOUND` makes it a clear error instead of a runtime failure.
- **Credentials only from secrets, never leaving the server, and `esc()` for API
  strings in `innerHTML`:** keep. They are cheap and they guard real risks. A lint
  rule could flag unescaped template strings in `innerHTML` later.
- **The Layout section** ([AGENTS.md:7-228](../AGENTS.md#L7-L228)) is about 220 lines
  that restate the code's behaviour in detail, and 26 of the 148 commits on `main`
  start with "Document". That is the convention that costs more than it is worth
  (M7).

### M1. Run `factory/checks.sh` on every PR with GitHub Actions

- **Problem:** The repo has no `.github/` folder, so nothing runs the tests on a
  PR. The factory runs `factory/checks.sh` locally
  ([factory/checks.sh:53-65](../factory/checks.sh#L53-L65)), but PRs made by hand
  or by Dependabot merge untested, and Workers Builds deploys whatever lands on
  `main`.
- **Change:** Add `.github/workflows/checks.yml`: on `pull_request` and on push to
  `main`, set up Node 22 (the minimum in [README.md:45](../README.md#L45)) and run
  `bash factory/checks.sh`. Make it a required check in branch protection.
- **Alternatives considered:** Workers Builds' own build step (runs after merge
  for production, so too late, and spends build minutes); a pre-push hook (easy to
  skip).
- **Effect:** Reliability: broken code can't reach `main` unnoticed. Cost: free;
  standard GitHub-hosted runners are free for public repositories
  ([GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)).
  Observability: a red or green check on every PR. Maintenance: one small YAML
  file. Trade-offs: a minute or two of waiting per PR.
- **Effort:** S
- **Risk:** Low.
- **Fits the rules:** Yes. It runs the protected script as is; it does not change
  it.

### M2. Add Dependabot for the dev tools and the workflow's actions

- **Problem:** The three dev tools use caret ranges
  ([package.json:9-13](../package.json#L9-L13)) pinned by `package-lock.json`, and
  nothing proposes updates; Wrangler in particular moves fast and gates features
  such as Issues on its version.
- **Change:** Add `.github/dependabot.yml` for `npm` and `github-actions`, monthly,
  with the npm updates grouped into one PR. Only after M1, so every update PR is
  tested.
- **Alternatives considered:** Renovate (more setup for the same result); updating
  by hand (rarely happens).
- **Effect:** Reliability: security fixes arrive without anyone tracking them.
  Cost: free. Observability: none. Maintenance: about one grouped PR a month to
  review. Trade-offs: noise if not grouped.
- **Effort:** S
- **Risk:** Low with M1; without CI an update could merge broken.
- **Fits the rules:** Yes. Dev dependencies only.

### M3. Split `app.js` into ES modules without a build step

- **Problem:** [static/app.js](../static/app.js) is 1,105 lines with every view,
  the picker, two charts, the alliance builder and the strategy rules
  ([static/app.js:950-953](../static/app.js#L950-L953)) in one classic script
  ([static/index.html:84](../static/index.html#L84)). Nothing in it can be imported
  by a test.
- **Change:** Load it with `<script type="module">` and split it along its existing
  sections: `api.js` (fetching, `esc`, formatting), `picker.js`, `team.js` (team
  view, chart and `seasonNumbers`), `history.js`, `alliance.js` (builder and
  `strategyNotes`). No bundler; browsers load the modules directly. There are no
  inline `on*` handlers in `index.html`, so module scope breaks nothing.
- **Alternatives considered:** a bundler such as esbuild (adds a build step the
  stack deliberately avoids); leaving it whole (blocks M4).
- **Effect:** Reliability: none directly. Cost: a few more static asset requests,
  which are free ([static assets billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)).
  Observability: none. Maintenance: smaller files, clearer ownership, testable
  pure functions. Trade-offs: a large one-time diff that conflicts with open
  front-end PRs, so it should land when none are open.
- **Effort:** M
- **Risk:** Medium. A missed import fails at runtime, and there are no front-end
  tests yet to catch it; check every view by hand in the Preview.
- **Fits the rules:** Yes.

### M4. Unit-test the front end's pure logic with Vitest

- **Problem:** The front end has no tests. Its riskiest logic is pure:
  `seasonNumbers` ([static/app.js:498](../static/app.js#L498)) and `strategyNotes`
  ([static/app.js:958](../static/app.js#L958)), with the thresholds at
  [static/app.js:950-953](../static/app.js#L950-L953).
- **Change:** After M3, add `tests/front/*.test.js` that import those modules and
  test them in Vitest's existing `node` environment. `strategyNotes` reads the
  module's `slots`; pass the slots in as an argument so it is a pure function.
- **Alternatives considered:** jsdom (a new dev dependency, only needed to test DOM
  rendering, which is where tests are most brittle); Playwright smoke tests of the
  real pages (the best end-to-end check, but they need browsers in CI and a
  running Worker with mocked FTC data, so later, once M1 exists).
- **Effect:** Reliability: the alliance builder's numbers and notes can't regress
  silently. Cost: none. Observability: none. Maintenance: tests that document the
  rules. Trade-offs: `factory/checks.sh` measures coverage over `src/**` only
  ([factory/checks.sh:62](../factory/checks.sh#L62)), so these tests run but don't
  gate coverage unless a human changes that protected file.
- **Effort:** S once M3 is done.
- **Risk:** Low.
- **Fits the rules:** Yes.

### M5. Add ESLint in CI, but no formatter

- **Problem:** No linter config exists; unused variables and accidental globals in
  a 1,105-line classic script are caught only by review.
- **Change:** Add `eslint` and `@eslint/js` as dev dependencies, a flat config with
  the recommended rules for browser globals in `static/` and Workers globals in
  `src/`, ignoring `.worktrees/`, and run it in the M1 workflow. Fix existing
  findings in one PR first.
- **Alternatives considered:** Biome (one tool for lint and format, less known to
  contributors); Prettier (rewrites every file, and the code's hand formatting is
  deliberate, so the one-time diff costs more than it gives); no linter.
- **Effect:** Reliability: catches a class of bugs before review. Cost: free.
  Observability: none. Maintenance: one config file and occasional rule tuning.
  Trade-offs: a first PR that touches many files for lint fixes.
- **Effort:** S
- **Risk:** Low.
- **Fits the rules:** Yes. Dev dependencies only.

### M6. JSDoc types with `// @ts-check`: later

- **Problem:** Response shapes such as `eventSummary`'s are documented only in
  AGENTS.md prose; the code already has JSDoc comments
  ([src/ftc.js:39-46](../src/ftc.js#L39-L46)) but no types.
- **Change:** Not now. Once M1 and M5 are in, add `// @ts-check` to `src/ftc.js`
  and `src/summary.js` with `@typedef`s for the response shapes, checked by
  `tsc --noEmit` in CI.
- **Alternatives considered:** converting to TypeScript (needs a build step for the
  front end); doing nothing.
- **Effect:** Reliability: catches shape mismatches between `src/` and `app.js`.
  Cost: free. Observability: none. Maintenance: types to keep current, and a
  `typescript` dev dependency. Trade-offs: the payoff is smaller than CI, lint or
  tests for a codebase this size.
- **Effort:** M
- **Risk:** Low.
- **Fits the rules:** Yes. Dev dependency only.

### M7. Trim AGENTS.md's Layout section and fix stale comments

- **Problem:** The Layout section ([AGENTS.md:7-228](../AGENTS.md#L7-L228)) restates
  behaviour down to log field names, so every change needs a matching doc change.
  Some config comments have already drifted: the cron comment says "up to 10
  events" ([wrangler.toml:34-35](../wrangler.toml#L34-L35)) while
  `OPR_EVENTS_PER_RUN` is 20 ([src/opr.js:8](../src/opr.js#L8)). `factory/checks.sh`
  still carries the Python backend's branch
  ([factory/checks.sh:16-51](../factory/checks.sh#L16-L51)), and
  [.coveragerc](../.coveragerc) is the Python coverage config.
- **Change:** Cut Layout to the architecture: modules, routes and their budgets,
  KV keys, the cron, and where behaviour is specified (tests and code comments).
  Fix the `wrangler.toml` comment. The Python leftovers are in protected paths, so
  they are a human-only change.
- **Alternatives considered:** keeping AGENTS.md as the full spec (agents read it
  first, which is its value, but it drifts); generating docs from code (needs a
  tool).
- **Effect:** Reliability: none. Cost: none. Observability: none. Maintenance:
  fewer "Document …" commits and less drift. Trade-offs: agents get less context
  up front and must read the code.
- **Effort:** S
- **Risk:** Low, as long as the Conventions section stays word for word.
- **Fits the rules:** Yes.

## Ranked shortlist

In priority order: cheap changes that protect everything else first, then
reliability during events, then headroom, then maintainability. M6 (JSDoc and
`@ts-check`) is deliberately left off for now.

### 1. Run factory/checks.sh on every pull request with GitHub Actions

Add a GitHub Actions workflow that runs `bash factory/checks.sh` on every pull
request and on every push to `main`, on Node 22, and fails when it fails.

Out of scope: changing `factory/checks.sh` or its thresholds, README or AGENTS.md changes, deploy steps,
Dependabot, linting, and configuring branch protection (done by hand by the
maintainer).

### 2. Serve stale cached FTC data when the FTC API fails

When an FTC call's cache entry is stale and the upstream call fails with a 429,
a 5xx or a network error, return the stale entry instead of the error, but only
within a bounded stale window: 30 minutes past `CACHE_TTL` for short-TTL entries
(live data, event lists, team info) and 7 days past `CACHE_TTL_FINAL` for
completed events, as named constants in `src/ftc.js`. Entries are stored with
`max-age` of their TTL plus their window, and freshness is still decided from
`X-Cached-At` and `X-Cache-Ttl`. Past the window the call fails and the page shows
the same error as today. Log stale calls with `cache: "stale"`. A 401 or 404
still returns the error. A call still uses at most 3 subrequests. Tests cover
each status and both window edges.

Out of scope: retries, a visible "cached data" notice in the front end, KV copies
of responses, and changing `CACHE_TTL` or `CACHE_TTL_FINAL`.

### 3. Time out slow FTC API calls

Give every FTC API fetch a timeout (a named constant in `src/ftc.js`, 8 seconds)
and turn a timeout into a 504 error "FTC API timed out", which the stale-data
fallback can answer when it has an entry. The cron walks use the same timeout and
record it as an FTC error. Tests use a fake slow fetch.

Out of scope: timeouts in the front end, retries, and changing the walks' per-run
limits.

### 4. Enable Workers Issues and document the log queries and alert

Turn on Workers Issues in `wrangler.toml`. Add a short `docs/observability.md`
that lists the Query Builder queries to save (FTC call status counts and cache hit
share by route) and the monitor to create (email when FTC 429 warnings or 5xx
responses pass a threshold in 15 minutes), with the exact filters.

Out of scope: new log fields, Analytics Engine, Logpush, third-party error
trackers, and creating the dashboard queries and monitor (done by the maintainer).

### 5. Add a health endpoint, an uptime check and an admin status line

Add `GET /api/health`, built from KV reads only and never calling the FTC API:
JSON with the team list's age and each walk's last run time and last error, 200
when the team list exists and the last walk run is under 30 minutes old, 503
otherwise. Show the same verdict as one status line at the top of the hidden admin
view. Add a scheduled GitHub Actions workflow, every 15 minutes, that requests
the production `/api/health` and fails on a non-200.

Out of scope: request-path error rates, paid Cloudflare Health Checks, third-party
uptime services, and paging or chat alerts.

### 6. Reuse loaded teams in the alliance builder and let browsers cache completed events

Send `Cache-Control: private, max-age=3600` on `/api/team/:n/event/:code`
responses for completed events; every other `/api/*` response stays `no-store`.
When the alliance builder opens from a match row, use the summary and event data
already loaded for the viewed team instead of requesting them again.

Out of scope: caching summaries or live events, a batch endpoint, server-side
changes to the Cache API, and precomputing events.

### 7. Add Dependabot for npm dev dependencies and GitHub Actions

Add `.github/dependabot.yml` with monthly updates for `npm` (all dev dependencies
grouped into one PR) and `github-actions`. Requires the CI workflow from item 1.

Out of scope: auto-merging updates, runtime dependencies, and Renovate.

### 8. Precompute completed events into KV with the OPR walk

When the OPR walk marks an event final, also fetch its rankings and qualification
score details and store one KV key `event:<season>:<code>` with what the event
route needs for any team: trimmed matches, ranking rows, and every team's npOPR
and auto/teleop OPR. The event route serves a completed event from that key and
falls back to the FTC API when it is missing. The walk stays within the shared
50-subrequest budget, and the admin view shows how many events are stored. Tests
cover the walk, the key and the fallback.

Out of scope: live or upcoming events, backfilling past seasons faster than the
walk's normal pace, and changing the season rank.

### 9. Split static/app.js into ES modules with no build step

Load the front end with `<script type="module">` and split `app.js` into modules
along its current sections (API and formatting helpers, team picker, team view,
history view, alliance builder and strategy notes). No bundler or build step, and
no behaviour change: every view works as before in the Preview.

Out of scope: front-end tests, refactoring the logic, styling changes, and a
bundler.

### 10. Unit-test the front end's season numbers and strategy notes

With the front end in modules, add Vitest tests under `tests/` for
`seasonNumbers` and `strategyNotes`, in the existing `node` environment, with
`strategyNotes` taking its slots as an argument. Cover each strategy rule's
threshold on both sides.

Out of scope: jsdom, Playwright, DOM rendering tests, and changing
`factory/checks.sh` coverage settings.

### 11. Add ESLint to the repo and the CI workflow

Add ESLint with its recommended rules as a dev dependency, a flat config with
browser globals for `static/` and Worker globals for `src/`, ignoring
`.worktrees/`, `node_modules/` and `.wrangler/`, plus an `npm run lint` script
that the CI workflow runs. Fix the existing findings in the same PR.

Out of scope: a formatter, reformatting code beyond lint fixes, and TypeScript
checks.

### 12. Measure CPU time for search and the cron, and cut it if needed

Record the P50 and P99 CPU time of `/api/teams/search` and the cron over a week
from Workers Logs. If search's P99 is above 5 ms, keep the parsed team list in
module scope per isolate for a few minutes, keyed by `loadedAt`, and let the
team-list walk check the list's age without parsing the whole list. Update
AGENTS.md's "no in-memory cache" line if the memo lands.

Out of scope: a new search index or KV key layout, and other routes.

### 13. Trim AGENTS.md's Layout section and fix stale config comments

Shorten the Layout section of AGENTS.md to the architecture (modules, routes and
their subrequest budgets, KV keys, the cron), leaving the detailed behaviour to
code comments and tests, and keep the Conventions section unchanged. Fix the
`wrangler.toml` cron comment to match `OPR_EVENTS_PER_RUN`.

Out of scope: changing any code or behaviour, and the protected files
(`factory/checks.sh`, `.coveragerc`).
