import { afterEach, describe, expect, it, vi } from "vitest";
import { API_BASE, ApiError, createClient } from "../src/ftc.js";
import { TEAM_LIST_TTL, TEAM_SEARCH_LIMIT, resetTeamLists, searchTeams, teamList } from "../src/teams.js";
import { pagedTeams, serveUpstream, team } from "./fixtures.js";

const ENV = { FTC_API_USERNAME: "user", FTC_API_TOKEN: "key" };

const noCalls = () => vi.fn(() => { throw new Error("no calls"); });

describe("teamList", () => {
  afterEach(() => vi.restoreAllMocks());

  it("merges every page", async () => {
    const api = pagedTeams([[team(1)], [team(2), team(3)], [team(4)]], 3);
    const teams = await teamList(api, 2026);
    expect(teams.map((t) => t.teamNumber)).toEqual([1, 2, 3, 4]);
    expect(api.mock.calls).toEqual([["2026/teams", { page: 1 }], ["2026/teams", { page: 2 }],
      ["2026/teams", { page: 3 }]]);
  });

  it("missing pageTotal is one page", async () => {
    const api = pagedTeams([[team(1)], [team(2)]]);
    expect(await teamList(api, 2026)).toHaveLength(1);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("stops on empty page", async () => {
    const api = pagedTeams([[team(1)], [], [team(3)]], 3);
    expect((await teamList(api, 2026)).map((t) => t.teamNumber)).toEqual([1]);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("stops on a page without a teams list", async () => {
    const api = vi.fn(async () => ({ pageTotal: 3 }));
    expect(await teamList(api, 2026)).toEqual([]);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("cached within ttl", async () => {
    const api = pagedTeams([[team(1)], [team(2)]], 2);
    const first = await teamList(api, 2026);
    expect(await teamList(api, 2026)).toBe(first);
    await searchTeams(api, 2026, "12");
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("is cached per season", async () => {
    const api = pagedTeams([[team(1)]], 1);
    await teamList(api, 2026);
    await teamList(api, 2025);
    expect(api.mock.calls.map(([path]) => path)).toEqual(["2026/teams", "2025/teams"]);
  });

  it("reloaded after ttl: reused at 3599 s, reloaded at 3600 s", async () => {
    const api = pagedTeams([[team(1)]], 1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    await teamList(api, 2026);
    clock.mockReturnValue(1_000_000 + 3599 * 1000);
    await teamList(api, 2026);
    expect(api).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(1_000_000 + TEAM_LIST_TTL * 1000);
    await teamList(api, 2026);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("concurrent cold loads walk pages once", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const ok = pagedTeams([[team(1)], [team(2)]], 2);
    const fetch = serveUpstream(async (path, params) => {
      if (params.page === 1) await gate; // page 1 resolves only after both callers have started
      return ok(path, params);
    });
    const api = createClient(ENV);
    const first = searchTeams(api, 2026, "team 1");
    const second = teamList(api, 2026);
    release();
    const [searched, listed] = await Promise.all([first, second]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${API_BASE}/2026/teams?page=1`, `${API_BASE}/2026/teams?page=2`]);
    expect(searched).toEqual([]);
    expect(listed.map((t) => t.teamNumber)).toEqual([1, 2]);
  });

  it("failed page is not cached", async () => {
    const ok = pagedTeams([[team(1)], [team(2)]], 2);
    const calls = [];
    const flaky = vi.fn(async (path, params) => {
      calls.push(params.page);
      if (calls.length === 2) throw new ApiError(500, "boom");
      return ok(path, params);
    });
    const [a, b] = await Promise.allSettled([teamList(flaky, 2026), teamList(flaky, 2026)]);
    expect(a.status).toBe("rejected");
    expect(a.reason.status).toBe(500);
    expect(b.reason).toBe(a.reason); // every waiter gets the same error
    expect(await teamList(flaky, 2026)).toHaveLength(2);
    expect(calls).toEqual([1, 2, 1, 2]);
  });

  it("team-list budget: stops after 50 pages and caches them", async () => {
    const pages = Array.from({ length: 80 }, (_, i) => [team(i + 1)]);
    const api = pagedTeams(pages, 80);
    const teams = await teamList(api, 2026);
    expect(api).toHaveBeenCalledTimes(50);
    expect(teams.map((t) => t.teamNumber)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(await teamList(api, 2026)).toBe(teams);
    expect(api).toHaveBeenCalledTimes(50); // a warm list makes no calls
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
  const search = (query, teams = TEAMS) => {
    resetTeamLists(); // each search sees `teams` as the season's list
    return searchTeams(pagedTeams([teams], 1), 2026, query);
  };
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

  it("name match is case-insensitive on both names", async () => {
    expect(numbers(await search("ROBO"))).toEqual([2581, 12580]); // nameShort, nameFull
    expect(numbers(await search("troy high"))).toEqual([25819]);
    expect(numbers(await search("full name"))).toEqual([258]);
  });

  it("result keys and name fallback", async () => {
    expect(await search("full name")).toEqual([{ number: 258, name: "Full Name Only", city: "Troy",
      stateProv: "MI", country: "USA" }]);
    expect((await search("buzz"))[0].name).toBe("Buzz Bots");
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

  it("short and long queries skip api", async () => {
    for (const q of ["", "   ", "a", " 2 ", "x".repeat(51)]) {
      expect(await searchTeams(noCalls(), 2026, q)).toEqual([]);
    }
    const api = pagedTeams([TEAMS], 1);
    expect(await searchTeams(api, 2026, "x".repeat(50))).toEqual([]);
    expect(api).toHaveBeenCalledTimes(1);
  });
});
