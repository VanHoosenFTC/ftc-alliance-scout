// Analytics and team summaries. `api` is an ftcGet(path, params, opts) function from createClient.

import { ApiError, youtubeId } from "./ftc.js";
import { walkRatings } from "./rating.js";

export { youtubeId };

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

/** Whether two lists of team numbers hold the same teams. */
function sameTeams(a, b) {
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((n) => set.has(n));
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

/**
 * qualAlliances with non-penalty scores (npOPR, as FTCScout ranks by): each alliance's final score less the
 * other alliance's scoreFoul, the points that alliance's fouls gave it. A foul field that isn't a number counts as 0.
 */
export function npQualAlliances(matches) {
  const foul = (x) => (typeof x === "number" ? x : 0);
  return qualAlliances(matches.map((m) => (isScored(m) ? { ...m,
    scoreRedFinal: m.scoreRedFinal - foul(m.scoreBlueFoul),
    scoreBlueFinal: m.scoreBlueFinal - foul(m.scoreRedFoul) } : m)));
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

/** The event's stream URLs: liveStreamUrl then webcasts, trimmed, http(s) only, without duplicates. */
export function eventVideos(ev) {
  const raw = [ev.liveStreamUrl, ...(Array.isArray(ev.webcasts) ? ev.webcasts : [])];
  const videos = [];
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const url = value.trim();
    if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol)) continue;
    if (!videos.includes(url)) videos.push(url);
  }
  return videos;
}

// Seconds a Watch link starts before the match's actualStartTime
export const WATCH_LEAD_IN = 10;
// Seconds a recording must be shorter than its live time before offsets count back from actualEndTime
export const RECORDING_GAP_THRESHOLD = 60;
// Most redirecting stream links resolved per event (each needs 5 subrequests left)
export const STREAM_MAX_RESOLVE = 3;

/** FIRST in Michigan's stream page for an event, tried when a Michigan event's own stream URLs give no video. */
export function fimavUrl(season, code) {
  return `https://fimav.us/live/${season}/${encodeURIComponent(code)}`;
}

/** A Michigan event: stateprov MI, or a code starting USMI. */
export function isMichigan(ev) {
  return (typeof ev.stateprov === "string" && ev.stateprov.trim().toUpperCase() === "MI")
    || (typeof ev.code === "string" && ev.code.toUpperCase().startsWith("USMI"));
}

/** The division name of a division event: the text after the last " - " in its name, else null. */
export function divisionName(ev) {
  if (typeof ev.divisionCode !== "string" || !ev.divisionCode || typeof ev.name !== "string") return null;
  const at = ev.name.lastIndexOf(" - ");
  const name = at < 0 ? "" : ev.name.slice(at + 3).trim();
  return name || null;
}

/** The event's YouTube video IDs, in eventVideos order, without duplicates. */
export function eventYoutubeIds(ev) {
  return [...new Set(eventVideos(ev).map(youtubeId).filter(Boolean))];
}

/** Milliseconds the wall clock in timeZone is ahead of UTC at the instant ms. */
function zoneOffset(ms, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(ms).map((p) => [p.type, Number(p.value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
    - Math.floor(ms / 1000) * 1000;
}

/**
 * A match time as epoch milliseconds: with Z or an offset as given, else as wall-clock time in timeZone (the
 * event's IANA zone). null when the time or zone is missing or invalid.
 */
export function matchInstant(time, timeZone) {
  const m = typeof time === "string"
    && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(time);
  if (!m) return null;
  if (m[8]) {
    const ms = Date.parse(time);
    return Number.isNaN(ms) ? null : ms;
  }
  const [y, mo, d, h, mi, sec = 0] = m.slice(1, 7).map((x) => Number(x ?? 0));
  const wall = Date.UTC(y, mo - 1, d, h, mi, sec, m[7] ? Math.floor(Number(m[7]) * 1000) : 0);
  const check = new Date(wall);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || check.getUTCHours() !== h) return null;
  if (typeof timeZone !== "string" || !timeZone) return null;
  try {
    // the offset at the first guess can be off by a DST change; the second pass corrects it
    const guess = wall - zoneOffset(wall, timeZone);
    return wall - zoneOffset(guess, timeZone);
  } catch {
    return null; // not a time zone Intl knows
  }
}

/** Whole seconds in a strict ISO 8601 duration P[nD][T[nH][nM][nS]] (integer parts), else null. */
export function parseDuration(value) {
  const m = typeof value === "string" && /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!m || value === "P" || value.endsWith("T")) return null;
  const [d = 0, h = 0, mi = 0, sec = 0] = m.slice(1).map((x) => Number(x ?? 0));
  return ((d * 24 + h) * 60 + mi) * 60 + sec;
}

/**
 * The stream for a match among those whose span holds it (in order): the first, unless it was read from a
 * fimav.us page (page set). Then the only page stream holding it, or among several the only one whose title
 * contains division (ignoring case); else null.
 */
function pickStream(holding, division) {
  if (!holding.length || !holding[0].page) return holding[0] ?? null;
  const pages = holding.filter((s) => s.page);
  if (pages.length === 1) return pages[0];
  if (!division) return null;
  const named = pages.filter((s) => s.title?.toLowerCase().includes(division.toLowerCase()));
  return named.length === 1 ? named[0] : null;
}

/**
 * The Watch link for a match starting at matchMs, opened WATCH_LEAD_IN seconds early: the first stream (in order)
 * whose span holds it, with page-read streams settled by title (pickStream). streams are { id, start, end, ref,
 * duration, title, page? } in epoch ms; a null end is still live until now. Offsets count from ref (start when
 * absent); with a known duration (seconds), a match outside the recording gets null.
 */
export function watchUrl(matchMs, streams, now = Date.now(), division = null) {
  if (matchMs === null) return null;
  const stream = pickStream(streams.filter((s) => s.start <= matchMs && matchMs <= (s.end ?? now)), division);
  if (!stream) return null;
  const raw = Math.floor((matchMs - (stream.ref ?? stream.start)) / 1000);
  if (raw < 0 || (stream.duration != null && raw > stream.duration)) return null;
  return `https://www.youtube.com/watch?v=${stream.id}&t=${Math.max(0, raw - WATCH_LEAD_IN)}s`;
}

/**
 * The streams of videos.list items for ids, in ids order; items without an actualStartTime are left out. A
 * recording more than RECORDING_GAP_THRESHOLD seconds shorter than its ended live span counts offsets back from
 * actualEndTime (ref = end - duration) and has gap set; every other stream counts from actualStartTime. title is
 * snippet.title (or null), and page is set for IDs in pageIds (read from a fimav.us page).
 */
export function streamSpans(items, ids, pageIds = new Set()) {
  const spans = [];
  for (const item of items) {
    const details = item?.liveStreamingDetails || {};
    const start = Date.parse(details.actualStartTime);
    if (!ids.includes(item?.id) || Number.isNaN(start)) continue;
    const parsed = details.actualEndTime ? Date.parse(details.actualEndTime) : null;
    const end = Number.isNaN(parsed) ? null : parsed;
    const title = typeof item.snippet?.title === "string" ? item.snippet.title : null;
    const span = { id: item.id, start, end, ref: start, duration: null, title };
    if (pageIds.has(item.id)) span.page = true;
    const duration = parseDuration(item.contentDetails?.duration);
    const gap = end !== null && duration > 0 ? (end - start) / 1000 - duration : 0;
    if (gap > RECORDING_GAP_THRESHOLD) Object.assign(span, { ref: end - duration * 1000, duration, gap });
    spans.push(span);
  }
  return spans.sort((x, y) => ids.indexOf(x.id) - ids.indexOf(y.id));
}

/** The event's detail fields and status: how the summary lists each event. */
function eventDetails(ev, status) {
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
    videos: eventVideos(ev),
    status,
  };
}

/** The event fields with empty stats: how the event route returns an upcoming event. */
function eventBase(ev, status) {
  return {
    ...eventDetails(ev, status),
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
    rating: null,
  };
}

/**
 * walkRatings from the OPR walk state (or a promise of it), or null when there is none or anything throws, so the
 * rating never changes a route's status or other fields.
 */
async function safeRatings(walk, start, alliances, teams) {
  try {
    return walkRatings(await walk, start, alliances, teams);
  } catch {
    return null;
  }
}

/** The rounded sum of the alliance's ratings, or null unless the alliance has teams and every one has a rating. */
function ratingSum(ratings, teams) {
  if (!ratings || !teams.length || !teams.every((n) => ratings.has(n))) return null;
  return round2(teams.reduce((s, n) => s + ratings.get(n), 0));
}

/**
 * A team's rating as of `today` (the prior from the walk's events that ended before it), rounded, or null without
 * a walk state or ended events.
 */
export async function seasonRating(walk, team, today = todayUtc()) {
  const ratings = await safeRatings(walk, today, [], [team]);
  return ratings ? round2(ratings.get(team)) : null;
}

/**
 * One event's entry for the team. `walk` is the season's OPR walk state, or a promise of it, for `rating` and each
 * upcoming match's ratingRed/ratingBlue; without it they are null.
 */
export async function eventSummary(api, season, ev, team, today, walk) {
  const code = ev.code;
  const status = eventStatus(ev, today);
  const out = eventBase(ev, status);
  const start = parseDate(ev.dateStart);
  if (status === "upcoming") {
    // the prior as of the event's start, from the walk alone
    const ratings = await safeRatings(walk, start, [], [team]);
    if (ratings) out.rating = round2(ratings.get(team));
    return out;
  }
  const opts = { final: status === "completed" }; // ended events no longer change: long cache TTL

  const matches = (await api(`${season}/matches/${code}`, undefined, opts)).matches || [];
  const scored = matches.filter((m) => isScored(m) && !isPractice(m)); // practice matches never count

  // Record across all (qual + playoff) matches the team played in
  // and the per-match results the team page lists under each event
  let w = 0, l = 0, t = 0;
  const played = [];
  const starts = new Map(); // played entry → the match's actualStartTime, for its Watch link
  const sources = new Map(); // played entry → its FTC match, for pairing with TOA's match videos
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
    const entry = {
      name: m.description || `Match ${m.matchNumber ?? "None"}`,
      level: isQual(m) ? "Qual" : "Playoff",
      alliance,
      partners: own.filter((n) => n !== team),
      opponents: other,
      redScore: m.scoreRedFinal,
      blueScore: m.scoreBlueFinal,
      result,
      watchUrl: null,
    };
    played.push(entry);
    starts.set(entry, m.actualStartTime);
    sources.set(entry, m);
  }
  out.matchesPlayed = w + l + t;
  out.record = { wins: w, losses: l, ties: t };
  out.matches = played.sort((x, y) => (x.level !== "Qual") - (y.level !== "Qual"));

  // npOPR (non-penalty OPR) from qualification matches
  const alliances = npQualAlliances(scored);
  const oprs = computeOpr(alliances);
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
  const sides = new Map(); // upcoming entry → [red, blue], for its rating sums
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
      // Predicted scores are alliance npOPR sums, only when every team has an npOPR at this event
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
        ratingRed: null,
        ratingBlue: null,
      });
      sides.set(upcoming.at(-1), [red, blue]);
    }
    out.upcomingMatches = upcoming.sort((x, y) => x.matchNumber - y.matchNumber);
  }

  // Ratings at this event: priors from the walk's events that ended before it started, solved with its qual alliances
  const ratings = await safeRatings(walk, start, alliances, [team, ...[...sides.values()].flat(2)]);
  if (ratings) out.rating = round2(ratings.get(team));
  for (const [entry, [red, blue]] of sides) {
    const [r, b] = [ratingSum(ratings, red), ratingSum(ratings, blue)];
    if (r !== null && b !== null) [entry.ratingRed, entry.ratingBlue] = [r, b];
  }

  // Watch links: TOA's match videos first, paired by level, series and match number (the highest play wins)
  // and used only when both alliances agree with FTC's
  const toa = api.toaMatches && played.length ? await api.toaMatches(season, code, opts) : null;
  if (toa) {
    for (const [entry, m] of sources) {
      const qual = isQual(m);
      const item = toa
        .filter((i) => (qual ? i.level === "Qual" : i.level === "Playoff" && i.series === m.series)
          && i.number === m.matchNumber)
        .reduce((best, i) => (!best || i.play > best.play ? i : best), null);
      if (item && sameTeams(item.red, allianceTeams(m, "red")) && sameTeams(item.blue, allianceTeams(m, "blue"))) {
        entry.watchUrl = item.url;
      }
    }
  }

  // Computed Watch links for the matches still without one: one YouTube call for the stream times, only when such
  // a match has a start time; a stream link that isn't a YouTube URL first has its redirects followed, for at most STREAM_MAX_RESOLVE links,
  // and a Michigan event with no video from those tries its fimav.us page as one of them
  const unlinked = [...starts].filter(([entry]) => entry.watchUrl === null);
  if (unlinked.some(([, time]) => Boolean(time))) {
    const found = [];
    const pageIds = new Set(); // IDs read from a fimav.us page, as opposed to a direct URL or a redirect
    let resolved = 0;
    const resolve = async (url) => {
      resolved++;
      const ids = await api.resolveStream(url, opts);
      if (ids.page) for (const id of ids) pageIds.add(id);
      found.push(...ids);
    };
    const urls = eventVideos(ev);
    for (const url of urls) {
      const id = youtubeId(url);
      if (id) found.push(id);
      else if (resolved < STREAM_MAX_RESOLVE) await resolve(url);
    }
    const candidate = isMichigan(ev) ? fimavUrl(season, code) : null;
    if (candidate && !found.length && !urls.includes(candidate) && resolved < STREAM_MAX_RESOLVE) {
      await resolve(candidate);
    }
    const ids = [...new Set(found)];
    const items = ids.length ? await api.videos(ids) : null;
    if (items) {
      const streams = streamSpans(items, ids, pageIds);
      for (const { id, gap } of streams) {
        if (gap) console.log(JSON.stringify({ msg: "YouTube recording gap", event: code, video: id,
          gapSeconds: Math.round(gap) }));
      }
      const division = divisionName(ev);
      for (const [entry, time] of unlinked) {
        entry.watchUrl = watchUrl(matchInstant(time, ev.timezone), streams, Date.now(), division);
      }
    }
  }
  return out;
}

/** The FTC season name, "2019–20" for 2019. */
const seasonName = (season) => `${season}–${String(season + 1).slice(2)}`;

export async function teamInfo(api, season, team) {
  let data;
  try {
    data = await api(`${season}/teams`, { teamNumber: team });
  } catch (e) {
    // FTC answers 400 "Team number N was not found" for a team that didn't play that season
    if (e.status === 400 && /Team number \d+ was not found/.test(e.message)) {
      throw new ApiError(404, `Team ${team} has no ${seasonName(season)} season.`);
    }
    throw e;
  }
  const teams = data.teams || [];
  if (!teams.length) throw new ApiError(404, `Team ${team} has no ${seasonName(season)} season.`);
  return teams[0];
}

export async function teamSummary(api, season, team, today = todayUtc()) {
  const info = await teamInfo(api, season, team);
  const events = (await api(`${season}/events`, { teamNumber: team })).events || [];
  const sorted = [...events].sort((x, y) => {
    const a = x.dateStart || "", b = y.dateStart || "";
    return a < b ? -1 : a > b ? 1 : 0;
  });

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
    events: sorted.map((ev) => eventDetails(ev, eventStatus(ev, today))),
  };
}

/**
 * One event's entry for the team, in the eventSummary shape. The code is looked up in the team's own
 * event list (the summary's call and cache key), so upstream paths use the server's code and dates.
 */
export async function teamEvent(api, season, team, code, today = todayUtc(), walk = null) {
  const events = (await api(`${season}/events`, { teamNumber: team })).events || [];
  const ev = events.find((e) => String(e.code).toUpperCase() === code.toUpperCase());
  if (!ev) throw new ApiError(404, `Team ${team} is not listed at event ${code} in the ${season} season.`);
  return eventSummary(api, season, ev, team, today, walk);
}

/**
 * The team's awards in the season, trimmed to { name, series, eventCode, eventName } (never `person` or any other
 * field), newest event first. Event names and dates come from the team's own event list (the summary's call and
 * cache key); awards with no matching event or date go last, and ties keep the API's order.
 */
export async function teamAwards(api, season, team) {
  const [awardData, eventData] = await Promise.all([api(`${season}/awards/${team}`),
    api(`${season}/events`, { teamNumber: team })]);
  const events = eventData.events || [];
  const raw = Array.isArray(awardData.awards) ? awardData.awards : [];
  const entries = [];
  for (const a of raw) {
    const name = typeof a?.name === "string" ? a.name.trim() : "";
    if (!name) continue;
    const eventCode = typeof a.eventCode === "string" ? a.eventCode : null;
    const ev = eventCode === null ? undefined
      : events.find((e) => String(e.code).toUpperCase() === eventCode.toUpperCase());
    const series = Number.isFinite(a.series) ? a.series : null;
    entries.push({ award: { name, series, eventCode, eventName: ev ? get(ev, "name") : null },
      date: (ev && ev.dateStart) || "" });
  }
  entries.sort((x, y) => (x.date === y.date ? 0 : !x.date ? 1 : !y.date ? -1 : x.date > y.date ? -1 : 1));
  return { season, team, awards: entries.map((e) => e.award) };
}
