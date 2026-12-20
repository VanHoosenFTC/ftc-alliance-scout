// The season's team list: a scheduled walk of {season}/teams into Workers KV, and the team search
// over the stored list. Search reads KV only and never calls the FTC API.

import { ApiError, MAX_OUTBOUND } from "./ftc.js";

export const TEAM_PAGES_PER_RUN = 40; // FTC page fetches per scheduled run, under the 50-subrequest limit
export const TEAM_LIST_REFRESH = 21600; // seconds; a complete list older than this is walked again
export const TEAM_SEARCH_LIMIT = 10;

export const listKey = (season) => `teams:${season}`; // { loadedAt, teams }: the complete list
export const walkKey = (season) => `teams:${season}:walk`; // { startedAt, nextPage, pageTotal, teams }
// Both keys also hold lastRun (the run record of the walk run that wrote them) and lastError ({ at, status } or null)

export function requireKv(kv) {
  if (!kv) throw new ApiError(503, "The TEAM_LIST KV binding is missing. Add it to wrangler.toml.");
  return kv;
}

/** The stored form of an API team: nameFull is kept only when it differs from name. */
export function trimTeam(t) {
  const record = {
    number: t.teamNumber ?? null,
    name: (t.nameShort || t.nameFull) ?? null,
    city: t.city ?? null,
    stateProv: t.stateProv ?? null,
    country: t.country ?? null,
  };
  if (t.nameFull && t.nameFull !== record.name) record.nameFull = t.nameFull;
  return record;
}

/**
 * A walk run's lastRun record. `work` is { pages } or { events }; the FTC call counts cover only the entries
 * pushed onto `calls` from index `from` on, and subrequests is what the client has used so far.
 */
export function runRecord(api, calls, from, startedAt, status, work, kvWrites) {
  const own = calls.slice(from);
  const finishedAt = Date.now();
  return {
    startedAt, finishedAt, ms: finishedAt - startedAt, status, ...work,
    ftcCalls: own.length,
    rateLimited: own.filter((c) => c.status === 429).length,
    ftcErrors: own.filter((c) => c.status !== 429 && !(c.status >= 200 && c.status < 300)).length,
    subrequests: MAX_OUTBOUND - api.remaining(),
    kvWrites,
  };
}

/**
 * One scheduled run: continues the saved walk (or starts one when the list is missing or stale) for
 * up to TEAM_PAGES_PER_RUN pages. Saves the cursor while unfinished and writes the complete list only
 * after the last page. An FTC error writes only the walk key, with its cursor and teams as they were before
 * the run. Every write carries lastRun and lastError; `calls` is the client's call list. Returns the run's
 * log fields.
 */
export async function refreshTeamList(api, kv, season, calls) {
  requireKv(kv);
  const startedAt = Date.now();
  const from = calls.length;
  const saved = await kv.get(walkKey(season), "json");
  let lastError = saved?.lastError ?? null;
  if (!saved) {
    const list = await kv.get(listKey(season), "json");
    if (list && Date.now() - list.loadedAt < TEAM_LIST_REFRESH * 1000) {
      return { status: "fresh", pages: 0, nextPage: null, pageTotal: null, teams: list.teams.length,
        error: null };
    }
    lastError = list?.lastError ?? null;
  }
  const walk = saved ?? { startedAt: Date.now(), nextPage: 1, pageTotal: null, teams: [] };
  const cursor = { nextPage: walk.nextPage, pageTotal: walk.pageTotal, teams: walk.teams.length };
  let pages = 0;
  let done = false;
  try {
    while (!done && pages < TEAM_PAGES_PER_RUN) {
      const page = walk.nextPage;
      pages++;
      const data = await api(`${season}/teams`, { page }, { cache: false });
      if (page === 1) walk.pageTotal = data.pageTotal || 1;
      const batch = Array.isArray(data.teams) ? data.teams : [];
      walk.teams.push(...batch.map(trimTeam));
      walk.nextPage = page + 1;
      done = !batch.length || walk.nextPage > walk.pageTotal;
    }
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    const lastRun = runRecord(api, calls, from, startedAt, "error", { pages }, 1);
    await kv.put(walkKey(season), JSON.stringify({ startedAt: walk.startedAt, nextPage: cursor.nextPage,
      pageTotal: cursor.pageTotal, teams: walk.teams.slice(0, cursor.teams), lastRun,
      lastError: { at: lastRun.finishedAt, status: e.status ?? null } }));
    return { status: "error", pages, ...cursor, error: e.status }; // the saved cursor is unchanged
  }

  if (!done) {
    walk.lastRun = runRecord(api, calls, from, startedAt, "partial", { pages }, 1);
    walk.lastError = lastError;
    await kv.put(walkKey(season), JSON.stringify(walk));
    return { status: "partial", pages, nextPage: walk.nextPage, pageTotal: walk.pageTotal,
      teams: walk.teams.length, error: null };
  }
  const seen = new Set();
  const teams = walk.teams.filter((t) => !seen.has(t.number) && seen.add(t.number));
  if (teams.length) {
    const lastRun = runRecord(api, calls, from, startedAt, "complete", { pages }, 2);
    await kv.put(listKey(season), JSON.stringify({ loadedAt: Date.now(), teams, lastRun, lastError }));
  }
  await kv.delete(walkKey(season));
  return { status: "complete", pages, nextPage: null, pageTotal: walk.pageTotal, teams: teams.length,
    error: null };
}

/** Up to TEAM_SEARCH_LIMIT teams from the stored list, by number prefix or name substring. */
export async function searchTeams(kv, season, query) {
  const q = query.trim();
  if (q.length < 2 || q.length > 50) return [];
  const list = await requireKv(kv).get(listKey(season), "json");
  if (!list) {
    throw new ApiError(503, "The team list hasn't loaded yet. It loads on a schedule; "
      + "try again in a few minutes.");
  }
  let matches;
  if (/^[0-9]+$/.test(q)) {
    matches = list.teams.filter((t) => String(t.number).startsWith(q));
  } else {
    const needle = q.toLowerCase();
    matches = list.teams.filter((t) => (t.name || "").toLowerCase().includes(needle)
      || (t.nameFull || "").toLowerCase().includes(needle));
  }
  matches.sort((a, b) => (String(a.number) !== q) - (String(b.number) !== q)
    || (a.number || 0) - (b.number || 0));
  return matches.slice(0, TEAM_SEARCH_LIMIT).map(({ number, name, city, stateProv, country }) => ({
    number, name, city, stateProv, country,
  }));
}
