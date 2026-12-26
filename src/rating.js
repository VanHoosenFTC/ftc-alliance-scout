// Per-team rating model: npOPR by least squares, pulled toward a prior from the team's earlier events.
// Pure functions only; the Worker doesn't use this module (scripts/backtest.mjs scores it).

import { solveLinear } from "./summary.js";

export const PRIOR_WEIGHT = 2; // matches' worth of evidence the prior counts for in the at-event solve
export const PRIOR_SHRINK = 1; // matches' worth of field average a team's prior is shrunk toward
export const PRIOR_HALF_LIFE_DAYS = 56; // days after which an earlier event's weight in the prior halves
export const FIELD_WINDOW_DAYS = 28; // days of events ending up to a date that make the field average at that date
export const FIELD_MIN_ALLIANCES = 200; // fewer alliances in the window: the field average is the season to date
export const DRIFT_MIN = 0.67; // lowest season-drift factor applied to an earlier npOPR
export const DRIFT_MAX = 1.5; // highest season-drift factor applied to an earlier npOPR
export const ALLIANCE_SIZE = 2; // teams per alliance

const DAY_MS = 86400000;

/** Whole UTC days from one YYYY-MM-DD date to another (negative when `to` is earlier). */
export function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/**
 * A team's prior rating at an event starting on `start` (YYYY-MM-DD), from its earlier events as
 * [{ opr, matches, end, fieldThen }]: (PRIOR_SHRINK · fieldMean + Σ w · opr · drift) / (PRIOR_SHRINK + Σ w), with
 * w = matches · 0.5^(days / PRIOR_HALF_LIFE_DAYS), days = max(0, whole days from `end` to `start`), and
 * drift = clamp(fieldNow / fieldThen, DRIFT_MIN, DRIFT_MAX), or 1 when either field average is null or not positive.
 */
export function teamPrior(history, fieldMean, start, fieldNow) {
  let sum = PRIOR_SHRINK * fieldMean;
  let weight = PRIOR_SHRINK;
  for (const { opr, matches, end, fieldThen } of history) {
    const w = matches * 0.5 ** (Math.max(0, daysBetween(end, start)) / PRIOR_HALF_LIFE_DAYS);
    const drift = fieldNow > 0 && fieldThen > 0 ? Math.min(DRIFT_MAX, Math.max(DRIFT_MIN, fieldNow / fieldThen)) : 1;
    sum += w * opr * drift;
    weight += w;
  }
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
