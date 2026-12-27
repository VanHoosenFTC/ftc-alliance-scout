import { describe, expect, it, vi } from "vitest";
import { API_BASE, ApiError, createClient } from "../src/ftc.js";
import {
  RECORDING_GAP_THRESHOLD, STREAM_MAX_RESOLVE, WATCH_LEAD_IN, allianceTeams, computeOpr, divisionName, eventStatus,
  eventSummary, eventVideos, eventYoutubeIds, fimavUrl, isMichigan, isScored, matchInstant, npQualAlliances, parseDate,
  parseDuration, seasonRating, solveLinear, streamSpans, teamAwards, teamEvent, teamInfo, teamSummary, todayUtc, watchUrl,
  youtubeId,
} from "../src/summary.js";
import { fieldAverage, ratedOpr, teamPrior } from "../src/rating.js";
import {
  EVENT_FUTURE, EVENT_PAST, FIMAV_CMP_PAGE, FIMAV_WF_PAGE, MATCHES, TODAY, fakeApi, match, matchScore, pageResult,
  scheduled, serveUpstream,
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

  it("npQualAlliances takes each alliance's foul points off the other alliance's final score", () => {
    const m = match([1, 2], [3, 4], 100, 50, { fouls: [5, 15] });
    const missing = { ...match([1, 3], [2, 4], 60, 40), scoreRedFoul: undefined, scoreBlueFoul: null };
    const unscored = match([1, 2], [3, 4], null, null, { posted: false, fouls: [5, 15] });
    const playoff = match([1, 2], [3, 4], 80, 20, { level: "PLAYOFF", fouls: [5, 15] });
    expect(npQualAlliances([m, missing, unscored, playoff])).toEqual([
      [[1, 2], 85], [[3, 4], 45], [[1, 3], 60], [[2, 4], 40],
    ]);
    expect(m.scoreRedFinal).toBe(100); // the input match is not changed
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

  it("opr and oprRank are npOPR; match scores and the record keep penalties", async () => {
    const fouls = [[5, 15], [20, 0], [10, 10], [0, 25], [30, 5]];
    const finals = [[100, 50], [40, 90], [70, 70], [60, 80], [55, 45]];
    const pairs = [[[1, 2], [3, 4]], [[3, 1], [2, 4]], [[1, 4], [2, 3]], [[2, 3], [1, 4]], [[2, 4], [3, 5]]];
    const fouled = pairs.map(([r, b], i) => match(r, b, ...finals[i], { fouls: fouls[i] }));
    const clean = pairs.map(([r, b], i) => match(r, b, finals[i][0] - fouls[i][1], finals[i][1] - fouls[i][0]));
    const withPenalties = pairs.map(([r, b], i) => match(r, b, ...finals[i]));
    const run = (matches) => eventSummary(fakeApi({ matches, rankings: [] }), 2026, EVENT_PAST, 1, TODAY);
    const [s, np, raw] = await Promise.all([run(fouled), run(clean), run(withPenalties)]);
    expect(s.opr).toBe(np.opr);
    expect(s.oprRank).toBe(np.oprRank);
    expect(s.teamCount).toBe(np.teamCount);
    expect(s.opr).not.toBe(raw.opr); // penalties would change it
    expect(s.matches.map((m) => [m.redScore, m.blueScore])).toEqual(finals.slice(0, 4));
    expect(s.record).toEqual(raw.record);
    expect(s.record).toEqual({ wins: 2, losses: 1, ties: 1 });
  });

  it("has the expected fields and defaults", async () => {
    const s = await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY);
    expect(Object.keys(s)).toEqual(["code", "name", "type", "remote", "dateStart", "dateEnd", "venue",
      "city", "stateprov", "country", "videos", "status", "record", "rank", "teamCount", "opr", "autoOpr",
      "teleopOpr", "oprRank", "matchesPlayed", "matches", "upcomingMatches", "rating", "qualRecord"]);
    expect(s).toMatchObject({ code: "USMIQ1", type: "Qualifier", remote: false, venue: "Gym" });
    const f = await eventSummary(noCalls(), 2026, EVENT_FUTURE, 1, TODAY);
    expect(f).toMatchObject({ type: null, venue: null, city: null, rank: null, teamCount: null,
      autoOpr: null, teleopOpr: null, oprRank: null, matchesPlayed: 0, rating: null });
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
      opponents: [3, 4], redScore: 100, blueScore: 50, result: "W", watchUrl: null });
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
      partners: [2], opponents: [3, 4], predictedRed: round(sum([2, 1])), predictedBlue: round(sum([3, 4])), ratingRed: null,
      ratingBlue: null });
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

  it("predicts npOPR sums when the scored matches have fouls", async () => {
    // Each alliance's final adds the other alliance's foul points; npOPRs stay exactly TRUTH
    const fouls = [[5, 12], [0, 30], [18, 7]];
    const matches = [[[1, 2], [3, 4], 1], [[1, 3], [2, 4], 2], [[1, 4], [2, 3], 3]]
      .map(([r, b, n], i) => match(r, b, sum(r) + fouls[i][1], sum(b) + fouls[i][0],
        { matchNumber: n, fouls: fouls[i] }));
    const api = fakeApi({ matches, schedule: [scheduled(9, [1, 4], [2, 3])] });
    const s = await eventSummary(api, 2026, EVENT_LIVE, 1, TODAY);
    expect(s.opr).toBe(TRUTH[1]);
    const [m] = s.upcomingMatches;
    expect([m.predictedRed, m.predictedBlue]).toEqual([round(TRUTH[1] + TRUTH[4]), round(TRUTH[2] + TRUTH[3])]);
    expect(s.matches[0]).toMatchObject({ redScore: sum([1, 2]) + 12, blueScore: sum([3, 4]) + 5 });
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

  it("each event route result has its own phase OPRs", async () => {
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
      if (path.includes("/scores/")) return { matchScores: scoresFor[code] ?? [] };
      return base(path, params);
    });
    const results = [];
    for (const code of ["E1", "E2", "E3"]) results.push(await teamEvent(api, 2026, 1, code, TODAY));
    expect(results.map((e) => [e.code, e.opr, e.autoOpr, e.teleopOpr])).toEqual([
      ["E1", 35, 5, 30], ["E2", 35, 10, 60], ["E3", null, null, null]]);
  });
});

describe("team", () => {
  it("caches an ended event's matches, rankings and scores for CACHE_TTL_FINAL, a live event's for CACHE_TTL", async () => {
    serveUpstream(fakeApi({ events: [EVENT_PAST, EVENT_LIVE, EVENT_FUTURE] }));
    const api = createClient({ FTC_API_USERNAME: "user", FTC_API_TOKEN: "key", CACHE_TTL: "120" });
    for (const code of ["USMIQ1", "USMILIVE", "USMIQ9"]) await teamEvent(api, 2026, 1, code, TODAY);
    const ttls = Object.fromEntries(caches.default.puts.map(([key, r]) => [key.url.slice(API_BASE.length + 1),
      [r.headers.get("Cache-Control"), r.headers.get("X-Cache-Ttl")]]));
    expect(ttls).toEqual({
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

  it("teamInfo for a team with no such season is a 404", async () => {
    await expect(teamInfo(fakeApi({ teams: [] }), 2026, 42)).rejects.toMatchObject({
      status: 404, message: "Team 42 has no 2026–27 season.",
    });
    const missing = vi.fn(async () => {
      throw new ApiError(400, 'FTC API error 400: "Malformed Parameter Format In Request : Team number 42 was not found"');
    });
    await expect(teamInfo(missing, 2019, 42)).rejects.toMatchObject({ status: 404,
      message: "Team 42 has no 2019–20 season." });
    // any other 400 passes through unchanged
    const other = new ApiError(400, "FTC API error 400: The supplied API key was not found.");
    await expect(teamInfo(vi.fn(async () => { throw other; }), 2019, 42)).rejects.toBe(other);
    await expect(teamInfo(vi.fn(async () => ({})), 2026, 42)).rejects.toMatchObject({ status: 404 });
  });

  it("teamSummary makes only the teams and events calls and lists each event's details and status", async () => {
    const api = fakeApi({ events: [EVENT_FUTURE, EVENT_LIVE, EVENT_PAST] });
    const s = await teamSummary(api, 2026, 1, TODAY);
    expect(api.mock.calls).toEqual([["2026/teams", { teamNumber: 1 }], ["2026/events", { teamNumber: 1 }]]);
    expect(Object.keys(s)).toEqual(["season", "team", "events"]);
    expect(s.season).toBe(2026);
    expect(s.team.number).toBe(1);
    expect(s.team.name).toBe("Bots");
    expect(s.team.school).toBeNull();
    expect(s.events.map((e) => [e.code, e.status])).toEqual([
      ["USMIQ1", "completed"], ["USMILIVE", "live"], ["USMIQ9", "upcoming"]]);
    expect(s.events[0]).toEqual({ code: "USMIQ1", name: "Past Qualifier", type: "Qualifier", remote: false,
      dateStart: "2026-11-01T00:00:00", dateEnd: "2026-11-01T00:00:00", venue: "Gym", city: "Rochester",
      stateprov: "MI", country: "USA", videos: [], status: "completed" });
    for (const e of s.events) {
      expect(Object.keys(e)).toEqual(["code", "name", "type", "remote", "dateStart", "dateEnd", "venue", "city",
        "stateprov", "country", "videos", "status"]);
    }
  });

  it("teamSummary without events", async () => {
    const s = await teamSummary(fakeApi({ events: [] }), 2026, 1, TODAY);
    expect(s.events).toEqual([]);
  });

  it("teamSummary treats a missing events list or dateStart as empty and defaults today", async () => {
    const api = vi.fn(async (path) => (path.endsWith("/teams") ? { teams: [{ teamNumber: 1 }] } : {}));
    expect((await teamSummary(api, 2026, 1)).events).toEqual([]);
    const events = [{ ...EVENT_FUTURE, code: "B" }, { code: "A", dateStart: null }, { ...EVENT_FUTURE, code: "C" }];
    const s = await teamSummary(fakeApi({ events }), 2026, 1, TODAY);
    expect(s.events.map((e) => e.code)).toEqual(["A", "B", "C"]); // stable within equal dates
  });
});

describe("eventVideos", () => {
  const STREAMED = {
    liveStreamUrl: "https://youtube.com/live/a",
    webcasts: ["https://youtube.com/live/a", "https://twitch.tv/b", "javascript:alert(1)", "ftp://x/y", "not a url", "", 5],
  };

  it("keeps http(s) URLs from liveStreamUrl then webcasts, without duplicates or other values", () => {
    expect(eventVideos(STREAMED)).toEqual(["https://youtube.com/live/a", "https://twitch.tv/b"]);
    expect(eventVideos({ liveStreamUrl: " http://a.tv/x ", webcasts: ["https://b.tv/y", "https://b.tv/y",
      "/relative", "http://", "data:text/html,x", null, {}, "  "] })).toEqual(["http://a.tv/x", "https://b.tv/y"]);
    expect(eventVideos({ webcasts: ["https://b.tv/y"] })).toEqual(["https://b.tv/y"]);
  });

  it("is empty with neither field, or with nothing usable in them", () => {
    expect(eventVideos({})).toEqual([]);
    expect(eventVideos({ liveStreamUrl: "", webcasts: "https://a.tv/x" })).toEqual([]);
    expect(eventVideos({ liveStreamUrl: null, webcasts: null })).toEqual([]);
  });

  it("teamSummary and teamEvent return each event's videos", async () => {
    const events = [{ ...EVENT_PAST, ...STREAMED }, EVENT_FUTURE];
    const expected = ["https://youtube.com/live/a", "https://twitch.tv/b"];
    const s = await teamSummary(fakeApi({ events }), 2026, 1, TODAY);
    expect(s.events.map((e) => [e.code, e.videos])).toEqual([["USMIQ1", expected], ["USMIQ9", []]]);
    expect((await teamEvent(fakeApi({ events }), 2026, 1, "USMIQ1", TODAY)).videos).toEqual(expected);
    expect((await teamEvent(fakeApi({ events }), 2026, 1, "USMIQ9", TODAY)).videos).toEqual([]);
  });
});

describe("teamEvent", () => {
  it("finds the event in the team's list, ignoring case, and returns its eventSummary", async () => {
    const api = fakeApi();
    const expected = await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY);
    for (const code of ["USMIQ1", "usmiq1", "UsMiQ1"]) {
      api.mockClear();
      expect(await teamEvent(api, 2026, 1, code, TODAY)).toEqual(expected);
      expect(api.mock.calls.map(([p]) => p)).toEqual(["2026/events", "2026/matches/USMIQ1",
        "2026/rankings/USMIQ1", "2026/scores/USMIQ1/qual"]);
    }
  });

  it("an upcoming event makes only the events call", async () => {
    const api = fakeApi();
    const e = await teamEvent(api, 2026, 1, "USMIQ9", TODAY);
    expect(e).toMatchObject({ code: "USMIQ9", status: "upcoming", opr: null, matches: [], upcomingMatches: [] });
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("an unknown code is a 404 naming the team, code and season after only the events call", async () => {
    const api = fakeApi();
    await expect(teamEvent(api, 2026, 1, "NOPE", TODAY)).rejects.toMatchObject({
      status: 404, message: "Team 1 is not listed at event NOPE in the 2026 season.",
    });
    expect(api).toHaveBeenCalledTimes(1);
    const empty = vi.fn(async () => ({}));
    await expect(teamEvent(empty, 2026, 1, "USMIQ1")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("teamAwards", () => {
  const award = (name, eventCode, extra = {}) => ({ awardId: 7, eventCode, name, series: 1, teamNumber: 1,
    schoolName: "Secret High", fullTeamName: "Full Bots", person: "Student Name", ...extra });
  const LATER = { ...EVENT_PAST, code: "USMICMP", name: "State Championship", dateStart: "2027-03-01T00:00:00" };

  it("calls the awards path and the summary's events call, and keeps only the four fields", async () => {
    const api = fakeApi({ awards: { awards: [award("  Inspire Award 2nd Place ", "USMIQ1", { series: 2 })] } });
    const r = await teamAwards(api, 2026, 1);
    expect(api.mock.calls).toEqual([["2026/awards/1"], ["2026/events", { teamNumber: 1 }]]);
    expect(r).toEqual({ season: 2026, team: 1, awards: [
      { name: "Inspire Award 2nd Place", series: 2, eventCode: "USMIQ1", eventName: "Past Qualifier" }] });
    expect(Object.keys(r.awards[0]).sort()).toEqual(["eventCode", "eventName", "name", "series"]);
    expect(JSON.stringify(r)).not.toMatch(/Student|Secret|Full Bots|awardId|teamNumber/);
  });

  it("matches codes ignoring case, sorts newest first with unmatched last and keeps ties in API order", async () => {
    const awards = [
      award("Unknown Award", "nope"),
      award("Design Award", "usmiq1"),
      award("Think Award", "USMIQ1"),
      award("No Code Award", 5),
      award("Inspire Award", "usmicmp"),
      award("Undated Award", "UNDATED"),
    ];
    const events = [EVENT_PAST, LATER, { code: "UNDATED", name: "Undated Event" }];
    const r = await teamAwards(fakeApi({ awards: { awards }, events }), 2026, 1);
    expect(r.awards.map((a) => [a.name, a.eventCode, a.eventName])).toEqual([
      ["Inspire Award", "usmicmp", "State Championship"],
      ["Design Award", "usmiq1", "Past Qualifier"],
      ["Think Award", "USMIQ1", "Past Qualifier"],
      ["Unknown Award", "nope", null],
      ["No Code Award", null, null],
      ["Undated Award", "UNDATED", "Undated Event"],
    ]);
  });

  it("drops awards without a name and gives series null unless a finite number", async () => {
    const awards = [null, award("", "USMIQ1"), award("   ", "USMIQ1"), award(3, "USMIQ1"),
      award("Judges Award", "USMIQ1", { series: "2" }), award("Control Award", "USMIQ1", { series: NaN })];
    const r = await teamAwards(fakeApi({ awards: { awards } }), 2026, 1);
    expect(r.awards).toEqual([
      { name: "Judges Award", series: null, eventCode: "USMIQ1", eventName: "Past Qualifier" },
      { name: "Control Award", series: null, eventCode: "USMIQ1", eventName: "Past Qualifier" },
    ]);
  });

  it("a missing or non-array awards list, or a missing events list, gives what it can", async () => {
    for (const awards of [{}, { awards: null }, { awards: "x" }, { awards: [] }]) {
      expect((await teamAwards(fakeApi({ awards }), 2026, 1)).awards).toEqual([]);
    }
    const api = vi.fn(async (path) => (path.includes("/awards/") ? { awards: [award("Think Award", "USMIQ1")] } : {}));
    expect((await teamAwards(api, 2026, 1)).awards).toEqual([
      { name: "Think Award", series: 1, eventCode: "USMIQ1", eventName: null }]);
  });

  it("an FTC error from either call propagates", async () => {
    const api = vi.fn(async () => { throw new ApiError(500, "boom"); });
    await expect(teamAwards(api, 2026, 1)).rejects.toMatchObject({ status: 500 });
  });
});

describe("youtube watch links", () => {
  const ID = "abcDEF123_-";
  const ID2 = "zyxWVU98765";

  it("youtubeId accepts watch?v=, /live/ and youtu.be/ on each accepted host", () => {
    for (const host of ["youtube.com", "www.youtube.com", "m.youtube.com"]) {
      expect(youtubeId(`https://${host}/watch?v=${ID}`)).toBe(ID);
      expect(youtubeId(`https://${host}/watch?v=${ID}&t=42s`)).toBe(ID);
      expect(youtubeId(`http://${host}/live/${ID}`)).toBe(ID);
      expect(youtubeId(`https://${host}/live/${ID}?si=share`)).toBe(ID);
    }
    expect(youtubeId(`https://youtu.be/${ID}`)).toBe(ID);
    expect(youtubeId(`https://youtu.be/${ID}?si=abc&t=5`)).toBe(ID);
    expect(youtubeId(`https://WWW.YouTube.com/watch?feature=x&v=${ID}`)).toBe(ID);
  });

  it("youtubeId rejects IDs of the wrong length or with bad characters, other hosts and non-YouTube URLs", () => {
    for (const url of [
      "https://www.youtube.com/watch?v=abcDEF123_", // 10 characters
      "https://www.youtube.com/watch?v=abcDEF123_-x", // 12 characters
      "https://www.youtube.com/watch?v=abcDEF123_!",
      "https://youtu.be/abcDEF12.45",
      `https://youtu.be/${ID}/extra`,
      `https://www.youtube.com/live/${ID}/x`,
      "https://www.youtube.com/watch",
      `https://www.youtube.com/embed/${ID}`,
      `https://music.youtube.com/watch?v=${ID}`,
      `https://youtube.com.evil.example/watch?v=${ID}`,
      `https://www.twitch.tv/${ID}`,
      `ftp://youtu.be/${ID}`,
      "not a url", null, undefined, 42,
    ]) expect(youtubeId(url), String(url)).toBeNull();
  });

  it("eventYoutubeIds keeps eventVideos order and drops duplicates and non-YouTube streams", () => {
    expect(eventYoutubeIds({ liveStreamUrl: `https://youtu.be/${ID2}`,
      webcasts: ["https://twitch.tv/x", `https://www.youtube.com/watch?v=${ID}`, `https://youtube.com/live/${ID2}`] }))
      .toEqual([ID2, ID]);
    expect(eventYoutubeIds({})).toEqual([]);
  });

  it("matchInstant reads a zone-less time in the event timezone, and an explicit Z or offset as given", () => {
    // 2026-10-31 is EDT (UTC-4); 2026-11-01 is EST (UTC-5): US DST ends at 02:00 that day
    expect(matchInstant("2026-10-31T09:05:30.7", "America/Detroit")).toBe(Date.parse("2026-10-31T13:05:30.700Z"));
    expect(matchInstant("2026-11-01T09:05:30.7", "America/Detroit")).toBe(Date.parse("2026-11-01T14:05:30.700Z"));
    expect(matchInstant("2026-11-01T09:05", "Europe/Berlin")).toBe(Date.parse("2026-11-01T08:05:00Z"));
    expect(matchInstant("2026-11-01T09:00:00Z", undefined)).toBe(Date.parse("2026-11-01T09:00:00Z"));
    expect(matchInstant("2026-11-01T09:00:00-04:00", "Asia/Tokyo")).toBe(Date.parse("2026-11-01T13:00:00Z"));
  });

  it("matchInstant is null for a missing or invalid timezone, time or date", () => {
    expect(matchInstant("2026-11-01T09:00:00", undefined)).toBeNull();
    expect(matchInstant("2026-11-01T09:00:00", "")).toBeNull();
    expect(matchInstant("2026-11-01T09:00:00", "Not/AZone")).toBeNull();
    expect(matchInstant(null, "America/Detroit")).toBeNull();
    expect(matchInstant("yesterday", "America/Detroit")).toBeNull();
    expect(matchInstant("2026-02-30T09:00:00", "America/Detroit")).toBeNull();
    expect(matchInstant("2026-11-01T25:00:00", "America/Detroit")).toBeNull();
    expect(matchInstant("2026-11-01T09:00:00+99:00", "America/Detroit")).toBeNull();
  });

  it("watchUrl subtracts the lead-in, floors fractional seconds and clamps to 0 in the first 10 s", () => {
    expect(WATCH_LEAD_IN).toBe(10);
    const start = Date.parse("2026-11-01T13:00:00Z");
    const streams = [{ id: ID, start, end: start + 3600e3 }];
    expect(watchUrl(start + 330_700, streams)).toBe(`https://www.youtube.com/watch?v=${ID}&t=320s`);
    expect(watchUrl(start + 10_999, streams)).toBe(`https://www.youtube.com/watch?v=${ID}&t=0s`);
    expect(watchUrl(start + 9_000, streams)).toBe(`https://www.youtube.com/watch?v=${ID}&t=0s`);
    expect(watchUrl(start, streams)).toBe(`https://www.youtube.com/watch?v=${ID}&t=0s`);
    expect(watchUrl(start + 11_000, streams)).toBe(`https://www.youtube.com/watch?v=${ID}&t=1s`);
    expect(watchUrl(null, streams)).toBeNull();
  });

  it("watchUrl gives null before the stream starts and after it ends; a live stream runs until now", () => {
    const start = Date.parse("2026-11-01T13:00:00Z");
    const ended = [{ id: ID, start, end: start + 3600e3 }];
    expect(watchUrl(start - 1000, ended)).toBeNull();
    expect(watchUrl(start + 3600e3 + 1, ended)).toBeNull();
    expect(watchUrl(start + 3600e3, ended)).toBe(`https://www.youtube.com/watch?v=${ID}&t=3590s`);
    const live = [{ id: ID, start, end: null }];
    expect(watchUrl(start + 60e3, live, start + 120e3)).toBe(`https://www.youtube.com/watch?v=${ID}&t=50s`);
    expect(watchUrl(start + 180e3, live, start + 120e3)).toBeNull(); // in the future of the stream
  });

  it("parseDuration reads strict ISO 8601 durations as whole seconds", () => {
    expect(parseDuration("PT10H24M50S")).toBe(37490);
    expect(parseDuration("PT45S")).toBe(45);
    expect(parseDuration("PT1H")).toBe(3600);
    expect(parseDuration("PT2M")).toBe(120);
    expect(parseDuration("P1DT2H")).toBe(93600);
    expect(parseDuration("P1D")).toBe(86400);
    expect(parseDuration("P0D")).toBe(0);
  });

  it("parseDuration is null for anything else", () => {
    for (const bad of [undefined, null, 37490, "", "P", "PT", "P1DT", "PT1.5S", "PT10H24M50.5S", "P1W", "P1Y",
      "P1M", "pt45s", "PT45s", "PT45S ", "PT45Sx", " PT45S", "PT1S2M", "T45S"]) {
      expect(parseDuration(bad)).toBeNull();
    }
  });

  describe("recording gaps", () => {
    // USMIMIQ2: YouTube left about 38 minutes of the livestream out of the recording
    const LIVE = { actualStartTime: "2026-11-21T12:51:41Z", actualEndTime: "2026-11-21T23:54:21Z" };
    const item = (duration, details = LIVE) => ({ id: ID, liveStreamingDetails: details,
      ...(duration === undefined ? {} : { contentDetails: { duration } }) });
    const q6 = matchInstant("2026-11-21T11:34:35", "America/New_York");
    const url = (t) => `https://www.youtube.com/watch?v=${ID}&t=${t}s`;
    const start = Date.parse(LIVE.actualStartTime);
    const end = Date.parse(LIVE.actualEndTime);

    it("USMIMIQ2 regression: Q6 counts back from actualEndTime - duration", () => {
      const streams = streamSpans([item("PT10H24M50S")], [ID]);
      expect(streams).toEqual([{ id: ID, start, end, ref: end - 37490e3, duration: 37490, gap: 2270, title: null }]);
      expect(watchUrl(q6, streams)).toMatch(/&t=11094s$/);
    });

    it("no gap: a duration equal to the live time gives today's offset", () => {
      const streams = streamSpans([item("PT11H2M40S")], [ID]);
      expect(streams[0].ref).toBe(start);
      expect(watchUrl(q6, streams)).toBe(url(13364));
      expect(watchUrl(q6, streamSpans([item(undefined)], [ID]))).toBe(url(13364));
    });

    it("still live: no actualEndTime counts from actualStartTime", () => {
      const streams = streamSpans([item("PT1H", { actualStartTime: LIVE.actualStartTime })], [ID]);
      expect(streams[0]).toEqual({ id: ID, start, end: null, ref: start, duration: null, title: null });
      expect(watchUrl(start + 7200e3, streams, start + 9000e3)).toBe(url(7190));
    });

    it("a gap at or below RECORDING_GAP_THRESHOLD counts from actualStartTime; one second more does not", () => {
      expect(RECORDING_GAP_THRESHOLD).toBe(60);
      expect(watchUrl(q6, streamSpans([item("PT11H1M40S")], [ID]))).toBe(url(13364)); // exactly 60 s
      expect(watchUrl(q6, streamSpans([item("PT11H2M10S")], [ID]))).toBe(url(13364)); // 30 s
      const over = streamSpans([item("PT11H1M39S")], [ID]); // 61 s
      expect(over[0].ref).toBe(start + 61e3);
      expect(watchUrl(q6, over)).toBe(url(13303));
    });

    it("a match outside the recording gets null", () => {
      const streams = streamSpans([item("PT10H24M50S")], [ID]);
      // inside the live span but before the recording's end-reference start (13:29:31Z)
      expect(watchUrl(Date.parse("2026-11-21T13:00:00Z"), streams)).toBeNull();
      expect(watchUrl(end - 37490e3 - 1000, streams)).toBeNull();
      expect(watchUrl(end - 37490e3, streams)).toBe(url(0));
      expect(watchUrl(end, streams)).toBe(url(37480));
      // after the recording ends: raw above the known duration
      const short = [{ id: ID, start, end, ref: start, duration: 600 }];
      expect(watchUrl(start + 600e3, short)).toBe(url(590));
      expect(watchUrl(start + 601e3, short)).toBeNull();
    });

    it("a missing, malformed or zero duration falls back to actualStartTime", () => {
      for (const duration of [undefined, "", "PT10H24M50.5S", "10:24:50", 37490, "P0D", "PT0S"]) {
        const streams = streamSpans([item(duration)], [ID]);
        expect(streams[0].ref).toBe(start);
        expect(watchUrl(q6, streams)).toBe(url(13364));
      }
      const badEnd = streamSpans([item("PT1H", { ...LIVE, actualEndTime: "not a time" })], [ID]);
      expect(badEnd[0]).toEqual({ id: ID, start, end: null, ref: start, duration: null, title: null });
    });
  });

  describe("eventSummary", () => {
    const DAY1 = { id: ID, liveStreamingDetails: {
      actualStartTime: "2026-10-31T13:00:00Z", actualEndTime: "2026-10-31T22:00:00Z" } };
    const DAY2 = { id: ID2, liveStreamingDetails: {
      actualStartTime: "2026-11-01T14:00:00Z", actualEndTime: "2026-11-01T22:00:00Z" } };
    const ev = { ...EVENT_PAST, timezone: "America/Detroit", liveStreamUrl: `https://youtu.be/${ID}`,
      webcasts: [`https://www.youtube.com/live/${ID2}`, "https://twitch.tv/ftc"] };
    const timed = (time, opts) => ({ ...match([1, 2], [3, 4], 10, 5, opts), actualStartTime: time });

    it("several videos: picks the video whose span holds the match, and null when none does", async () => {
      const matches = [
        timed("2026-10-31T09:05:30.7", { description: "Q1" }), // day 1, 330.7 s in
        timed("2026-11-01T09:01:00", { description: "Q2" }), // day 2 (EST), 60 s in
        timed("2026-11-01T20:00:00", { description: "Q3" }), // after day 2's stream ended
        timed(null, { description: "Q4" }),
      ];
      const api = fakeApi({ matches, videos: [DAY2, DAY1, { id: "other123456", liveStreamingDetails: {} }] });
      const s = await eventSummary(api, 2026, ev, 1, TODAY);
      expect(api.videos.mock.calls).toEqual([[[ID, ID2]]]);
      expect(Object.fromEntries(s.matches.map((m) => [m.name, m.watchUrl]))).toEqual({
        Q1: `https://www.youtube.com/watch?v=${ID}&t=320s`,
        Q2: `https://www.youtube.com/watch?v=${ID2}&t=50s`,
        Q3: null,
        Q4: null,
      });
      expect(s.videos).toEqual(eventVideos(ev));
    });

    it("the first video in eventVideos order wins when spans overlap; items without a start are skipped", async () => {
      const both = { id: ID2, liveStreamingDetails: { actualStartTime: "2026-10-31T12:00:00Z" } };
      const noStart = { id: ID, liveStreamingDetails: { scheduledStartTime: "2026-10-31T12:00:00Z" } };
      const api = fakeApi({ matches: [timed("2026-10-31T09:05:30")], videos: [both, DAY1] });
      expect((await eventSummary(api, 2026, ev, 1, TODAY)).matches[0].watchUrl)
        .toBe(`https://www.youtube.com/watch?v=${ID}&t=320s`);
      const skipped = fakeApi({ matches: [timed("2026-10-31T09:05:30")], videos: [noStart, both] });
      expect((await eventSummary(skipped, 2026, ev, 1, TODAY)).matches[0].watchUrl)
        .toBe(`https://www.youtube.com/watch?v=${ID2}&t=3920s`);
    });

    it("a missing timezone or a failed videos call leaves every watchUrl null", async () => {
      const matches = [timed("2026-10-31T09:05:30")];
      const noZone = await eventSummary(fakeApi({ matches, videos: [DAY1] }), 2026, { ...ev, timezone: undefined }, 1,
        TODAY);
      expect(noZone.matches[0].watchUrl).toBeNull();
      const failed = await eventSummary(fakeApi({ matches, videos: null }), 2026, ev, 1, TODAY);
      expect(failed.matches.map((m) => m.watchUrl)).toEqual([null]);
      expect(failed.record).toEqual({ wins: 1, losses: 0, ties: 0 });
    });

    it("makes no videos call without a YouTube stream or without a match start time", async () => {
      const noStream = fakeApi({ matches: [timed("2026-10-31T09:05:30")] });
      await eventSummary(noStream, 2026, { ...ev, liveStreamUrl: "https://twitch.tv/x", webcasts: [] }, 1, TODAY);
      expect(noStream.videos).not.toHaveBeenCalled();
      const untimed = fakeApi({ matches: [timed(null)] });
      expect((await eventSummary(untimed, 2026, ev, 1, TODAY)).matches[0].watchUrl).toBeNull();
      expect(untimed.videos).not.toHaveBeenCalled();
    });

    describe("redirecting stream links", () => {
      const FIMAV = "https://fimav.us/live/2026/USMIMIQ2";
      const redirected = { ...ev, liveStreamUrl: FIMAV, webcasts: [] };

      it("a redirector that resolves gives the matches a watchUrl; videos still lists the original URL", async () => {
        const api = fakeApi({ matches: [timed("2026-10-31T09:05:30")], videos: [DAY1], streams: { [FIMAV]: [ID] } });
        const s = await eventSummary(api, 2026, redirected, 1, TODAY);
        expect(api.resolveStream.mock.calls).toEqual([[FIMAV, { final: true }]]);
        expect(api.videos.mock.calls).toEqual([[[ID]]]);
        expect(s.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${ID}&t=320s`);
        expect(s.videos).toEqual([FIMAV]);
      });

      it("a direct YouTube URL is never passed to resolveStream; IDs keep eventVideos order without duplicates",
        async () => {
          const mixed = { ...ev, liveStreamUrl: FIMAV, webcasts: [`https://youtu.be/${ID2}`, "https://b.example/s"] };
          const api = fakeApi({ matches: [timed("2026-10-31T09:05:30")], videos: [DAY1],
            streams: { [FIMAV]: [ID], "https://b.example/s": [ID2] } });
          await eventSummary(api, 2026, mixed, 1, TODAY);
          expect(api.resolveStream.mock.calls.map(([url]) => url)).toEqual([FIMAV, "https://b.example/s"]);
          expect(api.videos.mock.calls).toEqual([[[ID, ID2]]]);
        });

      it("resolves at most STREAM_MAX_RESOLVE links per event", async () => {
        const many = { ...ev, liveStreamUrl: undefined,
          webcasts: Array.from({ length: STREAM_MAX_RESOLVE + 2 }, (_, i) => `https://r${i}.example/live`) };
        const api = fakeApi({ matches: [timed("2026-10-31T09:05:30")] });
        expect(STREAM_MAX_RESOLVE).toBe(3);
        await eventSummary(api, 2026, many, 1, TODAY);
        expect(api.resolveStream).toHaveBeenCalledTimes(STREAM_MAX_RESOLVE);
        expect(api.videos).not.toHaveBeenCalled(); // nothing resolved: no IDs
      });

      it("no played match start times: no resolution", async () => {
        const api = fakeApi({ matches: [timed(null)], streams: { [FIMAV]: [ID] } });
        await eventSummary(api, 2026, redirected, 1, TODAY);
        expect(api.resolveStream).not.toHaveBeenCalled();
      });

      it("upcoming events and the team summary make no resolution calls", async () => {
        const api = fakeApi({ events: [{ ...EVENT_FUTURE, liveStreamUrl: FIMAV }], streams: { [FIMAV]: [ID] } });
        await teamSummary(api, 2026, 1, TODAY);
        await eventSummary(api, 2026, { ...EVENT_FUTURE, liveStreamUrl: FIMAV }, 1, TODAY);
        expect(api.resolveStream).not.toHaveBeenCalled();
      });
    });

    describe("fimav.us pages", () => {
      const WF_URL = "https://fimav.us/live/2026/USMISECMPWF";
      const span = (id, title, start, end) => ({ id, snippet: { title },
        liveStreamingDetails: { actualStartTime: start, actualEndTime: end } });
      const WF = "Woodie Flowers Division";
      const MC = "Marie Curie Division";
      const title = (division, day) => `2026 MI FTC Michigan - FiM Championship SE - ${division} - ${day} (Youtube)`;
      // USMISECMPWF: a Michigan division event with no stream URL of its own
      const wfEvent = { code: "USMISECMPWF", name: "Michigan - FiM Championship SE - Woodie Flowers Division",
        divisionCode: "USMISECMP", stateprov: "MI", liveStreamUrl: null, timezone: "America/Detroit",
        dateStart: "2026-10-31T00:00:00", dateEnd: "2026-11-01T00:00:00" };
      const WF_ITEMS = [
        span("WNXJXhVf5n0", title(WF, "Practice Day"), "2026-10-30T20:00:00Z", "2026-10-30T23:00:00Z"),
        span("_T8k0-NZXe8", title(WF, "Day 1"), "2026-10-31T13:00:00Z", "2026-10-31T22:00:00Z"),
        span("KCJcjR78468", title(WF, "Day 2"), "2026-11-01T14:00:00Z", "2026-11-01T22:00:00Z"),
      ];
      const dayMatches = () => [
        timed("2026-10-31T09:05:30", { description: "Q1" }), // Day 1, EDT: 13:05:30Z
        timed("2026-11-01T09:01:00", { description: "Q2" }), // Day 2, EST: 14:01:00Z
      ];
      const links = (s) => Object.fromEntries(s.matches.map((m) => [m.name, m.watchUrl]));

      it("helpers: fimavUrl, isMichigan and divisionName", () => {
        expect(fimavUrl(2026, "USMISECMPWF")).toBe(WF_URL);
        expect(fimavUrl(2026, "A B/C")).toBe("https://fimav.us/live/2026/A%20B%2FC");
        expect(isMichigan({ stateprov: " mi ", code: "XX1" })).toBe(true);
        expect(isMichigan({ code: "usmiq1" })).toBe(true);
        expect(isMichigan({ stateprov: "OH", code: "USOHQ1" })).toBe(false);
        expect(isMichigan({})).toBe(false);
        expect(divisionName(wfEvent)).toBe(WF);
        expect(divisionName({ ...wfEvent, divisionCode: null })).toBeNull();
        expect(divisionName({ ...wfEvent, divisionCode: "" })).toBeNull();
        expect(divisionName({ ...wfEvent, name: "Woodie Flowers Division" })).toBeNull();
        expect(divisionName({ ...wfEvent, name: "Championship -  " })).toBeNull();
        expect(divisionName({ ...wfEvent, name: undefined })).toBeNull();
      });

      it("USMISECMPWF: the page's Day 1 and Day 2 videos link the matches played during them", async () => {
        const api = fakeApi({ matches: dayMatches(), videos: WF_ITEMS,
          streams: { [WF_URL]: pageResult("WNXJXhVf5n0", "_T8k0-NZXe8", "KCJcjR78468") } });
        const s = await eventSummary(api, 2026, wfEvent, 1, TODAY);
        expect(api.resolveStream.mock.calls).toEqual([[WF_URL, { final: true }]]);
        expect(api.videos.mock.calls).toEqual([[["WNXJXhVf5n0", "_T8k0-NZXe8", "KCJcjR78468"]]]);
        expect(links(s).Q1).toContain("v=_T8k0-NZXe8");
        expect(links(s).Q2).toContain("v=KCJcjR78468");
        expect(links(s).Q1).toBe("https://www.youtube.com/watch?v=_T8k0-NZXe8&t=320s");
        expect(s.videos).toEqual([]);
      });

      describe("overlapping division videos from the USMISECMP page", () => {
        // both divisions stream Day 1 at the same time; Marie Curie comes first on the page
        const items = [
          span("54EtO5LzLLU", title(MC, "Day 1"), "2026-10-31T13:00:00Z", "2026-10-31T22:00:00Z"),
          span("_T8k0-NZXe8", title(WF, "Day 1"), "2026-10-31T13:00:30Z", "2026-10-31T22:00:00Z"),
        ];
        const pageIds = pageResult("54EtO5LzLLU", "_T8k0-NZXe8");
        const run = (ev, videos = items) => eventSummary(
          fakeApi({ matches: [timed("2026-10-31T09:05:30", { description: "Q1" })], videos,
            streams: { [fimavUrl(2026, ev.code)]: pageIds } }), 2026, ev, 1, TODAY);

        it("the fixture page lists both divisions interleaved", () => {
          expect(FIMAV_CMP_PAGE).toContain(MC);
          expect(FIMAV_CMP_PAGE).toContain(WF);
          expect(FIMAV_WF_PAGE).not.toContain(MC);
        });

        it("the division event links the video whose snippet.title names its division", async () => {
          expect((await run(wfEvent)).matches[0].watchUrl)
            .toBe("https://www.youtube.com/watch?v=_T8k0-NZXe8&t=290s");
          const upper = items.map((i) => ({ ...i, snippet: { title: i.snippet.title.toUpperCase() } }));
          expect((await run(wfEvent, upper)).matches[0].watchUrl).toContain("v=_T8k0-NZXe8");
        });

        it("no title naming the division, or no divisionCode, gives null", async () => {
          const untitled = items.map(({ snippet, ...rest }) => rest);
          expect((await run(wfEvent, untitled)).matches[0].watchUrl).toBeNull();
          const both = items.map((i) => ({ ...i, snippet: { title: `${title(MC, "Day 1")} ${WF}` } }));
          expect((await run(wfEvent, both)).matches[0].watchUrl).toBeNull();
          const parent = { ...wfEvent, code: "USMISECMP", name: "Michigan - FiM Championship SE", divisionCode: null,
            liveStreamUrl: "" };
          expect((await run(parent)).matches[0].watchUrl).toBeNull();
        });

        it("one page video holding the match is used without a title", async () => {
          const one = [items[0], { ...items[1], liveStreamingDetails: { actualStartTime: "2026-11-01T13:00:00Z" } }];
          expect((await run({ ...wfEvent, divisionCode: null }, one)).matches[0].watchUrl).toContain("v=54EtO5LzLLU");
        });

        it("a direct URL holding the match first wins over page videos", async () => {
          const direct = { ...wfEvent, liveStreamUrl: "https://twitch.tv/ftc", webcasts: [`https://youtu.be/${ID}`] };
          const api = fakeApi({ matches: [timed("2026-10-31T09:05:30")], videos: [DAY1, ...items] });
          expect((await eventSummary(api, 2026, direct, 1, TODAY)).matches[0].watchUrl).toContain(`v=${ID}`);
          // the twitch link resolves to nothing, but a direct ID was found, so the page is never tried
          expect(api.resolveStream.mock.calls.map(([url]) => url)).toEqual(["https://twitch.tv/ftc"]);
        });

        it("page videos holding the match before a direct one still go through the title rule", async () => {
          const mixed = { ...wfEvent, liveStreamUrl: "https://r.example/s", webcasts: [`https://youtu.be/${ID}`] };
          const api = fakeApi({ matches: [timed("2026-10-31T09:05:30")], videos: [...items, DAY1],
            streams: { "https://r.example/s": pageIds } });
          expect((await eventSummary(api, 2026, mixed, 1, TODAY)).matches[0].watchUrl).toContain("v=_T8k0-NZXe8");
        });
      });

      it("a non-Michigan event with no stream URLs never tries fimav.us", async () => {
        const ohio = { ...wfEvent, code: "USOHCMP", stateprov: "OH" };
        const api = fakeApi({ matches: dayMatches(), videos: WF_ITEMS });
        const s = await eventSummary(api, 2026, ohio, 1, TODAY);
        expect(api.resolveStream).not.toHaveBeenCalled();
        expect(api.videos).not.toHaveBeenCalled();
        expect(s.matches.map((m) => m.watchUrl)).toEqual([null, null]);
      });

      it("OCCRA: the fimav.us URL already in liveStreamUrl is resolved once and not tried again", async () => {
        const occra = { ...EVENT_PAST, code: "USMIOCLT", timezone: "America/Detroit",
          liveStreamUrl: "https://fimav.us/live/2026/USMIOCLT" };
        const api = fakeApi({ matches: dayMatches(), videos: WF_ITEMS });
        const s = await eventSummary(api, 2026, occra, 1, TODAY);
        expect(api.resolveStream.mock.calls.map(([url]) => url)).toEqual(["https://fimav.us/live/2026/USMIOCLT"]);
        expect(s.matches.map((m) => m.watchUrl)).toEqual([null, null]);
      });

      it("a Michigan stream URL that resolves to nothing falls back to the candidate as one of the resolutions",
        async () => {
          const many = { ...wfEvent, webcasts: ["https://a.example/s", "https://b.example/s"] };
          const api = fakeApi({ matches: dayMatches(), videos: WF_ITEMS,
            streams: { [WF_URL]: pageResult("_T8k0-NZXe8", "KCJcjR78468") } });
          expect(links(await eventSummary(api, 2026, many, 1, TODAY)).Q1).toContain("v=_T8k0-NZXe8");
          expect(api.resolveStream.mock.calls.map(([url]) => url))
            .toEqual(["https://a.example/s", "https://b.example/s", WF_URL]);
          const full = { ...many, webcasts: [...many.webcasts, "https://c.example/s"] };
          const capped = fakeApi({ matches: dayMatches() });
          await eventSummary(capped, 2026, full, 1, TODAY);
          expect(capped.resolveStream).toHaveBeenCalledTimes(STREAM_MAX_RESOLVE);
          expect(capped.resolveStream.mock.calls.map(([url]) => url)).not.toContain(WF_URL);
        });
    });

    describe("recording gap log", () => {
      const live = { actualStartTime: "2026-11-21T12:51:41Z", actualEndTime: "2026-11-21T23:54:21Z" };
      const gapped = { ...ev, code: "USMIMIQ2", timezone: "America/New_York", dateStart: "2026-11-21T00:00:00",
        dateEnd: "2026-11-21T00:00:00" };
      const q6 = timed("2026-11-21T11:34:35", { description: "Q6" });
      const gapLines = (log) => log.mock.calls.map(([line]) => JSON.parse(line))
        .filter((l) => l.msg === "YouTube recording gap");

      it("logs one line per gapped video with its gapSeconds, and gives Q6 its end-referenced link", async () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        try {
          const api = fakeApi({ matches: [q6], videos: [
            { id: ID, liveStreamingDetails: live, contentDetails: { duration: "PT10H24M50S" } },
            { id: ID2, liveStreamingDetails: live, contentDetails: { duration: "PT11H2M40S" } },
          ] });
          const s = await eventSummary(api, 2026, gapped, 1, TODAY);
          expect(s.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${ID}&t=11094s`);
          expect(gapLines(log)).toEqual([
            { msg: "YouTube recording gap", event: "USMIMIQ2", video: ID, gapSeconds: 2270 }]);
        } finally {
          log.mockRestore();
        }
      });

      it("rounds gapSeconds and writes nothing for an ungapped video", async () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        try {
          const frac = { ...live, actualEndTime: "2026-11-21T23:54:21.600Z" };
          await eventSummary(fakeApi({ matches: [q6], videos: [
            { id: ID, liveStreamingDetails: frac, contentDetails: { duration: "PT10H24M50S" } }] }),
          2026, gapped, 1, TODAY);
          expect(gapLines(log).map((l) => l.gapSeconds)).toEqual([2271]);
          log.mockClear();
          await eventSummary(fakeApi({ matches: [q6], videos: [
            { id: ID, liveStreamingDetails: live, contentDetails: { duration: "PT11H2M40S" } }] }),
          2026, gapped, 1, TODAY);
          expect(log).not.toHaveBeenCalled();
        } finally {
          log.mockRestore();
        }
      });
    });

    it("upcoming rows get no watchUrl field", async () => {
      const live = { ...ev, code: "USMILIVE", dateStart: `${TODAY}T00:00:00`, dateEnd: `${TODAY}T00:00:00` };
      const api = fakeApi({ matches: [timed("2026-10-31T09:05:30", { matchNumber: 1 })], videos: [DAY1],
        schedule: [scheduled(9, [1, 2], [3, 4])] });
      const s = await eventSummary(api, 2026, live, 1, TODAY);
      expect(s.upcomingMatches).toHaveLength(1);
      expect(s.upcomingMatches[0]).not.toHaveProperty("watchUrl");
      expect(s.matches[0].watchUrl).toBe(`https://www.youtube.com/watch?v=${ID}&t=320s`);
    });
  });
});

describe("TOA watch links", () => {
  const ID = "abcDEF123_-";
  const TOA_ID = "_T8k0-NZXe8";
  const STREAM = { id: ID, liveStreamingDetails: {
    actualStartTime: "2026-11-01T13:00:00Z", actualEndTime: "2026-11-01T22:00:00Z" } };
  const ev = { ...EVENT_PAST, timezone: "America/Detroit", liveStreamUrl: `https://youtu.be/${ID}` };
  const timed = (red, blue, opts, time = "2026-11-01T09:00:00") =>
    ({ ...match(red, blue, 10, 5, opts), actualStartTime: time });
  const toaUrl = (t) => `https://www.youtube.com/watch?v=${TOA_ID}&t=${t}s`;
  const item = (level, series, number, red, blue, url, play = 1) => ({ level, series, number, play, red, blue, url });
  const withToa = (fake, items) => Object.assign(fake, { toaMatches: vi.fn(async () => items) });
  const links = (s) => Object.fromEntries(s.matches.map((m) => [m.name, m.watchUrl]));
  const COMPUTED = `https://www.youtube.com/watch?v=${ID}&t=3590s`; // 09:00 EST is 14:00Z, less the 10 s lead-in

  it("prefers TOA's URL over the computed one, and uses the highest play", async () => {
    const matches = [
      timed([1, 2], [3, 4], { description: "Q10", matchNumber: 10 }),
      timed([1, 3], [2, 4], { description: "Q11", matchNumber: 11 }),
    ];
    const api = withToa(fakeApi({ matches, videos: [STREAM] }), [
      item("Qual", 0, 10, [2, 1], [4, 3], toaUrl(100)),
      item("Qual", 0, 10, [1, 2], [3, 4], toaUrl(200), 2),
      item("Playoff", 1, 11, [1, 3], [2, 4], toaUrl(300)),
    ]);
    const s = await eventSummary(api, 2026, ev, 1, TODAY);
    expect(api.toaMatches.mock.calls).toEqual([[2026, "USMIQ1", { final: true }]]);
    expect(links(s)).toEqual({ Q10: toaUrl(200), Q11: COMPUTED });
    expect(api.videos.mock.calls).toEqual([[[ID]]]);
  });

  it("a match whose teams don't agree with FTC's keeps its computed link", async () => {
    const matches = [timed([1, 2], [3, 4], { description: "Q1", matchNumber: 1 })];
    for (const items of [
      [item("Qual", 0, 1, [1, 5], [3, 4], toaUrl(1))],
      [item("Qual", 0, 1, [1, 2], [3], toaUrl(1))],
      [item("Qual", 0, 1, [3, 4], [1, 2], toaUrl(1))],
    ]) {
      const s = await eventSummary(withToa(fakeApi({ matches, videos: [STREAM] }), items), 2026, ev, 1, TODAY);
      expect(links(s)).toEqual({ Q1: COMPUTED });
    }
  });

  it("an invalid TOA URL (dropped by toaMatches) falls back to the computed link", async () => {
    // toaMatches drops items with an invalid video_url, so the client returns none for this match
    const matches = [timed([1, 2], [3, 4], { description: "Q1", matchNumber: 1 })];
    const api = createClient({ FTC_API_USERNAME: "u", FTC_API_TOKEN: "t", TOA_API_KEY: "k" });
    vi.stubGlobal("fetch", vi.fn(async (url) => (String(url).endsWith("season_key=2627")
      ? Response.json([{ event_key: "2627-X-Q1", season_key: "2627", first_event_code: "USMIQ1" }])
      : Response.json([{ match_key: "2627-X-Q1-Q001-1", tournament_level: 1, participants: [],
        video_url: `http://www.youtube.com/watch?v=${TOA_ID}&t=5` }]))));
    const items = await api.toaMatches(2026, "USMIQ1", { final: true });
    expect(items).toEqual([]);
    const s = await eventSummary(withToa(fakeApi({ matches, videos: [STREAM] }), items), 2026, ev, 1, TODAY);
    expect(links(s)).toEqual({ Q1: COMPUTED });
  });

  it("a null result (no key, unmapped event or an error) gives today's output", async () => {
    const matches = [
      timed([1, 2], [3, 4], { description: "Q1", matchNumber: 1 }),
      timed([1, 2], [3, 4], { description: "Q2", matchNumber: 2 }, null),
    ];
    const without = await eventSummary(fakeApi({ matches, videos: [STREAM] }), 2026, ev, 1, TODAY);
    const api = withToa(fakeApi({ matches, videos: [STREAM] }), null);
    expect(await eventSummary(api, 2026, ev, 1, TODAY)).toEqual(without);
    expect(links(without)).toEqual({ Q1: COMPUTED, Q2: null });
    expect(api.toaMatches).toHaveBeenCalledTimes(1);
  });

  it("pairs a playoff match by series and match number", async () => {
    const matches = [timed([1, 2], [3, 4], { level: "PLAYOFF", description: "Match 3-1", matchNumber: 1 })];
    matches[0].series = 3;
    const api = withToa(fakeApi({ matches, videos: [STREAM] }), [
      item("Qual", 0, 1, [1, 2], [3, 4], toaUrl(1)),
      item("Playoff", 1, 1, [1, 2], [3, 4], toaUrl(2)),
      item("Playoff", 3, 1, [1, 2], [3, 4], toaUrl(3)),
    ]);
    expect(links(await eventSummary(api, 2026, ev, 1, TODAY))).toEqual({ "Match 3-1": toaUrl(3) });
  });

  it("TOA covering every played match makes no resolveStream or videos call", async () => {
    const matches = [timed([1, 2], [3, 4], { description: "Q1", matchNumber: 1 }),
      timed([2, 1], [3, 4], { description: "Q2", matchNumber: 2 })];
    const api = withToa(fakeApi({ matches, videos: [STREAM] }), [
      item("Qual", 0, 1, [1, 2], [3, 4], toaUrl(1)), item("Qual", 0, 2, [1, 2], [3, 4], toaUrl(2))]);
    const s = await eventSummary(api, 2026, { ...ev, liveStreamUrl: "https://fimav.us/live/2026/USMIQ1" }, 1, TODAY);
    expect(links(s)).toEqual({ Q1: toaUrl(1), Q2: toaUrl(2) });
    expect(api.resolveStream).not.toHaveBeenCalled();
    expect(api.videos).not.toHaveBeenCalled();
  });

  it("makes no TOA call for an upcoming event or one the team played no match at", async () => {
    const upcoming = withToa(fakeApi(), []);
    await eventSummary(upcoming, 2026, EVENT_FUTURE, 1, TODAY);
    const none = withToa(fakeApi({ matches: [timed([2, 3], [4, 5], { matchNumber: 1 })] }), []);
    await eventSummary(none, 2026, ev, 1, TODAY);
    expect(upcoming.toaMatches).not.toHaveBeenCalled();
    expect(none.toaMatches).not.toHaveBeenCalled();
  });
});

describe("ratings from the OPR walk", () => {
  // PRE: teams 1-5 at one earlier event, 300 points over 12 alliances; SAME ends on EVENT_PAST's start day
  const PRE_OPRS = [[1, 20, 3], [2, 15, 3], [3, 10, 3], [4, 5, 3], [5, 25, 2]];
  const pre = { dateStart: "2026-10-01T00:00:00", dateEnd: "2026-10-01T00:00:00", fetchedAt: 1, final: true,
    oprs: PRE_OPRS, scoreSum: 300, allianceCount: 12 };
  const WALK = { version: 3, listLoadedAt: 0, events: {
    PRE: pre,
    SAME: { ...pre, dateStart: "2026-10-30T00:00:00", dateEnd: "2026-11-01T00:00:00", oprs: [[1, 99, 9]],
      scoreSum: 9999, allianceCount: 9 },
    OLD: { ...pre, oprs: [[1, 99]], scoreSum: undefined, allianceCount: undefined }, // v2-era, not refetched
  } };
  const history = (t, fieldThen) => PRE_OPRS.filter(([n]) => n === t)
    .map(([, opr, matches]) => ({ opr, matches, end: "2026-10-01", fieldThen }));
  const pooled = [{ end: "2026-10-01", scoreSum: 300, allianceCount: 12 }];
  const priorAt = (t, start, fieldMean) => teamPrior(history(t, fieldAverage(pooled, "2026-10-01", true)),
    fieldMean, start, fieldAverage(pooled, start, false));

  it("a completed event: each team's ratedOpr with priors from events that ended before it", async () => {
    const s = await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY, WALK);
    const alliances = npQualAlliances(MATCHES.filter(isScored));
    const fieldMean = (300 + alliances.reduce((x, [, score]) => x + score, 0)) / (12 + alliances.length) / 2;
    const priors = new Map([1, 2, 3, 4, 5].map((t) => [t, priorAt(t, "2026-11-01", fieldMean)]));
    expect(s.rating).toBe(round(ratedOpr(alliances, priors, fieldMean).get(1)));
    expect(typeof s.rating).toBe("number");
    expect(s.opr).toEqual((await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY)).opr); // nothing else changes
  });

  it("accepts the walk as a promise", async () => {
    const a = await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY, WALK);
    const b = await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY, Promise.resolve(WALK));
    expect(b).toEqual(a);
  });

  describe("a live event", () => {
    const walk = { version: 3, events: { PRE: pre, OLD: WALK.events.OLD } }; // SAME has ended by TODAY: left out here
    const played = [match([1, 2], [3, 4], 40, 20, { matchNumber: 1 }), match([1, 3], [2, 4], 25, 35, { matchNumber: 2 })];
    const alliances = npQualAlliances(played);
    const fieldMean = (300 + 120) / (12 + 4) / 2;
    const priors = new Map([1, 2, 3, 4, 5].map((t) => [t, priorAt(t, TODAY, fieldMean)]));
    const rated = ratedOpr(alliances, priors, fieldMean);
    const schedule = [scheduled(5, [5, 1], [2, 3]), scheduled(6, [5, 9], [2, 3]), scheduled(7, [5, 1], [])];

    it("a team that hasn't played gets its prior, and upcoming matches get rating sums", async () => {
      const s = await eventSummary(fakeApi({ matches: played, schedule }), 2026, EVENT_LIVE, 5, TODAY, walk);
      expect(s.matchesPlayed).toBe(0);
      expect(s.rating).toBe(round(priors.get(5)));
      const [m5, m6, m7] = s.upcomingMatches;
      expect(m5).toMatchObject({ matchNumber: 5, ratingRed: round(priors.get(5) + rated.get(1)),
        ratingBlue: round(rated.get(2) + rated.get(3)) });
      expect(m5.ratingRed).toBeCloseTo(priors.get(5) + rated.get(1), 2);
      // team 9 has no history: it rates at the field mean, so it still has a rating
      expect(m6).toMatchObject({ ratingRed: round(priors.get(5) + fieldMean), ratingBlue: m5.ratingBlue });
      expect(m7).toMatchObject({ ratingRed: null, ratingBlue: null }); // an empty alliance
      expect(m5).toMatchObject({ predictedRed: null, predictedBlue: null }); // team 5 has no npOPR here
    });

    it("rating sums are null without a walk, predictions unchanged", async () => {
      const api = () => fakeApi({ matches: played, schedule });
      const s = await eventSummary(api(), 2026, EVENT_LIVE, 1, TODAY);
      const withWalk = await eventSummary(api(), 2026, EVENT_LIVE, 1, TODAY, walk);
      expect(s.rating).toBeNull();
      expect(s.upcomingMatches.map((m) => [m.ratingRed, m.ratingBlue])).toEqual([[null, null], [null, null]]);
      expect(withWalk.rating).toBe(round(rated.get(1)));
      const strip = (ms) => ms.map(({ ratingRed, ratingBlue, ...rest }) => rest);
      expect(strip(withWalk.upcomingMatches)).toEqual(strip(s.upcomingMatches));
    });
  });

  it("an upcoming event: the prior as of its start, with only the events call", async () => {
    const api = fakeApi();
    const s = await teamEvent(api, 2026, 1, "USMIQ9", TODAY, WALK);
    const pastOnly = [pooled[0], { end: "2026-11-01", scoreSum: 9999, allianceCount: 9 }];
    const fieldMean = (300 + 9999) / 21 / 2;
    const prior = teamPrior([...history(1, fieldAverage(pastOnly, "2026-10-01", true)),
      { opr: 99, matches: 9, end: "2026-11-01", fieldThen: fieldAverage(pastOnly, "2026-11-01", true) }],
    fieldMean, "2027-01-10", fieldAverage(pastOnly, "2027-01-10", false));
    expect(s.rating).toBe(round(prior));
    expect(api.mock.calls.map(([path]) => path)).toEqual(["2026/events"]);
  });

  it("is null with no walk, nothing pooled, or a walk that throws while building", async () => {
    expect((await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY)).rating).toBeNull();
    expect((await teamEvent(fakeApi(), 2026, 1, "USMIQ1", TODAY)).rating).toBeNull();
    const empty = { version: 3, events: { OLD: WALK.events.OLD } };
    expect((await eventSummary(noCalls(), 2026, EVENT_FUTURE, 1, TODAY, empty)).rating).toBeNull();
    const broken = { version: 3, events: null };
    const plain = await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY);
    expect(await eventSummary(fakeApi(), 2026, EVENT_PAST, 1, TODAY, broken)).toEqual(plain);
    expect((await eventSummary(noCalls(), 2026, EVENT_FUTURE, 1, TODAY, broken)).rating).toBeNull();
    const undated = { ...EVENT_PAST, dateStart: null, dateEnd: "2026-11-01T00:00:00" };
    expect((await eventSummary(fakeApi(), 2026, undated, 1, TODAY, WALK)).rating).toBeNull();
  });

  it("seasonRating: the prior as of today from ended events, or null", async () => {
    const pastOnly = [pooled[0], { end: "2026-11-01", scoreSum: 9999, allianceCount: 9 }];
    const fieldMean = (300 + 9999) / 21 / 2;
    const expected = teamPrior([...history(5, fieldAverage(pastOnly, "2026-10-01", true))], fieldMean, TODAY,
      fieldAverage(pastOnly, TODAY, false));
    expect(await seasonRating(WALK, 5, TODAY)).toBe(round(expected));
    expect(await seasonRating(WALK, 42, TODAY)).toBe(round(fieldMean)); // no history: the field mean
    expect(await seasonRating(null, 5, TODAY)).toBeNull();
    expect(await seasonRating(WALK, 5, "2026-10-01")).toBeNull(); // nothing ended yet
    expect(await seasonRating({ version: 3, events: null }, 5, TODAY)).toBeNull();
    expect(await seasonRating(WALK, 5)).toBe(await seasonRating(WALK, 5, todayUtc()));
  });
});
