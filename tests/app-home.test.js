// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  $, CONFIG, S, boot, changeSeason, click, deferred, fail, fetched, flush, resize, teamRoutes, text, visible,
} from "./dom.js";

const TEAM = { name: "Bio Buzz", city: "Detroit", stateProv: "MI", country: "USA", school: "Central High", rookieYear: 2023 };
const RANK = { rank: 167, of: 6236, topPercent: 3, bestOpr: 98.25, event: "USMIPAST" };
const OLD = {
  code: "USMIOLD", name: "Old Qualifier", status: "completed", dateStart: "2026-10-01", dateEnd: "2026-10-01",
  venue: "Gym", city: "Flint", stateprov: "MI", type: "Qualifier", remote: false, videos: ["https://video.example/old"],
};
const PAST = {
  code: "USMIPAST", name: "Past <Event>", status: "completed", dateStart: "2026-11-01", dateEnd: "2026-11-02",
  remote: true, videos: ["https://video.example/1", "javascript:alert(1)", "https://video.example/2"],
};
const LIVE = { code: "USMILIVE", name: "Live Event", status: "live", dateStart: "2026-12-20", dateEnd: "2026-12-23", videos: [] };
const FUTURE = { code: "USMIFUT", name: "Future Event", status: "upcoming", dateStart: "2027-01-10", videos: ["https://video.example/f"] };
const EVENTS = [OLD, PAST, LIVE, FUTURE];

const match = (name, alliance, extra = {}) => ({
  name, level: "qual", alliance, partners: [111], opponents: [222, 333], redScore: 50, blueScore: 40, result: "W", ...extra,
});
const RESULTS = {
  USMIOLD: { record: { wins: 3, losses: 1, ties: 0 }, rank: 2, teamCount: 24, opr: 40, oprRank: 3, autoOpr: 10, teleopOpr: 30, matches: [] },
  USMIPAST: {
    record: { wins: 4, losses: 1, ties: 1 }, rank: 1, opr: 60, oprRank: 1, autoOpr: 20, teleopOpr: 40,
    matches: [
      match("Q1", "red", { watchUrl: "https://video.example/q1" }),
      match("Q2", "blue", { result: "L", partners: [], watchUrl: "ftp://nope" }),
      match("Q3", "red", { result: "T", opponents: [] }),
      match("SF1", "red", { result: null, level: "playoff" }),
    ],
  },
  USMILIVE: {
    record: { wins: 1, losses: 0, ties: 0 }, rank: null, opr: null, oprRank: null, matches: [match("Q5", "red")],
    upcomingMatches: [
      { name: "Q9", level: "qual", alliance: "blue", partners: [444], opponents: [555, 666], predictedRed: 40.04, predictedBlue: 55.55 },
      { name: "Q10", level: "qual", alliance: "red", partners: [], opponents: [555], predictedRed: null, predictedBlue: 20 },
    ],
  },
};

const routes = (overrides = {}) => ({
  "/api/config": CONFIG,
  ...teamRoutes(25819, EVENTS, { team: TEAM, oprRank: RANK, results: { ...RESULTS, ...overrides } }),
});
const card = (code) => document.querySelector(`.event[data-event="${code}"]`);
const sections = () => [...document.querySelectorAll("#home-content .section-title")].map(text);
const loadSaved = (r, extra = {}) => boot({ routes: r, storage: { "ftcScout.team": "25819" }, ...extra });

describe("team view", () => {
  it("renders the summary first, then requests every live and completed event at once", async () => {
    const held = { USMIOLD: deferred(), USMIPAST: deferred(), USMILIVE: deferred() };
    const r = routes(Object.fromEntries(Object.entries(held).map(([k, d]) => [k, d.promise])));
    const fetch = await loadSaved(r);
    expect(fetched(fetch)).toEqual([
      "/api/config", `/api/team/25819/summary${S}`, `/api/team/25819/awards${S}`,
      `/api/team/25819/event/USMIOLD${S}`, `/api/team/25819/event/USMIPAST${S}`, `/api/team/25819/event/USMILIVE${S}`,
    ]);
    expect(visible("view-home")).toBe(true);
    expect(text(document.querySelector(".team-header"))).toBe("25819 Bio Buzz");
    expect(text(document.querySelector(".team-meta"))).toBe("Detroit, MI, USA · Central High · Rookie year 2023");
    for (const code of ["USMIOLD", "USMIPAST", "USMILIVE"]) {
      expect(text(card(code).querySelector(".event-load"))).toBe("Loading event data…");
    }
    expect(card("USMIFUT").querySelector(".event-load")).toBeNull();
    expect(text($("home-stats").querySelector(".stats-note"))).toBe("Loading 3 of 3 events…");
    expect(text($("opr-chart-slot"))).toBe("Loading npOPR data…");

    held.USMIPAST.resolve(RESULTS.USMIPAST);
    await flush();
    expect(text($("home-stats").querySelector(".stats-note"))).toBe("Loading 2 of 3 events…");
    expect(card("USMIPAST").querySelector(".event-load")).toBeNull();
    expect(text(card("USMIPAST").querySelector(".event-stats"))).toContain("npOPR60.01st at event");
    expect($("opr-chart-slot").querySelector("svg")).not.toBeNull();

    held.USMIOLD.resolve(RESULTS.USMIOLD);
    held.USMILIVE.resolve(fail(500, "Live data unavailable."));
    await flush();
    const notes = [...$("home-stats").querySelectorAll(".stats-note")].map(text);
    expect(notes).toEqual(["1 event failed to load and is left out of these numbers."]);
    expect(text(card("USMILIVE").querySelector(".event-load.error"))).toBe("Live data unavailable.");
    const stats = [...$("home-stats").querySelectorAll(".stat")].map((s) => text(s));
    expect(stats).toEqual([
      "Season record7-2-1W-L-T, all matches",
      "Best npOPR60.0Non-penalty OPR, quals",
      "Latest npOPR60.0Avg 50.0",
      "Scout rating—Alliance-scout rating: npOPR pulled toward past events, not npOPR",
      "Events31 upcoming",
    ]);
  });

  it("shows the live, upcoming and past sections, past newest first", async () => {
    await loadSaved(routes());
    expect(sections()).toEqual(["npOPR by event", "Awards 0", "Live events 1", "Upcoming events 1", "Past events 2"]);
    const past = [...document.querySelectorAll(".events")][2];
    expect([...past.querySelectorAll(".event")].map((e) => e.dataset.event)).toEqual(["USMIPAST", "USMIOLD"]);
  });

  it("shows the empty texts and no live section with no events", async () => {
    await loadSaved({ "/api/config": CONFIG, ...teamRoutes(25819, [], { team: { name: null } }) });
    expect(sections()).toEqual(["npOPR by event", "Awards 0", "Upcoming events 0", "Past events 0"]);
    expect([...document.querySelectorAll("#home-content .empty")].map(text)).toEqual([
      "No npOPR data yet this season.", "No awards this season.", "No upcoming events registered.", "No events played yet this season.",
    ]);
    expect(text(document.querySelector(".team-header"))).toBe("25819");
    expect(text(document.querySelector(".team-meta"))).toBe("");
    expect($("home-stats").querySelector(".stats-note")).toBeNull();
  });

  it("shows the summary's scout rating as a fifth stats card, or a dash", async () => {
    await loadSaved({ "/api/config": CONFIG, ...teamRoutes(25819, [], { team: TEAM, rating: 61.234 }) });
    const cards = [...$("home-stats").querySelectorAll(".stat")].map((s) => text(s));
    expect(cards).toHaveLength(5);
    expect(cards[3]).toBe("Scout rating61.2Alliance-scout rating: npOPR pulled toward past events, not npOPR");
    await loadSaved({ "/api/config": CONFIG, ...teamRoutes(25819, [], { team: TEAM, rating: null }) });
    expect(text($("home-stats").querySelectorAll(".stat")[3])).toBe(
      "Scout rating—Alliance-scout rating: npOPR pulled toward past events, not npOPR");
  });

  it("shows the oprRank line in its exact format", async () => {
    await loadSaved(routes());
    expect(text(document.querySelector(".opr-rank"))).toBe("npOPR rank #167 of 6,236 teams · top 3% · best npOPR 98.3");
    expect(document.querySelector("#opr-history-btn")).not.toBeNull();
  });

  it("shows no oprRank line when it is null", async () => {
    await loadSaved({ "/api/config": CONFIG, ...teamRoutes(25819, [FUTURE]) });
    expect(document.querySelector(".opr-rank")).toBeNull();
    expect(text($("opr-history-btn"))).toBe("OPR history ›");
  });

  it("drops a response from an older load once a newer one started", async () => {
    const first = deferred(), firstEvent = deferred();
    const r = routes({ USMIOLD: firstEvent.promise });
    r[`/api/team/25819/summary${S}`] = first.promise;
    const fetch = await loadSaved(r);
    Object.assign(r, teamRoutes(25819, [PAST], { season: 2025, results: RESULTS }));
    changeSeason(2025); // a newer load starts while the first summary is pending
    await flush();
    expect(text(document.querySelector(".team-header"))).toBe("25819 Team 25819");
    first.resolve({ season: 2026, team: { number: 25819, name: "Old" }, oprRank: null, events: [] });
    await flush();
    expect(text(document.querySelector(".team-header"))).toBe("25819 Team 25819");

    // an event response from the older load is dropped too
    const evOld = deferred();
    r[`/api/team/25819/event/USMIPAST?season=2025`] = evOld.promise;
    const failOld = deferred();
    r[`/api/team/25819/event/USMIOLD${S}`] = failOld.promise;
    r[`/api/team/25819/summary${S}`] = { season: 2026, team: { number: 25819 }, oprRank: null, events: [OLD] };
    changeSeason(2025);
    await flush();
    changeSeason(2026);
    await flush();
    evOld.resolve(RESULTS.USMIPAST);
    await flush();
    expect(card("USMIPAST")).toBeNull();
    expect(text(card("USMIOLD"))).toContain("Loading event data…");
    changeSeason(2025);
    await flush();
    failOld.resolve(fail(500, "late"));
    await flush();
    expect(document.querySelector(".event-load.error")).toBeNull();
    expect(fetched(fetch).filter((u) => u.includes("summary"))).toHaveLength(5);
  });

  it("drops a failed summary from an older load", async () => {
    const first = deferred();
    const r = { "/api/config": CONFIG, [`/api/team/25819/summary${S}`]: first.promise, ...teamRoutes(25819, [], { season: 2025 }) };
    await loadSaved(r);
    changeSeason(2025);
    await flush();
    first.resolve(fail(500, "old error"));
    await flush();
    expect(visible("view-home")).toBe(true);
  });

  it("shows the error view, and Retry loads again", async () => {
    const r = { "/api/config": CONFIG, [`/api/team/25819/summary${S}`]: fail(500, "FTC API unavailable.") };
    const fetch = await loadSaved(r);
    expect(visible("view-error")).toBe(true);
    expect(text($("error-title"))).toBe("Something went wrong");
    expect(text($("error-text"))).toBe("FTC API unavailable.");
    expect($("error-text").className).toBe("error");
    expect(visible("retry")).toBe(true);
    expect(visible("main-nav")).toBe(false);
    expect(visible("change-team")).toBe(false);
    Object.assign(r, teamRoutes(25819, [FUTURE]));
    click($("retry"));
    await flush();
    expect(visible("view-home")).toBe(true);
    expect(fetched(fetch)).toHaveLength(4);
  });

  it("shows a 404 as no season for this team, without Retry", async () => {
    await loadSaved({ "/api/config": CONFIG, [`/api/team/25819/summary${S}`]: fail(404, "No data for team 25819 in 2026.") });
    expect(text($("error-title"))).toBe("No season for this team");
    expect(text($("error-text"))).toBe("No data for team 25819 in 2026. Pick another season above.");
    expect($("error-text").className).toBe("");
    expect(visible("retry")).toBe(false);
    expect(visible("main-nav")).toBe(true);
    expect(visible("change-team")).toBe(true);
  });

  it("redraws the chart on resize", async () => {
    await loadSaved(routes(), { width: 1024 });
    const before = $("opr-chart-slot").innerHTML;
    expect(before).toContain('viewBox="0 0 910 ');
    resize(1024); // same width: no redraw
    expect($("opr-chart-slot").innerHTML).toBe(before);
    resize(400);
    expect($("opr-chart-slot").innerHTML).toContain('viewBox="0 0 350 ');
  });

  it("ignores a resize before any team is loaded", async () => {
    await boot({ routes: { "/api/config": CONFIG } });
    resize(500);
    expect($("opr-chart-slot")).toBeNull();
  });
});

describe("event cards", () => {
  it("shows the stats, pills, meta and video links of past cards", async () => {
    await loadSaved(routes());
    const old = card("USMIOLD"), past = card("USMIPAST");
    expect(text(old.querySelector(".event-meta"))).toMatch(/ · Gym, Flint, MI · Qualifier$/);
    expect(text(old.querySelector(".event-stats"))).toBe("Rank2/24 Record3-1-0 npOPR40.03rd at event Scout rating—");
    expect(text(past.querySelector(".event-stats"))).toBe("Rank1/? Record4-1-1 npOPR60.01st at event Scout rating—");
    expect(text(past.querySelector(".event-name"))).toBe("Past <Event>REMOTE");
    expect(text(past.querySelector(".event-meta"))).not.toContain("·");

    const oldLink = old.querySelector("a.event-video");
    expect(text(oldLink)).toBe("Watch video");
    expect(oldLink.getAttribute("aria-label")).toBe("Watch video for Old Qualifier, opens in a new tab");
    expect(oldLink.target).toBe("_blank");
    expect(oldLink.rel).toBe("noopener noreferrer");
    const links = [...past.querySelectorAll("a.event-video")];
    expect(links.map((a) => [a.href, text(a), a.getAttribute("aria-label"), a.target])).toEqual([
      ["https://video.example/1", "Watch video 1", "Watch video 1 for Past <Event>, opens in a new tab", "_blank"],
      ["https://video.example/2", "Watch video 2", "Watch video 2 for Past <Event>, opens in a new tab", "_blank"],
    ]);
  });

  it("shows no videos or stats on upcoming cards", async () => {
    await loadSaved(routes());
    const fut = card("USMIFUT");
    expect(text(fut.querySelector(".event-name"))).toBe("Future EventUPCOMING");
    expect(fut.querySelector(".event-video")).toBeNull();
    expect(fut.querySelector(".event-stats")).toBeNull();
    expect(fut.querySelector(".event-matches")).toBeNull();
  });

  it("lists a completed event's matches, closed, with the tap hint and Watch links", async () => {
    await loadSaved(routes());
    const details = card("USMIPAST").querySelector("details");
    expect(details.open).toBe(false);
    expect(text(details.querySelector("summary"))).toBe("Matches (4)");
    expect(text(details.querySelector(".match-help"))).toBe("Tap a match to open it in the alliance builder.");
    const rows = [...details.querySelectorAll("div.match")];
    expect(rows.map((b) => text(b.querySelector(".match-teams")))).toEqual([
      "Red with 111 vs 222, 333", "Blue with — vs 222, 333", "Red with 111 vs —", "Red with 111 vs 222, 333",
    ]);
    expect(rows.map((b) => b.querySelector(".match-result").className)).toEqual([
      "match-result win", "match-result loss", "match-result tie", "match-result ",
    ]);
    expect(rows[0].querySelector(".match-score").innerHTML).toBe("<b>50</b>-40");
    expect(rows[1].querySelector(".match-score").innerHTML).toBe("50-<b>40</b>");
    expect(rows[1].classList.contains("blue")).toBe(true);
    expect(text(rows[0].querySelector(".match-open"))).toBe("Alliance builderBuilder ›");
    expect(rows[0].querySelector(".match-open").getAttribute("aria-label")).toBe("Open Q1 in alliance builder");
    const watch = details.querySelectorAll("a.match-watch");
    expect(watch).toHaveLength(1);
    expect(watch[0].getAttribute("aria-label")).toBe("Watch Q1 video, opens in a new tab");
    expect(watch[0].target).toBe("_blank");

    const old = card("USMIOLD").querySelector("details");
    expect(text(old.querySelector("summary"))).toBe("Matches (0)");
    expect(old.querySelector(".match-help")).toBeNull();
    expect(text(old.querySelector(".match-empty"))).toBe("No scored matches for this team at this event.");
  });

  it("opens a live card's matches in Completed and Upcoming groups with predictions", async () => {
    await loadSaved(routes({ USMILIVE: { ...RESULTS.USMILIVE, opr: 33, oprRank: null } }));
    const live = card("USMILIVE");
    expect(text(live.querySelector(".event-name"))).toBe("Live EventLIVE");
    expect(text(live.querySelector(".event-stats"))).toBe("Rank— Record1-0-0 npOPR33.0 Scout rating—");
    expect(live.querySelector(".event-video")).toBeNull();
    const details = live.querySelector("details");
    expect(details.open).toBe(true);
    expect(text(details.querySelector("summary"))).toBe("Matches (3)");
    expect(details.querySelector(".match-help")).not.toBeNull();
    expect([...details.querySelectorAll(".match-group-title")].map(text)).toEqual(["Completed (1)", "Upcoming (2)"]);
    const upcoming = [...details.querySelectorAll('div.match[data-list="upcoming"]')];
    expect(upcoming.map((b) => text(b.querySelector(".match-score .score-line")))).toEqual(["pred. 40.0-55.5", "—"]);
    expect(upcoming[0].querySelector(".match-score").innerHTML).toContain("40.0-<b>55.5</b>");
    expect(upcoming[1].classList.contains("red")).toBe(true);
    expect(text(upcoming[1].querySelector(".match-teams"))).toBe("Red with — vs 555");
    const red = { ...RESULTS.USMILIVE.upcomingMatches[0], alliance: "red" };
    await loadSaved(routes({ USMILIVE: { ...RESULTS.USMILIVE, upcomingMatches: [red] } }));
    expect(card("USMILIVE").querySelector('[data-list="upcoming"] .match-score').innerHTML).toContain("<b>40.0</b>-55.5");
  });

  it("shows a live card's empty groups", async () => {
    await loadSaved(routes({ USMILIVE: { record: null } }));
    const details = card("USMILIVE").querySelector("details");
    expect(text(details.querySelector("summary"))).toBe("Matches (0)");
    expect(details.querySelector(".match-help")).toBeNull();
    expect([...details.querySelectorAll(".match-empty")].map(text)).toEqual([
      "No scored matches for this team at this event.",
      "No upcoming qualification matches scheduled for this team.",
    ]);
    expect(text(card("USMILIVE").querySelector(".event-stats"))).toBe("Rank— Record— npOPR— Scout rating—");
  });

  it("drops a completed event's missing matches list", async () => {
    await loadSaved(routes({ USMIOLD: { opr: 10 } }));
    expect(text(card("USMIOLD").querySelector("summary"))).toBe("Matches (0)");
  });

  it("shows the event's scout rating next to its npOPR, or a dash", async () => {
    await loadSaved(routes({ USMIOLD: { ...RESULTS.USMIOLD, rating: 48.5 }, USMIPAST: { ...RESULTS.USMIPAST, rating: null } }));
    expect(text(card("USMIOLD").querySelector(".event-stats"))).toBe("Rank2/24 Record3-1-0 npOPR40.03rd at event Scout rating48.5");
    expect(text(card("USMIPAST").querySelector(".event-stats"))).toBe("Rank1/? Record4-1-1 npOPR60.01st at event Scout rating—");
  });

  it("shows each upcoming row's rating line under its npOPR prediction", async () => {
    const rated = [
      { ...RESULTS.USMILIVE.upcomingMatches[0], predictedRed: 50, predictedBlue: 40, ratingRed: 52.1, ratingBlue: 41.3 },
      { ...RESULTS.USMILIVE.upcomingMatches[1], predictedRed: 50, predictedBlue: 40, ratingRed: null, ratingBlue: 41.3 },
    ];
    await loadSaved(routes({ USMILIVE: { ...RESULTS.USMILIVE, upcomingMatches: rated } }));
    const rows = [...card("USMILIVE").querySelectorAll('div.match[data-list="upcoming"]')];
    const lines = (b) => [...b.querySelectorAll(".match-score .score-line")].map(text);
    expect(lines(rows[0])).toEqual(["pred. 50.0-40.0", "rating 52.1-41.3"]);
    expect(rows[0].querySelector(".match-score").innerHTML).toContain("52.1-<b>41.3</b>");
    expect(lines(rows[1])).toEqual(["pred. 50.0-40.0", "rating —"]);
    expect(rows[1].querySelector(".match-score").innerHTML).toContain("<b>50.0</b>-40.0");
    expect(rows[0].querySelector(".match-open").title).toBe("Predicted scores from npOPRs and from alliance-scout ratings at this event. Open in alliance builder");
  });
});
