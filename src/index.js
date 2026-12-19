// ftc-alliance-scout Worker: the /api/* routes; everything else is served from static/ by Workers assets.

import { ApiError, config, createClient } from "./ftc.js";
import { teamInfo, teamSummary } from "./summary.js";
import { searchTeams } from "./teams.js";

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function route(url, env, ctx) {
  const path = url.pathname;
  const cfg = config(env);
  const param = url.searchParams.get("season");
  if (param !== null && !/^[0-9]+$/.test(param)) {
    return json(400, { error: "Invalid season: must be a number." });
  }
  const season = param === null ? cfg.season : Number(param);

  if (path === "/api/config") return json(200, { season: cfg.season, configured: cfg.configured });
  const api = createClient(env, ctx);
  if (path === "/api/teams/search") {
    return json(200, { teams: await searchTeams(api, cfg.season, url.searchParams.get("q") ?? "") });
  }
  let m = /^\/api\/team\/(\d+)$/.exec(path);
  if (m) return json(200, await teamInfo(api, season, Number(m[1])));
  m = /^\/api\/team\/(\d+)\/summary$/.exec(path);
  if (m) return json(200, await teamSummary(api, season, Number(m[1])));
  return json(404, { error: "Not found" });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      return await route(url, env, ctx);
    } catch (e) {
      if (e instanceof ApiError) return json(e.status, { error: e.message });
      return json(500, { error: `Server error: ${e.message}` });
    }
  },
};
