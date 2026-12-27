// ftc-alliance-scout Worker: the /api/* routes, plus the scheduled team-list and OPR walks and the TOA event map
// into KV; everything else is served from static/ by Workers assets.

import { adminPage, safeEqual } from "./admin.js";
import { ApiError, config, createClient } from "./ftc.js";
import { oprHistory, refreshOprRanks, seasonOprRank, seasonWalk } from "./opr.js";
import { seasonRating, teamAwards, teamEvent, teamInfo, teamSummary } from "./summary.js";
import { refreshTeamList, searchTeams } from "./teams.js";
import { refreshToaMap } from "./toa.js";

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** The warning for a 429, naming the upstream that answered: YouTube, a stream link, or the FTC API. */
function rateLimitMessage(path) {
  if (path.startsWith("youtube/")) return "YouTube API rate limited (429)";
  if (path.startsWith("stream:")) return "Stream link rate limited (429)";
  if (path.startsWith("toa:")) return "TOA API rate limited (429)";
  return "FTC API rate limited (429)";
}

const ROUTES = [
  ["/api/config", /^\/api\/config$/],
  ["/api/teams/search", /^\/api\/teams\/search$/],
  ["/api/team/:n", /^\/api\/team\/(\d+)$/],
  ["/api/team/:n/summary", /^\/api\/team\/(\d+)\/summary$/],
  ["/api/team/:n/history", /^\/api\/team\/(\d+)\/history$/],
  ["/api/team/:n/awards", /^\/api\/team\/(\d+)\/awards$/],
  // Any non-empty segment, so that a bad event code reaches validation in handle()
  ["/api/team/:n/event/:code", /^\/api\/team\/(\d+)\/event\/([^/]+)$/],
];

// Up to 32 characters, starting with a letter or digit: older seasons' codes use dots, spaces, "_", "-" and "!"
const EVENT_CODE = /^[A-Za-z0-9][A-Za-z0-9 ._!-]{0,31}$/;

/** The decoded event code of a raw path segment when it is valid, else null (a malformed escape too). */
function validCode(raw) {
  let code;
  try {
    code = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return EVENT_CODE.test(code) ? code : null;
}

/** The route pattern, team number and raw event code for a pathname; route is null when nothing matches. */
function matchRoute(path) {
  for (const [route, re] of ROUTES) {
    const m = re.exec(path);
    if (m) return { route, team: m[1] === undefined ? null : Number(m[1]), code: m[2] ?? null };
  }
  return { route: null, team: null, code: null };
}

async function handle(url, env, ctx, calls, route, team, code) {
  const cfg = config(env);
  const param = url.searchParams.get("season");
  if (param !== null && !/^[0-9]+$/.test(param)) {
    return json(400, { error: "Invalid season: must be a number." });
  }
  const season = param === null ? cfg.season : Number(param);
  if (!cfg.seasons.includes(season)) {
    return json(400, { error: `Unsupported season: must be one of ${cfg.seasons.join(", ")}.` });
  }

  if (code !== null) {
    code = validCode(code);
    if (code === null) return json(400, { error: "Invalid event code." });
  }

  if (route === "/api/config") {
    return json(200, { season: cfg.season, seasons: cfg.seasons, configured: cfg.configured });
  }
  if (route === "/api/teams/search") {
    return json(200, { teams: await searchTeams(env.TEAM_LIST, cfg.season, url.searchParams.get("q") ?? "") });
  }
  // every supported season's rank from KV alone, so it needs no FTC client or credentials
  if (route === "/api/team/:n/history") {
    return json(200, { team, seasons: await oprHistory(env.TEAM_LIST, cfg.seasons, team) });
  }
  const api = createClient(env, ctx, calls);
  if (route === "/api/team/:n") return json(200, await teamInfo(api, season, team));
  if (route === "/api/team/:n/summary") {
    const [summary, oprRank, rating] = await Promise.all([teamSummary(api, season, team),
      seasonOprRank(env.TEAM_LIST, season, team), seasonRating(seasonWalk(env.TEAM_LIST, season), team)]);
    return json(200, { ...summary, oprRank, rating });
  }
  if (route === "/api/team/:n/awards") return json(200, await teamAwards(api, season, team));
  if (route === "/api/team/:n/event/:code") {
    // the walk read runs alongside the FTC calls; the event's rating waits for it
    return json(200, await teamEvent(api, season, team, code, undefined, seasonWalk(env.TEAM_LIST, season)));
  }
  return json(404, { error: "Not found" });
}

/** One scheduled run of the team-list walk, with one JSON log line; it never throws. */
async function runTeamList(env, api, calls) {
  const { season } = config(env);
  let result;
  try {
    result = await refreshTeamList(api, env.TEAM_LIST, season, calls);
  } catch (e) {
    result = { status: "error", pages: 0, nextPage: null, pageTotal: null, teams: 0, error: e.status ?? null };
  }
  console.log(JSON.stringify({ task: "team-list", season, ...result }));
}

/** One scheduled run of the OPR walk, with one JSON log line; it never throws. */
async function runOprRanks(env, api, calls) {
  const started = Date.now();
  let result;
  try {
    result = await refreshOprRanks(api, env.TEAM_LIST, config(env).seasons, calls);
  } catch (e) {
    result = { season: null, status: "error", events: 0, eventsLeft: null, teams: null, error: e.status ?? null };
  }
  console.log(JSON.stringify({ task: "opr-rank", ...result, ms: Date.now() - started }));
}

/** One scheduled run of the TOA event map step, with one JSON log line; it never throws. */
async function runToaMap(env, api, calls) {
  const started = Date.now();
  let result;
  try {
    const cfg = config(env);
    result = await refreshToaMap(api, env.TEAM_LIST, cfg.seasons, cfg.toaKey, calls);
  } catch {
    result = { season: null, status: "error", events: 0, error: null }; // a KV or other unexpected error
  }
  console.log(JSON.stringify({ task: "toa-map", ...result, ms: Date.now() - started }));
}

/**
 * The cron: both walks, then the TOA event map step, share one client, so together they stay within MAX_OUTBOUND
 * subrequests; the TOA step runs last and gets what the walks leave. Its call list feeds each walk's lastRun record.
 */
async function runScheduled(env) {
  const calls = [];
  const api = createClient(env, undefined, calls);
  await runTeamList(env, api, calls);
  await runOprRanks(env, api, calls);
  await runToaMap(env, api, calls);
}

/** The hidden admin view: a GET of exactly /api/<ADMIN_PATH>, and only when the secret is set. */
function isAdmin(request, url, env) {
  return typeof env.ADMIN_PATH === "string" && env.ADMIN_PATH !== "" && request.method === "GET"
    && safeEqual(url.pathname, `/api/${env.ADMIN_PATH}`);
}

export default {
  scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    const started = Date.now();
    if (isAdmin(request, url, env)) {
      const response = await adminPage(env);
      // a fixed route name: the path is the secret, so it is never logged
      console.log(JSON.stringify({ route: "admin", status: response.status, totalMs: Date.now() - started }));
      return response;
    }
    const { route, team, code } = matchRoute(url.pathname);
    const calls = []; // this request's FTC calls, for its log line
    let response;
    try {
      response = await handle(url, env, ctx, calls, route, team, code);
    } catch (e) {
      if (e instanceof ApiError) response = json(e.status, { error: e.message });
      else response = json(500, { error: `Server error: ${e.message}` });
    }

    // One JSON line per request for Workers Logs: no credentials, query strings or error text, and no
    // unknown path that contains the admin secret (another method on it, or it plus a segment)
    const secret = Boolean(env.ADMIN_PATH) && url.pathname.includes(env.ADMIN_PATH);
    const name = route ?? (secret ? "(redacted)" : url.pathname);
    for (const call of calls.filter((c) => c.status === 429)) {
      console.warn(JSON.stringify({ msg: rateLimitMessage(call.path), route: name, path: call.path }));
    }
    for (const call of calls.filter((c) => c.reason === "quotaExceeded")) {
      console.warn(JSON.stringify({ msg: "YouTube quota exceeded (403)", route: name, path: call.path }));
    }
    console.log(JSON.stringify({
      route: name,
      team,
      event: code !== null ? validCode(code) : null,
      status: response.status,
      totalMs: Date.now() - started,
      ftc: calls,
      rateLimited: calls.some((c) => c.status === 429),
    }));
    return response;
  },
};
