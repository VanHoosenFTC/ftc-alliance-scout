import { describe, expect, it, vi } from "vitest";
import {
  BacktestError, CACHE_ROOT, DEFAULT_SEASON, authHeader, cachedGetter, loadEvents, parseArgs, parseDevVars, runBacktest,
} from "../src/backtest-cli.js";
import { API_BASE, SUPPORTED_SEASONS } from "../src/ftc.js";
import { match } from "./fixtures.js";

const USER = "user-secret-name";
const TOKEN = "token-secret-value";
const VARS = { FTC_API_USERNAME: USER, FTC_API_TOKEN: TOKEN };
const TODAY = "2026-12-18";

/** An in-memory node:fs/promises stand-in: files is a Map path → text. */
function fakeFs(files = new Map(), { failRead = null } = {}) {
  return {
    files,
    readFile: vi.fn(async (path) => {
      if (failRead && path.endsWith(failRead)) throw Object.assign(new Error("denied"), { code: "EACCES" });
      if (!files.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(path);
    }),
    writeFile: vi.fn(async (path, text) => { files.set(path, text); }),
    mkdir: vi.fn(async () => {}),
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/** A fetch answering API paths from a map path → body; any other path is a 404. */
function fakeFetch(routes) {
  return vi.fn(async (url) => {
    const path = String(url).slice(API_BASE.length + 1);
    return path in routes ? json(routes[path]) : json({}, 404);
  });
}

const EVENTS = { events: [
  { code: "LATE", dateStart: "2026-11-08T00:00:00", dateEnd: "2026-11-08T00:00:00", remote: false },
  { code: "EARLY", dateStart: "2026-11-01T00:00:00", dateEnd: "2026-11-01T00:00:00", remote: false },
  { code: "REMOTE", dateStart: "2026-11-02T00:00:00", dateEnd: "2026-11-02T00:00:00", remote: true },
  { code: "LIVE", dateStart: "2026-12-18T00:00:00", dateEnd: "2026-12-19T00:00:00", remote: false },
  { code: "SOON", dateStart: "2027-01-10T00:00:00", dateEnd: "2027-01-10T00:00:00", remote: false },
  { code: "BC Champs1", dateStart: "2026-11-01T00:00:00", dateEnd: "2026-11-01T00:00:00" },
] };
const MATCHES = {
  EARLY: { matches: [match([1, 2], [3, 4], 30, 10, { matchNumber: 1 }), match([1, 3], [2, 4], 20, 20, { matchNumber: 2 })] },
  LATE: { matches: [match([1, 2], [3, 4], 40, 20, { matchNumber: 1 })] },
  "BC Champs1": { matches: [] },
};
const ROUTES = {
  "2026/events": EVENTS,
  "2026/matches/EARLY": MATCHES.EARLY,
  "2026/matches/LATE": MATCHES.LATE,
  "2026/matches/BC%20Champs1": MATCHES["BC Champs1"],
};

describe("parseDevVars", () => {
  it("reads KEY=VALUE lines, skipping blanks, comments and lines without a key", () => {
    expect(parseDevVars("# comment\n\nA=1\r\n B = two words \n=nokey\nnoequals\nC=x=y\n")).toEqual(
      { A: "1", B: "two words", C: "x=y" });
  });
});

describe("parseArgs", () => {
  it("defaults to FTC_SEASON, else DEFAULT_SEASON", () => {
    expect(parseArgs([], { FTC_SEASON: "2025" })).toEqual({ season: 2025, maxEvents: null });
    expect(parseArgs([])).toEqual({ season: DEFAULT_SEASON, maxEvents: null });
  });

  it("reads --season and --max-events", () => {
    expect(parseArgs(["--season", "2024", "--max-events", "5"], { FTC_SEASON: "2025" }))
      .toEqual({ season: 2024, maxEvents: 5 });
  });

  it("rejects an unsupported season, naming the supported ones", () => {
    expect(() => parseArgs(["--season", "1999"])).toThrow(BacktestError);
    expect(() => parseArgs(["--season", "1999"])).toThrow(SUPPORTED_SEASONS.join(", "));
    expect(() => parseArgs([], { FTC_SEASON: "abc" })).toThrow("Unsupported season abc");
  });

  it("rejects bad arguments", () => {
    expect(() => parseArgs(["--max-events", "0"])).toThrow("--max-events must be a positive whole number");
    expect(() => parseArgs(["--max-events", "2.5"])).toThrow("--max-events must be");
    expect(() => parseArgs(["--season"])).toThrow("--season needs a value");
    expect(() => parseArgs(["--refresh"])).toThrow("Unknown argument: --refresh");
  });
});

describe("authHeader", () => {
  it("is Basic auth from both credentials, else null", () => {
    expect(authHeader(VARS)).toBe(`Basic ${btoa(`${USER}:${TOKEN}`)}`);
    expect(authHeader({ FTC_API_USERNAME: USER })).toBeNull();
    expect(authHeader({ FTC_API_TOKEN: TOKEN, FTC_API_USERNAME: "" })).toBeNull();
  });
});

describe("cachedGetter", () => {
  it("fetches once with auth, writes the raw response, then reads the cache", async () => {
    const fs = fakeFs();
    const fetch = fakeFetch({ "2026/events": EVENTS });
    const onFetch = vi.fn();
    const get = cachedGetter({ fetch, fs, dir: "c/2026", vars: VARS, onFetch });
    expect(await get("2026/events", "events.json")).toEqual(EVENTS);
    expect(fetch).toHaveBeenCalledWith(`${API_BASE}/2026/events`,
      { headers: { Authorization: authHeader(VARS), Accept: "application/json" } });
    expect(fs.files.get("c/2026/events.json")).toBe(JSON.stringify(EVENTS));
    expect(onFetch).toHaveBeenCalledWith("events.json");
    expect(await get("2026/events", "events.json")).toEqual(EVENTS);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fs.mkdir).toHaveBeenCalledTimes(1);
    expect(fs.mkdir).toHaveBeenCalledWith("c/2026", { recursive: true });
  });

  it("reads a cached file without credentials or a fetch", async () => {
    const fs = fakeFs(new Map([["c/x.json", '{"a":1}']]));
    const fetch = vi.fn();
    expect(await cachedGetter({ fetch, fs, dir: "c", vars: {} })("p", "x.json")).toEqual({ a: 1 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("needs credentials only for a fetch", async () => {
    const get = cachedGetter({ fetch: vi.fn(), fs: fakeFs(), dir: "c", vars: { FTC_API_USERNAME: USER } });
    await expect(get("p", "x.json")).rejects.toThrow("FTC API credentials are missing");
  });

  it("reports a non-2xx status or a network error by path only, writing nothing", async () => {
    const fs = fakeFs();
    await expect(cachedGetter({ fetch: fakeFetch({}), fs, dir: "c", vars: VARS })("2026/events", "e.json"))
      .rejects.toThrow(new BacktestError("Request failed: 2026/events (HTTP 404)"));
    const down = vi.fn(async () => { throw new Error(`failed ${TOKEN}`); });
    const err = await cachedGetter({ fetch: down, fs, dir: "c", vars: VARS })("2026/events", "e.json").catch((e) => e);
    expect(err).toBeInstanceOf(BacktestError);
    expect(err.message).toBe("Request failed: 2026/events (network error)");
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it("reports a body that fails mid-read as a network error, writing nothing", async () => {
    const fs = fakeFs();
    const res = { ok: true, status: 200, text: vi.fn(async () => { throw new TypeError(`terminated ${TOKEN}`); }) };
    const err = await cachedGetter({ fetch: vi.fn(async () => res), fs, dir: "c", vars: VARS })("2026/events", "e.json")
      .catch((e) => e);
    expect(err).toBeInstanceOf(BacktestError);
    expect(err.message).toBe("Request failed: 2026/events (network error)");
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it("caches nothing for a 200 that isn't JSON, so the next run fetches again", async () => {
    const fs = fakeFs();
    const fetch = vi.fn(async () => new Response("<html>maintenance</html>", { status: 200 }));
    const get = cachedGetter({ fetch, fs, dir: "c", vars: VARS });
    await expect(get("2026/events", "e.json"))
      .rejects.toThrow(new BacktestError("Request failed: 2026/events (HTTP 200, body is not JSON)"));
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(fs.mkdir).not.toHaveBeenCalled();
    await expect(get("2026/events", "e.json")).rejects.toThrow(BacktestError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rethrows a cache read error other than a missing file", async () => {
    const get = cachedGetter({ fetch: vi.fn(), fs: fakeFs(new Map(), { failRead: "x.json" }), dir: "c", vars: VARS });
    await expect(get("p", "x.json")).rejects.toThrow("denied");
  });
});

describe("loadEvents", () => {
  it("loads completed, non-remote events by dateStart, fetching each match list once in order", async () => {
    const fs = fakeFs();
    const fetch = fakeFetch(ROUTES);
    const onEvent = vi.fn();
    const events = await loadEvents({ season: 2026, maxEvents: null, fetch, fs, vars: VARS, today: TODAY, onEvent,
      cacheRoot: "cache" });
    expect(events.map((e) => e.code)).toEqual(["BC Champs1", "EARLY", "LATE"]);
    expect(events[1]).toEqual({ code: "EARLY", dateStart: EVENTS.events[1].dateStart,
      dateEnd: EVENTS.events[1].dateEnd, matches: MATCHES.EARLY.matches });
    expect(fetch.mock.calls.map(([url]) => url.slice(API_BASE.length + 1)))
      .toEqual(["2026/events", "2026/matches/BC%20Champs1", "2026/matches/EARLY", "2026/matches/LATE"]);
    expect(onEvent.mock.calls).toEqual([["BC Champs1"], ["EARLY"], ["LATE"]]);
    expect([...fs.files.keys()]).toEqual(["cache/2026/events.json", "cache/2026/matches-BC%20Champs1.json",
      "cache/2026/matches-EARLY.json", "cache/2026/matches-LATE.json"]);

    // a rerun reads only the cache
    const again = vi.fn();
    expect(await loadEvents({ season: 2026, maxEvents: null, fetch: again, fs, vars: {}, today: TODAY,
      cacheRoot: "cache" })).toEqual(events);
    expect(again).not.toHaveBeenCalled();
  });

  it("keeps the earliest maxEvents and defaults the cache folder", async () => {
    const fs = fakeFs();
    const events = await loadEvents({ season: 2026, maxEvents: 1, fetch: fakeFetch(ROUTES), fs, vars: VARS,
      today: TODAY });
    expect(events.map((e) => e.code)).toEqual(["BC Champs1"]);
    expect(fs.files.has(`${CACHE_ROOT}/2026/events.json`)).toBe(true);
  });

  it("treats missing events and matches lists as empty", async () => {
    const fs = fakeFs(new Map([
      ["c/2026/events.json", JSON.stringify({ events: [{ code: "A1", dateStart: "2026-11-01" }] })],
      ["c/2026/matches-A1.json", "{}"],
    ]));
    expect(await loadEvents({ season: 2026, maxEvents: null, fetch: vi.fn(), fs, vars: {}, today: TODAY,
      cacheRoot: "c" })).toEqual([{ code: "A1", dateStart: "2026-11-01", dateEnd: undefined, matches: [] }]);
    const none = fakeFs(new Map([["c/2026/events.json", "{}"]]));
    expect(await loadEvents({ season: 2026, maxEvents: null, fetch: vi.fn(), fs: none, vars: {}, today: TODAY,
      cacheRoot: "c" })).toEqual([]);
  });

  it("encodes an event code into the path and file name", async () => {
    const fs = fakeFs();
    const fetch = fakeFetch({ "2026/events": { events: [{ code: "../x/(KO", dateStart: "2026-11-01" }] },
      "2026/matches/..%2Fx%2F(KO": { matches: [] } });
    const onEvent = vi.fn();
    const events = await loadEvents({ season: 2026, maxEvents: null, fetch, fs, vars: VARS, today: TODAY,
      cacheRoot: "c", onEvent });
    expect(events.map((e) => e.code)).toEqual(["../x/(KO"]);
    expect(fs.files.has("c/2026/matches-..%2Fx%2F(KO.json")).toBe(true);
    expect(onEvent).toHaveBeenCalledWith("../x/(KO");
  });

  it("rejects an event without a code", async () => {
    for (const code of ["", undefined, 7]) {
      const fs = fakeFs(new Map([["c/2026/events.json", JSON.stringify({ events: [{ code, dateStart: "2026-11-01" }] })]]));
      await expect(loadEvents({ season: 2026, maxEvents: null, fetch: vi.fn(), fs, vars: {}, today: TODAY,
        cacheRoot: "c" })).rejects.toThrow("Event without a code in 2026/events");
    }
  });

  it("uses today's date by default", async () => {
    const fs = fakeFs(new Map([["c/2026/events.json", JSON.stringify({ events: [
      { code: "OLD", dateStart: "2020-01-01" }, { code: "FAR", dateStart: "2999-01-01" }] })],
    ["c/2026/matches-OLD.json", "{}"]]));
    const events = await loadEvents({ season: 2026, maxEvents: null, fetch: vi.fn(), fs, vars: {}, cacheRoot: "c" });
    expect(events.map((e) => e.code)).toEqual(["OLD"]);
  });
});

describe("runBacktest", () => {
  const devVars = `# creds\nFTC_API_USERNAME=${USER}\nFTC_API_TOKEN=${TOKEN}\nFTC_SEASON=2026\n`;

  it("prints progress, counts and the table, and never the credentials", async () => {
    const fs = fakeFs(new Map([[".dev.vars", devVars]]));
    const out = [];
    const err = [];
    const fetch = fakeFetch(ROUTES);
    const code = await runBacktest({ argv: [], fetch, fs, log: (s) => out.push(s), error: (s) => err.push(s),
      today: TODAY, cacheRoot: "c" });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out.slice(0, 4)).toEqual(["fetched BC Champs1", "fetched EARLY", "fetched LATE",
      "Season 2026: 3 events, 3 qual matches"]);
    expect(out[4]).toMatch(/^model {6}set/);
    for (const model of ["atEvent", "lastEvent", "rating"]) expect(out[4]).toMatch(new RegExp(`${model} +common`));
    const written = [...fs.files].filter(([k]) => k !== ".dev.vars").map(([k, v]) => `${k}\n${v}`);
    const header = authHeader(VARS);
    for (const secret of [USER, TOKEN, header.slice("Basic ".length)]) {
      expect([...out, ...err, ...written].join("\n")).not.toContain(secret);
    }
  });

  it("exits 1 with the message of a BacktestError", async () => {
    const err = [];
    const code = await runBacktest({ argv: ["--season", "1999"], fetch: vi.fn(), fs: fakeFs(), log: vi.fn(),
      error: (s) => err.push(s) });
    expect(code).toBe(1);
    expect(err[0]).toContain("supported seasons: 2026");
  });

  it("exits 1 when a fetch is needed without .dev.vars", async () => {
    const err = [];
    const code = await runBacktest({ argv: [], fetch: vi.fn(), fs: fakeFs(), log: vi.fn(), error: (s) => err.push(s),
      today: TODAY });
    expect(code).toBe(1);
    expect(err).toEqual(["FTC API credentials are missing: set FTC_API_USERNAME and FTC_API_TOKEN in .dev.vars"]);
  });

  it("rethrows any other error", async () => {
    const fs = fakeFs(new Map([["c/2026/events.json", "not json"]]));
    await expect(runBacktest({ argv: [], fetch: vi.fn(), fs, log: vi.fn(), error: vi.fn(), cacheRoot: "c" }))
      .rejects.toThrow(SyntaxError);
  });
});
