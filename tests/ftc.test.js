import { afterEach, describe, expect, it, vi } from "vitest";
import { API_BASE, ApiError, buildUrl, config, createClient } from "../src/ftc.js";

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
    expect(config({})).toEqual({ username: "", token: "", season: 2026, cacheTtl: 120, configured: false });
    expect(config({ ...ENV, FTC_SEASON: "2025", CACHE_TTL: "0" }))
      .toMatchObject({ season: 2025, cacheTtl: 0, configured: true });
    expect(config({ FTC_API_USERNAME: "user", FTC_API_TOKEN: "" }).configured).toBe(false);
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

  it("stores only the JSON body, a timestamp and max-age, with no credentials", async () => {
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
