import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminPage, esc, safeEqual } from "../src/admin.js";
import { OPR_WALK_VERSION } from "../src/opr.js";
import { FakeKV } from "./fixtures.js";

const NOW = Date.UTC(2026, 11, 19, 10, 15, 0); // 2026-12-19T10:15:00Z
const ENV = { FTC_SEASON: "2026" };
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => vi.restoreAllMocks());

/** The page for a KV holding `entries` (values JSON-encoded), split into the team-list and per-season OPR parts. */
async function page(entries) {
  const kv = new FakeKV(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)])));
  const body = await (await adminPage({ ...ENV, TEAM_LIST: kv })).text();
  const [teamList, opr] = body.split("<h2>OPR ranks</h2>");
  const [s2026, rest] = opr.split("Season 2025");
  const [s2025, older] = rest.split("Season 2024");
  const [s2024] = older.split("Season 2023");
  return { teamList, s2026, s2025, s2024 };
}

const status = (html) => /admin-status[^"]*">([^<]*)</.exec(html)[1];
const event = (over) => ({ dateStart: "2026-10-01", dateEnd: "2026-10-01", fetchedAt: 1, final: true, oprs: [],
  ...over });

describe("safeEqual", () => {
  it("compares UTF-8 bytes in full", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("", "")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "ab")).toBe(false);
    expect(safeEqual("ab", "abc")).toBe(false);
    expect(safeEqual("abc\0", "abc")).toBe(false); // a zero byte is not a missing byte
    expect(safeEqual("é", "e\u0301")).toBe(false);
    expect(safeEqual("é", "é")).toBe(true);
  });
});

describe("esc", () => {
  it("escapes the five HTML characters", () => {
    expect(esc(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(esc(12)).toBe("12");
  });
});

describe("adminPage", () => {
  it("a fresh list is complete with its next refresh after TEAM_LIST_REFRESH; a stale one is refresh due", async () => {
    const loadedAt = NOW - 3_600_000 - 1000; // 09:14:59, so the refresh is due at 15:14:59
    let { teamList } = await page({ "teams:2026": { loadedAt, teams: [{}, {}, {}],
      lastRun: { startedAt: loadedAt, status: "complete", pages: 3 }, lastError: { at: 0, status: null } } });
    expect(status(teamList)).toBe("complete");
    expect(teamList).toContain("<dt>Teams in list</dt><dd>3</dd>");
    expect(teamList).toContain("<dt>List loaded</dt><dd>2026-12-19T09:14:59Z</dd>");
    expect(teamList).toContain("<dt>Next refresh</dt><dd>2026-12-19T15:20:00Z</dd>");
    expect(teamList).toContain("<dt>Estimated time to finish</dt><dd>—</dd>");
    expect(teamList).toContain("<dt>Last error</dt><dd>1970-01-01T00:00:00Z (status none)</dd>");
    expect(teamList).not.toContain("Pages done");

    ({ teamList } = await page({ "teams:2026": { loadedAt: 0, teams: [] } }));
    expect(status(teamList)).toBe("refresh due");
    expect(teamList).toContain("<dt>Next refresh</dt><dd>2026-12-19T10:20:00Z</dd>");
    expect(teamList).toContain("<dt>Last run</dt><dd>none</dd>");
  });

  it("an error run shows error, and the estimate needs a total and a last run that did work", async () => {
    const walk = { startedAt: 1, nextPage: 41, pageTotal: 200, teams: [] };
    let { teamList } = await page({ "teams:2026:walk": { ...walk,
      lastRun: { startedAt: NOW, status: "error", pages: 3 }, lastError: { at: NOW, status: 429 } } });
    expect(status(teamList)).toBe("error");
    expect(teamList).toContain("admin-status-error");
    expect(teamList).toContain("<dt>Estimated time to finish</dt><dd>—</dd>");
    expect(teamList).toContain("<dt>Last error</dt><dd>2026-12-19T10:15:00Z (status 429)</dd>");

    ({ teamList } = await page({ "teams:2026:walk": { ...walk, lastRun: { status: "partial", pages: 40 } } }));
    expect(teamList).toContain("<dt>Estimated time to finish</dt><dd>4 runs (about 40 min)</dd>");
    expect(teamList).toContain("<dt>Last run</dt><dd>—</dd>"); // no startedAt
    for (const over of [{ lastRun: { status: "partial", pages: 0 } }, {}, { pageTotal: null,
      lastRun: { status: "partial", pages: 40 } }]) {
      ({ teamList } = await page({ "teams:2026:walk": { ...walk, ...over } }));
      expect(status(teamList)).toBe("walking");
      expect(teamList).toContain("<dt>Estimated time to finish</dt><dd>—</dd>");
    }
    ({ teamList } = await page({ "teams:2026:walk": { ...walk, pageTotal: null } }));
    expect(teamList).toContain("<dt>Pages done</dt><dd>40 of ?</dd>");
  });

  it("OPR seasons: complete, idle, walking on a due list, and error", async () => {
    const listed = NOW - 3_600_000; // 09:15, so the list is due again at 15:15
    const { s2026, s2025, s2024 } = await page({
      "opr:2026:walk": { version: OPR_WALK_VERSION, listLoadedAt: listed, events: { A: event(), B: event({ dateStart: "2099-01-01",
        dateEnd: "2099-01-01", fetchedAt: null, final: false }) }, lastRun: { status: "done", events: 2 } },
      "opr:2025:walk": { version: OPR_WALK_VERSION, listLoadedAt: 0, events: { A: event() } },
      "opr:2024:walk": { listLoadedAt: 0, events: {}, lastRun: { status: "partial", events: 4 } },
    });
    expect(status(s2026)).toBe("idle");
    expect(s2026).toContain("<dt>Next refresh</dt><dd>2026-12-19T15:20:00Z</dd>");
    expect(s2026).toContain("<dt>Estimated time to finish</dt><dd>—</dd>");
    expect(s2026).toContain("<dt>Teams ranked</dt><dd>—</dd>");
    expect(status(s2025)).toBe("complete");
    expect(s2025).toContain("<dt>Next refresh</dt><dd>none (season complete)</dd>");
    expect(status(s2024)).toBe("walking"); // the list is due and nothing is listed yet
    expect(s2024).toContain("<dt>Estimated time to finish</dt><dd>—</dd>");
    expect(s2024).toContain("<dt>Next refresh</dt><dd>2026-12-19T10:20:00Z</dd>");

    const { s2026: failed } = await page({ "opr:2026:walk": { listLoadedAt: null, events: {},
      lastRun: { startedAt: NOW, status: "error", events: 0 }, lastError: { at: NOW, status: 503 } } });
    expect(status(failed)).toBe("error");
    expect(failed).toContain("<dt>Events listed</dt><dd>0</dd>");
    expect(failed).toContain("<dt>Event list loaded</dt><dd>—</dd>");
    expect(failed).toContain("<dt>Last error</dt><dd>2026-12-19T10:15:00Z (status 503)</dd>");
  });

  it("a walk state of another version has no final events, so its ended events are due", async () => {
    const { s2026, s2025 } = await page({
      "opr:2026:walk": { listLoadedAt: NOW, events: { A: event(), B: event() } },
      "opr:2025:walk": { version: OPR_WALK_VERSION, listLoadedAt: NOW, events: { A: event(), B: event() } },
    });
    expect(status(s2026)).toBe("walking");
    expect(s2026).toContain("<dt>Events final</dt><dd>0</dd>");
    expect(s2026).toContain("<dt>Due events left</dt><dd>2</dd>");
    expect(status(s2025)).toBe("complete");
    expect(s2025).toContain("<dt>Events final</dt><dd>2</dd>");
  });

  it("reads each season in config(env).seasons", async () => {
    const kv = new FakeKV();
    await adminPage({ FTC_SEASON: "2027", TEAM_LIST: kv });
    expect(kv.reads).toEqual(["teams:2027:walk", "teams:2027",
      ...[2027, 2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019].flatMap((s) => [`opr:${s}:walk`, `opr:${s}`])]);
    expect(kv.reads).toHaveLength(20);
  });
});
