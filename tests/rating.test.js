import { describe, expect, it } from "vitest";
import { backtest, fieldAverage as backtestFieldAverage } from "../src/backtest.js";
import {
  ALLIANCE_SIZE, DRIFT_MAX, DRIFT_MIN, FIELD_MIN_ALLIANCES, FIELD_WINDOW_DAYS, PRIOR_HALF_LIFE_DAYS, PRIOR_SHRINK,
  PRIOR_WEIGHT, allianceTotals, clampedEnd, daysBetween, fieldAverage, fieldAverages, predictAlliance, ratedOpr, teamPrior,
  walkPriors, walkRatings,
} from "../src/rating.js";
import { computeOpr, npQualAlliances } from "../src/summary.js";
import { match } from "./fixtures.js";

describe("constants", () => {
  it("are the tuned values", () => {
    expect([PRIOR_WEIGHT, PRIOR_SHRINK, ALLIANCE_SIZE]).toEqual([2, 1, 2]);
    expect([PRIOR_HALF_LIFE_DAYS, FIELD_WINDOW_DAYS, FIELD_MIN_ALLIANCES, DRIFT_MIN, DRIFT_MAX])
      .toEqual([56, 28, 200, 0.67, 1.5]);
  });
});

describe("daysBetween", () => {
  it("counts whole UTC days, negative when the second date is earlier", () => {
    expect(daysBetween("2025-01-01", "2025-02-26")).toBe(56);
    expect(daysBetween("2025-03-01", "2025-03-01")).toBe(0);
    expect(daysBetween("2025-03-10", "2025-03-01")).toBe(-9);
    expect(daysBetween("2024-02-28", "2024-03-01")).toBe(2); // leap year
  });
});

describe("teamPrior", () => {
  const entry = (opr, matches, end, fieldThen = null) => ({ opr, matches, end, fieldThen });

  it("is the field mean with no history", () => {
    expect(teamPrior([], 12.5, "2025-03-01", 10)).toBe(12.5);
  });

  it("halves an event's weight every PRIOR_HALF_LIFE_DAYS days", () => {
    // 56 days: weight 4 · 0.5 = 2, drift 10 / 10 = 1: (10 + 2·20) / (1 + 2)
    expect(teamPrior([entry(20, 4, "2025-01-01", 10)], 10, "2025-02-26", 10)).toBeCloseTo(50 / 3, 10);
    // 112 days: weight 8 · 0.25 = 2; a day gap of 0: weight 3: (15 + 2·10 + 3·40) / (1 + 2 + 3)
    const history = [entry(10, 8, "2025-01-01"), entry(40, 3, "2025-04-23")];
    expect(teamPrior(history, 15, "2025-04-23", 20)).toBeCloseTo(155 / 6, 10);
    // 28 days: weight 2 · 0.5^0.5
    const w = 2 * Math.SQRT1_2;
    expect(teamPrior([entry(30, 2, "2025-02-01")], 10, "2025-03-01", null)).toBeCloseTo((10 + w * 30) / (1 + w), 10);
  });

  it("clamps a negative day gap (an end after the start) to 0", () => {
    // full weight 5: (10 + 5·30) / (1 + 5)
    expect(teamPrior([entry(30, 5, "2025-03-10")], 10, "2025-03-01", null)).toBeCloseTo(160 / 6, 10);
  });

  it("scales each npOPR by the field's drift, clamped to DRIFT_MIN and DRIFT_MAX", () => {
    const at = (fieldThen, fieldNow) => teamPrior([entry(30, 2, "2025-03-01", fieldThen)], 10, "2025-03-01", fieldNow);
    expect(at(20, 24)).toBeCloseTo((10 + 2 * 30 * 1.2) / 3, 10); // unclamped 24 / 20
    expect(at(20, 10)).toBeCloseTo((10 + 2 * 30 * DRIFT_MIN) / 3, 10); // 0.5 clamped up to 0.67
    expect(at(20, 40)).toBeCloseTo((10 + 2 * 30 * DRIFT_MAX) / 3, 10); // 2 clamped down to 1.5
  });

  it("uses a drift factor of 1 when a field average is null or not positive", () => {
    const plain = (10 + 2 * 30) / 3;
    const at = (fieldThen, fieldNow) => teamPrior([entry(30, 2, "2025-03-01", fieldThen)], 10, "2025-03-01", fieldNow);
    expect(at(null, 20)).toBeCloseTo(plain, 10);
    expect(at(20, null)).toBeCloseTo(plain, 10);
    expect(at(0, 20)).toBeCloseTo(plain, 10);
    expect(at(20, -5)).toBeCloseTo(plain, 10);
  });
});

describe("ratedOpr", () => {
  it("matches a hand-solved system", () => {
    // 3r1 + r2 = 10 + 2·4, r1 + 3r2 = 10 + 2·2: r1 = 5, r2 = 3
    const r = ratedOpr([[[1, 2], 10]], new Map([[1, 4], [2, 2]]), 0);
    expect(r.get(1)).toBeCloseTo(5, 10);
    expect(r.get(2)).toBeCloseTo(3, 10);
  });

  it("pulls toward the prior: a team with no matches sits at its prior", () => {
    const alliances = [[[1, 2], 60], [[3, 4], 20], [[1, 3], 30], [[2, 4], 50]];
    const priors = new Map([[1, 10], [2, 10], [3, 10], [4, 10], [9, 33]]);
    const r = ratedOpr(alliances, priors, 10);
    expect(r.get(9)).toBeCloseTo(33, 10);
    // every rating lies between plain npOPR and its prior
    const opr = computeOpr(alliances);
    for (const t of [1, 2, 3, 4]) {
      const [lo, hi] = [Math.min(opr.get(t), 10), Math.max(opr.get(t), 10)];
      expect(r.get(t)).toBeGreaterThanOrEqual(lo - 1e-9);
      expect(r.get(t)).toBeLessThanOrEqual(hi + 1e-9);
    }
    expect(Math.abs(r.get(1) - 10)).toBeLessThan(Math.abs(opr.get(1) - 10));
  });

  it("falls back to fieldMean for a team without a prior", () => {
    // 3r = 30 + 2·12
    expect(ratedOpr([[[3], 30]], new Map(), 12).get(3)).toBeCloseTo(18, 10);
  });

  it("gives every prior team its prior with no alliances", () => {
    const r = ratedOpr([], new Map([[5, 7], [6, 11]]), 3);
    expect([...r.keys()]).toEqual([5, 6]);
    expect(r.get(5)).toBeCloseTo(7, 10);
    expect(r.get(6)).toBeCloseTo(11, 10);
    expect(ratedOpr([], new Map(), 3).size).toBe(0);
  });
});

describe("predictAlliance", () => {
  const ratings = new Map([[1, 10], [2, 5.5], [3, 0]]);

  it("sums the teams' ratings", () => {
    expect(predictAlliance(ratings, [1, 2])).toBe(15.5);
    expect(predictAlliance(ratings, [3, 1])).toBe(10);
  });

  it("is null when a team has no rating", () => {
    expect(predictAlliance(ratings, [1, 4])).toBeNull();
  });
});

describe("shared model helpers", () => {
  it("clampedEnd never puts the end before the start", () => {
    expect(clampedEnd("2026-10-01", "2026-10-03")).toBe("2026-10-03");
    expect(clampedEnd("2026-10-05", "2026-10-03")).toBe("2026-10-05");
    expect(clampedEnd("2026-10-05", null)).toBe("2026-10-05");
    expect(clampedEnd("", null)).toBe("");
  });

  it("allianceTotals counts each team's alliances and sums the scores", () => {
    const t = allianceTotals([[[1, 2], 30], [[1, 3], 12]]);
    expect([...t.counts]).toEqual([[1, 2], [2, 1], [3, 1]]);
    expect([t.scoreSum, t.allianceCount]).toEqual([42, 2]);
  });

  it("fieldAverages gives fieldAverage's answer for every date, inside and outside the window", () => {
    // ends spread over three months, several per date, some with 200+ alliances in a 28-day window
    const pool = [];
    for (let i = 0; i < 60; i++) {
      const end = `2026-${String(9 + Math.floor(i / 25)).padStart(2, "0")}-${String(1 + (i * 7) % 28).padStart(2, "0")}`;
      pool.push({ end, scoreSum: 37 * i + 11, allianceCount: 3 + (i * 13) % 40 });
    }
    const field = fieldAverages(pool);
    const dates = ["2026-08-15", "2026-09-01", "2026-09-10", "2026-10-05", "2026-10-28", "2026-11-03", "2026-12-31",
      ...pool.map((q) => q.end)];
    for (const date of dates) {
      for (const inclusive of [true, false]) expect(field(date, inclusive)).toBe(fieldAverage(pool, date, inclusive));
    }
    expect(fieldAverages([])("2026-10-01", true)).toBeNull();
  });

  it("backtest.js re-exports the same fieldAverage", () => {
    expect(backtestFieldAverage).toBe(fieldAverage);
  });
});

// Walk events built the way backtest's prepare sees them (unrounded npOPRs), keyed by code
const ev = (code, start, end, matches) => ({ code, dateStart: `${start}T00:00:00`,
  dateEnd: end ? `${end}T00:00:00` : null, matches });
const q = (n, red, blue, rs, bs) => match(red, blue, rs, bs, { matchNumber: n });
function walkOf(events) {
  return { version: 3, listLoadedAt: 0, events: Object.fromEntries(events.map((e) => {
    const alliances = npQualAlliances(e.matches);
    const { counts, scoreSum, allianceCount } = allianceTotals(alliances);
    return [e.code, { dateStart: e.dateStart, dateEnd: e.dateEnd, fetchedAt: 1, final: true,
      oprs: [...computeOpr(alliances)].map(([t, x]) => [t, x, counts.get(t)]), scoreSum, allianceCount }];
  })) };
}
const EVENT_A = ev("A", "2026-10-01", "2026-10-02", [
  q(1, [1, 2], [3, 4], 30, 10), q(2, [1, 3], [2, 4], 20, 20), q(3, [1, 4], [2, 3], 25, 15),
]);
const EVENT_C = ev("C", "2026-10-05", "2026-10-05", [
  q(1, [1, 5], [2, 6], 44, 18), q(2, [1, 6], [2, 5], 31, 27), q(3, [5, 6], [1, 2], 22, 40),
]);
const EVENT_B = ev("B", "2026-10-10", "2026-10-10", [
  q(1, [1, 2], [3, 5], 40, 20), q(2, [1, 3], [2, 6], 20, 40), q(3, [1, 2], [3, 4], 35, 25),
]);

describe("walkPriors", () => {
  it("builds backtest's history, fieldThen, fieldNow and pooled totals", () => {
    const p = walkPriors(walkOf([EVENT_B, EVENT_C, EVENT_A]), "2026-10-10", [1, 4, 9]);
    const oprA = computeOpr(npQualAlliances(EVENT_A.matches));
    const oprC = computeOpr(npQualAlliances(EVENT_C.matches));
    // A: 120 points over 6 alliances (field 10 at its end); C adds 182 over 6: the season to date at C's end and B's start
    const atC = (120 + 182) / 12 / ALLIANCE_SIZE;
    expect(p.history.get(1)).toEqual([
      { opr: oprA.get(1), matches: 3, end: "2026-10-02", fieldThen: 10 },
      { opr: oprC.get(1), matches: 3, end: "2026-10-05", fieldThen: atC },
    ]);
    expect(p.history.get(4)).toEqual([{ opr: oprA.get(4), matches: 3, end: "2026-10-02", fieldThen: 10 }]);
    expect(p.history.has(9)).toBe(false);
    expect(p.history.has(2)).toBe(false); // only the teams asked about
    expect(p.fieldNow).toBe(atC);
    expect([p.scoreSum, p.allianceCount]).toEqual([302, 12]);
  });

  it("gives the same ratings backtest() predicts with, before and after the event's first match", () => {
    const state = walkOf([EVENT_A, EVENT_C]);
    const result = backtest([EVENT_A, EVENT_C, EVENT_B]);
    const B = EVENT_B.matches;
    const al = (m) => [[[m.teams[0].teamNumber, m.teams[1].teamNumber], m.scoreRedFinal],
      [[m.teams[2].teamNumber, m.teams[3].teamNumber], m.scoreBlueFinal]];
    const check = (n, earlier) => {
      const [[red], [blue]] = al(B[n - 1]);
      const r = walkRatings(state, "2026-10-10", earlier, [...red, ...blue]);
      const expected = result.predictions.find((x) => x.code === "B" && x.matchNumber === n).rating;
      expect([predictAlliance(r, red), predictAlliance(r, blue)])
        .toEqual([expect.closeTo(expected[0], 8), expect.closeTo(expected[1], 8)]);
    };
    check(1, []);
    check(2, al(B[0]));
    check(3, [...al(B[0]), ...al(B[1])]);
  });

  it("leaves out events ending on or after the cutoff, without totals or without dates", () => {
    const state = walkOf([EVENT_A, EVENT_C]);
    state.events.SAME = { ...state.events.C, dateStart: "2026-10-04T00:00:00", dateEnd: "2026-10-10T00:00:00" };
    // listed as ending before it starts: its clamped end is its start, the cutoff
    state.events.BACK = { ...state.events.C, dateStart: "2026-10-10T00:00:00", dateEnd: "2026-10-03T00:00:00" };
    state.events.LATER = { ...state.events.C, dateStart: "2026-10-20T00:00:00", dateEnd: "2026-10-20T00:00:00" };
    state.events.OLD = { ...state.events.C, dateStart: "2026-09-01T00:00:00", dateEnd: null };
    delete state.events.OLD.allianceCount; // not refetched since v3
    state.events.UNDATED = { ...state.events.C, dateStart: null, dateEnd: "bad" };
    const p = walkPriors(state, "2026-10-10", [1, 5]);
    expect([p.scoreSum, p.allianceCount]).toEqual([302, 12]);
    expect(p.history.get(1).map((h) => h.end)).toEqual(["2026-10-02", "2026-10-05"]);
    expect(p.history.get(5)).toHaveLength(1);
    expect(p).toEqual(walkPriors(walkOf([EVENT_A, EVENT_C]), "2026-10-10", [1, 5]));
  });
});

describe("walkRatings", () => {
  const state = walkOf([EVENT_A]);
  const oprA = computeOpr(npQualAlliances(EVENT_A.matches));

  it("is each team's prior with no alliances, the field mean for a team with no history", () => {
    const r = walkRatings(state, "2026-10-10", [], [1, 9]);
    const w = 3 * 0.5 ** (8 / PRIOR_HALF_LIFE_DAYS);
    expect(r.get(1)).toBeCloseTo((10 + w * oprA.get(1)) / (1 + w), 10);
    expect(r.get(9)).toBe(10);
  });

  it("solves with the event's alliances; a team without a match there keeps its prior", () => {
    const alliances = [[[1, 2], 40], [[3, 4], 20]];
    const r = walkRatings(state, "2026-10-10", alliances, [7]);
    const fieldMean = (120 + 60) / 8 / ALLIANCE_SIZE;
    const priors = new Map([1, 2, 3, 4, 7].map((t) => [t, teamPrior(t === 7 ? [] : [{ opr: oprA.get(t), matches: 3,
      end: "2026-10-02", fieldThen: 10 }], fieldMean, "2026-10-10", 10)]));
    const solved = ratedOpr(alliances, priors, fieldMean);
    for (const t of [1, 2, 3, 4]) expect(r.get(t)).toBeCloseTo(solved.get(t), 10);
    expect(r.get(7)).toBe(fieldMean);
    expect([...r.keys()].sort()).toEqual([1, 2, 3, 4, 7]);
  });

  it("is null without a state, a start date or anything to average", () => {
    expect(walkRatings(null, "2026-10-10", [], [1])).toBeNull();
    expect(walkRatings(state, null, [], [1])).toBeNull();
    expect(walkRatings(state, "2026-10-01", [], [1])).toBeNull(); // nothing ended before
    expect(walkRatings(state, "2026-10-01", [[[1, 2], 30]], [1]).get(1)).toBeCloseTo(
      ratedOpr([[[1, 2], 30]], new Map([[1, 15], [2, 15]]), 15).get(1), 10); // the event's alliances alone
  });
});
