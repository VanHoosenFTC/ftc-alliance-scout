// ftc-alliance-scout Worker: the /api/* routes, plus the scheduled team-list walk into KV;
// everything else is served from static/ by Workers assets.

import { ApiError, config, createClient } from "./ftc.js";
import { teamInfo, teamSummary } from "./summary.js";
import { refreshTeamList, searchTeams } from "./teams.js";

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const ROUTES = [
  ["/api/config", /^\/api\/config$/],
  ["/api/teams/search", /^\/api\/teams\/search$/],
  ["/api/team/:n", /^\/api\/team\/(\d+)$/],
  ["/api/team/:n/summary", /^\/api\/team\/(\d+)\/summary$/],
];

/** The route pattern and team number for a pathname; route is null when nothing matches. */
function matchRoute(path) {
  for (const [route, re] of ROUTES) {
    const m = re.exec(path);
    if (m) return { route, team: m[1] === undefined ? null : Number(m[1]) };
  }
  return { route: null, team: null };
}

async function handle(url, env, ctx, calls, route, team) {
  const cfg = config(env);
  const param = url.searchParams.get("season");
  if (param !== null && !/^[0-9]+$/.test(param)) {
    return json(400, { error: "Invalid season: must be a number." });
  }
  const season = param === null ? cfg.season : Number(param);
  if (!cfg.seasons.includes(season)) {
    return json(400, { error: `Unsupported season: must be one of ${cfg.seasons.join(", ")}.` });
  }

  if (route === "/api/config") {
    return json(200, { season: cfg.season, seasons: cfg.seasons, configured: cfg.configured });
  }
  if (route === "/api/teams/search") {
    return json(200, { teams: await searchTeams(env.TEAM_LIST, cfg.season, url.searchParams.get("q") ?? "") });
  }
  const api = createClient(env, ctx, calls);
  if (route === "/api/team/:n") return json(200, await teamInfo(api, season, team));
  if (route === "/api/team/:n/summary") return json(200, await teamSummary(api, season, team));
  return json(404, { error: "Not found" });
}

/** One scheduled run of the team-list walk, with one JSON log line; it never throws. */
async function runTeamList(env) {
  const { season } = config(env);
  let result;
  try {
    result = await refreshTeamList(createClient(env), env.TEAM_LIST, season);
  } catch (e) {
    result = { status: "error", pages: 0, nextPage: null, pageTotal: null, teams: 0, error: e.status ?? null };
  }
  console.log(JSON.stringify({ task: "team-list", season, ...result }));
}

export default {
  scheduled(event, env, ctx) {
    ctx.waitUntil(runTeamList(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    const started = Date.now();
    const { route, team } = matchRoute(url.pathname);
    const calls = []; // this request's FTC calls, for its log line
    let response;
    try {
      response = await handle(url, env, ctx, calls, route, team);
    } catch (e) {
      if (e instanceof ApiError) response = json(e.status, { error: e.message });
      else response = json(500, { error: `Server error: ${e.message}` });
    }

    // One JSON line per request for Workers Logs: no credentials, query strings or error text
    const name = route ?? url.pathname;
    for (const call of calls.filter((c) => c.status === 429)) {
      console.warn(JSON.stringify({ msg: "FTC API rate limited (429)", route: name, path: call.path }));
    }
    console.log(JSON.stringify({
      route: name,
      team,
      status: response.status,
      totalMs: Date.now() - started,
      ftc: calls,
      rateLimited: calls.some((c) => c.status === 429),
    }));
    return response;
  },
};
