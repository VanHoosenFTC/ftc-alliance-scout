import { describe, expect, it } from "vitest";
import {
  ALLIANCE_SIZE, PRIOR_SHRINK, PRIOR_WEIGHT, RECENCY_DECAY, predictAlliance, ratedOpr, teamPrior,
} from "../src/rating.js";
import { computeOpr } from "../src/summary.js";

describe("constants", () => {
  it("are the tuned values", () => {
    expect([PRIOR_WEIGHT, PRIOR_SHRINK, RECENCY_DECAY, ALLIANCE_SIZE]).toEqual([2, 1, 0.5, 2]);
  });
});

describe("teamPrior", () => {
  it("is the field mean with no history", () => {
    expect(teamPrior([], 12.5)).toBe(12.5);
  });

  it("shrinks one event toward the field mean", () => {
    // (6·30 + 1·10) / (6 + 1)
    expect(teamPrior([{ opr: 30, matches: 6 }], 10)).toBeCloseTo(190 / 7, 10);
  });

  it("weights older events down by RECENCY_DECAY per event", () => {
    // weights 5·0.25, 4·0.5, 6 (oldest first): (1.25·10 + 2·40 + 6·20 + 1·15) / (1.25 + 2 + 6 + 1)
    const history = [{ opr: 10, matches: 5 }, { opr: 40, matches: 4 }, { opr: 20, matches: 6 }];
    expect(teamPrior(history, 15)).toBeCloseTo(227.5 / 10.25, 10);
    // (2.5·10 + 5·20 + 1·10) / (2.5 + 5 + 1)
    expect(teamPrior([{ opr: 10, matches: 5 }, { opr: 20, matches: 5 }], 10)).toBeCloseTo(135 / 8.5, 10);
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
