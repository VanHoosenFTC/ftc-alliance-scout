// FTC Events API client: Basic auth stays in the Worker, responses go through the Cache API.

export const API_BASE = "https://ftc-api.firstinspires.org/v2.0";
// YouTube Data API videos.list, for the start and end times of event streams
export const YOUTUBE_VIDEOS = "https://www.googleapis.com/youtube/v3/videos";
// Most video IDs one videos.list call accepts
export const YOUTUBE_MAX_IDS = 50;
// Seconds between YouTube re-checks of a stream that is still live (the cache TTL of a batch with a live item)
export const LIVE_RECHECK = 900;
// Subrequests allowed per invocation (free-plan limit): every upstream fetch and every Cache API
// call (match, put, delete) counts, and each createClient client enforces it
export const MAX_OUTBOUND = 50;
// Seasons the API accepts in ?season=, newest first; config() adds FTC_SEASON when it is missing
export const SUPPORTED_SEASONS = [2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019];
// Most fetches one stream-link resolution makes, and the timeout of each
export const STREAM_MAX_HOPS = 3;
export const STREAM_TIMEOUT_MS = 3000;
// Most bytes read from a fimav.us stream page, and most YouTube IDs kept from one
export const STREAM_PAGE_MAX_BYTES = 200_000;
export const STREAM_PAGE_MAX_IDS = 10;
// Cache keys of resolved stream links live under a reserved host, so they never collide with an API URL
const STREAM_CACHE_BASE = "https://ftc-alliance-scout.invalid/streams";
// The only host whose HTML pages are read for YouTube links (FIRST in Michigan's stream pages)
const STREAM_PAGE_HOST = "fimav.us";
// The Orange Alliance API, for per-match video links; X-Application-Origin names this app
export const TOA_BASE = "https://theorangealliance.org/api";
export const TOA_ORIGIN = "ftc-alliance-scout";
export const TOA_TIMEOUT_MS = 5000;
// Cache keys of TOA results (the event key, the trimmed match list) live under the same reserved host
const TOA_CACHE_BASE = "https://ftc-alliance-scout.invalid/toa";
const TOA_EVENT_KEY = /^[A-Za-z0-9-]{1,40}$/;
const REDIRECTS = [301, 302, 303, 307, 308];
const YOUTUBE_HOSTS = ["youtube.com", "www.youtube.com", "m.youtube.com"];
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/** A videos.list item rebuilt from a `yt:<id>` KV record, leaving out its null fields. */
function recordItem(id, { start, end, title, duration }) {
  const item = { id, liveStreamingDetails: { actualStartTime: start } };
  if (end != null) item.liveStreamingDetails.actualEndTime = end;
  if (title != null) item.snippet = { title };
  if (duration != null) item.contentDetails = { duration };
  return item;
}

/** Whether a YouTube error body lists the quotaExceeded reason. */
function quotaExceeded(body) {
  try {
    const errors = JSON.parse(body)?.error?.errors;
    return Array.isArray(errors) && errors.some((e) => e?.reason === "quotaExceeded");
  } catch {
    return false;
  }
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function config(env) {
  const username = env.FTC_API_USERNAME || "";
  const token = env.FTC_API_TOKEN || "";
  const season = Number.parseInt(env.FTC_SEASON ?? "2026", 10); // 2026 = BIOBUZZ (2026-2027)
  return {
    username,
    token,
    season,
    seasons: [...new Set([season, ...SUPPORTED_SEASONS])].sort((a, b) => b - a),
    cacheTtl: Number.parseInt(env.CACHE_TTL ?? "120", 10),
    cacheTtlFinal: Number.parseInt(env.CACHE_TTL_FINAL ?? "86400", 10), // matches and rankings of ended events
    configured: Boolean(username && token),
    youtubeKey: env.YOUTUBE_API_KEY || "", // empty turns the per-match Watch links off
    toaKey: env.TOA_API_KEY || "", // empty turns the TOA match videos off
  };
}

const isHttp = (value) => typeof value === "string" && URL.canParse(value)
  && ["http:", "https:"].includes(new URL(value).protocol);

/** The YouTube video ID of a stream URL (watch?v=, /live/ or youtu.be/), or null for anything else. */
export function youtubeId(value) {
  if (!isHttp(value)) return null;
  const url = new URL(value);
  let id = null;
  if (YOUTUBE_HOSTS.includes(url.hostname)) {
    if (url.pathname === "/watch") id = url.searchParams.get("v");
    else if (url.pathname.startsWith("/live/")) id = url.pathname.slice("/live/".length);
  } else if (url.hostname === "youtu.be") {
    id = url.pathname.slice(1);
  }
  return id !== null && YOUTUBE_ID.test(id) ? id : null;
}

/** TOA's season key: the last two digits of the season and of the next year (2026 → "2627"). */
export function toaSeasonKey(season) {
  const two = (year) => String(year % 100).padStart(2, "0");
  return two(season) + two(season + 1);
}

/**
 * TOA's season event list as { CODE: eventKey }: only the season's events with a string first_event_code, the code
 * uppercased. A code several events share, or whose one event_key isn't a valid key, is left out.
 */
export function toaEventMap(events, season) {
  const seasonKey = toaSeasonKey(season);
  const found = new Map(); // code → its events' keys
  for (const e of events) {
    if (e?.season_key !== seasonKey || typeof e.first_event_code !== "string") continue;
    const code = e.first_event_code.toUpperCase();
    found.set(code, [...(found.get(code) ?? []), e.event_key]);
  }
  const map = {};
  for (const [code, keys] of found) {
    if (keys.length === 1 && typeof keys[0] === "string" && TOA_EVENT_KEY.test(keys[0])) map[code] = keys[0];
  }
  return map;
}

/**
 * A TOA video_url rebuilt as https://www.youtube.com/watch?v=<id>&t=<seconds>s, or null. The value must be an https:
 * URL youtubeId accepts, with a whole-seconds time in t (else start); every other parameter and the fragment are dropped.
 */
export function toaVideoUrl(value) {
  const id = youtubeId(value);
  if (!id || new URL(value).protocol !== "https:") return null;
  const params = new URL(value).searchParams;
  const time = params.get("t") ?? params.get("start");
  if (time === null || !/^\d+s?$/.test(time)) return null;
  return `https://www.youtube.com/watch?v=${id}&t=${Number.parseInt(time, 10)}s`;
}

/** The trimmed item of a TOA match with a valid video, or null: level, series and number come from its match_key. */
function toaItem(match) {
  const url = toaVideoUrl(match?.video_url);
  if (!url || typeof match.match_key !== "string") return null;
  let level, series, number;
  const qual = /-Q(\d+)-(\d+)$/.exec(match.match_key);
  const playoff = /-E(\d{3,})-(\d+)$/.exec(match.match_key);
  if (qual) {
    [level, series, number] = ["Qual", 0, Number(qual[1])];
  } else if (playoff) {
    [level, series, number] = ["Playoff", Number(playoff[1].slice(0, -2)), Number(playoff[1].slice(-2))];
    if (match.tournament_level !== 200 + series) return null;
  } else {
    return null;
  }
  const play = Number((qual || playoff)[2]);
  const teams = (side) => (Array.isArray(match.participants) ? match.participants : [])
    .filter((p) => Math.floor(p?.station / 10) === side && /^\d+$/.test(p?.team_key))
    .map((p) => Number(p.team_key));
  return { level, series, number, play, red: teams(1), blue: teams(2), url };
}

// YouTube watch, embed and youtu.be links in page text; the ID must not run on into more ID characters
const PAGE_YOUTUBE_LINK =
  /\/\/(?:(?:www\.|m\.)?youtube\.com\/(?:watch\?v=|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/g;

/** The YouTube video IDs linked from an HTML page, in page order, without duplicates, at most STREAM_PAGE_MAX_IDS. */
export function pageYoutubeIds(html) {
  const ids = [];
  for (const [, id] of String(html).matchAll(PAGE_YOUTUBE_LINK)) {
    if (!YOUTUBE_ID.test(id) || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length === STREAM_PAGE_MAX_IDS) break;
  }
  return ids;
}

export function buildUrl(path, params = {}) {
  const query = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]),
  ).toString();
  return `${API_BASE}/${path.replace(/^\/+/, "")}` + (query ? `?${query}` : "");
}

/**
 * Returns ftcGet(path, params, opts) for one request: GET {API_BASE}/{path} with Basic auth and
 * caching. opts.final caches for CACHE_TTL_FINAL instead of CACHE_TTL; opts.cache === false skips the
 * Cache API. Each call made is pushed onto `calls` (per request, when given) as { path, cache, status, ms }.
 * The client makes at most MAX_OUTBOUND subrequests: a cached call reserves its worst case (match, fetch,
 * put) before its first await and gives back what it didn't use. With fewer than 3 left a call skips the
 * cache and only fetches; with none left it throws ApiError 503. ftcGet.remaining() is the budget left.
 * ftcGet.videos(ids) is the YouTube videos.list call on the same budget, and ftcGet.resolveStream(url, opts)
 * follows a stream link's redirects to YouTube video IDs (see below). ftcGet.toaMatches(season, code, opts) is an
 * event's TOA matches with a video (see below).
 */
export function createClient(env, ctx, calls) {
  const { username, token, cacheTtl, cacheTtlFinal, configured, youtubeKey, toaKey } = config(env);
  let used = 0; // subrequests made or reserved by this client
  async function ftcGet(path, params, opts = {}) {
    if (!configured) {
      throw new ApiError(503, "FTC API credentials are not configured. Set FTC_API_USERNAME and "
        + "FTC_API_TOKEN as Worker secrets, or in .dev.vars for local dev.");
    }
    const left = MAX_OUTBOUND - used;
    if (left < 1) {
      throw new ApiError(503, `This request used up its budget of ${MAX_OUTBOUND} subrequests `
        + "(FTC API fetches and Cache API calls).");
    }
    const cached = opts.cache !== false && left >= 3;
    used += cached ? 3 : 1;
    const url = buildUrl(path, params);
    const entry = { path: url.slice(API_BASE.length + 1), cache: "miss", status: null, ms: 0 };
    calls?.push(entry);
    const started = Date.now();
    try {
      if (!cached) return await fetchUpstream(url, entry);
      return await fetchCached(url, opts.final ? cacheTtlFinal : cacheTtl, entry, () => fetchUpstream(url, entry));
    } finally {
      entry.ms = Date.now() - started;
    }
  }
  ftcGet.remaining = () => MAX_OUTBOUND - used;

  /**
   * The videos.list items (snippet, liveStreamingDetails, contentDetails) for up to YOUTUBE_MAX_IDS video IDs, in ids
   * order, or null with no key or no IDs: it never throws. Each ID's `yt:<id>` record in TEAM_LIST is read first; an
   * ended record is final and rebuilt as an item with no YouTube call. The rest go in one call, cached under the URL
   * without the key, for CACHE_TTL_FINAL once every returned stream has ended, LIVE_RECHECK while one is live, else
   * CACHE_TTL. A record is written when a started video is first seen and once more when it ends. When the call
   * fails or is skipped (fewer than 3 subrequests left), the KV items are returned, or null with none. The key never
   * reaches KV, the cache key or `calls`.
   */
  ftcGet.videos = async (ids) => {
    if (!youtubeKey || !ids.length) return null;
    const wanted = [...new Set(ids.slice(0, YOUTUBE_MAX_IDS))];
    const kv = env.TEAM_LIST;
    const records = new Map(); // id → valid KV record
    await Promise.all(wanted.map(async (id) => {
      const record = await readVideo(kv, id);
      if (record) records.set(id, record);
    }));
    const items = new Map(); // id → item
    for (const [id, record] of records) items.set(id, recordItem(id, record));
    const ordered = () => wanted.filter((id) => items.has(id)).map((id) => items.get(id));
    const pending = wanted.filter((id) => records.get(id)?.end == null);
    if (!pending.length) return ordered();
    const fallback = () => (items.size ? ordered() : null);
    if (MAX_OUTBOUND - used < 3) return fallback();
    used += 3;
    const query = new URLSearchParams({ part: "snippet,liveStreamingDetails,contentDetails", id: pending.join(",") });
    const keyUrl = `${YOUTUBE_VIDEOS}?${query}`;
    const entry = { path: keyUrl.slice("https://www.googleapis.com/".length), cache: "miss", status: null, ms: 0 };
    calls?.push(entry);
    const started = Date.now();
    let data;
    try {
      data = await fetchCached(keyUrl, videosTtl, entry,
        () => fetchYoutube(`${keyUrl}&key=${encodeURIComponent(youtubeKey)}`, entry));
    } catch {
      return fallback(); // network error, non-2xx or a bad body: no error text anywhere
    } finally {
      entry.ms = Date.now() - started;
    }
    const writes = [];
    for (const item of Array.isArray(data?.items) ? data.items : []) {
      if (!pending.includes(item?.id)) continue;
      items.set(item.id, item);
      const live = item.liveStreamingDetails;
      if (typeof live?.actualStartTime !== "string") continue;
      const record = records.get(item.id);
      if (!record || (record.end == null && live.actualEndTime)) writes.push(writeVideo(kv, item));
    }
    await Promise.all(writes);
    return ordered();
  };

  function videosTtl(data) {
    const items = Array.isArray(data?.items) ? data.items : [];
    if (items.length && items.every((item) => item?.liveStreamingDetails?.actualEndTime)) return cacheTtlFinal;
    if (items.some((item) => item?.liveStreamingDetails?.actualStartTime && !item.liveStreamingDetails.actualEndTime)) {
      return LIVE_RECHECK;
    }
    return cacheTtl;
  }

  /** The `yt:<id>` record, or null when there is none, it isn't valid, or the binding is missing or fails. */
  async function readVideo(kv, id) {
    try {
      const record = await kv.get(`yt:${id}`, "json");
      if (typeof record?.start !== "string" || Number.isNaN(Date.parse(record.start))) return null;
      return record;
    } catch {
      return null;
    }
  }

  function writeVideo(kv, item) {
    if (!kv) return;
    const live = item.liveStreamingDetails;
    const record = {
      start: live.actualStartTime,
      end: live.actualEndTime ?? null,
      title: typeof item.snippet?.title === "string" ? item.snippet.title : null,
      duration: typeof item.contentDetails?.duration === "string" ? item.contentDetails.duration : null,
    };
    const put = (async () => kv.put(`yt:${item.id}`, JSON.stringify(record)))().catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(put);
    else return put;
  }

  /**
   * The YouTube video IDs of a stream link, as an array: it never throws. [] with no key, a non-http(s) url or
   * fewer than STREAM_MAX_HOPS + 2 subrequests left (match, hops, put), with no subrequest made. Follows at most
   * STREAM_MAX_HOPS manual redirects and stops at the first YouTube Location without fetching it ([id]). A 200
   * text/html answer from fimav.us has at most STREAM_PAGE_MAX_BYTES of its body read for YouTube links
   * (pageYoutubeIds), and that array has a non-enumerable `page: true`; every other body is cancelled unread, and
   * no credentials are sent. The outcome, [] included, is cached under the original url for CACHE_TTL_FINAL with
   * opts.final, else CACHE_TTL, as { ids } plus page: true for IDs read from a page.
   */
  ftcGet.resolveStream = async (url, opts = {}) => {
    if (!youtubeKey || !isHttp(url) || MAX_OUTBOUND - used < STREAM_MAX_HOPS + 2) return [];
    used += STREAM_MAX_HOPS + 2;
    const entry = { path: `stream:${url}`, cache: "miss", status: null, ms: 0 };
    calls?.push(entry);
    const started = Date.now();
    let hops = 0;
    try {
      const data = await fetchCached(`${STREAM_CACHE_BASE}?url=${encodeURIComponent(url)}`,
        opts.final ? cacheTtlFinal : cacheTtl, entry, () => followStream(url));
      const ids = Array.isArray(data?.ids)
        ? data.ids.filter((id) => typeof id === "string" && YOUTUBE_ID.test(id)).slice(0, STREAM_PAGE_MAX_IDS)
        : [];
      if (data?.page === true && ids.length) Object.defineProperty(ids, "page", { value: true });
      return ids;
    } catch {
      return [];
    } finally {
      // fetchCached accounts for a match, one fetch and a put: give back the hops it didn't make
      used -= entry.cache === "hit" ? STREAM_MAX_HOPS - 1 : STREAM_MAX_HOPS - hops;
      entry.ms = Date.now() - started;
    }

    async function followStream(current) {
      for (let hop = 0; hop < STREAM_MAX_HOPS; hop++) {
        hops++;
        let resp;
        try {
          resp = await fetch(current, {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(STREAM_TIMEOUT_MS),
            headers: { "User-Agent": "ftc-alliance-scout" },
          });
        } catch {
          return { ids: [] }; // network error or timeout
        }
        entry.status = resp.status;
        if (resp.status === 200 && new URL(current).hostname === STREAM_PAGE_HOST
          && /^text\/html/i.test(resp.headers.get("Content-Type") || "")) {
          const ids = pageYoutubeIds(await readPage(resp));
          return ids.length ? { ids, page: true } : { ids };
        }
        resp.body?.cancel().catch(() => {}); // every other body is never read
        const location = resp.headers.get("Location");
        if (!REDIRECTS.includes(resp.status) || !location || !URL.canParse(location, current)) return { ids: [] };
        const next = new URL(location, current).href;
        const id = youtubeId(next);
        if (id) return { ids: [id] };
        if (!isHttp(next)) return { ids: [] };
        current = next;
      }
      return { ids: [] }; // still redirecting after STREAM_MAX_HOPS fetches
    }
  };

  /**
   * The Orange Alliance matches of an FTC event that have a valid video, as trimmed items
   * { level, series, number, play, red, blue, url }, or null: it never throws. null with no key. The TOA event key
   * comes from the cron's `toa:<season>` map in TEAM_LIST when it has an events object (null when the code isn't in
   * it). Only when that map is missing or can't be read, two cached steps run, else just the second, each skipped
   * (null) with fewer than 3 subrequests left: the TOA event key, found by first_event_code in the
   * season's event list and cached as { key } (key null when no event or several match), for CACHE_TTL_FINAL once
   * found, else CACHE_TTL_FINAL with opts.final, else CACHE_TTL; then that event's matches, cached trimmed for
   * CACHE_TTL_FINAL with opts.final, else CACHE_TTL. A failed fetch or a bad body makes its step return null with
   * nothing cached. The key never reaches a cache key or `calls`.
   */
  ftcGet.toaMatches = async (season, code, opts = {}) => {
    if (!toaKey) return null;
    const seasonKey = toaSeasonKey(season);
    const upper = String(code).toUpperCase();
    const map = await readToaMap(season);
    let key;
    if (map) {
      key = Object.hasOwn(map, upper) ? map[upper] : null;
    } else {
      const mapping = await toaStep(
        `${TOA_CACHE_BASE}/event?season=${season}&code=${encodeURIComponent(upper)}`,
        `toa:event?season_key=${seasonKey}`,
        `${TOA_BASE}/event?season_key=${seasonKey}`,
        (data) => (data.key !== null || opts.final ? cacheTtlFinal : cacheTtl),
        (events) => ({ key: toaEventMap(events, season)[upper] ?? null }),
      );
      key = mapping?.key;
    }
    if (typeof key !== "string" || !TOA_EVENT_KEY.test(key)) return null;
    const items = await toaStep(
      `${TOA_CACHE_BASE}/matches?event=${encodeURIComponent(key)}`,
      `toa:event/${key}/matches`,
      `${TOA_BASE}/event/${encodeURIComponent(key)}/matches`,
      opts.final ? cacheTtlFinal : cacheTtl,
      (matches) => matches.map(toaItem).filter(Boolean),
    );
    return Array.isArray(items) ? items.filter((item) => {
      const url = toaVideoUrl(item?.url);
      return url !== null && url === item.url;
    }) : null;
  };

  /** The events object of the cron's `toa:<season>` map, or null when it is missing, malformed or can't be read. */
  async function readToaMap(season) {
    try {
      const events = (await env.TEAM_LIST.get(`toa:${season}`, "json"))?.events;
      return events && typeof events === "object" && !Array.isArray(events) ? events : null;
    } catch {
      return null; // no binding, or the read failed
    }
  }

  /**
   * The season's TOA event map ({ CODE: eventKey }, see toaEventMap) from one uncached GET of its event list on 1
   * subrequest, for the cron; null with no key, no subrequest left, or on any failure: it never throws.
   */
  ftcGet.toaEventMap = async (season) => {
    if (!toaKey || MAX_OUTBOUND - used < 1) return null;
    used += 1;
    const seasonKey = toaSeasonKey(season);
    const entry = { path: `toa:event?season_key=${seasonKey}`, cache: "miss", status: null, ms: 0 };
    calls?.push(entry);
    const started = Date.now();
    try {
      return toaEventMap(await fetchToa(`${TOA_BASE}/event?season_key=${seasonKey}`, entry), season);
    } catch {
      return null; // network error, timeout, non-2xx or a bad body: no error text anywhere
    } finally {
      entry.ms = Date.now() - started;
    }
  };

  /** One cached TOA GET reduced by trim(), on 3 reserved subrequests; null when skipped or on any failure. */
  async function toaStep(cacheUrl, path, url, ttl, trim) {
    if (MAX_OUTBOUND - used < 3) return null;
    used += 3;
    const entry = { path, cache: "miss", status: null, ms: 0 };
    calls?.push(entry);
    const started = Date.now();
    try {
      return await fetchCached(cacheUrl, ttl, entry, async () => trim(await fetchToa(url, entry)));
    } catch {
      return null; // network error, timeout, non-2xx or a bad body: no error text anywhere
    } finally {
      entry.ms = Date.now() - started;
    }
  }

  async function fetchToa(url, entry) {
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(TOA_TIMEOUT_MS),
      headers: {
        "X-TOA-Key": toaKey,
        "X-Application-Origin": TOA_ORIGIN,
        Accept: "application/json",
        "User-Agent": "ftc-alliance-scout",
      },
    });
    entry.status = resp.status;
    if (!resp.ok) {
      resp.body?.cancel().catch(() => {});
      throw new Error(`TOA API error ${resp.status}`);
    }
    const data = JSON.parse(await resp.text());
    if (!Array.isArray(data)) throw new Error("TOA API answered with no array");
    return data;
  }

  /** Up to STREAM_PAGE_MAX_BYTES of a response body as UTF-8 text; the rest is cancelled unread. "" on a read error. */
  async function readPage(resp) {
    if (!resp.body) return "";
    const reader = resp.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (size < STREAM_PAGE_MAX_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        size += value.byteLength;
      }
    } catch {
      return ""; // the timeout fired or the connection dropped mid-body
    } finally {
      reader.cancel().catch(() => {});
    }
    const bytes = new Uint8Array(Math.min(size, STREAM_PAGE_MAX_BYTES));
    let at = 0;
    for (const chunk of chunks) {
      const part = chunk.subarray(0, bytes.length - at);
      bytes.set(part, at);
      at += part.length;
    }
    return new TextDecoder().decode(bytes);
  }
  return ftcGet;

  /** Cached GET: url is the cache key, load() fetches on a miss; ttl is seconds, or a function of the data. */
  async function fetchCached(url, ttl, entry, load) {
    const key = new Request(url); // no auth header or API key: credentials never reach the cache
    const cache = caches.default;

    const now = Date.now();
    const hit = await cache.match(key);
    // freshness uses the TTL the entry was stored with; a missing or bad X-Cache-Ttl is stale
    if (hit && now - Number(hit.headers.get("X-Cached-At"))
      < Number.parseInt(hit.headers.get("X-Cache-Ttl"), 10) * 1000) {
      used -= 2; // no fetch, no put
      entry.cache = "hit";
      return hit.json();
    }

    let data;
    try {
      data = await load();
    } catch (e) {
      used -= 1; // no put
      throw e;
    }
    if (typeof ttl === "function") ttl = ttl(data);
    const stored = new Response(JSON.stringify(data), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `max-age=${ttl}`,
        "X-Cache-Ttl": String(ttl),
        "X-Cached-At": String(now),
      },
    });
    const put = cache.put(key, stored);
    if (ctx?.waitUntil) ctx.waitUntil(put);
    else await put;
    return data;
  }

  async function fetchUpstream(url, entry) {
    let resp;
    try {
      resp = await fetch(url, {
        headers: {
          Authorization: `Basic ${btoa(`${username}:${token}`)}`,
          Accept: "application/json",
          "User-Agent": "ftc-alliance-scout",
        },
      });
    } catch (e) {
      throw new ApiError(502, `Could not reach FTC API: ${e.message}`);
    }
    entry.status = resp.status;
    const body = await resp.text();
    if (!resp.ok) {
      if (resp.status === 401) {
        throw new ApiError(401, "FTC API rejected the credentials (401). "
          + "Check the Worker secrets or .dev.vars.");
      }
      throw new ApiError(resp.status, `FTC API error ${resp.status}: ${body.slice(0, 300)}`);
    }
    return body.trim() ? JSON.parse(body) : {};
  }

  async function fetchYoutube(url, entry) {
    const resp = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "ftc-alliance-scout" } });
    entry.status = resp.status;
    if (resp.status === 403 && quotaExceeded(await resp.text())) entry.reason = "quotaExceeded";
    if (!resp.ok) throw new Error(`YouTube API error ${resp.status}`);
    return JSON.parse(await resp.text());
  }
}
