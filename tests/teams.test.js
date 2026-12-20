import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/ftc.js";
import {
  TEAM_LIST_REFRESH, TEAM_PAGES_PER_RUN, TEAM_SEARCH_LIMIT, listKey, refreshTeamList, searchTeams, trimTeam,
  walkKey,
} from "../src/teams.js";
import { FakeKV, pagedTeams, team } from "./fixtures.js";

const noCalls = () => vi.fn(() => { throw new Error("no calls"); });

/** A KV holding `teams` (API teams, trimmed as the walk stores them) as the complete list. */
function storedList(teams, loadedAt = 1) {
  return new FakeKV({ [listKey(2026)]: JSON.stringify({ loadedAt, teams: teams.map(trimTeam) }) });
}

describe("team list keys and constants", () => {
  it("names the KV keys per season and stays under the subrequest limit", () => {
    expect(listKey(2026)).toBe("teams:2026");
    expect(walkKey(2026)).toBe("teams:2026:walk");
    expect(TEAM_PAGES_PER_RUN).toBe(40);
    expect(TEAM_LIST_REFRESH).toBe(21600);
    expect(TEAM_SEARCH_LIMIT).toBe(10);
  });
});

describe("trimTeam", () => {
  it("keeps only the record fields, and nameFull only when it differs from name", () => {
    expect(trimTeam(team(25819, "Buzz Bots", "Troy High Buzz Bots"))).toEqual({ number: 25819,
      name: "Buzz Bots", city: "Troy", stateProv: "MI", country: "USA", nameFull: "Troy High Buzz Bots" });
    expect(trimTeam(team(258, null, "Full Name Only"))).toEqual({ number: 258, name: "Full Name Only",
      city: "Troy", stateProv: "MI", country: "USA" });
    expect(trimTeam(team(1, "Same", "Same"))).not.toHaveProperty("nameFull");
    expect(trimTeam(team(2, "Short", ""))).not.toHaveProperty("nameFull");
    expect(trimTeam({ teamNumber: 99, website: "x" })).toEqual({ number: 99, name: null, city: null,
      stateProv: null, country: null });
    expect(trimTeam(team(3))).not.toHaveProperty("schoolName");
  });
});

describe("refreshTeamList", () => {
  afterEach(() => vi.restoreAllMocks());

  it("one run walks every page with the Cache API off and writes the trimmed list", async () => {
    vi.spyOn(Date, "now").mockReturnValue(5000);
    const api = pagedTeams([[team(1, "A")], [team(2, "B", "Bee Full"), team(3)], [team(4)]], 3);
    const kv = new FakeKV();
    expect(await refreshTeamList(api, kv, 2026, [])).toEqual({ status: "complete", pages: 3, nextPage: null,
      pageTotal: 3, teams: 4, error: null });
    expect(api.mock.calls).toEqual([1, 2, 3].map((page) => ["2026/teams", { page }, { cache: false }]));
    const stored = await kv.get("teams:2026", "json");
    expect(stored.loadedAt).toBe(5000);
    expect(stored.teams.map((t) => t.number)).toEqual([1, 2, 3, 4]);
    expect(stored.teams[1]).toEqual({ number: 2, name: "B", city: "Troy", stateProv: "MI", country: "USA",
      nameFull: "Bee Full" });
    expect(kv.store.get("teams:2026")).not.toContain("schoolName");
    expect(kv.store.has("teams:2026:walk")).toBe(false);
    expect(kv.writes.map(([op, key]) => [op, key])).toEqual([["put", "teams:2026"], ["delete", "teams:2026:walk"]]);
  });

  it("missing pageTotal is one page", async () => {
    const api = pagedTeams([[team(1)], [team(2)]]);
    const kv = new FakeKV();
    expect((await refreshTeamList(api, kv, 2026, [])).teams).toBe(1);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("stops on an empty page", async () => {
    const api = pagedTeams([[team(1)], [], [team(3)]], 3);
    const kv = new FakeKV();
    await refreshTeamList(api, kv, 2026, []);
    expect(api).toHaveBeenCalledTimes(2);
    expect((await kv.get("teams:2026", "json")).teams.map((t) => t.number)).toEqual([1]);
  });

  it("stops on a page without a teams array", async () => {
    const api = vi.fn(async (path, { page }) => (page === 1 ? { teams: [team(1)], pageTotal: 3 }
      : { pageTotal: 3, teams: "nope" }));
    api.remaining = () => 50;
    const kv = new FakeKV();
    expect((await refreshTeamList(api, kv, 2026, [])).status).toBe("complete");
    expect(api).toHaveBeenCalledTimes(2);
    expect((await kv.get("teams:2026", "json")).teams).toHaveLength(1);
  });

  it("drops duplicate team numbers, keeping the first", async () => {
    const api = pagedTeams([[team(1, "First"), team(2)], [team(1, "Moved"), team(3)]], 2);
    const kv = new FakeKV();
    expect((await refreshTeamList(api, kv, 2026, [])).teams).toBe(3);
    const { teams } = await kv.get("teams:2026", "json");
    expect(teams.map((t) => [t.number, t.name])).toEqual([[1, "First"], [2, null], [3, null]]);
  });

  it("an unfinished walk saves its cursor and teams and leaves the complete list alone", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1e12);
    const pages = Array.from({ length: 45 }, (_, i) => [team(i + 1)]);
    const api = pagedTeams(pages, 45);
    const old = JSON.stringify({ loadedAt: 0, teams: [trimTeam(team(9999))] });
    const kv = new FakeKV({ "teams:2026": old });
    expect(await refreshTeamList(api, kv, 2026, [])).toEqual({ status: "partial", pages: 40, nextPage: 41,
      pageTotal: 45, teams: 40, error: null });
    const walk = await kv.get("teams:2026:walk", "json");
    expect(walk).toMatchObject({ startedAt: 1e12, nextPage: 41, pageTotal: 45 });
    expect(walk.teams).toHaveLength(40);
    expect(walk.teams[0]).toEqual(trimTeam(team(1)));
    expect(kv.store.get("teams:2026")).toBe(old);

    expect((await refreshTeamList(api, kv, 2026, [])).status).toBe("complete");
    expect(api.mock.calls.slice(40).map(([, params]) => params.page)).toEqual([41, 42, 43, 44, 45]);
    expect((await kv.get("teams:2026", "json")).teams).toHaveLength(45);
  });

  it("an FTC error writes only the walk key, with the cursor and teams from before the run", async () => {
    vi.spyOn(Date, "now").mockReturnValue(7000);
    const walk = { startedAt: 1, nextPage: 3, pageTotal: 9, teams: [trimTeam(team(1))] };
    const kv = new FakeKV({ "teams:2026:walk": JSON.stringify(walk) });
    const ok = pagedTeams(Array.from({ length: 9 }, (_, i) => [team(100 + i)]), 9);
    const calls = [];
    const api = vi.fn(async (path, params) => {
      calls.push({ status: params.page === 5 ? 500 : 200 });
      if (params.page === 5) throw new ApiError(500, "boom");
      return ok(path, params);
    });
    api.remaining = () => 50 - api.mock.calls.length;
    expect(await refreshTeamList(api, kv, 2026, calls)).toEqual({ status: "error", pages: 3, nextPage: 3,
      pageTotal: 9, teams: 1, error: 500 });
    expect(kv.writes.map(([op, key]) => [op, key])).toEqual([["put", "teams:2026:walk"]]);
    expect(await kv.get("teams:2026:walk", "json")).toEqual({ ...walk,
      lastRun: { startedAt: 7000, finishedAt: 7000, ms: 0, status: "error", pages: 3, ftcCalls: 3, rateLimited: 0,
        ftcErrors: 1, subrequests: 3, kvWrites: 1 },
      lastError: { at: 7000, status: 500 } });
    expect(kv.store.get("teams:2026:walk")).not.toContain("boom");

    const fresh = new FakeKV();
    const failed = [];
    const fail = vi.fn(async () => {
      failed.push({ status: 429 });
      throw new ApiError(429, "slow");
    });
    fail.remaining = () => 49;
    expect(await refreshTeamList(fail, fresh, 2026, failed)).toEqual({ status: "error", pages: 1,
      nextPage: 1, pageTotal: null, teams: 0, error: 429 });
    expect(fresh.writes).toHaveLength(1);
    expect(await fresh.get("teams:2026:walk", "json")).toMatchObject({ startedAt: 7000, nextPage: 1,
      pageTotal: null, teams: [], lastRun: { status: "error", pages: 1, ftcCalls: 1, rateLimited: 1, ftcErrors: 0,
        subrequests: 1 }, lastError: { at: 7000, status: 429 } });
  });

  it("counts only its own calls, and carries lastError from the list into the walk and back", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1e12);
    const lastError = { at: 5, status: 429 };
    const kv = new FakeKV({ "teams:2026": JSON.stringify({ loadedAt: 0, teams: [], lastError }) });
    const pages = Array.from({ length: 45 }, (_, i) => [team(i + 1)]);
    const api = pagedTeams(pages, 45);
    const calls = [{ status: 200 }]; // an earlier call on the same client
    api.mockImplementation(async (path, params) => {
      calls.push({ status: params.page === 2 ? null : 200 });
      return pagedTeams(pages, 45)(path, params);
    });
    expect((await refreshTeamList(api, kv, 2026, calls)).status).toBe("partial");
    const walk = await kv.get("teams:2026:walk", "json");
    expect(walk.lastRun).toEqual({ startedAt: 1e12, finishedAt: 1e12, ms: 0, status: "partial", pages: 40,
      ftcCalls: 40, rateLimited: 0, ftcErrors: 1, subrequests: 40, kvWrites: 1 });
    expect(walk.lastError).toEqual(lastError);

    clock.mockReturnValue(1e12 + 600_000);
    calls.length = 0;
    api.mockClear();
    expect((await refreshTeamList(api, kv, 2026, calls)).status).toBe("complete");
    const list = await kv.get("teams:2026", "json");
    expect(list.teams).toHaveLength(45);
    expect(list.lastRun).toMatchObject({ startedAt: 1e12 + 600_000, status: "complete", pages: 5, ftcCalls: 5,
      ftcErrors: 0, subrequests: 5, kvWrites: 2 });
    expect(list.lastError).toEqual(lastError);
  });

  it("an error that isn't an ApiError is rethrown", async () => {
    const api = vi.fn(async () => { throw new TypeError("bad"); });
    await expect(refreshTeamList(api, new FakeKV(), 2026, [])).rejects.toThrow("bad");
  });

  it("an empty result deletes the walk but never replaces the list", async () => {
    const old = JSON.stringify({ loadedAt: 0, teams: [trimTeam(team(5))] });
    const kv = new FakeKV({ "teams:2026": old });
    expect(await refreshTeamList(pagedTeams([[]], 1), kv, 2026, [])).toMatchObject({ status: "complete", teams: 0 });
    expect(kv.store.get("teams:2026")).toBe(old);
    expect(kv.writes).toEqual([["delete", "teams:2026:walk"]]);
  });

  it("a fresh list does nothing; a stale one starts a new walk", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000 + (TEAM_LIST_REFRESH * 1000 - 1));
    const kv = storedList([team(1), team(2)], 1_000_000);
    const api = noCalls();
    expect(await refreshTeamList(api, kv, 2026, [])).toEqual({ status: "fresh", pages: 0, nextPage: null,
      pageTotal: null, teams: 2, error: null });
    expect(api).not.toHaveBeenCalled();
    expect(kv.writes).toEqual([]);

    clock.mockReturnValue(1_000_000 + TEAM_LIST_REFRESH * 1000);
    const walk = pagedTeams([[team(3)]], 1);
    expect((await refreshTeamList(walk, kv, 2026, [])).status).toBe("complete");
    expect(walk).toHaveBeenCalledTimes(1);
    expect((await kv.get("teams:2026", "json")).teams.map((t) => t.number)).toEqual([3]);
  });

  it("a saved walk continues even when the list is fresh", async () => {
    vi.spyOn(Date, "now").mockReturnValue(10);
    const kv = storedList([team(1)], 10);
    await kv.put("teams:2026:walk", JSON.stringify({ startedAt: 1, nextPage: 2, pageTotal: 2,
      teams: [trimTeam(team(7))] }));
    const api = pagedTeams([[team(7)], [team(8)]], 2);
    expect((await refreshTeamList(api, kv, 2026, [])).status).toBe("complete");
    expect(api.mock.calls.map(([, params]) => params.page)).toEqual([2]);
    expect((await kv.get("teams:2026", "json")).teams.map((t) => t.number)).toEqual([7, 8]);
  });

  it("a missing KV binding is a 503", async () => {
    const err = await refreshTeamList(noCalls(), undefined, 2026, []).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(503);
    expect(err.message).toContain("TEAM_LIST");
  });
});

describe("searchTeams", () => {
  const TEAMS = [
    team(25819, "Buzz Bots", "Troy High Buzz Bots"),
    team(2581, "Robo Hive"),
    team(258, null, "Full Name Only"),
    team(12580, "Gear Heads", "Rochester ROBOTICS Club"),
    team(3258, "Other"),
  ];
  const search = (query, teams = TEAMS) => searchTeams(storedList(teams), 2026, query);
  const numbers = (results) => results.map((r) => r.number);

  it("number prefix", async () => {
    expect(numbers(await search("2581"))).toEqual([2581, 25819]);
  });

  it("exact number first", async () => {
    expect(numbers(await search("258"))).toEqual([258, 2581, 25819]);
    expect(numbers(await search(" 25819 "))).toEqual([25819]);
    const unsorted = [team(2590), team(25), team(259)];
    expect(numbers(await search("259", unsorted))).toEqual([259, 2590]);
  });

  it("name match is case-insensitive on name and nameFull", async () => {
    expect(numbers(await search("ROBO"))).toEqual([2581, 12580]); // name, nameFull
    expect(numbers(await search("troy high"))).toEqual([25819]); // matches only nameFull
    expect(numbers(await search("full name"))).toEqual([258]);
  });

  it("results are exactly the five fields, never nameFull", async () => {
    expect(await search("troy high")).toEqual([{ number: 25819, name: "Buzz Bots", city: "Troy",
      stateProv: "MI", country: "USA" }]);
    expect(await search("full name")).toEqual([{ number: 258, name: "Full Name Only", city: "Troy",
      stateProv: "MI", country: "USA" }]);
    expect(await search("99", [{ teamNumber: 99 }])).toEqual([{ number: 99, name: null, city: null,
      stateProv: null, country: null }]);
    expect(await search("ab", [{ nameFull: "Abc" }, { nameShort: "abd", teamNumber: 0 }]))
      .toEqual([
        { number: null, name: "Abc", city: null, stateProv: null, country: null },
        { number: 0, name: "abd", city: null, stateProv: null, country: null },
      ]);
  });

  it("capped at limit in number order", async () => {
    const teams = [];
    for (let n = 140; n > 100; n--) teams.push(team(n, `Team ${n}`)); // API order is descending
    const results = await search("team", teams);
    expect(results).toHaveLength(TEAM_SEARCH_LIMIT);
    expect(numbers(results)).toEqual(Array.from({ length: 10 }, (_, i) => 101 + i));
  });

  it("short and long queries don't read KV", async () => {
    const kv = storedList(TEAMS);
    for (const q of ["", "   ", "a", " 2 ", "x".repeat(51)]) {
      expect(await searchTeams(kv, 2026, q)).toEqual([]);
    }
    expect(kv.reads).toEqual([]);
    expect(await searchTeams(undefined, 2026, "a")).toEqual([]); // no binding needed either
    expect(await searchTeams(kv, 2026, "x".repeat(50))).toEqual([]);
    expect(kv.reads).toEqual(["teams:2026"]);
  });

  it("reads only the complete list, never the walk", async () => {
    const kv = new FakeKV({ "teams:2026:walk": JSON.stringify({ startedAt: 1, nextPage: 2, pageTotal: 2,
      teams: [trimTeam(team(25819))] }) });
    const err = await searchTeams(kv, 2026, "258").catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(503);
    expect(err.message).toContain("hasn't loaded yet");
    expect(kv.reads).toEqual(["teams:2026"]);
  });

  it("a missing KV binding is a 503 naming TEAM_LIST", async () => {
    const err = await searchTeams(undefined, 2026, "258").catch((e) => e);
    expect(err.status).toBe(503);
    expect(err.message).toContain("TEAM_LIST KV binding");
  });
});
