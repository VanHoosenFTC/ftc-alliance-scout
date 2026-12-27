// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  $, CONFIG, S, boot, changeSeason, click, deferred, fail, fetched, flush, teamRoutes, text, visible,
} from "./dom.js";

const PAST = { code: "USMIPAST", name: "Past Event", status: "completed", dateStart: "2026-11-01", dateEnd: "2026-11-01" };

describe("boot and the season picker", () => {
  it("fills the season select from /api/config and shows the team picker with no saved team", async () => {
    const fetch = await boot({ routes: { "/api/config": CONFIG } });
    const select = $("season-select");
    expect(select.hidden).toBe(false);
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ["2026", "2026–27 · BIOBUZZ"], ["2025", "2025–26 · DECODE"], ["2024", "2024–25 · INTO THE DEEP"],
    ]);
    expect(select.value).toBe("2026");
    expect(visible("view-select")).toBe(true);
    expect(visible("main-nav")).toBe(true);
    expect($("change-team").hidden).toBe(true);
    expect($("nav-team").getAttribute("aria-current")).toBe("page");
    expect(fetched(fetch)).toEqual(["/api/config"]);
  });

  it("chooses a stored season that is in the list", async () => {
    await boot({ routes: { "/api/config": CONFIG }, storage: { "ftcScout.season": "2025" } });
    expect($("season-select").value).toBe("2025");
  });

  it("falls back to the current season when the stored one isn't in the list", async () => {
    await boot({ routes: { "/api/config": CONFIG }, storage: { "ftcScout.season": "2019" } });
    expect($("season-select").value).toBe("2026");
  });

  it("puts the saved team in the picker input", async () => {
    // a saved value that isn't a number shows the picker with it
    await boot({ routes: { "/api/config": CONFIG }, storage: { "ftcScout.team": "abc" } });
    expect(visible("view-select")).toBe(true);
    expect($("team-input").value).toBe("abc");
  });

  it("loads the saved team's page", async () => {
    const fetch = await boot({
      routes: { "/api/config": CONFIG, ...teamRoutes(25819, [PAST]) },
      storage: { "ftcScout.team": "25819" },
    });
    expect(visible("view-home")).toBe(true);
    expect(fetched(fetch)).toEqual(["/api/config", `/api/team/25819/summary${S}`, `/api/team/25819/awards${S}`,
      `/api/team/25819/event/USMIPAST${S}`]);
  });

  it("leaves the select hidden when /api/config fails, and sends no season", async () => {
    const fetch = await boot({
      routes: { "/api/config": fail(500, "boom"), ...teamRoutes(25819, [PAST], { season: null }) },
      storage: { "ftcScout.team": "25819" },
    });
    expect($("season-select").hidden).toBe(true);
    expect(visible("view-home")).toBe(true);
    expect(fetched(fetch)).toEqual(["/api/config", "/api/team/25819/summary", "/api/team/25819/awards",
      "/api/team/25819/event/USMIPAST"]);
  });

  it("changing the season saves it and reloads the team page", async () => {
    const routes = { "/api/config": CONFIG, ...teamRoutes(25819, [PAST]), ...teamRoutes(25819, [PAST], { season: 2025 }) };
    const fetch = await boot({ routes, storage: { "ftcScout.team": "25819" } });
    changeSeason(2025);
    await flush();
    expect(localStorage.getItem("ftcScout.season")).toBe("2025");
    expect(fetched(fetch).slice(4)).toEqual(["/api/team/25819/summary?season=2025", "/api/team/25819/awards?season=2025",
      "/api/team/25819/event/USMIPAST?season=2025"]);
    expect(visible("view-home")).toBe(true);
  });

  it("changing the season on the team picker only hides its error", async () => {
    const fetch = await boot({ routes: { "/api/config": CONFIG } });
    $("team-input").value = "abc";
    click($("team-form").querySelector("button"));
    expect(visible("select-error")).toBe(true);
    changeSeason(2024);
    await flush();
    expect(localStorage.getItem("ftcScout.season")).toBe("2024");
    expect(visible("select-error")).toBe(false);
    expect(fetched(fetch)).toEqual(["/api/config"]);
  });
});

describe("team selection", () => {
  it("asks for a number when the input isn't one", async () => {
    await boot({ routes: { "/api/config": CONFIG } });
    $("team-input").value = "Bio Buzz";
    click($("team-form").querySelector("button"));
    expect(text($("select-error"))).toBe("Choose a team from the list or enter a team number.");
  });

  it("checks the team, saves it and loads its page", async () => {
    const check = deferred();
    const routes = { "/api/config": CONFIG, [`/api/team/25819${S}`]: check.promise, ...teamRoutes(25819, [PAST]) };
    const fetch = await boot({ routes });
    $("team-input").value = " 25819 ";
    const btn = $("team-form").querySelector("button");
    click(btn);
    expect(btn.disabled).toBe(true);
    check.resolve({ number: 25819 });
    await flush();
    expect(btn.disabled).toBe(false);
    expect(localStorage.getItem("ftcScout.team")).toBe("25819");
    expect(visible("view-home")).toBe(true);
    expect(fetched(fetch)[1]).toBe(`/api/team/25819${S}`);
  });

  it("shows the error when the team check fails", async () => {
    await boot({ routes: { "/api/config": CONFIG, [`/api/team/1${S}`]: fail(404, "Team 1 not found.") } });
    $("team-input").value = "1";
    click($("team-form").querySelector("button"));
    await flush();
    expect(text($("select-error"))).toBe("Team 1 not found.");
    expect(visible("select-error")).toBe(true);
    expect(localStorage.getItem("ftcScout.team")).toBeNull();
  });

  it("uses the status in the message when the error has no text", async () => {
    await boot({ routes: { "/api/config": CONFIG, [`/api/team/1${S}`]: fail(502, null, { badJson: true }) } });
    $("team-input").value = "1";
    click($("team-form").querySelector("button"));
    await flush();
    expect(text($("select-error"))).toBe("Request failed (502)");
  });

  it("Change team opens the picker from the team page", async () => {
    await boot({ routes: { "/api/config": CONFIG, ...teamRoutes(25819, [PAST]) }, storage: { "ftcScout.team": "25819" } });
    expect(visible("change-team")).toBe(true);
    click($("change-team"));
    expect(visible("view-select")).toBe(true);
    expect($("team-input").value).toBe("25819");
  });
});

describe("nav", () => {
  it("My team opens the picker when no team is saved", async () => {
    await boot({ routes: { "/api/config": CONFIG } });
    click($("nav-alliance"));
    expect(visible("view-alliance")).toBe(true);
    click($("nav-team"));
    expect(visible("view-select")).toBe(true);
  });

  it("My team shows the loaded page without a request when the team and season match", async () => {
    const fetch = await boot({ routes: { "/api/config": CONFIG, ...teamRoutes(25819, [PAST]) }, storage: { "ftcScout.team": "25819" } });
    click($("nav-alliance"));
    expect($("nav-alliance").getAttribute("aria-current")).toBe("page");
    click($("nav-team"));
    expect(visible("view-home")).toBe(true);
    expect(fetched(fetch)).toHaveLength(4);
  });

  it("My team shows the loaded page when /api/config failed", async () => {
    const fetch = await boot({
      routes: { "/api/config": fail(500), ...teamRoutes(25819, [PAST], { season: null }) },
      storage: { "ftcScout.team": "25819" },
    });
    click($("nav-alliance"));
    click($("nav-team"));
    expect(visible("view-home")).toBe(true);
    expect(fetched(fetch)).toHaveLength(4);
  });

  it("My team reloads when the saved team or the season changed", async () => {
    const routes = { "/api/config": CONFIG, ...teamRoutes(25819, [PAST]), ...teamRoutes(111, []), ...teamRoutes(111, [], { season: 2025 }) };
    const fetch = await boot({ routes, storage: { "ftcScout.team": "25819" } });
    localStorage.setItem("ftcScout.team", "111");
    click($("nav-team"));
    await flush();
    expect(fetched(fetch)[4]).toBe(`/api/team/111/summary${S}`);
    click($("nav-alliance"));
    changeSeason(2025);
    await flush();
    click($("nav-team"));
    await flush();
    expect(fetched(fetch).at(-1)).toBe("/api/team/111/awards?season=2025");
  });

  it("Retry does nothing before any load", async () => {
    const fetch = await boot({ routes: { "/api/config": CONFIG } });
    click($("retry"));
    expect(fetched(fetch)).toEqual(["/api/config"]);
  });
});
