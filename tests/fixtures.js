// Shared FTC API fixtures for the Worker tests.

import { vi } from "vitest";
import { ApiError } from "../src/ftc.js";

export const TODAY = "2026-12-18";

export function match(red, blue, redScore, blueScore,
  { level = "QUALIFICATION", posted = true, description = null, matchNumber = null, fouls = [0, 0] } = {}) {
  const teams = red.map((t, i) => ({ teamNumber: t, station: `Red${i + 1}` }))
    .concat(blue.map((t, i) => ({ teamNumber: t, station: `Blue${i + 1}` })));
  return {
    tournamentLevel: level,
    description,
    matchNumber,
    scoreRedFinal: redScore,
    scoreBlueFinal: blueScore,
    scoreRedFoul: fouls[0], // the points red's fouls gave blue, part of scoreBlueFinal
    scoreBlueFoul: fouls[1],
    postResultTime: posted ? "2026-11-01T10:00:00" : null,
    actualStartTime: null,
    teams,
  };
}

export const EVENT_PAST = {
  code: "USMIQ1", name: "Past Qualifier", typeName: "Qualifier",
  dateStart: "2026-11-01T00:00:00", dateEnd: "2026-11-01T00:00:00",
  venue: "Gym", city: "Rochester", stateprov: "MI", country: "USA",
};
export const EVENT_FUTURE = {
  code: "USMIQ9", name: "Future Qualifier", remote: false,
  dateStart: "2027-01-10T00:00:00", dateEnd: "2027-01-10T00:00:00",
};

export const MATCHES = [
  match([1, 2], [3, 4], 100, 50, { description: "Qualification 1" }), // team 1 wins
  match([3, 1], [2, 4], 40, 90, { matchNumber: 2 }), // team 1 loses
  match([1, 4], [2, 3], 70, 70), // tie
  match([2, 3], [1, 4], 60, 80), // team 1 wins on blue
  match([2, 4], [3, 5], 55, 45), // team 1 not playing
  match([1, 2], [3, 4], 120, 30, { level: "PLAYOFF", matchNumber: 1 }), // counts for record, not OPR
  match([1, 2], [3, 4], null, null, { posted: false }), // unplayed: ignored
  match([], [], 0, 0), // empty alliances: no equations
];

/** A schedule entry (no scores) for qual match `matchNumber`, like {season}/schedule/{code}. */
export function scheduled(matchNumber, red, blue, { level = "QUALIFICATION", description } = {}) {
  const { teams } = match(red, blue, null, null);
  return { description: description === undefined ? `Qualification ${matchNumber}` : description,
    tournamentLevel: level, matchNumber, startTime: "2026-12-18T10:00:00", field: "1", teams };
}

/** A score-details entry for qual match `matchNumber`: [auto, teleop] points per alliance. */
export function matchScore(matchNumber, [redAuto, redTeleop], [blueAuto, blueTeleop]) {
  return {
    matchLevel: "QUALIFICATION", matchSeries: 0, matchNumber, randomization: 0,
    alliances: [
      { alliance: "Red", autoPoints: redAuto, teleopPoints: redTeleop },
      { alliance: "Blue", autoPoints: blueAuto, teleopPoints: blueTeleop },
    ],
  };
}

/**
 * A fake ftcGet(path, params) answering like the FTC API for one team; videos(ids) returns `videos` (null by
 * default) and resolveStream(url) returns `streams[url]` ([] by default).
 */
export function fakeApi({
  rankings, rankingsError, scores, scoresError, schedule, scheduleError, teams, events, matches, videos = null,
  streams = {}, awards,
} = {}) {
  const api = vi.fn(async (path) => {
    if (path.endsWith("/teams")) return { teams: teams ?? [{ teamNumber: 1, nameShort: "Bots" }] };
    if (path.endsWith("/events")) return { events: events ?? [EVENT_FUTURE, EVENT_PAST] };
    if (path.includes("/matches/")) return { matches: matches ?? MATCHES };
    if (path.includes("/awards/")) return awards === undefined ? { awards: [] } : awards;
    if (path.includes("/rankings/")) {
      if (rankingsError) throw rankingsError;
      return {
        rankings: rankings ?? [
          { teamNumber: 1, rank: 2, wins: 2, losses: 1, ties: 1 },
          { teamNumber: 2, rank: 1 }, { teamNumber: 3 }, { teamNumber: 4 }, { teamNumber: 5 },
        ],
      };
    }
    if (path.includes("/scores/")) {
      if (scoresError) throw scoresError;
      return { matchScores: scores ?? [] };
    }
    if (path.includes("/schedule/")) {
      if (scheduleError) throw scheduleError;
      return { schedule: schedule ?? [] };
    }
    throw new Error(`unexpected path ${path}`);
  });
  api.videos = vi.fn(async () => videos);
  api.resolveStream = vi.fn(async (url) => streams[url] ?? []);
  return api;
}

export function team(number, short = null, full = null, extra = {}) {
  return {
    teamNumber: number, nameShort: short, nameFull: full, city: "Troy",
    stateProv: "MI", country: "USA", schoolName: "Secret High", ...extra,
  };
}

/** A fake ftcGet serving `pages` (a list of team lists) as the teams endpoint; remaining() counts down per call. */
export function pagedTeams(pages, pageTotal) {
  const api = vi.fn(async (path, params) => {
    if (!path.endsWith("/teams")) throw new Error(`unexpected path ${path}`);
    const n = params.page;
    const data = { teams: n <= pages.length ? pages[n - 1] : [], pageCurrent: n };
    if (pageTotal !== undefined) data.pageTotal = pageTotal;
    return data;
  });
  api.remaining = () => 50 - api.mock.calls.length;
  return api;
}

/**
 * Stub the global fetch with an FTC API backed by a fake ftcGet: the URL is turned back into
 * (path, params), and an ApiError from the fake becomes an upstream error status.
 */
export function serveUpstream(fake) {
  const fetch = vi.fn(async (url) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v2\.0\//, "");
    const params = Object.fromEntries([...u.searchParams].map(([k, v]) => [k, /^\d+$/.test(v) ? Number(v) : v]));
    try {
      return Response.json(await fake(path, params));
    } catch (e) {
      if (e instanceof ApiError) return new Response(e.message, { status: e.status });
      throw e;
    }
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

/** A Map-backed Workers KV namespace: get(key, "json"), put and delete, with every write recorded. */
export class FakeKV {
  constructor(entries = {}) {
    this.store = new Map(Object.entries(entries)); // key → stored string
    this.reads = []; // keys read, in order
    this.writes = []; // ["put", key, value] or ["delete", key], in order
  }

  async get(key, type) {
    this.reads.push(key);
    const value = this.store.get(key);
    if (value === undefined) return null;
    return type === "json" ? JSON.parse(value) : value;
  }

  async put(key, value) {
    this.writes.push(["put", key, value]);
    this.store.set(key, value);
  }

  async delete(key) {
    this.writes.push(["delete", key]);
    this.store.delete(key);
  }
}

/** A resolveStream result read from a fimav.us page: the IDs with a non-enumerable page flag. */
export function pageResult(...ids) {
  return Object.defineProperty(ids, "page", { value: true });
}

// https://fimav.us/live/2026/USMISECMPWF as served on 2026-12-22, styles trimmed
export const FIMAV_WF_PAGE = `<html lang="en">
<body>
<div class="container">
    <article>
        <h1>Michigan - FiM Championship SE - Woodie Flowers Division</h1>
        <a class="watch-button" href="https://youtube.com/watch?v=WNXJXhVf5n0">2026 MI FTC Michigan - FiM Championship SE - Woodie Flowers Division - Practice Day (Youtube)</a>
        <a class="watch-button" href="https://youtube.com/watch?v=_T8k0-NZXe8">2026 MI FTC Michigan - FiM Championship SE - Woodie Flowers Division - Day 1 (Youtube)</a>
        <a class="watch-button" href="https://youtube.com/watch?v=KCJcjR78468">2026 MI FTC Michigan - FiM Championship SE - Woodie Flowers Division - Day 2 (Youtube)</a>
    </article>
</div>
</body>
</html>`;

// https://fimav.us/live/2026/USMISECMP as served on 2026-12-22, styles trimmed: both divisions interleaved
export const FIMAV_CMP_PAGE = `<html lang="en">
<body>
<div class="container">
    <article>
        <h1>Michigan - FiM Championship SE</h1>
        <a class="watch-button" href="https://youtube.com/watch?v=z9JX3NURqh0">2026 MI FTC Michigan - FiM Championship SE - Marie Curie Division - Practice Day (Youtube)</a>
        <a class="watch-button" href="https://youtube.com/watch?v=WNXJXhVf5n0">2026 MI FTC Michigan - FiM Championship SE - Woodie Flowers Division - Practice Day (Youtube)</a>
        <a class="watch-button" href="https://youtube.com/watch?v=54EtO5LzLLU">2026 MI FTC Michigan - FiM Championship SE - Marie Curie Division - Day 1 (Youtube)</a>
        <a class="watch-button" href="https://youtube.com/watch?v=_T8k0-NZXe8">2026 MI FTC Michigan - FiM Championship SE - Woodie Flowers Division - Day 1 (Youtube)</a>
        <a class="watch-button" href="https://youtube.com/watch?v=bwBx3tYSg_I">2026 MI FTC Michigan - FiM Championship SE - Marie Curie Division - Day 2 (Youtube)</a>
        <a class="watch-button" href="https://youtube.com/watch?v=KCJcjR78468">2026 MI FTC Michigan - FiM Championship SE - Woodie Flowers Division - Day 2 (Youtube)</a>
    </article>
</div>
</body>
</html>`;
