import { describe, expect, it, vi } from "vitest";
import { API_BASE, ApiError, createClient } from "../src/ftc.js";
import {
  allianceTeams, computeOpr, eventStatus, eventSummary, isScored, parseDate, solveLinear,
  teamInfo, teamSummary, todayUtc,
} from "../src/summary.js";
import {
  EVENT_FUTURE, EVENT_PAST, MATCHES, TODAY, fakeApi, match, matchScore, scheduled, serveUpstream,
} from "./fixtures.js";

const EVENT_LIVE = { ...EVENT_PAST, code: "USMILIVE", dateStart: `${TODAY}T00:00:00`, dateEnd: "2026-12-19T00:00:00" };

const round = (x) => Number(x.toFixed(2));
const noCalls = () => vi.fn(() => { throw new Error("no calls"); });

describe("solveLinear", () => {
  it("solves with pivoting", () => {
    // first pivot is 0, forcing a row swap
    const x = solveLinear([[0, 1], [2, 1]], [3, 5]);
    expect(x[0]).toBeCloseTo(1.0);
    expect(x[1]).toBeCloseTo(3.0);
  });

  it("singular column gives zero", () => {
    expect(solveLinear([[1, 0], [0, 0]], [4, 0])).toEqual([4.0, 0.0]);
  });
});

describe("computeOpr", () => {
  it("empty", () => {
    expect(computeOpr([]).size).toBe(0);
  });

  it("recovers exact contributions", () => {
    const truth = { 1: 10, 2: 20, 3: 30, 4: 40 };
    const pairs = [[1, 2], [3, 4], [1, 3], [2, 4], [1, 4], [2, 3]];
    const opr = computeOpr(pairs.map((p) => [p, p.reduce((s, t) => s + truth[t], 0)]));
    for (const [t, value] of Object.entries(truth)) expect(opr.get(Number(t))).toBeCloseTo(value, 3);
  });
});

describe("match helpers", () => {
  it("allianceTeams skips missing numbers and stations", () => {
    const m = { teams: [{ teamNumber: 1, station: "Red1" }, { teamNumber: null, station: "Red2" },
      { teamNumber: 3, station: null }, { teamNumber: 4, station: "blue1" }] };
    expect(allianceTeams(m, "red")).toEqual([1]);
    expect(allianceTeams(m, "blue")).toEqual([4]);
    expect(allianceTeams({}, "red")).toEqual([]);
  });

  it("isScored", () => {
    expect(isScored(match([1], [2], 5, 3))).toBe(true);
    expect(isScored(match([1], [2], 5, 3, { posted: false }))).toBe(false);
    expect(isScored(match([1], [2], null, 3))).toBe(false);
    const started = match([1], [2], 5, 3, { posted: false });
    started.actualStartTime = "2026-11-01T09:00:00";
    expect(isScored(started)).toBe(true);
  });

  it("parseDate", () => {
    expect(parseDate("2026-11-01T00:00:00")).toBe("2026-11-01");
    expect(parseDate("2026-11-01T00:00:00Z")).toBe("2026-11-01");
    expect(parseDate("2026-11-01")).toBe("2026-11-01");
    expect(parseDate("2026-11-01T09:30:15.250")).toBe("2026-11-01");
    expect(parseDate(null)).toBeNull();
    expect(parseDate(undefined)).toBeNull();
    expect(parseDate("not a date")).toBeNull();
    expect(parseDate("2026-02-30T00:00:00")).toBeNull();
    expect(parseDate("2026-11-01T24:00:00")).toBeNull();
  });

  it("eventStatus", () => {
    const ev = (start, end = null) => ({ dateStart: start, dateEnd: end });
    expect(eventStatus(ev("2027-01-10T00:00:00"), TODAY)).toBe("upcoming");
    expect(eventStatus(ev("2026-11-01T00:00:00", "2026-11-02T00:00:00"), TODAY)).toBe("completed");
    expect(eventStatus(ev("2026-12-17T00:00:00", "2026-12-19T00:00:00"), TODAY)).toBe("live");
    expect(eventStatus(ev("2026-11-01T00:00:00"), TODAY)).toBe("completed"); // no end date
    expect(eventStatus(ev(null), TODAY)).toBe("live");
  });

  it("todayUtc is the current UTC date", () => {
    expect(todayUtc()).toBe(new Date().toISOString().slice(0, 10));
  });
});

describe("eventSummary", () => {
  it("upcoming event has no stats and skips api", async () => {
    const s = await eventSummary(noCalls(), 2026, EVENT_FUTURE, 1, TODAY);
    expect(s.status).toBe("upcoming");
    expect(s.record).toBeNull();
    expect(s.opr).toBeNull();
    expect(s.matches).toEqual([]);
  });

  it("completed event record, rank and opr", async () => {
    const s = await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY);
    expect(s.status).toBe("completed");
    expect(s.record).toEqual({ wins: 3, losses: 1, ties: 1 });
    expect(s.matchesPlayed).toBe(5);
    expect(s.rank).toBe(2);
    expect(s.qualRecord).toEqual({ wins: 2, losses: 1, ties: 1 });
    expect(s.teamCount).toBe(5);
    expect(s.opr).not.toBeNull();
    expect(s.oprRank).toBeGreaterThanOrEqual(1);
    expect(s.oprRank).toBeLessThanOrEqual(5);
    expect(s.city).toBe("Rochester");
  });

  it("has the expected fields and defaults", async () => {
    const s = await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY);
    expect(Object.keys(s)).toEqual(["code", "name", "type", "remote", "dateStart", "dateEnd", "venue",
      "city", "stateprov", "country", "status", "record", "rank", "teamCount", "opr", "autoOpr",
      "teleopOpr", "oprRank", "matchesPlayed", "matches", "upcomingMatches", "qualRecord"]);
    expect(s).toMatchObject({ code: "USMIQ1", type: "Qualifier", remote: false, venue: "Gym" });
    const f = await eventSummary(noCalls(), 2026, EVENT_FUTURE, 1, TODAY);
    expect(f).toMatchObject({ type: null, venue: null, city: null, rank: null, teamCount: null,
      autoOpr: null, teleopOpr: null, oprRank: null, matchesPlayed: 0 });
    expect(f).not.toHaveProperty("qualRecord");
  });

  it("team without matches or ranking", async () => {
    const s = await eventSummary(fakeApi(), 2026, EVENT_PAST, 999, TODAY);
    expect(s.record).toEqual({ wins: 0, losses: 0, ties: 0 });
    expect(s.opr).toBeNull();
    expect(s.oprRank).toBeNull();
    expect(s.rank).toBeNull();
    expect(s.teamCount).toBe(5); // from rankings
    expect(s).not.toHaveProperty("qualRecord");
  });

  it("empty rankings keep opr team count", async () => {
    const s = await eventSummary(fakeApi({ rankings: [] }), 2026, EVENT_PAST, 1, TODAY);
    expect(s.teamCount).toBe(5); // teams seen in qualification matches
    expect(s.rank).toBeNull();
  });

  it("rankings error is tolerated", async () => {
    const api = fakeApi({ rankingsError: new ApiError(500, "boom") });
    const s = await eventSummary(api, 2026, EVENT_PAST, 1, TODAY);
    expect(s.rank).toBeNull();
    expect(s.opr).not.toBeNull();
  });

  it("other rankings errors propagate", async () => {
    const api = fakeApi({ rankingsError: new TypeError("bug") });
    await expect(eventSummary(api, 2026, EVENT_PAST, 1, TODAY)).rejects.toThrow("bug");
  });

  it("missing matches and rankings lists count as empty", async () => {
    const api = vi.fn(async () => ({}));
    const s = await eventSummary(api, 2026, EVENT_PAST, 1, TODAY);
    expect(s).toMatchObject({ record: { wins: 0, losses: 0, ties: 0 }, teamCount: null, matches: [] });
  });

  it("completed events ask for the long TTL, live events do not", async () => {
    let api = fakeApi();
    await eventSummary(api, 2026, EVENT_PAST, 1, TODAY);
    expect(api.mock.calls).toEqual([
      ["2026/matches/USMIQ1", undefined, { final: true }],
      ["2026/rankings/USMIQ1", undefined, { final: true }],
      ["2026/scores/USMIQ1/qual", undefined, { final: true }],
    ]);
    api = fakeApi();
    await eventSummary(api, 2026, EVENT_LIVE, 1, TODAY);
    expect(api.mock.calls).toEqual([
      ["2026/matches/USMILIVE", undefined, { final: false }],
      ["2026/rankings/USMILIVE", undefined, { final: false }],
      ["2026/scores/USMILIVE/qual", undefined, { final: false }],
      ["2026/schedule/USMILIVE", { tournamentLevel: "qual", teamNumber: 1 }, { final: false }],
    ]);
  });

  it("completed event lists team matches", async () => {
    const api = fakeApi();
    const s = await eventSummary(api, 2026, EVENT_PAST, 1, TODAY);
    expect(api.mock.calls.filter(([path]) => path.includes("/matches/"))).toHaveLength(1);
    const ms = s.matches;
    expect(ms).toHaveLength(5); // unscored and team-less matches left out
    expect(ms[0]).toEqual({ name: "Qualification 1", level: "Qual", alliance: "red", partners: [2],
      opponents: [3, 4], redScore: 100, blueScore: 50, result: "W" });
    expect(ms[1].result).toBe("L");
    expect(ms[1].partners).toEqual([3]);
    expect(ms[1].name).toBe("Match 2");
    expect([ms[2].result, ms[2].redScore, ms[2].blueScore]).toEqual(["T", 70, 70]);
    expect(ms[3].alliance).toBe("blue");
    expect(ms[3].partners).toEqual([4]);
    expect(ms[3].opponents).toEqual([2, 3]);
    expect(ms[3].result).toBe("W");
    expect(ms[4].level).toBe("Playoff");
    expect(ms[4].name).toBe("Match 1");
    const counts = { wins: 0, losses: 0, ties: 0 };
    for (const m of ms) counts[{ W: "wins", L: "losses", T: "ties" }[m.result]] += 1;
    expect(counts).toEqual(s.record);
  });

  it("match name falls back like Python's f-string when matchNumber is missing", async () => {
    const api = fakeApi({ matches: [match([1], [2], 5, 3)] });
    const s = await eventSummary(api, 2026, EVENT_PAST, 1, TODAY);
    expect(s.matches[0].name).toBe("Match None");
  });

  it("matches list quals before playoffs in api order", async () => {
    const matches = [
      match([1, 2], [3, 4], 90, 10, { level: "PLAYOFF", matchNumber: 1 }),
      match([1, 2], [3, 4], 10, 90, { level: "QUAL", matchNumber: 7 }),
      match([1, 2], [3, 4], 50, 60, { level: "PLAYOFF", matchNumber: 2 }),
      match([1, 2], [3, 4], 30, 20, { matchNumber: 8 }),
    ];
    const s = await eventSummary(fakeApi({ matches }), 2026, EVENT_PAST, 1, TODAY);
    expect(s.matches.map((m) => [m.level, m.name])).toEqual([
      ["Qual", "Match 7"], ["Qual", "Match 8"], ["Playoff", "Match 1"], ["Playoff", "Match 2"],
    ]);
  });

  it("qualification is decided by tournamentLevel, case-insensitive", async () => {
    const matches = [
      match([1, 2], [3, 4], 90, 10, { level: "qual", matchNumber: 1 }),
      match([1, 2], [3, 4], 90, 10, { level: null, matchNumber: 2 }),
    ];
    const s = await eventSummary(fakeApi({ matches }), 2026, EVENT_PAST, 1, TODAY);
    expect(s.matches.map((m) => m.level)).toEqual(["Qual", "Playoff"]);
  });

  it("practice matches are left out of the record and match list, case-insensitive", async () => {
    const real = [
      match([1, 2], [3, 4], 90, 10, { matchNumber: 1 }), // W
      match([1, 3], [2, 4], 20, 80, { matchNumber: 2 }), // L
      match([2, 3], [1, 4], 40, 60, { matchNumber: 3 }),
      match([1, 2], [3, 4], 50, 50, { level: "PLAYOFF", matchNumber: 1 }), // T
    ];
    const practice = [
      match([1, 2], [3, 4], 200, 0, { level: "PRACTICE", matchNumber: 1 }),
      match([1, 3], [2, 4], 0, 200, { level: "practice", matchNumber: 2 }),
    ];
    const s = await eventSummary(fakeApi({ matches: [...practice, ...real] }), 2026, EVENT_PAST, 1, TODAY);
    expect(s.matchesPlayed).toBe(4);
    expect(s.record).toEqual({ wins: 2, losses: 1, ties: 1 });
    expect(s.matches.map((m) => [m.level, m.name])).toEqual([
      ["Qual", "Match 1"], ["Qual", "Match 2"], ["Qual", "Match 3"], ["Playoff", "Match 1"],
    ]);
    const without = await eventSummary(fakeApi({ matches: real }), 2026, EVENT_PAST, 1, TODAY);
    expect(s.opr).not.toBeNull();
    expect([s.opr, s.oprRank]).toEqual([without.opr, without.oprRank]);
  });

  it("an event with 2 practice, 2 qual and 1 playoff match counts 3", async () => {
    const matches = [
      match([1, 2], [3, 4], 200, 0, { level: "PRACTICE", matchNumber: 1 }),
      match([1, 2], [3, 4], 0, 200, { level: "Practice", matchNumber: 2 }),
      match([1, 2], [3, 4], 90, 10, { matchNumber: 1 }),
      match([1, 3], [2, 4], 20, 80, { matchNumber: 2 }),
      match([1, 2], [3, 4], 70, 30, { level: "PLAYOFF", matchNumber: 1 }),
    ];
    const s = await eventSummary(fakeApi({ matches }), 2026, EVENT_PAST, 1, TODAY);
    expect(s.matchesPlayed).toBe(3);
    expect(s.record).toEqual({ wins: 2, losses: 1, ties: 0 });
    expect(s.matches.map((m) => m.level)).toEqual(["Qual", "Qual", "Playoff"]);
  });
});

describe("live event upcoming matches", () => {
  // Every team scores a fixed amount in each qual match: OPRs at the event are exactly these
  const TRUTH = { 1: 10, 2: 20.25, 3: 30, 4: 40.5 };
  const sum = (ts) => ts.reduce((s, t) => s + TRUTH[t], 0);
  const played = [[[1, 2], [3, 4], 1], [[1, 3], [2, 4], 2], [[1, 4], [2, 3], 3]]
    .map(([r, b, n]) => match(r, b, sum(r), sum(b), { matchNumber: n }));
  const live = (opts, team = 1) => {
    const api = fakeApi({ matches: played, ...opts });
    return { api, run: () => eventSummary(api, 2026, EVENT_LIVE, team, TODAY) };
  };

  it("makes one schedule call with the qual level, the team and the short TTL", async () => {
    const { api, run } = live({});
    await run();
    const calls = api.mock.calls.filter(([path]) => path.includes("/schedule/"));
    expect(calls).toEqual([["2026/schedule/USMILIVE", { tournamentLevel: "qual", teamNumber: 1 }, { final: false }]]);
  });

  it("completed and upcoming events make no schedule call and return upcomingMatches: []", async () => {
    const api = fakeApi({ schedule: [scheduled(9, [1, 2], [3, 4])] });
    const done = await eventSummary(api, 2026, EVENT_PAST, 1, TODAY);
    expect(done.upcomingMatches).toEqual([]);
    const future = await eventSummary(api, 2026, EVENT_FUTURE, 1, TODAY);
    expect(future.upcomingMatches).toEqual([]);
    expect(api.mock.calls.some(([path]) => path.includes("/schedule/"))).toBe(false);
  });

  it("lists unscored qual matches with the team, sorted by matchNumber", async () => {
    const schedule = [
      scheduled(7, [3, 4], [2, 1]),
      scheduled(2, [1, 3], [2, 4]), // already scored
      scheduled(5, [2, 1], [3, 4], { description: null }),
      scheduled(6, [2, 3], [4, 5]), // team not playing
      scheduled(4, [1, 2], [3, 4], { level: "PLAYOFF" }),
    ];
    const { run } = live({ schedule });
    const s = await run();
    expect(s.upcomingMatches.map((m) => m.matchNumber)).toEqual([5, 7]);
    expect(s.upcomingMatches[0]).toEqual({ name: "Match 5", level: "Qual", matchNumber: 5, alliance: "red",
      partners: [2], opponents: [3, 4], predictedRed: round(sum([2, 1])), predictedBlue: round(sum([3, 4])) });
    expect(s.upcomingMatches[1]).toMatchObject({ name: "Qualification 7", alliance: "blue", partners: [2],
      opponents: [3, 4] });
    expect(s.matches).toHaveLength(3); // played matches unchanged
  });

  it("a scored playoff with the same number does not hide a qual match", async () => {
    const matches = [...played, match([1, 2], [3, 4], 90, 10, { level: "PLAYOFF", matchNumber: 8 })];
    const { run } = live({ matches, schedule: [scheduled(8, [1, 2], [3, 4])] });
    expect((await run()).upcomingMatches.map((m) => m.matchNumber)).toEqual([8]);
  });

  it("predicts each alliance as the round2 sum of its teams' OPRs", async () => {
    const { run } = live({ schedule: [scheduled(9, [1, 4], [2, 3])] });
    const [m] = (await run()).upcomingMatches;
    expect(m.predictedRed).toBe(Number((TRUTH[1] + TRUTH[4]).toFixed(2)));
    expect(m.predictedBlue).toBe(Number((TRUTH[2] + TRUTH[3]).toFixed(2)));
    expect([m.predictedRed, m.predictedBlue]).toEqual([50.5, 50.25]);
  });

  it("counts a negative OPR as 0 in the prediction and keeps the team's own OPR signed", async () => {
    const truth = { ...TRUTH, 1: -5 };
    const total = (ts) => ts.reduce((s, t) => s + truth[t], 0);
    const matches = [[[1, 2], [3, 4], 1], [[1, 3], [2, 4], 2], [[1, 4], [2, 3], 3]]
      .map(([r, b, n]) => match(r, b, total(r), total(b), { matchNumber: n }));
    const api = fakeApi({ matches, schedule: [scheduled(9, [1, 4], [2, 3])] });
    const s = await eventSummary(api, 2026, EVENT_LIVE, 1, TODAY);
    expect(s.opr).toBe(-5);
    const [m] = s.upcomingMatches;
    expect(m.predictedRed).toBe(round(0 + truth[4]));
    expect(m.predictedBlue).toBe(round(truth[2] + truth[3]));
    expect([m.predictedRed, m.predictedBlue]).toEqual([40.5, 50.25]);
  });

  it("predictions are null when any team lacks an OPR or an alliance is empty", async () => {
    const schedule = [scheduled(9, [1, 2], [3, 99]), scheduled(10, [1, 2], [])];
    const { run } = live({ schedule });
    const s = await run();
    expect(s.upcomingMatches.map((m) => [m.predictedRed, m.predictedBlue])).toEqual([[null, null], [null, null]]);
  });

  it("a schedule ApiError keeps the other stats and gives upcomingMatches: []", async () => {
    const plain = await live({ schedule: [] }).run();
    const s = await live({ scheduleError: new ApiError(500, "boom") }).run();
    expect(s.upcomingMatches).toEqual([]);
    expect(s).toEqual(plain);
    expect(s.record).toEqual({ wins: 1, losses: 2, ties: 0 });
    expect(s.opr).toBe(10);
    expect(s.matches).toHaveLength(3);
  });

  it("other schedule errors propagate", async () => {
    await expect(live({ scheduleError: new TypeError("bug") }).run()).rejects.toThrow("bug");
  });

  it("a missing schedule key counts as an empty list", async () => {
    const base = fakeApi({ matches: played });
    const api = vi.fn(async (path, params) => (path.includes("/schedule/") ? {} : base(path, params)));
    expect((await eventSummary(api, 2026, EVENT_LIVE, 1, TODAY)).upcomingMatches).toEqual([]);
  });
});

describe("teamSummary planner", () => {
  const completed = (n) => ({ ...EVENT_PAST, code: `C${n}`, dateStart: `2026-10-0${n}T00:00:00`, dateEnd: null });
  const liveEv = (n) => ({ ...EVENT_LIVE, code: `L${n}`, dateStart: `2026-12-1${n}T00:00:00` });
  const withStats = (s) => s.events.filter((e) => e.record).map((e) => e.code);

  /** fakeApi with a remaining() budget that every call spends 3 of. */
  function budgeted(budget, events) {
    const base = fakeApi({ events });
    const api = vi.fn(async (path, params) => {
      budget -= 3;
      return base(path, params);
    });
    api.remaining = () => budget;
    return api;
  }

  it("costs a live event 12 subrequests and a completed one 9, stopping at the first that doesn't fit", async () => {
    const events = [completed(1), liveEv(7)];
    const cases = [[11, []], [12, ["L7"]], [20, ["L7"]], [21, ["C1", "L7"]]];
    for (const [budget, codes] of cases) {
      const s = await teamSummary(budgeted(budget + 6, events), 2026, 1, TODAY); // 6 for teams and events
      expect(withStats(s)).toEqual(codes);
    }
  });

  it("plans live events first when the budget is short, and returns events in date order", async () => {
    const events = [liveEv(8), completed(3), completed(1), liveEv(7), completed(2), completed(4), EVENT_FUTURE];
    const api = fakeApi({ events }); // no remaining(): the local count starts at 44
    const s = await teamSummary(api, 2026, 1, TODAY);
    expect(s.events.map((e) => e.code)).toEqual(["C1", "C2", "C3", "C4", "L7", "L8", "USMIQ9"]);
    expect(withStats(s)).toEqual(["C1", "C2", "L7", "L8"]); // 12 + 12 + 9 + 9 = 42
    const firstMatches = api.mock.calls.map(([p]) => p).filter((p) => p.includes("/matches/"));
    expect(firstMatches).toEqual(["2026/matches/L7", "2026/matches/L8", "2026/matches/C1", "2026/matches/C2"]);
    expect(s.events.slice(2, 4).map((e) => e.upcomingMatches)).toEqual([[], []]);
  });
});

describe("auto and teleop OPR", () => {
  // Each team scores fixed auto and teleop points in every match it plays
  const AUTO = { 1: 5, 2: 10, 3: 15, 4: 20 };
  const TELEOP = { 1: 30, 2: 40, 3: 50, 4: 60 };
  const PAIRS = [[[1, 2], [3, 4]], [[1, 3], [2, 4]], [[1, 4], [2, 3]]];
  const sum = (ts, by) => ts.reduce((s, t) => s + by[t], 0);
  const phaseMatches = () => PAIRS.map(([r, b], i) => match(r, b,
    sum(r, AUTO) + sum(r, TELEOP), sum(b, AUTO) + sum(b, TELEOP), { matchNumber: i + 1 }));
  const phaseScores = () => PAIRS.map(([r, b], i) => matchScore(i + 1,
    [sum(r, AUTO), sum(r, TELEOP)], [sum(b, AUTO), sum(b, TELEOP)]));
  const summary = (opts, team = 1) => eventSummary(fakeApi({ matches: phaseMatches(), scores: phaseScores(),
    ...opts }), 2026, EVENT_PAST, team, TODAY);

  it("recovers exact per-team auto and teleop contributions", async () => {
    for (const t of [1, 2, 3, 4]) {
      const s = await summary({}, t);
      expect([s.autoOpr, s.teleopOpr]).toEqual([AUTO[t], TELEOP[t]]);
      expect(s.opr).toBe(AUTO[t] + TELEOP[t]);
    }
  });

  it("an ApiError from the scores call leaves phase OPRs null and the rest unchanged", async () => {
    const plain = await summary({});
    const s = await summary({ scoresError: new ApiError(404, "no scores") });
    expect([s.autoOpr, s.teleopOpr]).toEqual([null, null]);
    expect({ ...s, autoOpr: plain.autoOpr, teleopOpr: plain.teleopOpr }).toEqual(plain);
    expect(s.opr).toBe(35);
    expect(s.rank).toBe(2);
    expect(s.record).toEqual({ wins: 0, losses: 2, ties: 1 });
  });

  it("other scores errors propagate", async () => {
    await expect(summary({ scoresError: new TypeError("bug") })).rejects.toThrow("bug");
  });

  it("missing matchScores, alliances or fields give null", async () => {
    const base = fakeApi({ matches: phaseMatches() });
    const answer = (scores) => vi.fn(async (path, params) => (path.includes("/scores/") ? scores : base(path, params)));
    const cases = [
      {},
      { matchScores: phaseScores().map((d) => ({ ...d, alliances: undefined })) },
      { matchScores: phaseScores().map((d) => ({ ...d, alliances: d.alliances.map((a) => ({ alliance: a.alliance })) })) },
      { matchScores: phaseScores().map((d) => ({ ...d, alliances: d.alliances.map((a) => ({ ...a, alliance: undefined })) })) },
    ];
    for (const scores of cases) {
      const s = await eventSummary(answer(scores), 2026, EVENT_PAST, 1, TODAY);
      expect([s.autoOpr, s.teleopOpr]).toEqual([null, null]);
      expect(s.opr).toBe(35);
    }
  });

  it("uses whichever phase field is present", async () => {
    const scores = phaseScores().map((d) => ({ ...d,
      alliances: d.alliances.map(({ teleopPoints, ...a }) => a) }));
    const s = await summary({ scores });
    expect([s.autoOpr, s.teleopOpr]).toEqual([5, null]);
  });

  it("skips qual matches without a score detail or a matchNumber", async () => {
    const matches = [...phaseMatches(),
      match([1, 2], [3, 4], 500, 500, { matchNumber: 9 }), // no detail entry
      match([1, 2], [3, 4], 500, 500)]; // matchNumber null
    const scores = [...phaseScores(), { ...matchScore(null, [400, 400], [0, 0]) }];
    const s = await summary({ matches, scores });
    expect([s.autoOpr, s.teleopOpr]).toEqual([5, 30]);
  });

  it("matches the alliance colour case-insensitively and skips alliances without teams", async () => {
    const scores = phaseScores().map((d) => ({ ...d,
      alliances: [{ ...d.alliances[0], alliance: "RED" }, { ...d.alliances[1], alliance: "blue" }] }));
    const s = await summary({ scores });
    expect([s.autoOpr, s.teleopOpr]).toEqual([5, 30]);
    const matches = [...phaseMatches(), match([], [], 0, 0, { matchNumber: 4 })];
    const t = await summary({ matches, scores: [...phaseScores(), matchScore(4, [99, 99], [99, 99])] });
    expect([t.autoOpr, t.teleopOpr]).toEqual([5, 30]);
  });

  it("ignores playoff matches even when their number matches a qual detail", async () => {
    const matches = [...phaseMatches(), match([1, 3], [2, 4], 0, 200, { level: "PLAYOFF", matchNumber: 1 })];
    const s = await summary({ matches });
    expect([s.autoOpr, s.teleopOpr]).toEqual([5, 30]);
  });

  it("stats take the season-latest phase OPRs from the latestOpr event", async () => {
    const events = [
      { ...EVENT_PAST, code: "E2", dateStart: "2026-11-08T00:00:00", dateEnd: null },
      { ...EVENT_PAST, code: "E1" },
      { ...EVENT_PAST, code: "E3", dateStart: "2026-11-15T00:00:00", dateEnd: null },
    ];
    const base = fakeApi({ events });
    const scoresFor = { E1: phaseScores(), E2: phaseScores().map((d) => ({ ...d, alliances: d.alliances
      .map((a) => ({ ...a, autoPoints: a.autoPoints * 2, teleopPoints: a.teleopPoints * 2 })) })) };
    const api = vi.fn(async (path, params) => {
      const code = path.split("/")[2];
      if (path.includes("/matches/")) return { matches: code === "E3" ? [] : phaseMatches() };
      if (path.includes("/scores/")) {
        if (code === "E2" && api.e2Fails) throw new ApiError(500, "boom");
        return { matchScores: scoresFor[code] ?? [] };
      }
      return base(path, params);
    });
    let s = await teamSummary(api, 2026, 1, TODAY);
    expect(s.events.map((e) => [e.code, e.opr, e.autoOpr, e.teleopOpr])).toEqual([
      ["E1", 35, 5, 30], ["E2", 35, 10, 60], ["E3", null, null, null]]);
    expect(s.stats).toMatchObject({ latestOpr: 35, latestAutoOpr: 10, latestTeleopOpr: 60 });

    api.e2Fails = true; // the latest event with an OPR has no phase OPRs, the earlier one does
    s = await teamSummary(api, 2026, 1, TODAY);
    expect(s.events[0].autoOpr).toBe(5);
    expect(s.stats).toMatchObject({ latestOpr: 35, latestAutoOpr: null, latestTeleopOpr: null });

    s = await teamSummary(fakeApi({ events: [EVENT_FUTURE] }), 2026, 1, TODAY);
    expect(s.stats).toMatchObject({ latestOpr: null, latestAutoOpr: null, latestTeleopOpr: null });
  });
});

describe("team", () => {
  it("caches an ended event's matches, rankings and scores for CACHE_TTL_FINAL, a live event's for CACHE_TTL", async () => {
    serveUpstream(fakeApi({ events: [EVENT_PAST, EVENT_LIVE, EVENT_FUTURE] }));
    const api = createClient({ FTC_API_USERNAME: "user", FTC_API_TOKEN: "key", CACHE_TTL: "120" });
    await teamSummary(api, 2026, 1, TODAY);
    const ttls = Object.fromEntries(caches.default.puts.map(([key, r]) => [key.url.slice(API_BASE.length + 1),
      [r.headers.get("Cache-Control"), r.headers.get("X-Cache-Ttl")]]));
    expect(ttls).toEqual({
      "2026/teams?teamNumber=1": ["max-age=120", "120"],
      "2026/events?teamNumber=1": ["max-age=120", "120"],
      "2026/matches/USMIQ1": ["max-age=86400", "86400"],
      "2026/rankings/USMIQ1": ["max-age=86400", "86400"],
      "2026/scores/USMIQ1/qual": ["max-age=86400", "86400"],
      "2026/matches/USMILIVE": ["max-age=120", "120"],
      "2026/rankings/USMILIVE": ["max-age=120", "120"],
      "2026/scores/USMILIVE/qual": ["max-age=120", "120"],
      "2026/schedule/USMILIVE?tournamentLevel=qual&teamNumber=1": ["max-age=120", "120"],
    });
  });

  it("teamInfo not registered", async () => {
    await expect(teamInfo(fakeApi({ teams: [] }), 2026, 42)).rejects.toMatchObject({
      status: 404, message: "Team 42 is not registered for the 2026 season.",
    });
    await expect(teamInfo(vi.fn(async () => ({})), 2026, 42)).rejects.toMatchObject({ status: 404 });
  });

  it("teamSummary sorts events and totals", async () => {
    const s = await teamSummary(fakeApi(), 2026, 1, TODAY);
    expect(s.season).toBe(2026);
    expect(s.team.number).toBe(1);
    expect(s.team.name).toBe("Bots");
    expect(s.team.school).toBeNull();
    expect(s.events.map((e) => e.code)).toEqual(["USMIQ1", "USMIQ9"]);
    const st = s.stats;
    expect(st.record).toEqual({ wins: 3, losses: 1, ties: 1 });
    expect(st.eventsPlayed).toBe(1);
    expect(st.eventsUpcoming).toBe(1);
    expect(st.bestOpr).toBe(s.events[0].opr);
    expect(st.latestOpr).toBe(st.bestOpr);
    expect(st.avgOpr).toBe(st.bestOpr);
  });

  it("teamSummary without events", async () => {
    const s = await teamSummary(fakeApi({ events: [] }), 2026, 1, TODAY);
    expect(s.events).toEqual([]);
    expect(s.stats.bestOpr).toBeNull();
    expect(s.stats.avgOpr).toBeNull();
  });

  it("teamSummary treats a missing events list or dateStart as empty and defaults today", async () => {
    const api = vi.fn(async (path) => (path.endsWith("/teams") ? { teams: [{ teamNumber: 1 }] } : {}));
    expect((await teamSummary(api, 2026, 1)).events).toEqual([]);
    const events = [{ ...EVENT_FUTURE, code: "B" }, { code: "A", dateStart: null }, { ...EVENT_FUTURE, code: "C" }];
    const s = await teamSummary(fakeApi({ events }), 2026, 1, TODAY);
    expect(s.events.map((e) => e.code)).toEqual(["A", "B", "C"]); // stable within equal dates
  });

  it("aggregates OPR across events: best, latest and rounded average", async () => {
    const events = [
      { ...EVENT_PAST, code: "E2", dateStart: "2026-11-08T00:00:00", dateEnd: null },
      { ...EVENT_PAST, code: "E1" },
    ];
    const strong = [match([1, 2], [3, 4], 100, 50), match([1, 3], [2, 4], 90, 60)];
    const weak = [match([1, 2], [3, 4], 10, 50), match([1, 3], [2, 4], 20, 60)];
    const base = fakeApi({ events });
    const api = vi.fn(async (path, params) => (path.includes("/matches/")
      ? { matches: path.endsWith("E1") ? strong : weak } : base(path, params)));
    const s = await teamSummary(api, 2026, 1, TODAY);
    const [e1, e2] = s.events;
    expect([e1.code, e2.code]).toEqual(["E1", "E2"]);
    expect(s.stats.bestOpr).toBe(Math.max(e1.opr, e2.opr));
    expect(s.stats.latestOpr).toBe(e2.opr);
    expect(s.stats.avgOpr).toBe(Number(((e1.opr + e2.opr) / 2).toFixed(2)));
  });
});
