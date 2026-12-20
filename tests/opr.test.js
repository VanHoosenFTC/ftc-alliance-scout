import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/ftc.js";
import {
  OPR_EVENTS_PER_RUN, OPR_EVENT_LIST_REFRESH, OPR_LIVE_REFRESH, eventOprs, oprKey, oprWalkKey,
  oprHistory, refreshOprRanks, seasonOprRank,
} from "../src/opr.js";
import { FakeKV, TODAY, match } from "./fixtures.js";

const NOW = 1_000_000_000;
let clock;
beforeEach(() => {
  clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => vi.restoreAllMocks());

/** An event of the season's list, on `start` (through `end`). */
const ev = (code, start, end = start) => ({ code, name: code, dateStart: `${start}T00:00:00`,
  dateEnd: `${end}T00:00:00` });

/** Three qual matches among teams 1-4 with scores scaled by k, so every OPR scales by k too. */
const games = (k, [a, b, c, d] = [1, 2, 3, 4]) => [
  match([a, b], [c, d], 10 * k, 20 * k),
  match([a, c], [b, d], 30 * k, 5 * k),
  match([a, d], [b, c], 15 * k, 25 * k),
  match([a, b], [c, d], 90, 90, { level: "PLAYOFF" }), // playoffs never count
  match([a, b], [c, d], 99, 99, { level: "PRACTICE" }),
  match([a, b], [c, d], null, null, { posted: false }),
];

/**
 * A fake ftcGet with a budget: `events` is the season's event list (per season when an object keyed by
 * season), and `matches(code)` an event's matches. remaining() counts down by one per call, and each call
 * is pushed onto `calls` with its status, like the real client.
 */
function fakeApi({ events = {}, matches = () => games(1), budget = 50, calls = [] } = {}) {
  let used = 0;
  const api = vi.fn(async (path) => {
    used++;
    const entry = { path, status: 200 };
    calls.push(entry);
    const [season, kind, code] = path.split("/");
    try {
      if (kind === "events") return { events: Array.isArray(events) ? events : events[season] ?? [] };
      if (kind === "matches") return { matches: matches(code) };
    } catch (e) {
      entry.status = e.status ?? null;
      throw e;
    }
    throw new Error(`unexpected path ${path}`);
  });
  api.remaining = () => budget - used;
  return api;
}

const paths = (api) => api.mock.calls.map(([path]) => path);
const walkOf = async (kv, season = 2026) => kv.get(oprWalkKey(season), "json");
const ranksOf = async (kv, season = 2026) => kv.get(oprKey(season), "json");

describe("eventOprs", () => {
  it("uses only scored qual matches and rounds to 2 decimals", () => {
    const oprs = new Map(eventOprs(games(1)));
    expect([...oprs.keys()].sort()).toEqual([1, 2, 3, 4]);
    for (const x of oprs.values()) expect(x).toBe(Number(x.toFixed(2)));
    const doubled = new Map(eventOprs(games(2)));
    for (const [t, x] of oprs) expect(doubled.get(t)).toBeCloseTo(2 * x, 1);
  });

  it("an event with no scored qual matches has an empty result", () => {
    expect(eventOprs([])).toEqual([]);
    expect(eventOprs(games(1).slice(3))).toEqual([]);
  });
});

describe("refreshOprRanks", () => {
  // 12 completed events, out of date order, plus one upcoming
  const past = Array.from({ length: 12 }, (_, i) => ev(`P${String(i).padStart(2, "0")}`,
    `2026-10-${String(i + 1).padStart(2, "0")}`)).reverse();
  const future = ev("FUT", "2027-01-10");
  const byDate = past.map((e) => e.code).reverse();

  it("first run: fetches the event list, then up to OPR_EVENTS_PER_RUN events by date, and writes both keys", async () => {
    const api = fakeApi({ events: [future, ...past] });
    const kv = new FakeKV();
    const result = await refreshOprRanks(api, kv, [2026], [], TODAY);
    expect(paths(api)).toEqual(["2026/events", ...byDate.slice(0, OPR_EVENTS_PER_RUN).map((c) => `2026/matches/${c}`)]);
    for (const [, params, opts] of api.mock.calls) {
      expect(params).toBeUndefined();
      expect(opts).toEqual({ cache: false });
    }
    expect(kv.writes.map(([op, key]) => [op, key])).toEqual([["put", "opr:2026:walk"], ["put", "opr:2026"]]);
    expect(result).toEqual({ season: 2026, status: "partial", events: 10, eventsLeft: 2, teams: 4, error: null });
    const walk = await walkOf(kv);
    expect(walk.listLoadedAt).toBe(NOW);
    expect(Object.keys(walk.events).sort()).toEqual([...byDate, "FUT"].sort());
    expect(walk.events.P00).toEqual({ dateStart: "2026-10-01T00:00:00", dateEnd: "2026-10-01T00:00:00",
      fetchedAt: NOW, final: true, oprs: eventOprs(games(1)) });
    expect(walk.events.P11).toMatchObject({ fetchedAt: null, final: false, oprs: [] });
  });

  it("resumes on the next run, skipping upcoming events, then has nothing to do", async () => {
    const api = fakeApi({ events: [future, ...past] });
    const kv = new FakeKV();
    await refreshOprRanks(api, kv, [2026], [], TODAY);
    api.mockClear();
    clock.mockReturnValue(NOW + 600_000);
    const result = await refreshOprRanks(api, kv, [2026], [], TODAY);
    expect(paths(api)).toEqual(["2026/matches/P10", "2026/matches/P11"]); // no list call: it is fresh
    expect(result).toEqual({ season: 2026, status: "done", events: 2, eventsLeft: 0, teams: 4, error: null });
    expect((await walkOf(kv)).events.FUT).toMatchObject({ fetchedAt: null, final: false });

    api.mockClear();
    const writes = kv.writes.length;
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toEqual({ season: null, status: "idle", events: 0,
      eventsLeft: 0, teams: 0, error: null });
    expect(api).not.toHaveBeenCalled();
    expect(kv.writes).toHaveLength(writes);
  });

  it("final events are never fetched again; a complete season makes no calls and no writes and the walk moves on", async () => {
    const api = fakeApi({ events: { 2026: past.slice(0, 3), 2025: [ev("OLD", "2025-11-01")] } });
    const kv = new FakeKV();
    await refreshOprRanks(api, kv, [2026], [], TODAY);
    expect(api).toHaveBeenCalledTimes(4);

    api.mockClear();
    const writes = kv.writes.length;
    clock.mockReturnValue(NOW + 100 * OPR_EVENT_LIST_REFRESH * 1000); // long after list and live refreshes
    expect((await refreshOprRanks(api, kv, [2026], [], TODAY)).status).toBe("idle");
    expect(api).not.toHaveBeenCalled();
    expect(kv.writes).toHaveLength(writes);

    const result = await refreshOprRanks(api, kv, [2026, 2025], [], TODAY);
    expect(paths(api)).toEqual(["2025/events", "2025/matches/OLD"]);
    expect(result).toMatchObject({ season: 2025, status: "done", events: 1 });
    expect(kv.writes.slice(writes).map(([, key]) => key)).toEqual(["opr:2025:walk", "opr:2025"]);
  });

  it("live events are fetched again only after OPR_LIVE_REFRESH, and once more when they have ended", async () => {
    let k = 1;
    const api = fakeApi({ events: [ev("LIVE", "2026-12-17", "2026-12-19")], matches: () => games(k) });
    const kv = new FakeKV();
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toMatchObject({ status: "done", events: 1 });
    expect((await walkOf(kv)).events.LIVE).toMatchObject({ fetchedAt: NOW, final: false });

    api.mockClear();
    clock.mockReturnValue(NOW + OPR_LIVE_REFRESH * 1000 - 1);
    expect((await refreshOprRanks(api, kv, [2026], [], TODAY)).status).toBe("idle");
    expect(api).not.toHaveBeenCalled();

    k = 2;
    clock.mockReturnValue(NOW + OPR_LIVE_REFRESH * 1000);
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toMatchObject({ status: "done", events: 1 });
    expect(paths(api)).toEqual(["2026/matches/LIVE"]);
    expect((await ranksOf(kv)).teams).toEqual(
      eventOprs(games(2)).map(([t, x]) => [t, x, "LIVE"]).sort((a, b) => b[1] - a[1] || a[0] - b[0]));

    api.mockClear();
    clock.mockReturnValue(NOW + OPR_LIVE_REFRESH * 1000 + 1);
    expect(await refreshOprRanks(api, kv, [2026], [], "2026-12-20")).toMatchObject({ status: "done", events: 1 });
    expect(paths(api)).toEqual(["2026/matches/LIVE"]);
    expect((await walkOf(kv)).events.LIVE.final).toBe(true);
  });

  it("refreshes the event list after OPR_EVENT_LIST_REFRESH, merging codes", async () => {
    const kept = { dateStart: "2026-10-01T00:00:00", dateEnd: "2026-10-01T00:00:00", fetchedAt: 5, final: true,
      oprs: [[7, 50]] };
    const gone = { ...kept, oprs: [[8, 90]] };
    const kv = new FakeKV({ [oprWalkKey(2026)]: JSON.stringify({ listLoadedAt: NOW, events: {
      A: kept, B: gone, F: { dateStart: "2027-01-10", dateEnd: "2027-01-10", fetchedAt: null, final: false, oprs: [] },
    } }) });
    const api = fakeApi({ events: [{ ...ev("A", "2026-10-02"), name: "moved" }, ev("F", "2027-01-10"),
      ev("D", "2026-11-01"), { name: "no code" }] });
    clock.mockReturnValue(NOW + OPR_EVENT_LIST_REFRESH * 1000 - 1);
    expect((await refreshOprRanks(api, kv, [2026], [], TODAY)).status).toBe("idle");
    expect(api).not.toHaveBeenCalled();

    clock.mockReturnValue(NOW + OPR_EVENT_LIST_REFRESH * 1000);
    const result = await refreshOprRanks(api, kv, [2026], [], TODAY);
    expect(paths(api)).toEqual(["2026/events", "2026/matches/D"]);
    expect(result).toMatchObject({ status: "done", events: 1, eventsLeft: 0, teams: 5 });
    const walk = await walkOf(kv);
    expect(Object.keys(walk.events).sort()).toEqual(["A", "D", "F"]);
    expect(walk.events.A).toEqual({ ...kept, dateStart: "2026-10-02T00:00:00", dateEnd: "2026-10-02T00:00:00" });
    expect(walk.listLoadedAt).toBe(NOW + OPR_EVENT_LIST_REFRESH * 1000);
    expect((await ranksOf(kv)).teams.map(([t]) => t)).not.toContain(8); // B's team went with B
  });

  it("a list refresh with no events due writes only the walk state", async () => {
    const kv = new FakeKV({ [oprWalkKey(2026)]: JSON.stringify({ listLoadedAt: 0, events: {} }) });
    const api = fakeApi({ events: [ev("F", "2027-01-10")] });
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toEqual({ season: 2026, status: "done", events: 0,
      eventsLeft: 0, teams: 0, error: null });
    expect(kv.writes.map(([, key]) => key)).toEqual(["opr:2026:walk"]);
  });

  it("a run that writes stores lastRun in the walk key, counting only its own calls", async () => {
    const calls = [{ status: 200 }, { status: 200 }]; // the team-list walk's calls on the same client
    const api = fakeApi({ events: [future, ...past], calls, budget: 48 });
    const kv = new FakeKV();
    await refreshOprRanks(api, kv, [2026], calls, TODAY);
    expect(kv.writes).toHaveLength(2);
    const walk = await walkOf(kv);
    expect(walk.lastRun).toEqual({ startedAt: NOW, finishedAt: NOW, ms: 0, status: "partial", events: 10,
      ftcCalls: 11, rateLimited: 0, ftcErrors: 0, subrequests: 13, kvWrites: 2 });
    expect(walk.lastError).toBeNull();
    expect(Object.keys(walk)).toEqual(["listLoadedAt", "events", "lastRun", "lastError"]);
    expect(await ranksOf(kv)).not.toHaveProperty("lastRun");

    const listOnly = new FakeKV({ [oprWalkKey(2026)]: JSON.stringify({ listLoadedAt: 0, events: {} }) });
    const own = [];
    await refreshOprRanks(fakeApi({ events: [future], calls: own }), listOnly, [2026], own, TODAY);
    expect((await walkOf(listOnly)).lastRun).toMatchObject({ status: "done", events: 0, ftcCalls: 1, kvWrites: 1 });
  });

  it("an FTC error writes the walk key once, with the state from before the run and lastError", async () => {
    const kv = new FakeKV();
    await refreshOprRanks(fakeApi({ events: [future, ...past] }), kv, [2026], [], TODAY);
    const saved = await walkOf(kv);
    const ranks = kv.store.get(oprKey(2026));
    const writes = kv.writes.length;
    const calls = [];
    const api = fakeApi({ events: [future, ...past], calls, matches: (code) => {
      if (code === "P11") throw new ApiError(500, "boom");
      return games(1);
    } });
    clock.mockReturnValue(NOW + 600_000);
    expect(await refreshOprRanks(api, kv, [2026], calls, TODAY)).toEqual({ season: 2026, status: "error", events: 1,
      eventsLeft: null, teams: null, error: 500 });
    expect(kv.writes.slice(writes).map(([op, key]) => [op, key])).toEqual([["put", "opr:2026:walk"]]);
    const after = await walkOf(kv);
    expect(after.events).toEqual(saved.events); // P10 was fetched in this run but isn't kept
    expect(after.listLoadedAt).toBe(NOW);
    expect(after.lastRun).toEqual({ startedAt: NOW + 600_000, finishedAt: NOW + 600_000, ms: 0, status: "error",
      events: 1, ftcCalls: 2, rateLimited: 0, ftcErrors: 1, subrequests: 2, kvWrites: 1 });
    expect(after.lastError).toEqual({ at: NOW + 600_000, status: 500 });
    expect(kv.store.get(oprWalkKey(2026))).not.toContain("boom");
    expect(kv.store.get(oprKey(2026))).toBe(ranks);

    // the next successful run keeps lastError until a newer error replaces it
    await refreshOprRanks(fakeApi({ events: [future, ...past] }), kv, [2026], [], TODAY);
    expect(await walkOf(kv)).toMatchObject({ lastRun: { status: "done", events: 2 },
      lastError: { at: NOW + 600_000, status: 500 } });
  });

  it("a first-ever FTC error stores an empty state, and the next run loads the event list", async () => {
    const calls = [];
    const list = vi.fn(async () => {
      calls.push({ status: 429 });
      throw new ApiError(429, "slow down");
    });
    list.remaining = () => 49;
    const kv = new FakeKV();
    expect(await refreshOprRanks(list, kv, [2026], calls, TODAY)).toMatchObject({ status: "error", error: 429,
      events: 0 });
    expect(kv.writes.map(([op, key]) => [op, key])).toEqual([["put", "opr:2026:walk"]]);
    expect(await walkOf(kv)).toEqual({ listLoadedAt: null, events: {}, lastRun: { startedAt: NOW, finishedAt: NOW,
      ms: 0, status: "error", events: 0, ftcCalls: 1, rateLimited: 1, ftcErrors: 0, subrequests: 1, kvWrites: 1 },
    lastError: { at: NOW, status: 429 } });

    const api = fakeApi({ events: [future, ...past] });
    await refreshOprRanks(api, kv, [2026], [], TODAY);
    expect(paths(api)[0]).toBe("2026/events");
    expect((await walkOf(kv)).lastError).toEqual({ at: NOW, status: 429 });
  });

  it("other errors are thrown, and a missing binding is a 503", async () => {
    const api = fakeApi({ matches: () => { throw new Error("bug"); }, events: past });
    await expect(refreshOprRanks(api, new FakeKV(), [2026], [], TODAY)).rejects.toThrow("bug");
    await expect(refreshOprRanks(api, undefined, [2026], [], TODAY)).rejects.toMatchObject({ status: 503 });
  });

  it("stops when api.remaining() runs out", async () => {
    const api = fakeApi({ events: [future, ...past], budget: 4 });
    const kv = new FakeKV();
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toMatchObject({ status: "partial", events: 3,
      eventsLeft: 9 });
    expect(paths(api)).toEqual(["2026/events", ...byDate.slice(0, 3).map((c) => `2026/matches/${c}`)]);
    expect(kv.writes).toHaveLength(2);

    const none = fakeApi({ events: past, budget: 0 });
    const empty = new FakeKV();
    expect(await refreshOprRanks(none, empty, [2026], [], TODAY)).toEqual({ season: 2026, status: "partial",
      events: 0, eventsLeft: 0, teams: 0, error: null });
    expect(none).not.toHaveBeenCalled();
    expect(empty.writes).toEqual([]);
  });

  it("handles responses without events or matches", async () => {
    const api = vi.fn(async (path) => (path.endsWith("/events") ? { events: [ev("E", "2026-10-01")] } : {}));
    api.remaining = () => 50;
    const kv = new FakeKV();
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toMatchObject({ status: "done", events: 1, teams: 0 });
    expect((await walkOf(kv)).events.E).toMatchObject({ final: true, oprs: [] });
    const bare = vi.fn(async () => ({}));
    bare.remaining = () => 50;
    expect(await refreshOprRanks(bare, new FakeKV(), [2025], [], TODAY)).toMatchObject({ season: 2025, status: "done",
      events: 0 });
  });

  it("keeps each team's best OPR across events, sorted by OPR then number", async () => {
    const scale = { E1: 1, E2: 3, E3: 2 };
    const api = fakeApi({ events: [ev("E1", "2026-10-01"), ev("E2", "2026-10-02"), ev("E3", "2026-10-03")],
      matches: (code) => (code === "E3" ? games(2, [5, 6, 7, 8]) : games(scale[code])) });
    const kv = new FakeKV();
    await refreshOprRanks(api, kv, [2026], [], TODAY);
    const best = new Map([...eventOprs(games(1)).map(([t, x]) => [t, 3 * x > x ? [t, 3 * x, "E2"] : [t, x, "E1"]]),
      ...eventOprs(games(2, [5, 6, 7, 8])).map(([t, x]) => [t, [t, x, "E3"]])]);
    const { season, updatedAt, teams } = await ranksOf(kv);
    expect([season, updatedAt]).toEqual([2026, NOW]);
    expect(teams).toHaveLength(8);
    for (const [t, x, code] of teams) {
      expect(code).toBe(best.get(t)[2]);
      expect(x).toBeCloseTo(best.get(t)[1], 1);
    }
    for (let i = 1; i < teams.length; i++) {
      expect(teams[i - 1][1] > teams[i][1] || (teams[i - 1][1] === teams[i][1] && teams[i - 1][0] < teams[i][0]))
        .toBe(true);
    }
  });

  it("ties on best OPR are ordered by team number", async () => {
    const tie = [match([9, 2], [], 50, 0), match([], [9, 2], 0, 50)];
    const api = fakeApi({ events: [ev("T", "2026-10-01")], matches: () => tie });
    const kv = new FakeKV();
    await refreshOprRanks(api, kv, [2026], [], TODAY);
    expect((await ranksOf(kv)).teams.map(([t, x]) => [t, x])).toEqual([[2, 25], [9, 25]]);
  });
});

describe("seasonOprRank", () => {
  const stored = (teams) => new FakeKV({ [oprKey(2026)]: JSON.stringify({ season: 2026, updatedAt: 0, teams }) });

  it("ranks with ties sharing a rank", async () => {
    const kv = stored([[1, 90, "A"], [2, 80, "B"], [3, 80, "C"], [4, 10, "D"]]);
    expect(await seasonOprRank(kv, 2026, 1)).toEqual({ rank: 1, of: 4, topPercent: 25, bestOpr: 90, event: "A" });
    expect(await seasonOprRank(kv, 2026, 2)).toEqual({ rank: 2, of: 4, topPercent: 50, bestOpr: 80, event: "B" });
    expect(await seasonOprRank(kv, 2026, 3)).toEqual({ rank: 2, of: 4, topPercent: 50, bestOpr: 80, event: "C" });
    expect(await seasonOprRank(kv, 2026, 4)).toEqual({ rank: 4, of: 4, topPercent: 100, bestOpr: 10, event: "D" });
    expect(await seasonOprRank(kv, 2026, 5)).toBeNull();
    expect(kv.reads).toEqual(Array(5).fill("opr:2026"));
  });

  it("topPercent rounds up and is at least 1", async () => {
    const teams = Array.from({ length: 6236 }, (_, i) => [i + 1, 10000 - i, "E"]);
    const kv = stored(teams);
    expect(await seasonOprRank(kv, 2026, 167)).toMatchObject({ rank: 167, of: 6236, topPercent: 3 });
    expect(await seasonOprRank(kv, 2026, 1)).toMatchObject({ rank: 1, topPercent: 1 });
    expect(await seasonOprRank(kv, 2026, 63)).toMatchObject({ rank: 63, topPercent: 2 }); // 1.01%
  });

  it("is null for a missing binding, a missing key, a throwing read or an absent team", async () => {
    expect(await seasonOprRank(undefined, 2026, 1)).toBeNull();
    expect(await seasonOprRank(new FakeKV(), 2026, 1)).toBeNull();
    expect(await seasonOprRank({ get: async () => { throw new Error("kv down"); } }, 2026, 1)).toBeNull();
    expect(await seasonOprRank(stored([[2, 5, "A"]]), 2026, 1)).toBeNull();
    expect(await seasonOprRank(stored([[2, 5, "A"]]), 2025, 2)).toBeNull(); // another season's key
  });
});

describe("oprHistory", () => {
  const list = (season, teams) => [oprKey(season), JSON.stringify({ season, updatedAt: 0, teams })];

  it("gives seasonOprRank's result per season in order, with nulls where unranked, from one read each", async () => {
    const kv = new FakeKV(Object.fromEntries([list(2026, [[1, 90, "A"], [2, 80, "B"]]),
      list(2024, [[3, 70, "C"], [1, 50, "D"]])]));
    const seasons = await oprHistory(kv, [2026, 2025, 2024], 1);
    expect(seasons).toEqual([
      { season: 2026, ...(await seasonOprRank(kv, 2026, 1)) },
      { season: 2025, rank: null, of: null, topPercent: null, bestOpr: null, event: null },
      { season: 2024, rank: 2, of: 2, topPercent: 100, bestOpr: 50, event: "D" },
    ]);
    expect(seasons[0]).toMatchObject({ rank: 1, of: 2, topPercent: 50, bestOpr: 90, event: "A" });
    expect(kv.reads.slice(0, 3)).toEqual(["opr:2026", "opr:2025", "opr:2024"]);
  });
});
