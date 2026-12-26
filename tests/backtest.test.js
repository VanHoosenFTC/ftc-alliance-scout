import { describe, expect, it } from "vitest";
import { MODELS, backtest, fieldAverage, formatTable } from "../src/backtest.js";
import { DRIFT_MAX, PRIOR_HALF_LIFE_DAYS, predictAlliance, ratedOpr, teamPrior } from "../src/rating.js";
import { computeOpr } from "../src/summary.js";
import { match } from "./fixtures.js";

const ev = (code, start, end, matches) => ({ code, dateStart: `${start}T00:00:00`,
  dateEnd: end ? `${end}T00:00:00` : null, matches });
const q = (n, red, blue, rs, bs, opts = {}) => match(red, blue, rs, bs, { matchNumber: n, ...opts });
const find = (result, code, n) => result.predictions.find((p) => p.code === code && p.matchNumber === n);
const without = (p) => ({ atEvent: p.atEvent, lastEvent: p.lastEvent, rating: p.rating });

// Event A: teams 1-4, npOPRs 17.5, 12.5, 2.5, 7.5. Event B starts after A ends.
const EVENT_A = ev("A", "2026-10-01", "2026-10-02", [
  q(1, [1, 2], [3, 4], 30, 10),
  q(2, [1, 3], [2, 4], 20, 20),
  q(3, [1, 4], [2, 3], 25, 15),
]);
const EVENT_B = ev("B", "2026-10-10", "2026-10-10", [
  q(1, [1, 2], [3, 4], 40, 20),
  q(2, [1, 3], [2, 4], 20, 40),
  q(3, [1, 2], [3, 4], 35, 25),
]);

/** Metrics computed by hand formulas from [predRed, predBlue, actRed, actBlue] records. */
function expectMetrics(m, records, skipped) {
  const decided = records.filter(([, , ar, ab]) => ar !== ab);
  const right = decided.filter(([pr, pb, ar, ab]) => pr !== pb && (pr > pb) === (ar > ab)).length;
  expect(m.predicted).toBe(records.length);
  expect(m.skipped).toBe(skipped);
  expect(m.winnerMatches).toBe(decided.length);
  expect(m.winnerAccuracy).toBeCloseTo(right / decided.length, 6);
  const score = records.reduce((s, [pr, pb, ar, ab]) => s + Math.abs(pr - ar) + Math.abs(pb - ab), 0)
    / (2 * records.length);
  const margin = records.reduce((s, [pr, pb, ar, ab]) => s + Math.abs(pr - pb - (ar - ab)), 0) / records.length;
  expect(m.scoreMae).toBeCloseTo(score, 6);
  expect(m.marginMae).toBeCloseTo(margin, 6);
}

describe("backtest", () => {
  it("scores all three models and the common set on a two-event fixture", () => {
    const result = backtest([EVENT_B, EVENT_A]); // any input order
    expect(result.matches).toBe(6);
    const { atEvent, lastEvent, rating } = result.models;

    // atEvent: A2 20-20 (actual tie), A3 20-20 (predicted tie: wrong), B2 30-30 (wrong), B3 40-20 (right)
    expect(atEvent.predicted).toBe(4);
    expect(atEvent.skipped).toBe(2);
    expect(atEvent.winnerMatches).toBe(3);
    expect(atEvent.winnerAccuracy).toBeCloseTo(1 / 3, 6);
    expect(atEvent.scoreMae).toBeCloseTo(5, 4); // (0 + 5 + 10 + 5) / 4
    expect(atEvent.marginMae).toBeCloseTo(10, 4); // (0 + 10 + 20 + 10) / 4

    // lastEvent (A's npOPRs): B1 30-10 (right), B2 20-20 (wrong), B3 30-10 (right)
    expect(lastEvent.predicted).toBe(3);
    expect(lastEvent.skipped).toBe(3);
    expect(lastEvent.winnerMatches).toBe(3);
    expect(lastEvent.winnerAccuracy).toBeCloseTo(2 / 3, 6);
    expect(lastEvent.scoreMae).toBeCloseTo(10, 4);
    expect(lastEvent.marginMae).toBeCloseTo(10, 4);

    // rating: every match but the very first; its priors come from A's npOPRs once B starts, 8 days after A's end,
    // with the field average 120 / 6 / 2 = 10 both at A's end and at B's start (drift 1)
    const prior = (hist, fm) => new Map([1, 2, 3, 4].map((t) => [t, teamPrior(hist(t), fm, "2026-10-10", 10)]));
    const none = () => [];
    const oprA = computeOpr([[[1, 2], 30], [[3, 4], 10], [[1, 3], 20], [[2, 4], 20], [[1, 4], 25], [[2, 3], 15]]);
    const fromA = (t) => [{ opr: oprA.get(t), matches: 3, end: "2026-10-02", fieldThen: 10 }];
    const A = EVENT_A.matches;
    const B = EVENT_B.matches;
    const al = (m) => [[[m.teams[0].teamNumber, m.teams[1].teamNumber], m.scoreRedFinal],
      [[m.teams[2].teamNumber, m.teams[3].teamNumber], m.scoreBlueFinal]];
    const cases = [
      [al(A[0]), 10, none, A[1]], // fieldMean (30 + 10) / 2 / 2
      [[...al(A[0]), ...al(A[1])], 10, none, A[2]],
      [[], 10, fromA, B[0]], // A's 120 points over 6 alliances
      [al(B[0]), 180 / 8 / 2, fromA, B[1]],
      [[...al(B[0]), ...al(B[1])], 240 / 10 / 2, fromA, B[2]],
    ];
    const records = cases.map(([earlier, fm, hist, m]) => {
      const r = ratedOpr(earlier, prior(hist, fm), fm);
      const [[red], [blue]] = al(m);
      return [predictAlliance(r, red), predictAlliance(r, blue), m.scoreRedFinal, m.scoreBlueFinal];
    });
    expectMetrics(rating, records, 1);
    expect(find(result, "A", 1).rating).toBeNull();
    // B1 has no earlier match there, so its ratings are the priors: (10 + w·opr) / (1 + w), w = 3 · 0.5^(8/56)
    const w = 3 * 0.5 ** (8 / PRIOR_HALF_LIFE_DAYS);
    const p0 = (t) => (10 + w * oprA.get(t)) / (1 + w);
    expect(find(result, "B", 1).rating).toEqual([expect.closeTo(p0(1) + p0(2), 8), expect.closeTo(p0(3) + p0(4), 8)]);

    // common: B2 and B3
    expect(result.common.matches).toBe(2);
    const c = result.common.models;
    expect(c.atEvent).toMatchObject({ predicted: 2, skipped: 4, winnerMatches: 2, winnerAccuracy: 0.5 });
    expect(c.atEvent.scoreMae).toBeCloseTo(7.5, 4);
    expect(c.atEvent.marginMae).toBeCloseTo(15, 4);
    expect(c.lastEvent).toMatchObject({ predicted: 2, skipped: 4, winnerMatches: 2, winnerAccuracy: 0.5 });
    expect(c.lastEvent.scoreMae).toBeCloseTo(10, 4);
    expect(c.lastEvent.marginMae).toBeCloseTo(15, 4);
    expectMetrics(c.rating, records.slice(3), 4);
  });

  it("no leakage: a match's own score, later matches and overlapping or later events don't change it", () => {
    const build = ({ own = 20, later = 35, overlap = 90, next = 70, across = 60 } = {}) => [
      EVENT_A,
      ev("B", "2026-10-10", "2026-10-11", [
        q(1, [1, 2], [3, 4], 40, 20),
        q(2, [1, 3], [2, 4], own, 40), // the match under test
        q(3, [1, 2], [3, 4], later, 25),
      ]),
      ev("O", "2026-10-02", "2026-10-10", [q(1, [1, 2], [3, 4], overlap, 5)]), // ends the day B starts
      ev("C", "2026-10-11", "2026-10-12", [q(1, [1, 2], [3, 4], next, 5)]), // starts the day B ends
      ev("L", "2026-10-05", "2026-10-20", [q(1, [1, 3], [2, 4], across, 5)]), // started before B, ends after it
    ];
    const base = backtest(build());
    expect(find(base, "B", 2).rating).toHaveLength(2);
    for (const change of [{ own: 99 }, { later: 0 }, { overlap: 0 }, { next: 0 }, { across: 0 }]) {
      const other = backtest(build(change));
      expect(without(find(other, "B", 2))).toEqual(without(find(base, "B", 2)));
      // the rating's history, field averages and drift ignore events ending on or after B's start
      expect(find(other, "B", 1).rating).toEqual(find(base, "B", 1).rating);
    }
    expect(find(backtest(build({ own: 99 })), "B", 2).actual).toEqual([99, 40]);
    // the next match does see it
    expect(without(find(backtest(build({ own: 99 })), "B", 3))).not.toEqual(without(find(base, "B", 3)));
    // overlapping events aren't earlier: B's lastEvent values are A's npOPRs
    expect(find(base, "B", 2).lastEvent[0]).toBeCloseTo(20, 4);
  });

  it("scales the prior by the field's drift: the 28-day window at 200 alliances, the season to date below", () => {
    // O: EVENT_A's three matches 34 times (204 alliances, field 10, the same npOPRs), ending 70 days before B.
    // R: teams 5-8 at double the scores, ending 9 days before B: field 20 over 200+ alliances.
    const reps = (n, [t1, t2, t3, t4], scale) => Array.from({ length: n }, (_, i) => [
      q(3 * i + 1, [t1, t2], [t3, t4], 30 * scale, 10 * scale),
      q(3 * i + 2, [t1, t3], [t2, t4], 20 * scale, 20 * scale),
      q(3 * i + 3, [t1, t4], [t2, t3], 25 * scale, 15 * scale),
    ]).flat();
    const O = ev("O", "2026-07-31", "2026-08-01", reps(34, [1, 2, 3, 4], 1));
    const run = (n) => {
      const R = ev("R", "2026-10-01", "2026-10-01", reps(n, [5, 6, 7, 8], 2));
      return backtest([O, R, ev("B", "2026-10-10", "2026-10-10", [q(1, [1, 2], [3, 4], 30, 10)])]);
    };
    const expected = (fieldNow, fieldMean) => {
      const hist = (opr) => [{ opr, matches: 102, end: "2026-08-01", fieldThen: 10 }];
      const p = (opr) => teamPrior(hist(opr), fieldMean, "2026-10-10", fieldNow);
      return [expect.closeTo(p(17.5) + p(12.5), 5), expect.closeTo(p(2.5) + p(7.5), 5)];
    };
    // 204 alliances in R's window: fieldNow is R's 20, a drift of 2 clamped to DRIFT_MAX
    const windowed = find(run(34), "B", 1).rating;
    expect(windowed).toEqual(expected(20, (4080 + 8160) / 408 / 2));
    const w = 102 * 0.5 ** (70 / 56);
    expect(windowed[0]).toBeCloseTo((2 * 15 + w * 30 * DRIFT_MAX) / (1 + w), 5);
    // 198 alliances in the window: fieldNow falls back to the season to date, 12000 / 402 / 2
    expect(find(run(33), "B", 1).rating).toEqual(expected(12000 / 804, 12000 / 804));
  });

  it("applies each model's skip rules", () => {
    const result = backtest([
      ev("A", "2026-10-01", "2026-10-01", [q(1, [1, 2], [3, 4], 30, 10)]),
      ev("B", "2026-10-05", "2026-10-05", [
        q(1, [1, 5], [3, 4], 30, 10), // 5 has no earlier event; no earlier match here
        q(2, [1, 2], [3, 4], 20, 10), // 2 hasn't played at B yet
        q(3, [1, 5], [3, 4], 25, 15), // everyone in it has played at B, 5 still has no earlier event
      ]),
    ]);
    const p = (code, n) => find(result, code, n);
    expect(p("A", 1)).toMatchObject({ atEvent: null, lastEvent: null, rating: null }); // the very first match
    expect(p("B", 1).atEvent).toBeNull();
    expect(p("B", 1).lastEvent).toBeNull();
    expect(p("B", 1).rating).toHaveLength(2); // the rating needs only a field mean
    expect(p("B", 2).atEvent).toBeNull();
    expect(p("B", 2).lastEvent).toHaveLength(2);
    expect(p("B", 3).atEvent).toHaveLength(2);
    expect(p("B", 3).lastEvent).toBeNull();
    expect(result.models.rating).toMatchObject({ predicted: 3, skipped: 1 });
    expect(result.common.matches).toBe(0);
    expect(result.common.models.atEvent).toMatchObject({ predicted: 0, skipped: 4, winnerAccuracy: null,
      scoreMae: null, marginMae: null });
  });

  it("ignores playoffs, practice, unscored matches and an empty alliance", () => {
    const result = backtest([ev("A", "2026-10-01", "2026-10-01", [
      q(1, [1, 2], [3, 4], 30, 10),
      q(2, [1, 2], [3, 4], 99, 0, { level: "PLAYOFF" }),
      q(3, [1, 2], [3, 4], 99, 0, { level: "PRACTICE" }),
      q(4, [1, 2], [3, 4], null, null, { posted: false }),
      q(5, [1, 2], [], 99, 0),
      q(6, [1, 3], [2, 4], 20, 20),
    ])]);
    expect(result.matches).toBe(2);
    expect(result.predictions.map((p) => p.matchNumber)).toEqual([1, 6]);
    // the playoff, practice and one-alliance results never reached the at-event npOPRs
    expect(find(result, "A", 6).atEvent).toEqual([expect.closeTo(20, 4), expect.closeTo(20, 4)]);
  });

  it("subtracts fouls from the actual scores", () => {
    const result = backtest([ev("A", "2026-10-01", "2026-10-01", [
      q(1, [1, 2], [3, 4], 30, 10),
      q(2, [1, 2], [3, 4], 50, 25, { fouls: [5, 15] }), // blue's fouls gave red 15, red's gave blue 5
    ])]);
    expect(find(result, "A", 2).actual).toEqual([35, 20]);
    expect(find(result, "A", 2).atEvent).toEqual([expect.closeTo(30, 4), expect.closeTo(10, 4)]);
    expect(result.models.atEvent.scoreMae).toBeCloseTo(7.5, 4); // (5 + 10) / 2
    expect(result.models.atEvent.marginMae).toBeCloseTo(5, 4); // |20 − 15|
  });

  it("orders events by start, end and code, and matches by number, with same-numbered matches apart", () => {
    const result = backtest([
      ev("Z", "2026-10-01", "2026-10-01", [q(2, [1, 2], [3, 4], 20, 20), q(1, [1, 2], [3, 4], 30, 10)]),
      ev("Y", "2026-10-01", "2026-10-03", [q(1, [1, 2], [3, 4], 30, 10)]),
      ev("X", "2026-10-01", "2026-10-03", [q(1, [1, 2], [3, 4], 30, 10), q(1, [1, 3], [2, 4], 30, 10)]),
      ev("N", "2026-10-05", null, [q(1, [1, 2], [3, 4], 30, 10)]), // no end date: ends on its start
      ev("U", "2026-10-07", "2026-10-07", [q(1, [1, 2], [3, 4], 30, 10)]),
      { code: "D", dateStart: null, dateEnd: null, matches: [q(1, [1, 2], [3, 4], 30, 10)] }, // no dates
    ]);
    expect(result.predictions.map((p) => `${p.code}${p.matchNumber}`)).toEqual(
      ["D1", "Z1", "Z2", "X1", "X1", "Y1", "N1", "U1"]);
    // two matches numbered 1 at X don't see each other
    expect(result.predictions[4].atEvent).toBeNull();
    // the undated event is never earlier, and the 10-01 events aren't earlier than each other
    expect(result.predictions[1].lastEvent).toBeNull();
    expect(result.predictions[3].lastEvent).toBeNull();
    // U sees N, the latest earlier event: 1+2 scored 30 there
    expect(result.predictions[7].lastEvent[0]).toBeCloseTo(30, 4);
  });

  it("treats an end date before the start as the start, so an event never sees itself", () => {
    const result = backtest([
      ev("A", "2026-10-01", "2026-10-01", [q(1, [1, 2], [3, 4], 30, 10)]),
      ev("B", "2026-10-05", "2026-10-03", [q(1, [1, 2], [3, 4], 99, 1)]), // ends before it starts
      ev("C", "2026-10-06", "2026-10-06", [q(1, [1, 2], [3, 4], 30, 10)]),
    ]);
    expect(find(result, "B", 1).lastEvent[0]).toBeCloseTo(30, 4); // A's npOPRs, not B's own 99
    expect(find(result, "C", 1).lastEvent[0]).toBeCloseTo(99, 4); // B counts as ended on 10-05
  });

  it("handles an event without a match list and no events", () => {
    expect(backtest([{ code: "E", dateStart: "2026-10-01" }]).matches).toBe(0);
    const empty = backtest([]);
    expect(empty.matches).toBe(0);
    for (const k of MODELS) {
      expect(empty.models[k]).toEqual({ predicted: 0, skipped: 0, winnerMatches: 0, winnerAccuracy: null,
        scoreMae: null, marginMae: null });
    }
  });

  it("leaves winner accuracy null when every predicted match was an actual tie", () => {
    const result = backtest([ev("A", "2026-10-01", "2026-10-01", [
      q(1, [1, 2], [3, 4], 30, 10),
      q(2, [1, 2], [3, 4], 20, 20),
    ])]);
    expect(result.models.atEvent).toMatchObject({ predicted: 1, winnerMatches: 0, winnerAccuracy: null });
    expect(result.models.atEvent.scoreMae).toBeCloseTo(10, 4);
    expect(result.models.atEvent.marginMae).toBeCloseTo(20, 4);
  });
});

describe("fieldAverage", () => {
  const e = (end, allianceCount, scoreSum) => ({ end, allianceCount, scoreSum });
  const old = e("2026-09-01", 100, 1000); // 40 days before 10-11: outside the window

  it("uses the FIELD_WINDOW_DAYS window when it holds at least 200 alliances", () => {
    const pool = [old, e("2026-09-13", 120, 4800), e("2026-10-10", 80, 3200)]; // 28 days back and the day before
    expect(fieldAverage(pool, "2026-10-11", false)).toBeCloseTo(8000 / 200 / 2, 10);
    // the 29th day back is outside it: 80 alliances left, so the season to date
    expect(fieldAverage(pool, "2026-10-12", false)).toBeCloseTo(9000 / 300 / 2, 10);
  });

  it("falls back to the season-to-date mean below 200 alliances", () => {
    const pool = [old, e("2026-10-05", 199, 7960)];
    expect(fieldAverage(pool, "2026-10-11", false)).toBeCloseTo(8960 / 299 / 2, 10);
  });

  it("counts events ending on the date only when inclusive, and never later ones", () => {
    const pool = [e("2026-10-01", 10, 100), e("2026-10-05", 10, 300), e("2026-10-09", 10, 900)];
    expect(fieldAverage(pool, "2026-10-05", true)).toBeCloseTo(400 / 20 / 2, 10);
    expect(fieldAverage(pool, "2026-10-05", false)).toBeCloseTo(100 / 10 / 2, 10);
    // a window of 200 counts the day itself when inclusive
    expect(fieldAverage([old, e("2026-10-05", 200, 6000)], "2026-10-05", true)).toBeCloseTo(15, 10);
  });

  it("is null with no alliances", () => {
    expect(fieldAverage([], "2026-10-05", false)).toBeNull();
    expect(fieldAverage([e("2026-10-01", 0, 0)], "2026-10-05", false)).toBeNull();
    expect(fieldAverage([e("2026-10-05", 10, 100)], "2026-10-05", false)).toBeNull();
  });
});

describe("formatTable", () => {
  it("prints own and common rows with rounded numbers and — for null", () => {
    const m = (predicted, skipped, acc, score, margin) => ({ predicted, skipped, winnerMatches: predicted,
      winnerAccuracy: acc, scoreMae: score, marginMae: margin });
    const table = formatTable({
      matches: 10,
      models: { atEvent: m(8, 2, 0.625, 12.345, 20), lastEvent: m(5, 5, 2 / 3, 9.999, 15.5),
        rating: m(9, 1, 0.7, 8.004, 14) },
      common: { matches: 0, models: { atEvent: m(0, 10, null, null, null),
        lastEvent: m(0, 10, null, null, null), rating: m(0, 10, null, null, null) } },
    });
    expect(table).toBe([
      "model      set     predicted  skipped  winner acc  score MAE  margin MAE",
      "---------  ------  ---------  -------  ----------  ---------  ----------",
      "atEvent    own             8        2      62.50%      12.35       20.00",
      "lastEvent  own             5        5      66.67%      10.00       15.50",
      "rating     own             9        1      70.00%       8.00       14.00",
      "atEvent    common          0       10           —          —           —",
      "lastEvent  common          0       10           —          —           —",
      "rating     common          0       10           —          —           —",
    ].join("\n"));
  });

  it("formats a real backtest result", () => {
    const table = formatTable(backtest([EVENT_A, EVENT_B]));
    expect(table.split("\n")).toHaveLength(8);
    expect(table).toContain("lastEvent  own             3        3      66.67%      10.00       10.00");
  });
});
