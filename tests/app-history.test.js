// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  $, CONFIG, S, boot, changeSeason, click, deferred, fail, fetched, flush, resize, teamRoutes, text, visible,
} from "./dom.js";

const HISTORY = "/api/team/25819/history";
const season = (s, rank, of, topPercent, bestOpr, event) => ({ season: s, rank, of, topPercent, bestOpr, event });
const unranked = (s) => season(s, null, null, null, null, null);
const DATA = {
  team: 25819,
  seasons: [season(2026, 167, 6236, 3, 98.25, "USMIPAST"), unranked(2025), season(2024, 1200, 6000, 20, 40, "USMIOLD")],
};

const routes = (history) => ({
  "/api/config": CONFIG,
  ...teamRoutes(25819, [], { team: { name: "Bio <Buzz>" } }),
  [HISTORY]: history,
});
const open = async (history, extra = {}) => {
  const fetch = await boot({ routes: routes(history), storage: { "ftcScout.team": "25819" }, ...extra });
  click($("opr-history-btn"));
  return fetch;
};

describe("OPR history view", () => {
  it("shows a loading line, then the best season, the chart and the table", async () => {
    const held = deferred();
    const fetch = await open(held.promise);
    expect(visible("view-history")).toBe(true);
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(text($("history-title"))).toBe("25819 Bio <Buzz>");
    expect(text($("history-content"))).toBe("Loading OPR history…");
    expect(fetched(fetch).at(-1)).toBe(HISTORY);
    held.resolve(DATA);
    await flush();
    expect(text($("history-content").querySelector(".history-best"))).toBe("Best season: 2026–27 · top 3%");
    const svg = $("history-chart-slot").querySelector("svg");
    expect(svg.getAttribute("aria-label")).toBe("World npOPR percentile by season for team 25819");
    expect([...svg.querySelectorAll(".opr-label")].map(text)).toEqual(["2024–25", "2025–26", "no rank", "2026–27"]);
    const rows = [...$("history-content").querySelectorAll("tbody tr")].map((tr) => [...tr.children].map(text));
    expect(rows).toEqual([
      ["2026–27", "#167 of 6,236", "top 3%", "98.3", "USMIPAST"],
      ["2025–26", "No rank"],
      ["2024–25", "#1,200 of 6,000", "top 20%", "40.0", "USMIOLD"],
    ]);
  });

  it("picks the newer season on a tie for the best", async () => {
    await open({ team: 25819, seasons: [season(2026, 100, 1000, 10, 5, "A"), season(2025, 90, 900, 10, 6, "B"), season(2024, 1, 50, 2, 9, "C")] });
    await flush();
    expect(text($("history-content").querySelector(".history-best"))).toBe("Best season: 2024–25 · top 2%");
    await open({ team: 25819, seasons: [season(2026, 100, 1000, 10, 5, "A"), season(2025, 90, 900, 10, 6, "B")] });
    await flush();
    expect(text($("history-content").querySelector(".history-best"))).toBe("Best season: 2026–27 · top 10%");
  });

  it("says 'No world rank yet' with no ranked season", async () => {
    await open({ team: 25819, seasons: [unranked(2026), unranked(2025)] });
    await flush();
    expect(text($("history-content"))).toBe("No world rank yet");
    resize(500); // no chart to redraw
    expect(text($("history-content"))).toBe("No world rank yet");
  });

  it("shows an inline error when the request fails", async () => {
    await open(fail(503, "History unavailable."));
    await flush();
    expect(visible("view-history")).toBe(true);
    expect($("history-content").querySelector("p.error").textContent).toBe("History unavailable.");
  });

  it("drops a late response or error from an older open", async () => {
    const first = deferred();
    const r = routes(first.promise);
    await boot({ routes: r, storage: { "ftcScout.team": "25819" } });
    click($("opr-history-btn"));
    const second = deferred();
    r[HISTORY] = second.promise;
    click($("history-back"));
    click($("opr-history-btn"));
    first.resolve(DATA);
    await flush();
    expect(text($("history-content"))).toBe("Loading OPR history…");
    const third = deferred();
    r[HISTORY] = third.promise;
    click($("history-back"));
    click($("opr-history-btn"));
    second.resolve(fail(500, "old"));
    await flush();
    expect(text($("history-content"))).toBe("Loading OPR history…");
    third.resolve({ team: 25819, seasons: [unranked(2026)] });
    await flush();
    expect(text($("history-content"))).toBe("No world rank yet");
  });

  it("Back shows the team page without reloading when the season is unchanged", async () => {
    const fetch = await open(DATA);
    await flush();
    const before = fetched(fetch).length;
    click($("history-back"));
    expect(visible("view-home")).toBe(true);
    expect(fetched(fetch)).toHaveLength(before);
  });

  it("the season picker leaves the view alone, and Back then reloads the team page", async () => {
    const r = { ...routes(DATA), ...teamRoutes(25819, [], { season: 2025 }) };
    const fetch = await boot({ routes: r, storage: { "ftcScout.team": "25819" } });
    click($("opr-history-btn"));
    await flush();
    const before = fetched(fetch).length;
    changeSeason(2025);
    await flush();
    expect(visible("view-history")).toBe(true);
    expect(fetched(fetch)).toHaveLength(before);
    click($("history-back"));
    await flush();
    expect(fetched(fetch).slice(-2)).toEqual(["/api/team/25819/summary?season=2025",
      "/api/team/25819/awards?season=2025"]);
    expect(visible("view-home")).toBe(true);
  });

  it("Back shows the team page as it is when /api/config failed", async () => {
    const fetch = await boot({
      routes: { "/api/config": fail(500), ...teamRoutes(25819, [], { season: null }), [HISTORY]: DATA },
      storage: { "ftcScout.team": "25819" },
    });
    click($("opr-history-btn"));
    await flush();
    click($("history-back"));
    expect(visible("view-home")).toBe(true);
    expect(fetched(fetch)).toHaveLength(4);
  });

  it("redraws the chart on resize only while the view shows", async () => {
    await open(DATA, { width: 1024 });
    await flush();
    const slot = () => $("history-chart-slot").innerHTML;
    expect(slot()).not.toContain("style=");
    const before = slot();
    resize(1024);
    expect(slot()).toBe(before);
    resize(330);
    expect(slot()).toContain('style="width: ');
    const chart = document.querySelector("#history-chart-slot .history-chart");
    expect(chart.scrollLeft).toBe(chart.scrollWidth);
    click($("history-back"));
    resize(1024);
    expect(slot()).toContain('style="width: ');
  });

  it("ignores a resize while the history is loading", async () => {
    await open(deferred().promise);
    resize(400);
    expect(text($("history-content"))).toBe("Loading OPR history…");
  });

  it("ignores clicks elsewhere on the team page", async () => {
    const fetch = await boot({ routes: routes(DATA), storage: { "ftcScout.team": "25819" } });
    click(document.querySelector(".team-header"));
    expect(visible("view-home")).toBe(true);
    expect(fetched(fetch)).not.toContain(HISTORY);
    expect(fetched(fetch)[1]).toBe(`/api/team/25819/summary${S}`);
  });
});
