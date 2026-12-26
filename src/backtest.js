// Leakage-free backtest: replays completed events in date order and predicts each qual match from earlier data
// only, scoring the rating model next to two npOPR baselines. Pure; the Worker doesn't use this module.

import { ALLIANCE_SIZE, predictAlliance, ratedOpr, teamPrior } from "./rating.js";
import { computeOpr, npQualAlliances, parseDate } from "./summary.js";

export const MODELS = ["atEvent", "lastEvent", "rating"];

const byKeys = (...keys) => (a, b) => {
  for (const k of keys) {
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  }
  return 0;
};

/** One event's dates, npOPRs, qual match counts per team and alliance score totals, from all its matches. */
function prepare(ev) {
  const start = parseDate(ev.dateStart) || "";
  const listedEnd = parseDate(ev.dateEnd);
  const end = listedEnd && listedEnd > start ? listedEnd : start; // never before its start, so it can't see itself
  const alliances = npQualAlliances(ev.matches || []);
  const counts = new Map();
  for (const [ts] of alliances) for (const t of ts) counts.set(t, (counts.get(t) || 0) + 1);
  return { ev, code: ev.code || "", start, end, oprs: computeOpr(alliances), counts,
    scoreSum: alliances.reduce((s, [, score]) => s + score, 0), allianceCount: alliances.length };
}

/** The event's scored qual matches with two alliances, as [matchNumber, [[red, score], [blue, score]]], in order. */
function predictable(matches) {
  return matches.map((m) => [m.matchNumber, npQualAlliances([m])])
    .filter(([, a]) => a.length === 2)
    .sort((a, b) => a[0] - b[0]);
}

/** Metrics over records of [predRed, predBlue, actRed, actBlue]. */
function metrics(records, total) {
  const decided = records.filter(([, , ar, ab]) => ar !== ab);
  const right = decided.filter(([pr, pb, ar, ab]) => pr !== pb && (pr > pb) === (ar > ab)).length;
  const n = records.length;
  const mean = (f) => (n ? records.reduce((s, r) => s + f(r), 0) / n : null);
  return {
    predicted: n,
    skipped: total - n,
    winnerMatches: decided.length,
    winnerAccuracy: decided.length ? right / decided.length : null,
    scoreMae: mean(([pr, pb, ar, ab]) => (Math.abs(pr - ar) + Math.abs(pb - ab)) / 2),
    marginMae: mean(([pr, pb, ar, ab]) => Math.abs((pr - pb) - (ar - ab))),
  };
}

/**
 * Backtests events [{ code, dateStart, dateEnd, matches }]. Returns { matches, models: { atEvent, lastEvent,
 * rating }, common: { matches, models }, predictions }: each model's metrics over its own predictions, then over the
 * matches all three predicted (skipped there is the matches outside that set), and every considered match as
 * { code, matchNumber, actual: [red, blue], atEvent, lastEvent, rating }, each model's [red, blue] or null.
 */
export function backtest(events) {
  const prepared = events.map(prepare).sort(byKeys("start", "end", "code"));
  const byEnd = prepared.filter((p) => p.end).sort(byKeys("end", "start", "code"));
  const history = new Map(); // team → [{ opr, matches }], oldest first (end, start, code)
  let ptr = 0;
  let pastSum = 0;
  let pastCount = 0;
  const records = Object.fromEntries(MODELS.map((k) => [k, []])); // k → [matchIndex, record]
  const predictions = [];
  let total = 0;

  for (const p of prepared) {
    // events that ended strictly before this one started join every team's history
    while (ptr < byEnd.length && byEnd[ptr].end < p.start) {
      const q = byEnd[ptr++];
      for (const [t, opr] of q.oprs) {
        if (!history.has(t)) history.set(t, []);
        history.get(t).push({ opr, matches: q.counts.get(t) });
      }
      pastSum += q.scoreSum;
      pastCount += q.allianceCount;
    }
    const earlier = []; // alliances of qual matches at this event with a lower matchNumber
    let pending = [];
    let pendingNumber = null;
    for (const [number, [[red, actRed], [blue, actBlue]]] of predictable(p.ev.matches || [])) {
      if (number !== pendingNumber) {
        earlier.push(...pending);
        pending = [];
        pendingNumber = number;
      }
      const index = total++;
      const teams = [...red, ...blue];
      const atEvent = computeOpr(earlier);
      const lastEvent = new Map(teams.filter((t) => history.has(t)).map((t) => [t, history.get(t).at(-1).opr]));
      const count = pastCount + earlier.length;
      let rating = new Map();
      if (count) {
        const fieldMean = (pastSum + earlier.reduce((s, [, score]) => s + score, 0)) / count / ALLIANCE_SIZE;
        const priors = new Map([...new Set([...earlier.flatMap(([ts]) => ts), ...teams])]
          .map((t) => [t, teamPrior(history.get(t) || [], fieldMean)]));
        rating = ratedOpr(earlier, priors, fieldMean);
      }
      const prediction = { code: p.code, matchNumber: number, actual: [actRed, actBlue] };
      for (const [key, ratings] of [["atEvent", atEvent], ["lastEvent", lastEvent], ["rating", rating]]) {
        const pr = predictAlliance(ratings, red);
        const pb = predictAlliance(ratings, blue);
        prediction[key] = pr != null && pb != null ? [pr, pb] : null;
        if (prediction[key]) records[key].push([index, [pr, pb, actRed, actBlue]]);
      }
      predictions.push(prediction);
      pending.push([red, actRed], [blue, actBlue]);
    }
  }

  const common = new Set(records.atEvent.map(([i]) => i));
  for (const key of MODELS.slice(1)) {
    const keys = new Set(records[key].map(([i]) => i));
    for (const i of common) if (!keys.has(i)) common.delete(i);
  }
  return {
    matches: total,
    models: Object.fromEntries(MODELS.map((k) => [k, metrics(records[k].map(([, r]) => r), total)])),
    common: {
      matches: common.size,
      models: Object.fromEntries(MODELS.map((k) => [k,
        metrics(records[k].filter(([i]) => common.has(i)).map(([, r]) => r), total)])),
    },
    predictions,
  };
}

const fmt = (x, suffix = "") => (x == null ? "—" : `${x.toFixed(2)}${suffix}`);

/** A plain-text table of backtest(events): one row per model over its own matches, then over the common set. */
export function formatTable(result) {
  const head = ["model", "set", "predicted", "skipped", "winner acc", "score MAE", "margin MAE"];
  const rows = [];
  for (const [set, models] of [["own", result.models], ["common", result.common.models]]) {
    for (const k of MODELS) {
      const m = models[k];
      rows.push([k, set, String(m.predicted), String(m.skipped),
        fmt(m.winnerAccuracy == null ? null : m.winnerAccuracy * 100, "%"), fmt(m.scoreMae), fmt(m.marginMae)]);
    }
  }
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => (i < 2 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ").trimEnd();
  return [line(head), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n");
}
