import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { API_BASE, ApiError } from "../src/ftc.js";
import { TEAM_LIST_REFRESH, trimTeam } from "../src/teams.js";
import {
  EVENT_PAST, FakeKV, MATCHES, fakeApi, pagedTeams, scheduled, serveUpstream, team,
} from "./fixtures.js";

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

/** A TEAM_LIST namespace holding `teams` (API teams) as the season's complete list. */
const teamListKv = (teams, loadedAt = 1) =>
  new FakeKV({ "teams:2026": JSON.stringify({ loadedAt, teams: teams.map(trimTeam) }) });

/** A complete OPR walk for every season, so the OPR walk makes no calls and no writes. */
const OPR_IDLE = Object.fromEntries([2026, 2025, 2024].map((season) => [`opr:${season}:walk`, JSON.stringify({
  listLoadedAt: 0,
  events: { DONE: { dateStart: "2020-01-01", dateEnd: "2020-01-01", fetchedAt: 1, final: true, oprs: [] } },
})]));

/** A TEAM_LIST namespace with the OPR walk idle, plus the entries of `kv` (a FakeKV) when given. */
const quietKv = (kv) => new FakeKV({ ...OPR_IDLE, ...Object.fromEntries(kv?.store ?? []) });

/** The team-list log lines written since the last call. */
const teamListLines = () => logLines().filter((l) => l.task === "team-list");

/** Fire the scheduled handler with a fake event and ctx, and wait for its waitUntil work. */
async function runScheduled(e) {
  const pending = [];
  const ctx = { waitUntil: vi.fn((p) => pending.push(p)) };
  const event = { cron: "*/10 * * * *", scheduledTime: Date.now() };
  expect(await worker.scheduled(event, e, ctx)).toBeUndefined();
  expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  await Promise.all(pending);
}

describe("handler", () => {
  it("config", async () => {
    const { status, ctype, body } = await get("/api/config");
    expect(status).toBe(200);
    expect(ctype).toBe("application/json");
    expect(JSON.parse(body)).toEqual({ season: 2026, seasons: [2026, 2025, 2024], configured: true });
  });

  it("config adds an FTC_SEASON outside the supported list to seasons", async () => {
    const { status, body } = await get("/api/config", env({ FTC_SEASON: "2027" }));
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ season: 2027, seasons: [2027, 2026, 2025, 2024], configured: true });
  });

  it("config works without credentials and makes no upstream call", async () => {
    const fetch = noUpstream();
    const { status, body } = await get("/api/config", env({ FTC_API_USERNAME: "", FTC_API_TOKEN: undefined }));
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ season: 2026, seasons: [2026, 2025, 2024], configured: false });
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

  it("team and summary accept each past supported season and fetch it upstream", async () => {
    for (const season of [2025, 2024]) {
      const fetch = serveUpstream(fakeApi());
      let { status, body } = await get(`/api/team/1?season=${season}`);
      expect(status).toBe(200);
      expect(fetch.mock.calls[0][0]).toBe(`${API_BASE}/${season}/teams?teamNumber=1`);
      fetch.mockClear();
      ({ status, body } = await get(`/api/team/1/summary?season=${season}`));
      expect(status).toBe(200);
      expect(JSON.parse(body).season).toBe(season);
      expect(fetch.mock.calls.length).toBeGreaterThan(0);
      for (const [url] of fetch.mock.calls) expect(url.startsWith(`${API_BASE}/${season}/`)).toBe(true);
    }
  });

  it("a missing season uses FTC_SEASON", async () => {
    const fetch = serveUpstream(fakeApi());
    const { status } = await get("/api/team/1", env({ FTC_SEASON: "2025" }));
    expect(status).toBe(200);
    expect(fetch.mock.calls[0][0]).toBe(`${API_BASE}/2025/teams?teamNumber=1`);
  });

  it("unsupported season is 400 before routing, with no upstream call", async () => {
    const fetch = noUpstream();
    for (const path of ["/api/team/1?season=2023", "/api/team/1/summary?season=2023",
      "/api/teams/search?q=258&season=2023", "/api/team/1?season=2019", "/api/team/1/summary?season=2019",
      "/api/teams/search?q=258&season=2019", "/api/config?season=2027"]) {
      const { status, ctype, body } = await get(path);
      expect(status).toBe(400);
      expect(ctype).toBe("application/json");
      expect(JSON.parse(body)).toEqual({ error: "Unsupported season: must be one of 2026, 2025, 2024." });
    }
    expect(fetch).not.toHaveBeenCalled();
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
    // /__scheduled runs the Worker first only so wrangler's --test-scheduled can fire the cron
    for (const path of ["/app.js", "/some/client/route", "/", "/api", "/__scheduled"]) {
      const { status, body } = await get(path, e);
      expect(status).toBe(200);
      expect(body).toBe(`asset ${path}`);
    }
    expect(e.ASSETS.fetch).toHaveBeenCalledTimes(5);
  });

  it("team search is answered from KV with no upstream call and no credentials", async () => {
    const fetch = noUpstream();
    const kv = teamListKv([team(25819, "Buzz Bots", "Troy High Buzz Bots"), team(2581, "Hive")]);
    const e = env({ FTC_API_USERNAME: "", FTC_API_TOKEN: "", TEAM_LIST: kv });
    const { status, ctype, body } = await get("/api/teams/search?q=258&season=2025", e);
    expect(status).toBe(200);
    expect(ctype).toBe("application/json");
    expect(JSON.parse(body)).toEqual({ teams: [
      { number: 2581, name: "Hive", city: "Troy", stateProv: "MI", country: "USA" },
      { number: 25819, name: "Buzz Bots", city: "Troy", stateProv: "MI", country: "USA" },
    ] });
    expect(body).not.toContain("Secret High");
    expect(body).not.toContain("nameFull");
    expect(kv.reads).toEqual(["teams:2026"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("team search without query reads nothing", async () => {
    const fetch = noUpstream();
    const kv = teamListKv([team(1)]);
    for (const path of ["/api/teams/search", "/api/teams/search?q=", "/api/teams/search?q=a"]) {
      const { status, body } = await get(path, env({ TEAM_LIST: kv }));
      expect(status).toBe(200);
      expect(JSON.parse(body)).toEqual({ teams: [] });
    }
    expect(kv.reads).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("team search before the first load is a 503 saying the list hasn't loaded", async () => {
    const fetch = noUpstream();
    const { status, ctype, cache, body } = await get("/api/teams/search?q=258", env({ TEAM_LIST: new FakeKV() }));
    expect(status).toBe(503);
    expect(ctype).toBe("application/json");
    expect(cache).toBe("no-store");
    expect(JSON.parse(body).error).toContain("hasn't loaded yet");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("team search without the TEAM_LIST binding is a 503 naming it", async () => {
    const { status, body } = await get("/api/teams/search?q=258");
    expect(status).toBe(503);
    expect(JSON.parse(body).error).toContain("TEAM_LIST KV binding");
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

  describe("summary budget: at most 50 subrequests, Cache API calls included", () => {
    // 30 past events, in an API order that differs from date order
    const events = Array.from({ length: 30 }, (_, i) => ({
      ...EVENT_PAST,
      code: `EV${String(i).padStart(2, "0")}`,
      dateStart: `2026-10-${String(i + 1).padStart(2, "0")}T00:00:00`,
      dateEnd: null,
    })).reverse();
    const byDate = events.map((e) => e.code).reverse();

    /** Fetch the summary and count its subrequests: upstream fetches plus cache.match and cache.put. */
    async function summary(fetch) {
      const match = vi.spyOn(caches.default, "match");
      const put = vi.spyOn(caches.default, "put");
      const { status, body } = await get("/api/team/1/summary");
      return { status, s: JSON.parse(body), fetches: fetch.mock.calls.length, matches: match.mock.calls.length,
        puts: put.mock.calls.length };
    }

    function expectStatsOnFirst(s, n) {
      expect(s.events.map((e) => e.code)).toEqual(byDate);
      for (const e of s.events.slice(0, n)) {
        expect(e.record).toEqual({ wins: 3, losses: 1, ties: 1 });
        expect(e.opr).not.toBeNull();
        expect(e.matches).toHaveLength(5);
      }
      for (const e of s.events.slice(n)) {
        expect(e).toMatchObject({ status: "completed", name: "Past Qualifier", record: null, rank: null,
          teamCount: null, opr: null, autoOpr: null, teleopOpr: null, oprRank: null, matchesPlayed: 0,
          matches: [] });
        expect(e).not.toHaveProperty("qualRecord");
      }
      expect(s.stats.eventsPlayed).toBe(30);
      expect(s.stats.record).toEqual({ wins: 3 * n, losses: n, ties: n });
    }

    it("cold cache: stats on the first 4 events by date only", async () => {
      const fetch = serveUpstream(fakeApi({ events, matches: MATCHES }));
      const { status, s, fetches, matches, puts } = await summary(fetch);
      expect(status).toBe(200);
      expect(fetches + matches + puts).toBeLessThanOrEqual(50);
      expect([fetches, matches, puts]).toEqual([14, 14, 14]);
      expectStatsOnFirst(s, 4);
      const fetched = fetch.mock.calls.map(([url]) => url);
      expect(fetched.some((url) => url.includes("/EV04"))).toBe(false);
      expect(fetched.some((url) => url.endsWith("/scores/EV03/qual"))).toBe(true);
    });

    it("warm cache: stats on the first 14 events, more than cold", async () => {
      const fake = fakeApi({ events, matches: MATCHES });
      const urls = [`${API_BASE}/2026/teams?teamNumber=1`, `${API_BASE}/2026/events?teamNumber=1`,
        ...byDate.flatMap((c) => [`2026/matches/${c}`, `2026/rankings/${c}`, `2026/scores/${c}/qual`]
          .map((p) => `${API_BASE}/${p}`))];
      for (const url of urls) {
        const u = new URL(url);
        const params = Object.fromEntries([...u.searchParams].map(([k, v]) => [k, Number(v)]));
        const data = await fake(u.pathname.replace(/^\/v2\.0\//, ""), params);
        await caches.default.put(new Request(url), Response.json(data, {
          headers: { "X-Cached-At": String(Date.now()), "X-Cache-Ttl": "86400" } }));
      }
      const fetch = serveUpstream(fake);
      const { status, s, fetches, matches, puts } = await summary(fetch);
      expect(status).toBe(200);
      expect(fetches + matches + puts).toBeLessThanOrEqual(50);
      expect([fetches, matches, puts]).toEqual([0, 44, 0]);
      expectStatsOnFirst(s, 14);
    });

    it("cold cache, live and completed events: live events get stats first, events stay in date order", async () => {
      const today = new Date().toISOString().slice(0, 10);
      const live = ["LIVE1", "LIVE2"].map((code) => ({ ...EVENT_PAST, code, dateStart: `${today}T00:00:00`,
        dateEnd: `${today}T00:00:00` }));
      const mixed = [live[1], ...events.slice(20), live[0]]; // 10 completed events, EV00-EV09
      const fetch = serveUpstream(fakeApi({ events: mixed, matches: MATCHES,
        schedule: [scheduled(20, [1, 2], [3, 4]), scheduled(2, [1, 3], [2, 4])] }));
      const { status, s, fetches, matches, puts } = await summary(fetch);
      expect(status).toBe(200);
      expect(fetches + matches + puts).toBeLessThanOrEqual(50);
      expect([fetches, matches, puts]).toEqual([16, 16, 16]); // 6 + 2 live × 12 + 2 completed × 9
      expect(s.events.map((e) => e.code)).toEqual([...byDate.slice(0, 10), "LIVE2", "LIVE1"]);
      const [l2, l1] = s.events.slice(10);
      for (const e of [l1, l2]) {
        expect(e).toMatchObject({ status: "live", record: { wins: 3, losses: 1, ties: 1 } });
        expect(e.upcomingMatches.map((m) => m.matchNumber)).toEqual([20]);
        expect(e.upcomingMatches[0].predictedRed).not.toBeNull();
      }
      expect(s.events.filter((e) => e.status === "completed" && e.record).map((e) => e.code))
        .toEqual(["EV00", "EV01"]);
      // live events are planned first: their calls start before any completed event's
      const fetched = fetch.mock.calls.map(([url]) => url.slice(API_BASE.length + 1));
      expect(fetched.filter((p) => p.includes("/matches/"))).toEqual(["2026/matches/LIVE2", "2026/matches/LIVE1",
        "2026/matches/EV00", "2026/matches/EV01"]);
      expect(fetched.filter((p) => p.includes("/schedule/"))).toEqual([
        "2026/schedule/LIVE2?tournamentLevel=qual&teamNumber=1", "2026/schedule/LIVE1?tournamentLevel=qual&teamNumber=1"]);
    });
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
      "2026/matches/USMIQ1", "2026/rankings/USMIQ1", "2026/scores/USMIQ1/qual"]);
    for (const c of line.ftc) {
      expect(c).toMatchObject({ cache: "miss", status: 200 });
      expect(c.path.startsWith("2026/")).toBe(true);
      expect(c.path).not.toContain("https://");
      expect(typeof c.ms).toBe("number");
    }

    await get("/api/team/1/summary");
    const [again] = logLines();
    expect(again.ftc).toHaveLength(5);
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
    const fetch = noUpstream();
    await get("/api/config");
    await get("/api/teams/search?q=Buzz", env({ TEAM_LIST: teamListKv([team(25819, "Buzz Bots")]) }));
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
    for (const l of lines) expect(l.ftc).toEqual([]);
    const text = JSON.stringify(lines);
    expect(text).not.toContain("Buzz");
    expect(text).not.toContain("x=1");
    expect(text).not.toContain("abc");
    expect(fetch).not.toHaveBeenCalled();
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
    await get("/api/teams/search?q=25", { ...e, TEAM_LIST: teamListKv([team(25)]) });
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

describe("scheduled team-list walk", () => {
  const pages100 = Array.from({ length: 100 }, (_, i) => [team(1000 + i, `Team ${i}`)]);
  const staleList = () => quietKv(teamListKv([team(1, "Old")], 0)); // loadedAt 0: long past TEAM_LIST_REFRESH

  it("a 100-page walk takes three runs of at most 40 fetches; only the last writes the complete list", async () => {
    const fetch = serveUpstream(pagedTeams(pages100, 100));
    const kv = staleList();
    const old = kv.store.get("teams:2026");
    const e = env({ TEAM_LIST: kv });
    const perRun = [];
    for (let run = 1; run <= 3; run++) {
      const before = fetch.mock.calls.length;
      await runScheduled(e);
      perRun.push(fetch.mock.calls.length - before);
      if (run < 3) {
        expect(kv.store.get("teams:2026")).toBe(old);
        expect((await kv.get("teams:2026:walk", "json")).nextPage).toBe(run * 40 + 1);
      }
    }
    expect(perRun).toEqual([40, 40, 20]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(
      Array.from({ length: 100 }, (_, i) => `${API_BASE}/2026/teams?page=${i + 1}`));
    expect(kv.writes.filter(([, key]) => key === "teams:2026").map(([op]) => op)).toEqual(["put"]);
    expect(kv.writes.at(-2)[1]).toBe("teams:2026"); // the complete list is written by the last run
    const { teams } = await kv.get("teams:2026", "json");
    expect(teams.map((t) => t.number)).toEqual(Array.from({ length: 100 }, (_, i) => 1000 + i));
    expect(kv.store.has("teams:2026:walk")).toBe(false);
    expect(teamListLines().map((l) => l.status)).toEqual(["partial", "partial", "complete"]);
  });

  it("a single run stores the trimmed records with no schoolName and removes the walk key", async () => {
    serveUpstream(pagedTeams([[team(7, "Seven", "Seven Full"), team(8, "Eight", "Eight")]], 1));
    const kv = quietKv();
    await runScheduled(env({ TEAM_LIST: kv }));
    const raw = kv.store.get("teams:2026");
    expect(typeof raw).toBe("string");
    expect(raw).not.toContain("schoolName");
    expect(raw).not.toContain("Secret High");
    expect(JSON.parse(raw).teams).toEqual([
      { number: 7, name: "Seven", city: "Troy", stateProv: "MI", country: "USA", nameFull: "Seven Full" },
      { number: 8, name: "Eight", city: "Troy", stateProv: "MI", country: "USA" },
    ]);
    expect(kv.store.has("teams:2026:walk")).toBe(false);
  });

  it("a mid-walk FTC error leaves the complete list byte-for-byte unchanged; the next run resumes", async () => {
    const ok = pagedTeams(pages100, 100);
    let failPage = 60;
    const fetch = serveUpstream(async (path, params) => {
      if (params.page === failPage) throw new ApiError(500, "boom");
      return ok(path, params);
    });
    const kv = staleList();
    const old = kv.store.get("teams:2026");
    const e = env({ TEAM_LIST: kv });
    await runScheduled(e); // pages 1-40, cursor saved
    const cursor = kv.store.get("teams:2026:walk");
    const writes = kv.writes.length;
    await runScheduled(e); // pages 41-60, fails on 60
    expect(kv.writes).toHaveLength(writes);
    expect(kv.store.get("teams:2026:walk")).toBe(cursor);
    expect(kv.store.get("teams:2026")).toBe(old);

    failPage = null;
    fetch.mockClear();
    await runScheduled(e); // resumes at 41
    expect(fetch.mock.calls[0][0]).toBe(`${API_BASE}/2026/teams?page=41`);
    await runScheduled(e);
    expect((await kv.get("teams:2026", "json")).teams).toHaveLength(100);
    const lines = teamListLines();
    expect(lines.map((l) => [l.status, l.error])).toEqual([["partial", null], ["error", 500], ["partial", null],
      ["complete", null]]);
    expect(lines[1]).toMatchObject({ pages: 20, nextPage: 41, pageTotal: 100, teams: 40 });
    expect(JSON.stringify(lines)).not.toContain("boom");
  });

  it("missing credentials write nothing", async () => {
    const fetch = noUpstream();
    const kv = staleList();
    await runScheduled(env({ FTC_API_USERNAME: "", FTC_API_TOKEN: "", TEAM_LIST: kv }));
    expect(kv.writes).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(teamListLines()[0]).toMatchObject({ status: "error", error: 503, pages: 1 }); // the attempt counts
  });

  it("an empty walk leaves the list unchanged", async () => {
    serveUpstream(pagedTeams([[]], 1));
    const kv = staleList();
    const old = kv.store.get("teams:2026");
    await runScheduled(env({ TEAM_LIST: kv }));
    expect(kv.store.get("teams:2026")).toBe(old);
    expect(kv.writes).toEqual([["delete", "teams:2026:walk"]]);
    expect(teamListLines()[0]).toMatchObject({ status: "complete", teams: 0 });
  });

  it("a fresh list causes zero fetches and zero writes; a stale one starts a walk", async () => {
    const fetch = serveUpstream(pagedTeams([[team(5, "Five")]], 1));
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const kv = quietKv(teamListKv([team(1), team(2)], 1_000_000 - (TEAM_LIST_REFRESH * 1000 - 1)));
    await runScheduled(env({ TEAM_LIST: kv }));
    expect(fetch).not.toHaveBeenCalled();
    expect(kv.writes).toEqual([]);
    expect(teamListLines()[0]).toEqual({ task: "team-list", season: 2026, status: "fresh", pages: 0, nextPage: null,
      pageTotal: null, teams: 2, error: null });

    clock.mockReturnValue(1_000_001);
    await runScheduled(env({ TEAM_LIST: kv }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await kv.get("teams:2026", "json")).teams.map((t) => t.number)).toEqual([5]);
  });

  it("scheduled fetches make no Cache API calls", async () => {
    serveUpstream(pagedTeams([[team(1)], [team(2)]], 2));
    const match = vi.spyOn(caches.default, "match");
    const put = vi.spyOn(caches.default, "put");
    await runScheduled(env({ TEAM_LIST: quietKv() }));
    expect(match).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("writes one log line with exactly the documented keys and no credentials", async () => {
    const e = env({ FTC_API_USERNAME: "scout-user", FTC_API_TOKEN: "sekret-token", TEAM_LIST: quietKv() });
    serveUpstream(pagedTeams([[team(1)], [team(2)]], 2));
    await runScheduled(e);
    serveUpstream(() => { throw new ApiError(401, "bad"); });
    await runScheduled({ ...e, TEAM_LIST: staleList() });
    const lines = teamListLines();
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(Object.keys(line)).toEqual(["task", "season", "status", "pages", "nextPage", "pageTotal", "teams",
        "error"]);
    }
    expect(lines[0]).toEqual({ task: "team-list", season: 2026, status: "complete", pages: 2, nextPage: null,
      pageTotal: 2, teams: 2, error: null });
    expect(lines[1]).toMatchObject({ status: "error", error: 401 });
    const text = JSON.stringify(lines);
    for (const secret of ["scout-user", "sekret-token", btoa("scout-user:sekret-token"), "Authorization",
      "credentials"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("a missing binding or a KV failure is logged as an error and never thrown", async () => {
    const fetch = noUpstream();
    await runScheduled(env());
    const broken = { get: vi.fn(async () => { throw new Error("kv down"); }) };
    await runScheduled(env({ TEAM_LIST: broken }));
    expect(fetch).not.toHaveBeenCalled();
    const lines = teamListLines();
    expect(lines.map((l) => [l.status, l.error])).toEqual([["error", 503], ["error", null]]);
    expect(JSON.stringify(lines)).not.toContain("kv down");
  });
});

describe("season OPR rank", () => {
  const ranked = () => new FakeKV({ "opr:2026": JSON.stringify({ season: 2026, updatedAt: 0,
    teams: [[25819, 150, "X"], [1, 200, "Y"], [2, 100, "Z"]] }) });

  it("the summary has oprRank for a stored team and null otherwise, at the top level", async () => {
    serveUpstream(fakeApi());
    let { status, body } = await get("/api/team/1/summary", env({ TEAM_LIST: ranked() }));
    expect(status).toBe(200);
    const s = JSON.parse(body);
    expect(s.oprRank).toEqual({ rank: 1, of: 3, topPercent: 34, bestOpr: 200, event: "Y" });
    expect(s.team.number).toBe(1);
    expect(s.events.every((e) => e.oprRank === null || typeof e.oprRank === "number")).toBe(true);

    ({ status, body } = await get("/api/team/1/summary?season=2025", env({ TEAM_LIST: ranked() })));
    expect(status).toBe(200);
    expect(JSON.parse(body).oprRank).toBeNull();
    ({ body } = await get("/api/team/1/summary", env({ TEAM_LIST: new FakeKV() })));
    expect(JSON.parse(body).oprRank).toBeNull();
  });

  it("the summary is still 200 with oprRank null when TEAM_LIST is missing or get throws", async () => {
    serveUpstream(fakeApi());
    const { body: plain } = await get("/api/team/1/summary", env({ TEAM_LIST: new FakeKV() }));
    for (const e of [env(), env({ TEAM_LIST: { get: vi.fn(async () => { throw new Error("kv down"); }) } })]) {
      const { status, body } = await get("/api/team/1/summary", e);
      expect(status).toBe(200);
      expect(JSON.parse(body)).toEqual(JSON.parse(plain));
      expect(JSON.parse(body).oprRank).toBeNull();
    }
  });

  it("a scheduled run logs a team-list line, then an opr-rank line with exactly the documented keys", async () => {
    serveUpstream(async (path, params) => {
      if (path === "2026/teams") return { teams: [team(1)], pageTotal: 1 };
      if (path === "2026/events") return { events: [EVENT_PAST] };
      if (path === "2026/matches/USMIQ1") return { matches: MATCHES };
      throw new Error(`unexpected ${path} ${JSON.stringify(params)}`);
    });
    const kv = new FakeKV();
    await runScheduled(env({ FTC_API_USERNAME: "scout-user", FTC_API_TOKEN: "sekret-token", TEAM_LIST: kv }));
    const lines = logLines();
    expect(lines.map((l) => l.task)).toEqual(["team-list", "opr-rank"]);
    expect(Object.keys(lines[1])).toEqual(["task", "season", "status", "events", "eventsLeft", "teams", "error",
      "ms"]);
    expect(lines[1]).toMatchObject({ season: 2026, status: "done", events: 1, eventsLeft: 0, teams: 5, error: null });
    expect(typeof lines[1].ms).toBe("number");
    expect(JSON.parse(kv.store.get("opr:2026")).teams).toHaveLength(5);
    const text = JSON.stringify(lines);
    for (const secret of ["scout-user", "sekret-token", btoa("scout-user:sekret-token")]) {
      expect(text).not.toContain(secret);
    }
  });

  it("the two walks together make no more than 50 upstream calls", async () => {
    const events = Array.from({ length: 20 }, (_, i) => ({ ...EVENT_PAST, code: `EV${i}` }));
    const teams = pagedTeams(Array.from({ length: 100 }, (_, i) => [team(1000 + i)]), 100);
    const fetch = serveUpstream(async (path, params) => {
      if (path === "2026/events") return { events };
      if (path.startsWith("2026/matches/")) return { matches: MATCHES };
      return teams(path, params);
    });
    const kv = new FakeKV();
    await runScheduled(env({ TEAM_LIST: kv }));
    const urls = fetch.mock.calls.map(([url]) => url);
    expect(urls).toHaveLength(50);
    expect(urls.filter((u) => u.includes("/teams?"))).toHaveLength(40);
    expect(urls.filter((u) => u.includes("/matches/"))).toHaveLength(9);
    expect(logLines()[1]).toMatchObject({ task: "opr-rank", status: "partial", events: 9, eventsLeft: 11 });

    fetch.mockClear();
    await runScheduled(env({ TEAM_LIST: kv })); // team list: 40 more pages; OPR: 10 events, no list call
    expect(fetch.mock.calls).toHaveLength(50);
  });

  it("an OPR walk error or a missing binding is logged and never thrown, after the team-list line", async () => {
    noUpstream();
    await runScheduled(env());
    const broken = { get: vi.fn(async () => { throw new Error("kv down"); }) };
    await runScheduled(env({ TEAM_LIST: broken }));
    const lines = logLines();
    expect(lines.map((l) => [l.task, l.status, l.error])).toEqual([["team-list", "error", 503],
      ["opr-rank", "error", 503], ["team-list", "error", null], ["opr-rank", "error", null]]);
    expect(lines[1]).toMatchObject({ season: null, events: 0 });
    expect(JSON.stringify(lines)).not.toContain("kv down");
  });
});
