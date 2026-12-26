import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, config } from "../src/ftc.js";
import {
  OPR_EVENTS_PER_RUN, OPR_EVENT_LIST_REFRESH, OPR_FINAL_GRACE_DAYS, OPR_GRACE_REFRESH, OPR_LIVE_REFRESH,
  OPR_WALK_VERSION, dueEvents, eventOprs, eventWalkData, isComplete, isFinal, oprKey, oprWalkKey, oprHistory,
  refreshOprRanks, seasonOprRank, seasonWalk,
} from "../src/opr.js";
import { walkPriors } from "../src/rating.js";
import { FakeKV, TODAY, match } from "./fixtures.js";

const NOW = Date.UTC(2026, 11, 18, 12); // 2026-12-18T12:00:00Z, on TODAY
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

  it("is the npOPR: each alliance's score less the points the other alliance's fouls gave it", () => {
    const fouled = [
      match([1, 2], [3, 4], 10 + 4, 20 + 6, { fouls: [6, 4] }), // red's fouls gave blue 6, blue's gave red 4
      match([1, 3], [2, 4], 30, 5 + 10, { fouls: [10, 0] }),
      match([1, 4], [2, 3], 15 + 3, 25, { fouls: [0, 3] }),
      match([1, 2], [3, 4], null, null, { posted: false, fouls: [5, 5] }),
    ];
    expect(eventOprs(fouled)).toEqual(eventOprs(games(1)));
  });

  it("an event with no scored qual matches has an empty result", () => {
    expect(eventOprs([])).toEqual([]);
    expect(eventOprs(games(1).slice(3))).toEqual([]);
  });
});

describe("eventWalkData", () => {
  it("adds each team's qual match count and the non-penalty alliance score totals", () => {
    const matches = [
      match([1, 2], [3, 4], 10 + 4, 20, { fouls: [0, 4] }), // blue's fouls gave red 4
      match([1, 3], [2, 5], 30, 6),
      match([1, 2], [3, 4], 90, 90, { level: "PLAYOFF" }),
    ];
    const data = eventWalkData(matches);
    expect(data.scoreSum).toBe(66);
    expect(data.allianceCount).toBe(4);
    expect(data.oprs.map(([t, , n]) => [t, n])).toEqual([[1, 2], [2, 2], [3, 2], [4, 1], [5, 1]]);
    expect(data.oprs).toEqual(eventOprs(matches));
    expect(eventWalkData([])).toEqual({ oprs: [], scoreSum: 0, allianceCount: 0 });
  });
});

describe("refreshOprRanks", () => {
  // two more completed events than a run fetches, out of date order, plus one upcoming
  const past = Array.from({ length: OPR_EVENTS_PER_RUN + 2 }, (_, i) => ev(`P${String(i).padStart(2, "0")}`,
    `2026-10-${String(i + 1).padStart(2, "0")}`)).reverse();
  const future = ev("FUT", "2027-01-10");
  const byDate = past.map((e) => e.code).reverse();
  const [left1, left2] = byDate.slice(OPR_EVENTS_PER_RUN); // the two events left after the first run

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
    expect(result).toEqual({ season: 2026, status: "partial", events: OPR_EVENTS_PER_RUN, eventsLeft: 2, teams: 4,
      error: null });
    const walk = await walkOf(kv);
    expect(walk.listLoadedAt).toBe(NOW);
    expect(Object.keys(walk.events).sort()).toEqual([...byDate, "FUT"].sort());
    expect(walk.events.P00).toEqual({ dateStart: "2026-10-01T00:00:00", dateEnd: "2026-10-01T00:00:00",
      fetchedAt: NOW, final: true, oprs: eventOprs(games(1)), scoreSum: 105, allianceCount: 6 });
    // each entry is [team, npOpr, qualMatches]: every team plays all three quals
    expect(walk.events.P00.oprs.map(([t, , n]) => [t, n])).toEqual([[1, 3], [2, 3], [3, 3], [4, 3]]);
    expect(walk.events[left2]).toMatchObject({ fetchedAt: null, final: false, oprs: [] });
    expect(walk.events[left2]).not.toHaveProperty("allianceCount");
  });

  it("resumes on the next run, skipping upcoming events, then has nothing to do", async () => {
    const api = fakeApi({ events: [future, ...past] });
    const kv = new FakeKV();
    await refreshOprRanks(api, kv, [2026], [], TODAY);
    api.mockClear();
    clock.mockReturnValue(NOW + 600_000);
    const result = await refreshOprRanks(api, kv, [2026], [], TODAY);
    expect(paths(api)).toEqual([`2026/matches/${left1}`, `2026/matches/${left2}`]); // no list call: it is fresh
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

  it("over every supported season it works on 2026 first, and on 2019 only when every newer season is idle", async () => {
    const seasons = config({}).seasons;
    expect(seasons).toEqual([2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019]);
    const api = fakeApi({ events: { 2026: [ev("NEW", "2026-11-01")], 2019: [ev("OLD", "2019-11-01")] } });
    let kv = new FakeKV();
    expect(await refreshOprRanks(api, kv, seasons, [], TODAY)).toMatchObject({ season: 2026, status: "done" });
    expect(paths(api)).toEqual(["2026/events", "2026/matches/NEW"]);

    api.mockClear();
    const done = { version: OPR_WALK_VERSION, listLoadedAt: NOW, events: { DONE: { dateStart: "2020-01-01",
      dateEnd: "2020-01-01", fetchedAt: 1, final: true, oprs: [] } } };
    kv = new FakeKV(Object.fromEntries(seasons.slice(0, -1).map((season) => [oprWalkKey(season),
      JSON.stringify(done)])));
    expect(await refreshOprRanks(api, kv, seasons, [], TODAY)).toMatchObject({ season: 2019, status: "done",
      events: 1 });
    expect(paths(api)).toEqual(["2019/events", "2019/matches/OLD"]);
    expect(kv.writes.map(([, key]) => key)).toEqual(["opr:2019:walk", "opr:2019"]);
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
    clock.mockReturnValue(Date.UTC(2026, 11, 20, 1));
    expect(await refreshOprRanks(api, kv, [2026], [], "2026-12-20")).toMatchObject({ status: "done", events: 1 });
    expect(paths(api)).toEqual(["2026/events", "2026/matches/LIVE"]); // the list is stale by now too
    expect((await walkOf(kv)).events.LIVE.final).toBe(false); // in its grace period
  });

  it("refreshes the event list after OPR_EVENT_LIST_REFRESH, merging codes", async () => {
    const kept = { dateStart: "2026-10-01T00:00:00", dateEnd: "2026-10-01T00:00:00", fetchedAt: 5, final: true,
      oprs: [[7, 50, 4]], scoreSum: 400, allianceCount: 8 };
    const gone = { ...kept, oprs: [[8, 90]] };
    const kv = new FakeKV({ [oprWalkKey(2026)]: JSON.stringify({ version: OPR_WALK_VERSION, listLoadedAt: NOW, events: {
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
    expect(walk.events.F).not.toHaveProperty("scoreSum"); // never fetched: no totals to carry
    expect(walk.events.D).toMatchObject({ scoreSum: 105, allianceCount: 6 });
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
    expect(walk.lastRun).toEqual({ startedAt: NOW, finishedAt: NOW, ms: 0, status: "partial",
      events: OPR_EVENTS_PER_RUN, ftcCalls: OPR_EVENTS_PER_RUN + 1, rateLimited: 0, ftcErrors: 0,
      subrequests: OPR_EVENTS_PER_RUN + 3, kvWrites: 2 });
    expect(walk.lastError).toBeNull();
    expect(Object.keys(walk)).toEqual(["version", "listLoadedAt", "events", "lastRun", "lastError"]);
    expect(walk.version).toBe(OPR_WALK_VERSION);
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
      if (code === left2) throw new ApiError(500, "boom");
      return games(1);
    } });
    clock.mockReturnValue(NOW + 600_000);
    expect(await refreshOprRanks(api, kv, [2026], calls, TODAY)).toEqual({ season: 2026, status: "error", events: 1,
      eventsLeft: null, teams: null, error: 500 });
    expect(kv.writes.slice(writes).map(([op, key]) => [op, key])).toEqual([["put", "opr:2026:walk"]]);
    const after = await walkOf(kv);
    expect(after.events).toEqual(saved.events); // left1 was fetched in this run but isn't kept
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
    expect(await walkOf(kv)).toEqual({ version: OPR_WALK_VERSION, listLoadedAt: null, events: {}, lastRun: { startedAt: NOW, finishedAt: NOW,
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

  it("with a full budget and many more events due, fetches exactly OPR_EVENTS_PER_RUN, within 2 KV writes", async () => {
    const many = Array.from({ length: 3 * OPR_EVENTS_PER_RUN }, (_, i) => ev(`M${String(i).padStart(2, "0")}`,
      new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10))); // one a day from 2026-01-01, in date order
    const api = fakeApi({ events: many, budget: 50 });
    const kv = new FakeKV();
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toMatchObject({ status: "partial",
      events: OPR_EVENTS_PER_RUN, eventsLeft: 2 * OPR_EVENTS_PER_RUN });
    expect(paths(api)).toHaveLength(OPR_EVENTS_PER_RUN + 1);
    expect(paths(api).filter((p) => p.startsWith("2026/matches/"))).toEqual(many.slice(0, OPR_EVENTS_PER_RUN)
      .map((e) => `2026/matches/${e.code}`));
    expect(api.remaining()).toBeGreaterThan(0); // the cap stopped it, not the budget
    expect(kv.writes.length).toBeLessThanOrEqual(2);
  });

  it("stops when api.remaining() runs out", async () => {
    const api = fakeApi({ events: [future, ...past], budget: 4 });
    const kv = new FakeKV();
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toMatchObject({ status: "partial", events: 3,
      eventsLeft: past.length - 3 });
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

describe("refreshOprRanks after an event ends", () => {
  const at = (day, hour = 12) => Date.UTC(2026, 11, day, hour); // a time on 2026-12-<day>, UTC
  const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
  const matchCalls = (api) => paths(api).filter((p) => p.includes("/matches/"));
  const run = async (api, kv, t) => {
    clock.mockReturnValue(t);
    return refreshOprRanks(api, kv, [2026], [], dayOf(t));
  };

  it("refetches an event whose results changed after its first post-end fetch, and the ranking follows", async () => {
    let late = []; // nothing uploaded yet when the walk first sees the event ended
    const api = fakeApi({ events: [ev("OLD", "2026-11-01"), ev("LT", "2026-12-05")],
      matches: (code) => (code === "LT" ? late : games(1)) });
    const kv = new FakeKV();
    await run(api, kv, at(6, 0)); // 00:00 UTC on the 6th: the evening of the last day in the US
    expect((await walkOf(kv)).events.LT).toMatchObject({ fetchedAt: at(6, 0), final: false, oprs: [] });
    const [team, opr] = eventOprs(games(1)).find(([, x]) => x > 0);
    expect((await ranksOf(kv)).teams).toContainEqual([team, opr, "OLD"]);

    late = games(1).slice(0, 1); // partial results, then the rest
    api.mockClear();
    expect((await run(api, kv, at(6, 0) + OPR_GRACE_REFRESH * 1000 - 1)).status).toBe("idle");
    expect(api).not.toHaveBeenCalled();
    await run(api, kv, at(6, 0) + OPR_GRACE_REFRESH * 1000);
    expect(matchCalls(api)).toEqual(["2026/matches/LT"]);
    expect((await walkOf(kv)).events.LT.oprs).toEqual(eventOprs(late));

    late = games(3);
    api.mockClear();
    await run(api, kv, at(7));
    expect(matchCalls(api)).toEqual(["2026/matches/LT"]);
    expect((await walkOf(kv)).events.LT).toMatchObject({ final: false, oprs: eventOprs(games(3)) });
    expect((await ranksOf(kv)).teams).toContainEqual([team, eventOprs(games(3)).find(([t]) => t === team)[1], "LT"]);
  });

  it("an ended event stays refetchable every OPR_GRACE_REFRESH for OPR_FINAL_GRACE_DAYS, then is final for good", async () => {
    expect([OPR_FINAL_GRACE_DAYS, OPR_GRACE_REFRESH, OPR_WALK_VERSION]).toEqual([3, 21600, 3]);
    const api = fakeApi({ events: [ev("G", "2026-12-04", "2026-12-05")] });
    const kv = new FakeKV();
    await run(api, kv, at(6));
    expect((await walkOf(kv)).events.G).toMatchObject({ fetchedAt: at(6), final: false });

    api.mockClear();
    expect((await run(api, kv, at(6) + OPR_GRACE_REFRESH * 1000 - 1)).status).toBe("idle");
    expect(api).not.toHaveBeenCalled();
    await run(api, kv, at(6) + OPR_GRACE_REFRESH * 1000);
    expect(matchCalls(api)).toEqual(["2026/matches/G"]);
    expect((await walkOf(kv)).events.G.final).toBe(false);

    api.mockClear();
    await run(api, kv, at(8, 23)); // the last day of grace
    expect(matchCalls(api)).toEqual(["2026/matches/G"]);
    expect((await walkOf(kv)).events.G).toMatchObject({ fetchedAt: at(8, 23), final: false });

    api.mockClear();
    await run(api, kv, at(9, 0)); // under OPR_GRACE_REFRESH later, but the grace period is over
    expect(matchCalls(api)).toEqual(["2026/matches/G"]);
    expect((await walkOf(kv)).events.G).toMatchObject({ fetchedAt: at(9, 0), final: true });

    api.mockClear();
    const writes = kv.writes.length;
    expect((await run(api, kv, at(9, 0) + 100 * OPR_EVENT_LIST_REFRESH * 1000)).status).toBe("idle");
    expect(api).not.toHaveBeenCalled();
    expect(kv.writes).toHaveLength(writes);
  });

  it("an event fetched on or before its end date is due as soon as it has ended", () => {
    const e = { dateStart: "2026-12-05", dateEnd: "2026-12-05", fetchedAt: at(5, 23), final: false, oprs: [] };
    const state = { version: OPR_WALK_VERSION, events: { E: e } };
    expect(dueEvents(state, "2026-12-05", at(5, 23) + 1)).toEqual([]); // live, fetched just now
    expect(dueEvents(state, "2026-12-06", at(6, 0))).toEqual(["E"]);
    expect(dueEvents({ ...state, events: { E: { ...e, fetchedAt: at(6, 0) } } }, "2026-12-06", at(6, 1)))
      .toEqual([]);
    expect(dueEvents({ ...state, events: { E: { ...e, dateEnd: null } } }, "2026-12-06", at(6, 0)))
      .toEqual(["E"]); // dateStart stands in for a missing dateEnd
    const undated = { dateStart: null, dateEnd: null, fetchedAt: at(6, 0), final: false, oprs: [] };
    expect(dueEvents({ ...state, events: { U: undated } }, "2026-12-09", at(6, 0) + OPR_LIVE_REFRESH * 1000))
      .toEqual(["U"]); // an undated event counts as live and is never final
    const api = fakeApi({ events: [{ code: "U", dateStart: null, dateEnd: null }] });
    return refreshOprRanks(api, new FakeKV(), [2026], [], "2026-12-09").then((r) => expect(r.status).toBe("done"));
  });
});

describe("refreshOprRanks repairing a walk state of an older version", () => {
  const codes = Array.from({ length: OPR_EVENTS_PER_RUN + 2 }, (_, i) => `R${String(i).padStart(2, "0")}`);
  const old = (fetchedAt = 5) => ({ listLoadedAt: NOW, events: Object.fromEntries(codes.map((code, i) => [code, {
    dateStart: `2026-10-${String(i + 1).padStart(2, "0")}`, dateEnd: `2026-10-${String(i + 1).padStart(2, "0")}`,
    fetchedAt, final: true, oprs: [[1, 5]] }])) });
  const oldKv = () => new FakeKV({ [oprWalkKey(2026)]: JSON.stringify(old()) });
  const list = codes.map((code, i) => ev(code, `2026-10-${String(i + 1).padStart(2, "0")}`));

  it("has no final events, so every ended event is due and the season isn't complete", () => {
    const state = old();
    expect(isFinal(state, state.events.R00)).toBe(false);
    expect(isComplete(state)).toBe(false);
    expect(dueEvents(state, TODAY, NOW)).toEqual(codes);
    expect(isComplete({ ...state, version: OPR_WALK_VERSION })).toBe(true);
    expect(dueEvents({ ...state, version: OPR_WALK_VERSION }, TODAY, NOW)).toEqual([]);
  });

  it("refetches OPR_EVENTS_PER_RUN events a run, storing the rest not final, until the season goes idle", async () => {
    const kv = oldKv();
    const api = fakeApi({ events: list });
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toMatchObject({ status: "partial",
      events: OPR_EVENTS_PER_RUN, eventsLeft: 2 });
    expect(paths(api)).toEqual(codes.slice(0, OPR_EVENTS_PER_RUN).map((c) => `2026/matches/${c}`));
    expect(kv.writes.map(([, key]) => key)).toEqual(["opr:2026:walk", "opr:2026"]);
    const walk = await walkOf(kv);
    expect(walk.version).toBe(OPR_WALK_VERSION);
    expect(walk.events.R00).toMatchObject({ fetchedAt: NOW, final: true, oprs: eventOprs(games(1)) });
    for (const code of codes.slice(OPR_EVENTS_PER_RUN)) {
      expect(walk.events[code]).toEqual({ ...old().events[code], final: false });
    }
    // only the refetched events, which have totals, feed the priors; the two left over add nothing
    const priors = walkPriors(walk, "2026-12-01", [1]);
    expect(priors.allianceCount).toBe(6 * OPR_EVENTS_PER_RUN);
    expect(priors.history.get(1)).toHaveLength(OPR_EVENTS_PER_RUN);

    api.mockClear();
    clock.mockReturnValue(NOW + 600_000);
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toMatchObject({ status: "done", events: 2 });
    expect(paths(api)).toEqual(codes.slice(OPR_EVENTS_PER_RUN).map((c) => `2026/matches/${c}`));

    api.mockClear();
    const writes = kv.writes.length;
    expect((await refreshOprRanks(api, kv, [2026], [], TODAY)).status).toBe("idle");
    expect(api).not.toHaveBeenCalled();
    expect(kv.writes).toHaveLength(writes);
  });

  it("an FTC error during a repair run writes the pre-run events not final, so they stay due", async () => {
    const kv = oldKv();
    const api = fakeApi({ events: list, matches: (code) => {
      if (code === "R02") throw new ApiError(429, "slow down");
      return games(1);
    } });
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toMatchObject({ status: "error", events: 2 });
    expect(kv.writes.map(([, key]) => key)).toEqual(["opr:2026:walk"]);
    const walk = await walkOf(kv);
    expect(walk.version).toBe(OPR_WALK_VERSION);
    expect(walk.events).toEqual(Object.fromEntries(Object.entries(old().events).map(([c, e]) => [c,
      { ...e, final: false }])));
    expect(dueEvents(walk, TODAY, NOW)).toEqual(codes);
  });

  it("stops at api.remaining() with many events due, within 2 KV writes", async () => {
    const kv = oldKv();
    const api = fakeApi({ events: list, budget: 4 });
    expect(await refreshOprRanks(api, kv, [2026], [], TODAY)).toMatchObject({ status: "partial", events: 4,
      eventsLeft: codes.length - 4 });
    expect(paths(api)).toHaveLength(4);
    expect(kv.writes).toHaveLength(2);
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

describe("seasonWalk", () => {
  const walk = (version) => ({ version, listLoadedAt: 0, events: {} });

  it("returns the season's walk state of this OPR_WALK_VERSION from one read", async () => {
    const kv = new FakeKV({ [oprWalkKey(2026)]: JSON.stringify(walk(OPR_WALK_VERSION)) });
    expect(await seasonWalk(kv, 2026)).toEqual(walk(3));
    expect(kv.reads).toEqual(["opr:2026:walk"]);
  });

  it("is null for a missing binding, a missing key, a throwing read or another version", async () => {
    expect(await seasonWalk(undefined, 2026)).toBeNull();
    expect(await seasonWalk(new FakeKV(), 2026)).toBeNull();
    expect(await seasonWalk({ get: async () => { throw new Error("kv down"); } }, 2026)).toBeNull();
    expect(await seasonWalk(new FakeKV({ [oprWalkKey(2026)]: JSON.stringify(walk(2)) }), 2026)).toBeNull();
    expect(await seasonWalk(new FakeKV({ [oprWalkKey(2026)]: JSON.stringify({ events: {} }) }), 2026)).toBeNull();
  });
});

describe("oprHistory", () => {
  const list = (season, teams) => [oprKey(season), JSON.stringify({ season, updatedAt: 0, teams })];

  it("gives seasonOprRank's result per season in order, with nulls where unranked, from one read each", async () => {
    const kv = new FakeKV(Object.fromEntries([list(2026, [[1, 90, "A"], [2, 80, "B"]]),
      list(2024, [[3, 70, "C"], [1, 50, "D"]])]));
    const none = { rank: null, of: null, topPercent: null, bestOpr: null, event: null };
    const seasons = await oprHistory(kv, config({}).seasons, 1);
    expect(seasons).toEqual([
      { season: 2026, ...(await seasonOprRank(kv, 2026, 1)) },
      { season: 2025, ...none },
      { season: 2024, rank: 2, of: 2, topPercent: 100, bestOpr: 50, event: "D" },
      ...[2023, 2022, 2021, 2020, 2019].map((season) => ({ season, ...none })),
    ]);
    expect(seasons[0]).toMatchObject({ rank: 1, of: 2, topPercent: 50, bestOpr: 90, event: "A" });
    expect(kv.reads.slice(0, 8)).toEqual(["opr:2026", "opr:2025", "opr:2024", "opr:2023", "opr:2022", "opr:2021",
      "opr:2020", "opr:2019"]);
  });
});
