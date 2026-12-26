// The logic behind scripts/backtest.mjs: arguments, .dev.vars, and sequential FTC fetches cached on disk. fetch and
// fs (node:fs/promises-like: readFile, writeFile, mkdir) are injected; the Worker doesn't use this module.

import { backtest, formatTable } from "./backtest.js";
import { API_BASE, SUPPORTED_SEASONS } from "./ftc.js";
import { eventStatus, todayUtc } from "./summary.js";

export const DEFAULT_SEASON = 2026; // when neither --season nor FTC_SEASON in .dev.vars is set
export const CACHE_ROOT = ".backtest-cache"; // raw responses go to <CACHE_ROOT>/<season>/

/** An error whose message is safe to print: it never holds credentials. */
export class BacktestError extends Error {}

/** KEY=VALUE lines of a .dev.vars file into an object; blank lines and # comments are ignored. */
export function parseDevVars(text) {
  const vars = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const eq = line.indexOf("=");
    if (!line || line.startsWith("#") || eq < 1) continue;
    vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return vars;
}

/** `--season <year>` (else FTC_SEASON, else DEFAULT_SEASON) and `--max-events <n>` into { season, maxEvents }. */
export function parseArgs(argv, vars = {}) {
  const opts = { season: vars.FTC_SEASON || String(DEFAULT_SEASON), maxEvents: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag !== "--season" && flag !== "--max-events") throw new BacktestError(`Unknown argument: ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw new BacktestError(`${flag} needs a value`);
    if (flag === "--season") opts.season = value;
    else if (/^[1-9]\d*$/.test(value)) opts.maxEvents = Number(value);
    else throw new BacktestError("--max-events must be a positive whole number");
  }
  const season = Number(opts.season);
  if (!SUPPORTED_SEASONS.includes(season)) {
    throw new BacktestError(`Unsupported season ${opts.season}; supported seasons: ${SUPPORTED_SEASONS.join(", ")}`);
  }
  return { season, maxEvents: opts.maxEvents };
}

/** The Basic auth header value from .dev.vars, or null when either credential is missing. */
export function authHeader(vars) {
  const user = vars.FTC_API_USERNAME;
  const token = vars.FTC_API_TOKEN;
  return user && token ? `Basic ${btoa(`${user}:${token}`)}` : null;
}

/** The file's text, or null when it doesn't exist. */
async function readText(fs, file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * A getter for API paths that reads <dir>/<name> when cached, else fetches the path one call at a time and writes
 * the raw response there. Credentials are read only when a fetch is needed; onFetch(name) runs after each fetch.
 */
export function cachedGetter({ fetch, fs, dir, vars, onFetch = () => {} }) {
  let made = false;
  return async (path, name) => {
    const file = `${dir}/${name}`;
    const cached = await readText(fs, file);
    if (cached != null) return JSON.parse(cached);
    const auth = authHeader(vars);
    if (!auth) {
      throw new BacktestError("FTC API credentials are missing: set FTC_API_USERNAME and FTC_API_TOKEN in .dev.vars");
    }
    let res;
    let text;
    try {
      res = await fetch(`${API_BASE}/${path}`, { headers: { Authorization: auth, Accept: "application/json" } });
      if (res.ok) text = await res.text(); // a connection dropped mid-body rejects here
    } catch {
      throw new BacktestError(`Request failed: ${path} (network error)`);
    }
    if (!res.ok) throw new BacktestError(`Request failed: ${path} (HTTP ${res.status})`);
    let body;
    try {
      body = JSON.parse(text); // only a parseable body is cached, so a bad one is refetched next run
    } catch {
      throw new BacktestError(`Request failed: ${path} (HTTP ${res.status}, body is not JSON)`);
    }
    if (!made) {
      await fs.mkdir(dir, { recursive: true });
      made = true;
    }
    await fs.writeFile(file, text);
    onFetch(name);
    return body;
  };
}

/**
 * The season's completed, non-remote events (the earliest maxEvents by dateStart, when set) with their matches,
 * as [{ code, dateStart, dateEnd, matches }], read from the cache or fetched in order. onEvent(code) runs for
 * each event whose matches were fetched.
 */
export async function loadEvents({ season, maxEvents, fetch, fs, vars, today = todayUtc(), onEvent = () => {},
  cacheRoot = CACHE_ROOT }) {
  const get = cachedGetter({ fetch, fs, dir: `${cacheRoot}/${season}`, vars,
    onFetch: (name) => name !== "events.json" && onEvent(decodeURIComponent(name.slice("matches-".length, -".json".length))) });
  const { events = [] } = await get(`${season}/events`, "events.json");
  let done = events.filter((ev) => !ev.remote && eventStatus(ev, today) === "completed")
    .sort((a, b) => String(a.dateStart).localeCompare(String(b.dateStart)) || String(a.code).localeCompare(String(b.code)));
  if (maxEvents != null) done = done.slice(0, maxEvents);
  const loaded = [];
  for (const ev of done) {
    if (typeof ev.code !== "string" || !ev.code) throw new BacktestError(`Event without a code in ${season}/events`);
    // encoded, so a code (older seasons have ones like USVTM(KO) never adds a path segment
    const code = encodeURIComponent(ev.code);
    const { matches = [] } = await get(`${season}/matches/${code}`, `matches-${code}.json`);
    loaded.push({ code: ev.code, dateStart: ev.dateStart, dateEnd: ev.dateEnd, matches });
  }
  return loaded;
}

/**
 * The whole run: reads .dev.vars, parses argv, loads the events and prints the table through log. Returns the exit
 * code (0, or 1 after printing a BacktestError's message through error); any other error is rethrown.
 */
export async function runBacktest({ argv, fetch, fs, log, error, today, devVarsPath = ".dev.vars",
  cacheRoot = CACHE_ROOT }) {
  try {
    const vars = parseDevVars((await readText(fs, devVarsPath)) || "");
    const { season, maxEvents } = parseArgs(argv, vars);
    const events = await loadEvents({ season, maxEvents, fetch, fs, vars, today, cacheRoot,
      onEvent: (code) => log(`fetched ${code}`) });
    const result = backtest(events);
    log(`Season ${season}: ${events.length} events, ${result.matches} qual matches`);
    log(formatTable(result));
    return 0;
  } catch (err) {
    if (!(err instanceof BacktestError)) throw err;
    error(err.message);
    return 1;
  }
}
