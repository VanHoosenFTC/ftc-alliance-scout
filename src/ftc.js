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
    configured: Boolean(username && token),
  };
}

export function buildUrl(path, params = {}) {
  const query = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]),
  ).toString();
  return `${API_BASE}/${path.replace(/^\/+/, "")}` + (query ? `?${query}` : "");
}

/** Returns ftcGet(path, params) for one request: GET {API_BASE}/{path} with Basic auth and caching. */
export function createClient(env, ctx) {
  const { username, token, cacheTtl, configured } = config(env);
  return async function ftcGet(path, params) {
    if (!configured) {
      throw new ApiError(503, "FTC API credentials are not configured. Set FTC_API_USERNAME and "
        + "FTC_API_TOKEN as Worker secrets, or in .dev.vars for local dev.");
    }
    const url = buildUrl(path, params);
    const key = new Request(url); // no auth header: credentials never reach the cache
    const cache = caches.default;

    const now = Date.now();
    const hit = await cache.match(key);
    if (hit && now - Number(hit.headers.get("X-Cached-At")) < cacheTtl * 1000) {
      return hit.json();
    }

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
    const body = await resp.text();
    if (!resp.ok) {
      if (resp.status === 401) {
        throw new ApiError(401, "FTC API rejected the credentials (401). "
          + "Check the Worker secrets or .dev.vars.");
      }
      throw new ApiError(resp.status, `FTC API error ${resp.status}: ${body.slice(0, 300)}`);
    }
    const data = body.trim() ? JSON.parse(body) : {};

    const stored = new Response(JSON.stringify(data), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `max-age=${cacheTtl}`,
        "X-Cached-At": String(now),
      },
    });
    const put = cache.put(key, stored);
    if (ctx?.waitUntil) ctx.waitUntil(put);
    else await put;
    return data;
  };
}
