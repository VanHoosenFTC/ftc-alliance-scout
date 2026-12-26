import { describe, expect, it } from "vitest";
import { MODELS, backtest, formatTable } from "../src/backtest.js";
import { predictAlliance, ratedOpr, teamPrior } from "../src/rating.js";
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

    // rating: every match but the very first; its priors come from A's npOPRs once B starts
    const prior = (hist, fm) => new Map([1, 2, 3, 4].map((t) => [t, teamPrior(hist(t), fm)]));
    const none = () => [];
    const oprA = computeOpr([[[1, 2], 30], [[3, 4], 10], [[1, 3], 20], [[2, 4], 20], [[1, 4], 25], [[2, 3], 15]]);
    const fromA = (t) => [{ opr: oprA.get(t), matches: 3 }];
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
    const build = ({ own = 20, later = 35, overlap = 90, next = 70 } = {}) => [
      EVENT_A,
      ev("B", "2026-10-10", "2026-10-11", [
        q(1, [1, 2], [3, 4], 40, 20),
        q(2, [1, 3], [2, 4], own, 40), // the match under test
        q(3, [1, 2], [3, 4], later, 25),
      ]),
      ev("O", "2026-10-02", "2026-10-10", [q(1, [1, 2], [3, 4], overlap, 5)]), // ends the day B starts
      ev("C", "2026-10-11", "2026-10-12", [q(1, [1, 2], [3, 4], next, 5)]), // starts the day B ends
    ];
    const base = backtest(build());
    for (const change of [{ own: 99 }, { later: 0 }, { overlap: 0 }, { next: 0 }]) {
      const other = backtest(build(change));
      expect(without(find(other, "B", 2))).toEqual(without(find(base, "B", 2)));
    }
    expect(find(backtest(build({ own: 99 })), "B", 2).actual).toEqual([99, 40]);
    // the next match does see it
    expect(without(find(backtest(build({ own: 99 })), "B", 3))).not.toEqual(without(find(base, "B", 3)));
    // overlapping events aren't earlier: B's lastEvent values are A's npOPRs
    expect(find(base, "B", 2).lastEvent[0]).toBeCloseTo(20, 4);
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
