import { describe, expect, it } from "vitest";
import {
  ALLIANCE_SIZE, DRIFT_MAX, DRIFT_MIN, FIELD_MIN_ALLIANCES, FIELD_WINDOW_DAYS, PRIOR_HALF_LIFE_DAYS, PRIOR_SHRINK,
  PRIOR_WEIGHT, daysBetween, predictAlliance, ratedOpr, teamPrior,
} from "../src/rating.js";
import { computeOpr } from "../src/summary.js";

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
