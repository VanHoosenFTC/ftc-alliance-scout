import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { API_BASE, ApiError } from "../src/ftc.js";
import { EVENT_PAST, MATCHES, fakeApi, pagedTeams, serveUpstream, team } from "./fixtures.js";

const ENV = { FTC_API_USERNAME: "user", FTC_API_TOKEN: "key", FTC_SEASON: "2026", CACHE_TTL: "120" };

function env(overrides = {}) {
  return {
    ...ENV,
    ASSETS: { fetch: vi.fn(async (request) => new Response(`asset ${new URL(request.url).pathname}`)) },
    ...overrides,
  };
}

async function get(path, e = env()) {
  const r = await worker.fetch(new Request(`http://localhost${path}`), e, { waitUntil: () => {} });
  return { status: r.status, ctype: r.headers.get("Content-Type"), cache: r.headers.get("Cache-Control"),
    body: await r.text() };
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** The parsed log lines written since the last call. */
function logLines() {
  const lines = console.log.mock.calls.map((args) => {
    expect(args).toHaveLength(1);
    return JSON.parse(args[0]);
  });
  console.log.mockClear();
  return lines;
}

const noUpstream = () => serveUpstream(() => { throw new Error("no calls"); });

describe("handler", () => {
  it("config", async () => {
    const { status, ctype, body } = await get("/api/config");
    expect(status).toBe(200);
    expect(ctype).toBe("application/json");
    expect(JSON.parse(body)).toEqual({ season: 2026, configured: true });
  });

  it("config works without credentials and makes no upstream call", async () => {
    const fetch = noUpstream();
    const { status, body } = await get("/api/config", env({ FTC_API_USERNAME: "", FTC_API_TOKEN: undefined }));
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ season: 2026, configured: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("team and summary", async () => {
    const fetch = serveUpstream(fakeApi());
    let { status, body } = await get("/api/team/1?season=2025");
    expect(status).toBe(200);
    expect(JSON.parse(body).nameShort).toBe("Bots");
    expect(fetch.mock.calls[0][0]).toBe(`${API_BASE}/2025/teams?teamNumber=1`);
    ({ status, body } = await get("/api/team/1/summary"));
    expect(status).toBe(200);
    expect(JSON.parse(body).team.number).toBe(1);
    expect(JSON.parse(body).season).toBe(2026);
  });

  it("api error status passes through", async () => {
    serveUpstream(fakeApi({ teams: [] }));
    const { status, body } = await get("/api/team/42");
    expect(status).toBe(404);
    expect(JSON.parse(body).error).toContain("not registered");
  });

  it("unexpected error is 500", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("kaboom")));
    const { status, body } = await get("/api/team/1");
    expect(status).toBe(500);
    expect(JSON.parse(body).error).toMatch(/^Server error: .*kaboom/);
  });

  it("unknown api route is 404", async () => {
    for (const path of ["/api/nope", "/api/team/abc", "/api/team/1/summary/x", "/api/teams"]) {
      const { status, body } = await get(path);
      expect(status).toBe(404);
      expect(JSON.parse(body)).toEqual({ error: "Not found" });
    }
  });

  it("static file and spa fallback are delegated to ASSETS", async () => {
    const e = env();
    for (const path of ["/app.js", "/some/client/route", "/", "/api"]) {
      const { status, body } = await get(path, e);
      expect(status).toBe(200);
      expect(body).toBe(`asset ${path}`);
    }
    expect(e.ASSETS.fetch).toHaveBeenCalledTimes(4);
  });

  it("team search", async () => {
    const fake = pagedTeams([[team(25819, "Buzz Bots"), team(2581, "Hive")]], 1);
    const fetch = serveUpstream(fake);
    const { status, ctype, body } = await get("/api/teams/search?q=258&season=2019");
    expect(status).toBe(200);
    expect(ctype).toBe("application/json");
    expect(JSON.parse(body).teams.map((t) => t.number)).toEqual([2581, 25819]);
    expect(body).not.toContain("Secret High");
    expect(fake.mock.calls.at(-1)).toEqual(["2026/teams", { page: 1 }]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${API_BASE}/2026/teams?page=1`]);
  });

  it("team search without query", async () => {
    const fetch = noUpstream();
    for (const path of ["/api/teams/search", "/api/teams/search?q=", "/api/teams/search?q=a"]) {
      const { status, body } = await get(path);
      expect(status).toBe(200);
      expect(JSON.parse(body)).toEqual({ teams: [] });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("team search without credentials is 503", async () => {
    const fetch = noUpstream();
    const { status, body } = await get("/api/teams/search?q=258", env({ FTC_API_USERNAME: "", FTC_API_TOKEN: "" }));
    expect(status).toBe(503);
    expect(JSON.parse(body).error).toContain("credentials");
    expect(body).not.toContain("dXNlcjprZXk"); // base64 of user:key
    expect(fetch).not.toHaveBeenCalled();
  });

  it("short search without credentials is still an empty list", async () => {
    const { status, body } = await get("/api/teams/search?q=a", env({ FTC_API_USERNAME: "", FTC_API_TOKEN: "" }));
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ teams: [] });
  });

  it("team search api error passes through", async () => {
    serveUpstream(() => { throw new ApiError(429, "slow down"); });
    const { status, body } = await get("/api/teams/search?q=258");
    expect(status).toBe(429);
    expect(JSON.parse(body)).toEqual({ error: "FTC API error 429: slow down" });
  });

  it("summary without credentials is 503", async () => {
    const fetch = noUpstream();
    const { status, ctype, body } = await get("/api/team/1/summary", env({ FTC_API_USERNAME: "", FTC_API_TOKEN: "" }));
    expect(status).toBe(503);
    expect(ctype).toBe("application/json");
    expect(JSON.parse(body).error).toContain("FTC_API_TOKEN");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("non-numeric season is 400 before routing, with no upstream call", async () => {
    const fetch = noUpstream();
    for (const path of ["/api/team/1?season=abc", "/api/teams/search?q=258&season=x",
      "/api/config?season=", "/api/team/1/summary?season=20%2026", "/api/nope?season=-1"]) {
      const { status, ctype, body } = await get(path);
      expect(status).toBe(400);
      expect(ctype).toBe("application/json");
      expect(JSON.parse(body)).toEqual({ error: "Invalid season: must be a number." });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("every api response is no-store JSON, errors included", async () => {
    serveUpstream(fakeApi({ teams: [] }));
    for (const path of ["/api/config", "/api/team/42", "/api/nope", "/api/team/1?season=x",
      "/api/teams/search?q=a"]) {
      const { ctype, cache } = await get(path);
      expect(ctype).toBe("application/json");
      expect(cache).toBe("no-store");
    }
  });

  it("works without ctx", async () => {
    serveUpstream(fakeApi());
    const r = await worker.fetch(new Request("http://localhost/api/team/1"), env());
    expect(r.status).toBe(200);
    expect(caches.default.puts).toHaveLength(1);
  });

  it("summary budget: at most 50 upstream fetches, stats on the first 24 events only", async () => {
    const events = Array.from({ length: 30 }, (_, i) => ({
      ...EVENT_PAST,
      code: `EV${String(i).padStart(2, "0")}`,
      dateStart: `2026-10-${String(i + 1).padStart(2, "0")}T00:00:00`,
      dateEnd: null,
    })).reverse(); // API order differs from date order
    const fetch = serveUpstream(fakeApi({ events, matches: MATCHES }));
    const { status, body } = await get("/api/team/1/summary");
    expect(status).toBe(200);
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(50);
    expect(fetch).toHaveBeenCalledTimes(50);
    const s = JSON.parse(body);
    expect(s.events.map((e) => e.code)).toEqual(events.map((e) => e.code).reverse());
    for (const e of s.events.slice(0, 24)) {
      expect(e.record).toEqual({ wins: 3, losses: 1, ties: 1 });
      expect(e.opr).not.toBeNull();
      expect(e.matches).toHaveLength(5);
    }
    for (const e of s.events.slice(24)) {
      expect(e).toMatchObject({ status: "completed", name: "Past Qualifier", record: null, rank: null,
        teamCount: null, opr: null, oprRank: null, matchesPlayed: 0, matches: [] });
      expect(e).not.toHaveProperty("qualRecord");
    }
    expect(s.stats.eventsPlayed).toBe(30);
    expect(s.stats.record).toEqual({ wins: 72, losses: 24, ties: 24 });
    const fetched = fetch.mock.calls.map(([url]) => url);
    expect(fetched.some((url) => url.endsWith("/EV24"))).toBe(false);
    expect(fetched.some((url) => url.endsWith("/EV23"))).toBe(true);
  });

  it("team-list budget: search walks exactly 50 of 80 pages", async () => {
    const pages = Array.from({ length: 80 }, (_, i) => [team(1000 + i, `Team ${i}`)]);
    const fetch = serveUpstream(pagedTeams(pages, 80));
    const { status, body } = await get("/api/teams/search?q=10");
    expect(status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(50);
    expect(JSON.parse(body).teams.map((t) => t.number)).toEqual(Array.from({ length: 10 }, (_, i) => 1000 + i));
    const last = await get("/api/teams/search?q=1049");
    expect(JSON.parse(last.body).teams.map((t) => t.number)).toEqual([1049]);
    expect(JSON.parse((await get("/api/teams/search?q=1050")).body).teams).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(50); // warm list
  });
});

describe("request log", () => {
  it("writes one JSON line per api request with exactly the documented keys", async () => {
    serveUpstream(fakeApi());
    await get("/api/team/1/summary");
    const [line, ...rest] = logLines();
    expect(rest).toEqual([]);
    expect(Object.keys(line).sort()).toEqual(["ftc", "rateLimited", "route", "status", "team", "totalMs"]);
    expect(line).toMatchObject({ route: "/api/team/:n/summary", team: 1, status: 200, rateLimited: false });
    expect(typeof line.totalMs).toBe("number");
    expect(line.ftc.map((c) => c.path)).toEqual(["2026/teams?teamNumber=1", "2026/events?teamNumber=1",
      "2026/matches/USMIQ1", "2026/rankings/USMIQ1"]);
    for (const c of line.ftc) {
      expect(c).toMatchObject({ cache: "miss", status: 200 });
      expect(c.path.startsWith("2026/")).toBe(true);
      expect(c.path).not.toContain("https://");
      expect(typeof c.ms).toBe("number");
    }

    await get("/api/team/1/summary");
    const [again] = logLines();
    expect(again.ftc).toHaveLength(4);
    for (const c of again.ftc) expect(c).toMatchObject({ cache: "hit", status: null });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("logs the team route and an FTC error", async () => {
    serveUpstream(() => { throw new ApiError(500, "boom"); });
    const { status } = await get("/api/team/7");
    expect(status).toBe(500);
    const [line] = logLines();
    expect(line).toEqual({ route: "/api/team/:n", team: 7, status: 500, totalMs: line.totalMs,
      ftc: [{ path: "2026/teams?teamNumber=7", cache: "miss", status: 500, ms: line.ftc[0].ms }],
      rateLimited: false });
    expect(JSON.stringify(line)).not.toContain("boom");
  });

  it("logs config, search, 404 and 400 without query strings, and nothing for assets", async () => {
    const fetch = serveUpstream(pagedTeams([[team(25819, "Buzz Bots")]], 1));
    await get("/api/config");
    await get("/api/teams/search?q=Buzz");
    await get("/api/nope?x=1");
    await get("/api/team/1?season=abc");
    await get("/api/team/:n");
    await get("/app.js");
    await get("/");
    const lines = logLines();
    expect(lines.map(({ route, team, status }) => [route, team, status])).toEqual([
      ["/api/config", null, 200],
      ["/api/teams/search", null, 200],
      ["/api/nope", null, 404],
      ["/api/team/:n", 1, 400],
      ["/api/team/:n", null, 404],
    ]);
    expect(lines[0].ftc).toEqual([]);
    expect(lines[1].ftc.map((c) => c.path)).toEqual(["2026/teams?page=1"]);
    for (const l of [lines[2], lines[3], lines[4]]) expect(l.ftc).toEqual([]);
    const text = JSON.stringify(lines);
    expect(text).not.toContain("Buzz");
    expect(text).not.toContain("x=1");
    expect(text).not.toContain("abc");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("logs an unexpected error as 500", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("kaboom")));
    await get("/api/team/1");
    const [line] = logLines();
    expect(line).toMatchObject({ route: "/api/team/:n", team: 1, status: 500 });
    expect(JSON.stringify(line)).not.toContain("kaboom");
  });

  it("a swallowed 429 on rankings is still flagged and warned about", async () => {
    serveUpstream(fakeApi({ events: [EVENT_PAST], rankingsError: new ApiError(429, "slow down") }));
    const { status } = await get("/api/team/1/summary");
    expect(status).toBe(200);
    const [line] = logLines();
    expect(line.status).toBe(200);
    expect(line.rateLimited).toBe(true);
    expect(line.ftc.find((c) => c.status === 429).path).toBe("2026/rankings/USMIQ1");
    expect(console.warn).toHaveBeenCalledTimes(1);
    const [args] = console.warn.mock.calls;
    expect(args).toHaveLength(1);
    expect(JSON.parse(args[0])).toEqual({ msg: "FTC API rate limited (429)", route: "/api/team/:n/summary",
      path: "2026/rankings/USMIQ1" });
  });

  it("a 429 on the team lookup is the Worker's status too", async () => {
    serveUpstream(() => { throw new ApiError(429, "slow down"); });
    const { status } = await get("/api/team/1");
    expect(status).toBe(429);
    const [line] = logLines();
    expect(line).toMatchObject({ status: 429, rateLimited: true });
    expect(line.ftc.map((c) => c.status)).toEqual([429]);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("logs never contain the credentials, their base64 form or the Authorization header", async () => {
    const e = env({ FTC_API_USERNAME: "scout-user", FTC_API_TOKEN: "sekret-token" });
    serveUpstream(fakeApi({ events: [EVENT_PAST], rankingsError: new ApiError(429, "slow down") }));
    await get("/api/team/1/summary", e);
    await get("/api/teams/search?q=25", e);
    serveUpstream(() => { throw new ApiError(401, "bad"); });
    await get("/api/team/2", e);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("no route"); }));
    await get("/api/team/3", e);
    const text = [...console.log.mock.calls, ...console.warn.mock.calls].flat().join("\n");
    expect(console.log).toHaveBeenCalledTimes(4);
    for (const secret of ["scout-user", "sekret-token", btoa("scout-user:sekret-token"), "Authorization"]) {
      expect(text).not.toContain(secret);
    }
  });
});
