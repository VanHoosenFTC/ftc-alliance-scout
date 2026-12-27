// Shared helpers for the jsdom tests of static/app.js: the real index.html, a mocked /api/*, and a fresh boot.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { vi } from "vitest";

const INDEX = readFileSync(resolve(import.meta.dirname, "../static/index.html"), "utf8");
// The body markup without the script tag: the test imports app.js itself.
const BODY = INDEX.match(/<body>([\s\S]*)<\/body>/)[1].replace(/<script[^>]*><\/script>/, "");

export const CONFIG = { season: 2026, seasons: [2026, 2025, 2024], configured: true };
export const S = "?season=2026";

const FAIL = Symbol("fail");
// A failed /api/* response: `error` becomes the JSON body's error; badJson makes the body unreadable.
export const fail = (status, error, { badJson = false } = {}) => ({ [FAIL]: true, status, error, badJson });

// A promise a test resolves by hand, to hold a response back.
export function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

// Stubs fetch to answer only the URLs in `routes` (a value, a promise or a function of the URL). Any other URL goes
// to the setup's fetch, which fails the test. The routes object can change during a test.
export function mockApi(routes) {
  const unstubbed = globalThis.fetch;
  const fetch = vi.fn(async (url) => {
    const key = String(url);
    if (!Object.hasOwn(routes, key)) return unstubbed(key);
    let r = routes[key];
    if (typeof r === "function") r = r(key);
    r = await r;
    if (r?.[FAIL]) {
      return {
        ok: false, status: r.status,
        json: async () => {
          if (r.badJson) throw new SyntaxError("Unexpected token");
          return r.error ? { error: r.error } : {};
        },
      };
    }
    return { ok: true, status: 200, json: async () => structuredClone(r) };
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

// The URLs fetched so far, in order.
export const fetched = (fetch) => fetch.mock.calls.map((c) => String(c[0]));

// A team's summary route (with `rating`), its awards route (answering `awards`, by default no awards) and one event
// route per live or completed event, each answering `results[code]` or {}.
export function teamRoutes(num, events, { season = 2026, team = {}, oprRank = null, rating = null, results = {},
  awards = { season, team: num, awards: [] } } = {}) {
  const q = season ? `?season=${season}` : "";
  const routes = {
    [`/api/team/${num}/summary${q}`]: { season, team: { number: num, name: `Team ${num}`, ...team }, oprRank, rating, events },
    [`/api/team/${num}/awards${q}`]: awards,
  };
  for (const ev of events) {
    if (ev.status === "upcoming") continue;
    routes[`/api/team/${num}/event/${encodeURIComponent(ev.code)}${q}`] = results[ev.code] ?? {};
  }
  return routes;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Lets every pending response and the work after it run.
export async function flush() {
  for (let i = 0; i < 10; i++) await sleep(0);
}

export function setWidth(width) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
}

export function resize(width) {
  setWidth(width);
  window.dispatchEvent(new Event("resize"));
}

export const $ = (id) => document.getElementById(id);
export const text = (el) => el.textContent.replace(/\s+/g, " ").trim();
export const visible = (id) => !$(id).hidden;

export function click(el) {
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

export function key(el, k) {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  return e;
}

export function type(el, value) {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

export function blur(el) {
  el.dispatchEvent(new FocusEvent("blur"));
}

export function changeSeason(value) {
  $("season-select").value = String(value);
  $("season-select").dispatchEvent(new Event("change", { bubbles: true }));
}

// app.js adds window listeners each time it loads; the previous load's are removed so only one copy runs.
let windowListeners = [];

// Builds the page from index.html, sets localStorage, stubs /api/* and loads app.js fresh, so boot runs again.
export async function boot({ routes = {}, storage = {}, width = 1024 } = {}) {
  for (const [type, fn] of windowListeners) window.removeEventListener(type, fn);
  windowListeners = [];
  document.body.innerHTML = BODY;
  localStorage.clear();
  for (const [k, v] of Object.entries(storage)) localStorage.setItem(k, v);
  setWidth(width);
  window.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  const fetch = mockApi(routes);
  const spy = vi.spyOn(window, "addEventListener");
  vi.resetModules();
  try {
    await import("../static/app.js");
  } finally {
    windowListeners = spy.mock.calls.map(([type, fn]) => [type, fn]);
    spy.mockRestore();
  }
  await flush();
  return fetch;
}
