// The TOA event map: a scheduled step that stores each season's FTC event code → TOA event_key map in Workers KV,
// so the event route needn't download TOA's whole season event list.

import { requireKv } from "./teams.js";

export const TOA_MAP_REFRESH = 21600; // seconds; a season's map is fetched again after this

export const toaMapKey = (season) => `toa:${season}`; // { season, updatedAt, events: { CODE: eventKey } }

const isFresh = (map, now) => typeof map === "object" && map !== null && typeof map.updatedAt === "number"
  && now - map.updatedAt < TOA_MAP_REFRESH * 1000;

/**
 * One scheduled run: refreshes the map of the first season (newest first) whose `toa:<season>` is missing, malformed
 * or TOA_MAP_REFRESH old, with one uncached TOA call and one KV write. With no TOA key it reads nothing; a TOA
 * failure writes nothing, so the old map stays. `calls` is the client's call list. Returns the run's log fields.
 */
export async function refreshToaMap(api, kv, seasons, toaKey, calls) {
  if (!toaKey) return { season: null, status: "off", events: 0, error: null };
  requireKv(kv);
  const now = Date.now();
  let season = null;
  for (const s of seasons) {
    if (!isFresh(await kv.get(toaMapKey(s), "json"), now)) {
      season = s;
      break;
    }
  }
  if (season === null) return { season: null, status: "idle", events: 0, error: null };
  if (api.remaining() < 1) return { season, status: "no-budget", events: 0, error: null };
  const from = calls.length;
  const events = await api.toaEventMap(season);
  if (!events) {
    const status = calls[from]?.status ?? null;
    return { season, status: "error", events: 0, error: status >= 200 && status < 300 ? null : status };
  }
  await kv.put(toaMapKey(season), JSON.stringify({ season, updatedAt: Date.now(), events }));
  return { season, status: "done", events: Object.keys(events).length, error: null };
}
