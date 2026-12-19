// The season's team list (in memory per isolate, single flight) and the team search over it.

import { MAX_OUTBOUND } from "./ftc.js";

export const TEAM_LIST_TTL = 3600; // seconds; the season's full team list changes slowly
export const TEAM_SEARCH_LIMIT = 10;

const teamLists = new Map(); // season → { loadedAt, teams }
const loading = new Map(); // season → promise of the page walk in progress

export function resetTeamLists() {
  teamLists.clear();
  loading.clear();
}

export async function loadTeamList(api, season) {
  let teams = [];
  for (let page = 1, total = 1; page <= Math.min(total, MAX_OUTBOUND); page++) {
    const data = await api(`${season}/teams`, { page });
    const batch = data.teams || [];
    if (!batch.length) break;
    teams = teams.concat(batch);
    if (page === 1) total = data.pageTotal || 1;
  }
  return teams;
}

/** Every team registered for the season, merged across the API's pages. */
export function teamList(api, season) {
  const now = Date.now();
  const hit = teamLists.get(season);
  if (hit && now - hit.loadedAt < TEAM_LIST_TTL * 1000) return Promise.resolve(hit.teams);
  if (!loading.has(season)) {
    const walk = loadTeamList(api, season)
      .then((teams) => {
        teamLists.set(season, { loadedAt: now, teams });
        return teams;
      })
      .finally(() => loading.delete(season));
    loading.set(season, walk);
  }
  return loading.get(season);
}

/** Up to TEAM_SEARCH_LIMIT teams by number prefix or name substring. */
export async function searchTeams(api, season, query) {
  const q = query.trim();
  if (q.length < 2 || q.length > 50) return [];
  const teams = await teamList(api, season);
  let matches;
  if (/^[0-9]+$/.test(q)) {
    matches = teams.filter((t) => String(t.teamNumber).startsWith(q));
  } else {
    const needle = q.toLowerCase();
    matches = teams.filter((t) => (t.nameShort || "").toLowerCase().includes(needle)
      || (t.nameFull || "").toLowerCase().includes(needle));
  }
  matches.sort((a, b) => (String(a.teamNumber) !== q) - (String(b.teamNumber) !== q)
    || (a.teamNumber || 0) - (b.teamNumber || 0));
  return matches.slice(0, TEAM_SEARCH_LIMIT).map((t) => ({
    number: t.teamNumber ?? null,
    name: (t.nameShort || t.nameFull) ?? null,
    city: t.city ?? null,
    stateProv: t.stateProv ?? null,
    country: t.country ?? null,
  }));
}
