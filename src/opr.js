// Season OPR ranks: a scheduled walk that computes every team's OPR at every event of a season into
// Workers KV, and the lookup of one team's rank among all teams by best event OPR.

import { ApiError } from "./ftc.js";
import { computeOpr, eventStatus, qualAlliances, round2, todayUtc } from "./summary.js";
import { requireKv } from "./teams.js";

export const OPR_EVENTS_PER_RUN = 10; // event match fetches per scheduled run, besides the event list
export const OPR_LIVE_REFRESH = 3600; // seconds; a live event is fetched again after this
export const OPR_EVENT_LIST_REFRESH = 21600; // seconds; an incomplete season's event list is reloaded after this

export const oprKey = (season) => `opr:${season}`; // { season, updatedAt, teams: [[number, bestOpr, code], ...] }
export const oprWalkKey = (season) => `opr:${season}:walk`; // { listLoadedAt, events: { code: {...} } }

/** Every team's OPR at one event from its match list, as [[team, opr], ...]. */
export function eventOprs(matches) {
  return [...computeOpr(qualAlliances(matches))].map(([t, x]) => [t, round2(x)]);
}

/** A season is complete once its list is loaded and every listed event is final. */
const isComplete = (state) => {
  const events = Object.values(state.events);
  return events.length > 0 && events.every((e) => e.final);
};

/**
 * The codes of the events due a fetch: not final, not upcoming, and never fetched, ended since the last
 * fetch, or live and fetched over OPR_LIVE_REFRESH ago. Oldest fetch first (never fetched first), then by date.
 */
function dueEvents(state, today, now) {
  const due = Object.entries(state.events).filter(([, e]) => {
    if (e.final) return false;
    const status = eventStatus(e, today);
    if (status === "upcoming") return false;
    return e.fetchedAt === null || status === "completed" || now - e.fetchedAt >= OPR_LIVE_REFRESH * 1000;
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
 * writes nothing. Returns the run's log fields.
 */
export async function refreshOprRanks(api, kv, seasons, today = todayUtc()) {
  requireKv(kv);
  const now = Date.now();
  for (const season of seasons) {
    const saved = await kv.get(oprWalkKey(season), "json");
    const needsList = !saved
      || (now - saved.listLoadedAt >= OPR_EVENT_LIST_REFRESH * 1000 && !isComplete(saved));
    if (needsList || dueEvents(saved, today, now).length) {
      return walkSeason(api, kv, season, saved, needsList, today, now);
    }
  }
  return { season: null, status: "idle", events: 0, eventsLeft: 0, teams: 0, error: null };
}

async function walkSeason(api, kv, season, saved, needsList, today, now) {
  const state = saved ?? { listLoadedAt: null, events: {} };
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
      }
      state.events = merged;
      state.listLoadedAt = now;
      listed = true;
    }
    for (const code of dueEvents(state, today, now)) {
      if (events >= OPR_EVENTS_PER_RUN || api.remaining() < 1) break;
      const matches = (await api(`${season}/matches/${code}`, undefined, { cache: false })).matches || [];
      const e = state.events[code];
      e.oprs = eventOprs(matches);
      e.fetchedAt = now;
      e.final = eventStatus(e, today) === "completed";
      events++;
    }
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    return { season, status: "error", events, eventsLeft: null, teams: null, error: e.status }; // nothing written
  }

  const teams = bestOprs(state);
  if (listed || events) await kv.put(oprWalkKey(season), JSON.stringify(state));
  if (events) await kv.put(oprKey(season), JSON.stringify({ season, updatedAt: now, teams }));
  const eventsLeft = dueEvents(state, today, now).length;
  const status = eventsLeft || (needsList && !listed) ? "partial" : "done";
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
