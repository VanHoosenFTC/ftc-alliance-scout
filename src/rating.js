// Per-team rating model: npOPR by least squares, pulled toward a prior from the team's earlier events.
// Pure functions only. The Worker rates teams from the OPR walk's events (walkRatings); scripts/backtest.mjs scores
// the same model through backtest.js.

import { parseDate, solveLinear } from "./summary.js";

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

/** An event's end date for the model: its listed end, but never before its start, so it can't see itself. */
export function clampedEnd(start, listedEnd) {
  return listedEnd && listedEnd > start ? listedEnd : start;
}

/** Qual match counts per team and the alliance score totals of alliances [[teams, score], ...]. */
export function allianceTotals(alliances) {
  const counts = new Map();
  for (const [ts] of alliances) for (const t of ts) counts.set(t, (counts.get(t) || 0) + 1);
  return { counts, scoreSum: alliances.reduce((s, [, score]) => s + score, 0), allianceCount: alliances.length };
}

/**
 * The field average at `date` over pooled events [{ end, scoreSum, allianceCount }]: mean alliance score / ALLIANCE_SIZE
 * over the events ending in the FIELD_WINDOW_DAYS before it (on `date` too when `inclusive`), or over every pooled
 * event ending by then when fewer than FIELD_MIN_ALLIANCES alliances fall in the window; null with no alliances.
 */
export function fieldAverage(pool, date, inclusive) {
  let windowSum = 0;
  let windowCount = 0;
  let allSum = 0;
  let allCount = 0;
  for (const { end, scoreSum, allianceCount } of pool) {
    if (inclusive ? end > date : end >= date) continue;
    allSum += scoreSum;
    allCount += allianceCount;
    if (daysBetween(end, date) <= FIELD_WINDOW_DAYS) {
      windowSum += scoreSum;
      windowCount += allianceCount;
    }
  }
  if (windowCount >= FIELD_MIN_ALLIANCES) return windowSum / windowCount / ALLIANCE_SIZE;
  return allCount ? allSum / allCount / ALLIANCE_SIZE : null;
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

/**
 * fieldAverage(pool, date, inclusive) as a function of (date, inclusive) over a fixed pool, for many dates: the
 * pool's events are summed per end date once, with running totals, so each call is a binary search.
 */
export function fieldAverages(pool) {
  const byEnd = new Map(); // end → [scoreSum, allianceCount]
  for (const { end, scoreSum, allianceCount } of pool) {
    const totals = byEnd.get(end);
    if (totals) {
      totals[0] += scoreSum;
      totals[1] += allianceCount;
    } else {
      byEnd.set(end, [scoreSum, allianceCount]);
    }
  }
  const ends = [...byEnd.keys()].sort();
  const days = ends.map((end) => daysBetween(ends[0], end));
  const sums = [0];
  const counts = [0];
  ends.forEach((end, i) => {
    sums.push(sums[i] + byEnd.get(end)[0]);
    counts.push(counts[i] + byEnd.get(end)[1]);
  });
  // the number of ends before `date`, or on it too when `inclusive`
  const below = (date, inclusive) => {
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (inclusive ? ends[mid] <= date : ends[mid] < date) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return (date, inclusive) => {
    const n = below(date, inclusive);
    if (!n) return null;
    const from = daysBetween(ends[0], date) - FIELD_WINDOW_DAYS; // window ends: at least this many days in
    let w = n;
    while (w > 0 && days[w - 1] >= from) w--;
    const windowCount = counts[n] - counts[w];
    if (windowCount >= FIELD_MIN_ALLIANCES) return (sums[n] - sums[w]) / windowCount / ALLIANCE_SIZE;
    return counts[n] ? sums[n] / counts[n] / ALLIANCE_SIZE : null;
  };
}

/**
 * The prior inputs at an event starting on `start` (YYYY-MM-DD) from an OPR walk state, the way backtest() builds
 * them: the walk events with a numeric allianceCount and a (clamped) end before `start` are pooled. Returns
 * { history: Map team → [{ opr, matches, end, fieldThen }] (only the given teams, in end, start, code order),
 * fieldNow, scoreSum, allianceCount }. One pass over the events, parsing each distinct date string once; the field
 * averages come from per-date totals (fieldAverages), once per distinct end date.
 */
export function walkPriors(state, start, teams) {
  const wanted = new Set(teams);
  const parsed = new Map(); // date string → parseDate result
  const date = (s) => {
    if (!parsed.has(s)) parsed.set(s, parseDate(s));
    return parsed.get(s);
  };
  const pool = [];
  const held = new Map(); // team → [{ opr, matches, end, start, code }]
  let scoreSum = 0;
  let allianceCount = 0;
  for (const [code, e] of Object.entries(state.events)) {
    if (typeof e.allianceCount !== "number") continue; // not refetched since the walk stored totals
    const from = date(e.dateStart) || "";
    const end = clampedEnd(from, date(e.dateEnd));
    if (!end || end >= start) continue;
    pool.push({ end, scoreSum: e.scoreSum, allianceCount: e.allianceCount });
    scoreSum += e.scoreSum;
    allianceCount += e.allianceCount;
    for (const [t, opr, matches] of e.oprs) {
      if (!wanted.has(t)) continue;
      if (!held.has(t)) held.set(t, []);
      held.get(t).push({ opr, matches, end, start: from, code });
    }
  }
  const field = fieldAverages(pool);
  const fieldThen = new Map(); // end → field average on it
  const then = (end) => {
    if (!fieldThen.has(end)) fieldThen.set(end, field(end, true));
    return fieldThen.get(end);
  };
  // by end, start, then code: codes are unique within a walk, so no two entries tie
  const order = (a, b) => {
    const k = ["end", "start", "code"].find((key) => a[key] !== b[key]);
    return a[k] < b[k] ? -1 : 1;
  };
  const history = new Map([...held].map(([t, list]) => [t, list.sort(order)
    .map(({ opr, matches, end }) => ({ opr, matches, end, fieldThen: then(end) }))]));
  return { history, fieldNow: field(start, false), scoreSum, allianceCount };
}

/**
 * Ratings at an event starting on `start` from an OPR walk state and the event's scored qual alliances
 * [[teams, score], ...]: a Map team → rating for every team in `teams` or the alliances, or null without a walk, a
 * start date or anything to average. The field mean pools the walk's earlier events and these alliances; a team
 * with a qual match gets its ratedOpr value, any other team its prior.
 */
export function walkRatings(state, start, alliances, teams) {
  if (!state || !start) return null;
  const asked = new Set([...teams, ...alliances.flatMap(([ts]) => ts)]);
  const past = walkPriors(state, start, asked);
  const here = allianceTotals(alliances);
  const count = past.allianceCount + here.allianceCount;
  if (!count) return null;
  const fieldMean = (past.scoreSum + here.scoreSum) / count / ALLIANCE_SIZE;
  const priors = new Map([...asked].map((t) => [t, teamPrior(past.history.get(t) || [], fieldMean, start,
    past.fieldNow)]));
  const rated = alliances.length ? ratedOpr(alliances, priors, fieldMean) : priors;
  return new Map([...asked].map((t) => [t, here.counts.has(t) ? rated.get(t) : priors.get(t)]));
}
