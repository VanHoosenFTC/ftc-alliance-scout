// FTC Events API client: Basic auth stays in the Worker, responses go through the Cache API.

export const API_BASE = "https://ftc-api.firstinspires.org/v2.0";
export const MAX_OUTBOUND = 50; // API client calls allowed per request (free-plan subrequest limit)

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function config(env) {
  const username = env.FTC_API_USERNAME || "";
  const token = env.FTC_API_TOKEN || "";
  return {
    username,
    token,
    season: Number.parseInt(env.FTC_SEASON ?? "2026", 10), // 2026 = BIOBUZZ (2026-2027)
    cacheTtl: Number.parseInt(env.CACHE_TTL ?? "120", 10),
    cacheTtlFinal: Number.parseInt(env.CACHE_TTL_FINAL ?? "86400", 10), // matches and rankings of ended events
    configured: Boolean(username && token),
  };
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
 */
export function createClient(env, ctx, calls) {
  const { username, token, cacheTtl, cacheTtlFinal, configured } = config(env);
  return async function ftcGet(path, params, opts = {}) {
    if (!configured) {
      throw new ApiError(503, "FTC API credentials are not configured. Set FTC_API_USERNAME and "
        + "FTC_API_TOKEN as Worker secrets, or in .dev.vars for local dev.");
    }
    const url = buildUrl(path, params);
    const entry = { path: url.slice(API_BASE.length + 1), cache: "miss", status: null, ms: 0 };
    calls?.push(entry);
    const started = Date.now();
    try {
      if (opts.cache === false) return await fetchUpstream(url, entry);
      return await fetchCached(url, opts.final ? cacheTtlFinal : cacheTtl, entry);
    } finally {
      entry.ms = Date.now() - started;
    }
  };

  async function fetchCached(url, ttl, entry) {
    const key = new Request(url); // no auth header: credentials never reach the cache
    const cache = caches.default;

    const now = Date.now();
    const hit = await cache.match(key);
    // freshness uses the TTL the entry was stored with; a missing or bad X-Cache-Ttl is stale
    if (hit && now - Number(hit.headers.get("X-Cached-At"))
      < Number.parseInt(hit.headers.get("X-Cache-Ttl"), 10) * 1000) {
      entry.cache = "hit";
      return hit.json();
    }

    const data = await fetchUpstream(url, entry);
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
}
