// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { $, CONFIG, S, boot, changeSeason, deferred, fail, fetched, flush, teamRoutes, text } from "./dom.js";

const PAST = { code: "USWAFELT1", name: "Fell Qualifier", status: "completed", dateStart: "2025-11-01", videos: [] };
const award = (name, eventCode, eventName, series = 1) => ({ name, series, eventCode, eventName });
const AWARDS = [
  award("Inspire Award 2nd Place", "USWAFELT1", "Fell Qualifier", 2),
  award("Design Award", "USWACMP", null),
  award("Judges Award", null, null),
];

const routes = (awards, season = 2026) => ({
  "/api/config": CONFIG,
  ...teamRoutes(14343, [PAST], { season, awards, results: { USWAFELT1: { record: { wins: 1, losses: 0, ties: 0 } } } }),
});
const load = (r) => boot({ routes: r, storage: { "ftcScout.team": "14343" } });
const title = () => text($("home-awards-title"));
const items = () => [...$("home-awards").querySelectorAll(".award")].map((li) =>
  [text(li.querySelector(".award-name")), li.querySelector(".award-event") && text(li.querySelector(".award-event"))]);

describe("awards section", () => {
  it("shows a loading line with no count after the chart, then the count and list in order", async () => {
    const held = deferred();
    const fetch = await load(routes(held.promise));
    expect(fetched(fetch)).toContain(`/api/team/14343/awards${S}`);
    const headings = [...document.querySelectorAll("#home-content .section-title")].map(text);
    expect(headings.slice(0, 2)).toEqual(["npOPR by event", "Awards"]);
    expect(title()).toBe("Awards");
    expect($("home-awards-title").querySelector(".count")).toBeNull();
    expect(text($("home-awards").querySelector(".event-load.muted"))).toBe("Loading awards…");

    held.resolve({ season: 2026, team: 14343, awards: AWARDS });
    await flush();
    expect(text($("home-awards-title").querySelector(".count"))).toBe("3");
    expect(items()).toEqual([
      ["Inspire Award 2nd Place", "Fell Qualifier"],
      ["Design Award", "USWACMP"], // the code when there is no event name
      ["Judges Award", null],
    ]);
    expect($("home-awards").querySelector(".event-load")).toBeNull();
  });

  it("shows the empty line with a count of 0", async () => {
    await load(routes({ season: 2026, team: 14343, awards: [] }));
    expect(title()).toBe("Awards 0");
    expect(text($("home-awards"))).toBe("No awards this season.");
    expect($("home-awards").querySelector(".empty")).not.toBeNull();
  });

  it("shows a failure inline with no count or Retry, and leaves the rest of the page", async () => {
    await load(routes(fail(500, "Boom")));
    expect(text($("home-awards").querySelector(".event-load.error"))).toBe("Boom");
    expect(title()).toBe("Awards");
    expect($("home-awards").querySelector("button")).toBeNull();
    expect(text(document.querySelector(".team-header"))).toContain("14343");
    expect($("home-stats").querySelector(".stat")).not.toBeNull();
    expect(text(document.querySelector('.event[data-event="USWAFELT1"]'))).toContain("Fell Qualifier");
  });

  it("drops a late response or failure from an older load", async () => {
    const old = deferred();
    const r = { ...routes(old.promise), ...routes({ season: 2025, team: 14343, awards: [AWARDS[1]] }, 2025) };
    await load(r);
    changeSeason(2025);
    await flush();
    expect(items()).toEqual([["Design Award", "USWACMP"]]);
    old.resolve({ season: 2026, team: 14343, awards: AWARDS });
    await flush();
    expect(items()).toEqual([["Design Award", "USWACMP"]]);
    expect(title()).toBe("Awards 1");

    const oldFail = deferred();
    r[`/api/team/14343/awards${S}`] = oldFail.promise;
    changeSeason(2026);
    await flush();
    changeSeason(2025);
    await flush();
    oldFail.resolve(fail(500, "late"));
    await flush();
    expect($("home-awards").querySelector(".error")).toBeNull();
    expect(items()).toEqual([["Design Award", "USWACMP"]]);
  });

  it("escapes award names and event names", async () => {
    await load(routes({ season: 2026, team: 14343, awards: [award("<img src=x>", "X", "<b>Event</b>")] }));
    expect($("home-content").querySelector("img")).toBeNull();
    expect($("home-content").querySelector("b")).toBeNull();
    expect(items()).toEqual([["<img src=x>", "<b>Event</b>"]]);
  });
});
