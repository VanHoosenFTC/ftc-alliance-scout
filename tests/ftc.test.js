import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_BASE, ApiError, LIVE_RECHECK, MAX_OUTBOUND, STREAM_MAX_HOPS, STREAM_PAGE_MAX_BYTES, STREAM_PAGE_MAX_IDS, STREAM_TIMEOUT_MS,
  SUPPORTED_SEASONS, YOUTUBE_MAX_IDS, YOUTUBE_VIDEOS, buildUrl, config, createClient, pageYoutubeIds,
} from "../src/ftc.js";
import { FIMAV_CMP_PAGE, FIMAV_WF_PAGE, FakeKV } from "./fixtures.js";

const ENV = { FTC_API_USERNAME: "user", FTC_API_TOKEN: "key", FTC_SEASON: "2026", CACHE_TTL: "120" };

function respond(...responses) {
  const fetch = vi.fn(async () => responses.shift());
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function apiError(promise) {
  const err = await promise.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(ApiError);
  return err;
}

describe("config", () => {
  it("defaults season and cache TTL and parses them as integers", () => {
    expect(config({})).toEqual({ username: "", token: "", season: 2026, seasons: [2026, 2025, 2024], cacheTtl: 120,
      cacheTtlFinal: 86400, configured: false, youtubeKey: "" });
    expect(config({ ...ENV, FTC_SEASON: "2025", CACHE_TTL: "0", CACHE_TTL_FINAL: "600" }))
      .toMatchObject({ season: 2025, seasons: [2026, 2025, 2024], cacheTtl: 0, cacheTtlFinal: 600, configured: true });
    expect(config({ FTC_API_USERNAME: "user", FTC_API_TOKEN: "" }).configured).toBe(false);
  });

  it("adds the configured season to the supported seasons, newest first", () => {
    expect(SUPPORTED_SEASONS).toEqual([2026, 2025, 2024]);
    expect(config({ FTC_SEASON: "2027" }).seasons).toEqual([2027, 2026, 2025, 2024]);
    expect(config({ FTC_SEASON: "2020" }).seasons).toEqual([2026, 2025, 2024, 2020]);
  });
});

describe("ftcGet", () => {
  afterEach(() => vi.restoreAllMocks());

  it("requires credentials", async () => {
    const err = await apiError(createClient({ FTC_API_USERNAME: "", FTC_API_TOKEN: "" })("2026/teams"));
    expect(err.status).toBe(503);
    expect(err.message).toContain("FTC_API_USERNAME");
    expect(err.message).toContain("FTC_API_TOKEN");
    expect(err.message).toContain(".dev.vars");
  });

  it("sends basic auth, builds query and caches", async () => {
    const fetch = respond(Response.json({ teams: [1] }));
    const ftcGet = createClient(ENV);
    const first = await ftcGet("/2026/teams", { teamNumber: 25819, page: null });
    const second = await ftcGet("/2026/teams", { teamNumber: 25819, page: null });
    expect(first).toEqual({ teams: [1] });
    expect(second).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`${API_BASE}/2026/teams?teamNumber=25819`);
    expect(init.headers).toEqual({
      Authorization: "Basic dXNlcjprZXk=", // user:key
      Accept: "application/json",
      "User-Agent": "ftc-alliance-scout",
    });
  });

  it("builds a URL without a query when every param is null", () => {
    expect(buildUrl("2026/events")).toBe(`${API_BASE}/2026/events`);
    expect(buildUrl("//2026/events", { page: null, x: undefined })).toBe(`${API_BASE}/2026/events`);
  });

  it("expired cache refetches", async () => {
    respond(Response.json({ n: 1 }), Response.json({ n: 2 }));
    const ftcGet = createClient({ ...ENV, CACHE_TTL: "0" });
    expect((await ftcGet("2026/events")).n).toBe(1);
    expect((await ftcGet("2026/events")).n).toBe(2);
  });

  it("empty body is empty dict", async () => {
    respond(new Response("  "));
    expect(await createClient(ENV)("2026/events")).toEqual({});
  });

  it("401 names credentials", async () => {
    respond(new Response("details here", { status: 401 }));
    const err = await apiError(createClient(ENV)("2026/events"));
    expect(err.status).toBe(401);
    expect(err.message).toContain("credentials");
  });

  it("other http error passes status and detail", async () => {
    respond(new Response(`details here${"x".repeat(400)}`, { status: 500 }));
    const err = await apiError(createClient(ENV)("2026/events"));
    expect(err.status).toBe(500);
    expect(err.message).toContain("details here");
    expect(err.message).toBe(`FTC API error 500: details here${"x".repeat(288)}`);
  });

  it("network error is 502", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("no route"); }));
    const err = await apiError(createClient(ENV)("2026/events"));
    expect(err.status).toBe(502);
    expect(err.message).toBe("Could not reach FTC API: no route");
  });

  it("error responses are not cached", async () => {
    const fetch = respond(new Response("down", { status: 503 }), Response.json({ ok: true }));
    const ftcGet = createClient(ENV);
    await apiError(ftcGet("2026/events"));
    expect(await ftcGet("2026/events")).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(caches.default.puts).toHaveLength(1);
  });

  for (const [label, failure] of [
    ["404", () => new Response("missing", { status: 404 })],
    ["429", () => new Response("slow down", { status: 429 })],
    ["500", () => new Response("boom", { status: 500 })],
    ["network error", () => { throw new TypeError("no route"); }],
  ]) {
    it(`${label} writes nothing to the cache and the next call fetches again`, async () => {
      const fetch = vi.fn(async () => failure());
      vi.stubGlobal("fetch", fetch);
      const ftcGet = createClient(ENV, { waitUntil: vi.fn() });
      await apiError(ftcGet("2026/events", undefined, { final: true }));
      await apiError(ftcGet("2026/events", undefined, { final: true }));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(caches.default.puts).toEqual([]);
    });
  }
});

describe("call records", () => {
  afterEach(() => vi.restoreAllMocks());

  it("records a miss with the FTC status, then a hit with status null", async () => {
    respond(Response.json({ teams: [] }));
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(1000).mockReturnValueOnce(1000)
      .mockReturnValueOnce(1007).mockReturnValue(2000);
    const calls = [];
    const ftcGet = createClient(ENV, undefined, calls);
    await ftcGet("2026/teams", { teamNumber: 1 });
    await ftcGet("2026/teams", { teamNumber: 1 });
    expect(clock).toHaveBeenCalled();
    expect(calls).toEqual([
      { path: "2026/teams?teamNumber=1", cache: "miss", status: 200, ms: 7 },
      { path: "2026/teams?teamNumber=1", cache: "hit", status: null, ms: 0 },
    ]);
  });

  it("records error statuses, null for a network failure, and nothing without credentials", async () => {
    respond(new Response("slow down", { status: 429 }), new Response("no", { status: 401 }));
    const calls = [];
    const ftcGet = createClient(ENV, undefined, calls);
    await apiError(ftcGet("2026/rankings/X"));
    await apiError(ftcGet("2026/events"));
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("no route"); }));
    await apiError(ftcGet("2026/matches/X"));
    expect(calls.map(({ path, cache, status }) => [path, cache, status])).toEqual([
      ["2026/rankings/X", "miss", 429],
      ["2026/events", "miss", 401],
      ["2026/matches/X", "miss", null],
    ]);
    for (const c of calls) expect(typeof c.ms).toBe("number");

    const none = [];
    await apiError(createClient({}, undefined, none)("2026/events"));
    expect(none).toEqual([]);
  });

  it("works without a collector", async () => {
    respond(Response.json({ n: 1 }));
    expect(await createClient(ENV)("2026/events")).toEqual({ n: 1 });
  });
});

describe("Cache API", () => {
  afterEach(() => vi.restoreAllMocks());

  it("serves a hit below CACHE_TTL and refetches once it expires", async () => {
    const fetch = respond(Response.json({ n: 1 }), Response.json({ n: 2 }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const ftcGet = createClient(ENV);
    expect((await ftcGet("2026/events")).n).toBe(1);
    clock.mockReturnValue(1_000_000 + 119_999);
    expect((await ftcGet("2026/events")).n).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(1_000_000 + 120_000);
    expect((await ftcGet("2026/events")).n).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("stores only the JSON body, a timestamp, max-age and its TTL, with no credentials", async () => {
    respond(Response.json({ teams: [{ teamNumber: 1 }] }));
    vi.spyOn(Date, "now").mockReturnValue(1234);
    await createClient({ ...ENV, FTC_API_USERNAME: "scout-user", FTC_API_TOKEN: "sekret-token" })(
      "2026/teams", { teamNumber: 1 });
    const [[key, stored]] = caches.default.puts;
    expect(key.method).toBe("GET");
    expect(key.url).toBe(`${API_BASE}/2026/teams?teamNumber=1`);
    expect([...key.headers]).toEqual([]);
    expect(Object.fromEntries(stored.headers)).toEqual({
      "cache-control": "max-age=120",
      "content-type": "application/json",
      "x-cache-ttl": "120",
      "x-cached-at": "1234",
    });
    const body = await stored.text();
    expect(JSON.parse(body)).toEqual({ teams: [{ teamNumber: 1 }] });
    const auth = btoa("scout-user:sekret-token");
    for (const text of [key.url, body, JSON.stringify([...stored.headers])]) {
      expect(text).not.toContain("scout-user");
      expect(text).not.toContain("sekret-token");
      expect(text).not.toContain(auth);
    }
  });

  it("final stores with CACHE_TTL_FINAL and is served past CACHE_TTL until CACHE_TTL_FINAL", async () => {
    const fetch = respond(Response.json({ n: 1 }), Response.json({ n: 2 }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const ftcGet = createClient(ENV);
    expect((await ftcGet("2026/matches/X", undefined, { final: true })).n).toBe(1);
    const [[, stored]] = caches.default.puts;
    expect(stored.headers.get("Cache-Control")).toBe("max-age=86400");
    expect(stored.headers.get("X-Cache-Ttl")).toBe("86400");
    clock.mockReturnValue(1_000_000 + 120_001);
    expect((await ftcGet("2026/matches/X", undefined, { final: true })).n).toBe(1);
    expect((await ftcGet("2026/matches/X")).n).toBe(1); // the entry's own TTL decides
    expect(fetch).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(1_000_000 + 86_400_000);
    expect((await ftcGet("2026/matches/X", undefined, { final: true })).n).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("a short-TTL entry is refetched after CACHE_TTL even when the call asks for final", async () => {
    const fetch = respond(Response.json({ n: 1 }), Response.json({ n: 2 }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const ftcGet = createClient(ENV);
    expect((await ftcGet("2026/matches/X", undefined, { final: false })).n).toBe(1);
    clock.mockReturnValue(1_000_000 + 120_000);
    expect((await ftcGet("2026/matches/X", undefined, { final: true })).n).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(caches.default.puts.map(([, r]) => r.headers.get("X-Cache-Ttl"))).toEqual(["120", "86400"]);
  });

  it("an entry without a valid X-Cache-Ttl is stale", async () => {
    const fetch = respond(Response.json({ n: 2 }), Response.json({ n: 3 }));
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const url = `${API_BASE}/2026/events`;
    const old = { "X-Cached-At": "1000000", "Cache-Control": "max-age=120" };
    await caches.default.put(new Request(url), Response.json({ n: 1 }, { headers: old }));
    const ftcGet = createClient(ENV);
    expect((await ftcGet("2026/events")).n).toBe(2);
    await caches.default.put(new Request(url),
      Response.json({ n: 1 }, { headers: { ...old, "X-Cache-Ttl": "soon" } }));
    expect((await ftcGet("2026/events")).n).toBe(3);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("cache: false skips both cache.match and cache.put, so every call fetches", async () => {
    const fetch = respond(Response.json({ n: 1 }), Response.json({ n: 2 }), Response.json({ n: 3 }));
    const match = vi.spyOn(caches.default, "match");
    const put = vi.spyOn(caches.default, "put");
    const calls = [];
    const ftcGet = createClient(ENV, { waitUntil: vi.fn() }, calls);
    expect((await ftcGet("2026/teams", { page: 1 }, { cache: false })).n).toBe(1);
    expect((await ftcGet("2026/teams", { page: 1 }, { cache: false })).n).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(match).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(calls.map((c) => [c.path, c.status])).toEqual([["2026/teams?page=1", 200], ["2026/teams?page=1", 200]]);
    expect((await ftcGet("2026/teams", { page: 1 }, { cache: true })).n).toBe(3); // absent or other: cached
    expect(match).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("hands the cache write to ctx.waitUntil when there is a ctx", async () => {
    respond(Response.json({ n: 1 }));
    const pending = [];
    const ctx = { waitUntil: vi.fn((p) => pending.push(p)) };
    await createClient(ENV, ctx)("2026/events");
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(pending);
    expect(caches.default.puts).toHaveLength(1);
  });
});

describe("subrequest budget", () => {
  afterEach(() => vi.restoreAllMocks());

  /** Count fetch, cache.match and cache.put calls; fetch answers every URL with { url }. */
  function counted() {
    const fetch = vi.fn(async (url) => Response.json({ url }));
    vi.stubGlobal("fetch", fetch);
    const match = vi.spyOn(caches.default, "match");
    const put = vi.spyOn(caches.default, "put");
    return () => fetch.mock.calls.length + match.mock.calls.length + put.mock.calls.length;
  }

  it("concurrent cached misses never take one client over 50 subrequests", async () => {
    const total = counted();
    const ftcGet = createClient(ENV, { waitUntil: vi.fn() });
    const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => ftcGet(`2026/matches/E${i}`)));
    expect(total()).toBeLessThanOrEqual(MAX_OUTBOUND);
    expect(total()).toBe(50); // 16 cached misses (48), then 2 cache-skipping fetches
    expect(ftcGet.remaining()).toBe(0);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(18);
    for (const r of results.filter((x) => x.status === "rejected")) expect(r.reason.status).toBe(503);
  });

  it("remaining() starts at 50, gives back 2 on a hit and 0 on a miss", async () => {
    counted();
    const ftcGet = createClient(ENV);
    expect(ftcGet.remaining()).toBe(50);
    await ftcGet("2026/events");
    expect(ftcGet.remaining()).toBe(47); // match, fetch, put
    await ftcGet("2026/events");
    expect(ftcGet.remaining()).toBe(46); // match only
    await ftcGet("2026/teams", { page: 1 }, { cache: false });
    expect(ftcGet.remaining()).toBe(45); // fetch only
  });

  it("a failed upstream fetch gives back the put it never made", async () => {
    respond(new Response("boom", { status: 500 }));
    const ftcGet = createClient(ENV);
    await apiError(ftcGet("2026/events"));
    expect(ftcGet.remaining()).toBe(48);
    expect(caches.default.puts).toEqual([]);
  });

  it("with fewer than 3 left a cached call only fetches, and logs a miss", async () => {
    const total = counted();
    const calls = [];
    const ftcGet = createClient(ENV, undefined, calls);
    for (let i = 0; i < 48; i++) await ftcGet("2026/teams", { page: i }, { cache: false });
    expect(ftcGet.remaining()).toBe(2);
    const match = vi.spyOn(caches.default, "match");
    const put = vi.spyOn(caches.default, "put");
    expect(await ftcGet("2026/events", undefined, { final: true })).toEqual({ url: `${API_BASE}/2026/events` });
    expect(match).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(calls.at(-1)).toMatchObject({ path: "2026/events", cache: "miss", status: 200 });
    expect(ftcGet.remaining()).toBe(1);
    expect(total()).toBe(49);
  });

  it("with 0 left a call throws a 503 ApiError and makes no subrequest or log entry", async () => {
    const total = counted();
    const calls = [];
    const ftcGet = createClient(ENV, undefined, calls);
    for (let i = 0; i < 50; i++) await ftcGet("2026/teams", { page: i }, { cache: false });
    expect(ftcGet.remaining()).toBe(0);
    for (const opts of [{}, { cache: false }]) {
      const err = await apiError(ftcGet("2026/events", undefined, opts));
      expect(err.status).toBe(503);
      expect(err.message).toContain("budget of 50 subrequests");
    }
    expect(total()).toBe(50);
    expect(calls).toHaveLength(50);
  });

  it("budgets are per client", async () => {
    counted();
    const a = createClient(ENV);
    await a("2026/events");
    expect(a.remaining()).toBe(47);
    expect(createClient(ENV).remaining()).toBe(50);
  });
});

describe("YouTube videos call", () => {
  const KEY = "SECRET_YT_KEY";
  const YT = { ...ENV, YOUTUBE_API_KEY: KEY, CACHE_TTL_FINAL: "86400" };
  const ENDED = { id: "abcDEF123_-", liveStreamingDetails: {
    actualStartTime: "2026-11-01T13:00:00Z", actualEndTime: "2026-11-01T22:00:00Z" } };
  const LIVE = { id: "zyxWVU98765", liveStreamingDetails: { actualStartTime: "2026-11-01T13:00:00Z" } };
  const keyUrl = (ids) =>
    `${YOUTUBE_VIDEOS}?part=snippet%2CliveStreamingDetails%2CcontentDetails&id=${ids.map(encodeURIComponent).join("%2C")}`;
  const ttlOf = (i = 0) => caches.default.puts[i][1].headers.get("X-Cache-Ttl");

  afterEach(() => vi.restoreAllMocks());

  it("no key: no fetch, no cache call and null", async () => {
    const fetch = respond();
    const match = vi.spyOn(caches.default, "match");
    const calls = [];
    const client = createClient(ENV, undefined, calls);
    expect(await client.videos([ENDED.id])).toBeNull();
    expect(await createClient(YT).videos([])).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(match).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(client.remaining()).toBe(MAX_OUTBOUND);
  });

  it("makes one GET with part (snippet included), the comma-joined IDs and the key, and returns the items", async () => {
    const fetch = respond(Response.json({ items: [ENDED, LIVE] }));
    const ids = [ENDED.id, LIVE.id];
    expect(await createClient(YT).videos(ids)).toEqual([ENDED, LIVE]);
    expect(fetch).toHaveBeenCalledTimes(1);
    const url = new URL(fetch.mock.calls[0][0]);
    expect(`${url.origin}${url.pathname}`).toBe(YOUTUBE_VIDEOS);
    expect(Object.fromEntries(url.searchParams)).toEqual({ part: "snippet,liveStreamingDetails,contentDetails", id: ids.join(","),
      key: KEY });
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty("Authorization");
  });

  it("sends at most 50 IDs", async () => {
    const fetch = respond(Response.json({ items: [] }));
    const ids = Array.from({ length: 60 }, (_, i) => `video${String(i).padStart(6, "0")}`);
    expect(await createClient(YT).videos(ids)).toEqual([]);
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("id").split(",")).toEqual(ids.slice(0, YOUTUBE_MAX_IDS));
  });

  it("caching: the cache key and calls path have no key=; CACHE_TTL_FINAL when every stream has ended", async () => {
    const fetch = respond(Response.json({ items: [ENDED] }));
    const calls = [];
    const client = createClient(YT, undefined, calls);
    await client.videos([ENDED.id]);
    expect(caches.default.puts.map(([req]) => req.url)).toEqual([keyUrl([ENDED.id])]);
    expect(ttlOf()).toBe("86400");
    expect(calls).toEqual([{ path: `youtube/v3/videos?part=snippet%2CliveStreamingDetails%2CcontentDetails&id=${ENDED.id}`,
      cache: "miss", status: 200, ms: expect.any(Number) }]);
    expect(client.remaining()).toBe(MAX_OUTBOUND - 3);
    // a second request is a cache hit: no fetch, 1 subrequest
    const again = [];
    const second = createClient(YT, undefined, again);
    expect(await second.videos([ENDED.id])).toEqual([ENDED]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(again[0].cache).toBe("hit");
    expect(second.remaining()).toBe(MAX_OUTBOUND - 1);
    for (const text of [...calls, ...again].map((c) => c.path).concat(caches.default.puts.map(([req]) => req.url))) {
      expect(text).not.toContain("key=");
      expect(text).not.toContain(KEY);
    }
  });

  it("a still-live stream is cached for LIVE_RECHECK; unstarted streams, or no items at all, for CACHE_TTL", async () => {
    const UNSTARTED = { id: "notYetLive1", liveStreamingDetails: { scheduledStartTime: "2026-11-01T13:00:00Z" } };
    respond(Response.json({ items: [ENDED, LIVE] }), Response.json({}), Response.json({ items: [UNSTARTED] }));
    const client = createClient(YT);
    expect(await client.videos([ENDED.id, LIVE.id])).toEqual([ENDED, LIVE]);
    expect(ttlOf(0)).toBe(String(LIVE_RECHECK));
    expect(await client.videos(["nothing1234"])).toEqual([]);
    expect(ttlOf(1)).toBe("120");
    expect(await client.videos([UNSTARTED.id])).toEqual([UNSTARTED]);
    expect(ttlOf(2)).toBe("120");
  });

  for (const [label, failure] of [
    ["non-2xx", () => new Response(`quota for ${KEY}`, { status: 403 })],
    ["500", () => new Response("boom", { status: 500 })],
    ["network throw", () => { throw new TypeError(`no route to ${KEY}`); }],
    ["unparseable body", () => new Response("<html>")],
  ]) {
    it(`a YouTube API error (${label}) gives null, caches nothing and never throws`, async () => {
      vi.stubGlobal("fetch", vi.fn(async () => failure()));
      const calls = [];
      const client = createClient(YT, undefined, calls);
      expect(await client.videos([ENDED.id])).toBeNull();
      expect(caches.default.puts).toEqual([]);
      expect(client.remaining()).toBe(MAX_OUTBOUND - 2); // match and fetch, no put
      expect(JSON.stringify(calls)).not.toContain(KEY);
    });
  }

  it("a budget too short for the call: no fetch and null; it shares remaining() with ftcGet", async () => {
    const fetch = vi.fn(async () => Response.json({ items: [] }));
    vi.stubGlobal("fetch", fetch);
    const client = createClient(YT);
    for (let i = 0; i < 48; i++) await client(`2026/events/${i}`, undefined, { cache: false });
    expect(client.remaining()).toBe(2);
    expect(await client.videos([ENDED.id])).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(48);
    expect(client.remaining()).toBe(2);
  });

  it("works without FTC credentials", async () => {
    respond(Response.json({ items: [LIVE] }));
    expect(await createClient({ YOUTUBE_API_KEY: KEY }).videos([LIVE.id])).toEqual([LIVE]);
  });
});

describe("YouTube stream records in KV", () => {
  const KEY = "SECRET_YT_KEY";
  const A = "aaaaaaaaaaa";
  const B = "bbbbbbbbbbb";
  const C = "ccccccccccc";
  const START = "2026-11-01T13:00:00Z";
  const END = "2026-11-01T22:00:00Z";
  const live = (id, extra = {}) => ({ id, snippet: { title: `Stream ${id}` }, contentDetails: { duration: "P0D" },
    liveStreamingDetails: { actualStartTime: START, ...extra } });
  const ended = (id) => live(id, { actualEndTime: END });
  const record = (r) => JSON.stringify({ start: START, end: null, title: null, duration: null, ...r });
  const yt = (kv, extra = {}) => ({ YOUTUBE_API_KEY: KEY, TEAM_LIST: kv, ...extra });
  const puts = (kv) => kv.writes.filter(([op]) => op === "put");

  afterEach(() => vi.restoreAllMocks());

  it("LIVE_RECHECK is 15 minutes", () => {
    expect(LIVE_RECHECK).toBe(900);
  });

  it("a final record gives its item with no Cache API call, no YouTube call and no budget", async () => {
    const fetch = respond();
    const match = vi.spyOn(caches.default, "match");
    const kv = new FakeKV({ [`yt:${A}`]: record({ end: END, title: "Day 1", duration: "PT9H" }) });
    const calls = [];
    const client = createClient(yt(kv), undefined, calls);
    expect(await client.videos([A])).toEqual([{ id: A, snippet: { title: "Day 1" }, contentDetails: { duration: "PT9H" },
      liveStreamingDetails: { actualStartTime: START, actualEndTime: END } }]);
    expect(fetch).not.toHaveBeenCalled();
    expect(match).not.toHaveBeenCalled();
    expect(caches.default.puts).toEqual([]);
    expect(calls).toEqual([]);
    expect(kv.writes).toEqual([]);
    expect(client.remaining()).toBe(MAX_OUTBOUND);
  });

  it("a rebuilt item leaves out null title and duration", async () => {
    respond();
    const kv = new FakeKV({ [`yt:${A}`]: record({ end: END }) });
    expect(await createClient(yt(kv)).videos([A]))
      .toEqual([{ id: A, liveStreamingDetails: { actualStartTime: START, actualEndTime: END } }]);
  });

  it("a live video is written once at first sight, not on a re-check, once more at its end, then never fetched",
    async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      const fetch = respond(Response.json({ items: [live(A)] }), Response.json({ items: [live(A, { title: "x" })] }),
        Response.json({ items: [ended(A)] }));
      const kv = new FakeKV();
      expect(await createClient(yt(kv)).videos([A])).toEqual([live(A)]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(puts(kv)).toEqual([["put", `yt:${A}`, JSON.stringify({ start: START, end: null, title: `Stream ${A}`,
        duration: "P0D" })]]);
      // the per-location cache entry has expired: one fetch, nothing written
      now.mockReturnValue(1_000_000 + LIVE_RECHECK * 1000);
      await createClient(yt(kv)).videos([A]);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(puts(kv)).toHaveLength(1);
      // the stream has ended: one more write with its end
      now.mockReturnValue(1_000_000 + 2 * LIVE_RECHECK * 1000);
      expect(await createClient(yt(kv)).videos([A])).toEqual([ended(A)]);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(puts(kv)).toHaveLength(2);
      expect(JSON.parse(puts(kv)[1][2])).toEqual({ start: START, end: END, title: `Stream ${A}`, duration: "P0D" });
      // from now on the record answers, from any location
      caches.default.store.clear();
      expect(await createClient(yt(kv)).videos([A])).toEqual([ended(A)]);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(puts(kv)).toHaveLength(2);
    });

  it("a cache hit of a now-ended batch still writes the end of a record that has none", async () => {
    respond(Response.json({ items: [ended(A)] }));
    await createClient(yt(new FakeKV())).videos([A]);
    const kv = new FakeKV({ [`yt:${A}`]: record({}) });
    expect(await createClient(yt(kv)).videos([A])).toEqual([ended(A)]);
    expect(puts(kv).map(([, key, value]) => [key, JSON.parse(value).end])).toEqual([[`yt:${A}`, END]]);
  });

  it("a batch with a live item is cached for LIVE_RECHECK: no fetch at +899 s, one at +900 s", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(5_000_000);
    const fetch = respond(Response.json({ items: [live(A)] }), Response.json({ items: [live(A)] }));
    await createClient(yt(new FakeKV())).videos([A]);
    expect(caches.default.puts[0][1].headers.get("X-Cache-Ttl")).toBe("900");
    now.mockReturnValue(5_000_000 + 899_000);
    await createClient(yt(new FakeKV())).videos([A]);
    expect(fetch).toHaveBeenCalledTimes(1);
    now.mockReturnValue(5_000_000 + 900_000);
    await createClient(yt(new FakeKV())).videos([A]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("one batched call covers the unknown and live IDs, leaves out the final ones, and keeps ids order", async () => {
    const fetch = respond(Response.json({ items: [ended(C), live(A)] }));
    const kv = new FakeKV({ [`yt:${B}`]: record({ end: END }) });
    const items = await createClient(yt(kv)).videos([A, B, C]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("id")).toBe(`${A},${C}`);
    expect(items.map((item) => item.id)).toEqual([A, B, C]);
    expect(kv.reads).toEqual([`yt:${A}`, `yt:${B}`, `yt:${C}`]);
  });

  it("an item with no start time, or not asked for, is never written", async () => {
    const UNSTARTED = { id: A, liveStreamingDetails: { scheduledStartTime: START } };
    respond(Response.json({ items: [UNSTARTED, { id: A }, live(C)] }));
    const kv = new FakeKV();
    expect(await createClient(yt(kv)).videos([A])).toEqual([{ id: A }]);
    expect(kv.writes).toEqual([]);
  });

  it("writes go through ctx.waitUntil, and a failed write is swallowed", async () => {
    respond(Response.json({ items: [live(A)] }));
    const kv = new FakeKV();
    const pending = [];
    const ctx = { waitUntil: vi.fn((p) => pending.push(p)) };
    await createClient(yt(kv), ctx).videos([A]);
    await Promise.all(pending);
    expect(puts(kv).map(([, key]) => key)).toEqual([`yt:${A}`]);
    respond(Response.json({ items: [live(B)] }));
    const broken = { get: async () => null, put: () => { throw new Error("KV down"); } };
    expect(await createClient(yt(broken)).videos([B])).toEqual([live(B)]);
  });

  it("a read that throws, a missing binding or an invalid record counts as no record", async () => {
    const throwing = { get: async () => { throw new Error("KV down"); }, put: vi.fn() };
    respond(Response.json({ items: [live(A)] }));
    expect(await createClient(yt(throwing)).videos([A])).toEqual([live(A)]);
    caches.default.store.clear();
    respond(Response.json({ items: [live(A)] }));
    expect(await createClient({ YOUTUBE_API_KEY: KEY }).videos([A])).toEqual([live(A)]);
    for (const bad of ["\"text\"", JSON.stringify({ start: "not a date", end: END }), JSON.stringify({ end: END })]) {
      caches.default.store.clear();
      const fetch = respond(Response.json({ items: [live(A)] }));
      const kv = new FakeKV({ [`yt:${A}`]: bad });
      expect(await createClient(yt(kv)).videos([A])).toEqual([live(A)]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(puts(kv)).toHaveLength(1);
    }
  });

  it("a failed or skipped call returns the KV items, live ones included", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    const kv = new FakeKV({ [`yt:${A}`]: record({}), [`yt:${B}`]: record({ end: END }) });
    expect((await createClient(yt(kv)).videos([A, B, C])).map((item) => item.id)).toEqual([A, B]);
    const client = createClient(yt(kv, { FTC_API_USERNAME: "u", FTC_API_TOKEN: "t" }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    for (let i = 0; i < 48; i++) await client(`2026/events/${i}`, undefined, { cache: false });
    expect((await client.videos([A, C])).map((item) => item.id)).toEqual([A]);
    expect(client.remaining()).toBe(2);
  });

  it("a quotaExceeded 403 marks the calls entry; another 403 does not", async () => {
    const quota = JSON.stringify({ error: { errors: [{ reason: "quotaExceeded" }] } });
    respond(new Response(quota, { status: 403 }));
    const calls = [];
    expect(await createClient(yt(new FakeKV()), undefined, calls).videos([A])).toBeNull();
    expect(calls).toEqual([{ path: expect.stringMatching(/^youtube\//), cache: "miss", status: 403,
      reason: "quotaExceeded", ms: expect.any(Number) }]);
    for (const body of [JSON.stringify({ error: { errors: [{ reason: "forbidden" }] } }), "{}", "<html>"]) {
      respond(new Response(body, { status: 403 }));
      const other = [];
      await createClient(yt(new FakeKV()), undefined, other).videos([A]);
      expect(other[0]).not.toHaveProperty("reason");
    }
  });

  it("the key appears in no KV key or value, cache key or calls entry", async () => {
    respond(Response.json({ items: [live(A)] }), Response.json({ items: [ended(A)] }));
    const kv = new FakeKV();
    const calls = [];
    await createClient(yt(kv), undefined, calls).videos([A]);
    caches.default.store.clear();
    await createClient(yt(kv), undefined, calls).videos([A]);
    expect(puts(kv)).toHaveLength(2);
    for (const text of [...kv.writes.flat(), ...kv.store.keys(), ...kv.store.values(),
      ...caches.default.puts.map(([req]) => req.url), JSON.stringify(calls)]) {
      expect(text).not.toContain(KEY);
    }
  });
});

describe("stream link redirects", () => {
  const YT = { ...ENV, YOUTUBE_API_KEY: "SECRET_YT_KEY", CACHE_TTL_FINAL: "86400" };
  const FIMAV = "https://fimav.us/live/2026/USMIMIQ2";
  const ID = "JuY3LaTPy1g";
  const redirect = (location, status = 302) => new Response(null, { status, headers: { Location: location } });
  const streamKey = (url) => `https://ftc-alliance-scout.invalid/streams?url=${encodeURIComponent(url)}`;
  const stored = (i = 0) => caches.default.puts[i];

  afterEach(() => vi.restoreAllMocks());

  it("constants", () => {
    expect([STREAM_MAX_HOPS, STREAM_TIMEOUT_MS]).toEqual([3, 3000]);
  });

  it("the fimav.us 302 to YouTube resolves to its ID with one fetch, and YouTube is never fetched", async () => {
    const fetch = respond(redirect(`https://www.youtube.com/watch?v=${ID}`));
    const calls = [];
    const client = createClient(YT, undefined, calls);
    expect(await client.resolveStream(FIMAV)).toEqual([ID]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(FIMAV);
    expect(fetch.mock.calls.some(([url]) => String(url).includes("youtube.com"))).toBe(false);
    expect(calls).toEqual([{ path: `stream:${FIMAV}`, cache: "miss", status: 302, ms: expect.any(Number) }]);
    expect(client.remaining()).toBe(MAX_OUTBOUND - 3); // match, one hop, put
    expect(caches.default.puts.map(([req]) => req.url)).toEqual([streamKey(FIMAV)]);
    expect(await stored()[1].json()).toEqual({ ids: [ID] });
  });

  it("fetches with GET, manual redirects, a timeout signal and no Authorization, key or cookie", async () => {
    const fetch = respond(redirect(`https://youtu.be/${ID}`, 301));
    expect(await createClient(YT).resolveStream(FIMAV)).toEqual([ID]);
    const [, init] = fetch.mock.calls[0];
    expect(init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(init.headers)).toEqual(["User-Agent"]);
    expect(JSON.stringify(fetch.mock.calls)).not.toContain("SECRET_YT_KEY");
  });

  it("follows relative and multi-hop redirects until a YouTube Location", async () => {
    const fetch = respond(redirect("/next", 307), redirect("https://other.example/x", 308),
      redirect(`https://m.youtube.com/live/${ID}`, 303));
    const client = createClient(YT);
    expect(await client.resolveStream(FIMAV)).toEqual([ID]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([FIMAV, "https://fimav.us/next", "https://other.example/x"]);
    expect(client.remaining()).toBe(MAX_OUTBOUND - 5);
  });

  it("a redirect to a non-YouTube page resolves to [], and the [] is cached", async () => {
    const fetch = respond(redirect("https://example.com/page"), new Response("<html>a page</html>"));
    const client = createClient(YT);
    expect(await client.resolveStream(FIMAV)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await stored()[1].json()).toEqual({ ids: [] });
    expect(client.remaining()).toBe(MAX_OUTBOUND - 4);
  });

  it("too many hops resolves to [] after exactly STREAM_MAX_HOPS fetches", async () => {
    let n = 0;
    const fetch = vi.fn(async () => redirect(`https://hop.example/${++n}`));
    vi.stubGlobal("fetch", fetch);
    const client = createClient(YT);
    expect(await client.resolveStream(FIMAV)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(STREAM_MAX_HOPS);
    expect(client.remaining()).toBe(MAX_OUTBOUND - STREAM_MAX_HOPS - 2);
  });

  for (const [label, response] of [
    ["a 200 page", () => new Response("<html>")],
    ["a redirect with no Location", () => new Response(null, { status: 302 })],
    ["a redirect to a non-http(s) URL", () => redirect("javascript:alert(1)")],
    ["a redirect to an unparseable Location", () => redirect("http://[bad")],
    ["a 404", () => new Response("nope", { status: 404 })],
  ]) {
    it(`${label} resolves to []`, async () => {
      const fetch = respond(response());
      expect(await createClient(YT).resolveStream(FIMAV)).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }

  it("a rejected fetch (timeout or network error) resolves to [] without throwing, and the [] is cached", async () => {
    const fetch = vi.fn(async () => { throw new DOMException("timed out", "TimeoutError"); });
    vi.stubGlobal("fetch", fetch);
    const calls = [];
    const client = createClient(YT, undefined, calls);
    expect(await client.resolveStream(FIMAV)).toEqual([]);
    expect(calls[0]).toMatchObject({ cache: "miss", status: null });
    expect(await stored()[1].json()).toEqual({ ids: [] });
    // the cached [] is not refetched by a fresh client on the same cache
    const again = [];
    const second = createClient(YT, undefined, again);
    expect(await second.resolveStream(FIMAV)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(again[0].cache).toBe("hit");
  });

  it("a cache hit returns the stored ID with no fetch and costs 1 subrequest", async () => {
    respond(redirect(`https://www.youtube.com/watch?v=${ID}`));
    await createClient(YT).resolveStream(FIMAV);
    const fetch = respond();
    const calls = [];
    const second = createClient(YT, undefined, calls);
    expect(await second.resolveStream(FIMAV)).toEqual([ID]);
    expect(fetch).not.toHaveBeenCalled();
    expect(calls).toEqual([{ path: `stream:${FIMAV}`, cache: "hit", status: null, ms: expect.any(Number) }]);
    expect(second.remaining()).toBe(MAX_OUTBOUND - 1);
  });

  it("a stored entry with a bad ID, or in the old { id } shape, resolves to []", async () => {
    await caches.default.put(new Request(streamKey(FIMAV)), Response.json({ id: "<script>" }, {
      headers: { "X-Cache-Ttl": "120", "X-Cached-At": String(Date.now()) } }));
    const fetch = respond();
    expect(await createClient(YT).resolveStream(FIMAV)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    await caches.default.put(new Request(streamKey(FIMAV)), Response.json({ ids: [ID, "<script>", 42] }, {
      headers: { "X-Cache-Ttl": "120", "X-Cached-At": String(Date.now()) } }));
    expect(await createClient(YT).resolveStream(FIMAV)).toEqual([ID]);
  });

  it("caches for CACHE_TTL_FINAL with final: true and CACHE_TTL otherwise", async () => {
    respond(redirect(`https://youtu.be/${ID}`), redirect(`https://youtu.be/${ID}`));
    const client = createClient(YT);
    await client.resolveStream(FIMAV, { final: true });
    await client.resolveStream("https://other.example/stream");
    expect(stored(0)[1].headers.get("X-Cache-Ttl")).toBe("86400");
    expect(stored(1)[1].headers.get("X-Cache-Ttl")).toBe("120");
  });

  for (const url of ["javascript:alert(1)", "ftp://x/y", "not a url", null, 42]) {
    it(`a non-http(s) url (${url}) makes no fetch and no cache call`, async () => {
      const fetch = respond();
      const match = vi.spyOn(caches.default, "match");
      const calls = [];
      const client = createClient(YT, undefined, calls);
      expect(await client.resolveStream(url)).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
      expect(match).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(client.remaining()).toBe(MAX_OUTBOUND);
    });
  }

  it("no YOUTUBE_API_KEY makes no fetch and no cache call", async () => {
    const fetch = respond();
    const match = vi.spyOn(caches.default, "match");
    const client = createClient(ENV);
    expect(await client.resolveStream(FIMAV)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(match).not.toHaveBeenCalled();
    expect(client.remaining()).toBe(MAX_OUTBOUND);
  });

  it("fewer than STREAM_MAX_HOPS + 2 left: no subrequest and []", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const client = createClient(YT);
    for (let i = 0; i < 46; i++) await client(`2026/events/${i}`, undefined, { cache: false });
    expect(client.remaining()).toBe(4);
    expect(await client.resolveStream(FIMAV)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(46);
    expect(client.remaining()).toBe(4);
  });

  it("a failing cache gives [] and never throws", async () => {
    respond();
    vi.spyOn(caches.default, "match").mockRejectedValue(new Error("cache down"));
    expect(await createClient(YT).resolveStream(FIMAV)).toEqual([]);
  });
});

describe("fimav.us stream pages", () => {
  const YT = { ...ENV, YOUTUBE_API_KEY: "SECRET_YT_KEY", CACHE_TTL_FINAL: "86400" };
  const WF = "https://fimav.us/live/2026/USMISECMPWF";
  const WF_IDS = ["WNXJXhVf5n0", "_T8k0-NZXe8", "KCJcjR78468"];
  const streamKey = (url) => `https://ftc-alliance-scout.invalid/streams?url=${encodeURIComponent(url)}`;
  const html = (body, type = "text/html; charset=utf-8") => new Response(body, { headers: { "Content-Type": type } });
  const ids = (n, prefix = "v") => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(10, "0")}`);
  /** A 200 response whose body stream records how far it was read and whether it was cancelled. */
  function trackedPage(chunks) {
    const seen = { pulled: 0, cancelled: false };
    const enc = new TextEncoder();
    const body = new ReadableStream({
      pull(controller) {
        if (seen.pulled === chunks.length) return controller.close();
        controller.enqueue(enc.encode(chunks[seen.pulled++]));
      },
      cancel() { seen.cancelled = true; },
    }, { highWaterMark: 0 });
    return { resp: new Response(body, { headers: { "Content-Type": "text/html" } }), seen };
  }

  afterEach(() => vi.restoreAllMocks());

  it("constants", () => {
    expect([STREAM_PAGE_MAX_BYTES, STREAM_PAGE_MAX_IDS]).toEqual([200_000, 10]);
  });

  it("the USMISECMPWF page gives its three IDs in page order, flagged as page-read, and caches them", async () => {
    const fetch = respond(html(FIMAV_WF_PAGE));
    const calls = [];
    const client = createClient(YT, undefined, calls);
    const result = await client.resolveStream(WF, { final: true });
    expect(result).toEqual(WF_IDS);
    expect(result.page).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(WF);
    expect(init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(init.headers)).toEqual(["User-Agent"]);
    expect(JSON.stringify(fetch.mock.calls)).not.toContain("SECRET_YT_KEY");
    expect(calls).toEqual([{ path: `stream:${WF}`, cache: "miss", status: 200, ms: expect.any(Number) }]);
    expect(client.remaining()).toBe(MAX_OUTBOUND - 3); // match, one hop, put: reading the body is free
    const [req, stored] = caches.default.puts[0];
    expect(req.url).toBe(streamKey(WF));
    expect(stored.headers.get("X-Cache-Ttl")).toBe("86400");
    expect(await stored.json()).toEqual({ ids: WF_IDS, page: true });
  });

  it("a cache hit returns the stored page IDs, still flagged, with no fetch", async () => {
    respond(html(FIMAV_WF_PAGE));
    await createClient(YT).resolveStream(WF);
    const fetch = respond();
    const calls = [];
    const second = createClient(YT, undefined, calls);
    const result = await second.resolveStream(WF);
    expect(result).toEqual(WF_IDS);
    expect(result.page).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(calls).toEqual([{ path: `stream:${WF}`, cache: "hit", status: null, ms: expect.any(Number) }]);
    expect(second.remaining()).toBe(MAX_OUTBOUND - 1);
  });

  it("a redirect to YouTube is not flagged as page-read", async () => {
    respond(new Response(null, { status: 302, headers: { Location: "https://youtu.be/JuY3LaTPy1g" } }));
    const result = await createClient(YT).resolveStream("https://fimav.us/live/2026/USMIMIQ2");
    expect(result).toEqual(["JuY3LaTPy1g"]);
    expect(result.page).toBeUndefined();
  });

  it("a page with no YouTube links gives [] and caches exactly {\"ids\":[]}", async () => {
    respond(html("<html><body><h1>No streams yet</h1><a href=\"https://twitch.tv/x\">x</a></body></html>"));
    expect(await createClient(YT).resolveStream(WF)).toEqual([]);
    expect(caches.default.puts.map(([req]) => req.url)).toEqual([streamKey(WF)]);
    expect(await caches.default.puts[0][1].text()).toBe('{"ids":[]}');
  });

  it("reads no further than STREAM_PAGE_MAX_BYTES and cancels the body", async () => {
    const before = `<a href="https://youtube.com/watch?v=${WF_IDS[0]}">x</a>`;
    const filler = "x".repeat(50_000);
    const chunks = [before, filler, filler, filler, filler, `<a href="https://youtu.be/${WF_IDS[1]}">late</a>`,
      filler];
    const { resp, seen } = trackedPage(chunks);
    respond(resp);
    expect(await createClient(YT).resolveStream(WF)).toEqual([WF_IDS[0]]);
    expect(seen.pulled).toBeLessThan(chunks.length - 1);
    expect(seen.cancelled).toBe(true);
  });

  it("an ID that straddles the byte cap is cut off and dropped", async () => {
    const link = `https://youtube.com/watch?v=${WF_IDS[2]}`;
    const page = "x".repeat(STREAM_PAGE_MAX_BYTES - link.length + 3) + link;
    respond(html(page));
    expect(await createClient(YT).resolveStream(WF)).toEqual([]);
  });

  it("keeps at most STREAM_PAGE_MAX_IDS IDs and drops malformed candidates", async () => {
    const good = ids(12);
    const bad = ["https://youtube.com/watch?v=abcDEF123_", "https://youtube.com/watch?v=abcDEF123_-x",
      "https://youtu.be/abcDEF12.45", "https://youtube.com/watch?v=abc$EF123_-"];
    const page = [...bad, ...good.map((id) => `https://www.youtube.com/watch?v=${id}`)].map((u) => `<a href="${u}">`)
      .join("\n");
    respond(html(page));
    expect(await createClient(YT).resolveStream(WF)).toEqual(good.slice(0, STREAM_PAGE_MAX_IDS));
  });

  it("a 302 to the ftc-events page gives [] and never reads that page", async () => {
    const target = "https://ftc-events.firstinspires.org/2026/USMIOCLT";
    const { resp, seen } = trackedPage([`<a href="https://youtu.be/${WF_IDS[0]}">`]);
    const fetch = respond(new Response(null, { status: 302, headers: { Location: target } }), resp);
    expect(await createClient(YT).resolveStream("https://fimav.us/live/2026/USMIOCLT")).toEqual([]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["https://fimav.us/live/2026/USMIOCLT", target]);
    expect(seen.pulled).toBe(0);
  });

  it("a 200 HTML page from another host, or a fimav.us 200 that isn't HTML, gives [] unread", async () => {
    const other = trackedPage([`<a href="https://youtu.be/${WF_IDS[0]}">`]);
    respond(other.resp);
    expect(await createClient(YT).resolveStream("https://www.fimav.us/live/2026/USMISECMPWF")).toEqual([]);
    expect(other.seen.pulled).toBe(0);
    for (const type of ["application/json", "text/plain", null]) {
      const resp = new Response(new Blob([FIMAV_WF_PAGE]).stream(), { headers: type ? { "Content-Type": type } : {} });
      const text = vi.spyOn(resp, "text");
      respond(resp);
      expect(await createClient(YT).resolveStream(WF)).toEqual([]);
      expect(text).not.toHaveBeenCalled();
    }
  });

  it("the Content-Type check is case-insensitive", async () => {
    respond(html(FIMAV_WF_PAGE, "TEXT/HTML"));
    expect(await createClient(YT).resolveStream(WF)).toEqual(WF_IDS);
  });

  it("a body that fails mid-read gives [] without throwing", async () => {
    const body = new ReadableStream({ pull(controller) { controller.error(new Error("reset")); } });
    respond(new Response(body, { headers: { "Content-Type": "text/html" } }));
    expect(await createClient(YT).resolveStream(WF)).toEqual([]);
  });

  it("a 200 HTML answer with no body gives []", async () => {
    respond(new Response(null, { headers: { "Content-Type": "text/html" } }));
    expect(await createClient(YT).resolveStream(WF)).toEqual([]);
  });

  it("pageYoutubeIds reads watch, embed and youtu.be links on the accepted hosts only", () => {
    expect(pageYoutubeIds(FIMAV_CMP_PAGE)).toEqual(["z9JX3NURqh0", "WNXJXhVf5n0", "54EtO5LzLLU", "_T8k0-NZXe8",
      "bwBx3tYSg_I", "KCJcjR78468"]);
    const [a, b, c, d] = ids(4);
    expect(pageYoutubeIds(`<a href="https://m.youtube.com/watch?v=${a}&t=5"></a>
      <iframe src="//www.youtube.com/embed/${b}?autoplay=1"></iframe> http://youtu.be/${c} https://youtu.be/${a}
      https://music.youtube.com/watch?v=${d} https://notyoutube.com/watch?v=${d} https://youtube.com/live/${d}`))
      .toEqual([a, b, c]);
    expect(pageYoutubeIds("")).toEqual([]);
  });
});
