// Analytics and team summaries. `api` is an ftcGet(path, params, opts) function from createClient.

import { ApiError, MAX_OUTBOUND } from "./ftc.js";

// Worst-case subrequests for one event's stats: 3 per call (cache match, fetch, put)
const EVENT_COST = { live: 12, completed: 9 };
const get = (obj, key) => obj[key] ?? null;
export const round2 = (x) => Number(x.toFixed(2));
const isQual = (m) => ["QUALIFICATION", "QUAL"].includes((m.tournamentLevel || "").toUpperCase());
const isPractice = (m) => (m.tournamentLevel || "").toUpperCase() === "PRACTICE";

/** Solve a·x = b with Gaussian elimination (partial pivoting). a is n×n. */
export function solveLinear(a, b) {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    }
    if (Math.abs(m[pivot][col]) < 1e-12) continue;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    for (let r = 0; r < n; r++) {
      if (r !== col && m[r][col] !== 0) {
        const f = m[r][col] / m[col][col];
        for (let c = col; c <= n; c++) m[r][c] -= f * m[col][c];
      }
    }
  }
  return m.map((row, i) => (Math.abs(row[i]) > 1e-12 ? row[n] / row[i] : 0));
}

/** alliances: list of [teamNumbers, score]. Returns a Map team → OPR via least squares. */
export function computeOpr(alliances) {
  const teams = [...new Set(alliances.flatMap(([ts]) => ts))].sort((x, y) => x - y);
  const oprs = new Map();
  if (!teams.length) return oprs;
  const idx = new Map(teams.map((t, i) => [t, i]));
  const n = teams.length;
  const ata = teams.map(() => new Array(n).fill(0));
  const atb = new Array(n).fill(0);
  for (const [ts, score] of alliances) {
    const ids = ts.map((t) => idx.get(t));
    for (const i of ids) {
      atb[i] += score;
      for (const j of ids) ata[i][j] += 1;
    }
  }
  for (let i = 0; i < n; i++) ata[i][i] += 1e-6; // tiny ridge term keeps under-determined events solvable
  const x = solveLinear(ata, atb);
  for (const t of teams) oprs.set(t, x[idx.get(t)]);
  return oprs;
}

export function allianceTeams(match, color) {
  return (match.teams || [])
    .filter((t) => (t.station || "").toLowerCase().startsWith(color) && t.teamNumber)
    .map((t) => t.teamNumber);
}

export function isScored(match) {
  return match.scoreRedFinal != null && match.scoreBlueFinal != null
    && Boolean(match.postResultTime || match.actualStartTime);
}

/** [teamNumbers, score] pairs for computeOpr from the scored, non-practice qualification matches. */
export function qualAlliances(matches) {
  const alliances = [];
  for (const m of matches) {
    if (!isScored(m) || isPractice(m) || !isQual(m)) continue;
    for (const [color, key] of [["red", "scoreRedFinal"], ["blue", "scoreBlueFinal"]]) {
      const ts = allianceTeams(m, color);
      if (ts.length) alliances.push([ts, m[key]]);
    }
  }
  return alliances;
}

/** ISO date or datetime (optional trailing Z) → "YYYY-MM-DD", or null. */
export function parseDate(s) {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)?$/
    .exec(s.replaceAll("Z", ""));
  if (!m) return null;
  const [y, mo, d] = m.slice(1).map(Number);
  // Date.UTC rolls 2026-02-30 over into March; a real date survives the round trip
  const dt = new Date(Date.UTC(y, mo - 1, d));
  const real = dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
  return real ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

export function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

export function eventStatus(ev, today) {
  const start = parseDate(ev.dateStart);
  const end = parseDate(ev.dateEnd) || start;
  if (start && start > today) return "upcoming";
  if (end && end < today) return "completed";
  return "live";
}

/** The event fields with empty stats: how upcoming (and over-budget) events are returned. */
function eventBase(ev, status) {
  return {
    code: ev.code,
    name: get(ev, "name"),
    type: get(ev, "typeName"),
    remote: Boolean(ev.remote),
    dateStart: get(ev, "dateStart"),
    dateEnd: get(ev, "dateEnd"),
    venue: get(ev, "venue"),
    city: get(ev, "city"),
    stateprov: get(ev, "stateprov"),
    country: get(ev, "country"),
    status,
    record: null,
    rank: null,
    teamCount: null,
    opr: null,
    autoOpr: null,
    teleopOpr: null,
    oprRank: null,
    matchesPlayed: 0,
    matches: [],
    upcomingMatches: [],
  };
}

export async function eventSummary(api, season, ev, team, today) {
  const code = ev.code;
  const status = eventStatus(ev, today);
  const out = eventBase(ev, status);
  if (status === "upcoming") return out;
  const opts = { final: status === "completed" }; // ended events no longer change: long cache TTL

  const matches = (await api(`${season}/matches/${code}`, undefined, opts)).matches || [];
  const scored = matches.filter((m) => isScored(m) && !isPractice(m)); // practice matches never count

  // Record across all (qual + playoff) matches the team played in
  // and the per-match results the team page lists under each event
  let w = 0, l = 0, t = 0;
  const played = [];
  for (const m of scored) {
    const red = allianceTeams(m, "red"), blue = allianceTeams(m, "blue");
    let alliance, own, other, mine, theirs;
    if (red.includes(team)) {
      [alliance, own, other, mine, theirs] = ["red", red, blue, m.scoreRedFinal, m.scoreBlueFinal];
    } else if (blue.includes(team)) {
      [alliance, own, other, mine, theirs] = ["blue", blue, red, m.scoreBlueFinal, m.scoreRedFinal];
    } else {
      continue;
    }
    let result;
    if (mine > theirs) {
      w += 1;
      result = "W";
    } else if (mine < theirs) {
      l += 1;
      result = "L";
    } else {
      t += 1;
      result = "T";
    }
    played.push({
      name: m.description || `Match ${m.matchNumber ?? "None"}`,
      level: isQual(m) ? "Qual" : "Playoff",
      alliance,
      partners: own.filter((n) => n !== team),
      opponents: other,
      redScore: m.scoreRedFinal,
      blueScore: m.scoreBlueFinal,
      result,
    });
  }
  out.matchesPlayed = w + l + t;
  out.record = { wins: w, losses: l, ties: t };
  out.matches = played.sort((x, y) => (x.level !== "Qual") - (y.level !== "Qual"));

  // OPR from qualification matches (standard practice)
  const oprs = computeOpr(qualAlliances(scored));
  if (oprs.has(team)) {
    out.opr = round2(oprs.get(team));
    const ordered = [...oprs.values()].sort((x, y) => y - x);
    out.oprRank = ordered.indexOf(oprs.get(team)) + 1;
    out.teamCount = oprs.size;
  }

  try {
    const rk = (await api(`${season}/rankings/${code}`, undefined, opts)).rankings || [];
    out.teamCount = rk.length || out.teamCount;
    const row = rk.find((r) => r.teamNumber === team);
    if (row) {
      out.rank = get(row, "rank");
      out.qualRecord = { wins: get(row, "wins"), losses: get(row, "losses"), ties: get(row, "ties") };
    }
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
  }

  // Auto and teleop OPR from the qualification score details, joined to matches by matchNumber
  let details = null;
  try {
    details = (await api(`${season}/scores/${code}/qual`, undefined, opts)).matchScores || [];
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
  }
  if (details) {
    const byNumber = new Map(details.map((d) => [d.matchNumber, d]));
    const auto = [], teleop = [];
    for (const m of scored) {
      if (!isQual(m) || typeof m.matchNumber !== "number" || !byNumber.has(m.matchNumber)) continue;
      const entries = byNumber.get(m.matchNumber).alliances || [];
      for (const color of ["red", "blue"]) {
        const ts = allianceTeams(m, color);
        const a = entries.find((x) => (x.alliance || "").toLowerCase() === color);
        if (!ts.length || !a) continue;
        if (typeof a.autoPoints === "number") auto.push([ts, a.autoPoints]);
        if (typeof a.teleopPoints === "number") teleop.push([ts, a.teleopPoints]);
      }
    }
    const autoOprs = computeOpr(auto), teleopOprs = computeOpr(teleop);
    if (autoOprs.has(team)) out.autoOpr = round2(autoOprs.get(team));
    if (teleopOprs.has(team)) out.teleopOpr = round2(teleopOprs.get(team));
  }

  // A live event also lists the team's scheduled qual matches that have no score yet
  if (status === "live") {
    let schedule = [];
    try {
      schedule = (await api(`${season}/schedule/${code}`, { tournamentLevel: "qual", teamNumber: team }, opts))
        .schedule || [];
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
    }
    const done = new Set(scored.filter(isQual).map((m) => m.matchNumber));
    const upcoming = [];
    for (const m of schedule) {
      if (!isQual(m) || done.has(m.matchNumber)) continue;
      const red = allianceTeams(m, "red"), blue = allianceTeams(m, "blue");
      let alliance, own, other;
      if (red.includes(team)) [alliance, own, other] = ["red", red, blue];
      else if (blue.includes(team)) [alliance, own, other] = ["blue", blue, red];
      else continue;
      // Predicted scores are alliance OPR sums, only when every team has an OPR at this event
      const known = red.length && blue.length && [...red, ...blue].every((n) => oprs.has(n));
      // A negative OPR counts as 0 in the prediction; each team's own OPR stays signed
      const sum = (ts) => round2(ts.reduce((s, n) => s + Math.max(0, oprs.get(n)), 0));
      upcoming.push({
        name: m.description || `Match ${m.matchNumber ?? "None"}`,
        level: "Qual",
        matchNumber: m.matchNumber,
        alliance,
        partners: own.filter((n) => n !== team),
        opponents: other,
        predictedRed: known ? sum(red) : null,
        predictedBlue: known ? sum(blue) : null,
      });
    }
    out.upcomingMatches = upcoming.sort((x, y) => x.matchNumber - y.matchNumber);
  }
  return out;
}

export async function teamInfo(api, season, team) {
  const teams = (await api(`${season}/teams`, { teamNumber: team })).teams || [];
  if (!teams.length) throw new ApiError(404, `Team ${team} is not registered for the ${season} season.`);
  return teams[0];
}

export async function teamSummary(api, season, team, today = todayUtc()) {
  const info = await teamInfo(api, season, team);
  const events = (await api(`${season}/events`, { teamNumber: team })).events || [];
  const sorted = [...events].sort((x, y) => {
    const a = x.dateStart || "", b = y.dateStart || "";
    return a < b ? -1 : a > b ? 1 : 0;
  });

  // An event with stats costs at most 9 subrequests when completed (3 calls: matches, rankings, scores;
  // each a cache match, fetch and put) and 12 when live (plus the schedule call). Live events are planned
  // first, then completed ones, each group by date; batches take events in that order while their cost
  // fits the client's remaining budget, and planning stops at the first that doesn't. Events that never
  // fit keep their details but no stats. Upcoming events make no calls.
  // Without api.remaining, a local worst-case count stands in (6 for the team and events calls).
  let local = MAX_OUTBOUND - 6;
  const remaining = typeof api.remaining === "function" ? () => api.remaining() : () => local;
  const summaries = sorted.map((ev) => eventBase(ev, eventStatus(ev, today)));
  const indices = summaries.map((_, i) => i);
  const plan = [...indices.filter((i) => summaries[i].status === "live"),
    ...indices.filter((i) => summaries[i].status === "completed")];
  for (let next = 0; next < plan.length;) {
    const batch = [];
    let left = remaining();
    while (next < plan.length && EVENT_COST[summaries[plan[next]].status] <= left) {
      left -= EVENT_COST[summaries[plan[next]].status];
      batch.push(plan[next++]);
    }
    if (!batch.length) break;
    for (const i of batch) local -= EVENT_COST[summaries[i].status];
    await Promise.all(batch.map(async (i) => {
      summaries[i] = await eventSummary(api, season, sorted[i], team, today);
    }));
  }

  let w = 0, l = 0, t = 0;
  const oprs = [];
  let latest = null; // the last event with a total OPR supplies the season-latest phase OPRs
  for (const e of summaries) {
    if (e.record) {
      w += e.record.wins;
      l += e.record.losses;
      t += e.record.ties;
    }
    if (e.opr !== null) {
      oprs.push(e.opr);
      latest = e;
    }
  }

  return {
    season,
    team: {
      number: get(info, "teamNumber"),
      name: get(info, "nameShort"),
      fullName: get(info, "nameFull"),
      school: get(info, "schoolName"),
      city: get(info, "city"),
      stateProv: get(info, "stateProv"),
      country: get(info, "country"),
      rookieYear: get(info, "rookieYear"),
      robotName: get(info, "robotName"),
      website: get(info, "website"),
    },
    stats: {
      record: { wins: w, losses: l, ties: t },
      bestOpr: oprs.length ? Math.max(...oprs) : null,
      latestOpr: oprs.length ? oprs.at(-1) : null,
      latestAutoOpr: latest ? latest.autoOpr : null,
      latestTeleopOpr: latest ? latest.teleopOpr : null,
      avgOpr: oprs.length ? round2(oprs.reduce((s, x) => s + x, 0) / oprs.length) : null,
      eventsPlayed: summaries.filter((e) => e.status !== "upcoming").length,
      eventsUpcoming: summaries.filter((e) => e.status === "upcoming").length,
    },
    events: summaries,
  };
}
