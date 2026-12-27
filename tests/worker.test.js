import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { API_BASE, ApiError, TOA_BASE, YOUTUBE_VIDEOS } from "../src/ftc.js";
import { TEAM_LIST_REFRESH, trimTeam } from "../src/teams.js";
import {
  EVENT_PAST, FIMAV_WF_PAGE, FakeKV, MATCHES, fakeApi, pagedTeams, scheduled, serveUpstream, team,
} from "./fixtures.js";
import { OPR_EVENTS_PER_RUN, OPR_WALK_VERSION } from "../src/opr.js";
import { eventSummary, seasonRating } from "../src/summary.js";
import { FakeCache } from "./setup.js";
import { TOA_MAP_REFRESH } from "../src/toa.js";

const ENV = { FTC_API_USERNAME: "user", FTC_API_TOKEN: "key", FTC_SEASON: "2026", CACHE_TTL: "120" };
/** The supported seasons, newest first. */
const SEASONS = [2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019];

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
const OPR_IDLE = Object.fromEntries(SEASONS.map((season) => [`opr:${season}:walk`, JSON.stringify({
  version: OPR_WALK_VERSION, listLoadedAt: 0,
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
    expect(JSON.parse(body)).toEqual({ season: 2026, seasons: SEASONS, configured: true });
  });

  it("config adds an FTC_SEASON outside the supported list to seasons", async () => {
    const { status, body } = await get("/api/config", env({ FTC_SEASON: "2027" }));
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ season: 2027, seasons: [2027, ...SEASONS], configured: true });
  });

  it("config works without credentials and makes no upstream call", async () => {
    const fetch = noUpstream();
    const { status, body } = await get("/api/config", env({ FTC_API_USERNAME: "", FTC_API_TOKEN: undefined }));
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ season: 2026, seasons: SEASONS, configured: false });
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
    for (const season of SEASONS.slice(1)) {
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
    for (const path of ["/api/team/1?season=2018", "/api/team/1/summary?season=2018",
      "/api/teams/search?q=258&season=2018", "/api/team/1?season=1999", "/api/team/1/summary?season=1999",
      "/api/teams/search?q=258&season=1999", "/api/config?season=2018", "/api/config?season=2027"]) {
      const { status, ctype, body } = await get(path);
      expect(status).toBe(400);
      expect(ctype).toBe("application/json");
      expect(JSON.parse(body)).toEqual({ error: "Unsupported season: must be one of 2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019." });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("api error status passes through", async () => {
    serveUpstream(fakeApi({ teams: [] }));
    const { status, body } = await get("/api/team/42");
    expect(status).toBe(404);
    expect(JSON.parse(body)).toEqual({ error: "Team 42 has no 2026–27 season." });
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

  it("the summary makes only the teams and events calls and has no stats or per-event stat fields", async () => {
    const fetch = serveUpstream(fakeApi());
    const { status, body } = await get("/api/team/1/summary");
    expect(status).toBe(200);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${API_BASE}/2026/teams?teamNumber=1`,
      `${API_BASE}/2026/events?teamNumber=1`]);
    const s = JSON.parse(body);
    expect(Object.keys(s).sort()).toEqual(["events", "oprRank", "rating", "season", "team"]);
    expect(s).not.toHaveProperty("stats");
    expect(s.events.map((e) => [e.code, e.status])).toEqual([["USMIQ1", "completed"], ["USMIQ9", "upcoming"]]);
    for (const e of s.events) {
      for (const key of ["opr", "matches", "record", "rank", "upcomingMatches"]) expect(e).not.toHaveProperty(key);
    }
  });

  it("the summary costs at most 6 subrequests however many events the team has", async () => {
    const events = Array.from({ length: 30 }, (_, i) => ({ ...EVENT_PAST, code: `EV${i}` }));
    const fetch = serveUpstream(fakeApi({ events }));
    const match = vi.spyOn(caches.default, "match");
    const put = vi.spyOn(caches.default, "put");
    const { status, body } = await get("/api/team/1/summary");
    expect(status).toBe(200);
    expect(JSON.parse(body).events).toHaveLength(30);
    expect([fetch.mock.calls.length, match.mock.calls.length, put.mock.calls.length]).toEqual([2, 2, 2]);
  });
});

describe("awards route", () => {
  it("returns the trimmed awards from the awards and events calls, logged under its route", async () => {
    const awards = [{ awardId: 1, eventCode: "usmiq1", name: "Design Award", series: 1, teamNumber: 1,
      schoolName: "Secret High", fullTeamName: "Full Bots", person: "Student Name" }];
    const fetch = serveUpstream(fakeApi({ awards: { awards } }));
    const { status, body } = await get("/api/team/1/awards?season=2025");
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ season: 2025, team: 1,
      awards: [{ name: "Design Award", series: 1, eventCode: "usmiq1", eventName: "Past Qualifier" }] });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${API_BASE}/2025/awards/1`,
      `${API_BASE}/2025/events?teamNumber=1`]);
    const [line] = logLines();
    expect(line).toMatchObject({ route: "/api/team/:n/awards", team: 1, event: null, status: 200 });
    expect(line.ftc.map((c) => c.path)).toEqual(["2025/awards/1", "2025/events?teamNumber=1"]);
  });

  it("shares the summary's events cache entry, costs at most 6 subrequests and reads no KV", async () => {
    serveUpstream(fakeApi());
    const kv = new FakeKV();
    await get("/api/team/1/summary", env({ TEAM_LIST: kv }));
    const reads = kv.reads.length;
    logLines();
    const match = vi.spyOn(caches.default, "match");
    const put = vi.spyOn(caches.default, "put");
    const { status, body } = await get("/api/team/1/awards", env({ TEAM_LIST: kv }));
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ season: 2026, team: 1, awards: [] });
    const [line] = logLines();
    expect(line.ftc.map((c) => [c.path, c.cache])).toEqual([["2026/awards/1", "miss"],
      ["2026/events?teamNumber=1", "hit"]]);
    expect(match.mock.calls.length + put.mock.calls.length + 1).toBeLessThanOrEqual(6);
    expect([kv.reads.length, kv.writes]).toEqual([reads, []]);
  });

  it("validates the season before any call and passes an FTC error status through", async () => {
    const fetch = noUpstream();
    for (const path of ["/api/team/1/awards?season=1999", "/api/team/1/awards?season=abc"]) {
      const { status } = await get(path);
      expect(status).toBe(400);
    }
    expect(JSON.parse((await get("/api/team/1/awards?season=1999")).body)).toEqual(
      { error: "Unsupported season: must be one of 2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019." });
    expect(fetch).not.toHaveBeenCalled();
    expect(logLines().map((l) => l.route)).toEqual(Array(3).fill("/api/team/:n/awards"));
    serveUpstream(() => { throw new ApiError(500, "boom"); });
    const { status, body } = await get("/api/team/1/awards");
    expect(status).toBe(500);
    expect(JSON.parse(body)).toHaveProperty("error");
  });
});

describe("event route", () => {
  const today = new Date().toISOString().slice(0, 10);
  const EVENT_LIVE = { ...EVENT_PAST, code: "USMILIVE", dateStart: `${today}T00:00:00`,
    dateEnd: `${today}T00:00:00` };

  /** Fetch a path and count its subrequests: upstream fetches plus cache.match and cache.put. */
  async function counted(path, fetch, e = env()) {
    const match = vi.spyOn(caches.default, "match");
    const put = vi.spyOn(caches.default, "put");
    const r = await get(path, e);
    return { ...r, fetches: fetch.mock.calls.length, matches: match.mock.calls.length, puts: put.mock.calls.length };
  }

  it("a completed event returns its eventSummary, the same for any letter case", async () => {
    const expected = await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, today);
    for (const code of ["USMIQ1", "usmiq1"]) {
      const fetch = serveUpstream(fakeApi());
      caches.default.store.clear();
      const { status, ctype, cache, body } = await get(`/api/team/1/event/${code}`);
      expect(status).toBe(200);
      expect(ctype).toBe("application/json");
      expect(cache).toBe("no-store");
      const e = JSON.parse(body);
      expect(e).toEqual(expected);
      expect(e).toMatchObject({ code: "USMIQ1", status: "completed", record: { wins: 3, losses: 1, ties: 1 } });
      expect(e.matches).toHaveLength(5);
      expect(typeof e.opr).toBe("number");
      expect(fetch.mock.calls.map(([url]) => url.slice(API_BASE.length + 1))).toEqual([
        "2026/events?teamNumber=1", "2026/matches/USMIQ1", "2026/rankings/USMIQ1", "2026/scores/USMIQ1/qual"]);
    }
  });

  it("a completed event costs at most 12 subrequests on a cold cache", async () => {
    const fetch = serveUpstream(fakeApi());
    const { status, fetches, matches, puts } = await counted("/api/team/1/event/USMIQ1", fetch);
    expect(status).toBe(200);
    expect([fetches, matches, puts]).toEqual([4, 4, 4]);
    expect(fetches + matches + puts).toBeLessThanOrEqual(12);
  });

  it("a live event returns upcomingMatches from the schedule call and costs at most 15 subrequests", async () => {
    const fetch = serveUpstream(fakeApi({ events: [EVENT_LIVE, EVENT_PAST],
      schedule: [scheduled(20, [1, 2], [3, 4]), scheduled(2, [1, 3], [2, 4])] }));
    const { status, body, fetches, matches, puts } = await counted("/api/team/1/event/USMILIVE", fetch);
    expect(status).toBe(200);
    const e = JSON.parse(body);
    expect(e).toMatchObject({ code: "USMILIVE", status: "live", record: { wins: 3, losses: 1, ties: 1 } });
    expect(e.upcomingMatches.map((m) => m.matchNumber)).toEqual([20]);
    expect(e.upcomingMatches[0].predictedRed).not.toBeNull();
    expect(fetch.mock.calls.map(([url]) => url.slice(API_BASE.length + 1))).toContain(
      "2026/schedule/USMILIVE?tournamentLevel=qual&teamNumber=1");
    expect([fetches, matches, puts]).toEqual([5, 5, 5]);
    expect(fetches + matches + puts).toBeLessThanOrEqual(15);
  });

  it("an upcoming event returns its base entry after only the events call", async () => {
    const fetch = serveUpstream(fakeApi());
    const { status, body } = await get("/api/team/1/event/USMIQ9");
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ code: "USMIQ9", status: "upcoming", record: null, opr: null,
      matches: [], upcomingMatches: [] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("an unknown code is a 404 naming the team and code, after only the events call", async () => {
    const fetch = serveUpstream(fakeApi());
    const { status, body } = await get("/api/team/1/event/NOPE");
    expect(status).toBe(404);
    expect(JSON.parse(body)).toEqual({ error: "Team 1 is not listed at event NOPE in the 2026 season." });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${API_BASE}/2026/events?teamNumber=1`]);
  });

  it("a bad code is a 400 with no upstream fetch and no Cache API call", async () => {
    const fetch = noUpstream();
    const match = vi.spyOn(caches.default, "match");
    const put = vi.spyOn(caches.default, "put");
    for (const code of ["BAD/CODE".replace("/", "%2F"), `A${"B".repeat(32)}`, "%252E%252E", "..%2Fteams", ".US", "%20US",
      "-US", "US%3Fx", "US%23x", "US%25", "US%", "US%E0%A4%A", "%C3%A9", "US'S", "US(KO", "RU%D0%9C"]) {
      const { status, ctype, body } = await get(`/api/team/1/event/${code}`);
      expect(status).toBe(400);
      expect(ctype).toBe("application/json");
      expect(JSON.parse(body)).toEqual({ error: "Invalid event code." });
    }
    // The URL parser resolves an encoded dot segment before the Worker sees it: no event route, no call
    for (const path of ["/api/team/1/event/%2E%2E", "/api/team/1/event/", "/api/team/1/event/A/B"]) {
      const { status, body } = await get(path);
      expect(status).toBe(404);
      expect(JSON.parse(body)).toEqual({ error: "Not found" });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(match).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("a code of up to 32 characters with dots, spaces, _, - or ! is valid and decoded once", async () => {
    for (const [raw, code] of [["ABCDEFGHIJKLMNOP", "ABCDEFGHIJKLMNOP"], ["63704589465.2619", "63704589465.2619"],
      ["PACHAMP1ALLEGHENY", "PACHAMP1ALLEGHENY"], ["BC%20Champs1", "BC Champs1"], ["2019INLT!", "2019INLT!"],
      ["MN_EA_111619", "MN_EA_111619"], ["ROMSKCM20-5", "ROMSKCM20-5"], ["%41BC", "ABC"], [`A${"B".repeat(31)}`,
        `A${"B".repeat(31)}`]]) {
      const fetch = serveUpstream(fakeApi());
      const { status, body } = await get(`/api/team/1/event/${raw}`);
      expect(status).toBe(404);
      expect(JSON.parse(body)).toEqual({ error: `Team 1 is not listed at event ${code} in the 2026 season.` });
      // only the events call, which the Cache API answers after the first code
      for (const [url] of fetch.mock.calls) expect(url).toBe(`${API_BASE}/2026/events?teamNumber=1`);
    }
  });

  it("a listed 2019 code with a dot or a space is served, with the listed code upstream", async () => {
    for (const [raw, code, n] of [["63704589465.2619", "63704589465.2619", 1], ["bc%20champs1", "BC Champs1", 2]]) {
      const fetch = serveUpstream(fakeApi({ events: [{ ...EVENT_PAST, code }] }));
      const { status, body } = await get(`/api/team/${n}/event/${raw}?season=2019`);
      expect(status).toBe(200);
      expect(JSON.parse(body)).toMatchObject({ code, status: "completed" });
      expect(JSON.parse(body).record).not.toBeNull();
      expect(fetch.mock.calls.slice(1).map(([url]) => new URL(url).pathname)).toEqual(
        ["matches", "rankings"].map((k) => `/v2.0/2019/${k}/${encodeURI(code)}`)
          .concat(`/v2.0/2019/scores/${encodeURI(code)}/qual`));
    }
  });

  it("sends ?season= on every upstream path, and an unsupported season is a 400 first", async () => {
    let fetch = serveUpstream(fakeApi());
    const { status } = await get("/api/team/1/event/USMIQ1?season=2025");
    expect(status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [url] of fetch.mock.calls) expect(url.startsWith(`${API_BASE}/2025/`)).toBe(true);

    fetch = noUpstream();
    for (const [path, error] of [["/api/team/1/event/USMIQ1?season=1999", "Unsupported season: must be one of 2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019."],
      ["/api/team/1/event/BAD%2FCODE?season=1999", "Unsupported season: must be one of 2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019."],
      ["/api/team/1/event/BAD%2FCODE?season=x", "Invalid season: must be a number."]]) {
      const r = await get(path);
      expect(r.status).toBe(400);
      expect(JSON.parse(r.body)).toEqual({ error });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("without credentials a valid code is a 503 with no upstream call", async () => {
    const fetch = noUpstream();
    const { status } = await get("/api/team/1/event/USMIQ1", env({ FTC_API_USERNAME: "", FTC_API_TOKEN: "" }));
    expect(status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("request log", () => {
  it("writes one JSON line per api request with exactly the documented keys", async () => {
    serveUpstream(fakeApi());
    await get("/api/team/1/summary");
    const [line, ...rest] = logLines();
    expect(rest).toEqual([]);
    expect(Object.keys(line).sort()).toEqual(["event", "ftc", "rateLimited", "route", "status", "team", "totalMs"]);
    expect(line).toMatchObject({ route: "/api/team/:n/summary", team: 1, event: null, status: 200,
      rateLimited: false });
    expect(typeof line.totalMs).toBe("number");
    expect(line.ftc.map((c) => c.path)).toEqual(["2026/teams?teamNumber=1", "2026/events?teamNumber=1"]);
    for (const c of line.ftc) {
      expect(c).toMatchObject({ cache: "miss", status: 200 });
      expect(c.path.startsWith("2026/")).toBe(true);
      expect(c.path).not.toContain("https://");
      expect(typeof c.ms).toBe("number");
    }

    await get("/api/team/1/summary");
    const [again] = logLines();
    expect(again.ftc).toHaveLength(2);
    for (const c of again.ftc) expect(c).toMatchObject({ cache: "hit", status: null });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("logs the team route and an FTC error", async () => {
    serveUpstream(() => { throw new ApiError(500, "boom"); });
    const { status } = await get("/api/team/7");
    expect(status).toBe(500);
    const [line] = logLines();
    expect(line).toEqual({ route: "/api/team/:n", team: 7, event: null, status: 500, totalMs: line.totalMs,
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
    for (const l of lines) expect(l.event).toBeNull();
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

  it("logs the event route with the validated code, and null for an invalid one", async () => {
    serveUpstream(fakeApi());
    await get("/api/team/1/event/USMIQ1");
    await get("/api/team/1/event/usmiq1");
    await get("/api/team/1/event/BAD%2FCODE");
    await get("/api/team/1/event/US%E0%A4%A");
    await get("/api/team/1/event/US%20MI");
    const lines = logLines();
    for (const l of lines) {
      expect(Object.keys(l).sort()).toEqual(["event", "ftc", "rateLimited", "route", "status", "team", "totalMs"]);
    }
    expect(lines.map(({ route, team, event, status }) => [route, team, event, status])).toEqual([
      ["/api/team/:n/event/:code", 1, "USMIQ1", 200],
      ["/api/team/:n/event/:code", 1, "usmiq1", 200],
      ["/api/team/:n/event/:code", 1, null, 400],
      ["/api/team/:n/event/:code", 1, null, 400],
      ["/api/team/:n/event/:code", 1, "US MI", 404],
    ]);
    expect(lines[0].ftc.map((c) => c.path)).toEqual(["2026/events?teamNumber=1", "2026/matches/USMIQ1",
      "2026/rankings/USMIQ1", "2026/scores/USMIQ1/qual"]);
    expect(lines[1].ftc.map((c) => c.path)).toEqual(["2026/events?teamNumber=1", "2026/matches/USMIQ1",
      "2026/rankings/USMIQ1", "2026/scores/USMIQ1/qual"]);
    expect(lines.slice(2, 4).map((l) => l.ftc)).toEqual([[], []]);
    expect(JSON.stringify(lines)).not.toContain("BAD");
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
    const { status } = await get("/api/team/1/event/USMIQ1");
    expect(status).toBe(200);
    const [line] = logLines();
    expect(line.status).toBe(200);
    expect(line.rateLimited).toBe(true);
    expect(line.ftc.find((c) => c.status === 429).path).toBe("2026/rankings/USMIQ1");
    expect(console.warn).toHaveBeenCalledTimes(1);
    const [args] = console.warn.mock.calls;
    expect(args).toHaveLength(1);
    expect(JSON.parse(args[0])).toEqual({ msg: "FTC API rate limited (429)", route: "/api/team/:n/event/:code",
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
    await get("/api/team/1/event/USMIQ1", e);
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
        const walk = await kv.get("teams:2026:walk", "json");
        expect(walk.nextPage).toBe(run * 40 + 1);
        expect(walk.lastRun).toMatchObject({ status: "partial", pages: 40, ftcCalls: 40, rateLimited: 0, ftcErrors: 0,
          subrequests: 40, kvWrites: 1 });
        expect(walk.lastError).toBeNull();
      }
    }
    expect(kv.writes.map(([op, key]) => [op, key])).toEqual([["put", "teams:2026:walk"], ["put", "teams:2026:walk"],
      ["put", "teams:2026"], ["delete", "teams:2026:walk"]]); // as many writes as before lastRun was stored
    expect((await kv.get("teams:2026", "json")).lastRun).toMatchObject({ status: "complete", pages: 20,
      ftcCalls: 20, subrequests: 20, kvWrites: 2 });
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

  it("a mid-walk 429 writes the walk key once with the pre-run cursor; the next run resumes and keeps lastError",
    async () => {
      const ok = pagedTeams(pages100, 100);
      let failPage = 60;
      const fetch = serveUpstream(async (path, params) => {
        if (params.page === failPage) throw new ApiError(429, "boom");
        return ok(path, params);
      });
      const kv = staleList();
      const old = kv.store.get("teams:2026");
      const e = env({ TEAM_LIST: kv });
      await runScheduled(e); // pages 1-40, cursor saved
      const cursor = await kv.get("teams:2026:walk", "json");
      const writes = kv.writes.length;
      await runScheduled(e); // pages 41-60, fails on 60
      expect(kv.writes.slice(writes).map(([op, key]) => [op, key])).toEqual([["put", "teams:2026:walk"]]);
      const failed = await kv.get("teams:2026:walk", "json");
      expect(failed).toMatchObject({ startedAt: cursor.startedAt, nextPage: 41, pageTotal: 100, teams: cursor.teams });
      expect(failed.lastRun).toMatchObject({ status: "error", pages: 20, ftcCalls: 20, rateLimited: 1, ftcErrors: 0,
        subrequests: 20, kvWrites: 1 });
      expect(failed.lastError).toEqual({ at: failed.lastRun.finishedAt, status: 429 });
      expect(kv.store.get("teams:2026:walk")).not.toContain("boom");
      expect(kv.store.get("teams:2026")).toBe(old);

      failPage = null;
      fetch.mockClear();
      await runScheduled(e); // resumes at 41
      expect(fetch.mock.calls[0][0]).toBe(`${API_BASE}/2026/teams?page=41`);
      expect(await kv.get("teams:2026:walk", "json")).toMatchObject({ nextPage: 81, lastRun: { status: "partial" },
        lastError: failed.lastError });
      await runScheduled(e);
      const list = await kv.get("teams:2026", "json");
      expect(list.teams).toHaveLength(100);
      expect(list.lastError).toEqual(failed.lastError);
      const lines = teamListLines();
      expect(lines.map((l) => [l.status, l.error])).toEqual([["partial", null], ["error", 429], ["partial", null],
        ["complete", null]]);
      expect(lines[1]).toMatchObject({ pages: 20, nextPage: 41, pageTotal: 100, teams: 40 });
      expect(JSON.stringify(lines)).not.toContain("boom");
    });

  it("missing credentials write only the walk's start state with the error", async () => {
    const fetch = noUpstream();
    const kv = staleList();
    await runScheduled(env({ FTC_API_USERNAME: "", FTC_API_TOKEN: "", TEAM_LIST: kv }));
    expect(kv.writes.map(([op, key]) => [op, key])).toEqual([["put", "teams:2026:walk"]]);
    expect(await kv.get("teams:2026:walk", "json")).toMatchObject({ nextPage: 1, pageTotal: null, teams: [],
      lastRun: { status: "error", pages: 1, ftcCalls: 0, subrequests: 0 }, lastError: { status: 503 } });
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
    expect(s.events.some((e) => "oprRank" in e)).toBe(false);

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

  it("a scheduled run logs a team-list line, an opr-rank line with exactly the documented keys, then toa-map", async () => {
    serveUpstream(async (path, params) => {
      if (path === "2026/teams") return { teams: [team(1)], pageTotal: 1 };
      if (path === "2026/events") return { events: [EVENT_PAST] };
      if (path === "2026/matches/USMIQ1") return { matches: MATCHES };
      throw new Error(`unexpected ${path} ${JSON.stringify(params)}`);
    });
    const kv = new FakeKV();
    await runScheduled(env({ FTC_API_USERNAME: "scout-user", FTC_API_TOKEN: "sekret-token", TEAM_LIST: kv }));
    const lines = logLines();
    expect(lines.map((l) => l.task)).toEqual(["team-list", "opr-rank", "toa-map"]);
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

  it("the two walks together make no more than 50 upstream calls; the OPR walk stops at the shared budget", async () => {
    const events = Array.from({ length: 2 * OPR_EVENTS_PER_RUN }, (_, i) => ({ ...EVENT_PAST, code: `EV${i}` }));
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
    const opr = logLines()[1];
    expect(opr).toMatchObject({ task: "opr-rank", status: "partial", events: 9, eventsLeft: events.length - 9 });
    expect(opr.events).toBeLessThan(OPR_EVENTS_PER_RUN); // the budget stopped it, not the cap
    expect((await kv.get("teams:2026:walk", "json")).lastRun).toMatchObject({ ftcCalls: 40, subrequests: 40 });
    // the OPR walk counts only its own calls, but its subrequests include the team-list walk's
    expect((await kv.get("opr:2026:walk", "json")).lastRun).toMatchObject({ status: "partial", events: 9,
      ftcCalls: 10, subrequests: 50, kvWrites: 2 });

    fetch.mockClear();
    await runScheduled(env({ TEAM_LIST: kv })); // team list: 40 more pages; OPR: 10 events, no list call
    expect(fetch.mock.calls).toHaveLength(50);
    expect(logLines()[1]).toMatchObject({ task: "opr-rank", events: 10 });
  });

  it("with a complete, fresh team list, a run fetches the event list and OPR_EVENTS_PER_RUN events", async () => {
    const events = Array.from({ length: 2 * OPR_EVENTS_PER_RUN }, (_, i) => ({ ...EVENT_PAST, code: `EV${i}` }));
    const fetch = serveUpstream(async (path) => {
      if (path === "2026/events") return { events };
      if (path.startsWith("2026/matches/")) return { matches: MATCHES };
      throw new Error(`unexpected ${path}`);
    });
    const kv = teamListKv([team(1)], Date.now());
    await runScheduled(env({ TEAM_LIST: kv }));
    const urls = fetch.mock.calls.map(([url]) => url);
    expect(urls.length).toBeLessThanOrEqual(50);
    expect(urls.filter((u) => u.includes("/teams"))).toEqual([]);
    expect(urls.filter((u) => u.endsWith("/2026/events"))).toHaveLength(1);
    expect(urls.filter((u) => u.includes("/matches/"))).toHaveLength(OPR_EVENTS_PER_RUN);
    expect(logLines().map((l) => [l.task, l.status, l.events])).toEqual([["team-list", "fresh", undefined],
      ["opr-rank", "partial", OPR_EVENTS_PER_RUN], ["toa-map", "off", 0]]);
    expect((await kv.get("opr:2026:walk", "json")).lastRun).toMatchObject({ events: OPR_EVENTS_PER_RUN,
      ftcCalls: OPR_EVENTS_PER_RUN + 1, kvWrites: 2 });
  });

  it("an OPR walk error or a missing binding is logged and never thrown, after the team-list line", async () => {
    noUpstream();
    await runScheduled(env());
    const broken = { get: vi.fn(async () => { throw new Error("kv down"); }) };
    await runScheduled(env({ TEAM_LIST: broken }));
    const lines = logLines();
    expect(lines.map((l) => [l.task, l.status, l.error])).toEqual([["team-list", "error", 503],
      ["opr-rank", "error", 503], ["toa-map", "off", null], ["team-list", "error", null], ["opr-rank", "error", null],
      ["toa-map", "off", null]]);
    expect(lines[1]).toMatchObject({ season: null, events: 0 });
    expect(JSON.stringify(lines)).not.toContain("kv down");
  });
});

describe("alliance-scout rating", () => {
  const today = new Date().toISOString().slice(0, 10);
  const EVENT_LIVE = { ...EVENT_PAST, code: "USMILIVE", dateStart: `${today}T00:00:00`, dateEnd: `${today}T00:00:00` };
  const WALK = { version: OPR_WALK_VERSION, listLoadedAt: 0, events: {
    PRE: { dateStart: "2026-09-01T00:00:00", dateEnd: "2026-09-01T00:00:00", fetchedAt: 1, final: true,
      oprs: [[1, 20, 3], [2, 15, 3], [3, 10, 3], [4, 5, 3], [5, 25, 2]], scoreSum: 300, allianceCount: 12 },
  } };
  const walkKv = (walk = WALK) => new FakeKV({ "opr:2026:walk": JSON.stringify(walk) });
  const throwing = () => ({ get: vi.fn(async () => { throw new Error("kv down"); }) });

  it("the summary has a top-level rating from the season's v3 walk, reading the rank and the walk once each", async () => {
    serveUpstream(fakeApi());
    const kv = walkKv();
    const { status, body } = await get("/api/team/1/summary", env({ TEAM_LIST: kv }));
    expect(status).toBe(200);
    const s = JSON.parse(body);
    expect(typeof s.rating).toBe("number");
    expect(s.rating).toBe(await seasonRating(WALK, 1, today));
    expect(s.oprRank).toBeNull();
    expect(kv.reads.sort()).toEqual(["opr:2026", "opr:2026:walk"]);
    expect(kv.writes).toEqual([]);
  });

  it("the summary is 200 with rating null for no binding, a throwing get, no walk key or a v2 walk", async () => {
    serveUpstream(fakeApi());
    const { body: plain } = await get("/api/team/1/summary", env({ TEAM_LIST: walkKv() }));
    const strip = ({ rating, ...rest }) => rest;
    for (const kv of [undefined, throwing(), new FakeKV(), walkKv({ ...WALK, version: 2 })]) {
      const { status, body } = await get("/api/team/1/summary", env({ TEAM_LIST: kv }));
      expect(status).toBe(200);
      expect(JSON.parse(body).rating).toBeNull();
      expect(strip(JSON.parse(body))).toEqual(strip(JSON.parse(plain)));
    }
  });

  it("the event route has rating for a completed event, from one walk read", async () => {
    serveUpstream(fakeApi());
    const kv = walkKv();
    const { status, body } = await get("/api/team/1/event/USMIQ1", env({ TEAM_LIST: kv }));
    expect(status).toBe(200);
    const expected = await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, today, WALK);
    expect(typeof expected.rating).toBe("number");
    expect(JSON.parse(body)).toEqual(expected);
    expect(kv.reads).toEqual(["opr:2026:walk"]);
    expect(kv.writes).toEqual([]);
  });

  it("the event route's live upcoming matches have ratingRed and ratingBlue", async () => {
    const opts = { events: [EVENT_LIVE], schedule: [scheduled(9, [1, 5], [2, 3])] };
    serveUpstream(fakeApi(opts));
    const { status, body } = await get("/api/team/1/event/USMILIVE", env({ TEAM_LIST: walkKv() }));
    expect(status).toBe(200);
    const [m] = JSON.parse(body).upcomingMatches;
    const expected = await eventSummary(fakeApi(opts), 2026, EVENT_LIVE, 1, today, WALK);
    expect(m.ratingRed).toBe(expected.upcomingMatches[0].ratingRed);
    expect(typeof m.ratingRed).toBe("number");
    expect(typeof m.ratingBlue).toBe("number");
  });

  it("the event route is 200 with null ratings for each walk failure and a throw while building", async () => {
    const opts = { events: [EVENT_LIVE], schedule: [scheduled(9, [1, 5], [2, 3])] };
    serveUpstream(fakeApi(opts));
    const expected = await eventSummary(fakeApi(opts), 2026, EVENT_LIVE, 1, today);
    const kvs = [undefined, throwing(), new FakeKV(), walkKv({ ...WALK, version: 2 }),
      walkKv({ ...WALK, events: { PRE: { ...WALK.events.PRE, oprs: null } } })];
    for (const kv of kvs) {
      const { status, body } = await get("/api/team/1/event/USMILIVE", env({ TEAM_LIST: kv }));
      expect(status).toBe(200);
      const r = JSON.parse(body);
      expect(r).toEqual(expected);
      expect([r.rating, r.upcomingMatches[0].ratingRed, r.upcomingMatches[0].ratingBlue]).toEqual([null, null, null]);
    }
  });

  it("an upcoming event's rating makes only the events call", async () => {
    const fetch = serveUpstream(fakeApi());
    const { status, body } = await get("/api/team/1/event/USMIQ9", env({ TEAM_LIST: walkKv() }));
    expect(status).toBe(200);
    expect(typeof JSON.parse(body).rating).toBe("number");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${API_BASE}/2026/events?teamNumber=1`]);
  });

  it("both routes make the same FTC calls and subrequests with and without a walk key", async () => {
    const opts = { events: [EVENT_LIVE, EVENT_PAST], schedule: [scheduled(9, [1, 5], [2, 3])] };
    const run = async (path, kv) => {
      vi.stubGlobal("caches", { default: new FakeCache() });
      const fetch = serveUpstream(fakeApi(opts));
      const match = vi.spyOn(caches.default, "match");
      const put = vi.spyOn(caches.default, "put");
      logLines();
      const { status } = await get(path, env({ TEAM_LIST: kv }));
      const [line] = logLines();
      return { status, ftc: line.ftc.map(({ ms, ...c }) => c),
        counts: [fetch.mock.calls.length, match.mock.calls.length, put.mock.calls.length] };
    };
    for (const path of ["/api/team/1/summary", "/api/team/1/event/USMILIVE", "/api/team/1/event/USMIQ1"]) {
      const without = await run(path, new FakeKV());
      const withWalk = await run(path, walkKv());
      expect(withWalk).toEqual(without);
      expect(without.ftc.length).toBeGreaterThan(0);
    }
  });
});

describe("scheduled TOA event map", () => {
  const TOA_KEY = "SECRET_TOA_KEY_MAP";
  const list = (season) => `${TOA_BASE}/event?season_key=${String(season % 100) + String((season + 1) % 100)}`;
  const TOA_EVENTS = [
    { event_key: "2627-FIM-Q1", season_key: "2627", first_event_code: "usmiq1" },
    { event_key: "2627-FIM-Q2", season_key: "2627", first_event_code: "USMIQ2" },
    { event_key: "2627-A-DUP1", season_key: "2627", first_event_code: "USDUP" },
    { event_key: "2627-A-DUP2", season_key: "2627", first_event_code: "USDUP" },
    { event_key: "2526-FIM-Q1", season_key: "2526", first_event_code: "USMIQ1" },
  ];
  const fresh = (season, updatedAt = Date.now()) => [`toa:${season}`,
    JSON.stringify({ season, updatedAt, events: { OLD: `${season}-OLD` } })];
  /** Both walks idle (a fresh team list, every OPR season complete), plus `entries`. */
  const idleKv = (entries = []) => new FakeKV({ ...OPR_IDLE,
    "teams:2026": JSON.stringify({ loadedAt: Date.now(), teams: [trimTeam(team(1))] }), ...Object.fromEntries(entries) });
  /** fetch answering TOA URLs from toa(url) and failing on anything else; returns the mock. */
  function serveToa(toa) {
    const fetch = vi.fn(async (url) => {
      if (String(url).startsWith(TOA_BASE)) return toa(String(url));
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  const toaKeys = (kv, kind) => (kind === "reads" ? kv.reads : kv.writes.map(([, key]) => key))
    .filter((k) => k.startsWith("toa:"));

  it("a missing map is fetched once and written once as { season, updatedAt, events }, ambiguous codes left out", async () => {
    const fetch = serveToa(() => Response.json(TOA_EVENTS));
    const kv = idleKv();
    const before = Date.now();
    await runScheduled(env({ FTC_API_USERNAME: "scout-user", FTC_API_TOKEN: "sekret-token", TOA_API_KEY: TOA_KEY,
      TEAM_LIST: kv }));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([list(2026)]);
    expect(toaKeys(kv, "writes")).toEqual(["toa:2026"]);
    const stored = JSON.parse(kv.store.get("toa:2026"));
    expect(Object.keys(stored)).toEqual(["season", "updatedAt", "events"]);
    expect(stored).toEqual({ season: 2026, updatedAt: stored.updatedAt,
      events: { USMIQ1: "2627-FIM-Q1", USMIQ2: "2627-FIM-Q2" } });
    expect(stored.updatedAt).toBeGreaterThanOrEqual(before);
    const lines = logLines();
    expect(lines.map((l) => l.task)).toEqual(["team-list", "opr-rank", "toa-map"]);
    const last = lines.at(-1);
    expect(Object.keys(last)).toEqual(["task", "season", "status", "events", "error", "ms"]);
    expect(last).toEqual({ task: "toa-map", season: 2026, status: "done", events: 2, error: null, ms: last.ms });
    expect(typeof last.ms).toBe("number");
    const text = JSON.stringify(lines);
    for (const secret of [TOA_KEY, "scout-user", "sekret-token", btoa("scout-user:sekret-token")]) {
      expect(text).not.toContain(secret);
    }
  });

  it("with every map fresh a run is idle: no TOA fetch and no toa: write", async () => {
    const fetch = serveToa(() => { throw new Error("no TOA call expected"); });
    const kv = idleKv(SEASONS.map((season) => fresh(season)));
    await runScheduled(env({ TOA_API_KEY: TOA_KEY, TEAM_LIST: kv }));
    expect(fetch).not.toHaveBeenCalled();
    expect(toaKeys(kv, "reads")).toEqual(SEASONS.map((season) => `toa:${season}`));
    expect(toaKeys(kv, "writes")).toEqual([]);
    expect(logLines().at(-1)).toMatchObject({ task: "toa-map", season: null, status: "idle", events: 0, error: null });
  });

  it("the newest due season is refreshed: a missing 2025 after a fresh 2026, a stale or malformed 2026 first", async () => {
    let fetch = serveToa(() => Response.json(TOA_EVENTS));
    let kv = idleKv([fresh(2026), fresh(2024)]);
    await runScheduled(env({ TOA_API_KEY: TOA_KEY, TEAM_LIST: kv }));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([list(2025)]);
    expect(JSON.parse(kv.store.get("toa:2025")).events).toEqual({ USMIQ1: "2526-FIM-Q1" });
    expect(toaKeys(kv, "writes")).toEqual(["toa:2025"]);
    expect(logLines().at(-1)).toMatchObject({ season: 2025, status: "done", events: 1 });

    for (const stale of [fresh(2026, Date.now() - TOA_MAP_REFRESH * 1000), ["toa:2026", JSON.stringify({ events: {} })],
      ["toa:2026", JSON.stringify({ updatedAt: "now" })], ["toa:2026", "null"]]) {
      fetch = serveToa(() => Response.json(TOA_EVENTS));
      kv = idleKv([stale]);
      await runScheduled(env({ TOA_API_KEY: TOA_KEY, TEAM_LIST: kv }));
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([list(2026)]);
      expect(toaKeys(kv, "writes")).toEqual(["toa:2026"]);
      expect(logLines().at(-1)).toMatchObject({ season: 2026, status: "done", events: 2 });
    }
  });

  for (const [label, answer, error] of [
    ["429", () => new Response(`slow down ${TOA_KEY}`, { status: 429 }), 429],
    ["500", () => new Response("oops", { status: 500 }), 500],
    ["network error", () => { throw new TypeError("network down"); }, null],
    ["non-array body", () => Response.json({ events: [] }), null],
  ]) {
    it(`a TOA ${label} keeps the old map byte-identical and logs status error`, async () => {
      serveToa(answer);
      const [key, old] = fresh(2026, 0);
      const kv = idleKv([[key, old]]);
      await runScheduled(env({ TOA_API_KEY: TOA_KEY, TEAM_LIST: kv }));
      expect(kv.store.get("toa:2026")).toBe(old);
      expect(toaKeys(kv, "writes")).toEqual([]);
      const lines = logLines();
      expect(lines.at(-1)).toMatchObject({ task: "toa-map", season: 2026, status: "error", events: 0, error });
      expect(JSON.stringify(lines)).not.toContain(TOA_KEY);
    });
  }

  it("without TOA_API_KEY there is no TOA fetch and no toa: read or write, and the line says off", async () => {
    const fetch = serveToa(() => { throw new Error("no TOA call expected"); });
    const kv = idleKv();
    await runScheduled(env({ TOA_API_KEY: "", TEAM_LIST: kv }));
    expect(fetch).not.toHaveBeenCalled();
    expect(toaKeys(kv, "reads")).toEqual([]);
    expect(toaKeys(kv, "writes")).toEqual([]);
    expect(logLines().at(-1)).toEqual(expect.objectContaining({ task: "toa-map", season: null, status: "off",
      events: 0, error: null }));
  });

  it("when the walks use up the budget, the step logs no-budget with no TOA fetch", async () => {
    const events = Array.from({ length: 2 * OPR_EVENTS_PER_RUN }, (_, i) => ({ ...EVENT_PAST, code: `EV${i}` }));
    const teams = pagedTeams(Array.from({ length: 100 }, (_, i) => [team(1000 + i)]), 100);
    const fetch = serveUpstream(async (path, params) => {
      if (path === "2026/events") return { events };
      if (path.startsWith("2026/matches/")) return { matches: MATCHES };
      return teams(path, params);
    });
    const kv = new FakeKV();
    await runScheduled(env({ TOA_API_KEY: TOA_KEY, TEAM_LIST: kv }));
    expect(fetch).toHaveBeenCalledTimes(50);
    expect(fetch.mock.calls.some(([url]) => String(url).startsWith(TOA_BASE))).toBe(false);
    expect(toaKeys(kv, "writes")).toEqual([]);
    expect(logLines().at(-1)).toMatchObject({ task: "toa-map", season: 2026, status: "no-budget", events: 0,
      error: null });
  });

  it("a KV error is logged as status error with error null and never thrown", async () => {
    serveToa(() => { throw new Error("no TOA call expected"); });
    const kv = idleKv();
    const get = kv.get.bind(kv);
    kv.get = vi.fn(async (key, type) => {
      if (key.startsWith("toa:")) throw new Error("kv down");
      return get(key, type);
    });
    await runScheduled(env({ TOA_API_KEY: TOA_KEY, TEAM_LIST: kv }));
    const last = logLines().at(-1);
    expect(last).toMatchObject({ task: "toa-map", season: null, status: "error", events: 0, error: null });
    expect(JSON.stringify(last)).not.toContain("kv down");
  });
});

describe("OPR history", () => {
  const NONE = { rank: null, of: null, topPercent: null, bestOpr: null, event: null };
  const unranked = SEASONS.map((season) => ({ season, ...NONE }));
  const list = (season, teams) => [`opr:${season}`, JSON.stringify({ season, updatedAt: 0, teams })];
  const ranked = () => new FakeKV(Object.fromEntries([
    list(2026, [[25819, 150, "X"], [1, 200, "Y"], [2, 200, "Z"], [3, 100, "W"]]),
    list(2024, [[7, 90, "P"], [1, 60, "Q"], [8, 30, "R"]]),
  ]));

  it("returns every supported season newest first, from one read each and no FTC call", async () => {
    const fetch = noUpstream();
    const kv = ranked();
    const { status, ctype, body } = await get("/api/team/1/history", env({ TEAM_LIST: kv }));
    expect(status).toBe(200);
    expect(ctype).toBe("application/json");
    expect(JSON.parse(body)).toEqual({ team: 1, seasons: [
      { season: 2026, rank: 1, of: 4, topPercent: 25, bestOpr: 200, event: "Y" },
      { season: 2025, ...NONE },
      { season: 2024, rank: 2, of: 3, topPercent: 67, bestOpr: 60, event: "Q" },
      ...SEASONS.slice(3).map((season) => ({ season, ...NONE })),
    ] });
    expect(kv.reads).toEqual(SEASONS.map((season) => `opr:${season}`));
    expect(kv.writes).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(logLines()).toEqual([{ route: "/api/team/:n/history", team: 1, event: null, status: 200,
      totalMs: expect.any(Number), ftc: [], rateLimited: false }]);
  });

  it("tied best OPRs share a rank", async () => {
    noUpstream();
    const { body } = await get("/api/team/2/history", env({ TEAM_LIST: ranked() }));
    expect(JSON.parse(body).seasons[0]).toEqual({ season: 2026, rank: 1, of: 4, topPercent: 25, bestOpr: 200,
      event: "Z" });
  });

  it("is 200 with every season null when unbound, when get throws or when the team is in no list", async () => {
    const fetch = noUpstream();
    const broken = { get: vi.fn(async () => { throw new Error("kv down"); }) };
    for (const [e, team] of [[env(), 1], [env({ TEAM_LIST: broken }), 1], [env({ TEAM_LIST: ranked() }), 99]]) {
      const { status, body } = await get(`/api/team/${team}/history`, e);
      expect(status).toBe(200);
      expect(JSON.parse(body)).toEqual({ team, seasons: unranked });
    }
    expect(broken.get).toHaveBeenCalledTimes(SEASONS.length);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("is 200 without FTC credentials", async () => {
    noUpstream();
    const { status, body } = await get("/api/team/1/history",
      env({ FTC_API_USERNAME: "", FTC_API_TOKEN: "", TEAM_LIST: ranked() }));
    expect(status).toBe(200);
    expect(JSON.parse(body).seasons[0].rank).toBe(1);
  });

  it("is 400 for an unsupported season and 404 for a non-numeric team", async () => {
    noUpstream();
    expect((await get("/api/team/1/history?season=2018", env({ TEAM_LIST: ranked() }))).status).toBe(400);
    expect((await get("/api/team/1/history?season=2019", env({ TEAM_LIST: ranked() }))).status).toBe(200);
    expect((await get("/api/team/1/history?season=abc", env({ TEAM_LIST: ranked() }))).status).toBe(400);
    expect((await get("/api/team/abc/history", env({ TEAM_LIST: ranked() }))).status).toBe(404);
  });
});

describe("admin view", () => {
  const ADMIN = "test-admin-xyz";
  const NOW = Date.UTC(2026, 11, 19, 10, 15, 0); // 2026-12-19T10:15:00Z
  const READABLE = ["teams:2026:walk", "teams:2026", ...SEASONS.flatMap((s) => [`opr:${s}:walk`, `opr:${s}`])];
  const run = (over) => ({ startedAt: NOW - 600_000, finishedAt: NOW - 590_000, ms: 10_000, status: "partial",
    ftcCalls: 40, rateLimited: 0, ftcErrors: 0, subrequests: 40, kvWrites: 1, ...over });
  const populated = () => new FakeKV({
    "teams:2026:walk": JSON.stringify({ startedAt: NOW - 1_200_000, nextPage: 81, pageTotal: 120,
      teams: Array.from({ length: 1600 }, (_, i) => ({ number: i })), lastRun: run({ pages: 40 }), lastError: null }),
    "opr:2026:walk": JSON.stringify({ version: OPR_WALK_VERSION, listLoadedAt: NOW - 600_000, events: {
      A: { dateStart: "2026-10-01", dateEnd: "2026-10-01", fetchedAt: 1, final: true, oprs: [] },
      B: { dateStart: "2026-10-02", dateEnd: "2026-10-02", fetchedAt: 2, final: false, oprs: [] },
      C: { dateStart: "2026-10-03", dateEnd: "2026-10-03", fetchedAt: null, final: false, oprs: [] },
      D: { dateStart: "2099-01-01", dateEnd: "2099-01-01", fetchedAt: null, final: false, oprs: [] },
    }, lastRun: run({ events: 10, ftcCalls: 11, subrequests: 50, kvWrites: 2, rateLimited: 1, ftcErrors: 2 }),
    lastError: { at: NOW - 3_600_000, status: 429 } }),
    "opr:2026": JSON.stringify({ season: 2026, updatedAt: NOW - 590_000, teams: [[1, 9, "A"], [2, 8, "A"],
      [3, 7, "B"]] }),
  });

  async function send(path, e, method = "GET") {
    const r = await worker.fetch(new Request(`http://localhost${path}`, { method }), e, { waitUntil: () => {} });
    return { status: r.status, headers: r.headers, ctype: r.headers.get("Content-Type"), body: await r.text() };
  }

  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
  });

  it("is off with ADMIN_PATH unset or empty: the path is an ordinary unknown /api route", async () => {
    for (const e of [env({ TEAM_LIST: populated() }), env({ ADMIN_PATH: "", TEAM_LIST: populated() })]) {
      const nope = await send("/api/nope", e);
      for (const path of [`/api/${ADMIN}`, "/api/", "/api/undefined"]) {
        const r = await send(path, e);
        expect([r.status, r.ctype, r.body]).toEqual([404, nope.ctype, nope.body]);
        expect(r.headers.get("Cache-Control")).toBe(nope.headers.get("Cache-Control"));
      }
      expect(e.TEAM_LIST.reads).toEqual([]);
    }
  });

  it("anything but a GET of exactly /api/<ADMIN_PATH> is an ordinary request", async () => {
    const e = env({ ADMIN_PATH: ADMIN, TEAM_LIST: populated() });
    const nope = await send("/api/nope", e);
    for (const [path, method] of [[`/api/${ADMIN.slice(0, -1)}`, "GET"], [`/api/${ADMIN}/extra`, "GET"],
      [`/api/${ADMIN}/`, "GET"], [`/api/${ADMIN}z`, "GET"], [`/api/${ADMIN}`, "POST"]]) {
      const r = await send(path, e, method);
      expect([path, method, r.status, r.ctype, r.body]).toEqual([path, method, 404, nope.ctype, nope.body]);
    }
    expect(e.TEAM_LIST.reads).toEqual([]);
    const lines = logLines();
    expect(lines.map((l) => [l.route, l.status])).toEqual([["/api/nope", 404], ["/api/test-admin-xy", 404],
      ...Array(4).fill(["(redacted)", 404])]); // the near misses that contain the secret aren't logged by path
    expect(JSON.stringify(lines)).not.toContain(ADMIN);
    const asset = await send(`/${ADMIN}`, e);
    expect(asset.body).toBe(`asset /${ADMIN}`);
    expect(e.ASSETS.fetch).toHaveBeenCalledTimes(1);
  });

  it("serves a no-store, noindex HTML page with no script, and logs only route admin", async () => {
    const e = env({ ADMIN_PATH: ADMIN, TEAM_LIST: populated() });
    const r = await send(`/api/${ADMIN}`, e);
    expect(r.status).toBe(200);
    expect(r.ctype).toBe("text/html; charset=utf-8");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(r.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(r.body).toContain('<meta name="robots" content="noindex">');
    expect(r.body).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(r.body).toContain('<link rel="stylesheet" href="/styles.css">');
    expect(r.body).toMatch(/^<!doctype html>/);
    expect(r.body).toContain("<main");
    expect(r.body).toContain('class="card admin-section"');
    expect(r.body).not.toContain("<script");
    expect(r.body).not.toContain(ADMIN);
    expect(JSON.stringify([...r.headers])).not.toContain(ADMIN);

    const logs = [...console.log.mock.calls, ...console.warn.mock.calls].map((args) => args.join(" "));
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0])).toEqual({ route: "admin", status: 200, totalMs: 0 });
    expect(logs.join("\n")).toContain('"route":"admin"');
    expect(logs.join("\n")).not.toContain(ADMIN);
  });

  it("makes no fetch and no KV writes, and reads each of the 18 keys once, in order", async () => {
    const kv = populated();
    const r = await send(`/api/${ADMIN}`, env({ ADMIN_PATH: ADMIN, TEAM_LIST: kv }));
    expect(r.status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
    expect(kv.writes).toEqual([]);
    expect(kv.reads).toEqual(READABLE);
    expect(kv.reads).toHaveLength(18);
  });

  it("an empty KV shows every walk and season as not started", async () => {
    const { status, body } = await send(`/api/${ADMIN}`, env({ ADMIN_PATH: ADMIN, TEAM_LIST: new FakeKV() }));
    expect(status).toBe(200);
    expect(body.match(/admin-status">not started</g)).toHaveLength(1 + SEASONS.length);
    for (const season of SEASONS) expect(body).toContain(`<dt>opr:${season}:walk</dt><dd>no data</dd>`);
    expect(body).not.toContain("read failed");
  });

  it("a missing binding is a 200 naming TEAM_LIST, and a failed read shows only that key as read failed", async () => {
    let { status, body } = await send(`/api/${ADMIN}`, env({ ADMIN_PATH: ADMIN }));
    expect(status).toBe(200);
    expect(body).toContain('<p class="admin-error">The TEAM_LIST KV binding is missing');

    const kv = populated();
    const get = kv.get.bind(kv);
    kv.get = vi.fn(async (key, type) => {
      if (key === "opr:2026") throw new Error("kv down");
      return get(key, type);
    });
    ({ status, body } = await send(`/api/${ADMIN}`, env({ ADMIN_PATH: ADMIN, TEAM_LIST: kv })));
    expect(status).toBe(200);
    expect(body).toContain("<dt>opr:2026</dt><dd>read failed</dd>");
    expect(body.match(/read failed/g)).toHaveLength(1);
    expect(body).toContain("<dt>Pages done</dt><dd>80 of 120</dd>");
    expect(body).not.toContain("kv down");
  });

  it("shows the walks' progress, estimates and last-run numbers", async () => {
    const { body } = await send(`/api/${ADMIN}`, env({ ADMIN_PATH: ADMIN, TEAM_LIST: populated() }));
    const [teamList, opr] = body.split("<h2>OPR ranks</h2>");
    for (const row of ["<dt>teams:2026:walk</dt><dd>stored</dd>", "<dt>teams:2026</dt><dd>no data</dd>",
      "<dt>Pages done</dt><dd>80 of 120</dd>", "<dt>Teams collected</dt><dd>1600</dd>",
      "<dt>Teams in list</dt><dd>—</dd>", "<dt>Next refresh</dt><dd>2026-12-19T10:20:00Z</dd>",
      "<dt>Estimated time to finish</dt><dd>1 run (about 10 min)</dd>", "<dt>Last error</dt><dd>none</dd>",
      "<dt>Last run</dt><dd>2026-12-19T10:05:00Z</dd>", "<dt>Run time</dt><dd>10000 ms</dd>",
      "<dt>Subrequests</dt><dd>40 of 50</dd>", "<dt>FTC calls</dt><dd>40</dd>", "<dt>Pages fetched</dt><dd>40</dd>",
      "<dt>KV writes</dt><dd>1</dd>"]) {
      expect(teamList).toContain(row);
    }
    expect(teamList).toContain('admin-status">walking<');
    const season2026 = opr.split("Season 2025")[0];
    expect(season2026).toContain('admin-status">walking<');
    for (const row of ["<dt>Events final</dt><dd>1</dd>", "<dt>Events fetched</dt><dd>2</dd>",
      "<dt>Events listed</dt><dd>4</dd>", "<dt>Due events left</dt><dd>2</dd>", "<dt>Teams ranked</dt><dd>3</dd>",
      "<dt>Event list loaded</dt><dd>2026-12-19T10:05:00Z</dd>", "<dt>Ranks updated</dt><dd>2026-12-19T10:05:10Z</dd>",
      "<dt>Next refresh</dt><dd>2026-12-19T10:20:00Z</dd>",
      "<dt>Estimated time to finish</dt><dd>1 run (about 10 min)</dd>",
      "<dt>Last error</dt><dd>2026-12-19T09:15:00Z (status 429)</dd>", "<dt>Subrequests</dt><dd>50 of 50</dd>",
      "<dt>FTC calls</dt><dd>11</dd>", "<dt>429s</dt><dd>1</dd>", "<dt>Other FTC errors</dt><dd>2</dd>",
      "<dt>Events fetched (last run)</dt><dd>10</dd>", "<dt>KV writes</dt><dd>2</dd>"]) {
      expect(season2026).toContain(row);
    }
  });

  it("escapes every stored value", async () => {
    const kv = new FakeKV({ "teams:2026:walk": JSON.stringify({ startedAt: 1, nextPage: "<img src=x onerror=1>",
      pageTotal: null, teams: [], lastRun: run({ status: "<img src=x onerror=1>", pages: "\"'&" }) }) });
    const { body } = await send(`/api/${ADMIN}`, env({ ADMIN_PATH: ADMIN, TEAM_LIST: kv }));
    expect(body).toContain("&lt;img src=x onerror=1&gt;");
    expect(body).toContain("&quot;&#39;&amp;");
    expect(body).not.toContain("<img");
  });
});

describe("event route watch links", () => {
  const KEY = "SECRET_YT_KEY";
  const ID = "abcDEF123_-";
  const EVENT_YT = { ...EVENT_PAST, timezone: "America/Detroit", liveStreamUrl: `https://www.youtube.com/watch?v=${ID}` };
  // the first match starts 09:05:30.7 Detroit time on 2026-11-01, which is EST (UTC-5): 14:05:30.7Z
  const TIMED = MATCHES.map((m, i) => ({ ...m, actualStartTime: i === 0 ? "2026-11-01T09:05:30.7" : null }));
  const stream = (start, end = "2026-11-01T22:00:00Z") => ({ items: [{ id: ID,
    liveStreamingDetails: { actualStartTime: start, ...(end ? { actualEndTime: end } : {}) } }] });

  /** The FTC API from fakeApi, plus YouTube answered by youtube(url); returns the fetch mock. */
  function serve(youtube, fake = fakeApi({ events: [EVENT_YT], matches: TIMED })) {
    const ftc = serveUpstream(fake);
    const fetch = vi.fn(async (url, init) => (String(url).startsWith(YOUTUBE_VIDEOS) ? youtube(new URL(url))
      : ftc(url, init)));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  const ytCalls = (fetch) => fetch.mock.calls.map(([url]) => String(url)).filter((u) => u.includes("googleapis.com"));

  it("links the match at its start in the event timezone, less the 10 s lead-in", async () => {
    const fetch = serve(() => Response.json(stream("2026-11-01T14:00:00Z")));
    const { status, body } = await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }));
    expect(status).toBe(200);
    const e = JSON.parse(body);
    expect(e.matches[0]).toMatchObject({ name: "Qualification 1", watchUrl: `https://www.youtube.com/watch?v=${ID}&t=320s` });
    expect(e.matches.slice(1).map((m) => m.watchUrl)).toEqual([null, null, null, null]);
    expect(ytCalls(fetch)).toHaveLength(1);
  });

  it("the spec's 13:00Z stream start is an hour before 09:00 EST on 2026-11-01, so the offset is 3920 s", async () => {
    serve(() => Response.json(stream("2026-11-01T13:00:00Z")));
    const e = JSON.parse((await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }))).body);
    expect(e.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${ID}&t=3920s`);
  });

  it("no key: no YouTube fetch and every watchUrl null", async () => {
    const fetch = serve(() => { throw new Error("no YouTube call expected"); });
    const { status, body } = await get("/api/team/1/event/USMIQ1");
    expect(status).toBe(200);
    expect(JSON.parse(body).matches.map((m) => m.watchUrl)).toEqual([null, null, null, null, null]);
    expect(ytCalls(fetch)).toEqual([]);
  });

  for (const [label, youtube] of [
    ["500", () => new Response("boom", { status: 500 })],
    ["network throw", () => { throw new TypeError(`no route ${KEY}`); }],
  ]) {
    it(`a YouTube API error (${label}) gives null links and the route still returns 200 with its stats`, async () => {
      serve(youtube);
      const { status, body } = await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }));
      expect(status).toBe(200);
      const e = JSON.parse(body);
      expect(e).toMatchObject({ code: "USMIQ1", status: "completed", record: { wins: 3, losses: 1, ties: 1 }, rank: 2 });
      expect(typeof e.opr).toBe("number");
      expect(e.matches.map((m) => m.watchUrl)).toEqual([null, null, null, null, null]);
      expect(body).not.toContain(KEY);
    });
  }

  it("a still-live stream gives a link; the YouTube call adds at most 3 subrequests", async () => {
    const fetch = serve(() => Response.json(stream("2026-11-01T14:00:00Z", null)));
    const match = vi.spyOn(caches.default, "match");
    const put = vi.spyOn(caches.default, "put");
    const e = JSON.parse((await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }))).body);
    expect(e.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${ID}&t=320s`);
    expect([fetch.mock.calls.length, match.mock.calls.length, put.mock.calls.length]).toEqual([5, 5, 5]);
    expect(caches.default.puts.at(-1)[1].headers.get("X-Cache-Ttl")).toBe("900"); // LIVE_RECHECK
  });

  it("a redirecting stream link gives a watchUrl from the redirected ID, within 33 subrequests", async () => {
    const FIMAV = "https://fimav.us/live/2026/USMIMIQ2";
    const fake = fakeApi({ events: [{ ...EVENT_YT, liveStreamUrl: FIMAV }], matches: TIMED });
    const ftc = serveUpstream(fake);
    const fetch = vi.fn(async (url, init) => {
      if (String(url) === FIMAV) {
        return new Response("REDIRECTOR_BODY", { status: 302,
          headers: { Location: `https://www.youtube.com/watch?v=${ID}`, "X-Redirector": "REDIRECTOR_HEADER" } });
      }
      return String(url).startsWith(YOUTUBE_VIDEOS) ? Response.json(stream("2026-11-01T14:00:00Z")) : ftc(url, init);
    });
    vi.stubGlobal("fetch", fetch);
    const match = vi.spyOn(caches.default, "match");
    const put = vi.spyOn(caches.default, "put");
    const { status, body } = await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }));
    expect(status).toBe(200);
    const e = JSON.parse(body);
    expect(e.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${ID}&t=320s`);
    expect(e.videos).toEqual([FIMAV]);
    expect(body).not.toContain("REDIRECTOR_BODY");
    expect(body).not.toContain("REDIRECTOR_HEADER");
    expect(fetch.mock.calls.filter(([url]) => String(url).startsWith("https://www.youtube.com"))).toEqual([]);
    const counts = [fetch.mock.calls.length, match.mock.calls.length, put.mock.calls.length];
    expect(counts).toEqual([6, 6, 6]); // 4 FTC calls, the redirect hop and videos.list
    expect(counts.reduce((a, b) => a + b)).toBeLessThanOrEqual(33);
    expect(logLines()[0].ftc.map((c) => c.path)).toContain(`stream:${FIMAV}`);
  });

  it("worst case: STREAM_MAX_RESOLVE links that redirect STREAM_MAX_HOPS times each stay within 33 subrequests",
    async () => {
      const links = Array.from({ length: 5 }, (_, i) => `https://r${i}.example/live`);
      const ftc = serveUpstream(fakeApi({ events: [{ ...EVENT_YT, liveStreamUrl: undefined, webcasts: links }],
        matches: TIMED }));
      let n = 0;
      const fetch = vi.fn(async (url, init) => (String(url).startsWith(API_BASE) ? ftc(url, init)
        : new Response(null, { status: 302, headers: { Location: `https://hop.example/${++n}` } })));
      vi.stubGlobal("fetch", fetch);
      const match = vi.spyOn(caches.default, "match");
      const put = vi.spyOn(caches.default, "put");
      const { status, body } = await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }));
      expect(status).toBe(200);
      expect(JSON.parse(body).matches.map((m) => m.watchUrl)).toEqual([null, null, null, null, null]);
      expect(n).toBe(9); // 3 links, 3 hops each
      const total = fetch.mock.calls.length + match.mock.calls.length + put.mock.calls.length;
      expect(total).toBe(12 + 15);
      expect(total).toBeLessThanOrEqual(33);
    });

  describe("TOA match videos", () => {
    const TOA_KEY = "SECRET_TOA_KEY_123";
    const TOA_ID = "_T8k0-NZXe8";
    const EVENT_LIST = `${TOA_BASE}/event?season_key=2627`;
    const MATCH_LIST = `${TOA_BASE}/event/2627-FIM-Q1/matches`;
    const NUMBERED = [{ ...TIMED[0], matchNumber: 1 }, ...TIMED.slice(1)];
    const TOA_EVENTS = [{ event_key: "2627-FIM-Q1", season_key: "2627", first_event_code: "USMIQ1" }];
    const TOA_MATCHES = [{ match_key: "2627-FIM-Q1-Q001-1", tournament_level: 1, play_number: 1,
      video_url: `https://www.youtube.com/watch?v=${TOA_ID}&t=22927&end=23048`,
      participants: [{ station: 11, team_key: "1" }, { station: 12, team_key: "2" }, { station: 21, team_key: "3" },
        { station: 22, team_key: "4" }] }];

    /** FTC from fakeApi, YouTube from stream(), and TOA answered by toa(url); returns the fetch mock. */
    function serveToa(toa) {
      const ftc = serveUpstream(fakeApi({ events: [EVENT_YT], matches: NUMBERED }));
      const fetch = vi.fn(async (url, init) => {
        if (String(url).startsWith(TOA_BASE)) return toa(String(url), init);
        if (String(url).startsWith(YOUTUBE_VIDEOS)) return Response.json(stream("2026-11-01T14:00:00Z"));
        return ftc(url, init);
      });
      vi.stubGlobal("fetch", fetch);
      return fetch;
    }
    const toaCalls = (fetch) => fetch.mock.calls.map(([url]) => String(url)).filter((u) => u.startsWith(TOA_BASE));
    const answer = (url) => Response.json(url === EVENT_LIST ? TOA_EVENTS : TOA_MATCHES);

    it("with TOA_API_KEY, the watchUrl comes from TOA and the log holds the toa: calls without the key", async () => {
      const fetch = serveToa(answer);
      const { status, body } = await get("/api/team/1/event/USMIQ1",
        env({ YOUTUBE_API_KEY: KEY, TOA_API_KEY: TOA_KEY }));
      expect(status).toBe(200);
      const e = JSON.parse(body);
      expect(e.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${TOA_ID}&t=22927s`);
      expect(toaCalls(fetch)).toEqual([EVENT_LIST, MATCH_LIST]);
      expect(ytCalls(fetch)).toHaveLength(0); // the other played matches have no start time
      const [line] = logLines();
      expect(line.ftc.filter((c) => c.path.startsWith("toa:")).map((c) => [c.path, c.status])).toEqual([
        ["toa:event?season_key=2627", 200], ["toa:event/2627-FIM-Q1/matches", 200]]);
      const text = [JSON.stringify(line), ...console.warn.mock.calls.flat(), body,
        ...caches.default.puts.map(([req]) => req.url)].join("\n");
      expect(text).not.toContain(TOA_KEY);
      expect(fetch.mock.calls.find(([url]) => url === EVENT_LIST)[1].headers["X-TOA-Key"]).toBe(TOA_KEY);
    });

    it("without TOA_API_KEY there is no TOA fetch and the computed link stays", async () => {
      const fetch = serveToa(() => { throw new Error("no TOA call expected"); });
      const e = JSON.parse((await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }))).body);
      expect(e.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${ID}&t=320s`);
      expect(toaCalls(fetch)).toEqual([]);
    });

    it("a TOA 429 warns, and the route still answers 200 with the computed link", async () => {
      const fetch = serveToa(() => new Response(`rate limited ${TOA_KEY}`, { status: 429 }));
      const { status, body } = await get("/api/team/1/event/USMIQ1",
        env({ YOUTUBE_API_KEY: KEY, TOA_API_KEY: TOA_KEY }));
      expect(status).toBe(200);
      const e = JSON.parse(body);
      expect(e).toMatchObject({ record: { wins: 3, losses: 1, ties: 1 }, rank: 2 });
      expect(e.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${ID}&t=320s`);
      expect(toaCalls(fetch)).toEqual([EVENT_LIST]);
      expect(console.warn.mock.calls.map(([arg]) => JSON.parse(arg))).toEqual([
        { msg: "TOA API rate limited (429)", route: "/api/team/:n/event/:code", path: "toa:event?season_key=2627" }]);
      expect(caches.default.puts.some(([req]) => req.url.includes("/toa/"))).toBe(false);
      const text = [...console.log.mock.calls, ...console.warn.mock.calls].flat().join("\n") + body;
      expect(text).not.toContain(TOA_KEY);
    });

    it("a second request with both TOA entries cached makes no TOA fetch and logs hits", async () => {
      serveToa(answer);
      const e2 = env({ TOA_API_KEY: TOA_KEY });
      await get("/api/team/1/event/USMIQ1", e2);
      logLines();
      const fetch = serveToa(() => { throw new Error("no TOA call expected"); });
      const e = JSON.parse((await get("/api/team/1/event/USMIQ1", e2)).body);
      expect(e.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${TOA_ID}&t=22927s`);
      expect(toaCalls(fetch)).toEqual([]);
      expect(logLines()[0].ftc.filter((c) => c.path.startsWith("toa:")).map((c) => c.cache)).toEqual(["hit", "hit"]);
    });
  });

  describe("fimav.us pages", () => {
    const WF_URL = "https://fimav.us/live/2026/USMISECMPWF";
    const WF_EVENT = { ...EVENT_PAST, code: "USMISECMPWF", divisionCode: "USMISECMP", liveStreamUrl: null,
      name: "Michigan - FiM Championship SE - Woodie Flowers Division", timezone: "America/Detroit" };
    const DAY1 = "_T8k0-NZXe8";
    const ytItems = { items: [
      { id: DAY1, snippet: { title: "2026 MI FTC Michigan - FiM Championship SE - Woodie Flowers Division - Day 1" },
        liveStreamingDetails: { actualStartTime: "2026-11-01T14:00:00Z", actualEndTime: "2026-11-01T22:00:00Z" } }] };
    function serveWith(ev) {
      const ftc = serveUpstream(fakeApi({ events: [ev], matches: TIMED }));
      const fetch = vi.fn(async (url, init) => {
        if (String(url) === WF_URL) {
          return new Response(FIMAV_WF_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8",
            "Set-Cookie": "PAGE_COOKIE=1" } });
        }
        return String(url).startsWith(YOUTUBE_VIDEOS) ? Response.json(ytItems) : ftc(url, init);
      });
      vi.stubGlobal("fetch", fetch);
      return fetch;
    }

    it("a Michigan event with no stream URL links matches from its fimav.us page, within 33 subrequests", async () => {
      const fetch = serveWith(WF_EVENT);
      const match = vi.spyOn(caches.default, "match");
      const put = vi.spyOn(caches.default, "put");
      const { status, body } = await get("/api/team/1/event/USMISECMPWF", env({ YOUTUBE_API_KEY: KEY }));
      expect(status).toBe(200);
      const e = JSON.parse(body);
      expect(e.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${DAY1}&t=320s`);
      expect(e.videos).toEqual([]);
      expect(body).not.toContain("watch-button");
      expect(body).not.toContain("PAGE_COOKIE");
      const page = fetch.mock.calls.filter(([url]) => String(url) === WF_URL);
      expect(page).toHaveLength(1);
      expect(Object.keys(page[0][1].headers)).toEqual(["User-Agent"]);
      const counts = [fetch.mock.calls.length, match.mock.calls.length, put.mock.calls.length];
      expect(counts).toEqual([6, 6, 6]); // 4 FTC calls, the page and videos.list
      expect(counts.reduce((a, b) => a + b)).toBeLessThanOrEqual(33);
      const stored = caches.default.puts.find(([req]) => req.url.includes("/streams?url="));
      expect(await stored[1].json()).toEqual({ ids: ["WNXJXhVf5n0", DAY1, "KCJcjR78468"], page: true });
    });

    it("a non-Michigan event never fetches fimav.us", async () => {
      const fetch = serveWith({ ...WF_EVENT, code: "USOHCMP", stateprov: "OH" });
      const { status, body } = await get("/api/team/1/event/USOHCMP", env({ YOUTUBE_API_KEY: KEY }));
      expect(status).toBe(200);
      expect(JSON.parse(body).matches.map((m) => m.watchUrl)).toEqual([null, null, null, null, null]);
      expect(fetch.mock.calls.filter(([url]) => String(url).includes("fimav.us"))).toEqual([]);
    });
  });

  describe("stream records in KV", () => {
    const QUOTA = JSON.stringify({ error: { errors: [{ reason: "quotaExceeded" }] } });
    const LINK = `https://www.youtube.com/watch?v=${ID}&t=320s`;
    const warnings = () => console.warn.mock.calls.map(([arg]) => JSON.parse(arg));

    it("a quotaExceeded 403 warns once, returns 200, and only a video already in KV keeps its link", async () => {
      serve(() => new Response(QUOTA, { status: 403 }));
      const { status, body } = await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY, TEAM_LIST: new FakeKV() }));
      expect(status).toBe(200);
      expect(JSON.parse(body).matches[0].watchUrl).toBeNull();
      expect(warnings()).toEqual([{ msg: "YouTube quota exceeded (403)", route: "/api/team/:n/event/:code",
        path: `youtube/v3/videos?part=snippet%2CliveStreamingDetails%2CcontentDetails&id=${ID}` }]);
      expect(logLines()[0].ftc.find((c) => c.path.startsWith("youtube/"))).toMatchObject({ status: 403,
        reason: "quotaExceeded" });
      console.warn.mockClear();
      const kv = new FakeKV({ [`yt:${ID}`]: JSON.stringify({ start: "2026-11-01T14:00:00Z", end: null, title: null,
        duration: null }) });
      const known = await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY, TEAM_LIST: kv }));
      expect(known.status).toBe(200);
      expect(JSON.parse(known.body).matches[0].watchUrl).toBe(LINK);
      expect(warnings().map((w) => w.msg)).toEqual(["YouTube quota exceeded (403)"]);
      expect(kv.writes).toEqual([]);
    });

    it("a 403 with another reason writes no quota warning", async () => {
      serve(() => new Response(JSON.stringify({ error: { errors: [{ reason: "forbidden" }] } }), { status: 403 }));
      const { status } = await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY, TEAM_LIST: new FakeKV() }));
      expect(status).toBe(200);
      expect(console.warn).not.toHaveBeenCalled();
    });

    it("an ended video in KV links its matches with no YouTube call", async () => {
      const fetch = serve(() => { throw new Error("no YouTube call expected"); });
      const kv = new FakeKV({ [`yt:${ID}`]: JSON.stringify({ start: "2026-11-01T14:00:00Z", end: "2026-11-01T22:00:00Z",
        title: null, duration: null }) });
      const { body } = await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY, TEAM_LIST: kv }));
      expect(JSON.parse(body).matches[0].watchUrl).toBe(LINK);
      expect(ytCalls(fetch)).toEqual([]);
    });

    it("a first-seen stream is written to TEAM_LIST under yt:<id>", async () => {
      serve(() => Response.json(stream("2026-11-01T14:00:00Z")));
      const kv = new FakeKV();
      await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY, TEAM_LIST: kv }));
      expect(kv.writes).toEqual([["put", `yt:${ID}`, JSON.stringify({ start: "2026-11-01T14:00:00Z",
        end: "2026-11-01T22:00:00Z", title: null, duration: null })]]);
    });

    it("a TEAM_LIST whose get throws, or no TEAM_LIST, still gives links from the YouTube call", async () => {
      for (const overrides of [{ TEAM_LIST: { get: async () => { throw new Error("KV down"); } } }, {}]) {
        caches.default.store.clear();
        serve(() => Response.json(stream("2026-11-01T14:00:00Z")));
        const { status, body } = await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY, ...overrides }));
        expect(status).toBe(200);
        expect(JSON.parse(body).matches[0].watchUrl).toBe(LINK);
      }
    });

    it("a 429 warning names its upstream: YouTube, a stream link or the FTC API", async () => {
      serve(() => new Response("", { status: 429 }), fakeApi({ events: [EVENT_YT], matches: TIMED,
        rankingsError: new ApiError(429, "slow down") }));
      await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }));
      const LINK_429 = "https://r0.example/live";
      const ftc = serveUpstream(fakeApi({ events: [{ ...EVENT_YT, liveStreamUrl: LINK_429 }], matches: TIMED }));
      vi.stubGlobal("fetch", vi.fn(async (url, init) => (String(url) === LINK_429 ? new Response("", { status: 429 })
        : ftc(url, init))));
      caches.default.store.clear();
      await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }));
      expect(warnings().map(({ msg, path }) => [msg, path.split("?")[0]])).toEqual([
        ["FTC API rate limited (429)", "2026/rankings/USMIQ1"],
        ["YouTube API rate limited (429)", "youtube/v3/videos"],
        ["Stream link rate limited (429)", `stream:${LINK_429}`],
      ]);
    });

    it("the key appears in no KV key or value, cache key or logged line", async () => {
      serve(() => Response.json(stream("2026-11-01T14:00:00Z", null)));
      const kv = new FakeKV();
      await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY, TEAM_LIST: kv }));
      serve(() => new Response(QUOTA, { status: 403 }));
      caches.default.store.clear();
      await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY, TEAM_LIST: kv }));
      expect(kv.writes).toHaveLength(1);
      expect(console.warn).toHaveBeenCalledTimes(1);
      const logged = [...console.log.mock.calls, ...console.warn.mock.calls].flat();
      for (const text of [...kv.writes.flat(), ...caches.default.puts.map(([req]) => req.url), ...logged]) {
        expect(text).not.toContain(KEY);
      }
    });
  });

  it("the key never appears in the response, the logged calls, the cache keys or any console output", async () => {
    serve(() => Response.json(stream("2026-11-01T14:00:00Z")));
    const { body } = await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }));
    expect(JSON.parse(body).matches[0].watchUrl).not.toBeNull();
    const [line] = logLines();
    expect(line.ftc.map((c) => c.path))
      .toContain(`youtube/v3/videos?part=snippet%2CliveStreamingDetails%2CcontentDetails&id=${ID}`);
    serve(() => new Response(`denied ${KEY}`, { status: 403 }));
    caches.default.store.clear();
    await get("/api/team/1/event/USMIQ1", env({ YOUTUBE_API_KEY: KEY }));
    const logged = [...console.log.mock.calls, ...console.warn.mock.calls].flat().join("\n");
    for (const text of [body, JSON.stringify(line), logged, ...caches.default.puts.map(([req]) => req.url)]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain("key=");
    }
  });
});
