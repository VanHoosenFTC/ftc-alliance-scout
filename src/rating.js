// Per-team rating model: npOPR by least squares, pulled toward a prior from the team's earlier events.
// Pure functions only; the Worker doesn't use this module (scripts/backtest.mjs scores it).

import { solveLinear } from "./summary.js";

export const PRIOR_WEIGHT = 2; // matches' worth of evidence the prior counts for in the at-event solve
export const PRIOR_SHRINK = 1; // matches' worth of field average a team's prior is shrunk toward
export const RECENCY_DECAY = 0.5; // per-event weight multiplier, going back from the most recent earlier event
export const ALLIANCE_SIZE = 2; // teams per alliance

/**
 * A team's prior rating from its earlier events, oldest first, as [{ opr, matches }]: the recency-weighted mean
 * of its npOPRs (weight = matches · RECENCY_DECAY^k, k = 0 for the latest), shrunk toward fieldMean.
 */
export function teamPrior(history, fieldMean) {
  let sum = PRIOR_SHRINK * fieldMean;
  let weight = PRIOR_SHRINK;
  history.forEach(({ opr, matches }, i) => {
    const w = matches * RECENCY_DECAY ** (history.length - 1 - i);
    sum += w * opr;
    weight += w;
  });
  return sum / weight;
}

/**
 * alliances: list of [teamNumbers, score]; priors: Map team → prior. Returns a Map team → rating solving
 * (AᵀA + PRIOR_WEIGHT·I) r = Aᵀb + PRIOR_WEIGHT·prior; a team without a prior uses fieldMean.
 */
export function ratedOpr(alliances, priors, fieldMean) {
  const teams = [...new Set([...priors.keys(), ...alliances.flatMap(([ts]) => ts)])].sort((x, y) => x - y);
  const idx = new Map(teams.map((t, i) => [t, i]));
  const prior = teams.map((t) => priors.get(t) ?? fieldMean);
  const ata = teams.map((_, i) => teams.map((__, j) => (i === j ? PRIOR_WEIGHT : 0)));
  const atb = prior.map((p) => PRIOR_WEIGHT * p);
  for (const [ts, score] of alliances) {
    const ids = ts.map((t) => idx.get(t));
    for (const i of ids) {
      atb[i] += score;
      for (const j of ids) ata[i][j] += 1;
    }
  }
  const x = solveLinear(ata, atb);
  return new Map(teams.map((t, i) => [t, x[i]]));
}

/** The alliance's predicted score: the sum of its teams' ratings, or null if any team has none. */
export function predictAlliance(ratings, teams) {
  let sum = 0;
  for (const t of teams) {
    const r = ratings.get(t);
    if (r == null) return null;
    sum += r;
  }
  return sum;
}
