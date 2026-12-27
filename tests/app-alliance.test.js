// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  $, CONFIG, S, blur, boot, changeSeason, click, deferred, fail, fetched, flush, key, teamRoutes, text, type, visible,
} from "./dom.js";

const ev = (code, status = "completed", extra = {}) =>
  ({ code, name: `Event ${code}`, status, dateStart: "2026-11-01", dateEnd: "2026-11-02", ...extra });
const PAST = ev("USMIPAST");
const LIVE = ev("USMILIVE", "live");
const OTHER = ev("USMIOTHER");
const BROKEN = ev("USMIBROKEN");
const FUTURE = ev("USMIFUT", "upcoming");
const opr = (o, a, t) => ({ opr: o, autoOpr: a, teleopOpr: t });

const Q1 = { name: "Q1", level: "qual", alliance: "red", partners: [111], opponents: [222, 333], redScore: 90, blueScore: 70, result: "W" };
const Q9 = { name: "Q9", level: "qual", alliance: "blue", partners: [444], opponents: [555, 666], predictedRed: null, predictedBlue: null };

// The viewed team 25819 and the teams in its matches, each with its own events and OPRs.
const ROUTES = {
  "/api/config": CONFIG,
  ...teamRoutes(25819, [PAST, LIVE, FUTURE], {
    results: { USMIPAST: { ...opr(60, 20, 40), matches: [Q1] }, USMILIVE: { matches: [], upcomingMatches: [Q9] } },
  }),
  ...teamRoutes(111, [PAST], { results: { USMIPAST: opr(30, 10, 20) } }),
  ...teamRoutes(222, [PAST, OTHER], { results: { USMIPAST: opr(50, 15, 35), USMIOTHER: opr(99, 30, 69) } }),
  ...teamRoutes(333, [OTHER, BROKEN], { results: { USMIOTHER: opr(20, 5, 15), USMIBROKEN: fail(500, "broken") } }),
  ...teamRoutes(444, [OTHER], { results: { USMIOTHER: opr(10, 2, 8) } }),
  ...teamRoutes(555, [OTHER], { results: { USMIOTHER: opr(40, 12, 28) } }),
  ...teamRoutes(666, [FUTURE]),
};

const slot = (i) => $(`slot-${i}`);
const info = (i) => document.querySelector(`.slot[data-slot="${i}"] .slot-info`);
const prediction = () => text($("alliance-prediction"));
const groups = (color) => [...document.querySelector(`[data-notes="${color}"]`).querySelectorAll("h4")].map(text);
const totals = (color) => [...document.querySelector(`[data-totals="${color}"]`).querySelectorAll(".total")].map(text);
const totalsNotes = (color) => [...document.querySelector(`[data-totals="${color}"]`).querySelectorAll(".totals-note")].map(text);
const notesText = (color) => text(document.querySelector(`[data-notes="${color}"]`));

// Enters a team in a slot the way a user does without the list: the value, then Enter or blur.
function enter(i, value, how = "enter") {
  slot(i).value = value;
  if (how === "enter") key(slot(i), "Enter");
  else blur(slot(i));
}

async function home(routes = ROUTES) {
  const fetch = await boot({ routes, storage: { "ftcScout.team": "25819" } });
  return fetch;
}
async function builder(routes = { ...ROUTES }) {
  const fetch = await boot({ routes });
  click($("nav-alliance"));
  return fetch;
}

describe("alliance builder", () => {
  it("opens empty from the nav, with no event", async () => {
    await builder();
    expect(visible("view-alliance")).toBe(true);
    expect(text($("alliance-title"))).toBe("Alliance builder");
    expect($("alliance-dates").hidden).toBe(true);
    expect($("alliance-back").hidden).toBe(true);
    expect([0, 1, 2, 3].map((i) => slot(i).value)).toEqual(["", "", "", ""]);
    expect(prediction()).toBe("npOPR prediction No prediction yet. Waiting on: "
      + "Red team 1 is empty; Red team 2 is empty; Blue team 1 is empty; Blue team 2 is empty.");
    expect(text(document.querySelector("#alliance-prediction .prediction-title"))).toBe("npOPR prediction");
    expect(notesText("red")).toBe("Strategy notes appear once both teams are loaded.");
    expect(document.querySelector('[data-totals="red"]').innerHTML).toBe("");
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("opens prefilled from a completed match, with event OPRs where the team played it", async () => {
    const fetch = await home();
    const row = document.querySelector('.event[data-event="USMIPAST"] div.match');
    click(row.querySelector(".match-open"));
    expect(visible("view-alliance")).toBe(true);
    expect(text($("alliance-title"))).toBe("Event USMIPAST");
    expect($("alliance-dates").hidden).toBe(false);
    expect(text($("alliance-dates"))).not.toBe("");
    expect($("alliance-back").hidden).toBe(false);
    expect([0, 1, 2, 3].map((i) => slot(i).value)).toEqual(["25819", "111", "222", "333"]);
    expect(text(info(0))).toBe("Loading team 25819…");
    expect(prediction()).toMatch(/^npOPR prediction No prediction yet\. Waiting on: Red team 1 is loading; /);
    await flush();
    expect(fetched(fetch)).toContain(`/api/team/333/event/USMIBROKEN${S}`);
    expect([0, 1, 2, 3].map((i) => text(info(i)))).toEqual([
      "25819 Team 25819 no scout rating yet npOPR 60.0 · Auto 20.0 · Teleop 40.0 at this event",
      "111 Team 111 no scout rating yet npOPR 30.0 · Auto 10.0 · Teleop 20.0 at this event",
      "222 Team 222 no scout rating yet npOPR 50.0 · Auto 15.0 · Teleop 35.0 at this event",
      "333 Team 333 no scout rating yet npOPR 20.0 · Auto 5.0 · Teleop 15.0 season latest 1 event failed to load and is left out of these numbers.",
    ]);
    expect(info(3).className).toBe("slot-info is-ready");
    const predicted = $("alliance-prediction");
    expect(text(predicted.querySelector(".prediction-scores"))).toBe("Red predicted90.0 Blue predicted70.0");
    const bar = predicted.querySelector(".prediction-bar");
    expect(bar.getAttribute("aria-label")).toBe("npOPR: Red 90.0 (56%), Blue 70.0 (44%)");
    expect(bar.querySelector(".seg.red").getAttribute("style")).toBe("width: 56%");
    expect(text(predicted.querySelector(".prediction-verdict"))).toBe("Red wins by 20.0");
    expect(predicted.querySelector(".prediction-verdict span").className).toBe("red");
    expect(totals("red")).toEqual(["Scout rating—", "npOPR90.0", "Auto30.0", "Teleop60.0"]);
    expect(totals("blue")).toEqual(["Scout rating—", "npOPR70.0", "Auto20.0", "Teleop50.0"]);
    expect(groups("red")).toEqual(["Game plan", "Autonomous", "Teleop", "Defense"]);
    expect(groups("blue")).toEqual(["Game plan", "Autonomous", "Teleop", "Defense"]);
    expect(notesText("red")).toContain("Ahead by 20.0 on npOPR (90.0 vs 70.0; not every team has a scout rating): both teams score");

    click($("alliance-back"));
    expect(visible("view-home")).toBe(true);
  });

  it("opens prefilled from an upcoming match, the viewed team first on its own alliance", async () => {
    await home();
    click(document.querySelector('.event[data-event="USMILIVE"] div.match[data-list="upcoming"]'));
    expect([0, 1, 2, 3].map((i) => slot(i).value)).toEqual(["555", "666", "25819", "444"]);
    await flush();
    expect(text(info(1))).toBe("666 Team 666 no scout rating yet no npOPR yet · Auto — · Teleop —");
    expect(text(info(2))).toBe("25819 Team 25819 no scout rating yet npOPR 60.0 · Auto 20.0 · Teleop 40.0 season latest");
    expect(prediction()).toBe("npOPR prediction No prediction yet. Waiting on: team 666 (Red team 2) has no npOPR yet.");
    expect(totals("red")).toEqual(["Scout rating—", "npOPR40.0", "Auto12.0", "Teleop28.0"]);
    expect(totalsNotes("red")).toEqual([
      "Scout rating leaves out team 555 (no scout rating)", "Scout rating leaves out team 666 (no scout rating)",
      "npOPR leaves out team 666 (no npOPR)", "Auto leaves out team 666 (no auto OPR)", "Teleop leaves out team 666 (no teleop OPR)",
    ]);
    expect(notesText("red")).toBe("No notes: the numbers they need are missing.");
    expect(groups("blue")).toEqual(["Autonomous", "Teleop"]);
  });

  it("leaves slots empty for a match's missing teams", async () => {
    const lone = { ...Q1, partners: [], opponents: [222] };
    const routes = { ...ROUTES, ...teamRoutes(25819, [PAST], { results: { USMIPAST: { ...opr(60, 20, 40), matches: [lone] } } }) };
    await home(routes);
    click(document.querySelector("div.match"));
    await flush();
    expect([0, 1, 2, 3].map((i) => slot(i).value)).toEqual(["25819", "", "222", ""]);
    expect(prediction()).toBe("npOPR prediction No prediction yet. Waiting on: Red team 2 is empty; Blue team 2 is empty.");
    expect(document.querySelector('[data-totals="blue"]').innerHTML).not.toBe("");
  });

  it("loads a slot's summary, then its events, and drops a failed event", async () => {
    const summary = deferred(), event = deferred();
    const routes = { ...ROUTES, ...teamRoutes(777, [OTHER, BROKEN, FUTURE]) };
    routes[`/api/team/777/summary${S}`] = summary.promise;
    routes[`/api/team/777/event/USMIOTHER${S}`] = event.promise;
    routes[`/api/team/777/event/USMIBROKEN${S}`] = fail(500, "x");
    const fetch = await builder(routes);
    enter(0, "777");
    expect(text(info(0))).toBe("Loading team 777…");
    summary.resolve({ season: 2026, team: { number: 777, name: null }, oprRank: null, events: [OTHER, BROKEN, FUTURE] });
    await flush();
    expect(fetched(fetch).slice(-3)).toEqual([
      `/api/team/777/summary${S}`, `/api/team/777/event/USMIOTHER${S}`, `/api/team/777/event/USMIBROKEN${S}`,
    ]);
    expect(text(info(0))).toBe("Loading team 777…");
    event.resolve(opr(12, null, 7));
    await flush();
    expect(text(info(0))).toBe("777 no scout rating yet npOPR 12.0 · Auto — · Teleop 7.0 season latest 1 event failed to load and is left out of these numbers.");
  });

  it("shows a slot error and clears it", async () => {
    const routes = { ...ROUTES, [`/api/team/9${S}`]: null, [`/api/team/9/summary${S}`]: fail(404, "Team 9 not found.") };
    const fetch = await builder(routes);
    enter(0, "9");
    await flush();
    expect(text(info(0))).toBe("Team 9 not found.");
    expect(info(0).className).toBe("slot-info is-error");
    const calls = fetched(fetch).length;
    blur(slot(0)); // the same failed entry again
    expect(fetched(fetch)).toHaveLength(calls);
    type(slot(0), "");
    expect(info(0).innerHTML).toBe("");
    expect(info(0).className).toBe("slot-info is-empty");
    type(slot(0), " "); // already empty
    blur(slot(0));
    expect(info(0).className).toBe("slot-info is-empty");
  });

  it("asks for a number and refuses a team picked in another slot", async () => {
    await builder();
    enter(0, "abc", "blur");
    expect(text(info(0))).toBe("Enter a team number or choose a team from the list.");
    enter(1, "111");
    enter(2, "111");
    expect(text(info(2))).toBe("Team 111 is already picked as Red team 2.");
    await flush();
    const before = info(1).innerHTML;
    enter(1, "111"); // already loaded: nothing to do
    expect(info(1).innerHTML).toBe(before);
    enter(0, "", "blur");
    expect(info(0).innerHTML).toBe("");
  });

  it("an Enter the team list already handled doesn't commit the typed text", async () => {
    await builder();
    slot(0).value = "abc";
    const e = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    e.preventDefault();
    slot(0).dispatchEvent(e);
    expect(info(0).innerHTML).toBe("");
  });

  it("selecting a team from the list loads the slot", async () => {
    const routes = { ...ROUTES, "/api/teams/search?q=11": { teams: [{ number: 111, name: "One" }] } };
    await builder(routes);
    type(slot(0), "11");
    await new Promise((r) => setTimeout(r, 220));
    await flush();
    const li = document.querySelector(`#${slot(0).getAttribute("aria-controls")} li`);
    li.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await flush();
    expect(text(info(0))).toBe("111 Team 111 no scout rating yet npOPR 30.0 · Auto 10.0 · Teleop 20.0 season latest");
  });

  it("drops a stale slot response", async () => {
    const first = deferred(), firstEvent = deferred(), fails = deferred();
    const routes = { ...ROUTES, ...teamRoutes(801, [OTHER]), ...teamRoutes(802, []) };
    routes[`/api/team/801/summary${S}`] = first.promise;
    routes[`/api/team/803/summary${S}`] = fails.promise;
    routes[`/api/team/111/event/USMIPAST${S}`] = firstEvent.promise;
    await builder(routes);
    enter(0, "801");
    enter(0, "802");
    first.resolve({ season: 2026, team: { number: 801 }, oprRank: null, events: [] });
    await flush();
    expect(text(info(0))).toBe("802 Team 802 no scout rating yet no npOPR yet · Auto — · Teleop —");
    enter(1, "803");
    enter(1, "");
    fails.resolve(fail(500, "late"));
    await flush();
    expect(info(1).innerHTML).toBe("");
    enter(2, "111");
    await flush();
    enter(2, "222");
    firstEvent.resolve(opr(1, 1, 1));
    await flush();
    expect(text(info(2))).toMatch(/^222 Team 222/);
  });

  it("predicts a tie, counts negative OPRs as 0 and splits a zero total 50/50", async () => {
    const routes = {
      ...ROUTES,
      ...teamRoutes(901, [OTHER], { results: { USMIOTHER: opr(10, 0, 10) } }),
      ...teamRoutes(902, [OTHER], { results: { USMIOTHER: opr(-4, -1, -3) } }),
      ...teamRoutes(903, [OTHER], { results: { USMIOTHER: opr(5, 0, 5) } }),
      ...teamRoutes(904, [OTHER], { results: { USMIOTHER: opr(5, 0, 5) } }),
      ...teamRoutes(905, [OTHER], { results: { USMIOTHER: opr(-1, -1, -1) } }),
      ...teamRoutes(906, [OTHER], { results: { USMIOTHER: opr(0, 0, 0) } }),
    };
    await builder(routes);
    enter(0, "901");
    enter(1, "902");
    enter(2, "903");
    enter(3, "904");
    await flush();
    expect(text(document.querySelector("#alliance-prediction .prediction-verdict"))).toBe("Predicted tie");
    expect(document.querySelector("#alliance-prediction .prediction-bar").getAttribute("aria-label"))
      .toBe("npOPR: Red 10.0 (50%), Blue 10.0 (50%)");
    expect(prediction()).toContain("Negative npOPRs count as 0 in the prediction.");
    expect(text(info(1))).toContain("npOPR -4.0");
    enter(0, "905");
    enter(2, "906");
    enter(3, "", "blur");
    enter(3, "901");
    await flush();
    expect(text(document.querySelector("#alliance-prediction .prediction-verdict"))).toBe("Blue wins by 10.0");
    expect(document.querySelector("#alliance-prediction .prediction-verdict span").className).toBe("blue");
    enter(3, "", "blur");
    enter(3, "906");
    await flush();
    expect(text(info(3))).toBe("Team 906 is already picked as Blue team 1.");
    enter(3, "", "blur");
    const zero = { ...ROUTES, ...teamRoutes(907, [OTHER], { results: { USMIOTHER: opr(0, 0, 0) } }) };
    Object.assign(routes, zero);
    enter(3, "907");
    await flush();
    expect(document.querySelector("#alliance-prediction .prediction-bar").getAttribute("aria-label"))
      .toBe("npOPR: Red 0.0 (50%), Blue 0.0 (50%)");
  });

  it("says no notes when the numbers they need are missing", async () => {
    const routes = { ...ROUTES, ...teamRoutes(910, []), ...teamRoutes(911, []) };
    await builder(routes);
    enter(0, "910");
    enter(1, "911");
    await flush();
    expect(notesText("red")).toBe("No notes: the numbers they need are missing.");
    expect(totals("red")).toEqual(["Scout rating—", "npOPR—", "Auto—", "Teleop—"]);
  });

  it("the season picker reloads filled slots for the new season and drops the event", async () => {
    const routes = {
      ...ROUTES,
      ...teamRoutes(25819, [PAST], { season: 2025, results: { USMIPAST: opr(1, 1, 1) } }),
      ...teamRoutes(111, [], { season: 2025 }),
      ...teamRoutes(222, [], { season: 2025 }),
    };
    routes[`/api/team/333/summary${S}`] = fail(500, "down");
    const fetch = await home(routes);
    click(document.querySelector('.event[data-event="USMIPAST"] div.match'));
    await flush();
    expect(text(info(3))).toBe("down");
    routes["/api/team/333/summary?season=2025"] = fail(500, "still down");
    const pending = deferred();
    routes["/api/team/222/summary?season=2025"] = pending.promise;
    changeSeason(2025);
    await flush();
    expect(text($("alliance-title"))).toBe("Alliance builder");
    expect($("alliance-back").hidden).toBe(true);
    expect(text(info(0))).toBe("25819 Team 25819 no scout rating yet npOPR 1.0 · Auto 1.0 · Teleop 1.0 season latest");
    expect(text(info(3))).toBe("still down");
    // a slot still loading is loaded again too
    const again = deferred();
    routes["/api/team/222/summary?season=2024"] = again.promise;
    routes["/api/team/25819/summary?season=2024"] = fail(500, "a");
    routes["/api/team/111/summary?season=2024"] = fail(500, "b");
    routes["/api/team/333/summary?season=2024"] = fail(500, "c");
    enter(1, "abc", "blur"); // an error with no number isn't reloaded
    changeSeason(2024);
    await flush();
    expect(fetched(fetch)).toContain("/api/team/222/summary?season=2024");
    expect(fetched(fetch)).not.toContain("/api/team/111/summary?season=2024");
    expect(text(info(1))).toBe("Enter a team number or choose a team from the list.");
    expect(text(info(2))).toBe("Loading team 222…");
  });

  it("shows each slot's scout rating at this event, else the season's, else none", async () => {
    const routes = {
      ...ROUTES,
      ...teamRoutes(25819, [PAST, LIVE, FUTURE], {
        rating: 55,
        results: { USMIPAST: { ...opr(60, 20, 40), rating: 58.25, matches: [Q1] }, USMILIVE: { matches: [], upcomingMatches: [Q9] } },
      }),
      ...teamRoutes(111, [PAST], { rating: 31, results: { USMIPAST: { ...opr(30, 10, 20), rating: null } } }),
      ...teamRoutes(222, [PAST, OTHER], { rating: 44, results: { USMIPAST: { opr: null, rating: 47 }, USMIOTHER: opr(99, 30, 69) } }),
    };
    await home(routes);
    click(document.querySelector('.event[data-event="USMIPAST"] div.match'));
    await flush();
    const ratingLine = (i) => text(info(i).children[1]);
    expect(ratingLine(0)).toBe("Scout rating 58.3 at this event");
    expect(ratingLine(1)).toBe("Scout rating 31.0 season");
    expect(ratingLine(2)).toBe("Scout rating 47.0 at this event");
    expect(text(info(2))).toContain("npOPR 99.0 · Auto 30.0 · Teleop 69.0 season latest");
    expect(ratingLine(3)).toBe("no scout rating yet");
    // the rating line leads, the npOPR line follows
    expect([...info(3).children].map((c) => c.className)).toEqual(["", "slot-rating", "slot-opr", "muted"]);
    expect(text(info(3).children[2])).toMatch(/^npOPR 20\.0/);
    expect(totals("red")).toEqual(["Scout rating89.3", "npOPR90.0", "Auto30.0", "Teleop60.0"]);
    expect(totals("blue")).toEqual(["Scout rating47.0", "npOPR119.0", "Auto35.0", "Teleop84.0"]);
    expect(totalsNotes("blue")[0]).toBe("Scout rating leaves out team 333 (no scout rating)");
    expect(totalsNotes("red")).toEqual([]);
    expect(text($("alliance-rating-prediction"))).toBe(
      "Alliance-scout rating prediction No rating prediction yet. Waiting on: team 333 (Blue team 2) has no scout rating yet.");
    expect(document.querySelector("#alliance-rating-prediction .prediction-bar")).toBeNull();
    expect(text($("alliance-prediction").querySelector(".prediction-verdict"))).toBe("Blue wins by 29.0");
  });

  it("shows the rating prediction with its own heading, labels and bar", async () => {
    const routes = {
      ...ROUTES,
      ...teamRoutes(921, [OTHER], { rating: 40, results: { USMIOTHER: opr(30, 10, 20) } }),
      ...teamRoutes(922, [OTHER], { rating: -5, results: { USMIOTHER: opr(20, 5, 15) } }),
      ...teamRoutes(923, [OTHER], { rating: 25.04, results: { USMIOTHER: opr(30, 10, 20) } }),
      ...teamRoutes(924, [OTHER], { rating: 30, results: { USMIOTHER: opr(20, 5, 15) } }),
    };
    await builder(routes);
    const rated = $("alliance-rating-prediction");
    expect(text(rated)).toBe("Alliance-scout rating prediction No rating prediction yet. Waiting on: Red team 1 is empty; "
      + "Red team 2 is empty; Blue team 1 is empty; Blue team 2 is empty.");
    enter(0, "921");
    expect(text(rated)).toMatch(/^Alliance-scout rating prediction No rating prediction yet\. Waiting on: Red team 1 is loading; /);
    enter(1, "922");
    enter(2, "923");
    enter(3, "924");
    await flush();
    expect(text(rated.querySelector(".prediction-title"))).toBe("Alliance-scout rating prediction");
    expect(text(rated.querySelector(".prediction-scores"))).toBe("Red predicted (rating)40.0 Blue predicted (rating)55.0");
    const bar = rated.querySelector(".prediction-bar");
    expect(bar.getAttribute("aria-label")).toBe("Rating: Red 40.0 (42%), Blue 55.0 (58%)");
    expect(bar.getAttribute("title")).toBe("Rating: Red 40.0 (42%), Blue 55.0 (58%)");
    expect(text(rated.querySelector(".prediction-verdict"))).toBe("Blue wins by 15.0");
    expect(rated.querySelector(".prediction-verdict span").className).toBe("blue");
    expect(text(rated)).toContain("Negative ratings count as 0 in the prediction.");
    expect(text(info(1))).toContain("Scout rating -5.0 season");
    for (const i of [0, 1, 2, 3]) {
      expect([...info(i).children].map((c) => c.className)).toEqual(["", "slot-rating", "slot-opr"]);
      expect(text(info(i))).toMatch(/^\d+ Team \d+ Scout rating .* npOPR /);
    }
    expect(totals("red")).toEqual(["Scout rating35.0", "npOPR50.0", "Auto15.0", "Teleop35.0"]);
    expect(totals("blue")).toEqual(["Scout rating55.0", "npOPR50.0", "Auto15.0", "Teleop35.0"]);
    expect(totalsNotes("red")).toEqual([]);
    expect(notesText("red")).toContain("Behind by 15.0 on scout rating (40.0 vs 55.0; npOPR 50.0 vs 50.0): ");
    expect(notesText("blue")).toContain("Ahead by 15.0 on scout rating (55.0 vs 40.0; npOPR 50.0 vs 50.0): both teams score");
    // the npOPR block keeps its own text, bar and verdict, under its own heading
    const predicted = $("alliance-prediction");
    expect(text(predicted)).toBe("npOPR prediction Red predicted50.0 Blue predicted50.0 Predicted tie");
    expect(text(predicted.querySelector(".prediction-title"))).toBe("npOPR prediction");
    const oprBar = predicted.querySelector(".prediction-bar");
    expect(oprBar.getAttribute("aria-label")).toBe("npOPR: Red 50.0 (50%), Blue 50.0 (50%)");
    expect(oprBar.getAttribute("title")).toBe("npOPR: Red 50.0 (50%), Blue 50.0 (50%)");
  });

  it("puts the rating prediction above the npOPR prediction", async () => {
    await builder();
    const rated = $("alliance-rating-prediction"), predicted = $("alliance-prediction");
    expect(rated.compareDocumentPosition(predicted) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rated.nextElementSibling).toBe(predicted);
    expect(document.querySelector(".alliances").compareDocumentPosition(rated) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
