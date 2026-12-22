// FTC Events API client: Basic auth stays in the Worker, responses go through the Cache API.

export const API_BASE = "https://ftc-api.firstinspires.org/v2.0";
// YouTube Data API videos.list, for the start and end times of event streams
export const YOUTUBE_VIDEOS = "https://www.googleapis.com/youtube/v3/videos";
// Most video IDs one videos.list call accepts
export const YOUTUBE_MAX_IDS = 50;
// Subrequests allowed per invocation (free-plan limit): every upstream fetch and every Cache API
// call (match, put, delete) counts, and each createClient client enforces it
export const MAX_OUTBOUND = 50;
// Seasons the API accepts in ?season=, newest first; config() adds FTC_SEASON when it is missing
export const SUPPORTED_SEASONS = [2026, 2025, 2024];
// Most fetches one stream-link resolution makes, and the timeout of each
export const STREAM_MAX_HOPS = 3;
export const STREAM_TIMEOUT_MS = 3000;
// Cache keys of resolved stream links live under a reserved host, so they never collide with an API URL
const STREAM_CACHE_BASE = "https://ftc-alliance-scout.invalid/stream";
const REDIRECTS = [301, 302, 303, 307, 308];
const YOUTUBE_HOSTS = ["youtube.com", "www.youtube.com", "m.youtube.com"];
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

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
 * follows a stream link's redirects to a YouTube video ID (see below).
 */
export function createClient(env, ctx, calls) {
  const { username, token, cacheTtl, cacheTtlFinal, configured, youtubeKey } = config(env);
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
   * The videos.list items (liveStreamingDetails, contentDetails) for up to YOUTUBE_MAX_IDS video IDs, or null
   * with no key, no IDs, fewer than 3 subrequests left or any failure: it never throws. Always cached, under the
   * URL without the key, for CACHE_TTL_FINAL once every returned stream has ended, else CACHE_TTL. The key never
   * reaches the cache key or `calls`.
   */
  ftcGet.videos = async (ids) => {
    if (!youtubeKey || !ids.length || MAX_OUTBOUND - used < 3) return null;
    used += 3;
    const query = new URLSearchParams({
      part: "liveStreamingDetails,contentDetails", id: ids.slice(0, YOUTUBE_MAX_IDS).join(","),
    });
    const keyUrl = `${YOUTUBE_VIDEOS}?${query}`;
    const entry = { path: keyUrl.slice("https://www.googleapis.com/".length), cache: "miss", status: null, ms: 0 };
    calls?.push(entry);
    const started = Date.now();
    const ended = (data) => Array.isArray(data?.items) && data.items.length > 0
      && data.items.every((item) => item?.liveStreamingDetails?.actualEndTime);
    try {
      const data = await fetchCached(keyUrl, (d) => (ended(d) ? cacheTtlFinal : cacheTtl), entry,
        () => fetchYoutube(`${keyUrl}&key=${encodeURIComponent(youtubeKey)}`, entry));
      return Array.isArray(data?.items) ? data.items : [];
    } catch {
      return null; // network error, non-2xx or a bad body: no Watch links, and no error text anywhere
    } finally {
      entry.ms = Date.now() - started;
    }
  };

  /**
   * The YouTube video ID a stream link redirects to, or null: it never throws. Null with no key, a non-http(s)
   * url or fewer than STREAM_MAX_HOPS + 2 subrequests left (match, hops, put), with no subrequest made. Follows
   * at most STREAM_MAX_HOPS manual redirects, stops at the first YouTube Location without fetching it, and never
   * reads a body or sends credentials. The outcome, null included, is cached under the original url for
   * CACHE_TTL_FINAL with opts.final, else CACHE_TTL; only the ID is stored.
   */
  ftcGet.resolveStream = async (url, opts = {}) => {
    if (!youtubeKey || !isHttp(url) || MAX_OUTBOUND - used < STREAM_MAX_HOPS + 2) return null;
    used += STREAM_MAX_HOPS + 2;
    const entry = { path: `stream:${url}`, cache: "miss", status: null, ms: 0 };
    calls?.push(entry);
    const started = Date.now();
    let hops = 0;
    try {
      const data = await fetchCached(`${STREAM_CACHE_BASE}?url=${encodeURIComponent(url)}`,
        opts.final ? cacheTtlFinal : cacheTtl, entry, async () => ({ id: await followStream(url) }));
      return typeof data?.id === "string" && YOUTUBE_ID.test(data.id) ? data.id : null;
    } catch {
      return null;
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
          return null; // network error or timeout
        }
        entry.status = resp.status;
        resp.body?.cancel().catch(() => {}); // the body is never read
        const location = resp.headers.get("Location");
        if (!REDIRECTS.includes(resp.status) || !location || !URL.canParse(location, current)) return null;
        const next = new URL(location, current).href;
        const id = youtubeId(next);
        if (id) return id;
        if (!isHttp(next)) return null;
        current = next;
      }
      return null; // still redirecting after STREAM_MAX_HOPS fetches
    }
  };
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
    if (!resp.ok) throw new Error(`YouTube API error ${resp.status}`);
    return JSON.parse(await resp.text());
  }
}
