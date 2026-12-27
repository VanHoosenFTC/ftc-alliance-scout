# AGENTS.md

ftc-alliance-scout is an alliance scouting web app for FIRST Tech Challenge,
built on the [FTC Events API](https://ftc-events.firstinspires.org/api-docs/index.html).
It defaults to the BIOBUZZ season (`FTC_SEASON=2026`).

## Layout

- `src/`: the backend, a Cloudflare Worker in plain JavaScript (ES modules, no
  runtime npm dependencies). It serves `static/` through Workers assets, proxies
  the FTC Events API with Basic auth kept server-side, and serves team data in
  two routes. `/api/team/:n/summary` (`teamSummary`) returns `{ season, team,
  events }` plus the top-level `oprRank`: it makes only the `{season}/teams` and
  `{season}/events?teamNumber=n` calls (at most 6 subrequests), and each event,
  in `dateStart` order, has only its details and `status` (`code, name, type,
  remote, dateStart, dateEnd, venue, city, stateprov, country, videos, status`).
  `videos` (`eventVideos()` in `summary.js`, also in every `eventSummary`) is the
  event model's `liveStreamUrl` then its `webcasts`, trimmed, kept only if they
  parse as http(s) URLs, and de-duplicated; it costs no extra calls or subrequests.
  `/api/team/:n/event/:code` (`teamEvent`) returns one event's `eventSummary`:
  record, rank, npOPR (`opr`, `oprRank`: least squares over the qualification
  alliances from `npQualAlliances` in `summary.js`, each alliance's final score less
  the other alliance's foul points; the walk's `eventWalkData` uses the same helper), the team's
  match results, and `autoOpr`/`teleopOpr` from the same least squares over the
  qualification score details (`{season}/scores/{code}/qual`,
  `autoPoints`/`teleopPoints`, penalties excluded). `handle()` decodes `:code` once
  and checks it against `^[A-Za-z0-9][A-Za-z0-9 ._!-]{0,31}$` (older seasons' codes
  such as `63704589465.2619`, `PACHAMP1ALLEGHENY` or `BC Champs1`; 400 `Invalid event code.`
  for anything else or a malformed escape, before any FTC call, after the season
  check), then `teamEvent` looks it up, ignoring case, in the
  team's own `{season}/events?teamNumber=n` list (the summary's call and cache
  key) and uses that event's code, dates and status upstream; a code the team
  isn't listed at is a 404. An upcoming event makes no further calls. A live event also calls
  `{season}/schedule/{code}?tournamentLevel=qual&teamNumber=<n>` (short TTL) and
  returns the team's scheduled qual matches with no score yet as
  `upcomingMatches`, sorted by `matchNumber`, each with `predictedRed`/
  `predictedBlue`: the alliance sums of the teams' npOPRs at that event, or `null`
  unless all four teams have one; every other event has `upcomingMatches: []`.
  Every event response, upcoming ones included, has `rating`: the team's alliance-scout
  rating (`walkRatings` in `src/rating.js`), rounded with `round2`, from the season's OPR
  walk state (`seasonWalk` in `opr.js`, one KV read of `opr:<season>:walk`, started by
  `index.js` alongside the FTC calls and passed to `teamEvent`/`eventSummary` as their
  trailing `walk` parameter; omitted, every rating is `null`). Priors come from the walk
  events with a numeric `allianceCount` whose end (never before their start) is before
  the event's `dateStart`. A completed or live event solves `ratedOpr` over its scored
  qual alliances, with the field mean over those alliances and the pooled events; a team
  with no qual match there yet, and every team at an upcoming event (field mean from the
  pooled events only, no further FTC call), gets its prior. Each `upcomingMatches` entry
  also has `ratingRed`/`ratingBlue`: the `round2` of the unfloored sum of the alliance's
  ratings, `null` unless both alliances have teams and every team has a rating.
  `rating`, `ratingRed` and `ratingBlue` are `null` when the walk is missing (no binding,
  a failed read, no key, or a `version` other than `OPR_WALK_VERSION`), the event has no
  parseable `dateStart`, nothing is pooled and the event has no alliances, or building
  them throws; that never changes the status or any other field. The walk read is a KV
  read, not a subrequest, and adds no FTC, TOA or YouTube call or Cache API operation;
  no KV read happens without the binding, and nothing is written.
  Each entry in `matches` has `watchUrl`, a link into the event's YouTube stream at
  that match, or `null` (`upcomingMatches` entries have no such field). Links come
  from The Orange Alliance (TOA) first, then are computed from stream times for the
  matches still without one.
  TOA links need the optional `TOA_API_KEY` Worker secret (or `.dev.vars` entry);
  without it there is no TOA call. When the event has a played match, `eventSummary`
  calls `ftcGet.toaMatches(season, code, { final })` once, which returns trimmed
  items or `null` and never throws. After the key check it reads `toa:<season>` (the
  cron's TOA event map, below) once from `TEAM_LIST`. When that value has an `events`
  object: a code in it with a key matching `^[A-Za-z0-9-]{1,40}$` goes straight to the
  matches step (no mapping step, no Cache API call or subrequest for it); a code not in
  it, or with a bad key, means no TOA for the event and no further call. Only when the
  binding is missing, the read fails, or the value is `null` or has no `events` object
  does the mapping step run, as the fallback. The mapping step finds the TOA event whose
  `season_key` is `toaSeasonKey(season)` (the last two digits of the season and of the
  next year: 2026 → `"2627"`) and whose `first_event_code`, uppercased, is the FTC code
  uppercased (divisions included: USMISECMPWF → `2627-FIM-SECMP2`), in TOA's full
  season list (`GET /event?season_key=`, about 1.1 MB); no match, several, or an
  `event_key` outside `^[A-Za-z0-9-]{1,40}$` means no TOA for the event (the same
  `toaEventMap(events, season)` in `ftc.js` builds the cron's map). Only
  `{ key }` is cached, under
  `https://ftc-alliance-scout.invalid/toa/event?season=<season>&code=<CODE>`, for
  `CACHE_TTL_FINAL` when found, and when not found for `CACHE_TTL_FINAL` on a
  completed event, else `CACHE_TTL`. Its matches step (`GET /event/<key>/matches`)
  caches only the trimmed items `{ level, series, number, play, red, blue, url }` of
  matches with a valid video, under
  `https://ftc-alliance-scout.invalid/toa/matches?event=<key>`, for `CACHE_TTL_FINAL`
  on a completed event, else `CACHE_TTL`; so videos TOA adds later to a completed
  event appear within `CACHE_TTL_FINAL`. `level`, `series` and `number` come from the
  `match_key`: `-Q010-1` is Qual 10, `-E301-1` playoff series 3 match 1 (all but the
  last two digits are the series, and `tournament_level` must be `200 + series`);
  the trailing number is the play. Cached values are re-checked. Each step needs 3
  subrequests left (else `null`), shares `MAX_OUTBOUND`, sends only `X-TOA-Key`,
  `X-Application-Origin: ftc-alliance-scout`, `Accept` and `User-Agent` with a
  `TOA_TIMEOUT_MS` (5000 ms) timeout, and is logged in `ftc` as
  `toa:event?season_key=<key>` or `toa:event/<event_key>/matches`. A network error,
  timeout, non-2xx (429 included), unparseable or non-array body gives `null` with
  nothing cached. TOA answers with `x-ratelimit-limit: 30`. `toaVideoUrl` accepts only
  an `https:` URL that `youtubeId` accepts, with a time in `t` (else `start`) matching
  `^\d+s?$`, and rebuilds it as `https://www.youtube.com/watch?v=<id>&t=<s>s`; `end`,
  every other parameter and the fragment are dropped, and a missing or other time form
  gives no TOA link. A played match pairs with the items of the same level and match
  number (and series, for a playoff); the highest play wins, and it is used only when
  its red and blue teams equal FTC's as sets. The key never appears in a cache key,
  `calls`, a log line or a response.
  The computed links need the optional `YOUTUBE_API_KEY` Worker secret (or `.dev.vars`
  entry), and work with or without TOA; without the YouTube key no YouTube call is
  made and every match TOA didn't link has `watchUrl: null`. They run only for the
  matches still without a link, and only when one of those has an `actualStartTime`,
  so when TOA links every played match no stream is resolved and no YouTube call is
  made. `youtubeId`
  (in `ftc.js`, re-exported from `summary.js`) takes a video ID (exactly 11 of
  `[A-Za-z0-9_-]`) from a
  `youtube.com`, `www.youtube.com` or `m.youtube.com` `/watch?v=<id>` or `/live/<id>`
  URL, or a `youtu.be/<id>` one; `eventYoutubeIds` collects them from `eventVideos`
  in order. When some played match has an `actualStartTime`, each `eventVideos` URL
  that isn't a YouTube URL (a redirector such as `https://fimav.us/live/2026/USMIMIQ2`),
  at most `STREAM_MAX_RESOLVE` (3, in `summary.js`) per event, in order, goes through
  `ftcGet.resolveStream(url, { final })`, which returns an array of IDs and never
  `null`. It needs the key, an http(s) URL and
  `STREAM_MAX_HOPS + 2` (5) subrequests left (else `[]` with no subrequest), reserves
  them and gives back what it didn't use. It follows at most `STREAM_MAX_HOPS` (3)
  redirects by hand (GET, `redirect: "manual"`, `AbortSignal.timeout(STREAM_TIMEOUT_MS)`,
  3000 ms, only a `User-Agent` header: no credentials, key or cookies),
  resolves each 301/302/303/307/308 `Location` against the current URL and stops
  at the first YouTube one without fetching it (`[id]`). A fimav.us page: a hop that
  answers 200 from the host exactly `fimav.us` with a `Content-Type` starting
  `text/html` (any case) has its body read through its stream reader up to
  `STREAM_PAGE_MAX_BYTES` (200,000 bytes, in `ftc.js`), then cancelled, decoded as
  UTF-8, and searched by plain regex (`pageYoutubeIds`, no HTML parser or script) for
  `youtube.com`/`www.youtube.com`/`m.youtube.com` `/watch?v=<id>` and `/embed/<id>`
  links and `youtu.be/<id>` ones, where the ID isn't followed by another ID character
  and passes the 11-character pattern; it returns them in page order without
  duplicates, at most `STREAM_PAGE_MAX_IDS` (10), as an array with a non-enumerable
  `page: true`. Every other body is cancelled unread, and any other status, no
  `Location`, a non-http(s) target, a network error or timeout, or too many hops gives
  `[]`. It never throws. The outcome, `[]` included, is cached as `{ "ids": [...] }`
  (plus `"page": true` for IDs read from a page, so a cache hit keeps the flag) under
  `https://ftc-alliance-scout.invalid/streams?url=<encoded url>` for `CACHE_TTL_FINAL`
  when the event is completed, else `CACHE_TTL`, and logged in `ftc` as
  `stream:<url>` (`cache`, the last hop's `status`, `ms`); a cached value counts only
  when `ids` is an array, keeping the entries that pass the ID pattern, at most 10. The
  old `/stream?url=` entries are never read. Nothing else from the
  redirector or page reaches a response, and `videos` still holds the original URLs.
  Michigan candidate: after every `eventVideos` URL is handled, a Michigan event
  (`stateprov` trimmed and uppercased is `MI`, or the code starts `USMI`, `isMichigan`)
  with no ID found yet also resolves `fimavUrl(season, code)`,
  `https://fimav.us/live/<season>/<code>`, unless it is already in `eventVideos` or
  `STREAM_MAX_RESOLVE` resolutions were made (it counts as one). That gives division
  events such as USMISECMPWF, which have no stream URL, Watch links. It depends on
  FiM's current page format (YouTube links in the HTML of
  `fimav.us/live/<season>/<code>`), so a format change silently means no links. A
  non-Michigan event never requests a fimav.us URL. The direct,
  resolved and page IDs, in `eventVideos` order (each resolution's IDs in place)
  without duplicates, then go to
  `ftcGet.videos(ids)`. For each of up to 50 IDs it first reads, in parallel, the
  `yt:<videoId>` record in `TEAM_LIST`: JSON `{ start, end, title, duration }` from the
  item's `actualStartTime`, `actualEndTime` (or `null`), `snippet.title` and
  `contentDetails.duration` (each `null` unless a string), and nothing else. A read
  that throws, a missing binding, or a value without a parseable `start` string counts
  as no record. A record with a non-null `end` is final: that ID is never sent to
  YouTube, and its item is rebuilt from the record in the `videos.list` shape (null
  fields left out), so with every ID final there is no Cache API or YouTube call. The
  other IDs, in order, go in one
  `videos.list?part=snippet,liveStreamingDetails,contentDetails` call
  (`snippet` costs no extra quota). That
  call shares the client's `MAX_OUTBOUND` counter (it needs 3 left, or it is skipped),
  is always cached under its URL without `key` (`CACHE_TTL_FINAL` once every returned
  stream has an `actualEndTime`, else `LIVE_RECHECK` (900 s, in `src/ftc.js`) while any
  returned stream has an `actualStartTime` and no end, else `CACHE_TTL`); that
  per-location cache entry is the whole re-check timer, and nothing about checks goes
  to KV. The call is logged in `ftc` as
  `youtube/v3/videos?part=snippet%2CliveStreamingDetails%2CcontentDetails&id=...`. Each
  returned item (fetched or from the cache) with an `actualStartTime` writes its record
  only when there was no valid record, or the stored one has `end: null` and the item
  now has an `actualEndTime`: at most two writes per video, through `ctx.waitUntil`,
  with a failed write swallowed. It never throws: any error, a bad body (a 403 quota
  answer included) or a short budget returns the items it read from KV, live ones
  included, else `null`, so only videos unknown to KV lose their links, and the route
  gives its usual response. `matchInstant` reads an `actualStartTime` with `Z` or an offset as given,
  and a zone-less one (what the FTC API sends) as wall-clock time in the event's IANA
  `timezone`, through `Intl` (no timezone, an invalid one or a bad time: no link).
  `streamSpans` copies each video's `snippet.title` (a string, else `null`) to its
  span as `title`. `watchUrl` takes the videos, in that order, whose span (its
  `actualStartTime` to its `actualEndTime`, or to now while still live) holds the
  match start. If the first came from a direct URL or a redirect, it wins. Otherwise
  only the page-read videos holding it count: exactly one wins; among several, the
  only one whose `title` contains the event's division name (ignoring case) wins, and
  anything else gives `null`. The division name (`divisionName`) is the text after the
  last `" - "` in the event's `name`, trimmed, and only when `divisionCode` is a
  non-empty string, so a parent event such as USMISECMP has none. The chosen video
  links `https://www.youtube.com/watch?v=<id>&t=<s>s` with
  `raw = floor((match − reference) / 1000)` and `s = max(0, raw − WATCH_LEAD_IN)`;
  `WATCH_LEAD_IN` is 10 seconds. The reference point is `actualStartTime`, except when
  YouTube left part of the livestream out of the recording: when the stream has an
  `actualEndTime`, its `contentDetails.duration` (parsed by `parseDuration`, a strict
  ISO 8601 `P[nD][T[nH][nM][nS]]`) is more than 0 seconds, and the live time minus
  that duration is more than `RECORDING_GAP_THRESHOLD` (60 seconds, in `summary.js`),
  offsets count back from `actualEndTime − duration`. Then a match with `raw < 0` or
  `raw` above the duration falls outside the recording and gets `null`, and
  `eventSummary` writes one log line per such video per request:
  `{"msg":"YouTube recording gap","event":<code>,"video":<id>,"gapSeconds":<live
  seconds − duration, rounded>}`. A still-live stream, a missing, malformed or zero
  duration, or a gap at or below the threshold keeps `actualStartTime`. Known limit:
  counting from the end assumes the gap fell before the matches, so when it falls in
  the middle of them, the matches before it land too early; only a per-video manual
  offset (not built) would fix that. The key never appears in responses, logs, cache
  keys or the front end.
  YouTube quota: `videos.list` costs 1 unit of the free 10,000 a day. While a stream
  is live, the Cache API allows at most one call per event per `LIVE_RECHECK` (15
  minutes) per Cloudflare location, and an ended video costs 0 units from every
  location, because its KV record answers. On a busy Saturday with 25 events live for
  8 hours of play, each viewed all day from one location, that is 25 × 4 × 8 = 800
  units, plus about one call per event for first sight and one for the end: inside
  the 1,000-unit aim. The re-check timer is per location, so each extra Cloudflare
  location that views every live event all day adds up to about 800 more: the
  1,000-unit aim holds for one location, and the free 10,000 then lasts about 12 such
  locations. Past that, YouTube answers 403 `quotaExceeded` and only videos already
  in KV keep their links until the quota resets.
  KV writes a day: at most 2 per video seen live, so for example 25 events × up to 3
  started videos × 2 = 150, plus the walks' roughly 300, plus at most 4 per season for
  the TOA event map (32 by default), inside the free 1,000.
  Each event request is its own Worker invocation and costs at most
  39 subrequests on a cold cache (the worst case, with the TOA mapping step as the
  fallback; a `toa:<season>` map hit skips that step's 3): 3 for the events call, plus 9 for a completed
  event (matches, rankings, scores) or 12 for a live one (plus the schedule call),
  plus at most 6 for the two TOA calls, plus at most 15 for stream-link resolution (5 per resolution, the Michigan
  candidate included; a page's body is part of a hop already counted) and at most 3
  for the YouTube call. KV reads and writes are not counted in it (Cloudflare limits
  them separately); the YouTube records make at most 50 reads and 50 writes per
  request, plus the one `opr:<season>:walk` read for `rating`.
  `/api/config` returns `{ season, seasons, configured }`: `seasons` is
  `SUPPORTED_SEASONS` (`[2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019]`, defined in `src/ftc.js`) plus
  `FTC_SEASON` if it is missing, newest first. Every `/api/*` route returns 400
  before routing for a `?season=` that isn't a number or isn't in `seasons`; with
  no `season` it uses `FTC_SEASON`.
  A scheduled handler loads the season's team list into Workers KV, and
  `/api/teams/search` matches teams by number prefix or name against that stored
  list (current season only). `index.js` routes `/api/*` and holds the `scheduled` handler, `ftc.js` is
  the API client (Basic auth from Worker secrets, responses cached with the Cache
  API for `CACHE_TTL`, or `CACHE_TTL_FINAL` for matches, rankings and score
  details of ended events; `opts.cache === false` skips the Cache API; it counts
  every subrequest, fetch and Cache API `match`/`put`, and never makes more than
  `MAX_OUTBOUND` (50): a cached call reserves 3 before it starts and gives back what
  it didn't use, below 3 left it only fetches, at 0 it throws a 503 `ApiError`, and
  `ftcGet.remaining()` returns what is left), `summary.js` holds the
  analytics and summaries, `teams.js` the team-list walk and search, `opr.js`
  the OPR walk and the season rank lookup, `toa.js` the TOA event map step, and `admin.js`
  the hidden admin view.
  `index.js` writes one JSON log line per `/api/*` request (route, team, event,
  status, time and each FTC call; `event` is the validated code on the event route
  and `null` otherwise), plus a `console.warn` for each 429 that names its upstream
  (`"YouTube API rate limited (429)"` for a `youtube/` path, `"Stream link rate
  limited (429)"` for a `stream:` one, `"TOA API rate limited (429)"` for a `toa:`
  one, else `"FTC API rate limited (429)"`), one
  `{"msg":"YouTube quota exceeded (403)",route,path}` for each YouTube 403 whose body
  lists the reason `quotaExceeded` (its `ftc` entry gets `reason: "quotaExceeded"`),
  and three per
  scheduled run (`task: "team-list"`, then `task: "opr-rank"` with `season`,
  `status`, `events`, `eventsLeft`, `teams`, `error` and `ms`, then `task: "toa-map"`
  with `season`, `status` (`off`, `idle`, `no-budget`, `done` or `error`), `events`,
  `error` (the TOA HTTP status of a failed call, else `null`) and `ms`); it never logs
  credentials or the TOA key.
  The admin view (`src/admin.js`, `adminPage(env)`) is a read-only HTML page of both
  walks' progress at `/api/<ADMIN_PATH>`, where `ADMIN_PATH` is an optional Worker
  secret (or `.dev.vars` entry). It is disabled when the secret is unset or empty.
  `fetch()` serves it only for a `GET` whose pathname equals `/api/` plus the secret,
  compared with the constant-time `safeEqual`, before any other routing; everything
  else, the same path with another method or an extra segment included, is handled as
  before (an unknown `/api` path is the usual 404). Its log line is
  `{ route: "admin", status, totalMs }`, and an unknown `/api` path that contains the
  secret is logged as `"(redacted)"`: the path and the secret never appear in logs,
  responses or the repo. It reads at most `teams:<FTC_SEASON>:walk`,
  `teams:<FTC_SEASON>`, and `opr:<season>:walk` and `opr:<season>` for each of
  `config(env).seasons`, each once (18 KV reads by default); it never calls the FTC API
  and writes nothing. A missing key shows as "no data" or "not started", a failed read
  as "read failed" for that key only, and a missing binding still renders a 200. Every
  dynamic value goes through its `esc()`, and the page has no script.
  The team-list walk: each cron run fetches up to `TEAM_PAGES_PER_RUN` (40) pages of
  `{season}/teams`, saving its cursor and trimmed teams under the KV key
  `teams:<season>:walk`, and writes the complete list to `teams:<season>` only after
  the last page. A complete list younger than `TEAM_LIST_REFRESH` (6 hours) makes
  the run do nothing. An FTC error writes `teams:<season>:walk` once, with the cursor
  and teams from before the run (or a new walk's start state), so the next run
  resumes from the same page. Search reads only `teams:<season>`, never calls the FTC API,
  and returns 503 until the first walk finishes. There is no in-memory cache.
  The OPR walk (`opr.js`) runs on the same cron after the team-list walk, with the
  same FTC client, so the two walks together never make more than `MAX_OUTBOUND`
  (50) subrequests. Each run works on the first season in `config(env).seasons`
  (newest first) with work: it loads `{season}/events` when its walk state is
  missing, or older than `OPR_EVENT_LIST_REFRESH` (6 hours) while some event isn't
  final, then fetches `{season}/matches/{code}` (both `cache: false`) for up to
  `OPR_EVENTS_PER_RUN` (20) due events while `api.remaining() >= 1` (about 60 hours (2.5
  days) of runs to backfill the past seasons after a deploy). An event is due
  when it isn't final or upcoming and was never fetched, or is live and was fetched
  `OPR_LIVE_REFRESH` (1 hour) ago or more, or has ended and either was last fetched on
  or before its end date (UTC), was fetched `OPR_GRACE_REFRESH` (6 hours) ago or more,
  or is past its grace period. The grace period is over once today (UTC) is more than
  `OPR_FINAL_GRACE_DAYS` (3) days after `dateEnd` (or `dateStart`): `dateEnd`
  2026-12-05 is over from 2026-12-09. A fetch makes an event final only when its grace
  period is over, and a final event is never fetched again; each fetch replaces the
  event's `oprs`. Each event's result is its npOPR (non-penalty OPR, what FTCScout
  ranks by): `computeOpr` over `npQualAlliances` (in `summary.js`, shared with the
  team page), each alliance's score less the other alliance's `scoreRedFoul`/`scoreBlueFoul`
  (a non-number counts as 0), so the season rank is by best npOPR, the same value the
  team page shows.
  State lives in `TEAM_LIST` under `opr:<season>:walk` (`{ version, listLoadedAt,
  events: { code: { dateStart, dateEnd, fetchedAt, final, oprs, scoreSum, allianceCount } } }`,
  kept for good; `eventWalkData` builds the fetched fields: each `oprs` entry is
  `[team, npOpr, qualMatches]`, `qualMatches` the team's `npQualAlliances` alliances there,
  and `scoreSum`/`allianceCount` the sum and count of those alliances' non-penalty scores;
  a list reload carries all three forward and a new code starts with `oprs: []` and no
  totals),
  and each team's best npOPR under `opr:<season>`
  (`{ season, updatedAt, teams: [[number, bestOpr, code], ...] }`, best first). Every
  walk write stores `version: OPR_WALK_VERSION` (3); a saved state of any other version
  (or none) has no final events (`isFinal(state, e)`, used by `dueEvents`, `isComplete`
  and the admin view), and the next run that writes it stores every event it didn't
  fetch with `final: false`. That is a one-time repair: every event is refetched once,
  within the normal per-run cap. A run makes at most 2 KV writes and none when it has
  nothing to do; an FTC error writes only that season's walk key, once, with the events
  from before the run (all `final: false` when the saved state was of another version;
  or `{ version, listLoadedAt: null, events: {} }`, which still loads the list next run).
  Each walk run that writes KV stores `lastRun` (`{ startedAt, finishedAt, ms, status,
  pages | events, ftcCalls, rateLimited, ftcErrors, subrequests, kvWrites }`, from
  `runRecord` in `teams.js`) and `lastError` (`{ at, status }` or `null`, carried
  forward until a newer error) inside the object it writes: the team-list walk key, or
  `teams:<season>` on its final run, and the OPR walk key. `runScheduled` gives the
  shared client a `calls` array; each walk counts only its own entries, and
  `subrequests` (`MAX_OUTBOUND - api.remaining()`) is cumulative for the invocation.
  No call paths or error text are stored.
  The TOA event map (`toa.js`, `refreshToaMap`) runs last on the same cron and client, after
  the OPR walk, so it only gets whatever budget the walks leave (it needs 1). With no
  `TOA_API_KEY` it does nothing (no KV read). Otherwise it reads `toa:<season>` for each of
  `config(env).seasons`, newest first, and refreshes the first that is missing, malformed (no
  numeric `updatedAt`) or `TOA_MAP_REFRESH` (6 hours) old: one uncached
  `GET /event?season_key=` (`ftcGet.toaEventMap(season)`, 1 subrequest, logged as
  `toa:event?season_key=<key>`), then one write of `toa:<season>` as `{ season, updatedAt,
  events: { CODE: eventKey, ... } }` (built by `toaEventMap`; nothing else from TOA's list is
  stored). Nothing due, no budget left or a TOA failure writes nothing, so the old map stays
  and a later run retries; a run refreshes at most one season. A new TOA event gets its link
  after the next refresh.
  `/api/team/:n/summary` adds a top-level `oprRank`
  (`{ rank, of, topPercent, bestOpr, event }`, ties sharing a rank, `topPercent`
  rounded up and at least 1) from one KV read in `seasonOprRank`, or `null` when the
  key, the team or the binding is missing or the read fails; it never changes the
  summary's status. It is separate from each event's in-event `oprRank`. It also adds a
  top-level `rating`: the team's prior as of today (UTC) from the season's OPR walk
  (`seasonRating(seasonWalk(...), team)`; walk events whose end is before today, field
  mean from those events only), rounded with `round2`; a team with no earlier event gets
  the field mean. It is `null` when the walk is missing (as for the event route), nothing
  has ended yet, or building it throws, and never changes the status. So the summary makes
  two KV reads (`opr:<season>` and `opr:<season>:walk`, in parallel with the FTC calls)
  and the event route one; neither adds a subrequest.
  `/api/team/:n/history` returns `{ team, seasons: [{ season, rank, of, topPercent,
  bestOpr, event }, ...] }`, one entry per season of `config(env).seasons`, newest
  first, from `oprHistory` in `opr.js`: `seasonOprRank` for each season in parallel,
  so one `opr:<season>` read per season (8 by default), no KV writes and no FTC calls
  or client. A season with no rank (missing key, team or binding, or a failed read)
  has every field but `season` `null`, and the route is still 200, including without
  FTC credentials. `?season=` is validated like every route but otherwise ignored.
  `/api/team/:n/awards` (`teamAwards` in `summary.js`) returns `{ season, team, awards }`
  for the selected season: it calls `{season}/awards/{team}` and the team's
  `{season}/events?teamNumber=n` list (the summary's call and cache key, so usually a hit
  after the summary) in parallel, both with the default `CACHE_TTL`, so at most 6
  subrequests and no KV read or write, TOA or YouTube call. Each award is trimmed to
  exactly `{ name, series, eventCode, eventName }`: `name` trimmed (an award without a
  non-empty name is dropped), `series` when a finite number else `null`, `eventCode` when a
  string else `null`, and `eventName` the `name` of the team's event whose `code` matches,
  ignoring case, else `null`. Nothing else is passed through, and never `person` (a
  student's name). A missing or non-array `awards` gives `[]`. Awards are sorted newest
  first by the matched event's `dateStart`, those with no matched event or date last, ties
  in the API's order. An FTC error from either call keeps its status. The summary and
  event routes are unchanged.
- `wrangler.toml`: the Worker config. Workers static assets serve `static/` with a
  single-page-app fallback; only `/api/*` (and `/__scheduled`, so
  `--test-scheduled` can reach the cron handler) runs the Worker first. `[vars]` holds
  `FTC_SEASON`, `CACHE_TTL` and `CACHE_TTL_FINAL`; `[[kv_namespaces]]` binds the
  `TEAM_LIST` namespace; `[triggers] crons` runs the team-list walk, then the OPR walk, then the TOA
  event map step (`toa-map`), every 10 minutes;
  `[observability]` enables Workers Logs. `[previews.vars]` and
  `[[previews.kv_namespaces]]` configure Workers Previews (one per branch): the same
  vars, and `TEAM_LIST` bound to the separate `PREVIEW_TEAM_LIST` namespace, which
  holds a one-time copy of production's `teams:<season>` because crons don't run in
  Previews (so Previews have no `opr:<season>` or `opr:<season>:walk`, and `oprRank` and every `rating` field are `null` there). Preview FTC secrets live in the Preview base config. Never point
  `previews` at production resources.
- `src/rating.js`, `src/backtest.js` and `src/backtest-cli.js`: a per-team rating
  model and its backtest. The Worker uses `rating.js` (through `summary.js` and
  `opr.js`) for the routes' `rating` fields; `backtest.js` and `backtest-cli.js` are
  still not used by the Worker (nothing in `index.js` imports them).
  `walkPriors(state, start, teams)` builds the prior inputs from an OPR walk state the
  way `backtest()` does, in one pass and with history only for the teams asked about
  (each distinct date string parsed once; the field averages from per-date running totals
  through `fieldAverages(pool)`, which answers like `fieldAverage` with a binary search),
  and `walkRatings(state, start, alliances, teams)` turns them into ratings; `clampedEnd`
  and `allianceTotals` are shared with backtest's `prepare`.
  `rating.js` is pure: the rating is npOPR solved by least squares with a ridge pull
  toward each team's prior, `(AᵀA + PRIOR_WEIGHT·I) r = Aᵀb + PRIOR_WEIGHT·prior`
  (`ratedOpr`, through `solveLinear`), where the prior (`teamPrior(history, fieldMean,
  start, fieldNow)`) is the team's npOPRs at earlier events, each weighted by its qual
  matches times `0.5^(days / PRIOR_HALF_LIFE_DAYS)` (a 56-day half-life; `days` is the
  whole UTC days from that event's end to this event's start, at least 0) and scaled by
  a season-drift factor, `fieldNow / fieldThen` clamped to `DRIFT_MIN`–`DRIFT_MAX`
  (0.67–1.5; 1 when either is `null` or not positive), then shrunk toward the field mean
  by `PRIOR_SHRINK` matches; a team with no history or no match yet sits at its prior,
  so every team has a rating from its first match. A field average at a date
  (`fieldAverage` in `rating.js`, re-exported by `backtest.js`) is the mean alliance non-penalty score over
  `ALLIANCE_SIZE`, over the qual alliances of pooled events ending in the
  `FIELD_WINDOW_DAYS` (28) days up to it (`fieldThen`, at an earlier event's end, counts
  events ending on that date, the event itself included; `fieldNow`, at this event's
  start, only those ending before it); with fewer than `FIELD_MIN_ALLIANCES` (200) in
  the window it is the season-to-date mean of the pooled events ending by then, and
  `null` with none. The constants are fixed in code. `backtest.js` is pure: `backtest(events)` replays
  completed events in `dateStart`, `dateEnd`, `code` order and each event's scored
  two-alliance qual matches in `matchNumber` order, and predicts each match with three
  models: `atEvent` (npOPR over this event's earlier matches), `lastEvent` (each team's
  npOPR at its most recent earlier event) and `rating` (the model above, with the field
  mean over every earlier alliance). No leakage: a prediction (its history, field
  averages and drift included) uses only events that ended strictly before this event's
  start date and this event's matches with a lower `matchNumber`, never its own result,
  later matches or overlapping events. On 2025 (`npm run backtest -- --season 2025`,
  1,853 events, 18,524 common matches) the common set gives `rating` 79.04% winner
  accuracy and a 22.13 score MAE, against 74.23% and 29.24 for `atEvent` and 74.17% and
  28.42 for `lastEvent`. It returns
  each model's `predicted`, `skipped`, `winnerMatches`, `winnerAccuracy` (actual ties
  left out, a predicted tie wrong), `scoreMae` and `marginMae` on non-penalty scores,
  the same over the `common` matches all three predicted, and every match's
  `predictions`; `formatTable` prints them. `backtest-cli.js` holds everything the
  script does besides wiring, with `fetch` and `fs` injected so it is tested like the
  rest of `src/`: `.dev.vars` parsing, the arguments, sequential FTC fetches with Basic
  auth (credentials read only when a fetch is needed, and never printed or written),
  and the response cache.
- `scripts/backtest.mjs`: `npm run backtest -- --season <year> [--max-events <n>]`, a
  thin local entry point into `runBacktest` in `src/backtest-cli.js`. `--season`
  defaults to `FTC_SEASON` in `.dev.vars`, else 2026, and must be in
  `SUPPORTED_SEASONS`; `--max-events` keeps the earliest `n` completed events. It loads
  `{season}/events`, keeps the completed, non-remote events and fetches
  `{season}/matches/{code}` for each, one at a time, with the `.dev.vars` credentials.
  Each raw response is cached in the gitignored `.backtest-cache/<season>/`
  (`events.json`, `matches-<CODE>.json`, the code URI-encoded in the file name and the
  request path) and read from there on later runs, so a rerun
  with a full cache makes no requests and needs no credentials; delete the folder to
  refetch. A failed request prints only its path and status and exits 1. It prints one
  line per fetched event, the counts and the table. It is not part of `checks.sh` and
  tests never run it.
- `package.json`: dev tools only (`wrangler`, `vitest`, `@vitest/coverage-v8`,
  `jsdom`), with `package-lock.json` committed. Its scripts are `test`, `test:static`,
  `dev` and `backtest` (`node scripts/backtest.mjs`).
- `static/`: the front end in plain HTML, CSS and JavaScript, with no build step.
  `app.js` is an ES module (`<script type="module" src="/app.js">`, the last element
  in `index.html`'s `<body>`) and holds the views and `attachTeamPicker(input,
  { onSelect })`, a reusable team autocomplete for any text input. `logic.js` holds
  the DOM-free logic `app.js` imports with a relative path: `esc`, the formatters
  (`fmtRecord`, `fmtNum`, `fmtInt`, `fmtDates`, `seasonLabel`, `seasonOptionLabel`,
  `ordinal`), the `GAME_NAMES` table,
  `teamLink(number, savedNumber)`, `isWebUrl`, `videoLinks`, `niceStep`, `seasonNumbers`, `leftOutNote`,
  `historyLabel`, `oprChart(events, teamNumber, width)`, `historyChart(d, width)`,
  `matchTeams(m, teamNumber)`, `predictedScores(slots, key)` (sums each alliance's
  floored `key`, `"opr"` by default), `allianceSum(slots, a,
  key, floored)`, `strategyNotes(slots, a, other)` and the thresholds; it never
  touches `document`, `window`, `localStorage` or `fetch`, so `app.js` passes in
  `window.innerWidth`, the viewed team number and its `slots`. The team view renders from the summary
  first (header, `oprRank` line and every event card in its section), then
  requests `/api/team/:n/event/:code` for every live and completed event at once
  (none for upcoming ones); each such card shows "Loading event data…" until its
  response arrives, then its stats and matches, or that event's error message,
  and late responses from an older load are dropped by `homeToken`. Each result
  is merged into its entry in `lastSummary.events`. `seasonNumbers(events)` builds
  the season record, best, latest (with auto/teleop) and average npOPR and the event
  counts in the browser from the events loaded so far; the stats grid and the
  chart are redrawn as each event arrives, with a "Loading N of M events…" note
  while any is pending, and a note saying how many events failed to load and are
  left out of these numbers when any did. Every total OPR value in the front end is
  labelled "npOPR" (the stats cards "Best npOPR", whose sub-line "Non-penalty OPR,
  quals" explains the term, and "Latest npOPR"; each event card; the chart; the
  builder); auto and teleop keep their labels. The alliance-scout rating is never
  labelled npOPR: a fifth stats card "Scout rating" shows the summary's top-level
  `rating`, with the sub-line "Alliance-scout rating: npOPR pulled toward past
  events, not npOPR", and each loaded live or completed event card adds a "Scout
  rating" figure (its `rating`) after npOPR; a `null` rating shows "—". The team view shows an inline-SVG
  "npOPR by event" chart with each point's npOPR labelled, then an "Awards" section, then "Live events" (only
  when an event is live), "Upcoming events" and "Past events" (completed only,
  newest first). Past and live event cards show one "Watch video" link per
  `videos` URL in the card header ("Watch video 1", "Watch video 2" when several),
  re-checked as http(s) in the browser, opening in a new tab, with an `aria-label`
  naming the event and "opens in a new tab". The "Awards" section (`#home-awards-title`,
  `#home-awards`) requests `/api/team/:n/awards` (with `?season=`) once the summary has
  rendered, alongside the event requests: it shows "Loading awards…" with no count, then a
  count in the heading and one item per award in the response's order (its name and its
  `eventName`, else `eventCode`, else nothing), or "No awards this season." with a count of
  0; a failure shows its message in an error line inside the section only, with no count and
  no Retry. A response from an older load is dropped by `homeToken`, and every API string
  goes through `esc()`. A live event card's matches are open, in two
  groups:
  "Completed" (scored match rows) and "Upcoming" (`upcomingMatches` rows with the
  predicted score, or "—", then a second line "rating R-B" from `ratingRed`/`ratingBlue`,
  or "rating —" when either is `null`). Each match row is a plain `div.match` (no
  control inside another): its partner and opponent numbers are team links, and an
  accent-coloured "Alliance builder ›" chip at its right edge ("Builder ›" at 480px
  and below) is a `button.match-open` named "Open <match name> in alliance builder",
  the keyboard way to open the builder; a pointer click anywhere else on the row
  (not on a team link or the Watch link) opens it too. Each
  "Matches" section with at least one row starts with a one-line tap hint in an
  accent-tinted callout. A completed match row whose `watchUrl` passes `isWebUrl`
  is wrapped in a `.match-row` with a "Watch" link (an `aria-hidden` play icon and the
  text "Watch") beside the row (under its "Builder ›" chip at 480px and
  below, so the row keeps its height), never inside it, so it opens only the video
  in a new tab, with the `aria-label` "Watch <match name> video, opens in a new tab";
  rows without one, and all upcoming rows, are the plain `div.match`. A team link
  (`teamLink` in `logic.js`) is a `button.team-link` styled as link text with
  `data-team` and the `aria-label` "Open team N"; activating one, in a match row or a
  builder slot, calls `loadHome(N)` for the picked season and never changes
  `ftcScout.team`. The saved team's link (read from localStorage when the row or slot
  is drawn) gets `is-mine` (weight 800 and an underline) and the label "Open team N,
  my team". On any other team's page, nothing saved included, the `.team-header` has a
  "Make this my team" button (`#make-my-team`): it saves the viewed team under
  `ftcScout.team`, changes nothing else on the page (no request or redraw), becomes a
  `role="status"` "Saved as your team." and marks "My team" current. The header's
  season picker (`#season-select`, filled from `/api/config`'s `seasons`) labels each
  option with the year range and the game name ("2026–27 · BIOBUZZ", from
  `seasonOptionLabel` and the constant `GAME_NAMES` table in `logic.js`); a season with
  no name in the table shows the year range only, and the History view keeps
  year-only labels (`seasonLabel`). It saves its
  choice under the localStorage key `ftcScout.season` (next to `ftcScout.team`);
  `teamPath()` adds `?season=` to every team request (not search), and changing it
  reloads the current view. `teamInfo` (in `/api/team/:n` and the summary) turns
  the FTC API's 400 "Team number N was not found", or an empty team list, into a 404
  `Team N has no 2019–20 season.`; on that 404 the team view's error view reads "No
  season for this team" and "Pick another season above.", with no Retry, and keeps
  the nav and "Change team". A top nav in the header has "My team" (the saved
  team's page, or the picker) and "Alliance builder". Directly under the team
  view's stats cards, `oprRank` shows as "npOPR rank #167 of 6,236 teams · top 3% · best npOPR 98.3"
  (numbers formatted with `toLocaleString("en-US")`), and nothing when it is `null`;
  `show(view)` hides it on the loading and error views and marks the active item
  with `aria-current="page"`: on the team, History and error views "My team" is
  current only while the team shown (on the error view, the team being loaded) is the
  saved team, so on another team's page or history neither item is current; on the
  picker it is "My team", and on the builder "Alliance builder". Below the rank line (or in its place when there is no
  rank) an "OPR history ›" link opens the History view (`view-history`) for
  `lastSummary.team`, with "← Back to team page". It fetches `/api/team/:n/history`
  only when opened (a loading line, then an inline error on failure; `historyToken`
  drops a response from an older open) and shows the best season (lowest
  `topPercent`, the newer on a tie), an inline-SVG chart of the world percentile per
  season (oldest on the left, best at the top, one column per season so labels never
  overlap, and an unranked season as "no rank" with no point and a break in the line,
  redrawn on resize; each column is at least `HISTORY_MIN_COL` (96) units, and when the
  columns don't fit the card the SVG is drawn that much wider at one pixel per unit and
  its `.history-chart` card scrolls sideways, starting at the right end so the newest
  seasons show first, while the team page's chart is unchanged), and a table newest first; with no ranked season it shows "No
  world rank yet". The season picker leaves the History view alone, and its Back
  reloads the team page when the picked season changed meanwhile. The alliance builder view (`view-alliance`) opens
  empty from the nav's "Alliance builder" item, with no event, so every team uses
  its season-latest npOPR; or from any match row in an event's "Matches" list
  (completed or upcoming), which prefills the match's red and blue teams with
  the viewed team in slot 1 of
  its own alliance and uses each team's npOPR at that event where it played it,
  else its season latest. A ready slot shows its number as a bold team link, which
  leaves the builder for that team's page. It has two Red and two Blue team slots, each loading
  the team's `/api/team/:n/summary` and then its live and completed events in
  parallel (`Promise.allSettled`; a failed event is left out, and the slot is ready
  once all have settled), with the season latest from `seasonNumbers` (and the
  same left-out note when any event failed and the slot isn't using an OPR
  "at this event"), and a
  prediction from the npOPR sums. Each slot leads with its "Scout rating"
  (`.slot-rating`, larger and bolder): the
  team's `rating` at the builder's event when its merged entry there has a numeric
  one ("at this event"), else the summary's `rating` ("season"), else "no scout
  rating yet"; the npOPR · Auto · Teleop line follows it as secondary (`.slot-opr`,
  smaller and muted). Below the alliance panels, the first prediction block
  `#alliance-rating-prediction` shows the heading "Alliance-scout rating prediction",
  then "Red/Blue predicted (rating)" from `predictedScores(slots, "rating")`, a bar
  labelled "Rating: Red …", the verdict and "Negative ratings count as 0 in the
  prediction." when any is negative; unless all four slots are ready with a
  numeric rating it shows "No rating prediction yet. Waiting on: …" instead. Below it,
  the npOPR block `#alliance-prediction`, drawn by the same `renderPrediction` with its
  own labels, shows the heading "npOPR prediction" (the same `.prediction-title`) in
  every state, then "Red/Blue predicted", a bar labelled "npOPR: Red …", the verdict
  and "Negative npOPRs count as 0 in the prediction." when any is negative, or "No
  prediction yet. Waiting on: …" when it can't predict. Each
  alliance panel shows each team's scout rating, npOPR, auto and teleop OPR, the
  alliance sums ("Scout rating", npOPR, Auto, Teleop, each with a "<label> leaves
  out team N (<missing>)" note per ready team without the value, such as
  "Scout rating leaves out team N (no scout rating)"), and rule-based strategy
  notes grouped as Game plan, Autonomous, Teleop
  and Defense. Each note leads with an instruction to the drive team, one call
  per decision, with the numbers after it. The Game plan and the defense rule's
  "behind or tied" check use the scout rating prediction when all four slots are
  ready with a rating ("Ahead by M on scout rating (mine vs theirs; npOPR m2 vs
  t2)", "Tied at X on scout rating (npOPR m2 vs t2)", the npOPR part left out
  unless all four have an npOPR), else the npOPR prediction ("Ahead by M on npOPR
  (mine vs theirs; not every team has a scout rating)", "Tied at X on npOPR (not
  every team has a scout rating)"), else no Game plan; the rule's ahead reason
  reads "we're ahead on the scout rating prediction" or "… on the npOPR
  prediction". The Autonomous and Teleop notes and the defense target and
  defender stay on auto and teleop OPR. The "we defend" rule fires when the
  alliance is behind or tied on that prediction, the other alliance's top teleop
  scorer has at least `DEFENSE_TARGET_SHARE` of its teleop, and our lower teleop
  scorer is under `DEFENSE_RATIO` of that target; the same rule with the
  alliances swapped adds an "expect defense" note. The thresholds are named
  constants in `app.js` (`WEAK_AUTO_RATIO`, `DEFENSE_RATIO`,
  `DEFENSE_TARGET_SHARE`).
  `styles.css` holds the design tokens in `:root`. `favicon.svg` is the site icon,
  linked from `index.html`'s `<head>`: hand-written SVG in the alliance red and blue.
  `index.html` has a static footer that credits the FTC Events API; it must stay
  outside `<main id="app">` so it shows on every view.
- `tests/*.test.js`: Vitest tests for `src/`, with the FTC API mocked; `tests/setup.js`
  stubs `fetch` and `caches` and fails a test on any unstubbed upstream call.
  Tests never call the real API. Front-end tests: `tests/logic.test.js` unit-tests
  `logic.js` under node; `tests/app*.test.js` run under jsdom through the per-file
  `// @vitest-environment jsdom` docblock (`vitest.config.js` keeps `environment:
  "node"`). Each builds `document.body` from the real `static/index.html`, sets
  localStorage, stubs every `/api/*` call it expects and imports `app.js` fresh
  (`vi.resetModules()`), so boot runs again; the helpers are in `tests/dom.js`, whose
  `mockApi` hands any other URL to the setup's failing `fetch`.

## Setup for a fresh checkout

```bash
npm ci
```

The app needs FTC API credentials in `.dev.vars` (`FTC_API_USERNAME`,
`FTC_API_TOKEN`; see `.dev.vars.example`), the one local credentials file. It can
also hold `ADMIN_PATH`, `YOUTUBE_API_KEY` (a YouTube Data API key for the
computed per-match Watch links, off when empty) and the optional `TOA_API_KEY` (The
Orange Alliance API key for per-match video links, off when empty; see
`.dev.vars.example`).
`.dev.vars` is gitignored; when deployed, the Worker reads them from Worker
secrets. `factory/bin/job` copies the main checkout's `.dev.vars` into each new
factory worktree, or, if there is none, writes the two FTC keys from a legacy
`.env`. In an older worktree without it, copy it by hand from the main checkout:
`[ -f ../../.dev.vars ] && cp ../../.dev.vars .dev.vars`.
Without it the pages still load, but `/api/team/*` returns 503.

## Dev server

```bash
npx wrangler dev --port <port>
```

It serves http://localhost:<port> (Wrangler's default is 8787).

To run the scheduled team-list walk locally, add `--test-scheduled` and request
`http://localhost:<port>/__scheduled`; each request is one cron run against the local
KV in `.wrangler/`. Repeat until its log line shows `"status":"complete"`. Never add
`--remote` in a factory job: it runs against production resources.

## Validation

```bash
bash factory/checks.sh
```

This runs `npm ci` and Vitest with coverage over `src/**` and `static/**/*.js`. It
fails if line coverage or branch coverage is below **90%** in any single file under
`src/` or `static/`, new files included: the minimum is per file, not on the total.
It prints every file's coverage, and also fails if a JS file under `src/` or
`static/` wasn't measured. Every new file and new behaviour in `src/` or `static/`
needs its own tests. It then runs the factory's Python tests in `factory/tests/`
(`python3 -m unittest discover -s factory/tests -t factory/tests`, stdlib only). The
minimums and the measured files are set in `checks.sh`, not in `vitest.config.js`,
and factory jobs can't change them.

To run the tests on their own: `npm test`.

```bash
npm run test:static
```

This runs every test with coverage over `static/**/*.js` and fails if any single
file there (`app.js`, `logic.js` and any new one) is below 90% line or branch
coverage: the front-end half of what `checks.sh` measures, handy after a
front-end change.

## Conventions

- Keep `src/` free of runtime npm dependencies: Workers and Web-standard APIs only.
  Dev tools go in `devDependencies`.
- Stay within the Workers free plan: Workers KV is allowed within its free-plan
  limits (the `TEAM_LIST` namespace, which holds the team list, the OPR walk's
  `opr:` keys, the TOA event maps under `toa:` keys and the YouTube stream records under `yt:` keys), but no paid bindings (Durable Objects, Queues,
  D1, R2 and the like). Every invocation, request or scheduled run, makes at most 50
  subrequests, and every Cache API `match`/`put` counts as one alongside each
  `fetch` (`MAX_OUTBOUND`, enforced by the client in `src/ftc.js`;
  `TEAM_PAGES_PER_RUN` in `src/teams.js` and `OPR_EVENTS_PER_RUN` in `src/opr.js` for
  the scheduled walks, which share one client).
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
open http://localhost:8100/dashboard.html (the app's default port is 8787, from
`wrangler dev`).

The gate (`factory/bin/gate`) also raises two flags, written as the `FLAGS:` header
line (`FLAGS: security, dependencies` or `FLAGS: none`) and the `## Flags` section of
`round-N/checks.md` and `merge-checks.md`. `security` fires when an added or removed
line in `src/index.js` matches one of its input-validation rules (regex literals,
`.test(`, `400`, `safeEqual`, `season`, `searchParams`, `EVENT_CODE`,
`decodeURIComponent`, `ROUTES`) or the file is deleted or renamed; `job advance <id>
review` then adds the security reviewer from `config.json` `surface_reviewers`.
`dependencies` fires when an entry in `package.json` `dependencies` or
`devDependencies` is added, removed or changed between the merge base and `HEAD`;
`job merge` then sends the job to `needs-human` instead of merging, so a human
reviews and merges it. Flags never fail the gate.

Each job works in its own git worktree, a full checkout of the repo at
`.worktrees/<job-id>` (gitignored). A tool run from the repo root that doesn't
read `.gitignore` sees those copies too; exclude `.worktrees/` in its config.
