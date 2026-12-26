// Season OPR ranks: a scheduled walk that computes every team's npOPR at every event of a season into
// Workers KV, and the lookup of one team's rank among all teams by best event npOPR.

import { ApiError } from "./ftc.js";
import { allianceTotals } from "./rating.js";
import { computeOpr, eventStatus, npQualAlliances, parseDate, round2, todayUtc } from "./summary.js";
import { requireKv, runRecord } from "./teams.js";

export const OPR_EVENTS_PER_RUN = 20; // event match fetches per scheduled run, besides the event list
export const OPR_LIVE_REFRESH = 3600; // seconds; a live event is fetched again after this
export const OPR_EVENT_LIST_REFRESH = 21600; // seconds; an incomplete season's event list is reloaded after this
export const OPR_FINAL_GRACE_DAYS = 3; // UTC days after its end date that an ended event stays refetchable
export const OPR_GRACE_REFRESH = 21600; // seconds; an ended event in its grace period is fetched again after this
export const OPR_WALK_VERSION = 3; // walk states of any other version have no final events (a one-time refetch)

export const oprKey = (season) => `opr:${season}`; // { season, updatedAt, teams: [[number, bestOpr, code], ...] }
export const oprWalkKey = (season) => `opr:${season}:walk`; // { version, listLoadedAt, events: { code: {...} } }
// The walk key also holds lastRun (the run record of the run that wrote it) and lastError ({ at, status } or null)

/**
 * What the walk stores for one event from its match list: every team's npOPR (non-penalty OPR, as FTCScout ranks
 * by) and qual match count as oprs [[team, npOpr, qualMatches], ...], and the alliance score totals scoreSum and
 * allianceCount, all from the non-penalty alliance scores of npQualAlliances.
 */
export function eventWalkData(matches) {
  const alliances = npQualAlliances(matches);
  const { counts, scoreSum, allianceCount } = allianceTotals(alliances);
  const oprs = [...computeOpr(alliances)].map(([t, x]) => [t, round2(x), counts.get(t)]);
  return { oprs, scoreSum, allianceCount };
}

/** Every team's npOPR and qual match count at one event, as [[team, npOpr, qualMatches], ...]. */
export const eventOprs = (matches) => eventWalkData(matches).oprs;

/** Whether one of the walk state's events is final: never in a state of another OPR_WALK_VERSION. */
export const isFinal = (state, e) => state.version === OPR_WALK_VERSION && e.final;

/** A season is complete once its list is loaded and every listed event is final. */
export const isComplete = (state) => {
  const events = Object.values(state.events);
  return events.length > 0 && events.every((e) => isFinal(state, e));
};

const endDate = (e) => parseDate(e.dateEnd) || parseDate(e.dateStart);

/** Whether today is more than OPR_FINAL_GRACE_DAYS days after the event's end date (false without dates). */
function graceOver(e, today) {
  const end = endDate(e);
  if (!end) return false;
  const last = new Date(Date.parse(`${end}T00:00:00Z`) + OPR_FINAL_GRACE_DAYS * 86_400_000);
  return today > last.toISOString().slice(0, 10);
}

/**
 * The codes of the events due a fetch: not final, not upcoming, and never fetched, live and fetched
 * OPR_LIVE_REFRESH ago, or ended and either fetched on or before its end date, past its grace period, or
 * fetched OPR_GRACE_REFRESH ago. Oldest fetch first (never fetched first), then by date.
 */
export function dueEvents(state, today, now) {
  const due = Object.entries(state.events).filter(([, e]) => {
    if (isFinal(state, e)) return false;
    const status = eventStatus(e, today);
    if (status === "upcoming") return false;
    if (e.fetchedAt === null) return true;
    const age = now - e.fetchedAt;
    if (status === "live") return age >= OPR_LIVE_REFRESH * 1000;
    return new Date(e.fetchedAt).toISOString().slice(0, 10) <= endDate(e) || graceOver(e, today)
      || age >= OPR_GRACE_REFRESH * 1000;
  });
  due.sort(([, a], [, b]) => {
    const x = a.dateStart || "", y = b.dateStart || "";
    return (a.fetchedAt ?? -1) - (b.fetchedAt ?? -1) || (x < y ? -1 : x > y ? 1 : 0);
  });
  return due.map(([code]) => code);
}

/** Each team's best OPR across the state's events, as [[number, bestOpr, code], ...], best first. */
function bestOprs(state) {
  const best = new Map();
  for (const [code, e] of Object.entries(state.events)) {
    for (const [t, x] of e.oprs) {
      if (!best.has(t) || x > best.get(t)[1]) best.set(t, [t, x, code]);
    }
  }
  return [...best.values()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
}

/**
 * One scheduled run: works on the first season (in the given order) with work to do, loading its event
 * list when missing or stale and then fetching up to OPR_EVENTS_PER_RUN due events while the client has
 * budget. Writes the walk state once and, when events were fetched, the season's ranking once. An FTC error
 * writes only the walk state, as it was before the run. Every walk write carries lastRun and lastError;
 * `calls` is the client's call list. Returns the run's log fields.
 */
export async function refreshOprRanks(api, kv, seasons, calls, today = todayUtc()) {
  requireKv(kv);
  const now = Date.now();
  const from = calls.length;
  for (const season of seasons) {
    const saved = await kv.get(oprWalkKey(season), "json");
    const needsList = !saved
      || (now - saved.listLoadedAt >= OPR_EVENT_LIST_REFRESH * 1000 && !isComplete(saved));
    if (needsList || dueEvents(saved, today, now).length) {
      return walkSeason(api, kv, season, saved, needsList, today, now, calls, from);
    }
  }
  return { season: null, status: "idle", events: 0, eventsLeft: 0, teams: 0, error: null };
}

async function walkSeason(api, kv, season, saved, needsList, today, now, calls, from) {
  // the pre-run events, none final when `saved` is of another version, kept as they are for an error run's write
  const before = saved?.version === OPR_WALK_VERSION ? saved.events : Object.fromEntries(
    Object.entries(saved?.events ?? {}).map(([code, e]) => [code, { ...e, final: false }]));
  const state = { version: OPR_WALK_VERSION, listLoadedAt: saved?.listLoadedAt ?? null, events: { ...before } };
  const lastError = saved?.lastError ?? null;
  let listed = false;
  let events = 0;
  try {
    if (needsList && api.remaining() >= 1) {
      const list = (await api(`${season}/events`, undefined, { cache: false })).events || [];
      const merged = {}; // codes still listed keep their state; new codes start unfetched
      for (const ev of list) {
        if (!ev.code) continue;
        const old = state.events[ev.code];
        merged[ev.code] = { dateStart: ev.dateStart ?? null, dateEnd: ev.dateEnd ?? null,
          fetchedAt: old?.fetchedAt ?? null, final: old?.final ?? false, oprs: old?.oprs ?? [] };
        if (old && "allianceCount" in old) {
          merged[ev.code].scoreSum = old.scoreSum;
          merged[ev.code].allianceCount = old.allianceCount;
        }
      }
      state.events = merged;
      state.listLoadedAt = now;
      listed = true;
    }
    for (const code of dueEvents(state, today, now)) {
      if (events >= OPR_EVENTS_PER_RUN || api.remaining() < 1) break;
      const matches = (await api(`${season}/matches/${code}`, undefined, { cache: false })).matches || [];
      const e = { ...state.events[code], ...eventWalkData(matches), fetchedAt: now };
      e.final = graceOver(e, today);
      state.events[code] = e;
      events++;
    }
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    const lastRun = runRecord(api, calls, from, now, "error", { events }, 1);
    await kv.put(oprWalkKey(season), JSON.stringify({ version: OPR_WALK_VERSION,
      listLoadedAt: saved?.listLoadedAt ?? null, events: before, lastRun, lastError: { at: lastRun.finishedAt, status: e.status ?? null } }));
    return { season, status: "error", events, eventsLeft: null, teams: null, error: e.status };
  }

  const teams = bestOprs(state);
  const eventsLeft = dueEvents(state, today, now).length;
  const status = eventsLeft || (needsList && !listed) ? "partial" : "done";
  if (listed || events) {
    const lastRun = runRecord(api, calls, from, now, status, { events }, events ? 2 : 1);
    await kv.put(oprWalkKey(season), JSON.stringify({ ...state, lastRun, lastError }));
  }
  if (events) await kv.put(oprKey(season), JSON.stringify({ season, updatedAt: now, teams }));
  return { season, status, events, eventsLeft, teams: teams.length, error: null };
}

/**
 * A team's season rank by best event OPR from one KV read: { rank, of, topPercent, bestOpr, event }, where
 * ties share a rank. null when the binding, the key or the team is missing, or the read fails.
 */
export async function seasonOprRank(kv, season, team) {
  if (!kv) return null;
  let list;
  try {
    list = await kv.get(oprKey(season), "json");
  } catch {
    return null;
  }
  const entry = list?.teams.find(([n]) => n === team);
  if (!entry) return null;
  const rank = 1 + list.teams.filter(([, x]) => x > entry[1]).length;
  const of = list.teams.length;
  return { rank, of, topPercent: Math.max(1, Math.ceil(rank / of * 100)), bestOpr: entry[1], event: entry[2] };
}

/**
 * The season's OPR walk state from one KV read of its walk key, for the ratings: null when the binding or the key
 * is missing, the read fails, or the state is of another OPR_WALK_VERSION.
 */
export async function seasonWalk(kv, season) {
  if (!kv) return null;
  try {
    const state = await kv.get(oprWalkKey(season), "json");
    return state?.version === OPR_WALK_VERSION ? state : null;
  } catch {
    return null;
  }
}

const NO_RANK = { rank: null, of: null, topPercent: null, bestOpr: null, event: null };

/**
 * A team's seasonOprRank for each season, in the given order, from one KV read per season (in parallel):
 * [{ season, rank, of, topPercent, bestOpr, event }, ...], with every field but season null when unranked.
 */
export async function oprHistory(kv, seasons, team) {
  const ranks = await Promise.all(seasons.map((season) => seasonOprRank(kv, season, team)));
  return seasons.map((season, i) => ({ season, ...(ranks[i] ?? NO_RANK) }));
}
