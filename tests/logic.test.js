import { describe, expect, it } from "vitest";
import {
  DEFENSE_RATIO, DEFENSE_TARGET_SHARE, HISTORY_MIN_COL, WEAK_AUTO_RATIO, allianceSum, contribution, esc, fmtDates,
  fmtInt, fmtNum, fmtRecord, historyChart, historyLabel, isWebUrl, leftOutNote, matchTeams, niceStep, oprChart, ordinal,
  GAME_NAMES, pct, predictedScores, quote, seasonLabel, seasonNumbers, seasonOptionLabel, shown, strategyNotes,
  teamLink, videoLinks,
} from "../static/logic.js";

const RED = { color: "red", name: "Red", slots: [0, 1] };
const BLUE = { color: "blue", name: "Blue", slots: [2, 3] };

// A ready slot for team `num`; `o` overrides the OPRs.
const ready = (num, opr, autoOpr, teleopOpr) => ({ status: "ready", num, opr, autoOpr, teleopOpr });
const notes = (groups, heading) => groups.find((g) => g.heading === heading).notes;
const all = (selector, html) => [...html.matchAll(selector)];

describe("constants", () => {
  it("has the documented thresholds", () => {
    expect(WEAK_AUTO_RATIO).toBe(0.5);
    expect(DEFENSE_RATIO).toBe(0.5);
    expect(DEFENSE_TARGET_SHARE).toBe(0.65);
    expect(HISTORY_MIN_COL).toBe(96);
  });
});

describe("esc", () => {
  it("escapes the five HTML characters", () => {
    expect(esc(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });

  it("turns null and undefined into an empty string and numbers into text", () => {
    expect(esc(null)).toBe("");
    expect(esc(undefined)).toBe("");
    expect(esc(42)).toBe("42");
  });
});

describe("formatters", () => {
  it("fmtRecord", () => {
    expect(fmtRecord(null)).toBe("—");
    expect(fmtRecord({ wins: 5, losses: 2, ties: 1 })).toBe("5-2-1");
  });

  it("fmtNum", () => {
    expect(fmtNum(null)).toBe("—");
    expect(fmtNum(undefined)).toBe("—");
    expect(fmtNum(12.345)).toBe("12.3");
    expect(fmtNum(-3)).toBe("-3.0");
    expect(fmtNum("4")).toBe("4.0");
  });

  it("fmtInt", () => {
    expect(fmtInt(6236)).toBe("6,236");
    expect(fmtInt(7)).toBe("7");
  });

  it("fmtDates", () => {
    const day = (s) => new Date(`${s}T12:00:00`);
    const long = { month: "short", day: "numeric", year: "numeric" };
    expect(fmtDates(null, null)).toBe("");
    expect(fmtDates("2026-12-05T00:00:00", null)).toBe(day("2026-12-05").toLocaleDateString(undefined, long));
    expect(fmtDates("2026-12-05", "2026-12-05T23:00:00")).toBe(day("2026-12-05").toLocaleDateString(undefined, long));
    expect(fmtDates("2026-12-05", "2026-12-06")).toBe(
      `${day("2026-12-05").toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ` +
      `${day("2026-12-06").toLocaleDateString(undefined, long)}`);
  });

  it("seasonLabel", () => {
    expect(seasonLabel(2026)).toBe("2026–27");
    expect(seasonLabel(2019)).toBe("2019–20");
  });

  it("seasonOptionLabel", () => {
    expect(GAME_NAMES).toEqual({
      2019: "SKYSTONE", 2020: "ULTIMATE GOAL", 2021: "FREIGHT FRENZY", 2022: "POWERPLAY", 2023: "CENTERSTAGE",
      2024: "INTO THE DEEP", 2025: "DECODE", 2026: "BIOBUZZ",
    });
    expect(seasonOptionLabel(2026)).toBe("2026–27 · BIOBUZZ");
    expect(seasonOptionLabel(2021)).toBe("2021–22 · FREIGHT FRENZY");
    expect(seasonOptionLabel(2019)).toBe("2019–20 · SKYSTONE");
    expect(seasonOptionLabel(2030)).toBe("2030–31");
  });

  it("ordinal", () => {
    const cases = { 1: "1st", 2: "2nd", 3: "3rd", 4: "4th", 11: "11th", 12: "12th", 13: "13th", 21: "21st", 22: "22nd",
      23: "23rd", 101: "101st", 111: "111th", 0: "0th" };
    for (const [n, s] of Object.entries(cases)) expect(ordinal(Number(n))).toBe(s);
  });

  it("shown, pct, contribution and quote", () => {
    expect(shown(1.26)).toBe(1.3);
    expect(Number.isNaN(shown(null))).toBe(true);
    expect(pct(1, 3)).toBe(33);
    expect(contribution(-4)).toBe(0);
    expect(contribution(4.04)).toBe(4);
    expect(quote(0)).toBe("about 0");
    expect(quote(2)).toBe("2.0");
  });
});

describe("teamLink", () => {
  it("renders a team number as a button that opens the team", () => {
    expect(teamLink(555, 25819)).toBe(
      '<button type="button" class="team-link" data-team="555" aria-label="Open team 555">555</button>');
  });

  it("marks the saved team, compared as numbers", () => {
    expect(teamLink(555, 555)).toBe(
      '<button type="button" class="team-link is-mine" data-team="555" aria-label="Open team 555, my team">555</button>');
    expect(teamLink("555", 555)).toContain('class="team-link is-mine"');
  });

  it("marks nothing with no saved team", () => {
    expect(teamLink(555, null)).not.toContain("is-mine");
    expect(teamLink(555, NaN)).not.toContain("is-mine");
    expect(teamLink(0, null)).not.toContain("is-mine");
  });

  it("escapes every value", () => {
    expect(teamLink('1"<b>', null)).toBe(
      '<button type="button" class="team-link" data-team="1&quot;&lt;b&gt;" aria-label="Open team 1&quot;&lt;b&gt;">1&quot;&lt;b&gt;</button>');
  });
});

describe("isWebUrl and videoLinks", () => {
  it("accepts only http(s) URLs", () => {
    expect(isWebUrl("https://example.com/v")).toBe(true);
    expect(isWebUrl("http://example.com")).toBe(true);
    expect(isWebUrl("ftp://example.com")).toBe(false);
    expect(isWebUrl("javascript:alert(1)")).toBe(false);
    expect(isWebUrl("")).toBe(false);
    expect(isWebUrl("not a url")).toBe(false);
    expect(isWebUrl(undefined)).toBe(false);
  });

  it("renders nothing without a usable URL", () => {
    expect(videoLinks({ name: "E" })).toBe("");
    expect(videoLinks({ name: "E", videos: ["", "  ", "ftp://x", 5, null] })).toBe("");
  });

  it("labels a single video 'Watch video' and names the event", () => {
    const html = videoLinks({ name: "Big <Event>", code: "X", videos: ["https://v.example/1"] });
    expect(html).toContain('<div class="event-videos">');
    expect(html).toContain('href="https://v.example/1" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('aria-label="Watch video for Big &lt;Event&gt;, opens in a new tab">Watch video</a>');
  });

  it("numbers several videos, keeps duplicates and skips invalid ones", () => {
    const html = videoLinks({ code: "USMI", videos: ["https://a.example", "ftp://b", "", "https://a.example"] });
    const labels = all(/aria-label="([^"]+)">([^<]+)<\/a>/g, html).map((m) => [m[1], m[2]]);
    expect(labels).toEqual([
      ["Watch video 1 for USMI, opens in a new tab", "Watch video 1"],
      ["Watch video 2 for USMI, opens in a new tab", "Watch video 2"],
    ]);
  });
});

describe("niceStep", () => {
  it("rounds up to 1, 2, 5 or 10 times a power of ten", () => {
    expect(niceStep(1)).toBe(1);
    expect(niceStep(0.3)).toBeCloseTo(0.5);
    expect(niceStep(1.5)).toBe(2);
    expect(niceStep(2)).toBe(2);
    expect(niceStep(3)).toBe(5);
    expect(niceStep(5)).toBe(5);
    expect(niceStep(7)).toBe(10);
    expect(niceStep(12.5)).toBe(20);
    expect(niceStep(60)).toBe(100);
  });
});

describe("seasonNumbers", () => {
  it("with no events", () => {
    expect(seasonNumbers([])).toEqual({
      record: { wins: 0, losses: 0, ties: 0 }, bestOpr: null, latestOpr: null, latestAutoOpr: null,
      latestTeleopOpr: null, avgOpr: null, eventsPlayed: 0, eventsUpcoming: 0,
    });
  });

  it("with upcoming events only", () => {
    const s = seasonNumbers([{ status: "upcoming" }, { status: "upcoming" }]);
    expect(s.eventsPlayed).toBe(0);
    expect(s.eventsUpcoming).toBe(2);
    expect(s.bestOpr).toBeNull();
  });

  it("sums records and takes best, latest and average OPR", () => {
    const s = seasonNumbers([
      { status: "completed", record: { wins: 3, losses: 1, ties: 0 }, opr: 40, autoOpr: 10, teleopOpr: 30 },
      { status: "completed", record: { wins: 2, losses: 2, ties: 1 }, opr: 50.555, autoOpr: 12, teleopOpr: 38 },
      { status: "live", record: null },
      { status: "completed", record: { wins: 1, losses: 0, ties: 0 }, opr: "n/a" },
      { status: "upcoming" },
    ]);
    expect(s.record).toEqual({ wins: 6, losses: 3, ties: 1 });
    expect(s.bestOpr).toBe(50.555);
    expect(s.latestOpr).toBe(50.555);
    expect(s.latestAutoOpr).toBe(12);
    expect(s.latestTeleopOpr).toBe(38);
    expect(s.avgOpr).toBe(45.28);
    expect(s.eventsPlayed).toBe(4);
    expect(s.eventsUpcoming).toBe(1);
  });

  it("gives null auto and teleop when the latest event lacks them", () => {
    const s = seasonNumbers([
      { status: "completed", opr: 40, autoOpr: 10, teleopOpr: 30 },
      { status: "completed", opr: 20, autoOpr: null },
    ]);
    expect(s.latestOpr).toBe(20);
    expect(s.latestAutoOpr).toBeNull();
    expect(s.latestTeleopOpr).toBeNull();
    expect(s.bestOpr).toBe(40);
  });
});

describe("leftOutNote", () => {
  it("is null for none, singular for one and plural for many", () => {
    expect(leftOutNote(0)).toBeNull();
    expect(leftOutNote(1)).toBe("1 event failed to load and is left out of these numbers.");
    expect(leftOutNote(3)).toBe("3 events failed to load and are left out of these numbers.");
  });
});

describe("historyLabel", () => {
  const s = { rank: 1167, of: 6236, topPercent: 19, bestOpr: 98.25 };
  const L = (line) => line.length * 7.5;

  it("uses one line when it fits", () => {
    expect(historyLabel(s, Infinity)).toEqual(["#1,167 of 6,236 · top 19% · npOPR 98.3"]);
    expect(historyLabel(s, L("#1,167 of 6,236 · top 19% · npOPR 98.3"))).toHaveLength(1);
  });

  it("uses two, three or four lines as the width shrinks", () => {
    expect(historyLabel(s, L("top 19% · npOPR 98.3"))).toEqual(["#1,167 of 6,236", "top 19% · npOPR 98.3"]);
    expect(historyLabel(s, L("#1,167 of 6,236"))).toEqual(["#1,167 of 6,236", "top 19%", "npOPR 98.3"]);
    expect(historyLabel(s, L("npOPR 98.3"))).toEqual(["#1,167", "of 6,236", "top 19%", "npOPR 98.3"]);
  });

  it("falls back to four lines when nothing fits", () => {
    expect(historyLabel(s, 0)).toEqual(["#1,167", "of 6,236", "top 19%", "npOPR 98.3"]);
  });
});

describe("matchTeams", () => {
  it("puts the viewed team first on the red alliance", () => {
    expect(matchTeams({ alliance: "red", partners: [2], opponents: [3, 4] }, 1)).toEqual([1, 2, 3, 4]);
  });

  it("puts the viewed team first on the blue alliance", () => {
    expect(matchTeams({ alliance: "blue", partners: [2], opponents: [3, 4] }, 1)).toEqual([3, 4, 1, 2]);
  });

  it("leaves missing partners and opponents undefined and caps each alliance at two", () => {
    expect(matchTeams({ alliance: "red" }, 1)).toEqual([1, undefined, undefined, undefined]);
    expect(matchTeams({ alliance: "blue", partners: [], opponents: [3] }, 1)).toEqual([3, undefined, 1, undefined]);
    expect(matchTeams({ alliance: "red", partners: [2, 5], opponents: [3, 4, 6] }, 1)).toEqual([1, 2, 3, 4]);
  });
});

describe("predictedScores and allianceSum", () => {
  it("sums the shown OPRs and floors negatives at 0", () => {
    const slots = [{ opr: 10.04 }, { opr: 5 }, { opr: -3 }, { opr: 8 }];
    expect(predictedScores(slots)).toEqual({ red: "15.0", blue: "8.0", margin: "7.0" });
  });

  it("sums another key when given one, the npOPR by default", () => {
    const slots = [{ opr: 1, rating: 10.04 }, { opr: 2, rating: -5 }, { opr: 3, rating: 4 }, { opr: 4, rating: 2.5 }];
    expect(predictedScores(slots, "rating")).toEqual({ red: "10.0", blue: "6.5", margin: "3.5" });
    expect(predictedScores(slots)).toEqual(predictedScores(slots, "opr"));
    expect(predictedScores(slots)).toEqual({ red: "3.0", blue: "7.0", margin: "4.0" });
  });

  it("gives a zero margin on a tie", () => {
    expect(predictedScores([{ opr: 1 }, { opr: 2 }, { opr: 3 }, { opr: 0 }])).toEqual({ red: "3.0", blue: "3.0", margin: "0.0" });
  });

  it("sums only ready slots, signed or floored, and lists teams without the value", () => {
    const slots = [ready(1, -5, 2, 3), ready(2, 10, null, 4), { status: "loading", num: 3 }, { status: "empty" }];
    expect(allianceSum(slots, RED, "opr")).toEqual({ sum: 5, left: [] });
    expect(allianceSum(slots, RED, "opr", true)).toEqual({ sum: 10, left: [] });
    expect(allianceSum(slots, RED, "autoOpr")).toEqual({ sum: 2, left: [2] });
    expect(allianceSum(slots, BLUE, "opr")).toEqual({ sum: null, left: [] });
  });
});

describe("strategyNotes", () => {
  it("returns the four groups in order", () => {
    const slots = [ready(1, 50, 20, 30), ready(2, 40, 15, 25), ready(3, 30, 10, 20), ready(4, 20, 8, 12)];
    expect(strategyNotes(slots, RED, BLUE).map((g) => g.heading)).toEqual(["Game plan", "Autonomous", "Teleop", "Defense"]);
  });

  it("ahead: both score, keeps scoring, flags a weak auto and a spread-out opponent", () => {
    const slots = [ready(1, 50, 20, 30), ready(2, 40, 5, 30), ready(3, 30, 10, 25), ready(4, 20, 8, 5)];
    const g = strategyNotes(slots, RED, BLUE);
    expect(notes(g, "Game plan")).toEqual(["Ahead by 40.0 on npOPR (90.0 vs 50.0; not every team has a scout rating): both teams score"]);
    expect(notes(g, "Autonomous")).toEqual([
      "Team 1 runs the main auto (auto OPR 20.0 vs 5.0 for team 2)",
      "Team 2: run a simple, reliable auto (auto OPR 5.0 vs 20.0)",
    ]);
    expect(notes(g, "Teleop")).toEqual(["Team 1 and team 2 both score (teleop OPR 30.0 each)"]);
    expect(notes(g, "Defense")).toEqual([
      "Both teams keep scoring: we're ahead on the npOPR prediction",
      "OPR can't measure defense; play defense only within the game manual's rules.",
    ]);
  });

  it("behind with the opponent's teleop spread out: keeps scoring", () => {
    const slots = [ready(1, 50, 20, 30), ready(2, 40, 5, 30), ready(3, 30, 10, 25), ready(4, 20, 8, 5)];
    const g = strategyNotes(slots, BLUE, RED);
    expect(notes(g, "Game plan")).toEqual(["Behind by 40.0 on npOPR (50.0 vs 90.0; not every team has a scout rating): both teams score"]);
    expect(notes(g, "Teleop")).toEqual(["Team 3 is the primary scorer; team 4 scores in support (teleop OPR 25.0 vs 5.0)"]);
    expect(notes(g, "Defense")[0]).toBe("Both teams keep scoring: Red's teleop is spread across both teams");
  });

  // Red behind; Blue's teleop 26 + 14, so team 3 has exactly DEFENSE_TARGET_SHARE of it.
  const defend = (redTeleop2, blueTeleop = [26, 14]) =>
    [ready(1, 20, 6, 15), ready(2, 10, 3, redTeleop2), ready(3, 40, 12, blueTeleop[0]), ready(4, 30, 9, blueTeleop[1])];

  it("we defend when behind, the target has the share and our defender is under the ratio", () => {
    const g = strategyNotes(defend(4), RED, BLUE);
    expect(notes(g, "Game plan")).toEqual([
      "Behind by 40.0 on npOPR (30.0 vs 70.0; not every team has a scout rating): Team 1 scores, team 2 defends team 3 in teleop, after auto",
    ]);
    expect(notes(g, "Autonomous")).toEqual(["Team 1 runs the main auto (auto OPR 6.0 vs 3.0 for team 2)"]);
    expect(notes(g, "Teleop")).toEqual([
      "Team 1 is the primary scorer; team 2 defends team 3 after auto (teleop OPR 15.0 vs 4.0)",
    ]);
    expect(notes(g, "Defense")[0]).toBe(
      "Team 2: defend team 3 in teleop, after auto (gives up about 4.0 teleop points to slow a 26.0 teleop scorer)");
  });

  it("does not defend when the target is just under the share", () => {
    const g = strategyNotes(defend(4, [25.9, 14.1]), RED, BLUE);
    expect(notes(g, "Defense")[0]).toBe("Both teams keep scoring: Blue's teleop is spread across both teams");
    expect(notes(g, "Game plan")[0]).toMatch(/: both teams score$/);
  });

  it("does not defend when our defender is at the ratio", () => {
    const g = strategyNotes(defend(13), RED, BLUE);
    expect(notes(g, "Defense")[0]).toBe("Both teams keep scoring: team 2's teleop OPR 13.0 is at least half of team 3's 26.0");
  });

  it("defends when our defender is just under the ratio", () => {
    expect(notes(strategyNotes(defend(12.9), RED, BLUE), "Defense")[0]).toMatch(/^Team 2: defend team 3/);
  });

  it("defends when tied", () => {
    const slots = [ready(1, 20, 6, 15), ready(2, 20, 3, 4), ready(3, 25, 12, 26), ready(4, 15, 9, 14)];
    const g = strategyNotes(slots, RED, BLUE);
    expect(notes(g, "Game plan")).toEqual(["Tied at 40.0 on npOPR (not every team has a scout rating): Team 1 scores, team 2 defends team 3 in teleop, after auto"]);
  });

  it("expects defense when the other alliance's rule fires", () => {
    const slots = [ready(1, 50, 10, 30), ready(2, 40, 10, 2), ready(3, 30, 10, 10), ready(4, 20, 10, 10)];
    const g = strategyNotes(slots, RED, BLUE);
    expect(notes(g, "Autonomous")).toEqual(["Team 1 and team 2 both run their autos (auto OPR 10.0 each)"]);
    expect(notes(g, "Defense")).toEqual([
      "Both teams keep scoring: we're ahead on the npOPR prediction",
      "Expect team 4 to defend team 1 in teleop: team 2 takes more of the scoring and team 1 changes its route when blocked",
      "OPR can't measure defense; play defense only within the game manual's rules.",
    ]);
    // the target is on the second slot
    const swapped = [slots[1], slots[0], slots[2], slots[3]];
    expect(notes(strategyNotes(swapped, RED, BLUE), "Defense")[1]).toBe(
      "Expect team 4 to defend team 1 in teleop: team 2 takes more of the scoring and team 1 changes its route when blocked");
  });

  it("weak auto at WEAK_AUTO_RATIO is not weak, just under it is", () => {
    const at = [ready(1, 1, 10, 1), ready(2, 1, 5, 1), ready(3, 1, 1, 1), ready(4, 1, 1, 1)];
    expect(notes(strategyNotes(at, RED, BLUE), "Autonomous")).toHaveLength(1);
    const under = [ready(1, 1, 10, 1), ready(2, 1, 4.9, 1), ready(3, 1, 1, 1), ready(4, 1, 1, 1)];
    expect(notes(strategyNotes(under, RED, BLUE), "Autonomous")[1]).toBe(
      "Team 2: run a simple, reliable auto (auto OPR 4.9 vs 10.0)");
  });

  it("floors negative values and quotes 0 as 'about 0'", () => {
    const slots = [ready(1, -5, -2, -1), ready(2, -3, 0, 0), ready(3, 1, 1, 1), ready(4, 1, 1, 1)];
    const g = strategyNotes(slots, RED, BLUE);
    expect(notes(g, "Game plan")[0]).toMatch(/^Behind by 2\.0 on npOPR \(0\.0 vs 2\.0;/);
    expect(notes(g, "Autonomous")).toEqual(["Team 1 and team 2 both run their autos (auto OPR about 0 each)"]);
    expect(notes(g, "Teleop")).toEqual(["Team 1 and team 2 both score (teleop OPR about 0 each)"]);
  });

  it("leaves out notes whose numbers are missing", () => {
    const noAuto = [ready(1, 10, null, 5), ready(2, 10, 3, 5), ready(3, 10, 3, 5), ready(4, 10, 3, 5)];
    const g1 = strategyNotes(noAuto, RED, BLUE);
    expect(notes(g1, "Autonomous")).toEqual([]);
    expect(notes(g1, "Game plan")).toHaveLength(1);

    const noTeleop = [ready(1, 10, 3, 5), ready(2, 10, 3, 5), ready(3, 10, 3, null), ready(4, 10, 3, 5)];
    const g2 = strategyNotes(noTeleop, RED, BLUE);
    expect(notes(g2, "Teleop")).toHaveLength(1);
    expect(notes(g2, "Defense")).toEqual([]);
    expect(notes(g2, "Game plan")).toEqual(["Tied at 20.0 on npOPR (not every team has a scout rating): both teams score"]);

    const noOpr = [ready(1, null, 3, null), ready(2, 10, 3, 5), ready(3, 10, 3, 5), ready(4, 10, 3, 5)];
    const g3 = strategyNotes(noOpr, RED, BLUE);
    expect(notes(g3, "Game plan")).toEqual([]);
    expect(notes(g3, "Teleop")).toEqual([]);
    expect(notes(g3, "Defense")).toEqual([]);

    const loading = [ready(1, 10, 3, 5), ready(2, 10, 3, 5), { status: "loading", num: 3 }, ready(4, 10, 3, 5)];
    expect(notes(strategyNotes(loading, RED, BLUE), "Game plan")).toEqual([]);
  });

  // The same slots with a scout rating each.
  const rated = (slots, ratings) => slots.map((s, i) => ({ ...s, rating: ratings[i] }));

  it("uses the scout rating prediction when all four teams have a rating, with npOPR as context", () => {
    const base = [ready(1, 50, 20, 30), ready(2, 40, 5, 30), ready(3, 30, 10, 25), ready(4, 20, 8, 5)];
    const slots = rated(base, [45, 35, 30, 25]);
    expect(notes(strategyNotes(slots, RED, BLUE), "Game plan")).toEqual([
      "Ahead by 25.0 on scout rating (80.0 vs 55.0; npOPR 90.0 vs 50.0): both teams score",
    ]);
    expect(notes(strategyNotes(slots, BLUE, RED), "Game plan")).toEqual([
      "Behind by 25.0 on scout rating (55.0 vs 80.0; npOPR 50.0 vs 90.0): both teams score",
    ]);
    const tied = rated(base, [30, 30, 40, 20]);
    expect(notes(strategyNotes(tied, RED, BLUE), "Game plan")).toEqual([
      "Tied at 60.0 on scout rating (npOPR 90.0 vs 50.0): both teams score",
    ]);
  });

  it("leaves out the npOPR part when not every team has an npOPR", () => {
    const base = [ready(1, null, 20, 30), ready(2, 40, 5, 30), ready(3, 30, 10, 25), ready(4, 20, 8, 5)];
    expect(notes(strategyNotes(rated(base, [45, 35, 30, 25]), RED, BLUE), "Game plan")).toEqual([
      "Ahead by 25.0 on scout rating (80.0 vs 55.0): both teams score",
    ]);
    const g = strategyNotes(rated(base, [30, 30, 40, 20]), RED, BLUE);
    expect(notes(g, "Game plan")).toEqual(["Tied at 60.0 on scout rating: both teams score"]);
    // the defense rule still runs on the rating prediction (tied, so past reason a)
    expect(notes(g, "Defense")[0]).toBe("Both teams keep scoring: team 2's teleop OPR 30.0 is at least half of team 3's 25.0");
  });

  it("follows the rating when it disagrees with npOPR on who is ahead", () => {
    // npOPR has Red ahead 80 vs 70; the rating has Red behind 30 vs 70.
    const slots = rated([ready(1, 50, 6, 15), ready(2, 30, 3, 4), ready(3, 40, 12, 26), ready(4, 30, 9, 14)], [20, 10, 40, 30]);
    const g = strategyNotes(slots, RED, BLUE);
    expect(notes(g, "Game plan")).toEqual([
      "Behind by 40.0 on scout rating (30.0 vs 70.0; npOPR 80.0 vs 70.0): Team 1 scores, team 2 defends team 3 in teleop, after auto",
    ]);
    expect(notes(g, "Defense")[0]).toBe(
      "Team 2: defend team 3 in teleop, after auto (gives up about 4.0 teleop points to slow a 26.0 teleop scorer)");
    expect(notes(g, "Autonomous")).toEqual(["Team 1 runs the main auto (auto OPR 6.0 vs 3.0 for team 2)"]);
    expect(notes(g, "Teleop")).toEqual([
      "Team 1 is the primary scorer; team 2 defends team 3 after auto (teleop OPR 15.0 vs 4.0)",
    ]);
  });

  it("names the prediction in reason a", () => {
    // npOPR has Red behind 30 vs 70; the rating has Red ahead 80 vs 20.
    const base = [ready(1, 20, 6, 15), ready(2, 10, 3, 4), ready(3, 40, 12, 26), ready(4, 30, 9, 14)];
    expect(notes(strategyNotes(rated(base, [50, 30, 10, 10]), RED, BLUE), "Defense")[0]).toBe(
      "Both teams keep scoring: we're ahead on the scout rating prediction");
    expect(notes(strategyNotes(base, BLUE, RED), "Defense")[0]).toBe(
      "Both teams keep scoring: we're ahead on the npOPR prediction");
  });

  it("falls back to npOPR when only three teams have a rating", () => {
    const base = [ready(1, 20, 6, 15), ready(2, 10, 3, 4), ready(3, 40, 12, 26), ready(4, 30, 9, 14)];
    const g = strategyNotes(rated(base, [50, 30, 10, null]), RED, BLUE);
    expect(notes(g, "Game plan")).toEqual([
      "Behind by 40.0 on npOPR (30.0 vs 70.0; not every team has a scout rating): Team 1 scores, team 2 defends team 3 in teleop, after auto",
    ]);
    expect(notes(g, "Defense")[0]).toMatch(/^Team 2: defend team 3/);
  });
});

describe("oprChart", () => {
  const ev = (code, opr, extra = {}) => ({ code, name: `Event ${code}`, status: "completed", opr, dateStart: "2026-11-01", ...extra });
  const viewBox = (html) => html.match(/viewBox="0 0 (\d+) (\d+)"/).slice(1).map(Number);
  const values = (html) => all(/<text class="opr-value" x="([\d.]+)" y="([\d.-]+)"/g, html).map((m) => Number(m[2]));
  const points = (html) => all(/<circle class="opr-point" cx="([\d.]+)" cy="([\d.]+)"/g, html).map((m) => [Number(m[1]), Number(m[2])]);

  it("shows a loading or empty message without points", () => {
    expect(oprChart([], 1, 1000)).toContain("No npOPR data yet this season.");
    expect(oprChart([{ status: "completed", load: "loading" }], 1, 1000)).toContain("Loading npOPR data…");
    expect(oprChart([ev("A", 5, { status: "upcoming" }), ev("B", null)], 1, 1000)).toContain("No npOPR data yet");
  });

  it("draws one centred point with no line", () => {
    const html = oprChart([ev("USMI", 42)], 25819, 1010);
    expect(viewBox(html)).toEqual([910, 236]);
    expect(html).toContain('aria-label="npOPR by event for team 25819"');
    expect(html).not.toContain("<polyline");
    expect(points(html)).toEqual([[44 + (910 - 60) / 2, points(html)[0][1]]]);
    expect(html).toContain('text-anchor="middle">USMI</text>');
    expect(html).toContain("npOPR 42.0</title>");
  });

  it("uses the minimum width on a narrow screen", () => {
    expect(viewBox(oprChart([ev("A", 1)], 1, 200))[0]).toBe(280);
  });

  it("handles flat values and negative ones", () => {
    const flat = oprChart([ev("A", 0), ev("B", 0)], 1, 1000);
    expect(flat).toContain("<polyline");
    expect(all(/class="opr-tick"[^>]*>([^<]+)</g, flat).map((m) => m[1])).toEqual(["0", "0.5", "1"]);
    const neg = oprChart([ev("A", -10), ev("B", 30)], 1, 1000);
    expect(all(/class="opr-tick"[^>]*>([^<]+)</g, neg).map((m) => m[1])).toEqual(["-10", "0", "10", "20", "30"]);
  });

  it("tilts the code labels 40° when they overlap", () => {
    const html = oprChart(["USMIAAAA", "USMIBBBB", "USMICCCC", "USMIDDDD"].map((c, i) => ev(c, 10 * i + 5)), 1, 330);
    expect(html).toContain("rotate(-40 ");
    expect(html).toContain('text-anchor="end"');
    expect(viewBox(html)[1]).toBe(204 + Math.round(72 * Math.sin(Math.PI * 40 / 180)) + 16);
  });

  it("stands the code labels upright when tilted ones would overlap", () => {
    const html = oprChart(Array.from({ length: 10 }, (_, i) => ev(`USMI${i}XXX`, i)), 1, 330);
    expect(html).toContain("rotate(-90 ");
    expect(viewBox(html)[1]).toBe(204 + 72 + 16);
  });

  it("puts value labels above points and below a valley", () => {
    const html = oprChart([ev("A", 50), ev("B", 10), ev("C", 50)], 1, 1000);
    const [p, v] = [points(html), values(html)];
    expect(v[0]).toBeLessThan(p[0][1]);
    expect(v[1]).toBeGreaterThan(p[1][1]);
    expect(v[2]).toBeLessThan(p[2][1]);
  });

  it("keeps a valley label at the bottom of the plot above its point", () => {
    const html = oprChart([ev("A", 50), ev("B", 0), ev("C", 50)], 1, 1000);
    expect(values(html)[1]).toBeLessThan(points(html)[1][1]);
  });

  it("alternates crowded value labels and switches side when they would collide", () => {
    const opr = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
    const flat = oprChart(opr.map((o, i) => ev(`E${i}`, o)), 1, 330);
    const [p, v] = [points(flat), values(flat)];
    expect(v[0]).toBeLessThan(p[0][1]);
    expect(v[1]).toBeGreaterThan(p[1][1]);
    // a point well above its neighbour would put its below label on the neighbour's above label
    const zig = oprChart([60, 100, 60, 100].map((o, i) => ev(`E${i}`, o)), 1, 200);
    const [zp, zv] = [points(zig), values(zig)];
    expect(zv[1]).toBeLessThan(zp[1][1]);
  });
});

describe("historyChart", () => {
  const season = (s, topPercent, extra = {}) =>
    ({ season: s, rank: topPercent * 10, of: 1000, topPercent, bestOpr: 50, event: `E${s}`, ...extra });
  const unranked = (s) => ({ season: s, rank: null, of: null, topPercent: null, bestOpr: null, event: null });
  const ticks = (html) => all(/class="opr-tick"[^>]*>top (\d+)%</g, html).map((m) => Number(m[1]));

  it("picks tick steps of at least 1 from the worst ranked season", () => {
    expect(ticks(historyChart({ team: 1, seasons: [season(2026, 3), season(2025, 1)] }, 1010))).toEqual([1, 2, 3]);
    expect(ticks(historyChart({ team: 1, seasons: [season(2026, 40), season(2025, 5)] }, 1010))).toEqual([10, 20, 30, 40]);
  });

  it("draws oldest on the left with labels and the team's aria-label", () => {
    const html = historyChart({ team: 25819, seasons: [season(2026, 10), season(2025, 20)] }, 1010);
    expect(html).toContain('aria-label="World npOPR percentile by season for team 25819"');
    const labels = all(/class="opr-label"[^>]*>([^<]+)</g, html).map((m) => m[1]);
    expect(labels).toEqual(["2025–26", "2026–27"]);
    expect(html).toContain("<polyline");
    expect(html).toContain("2026–27: #100 of 1,000 · top 10% · npOPR 50.0 · E2026</title>");
    expect(html).not.toContain("style=");
  });

  it("shows an unranked season as 'no rank' and breaks the line there", () => {
    const html = historyChart({ team: 1, seasons: [season(2026, 10), season(2025, 20), unranked(2024), season(2023, 30), season(2022, 5)] }, 1010);
    expect(html).toContain(">no rank</text>");
    expect(all(/<polyline/g, html)).toHaveLength(2);
    const lone = historyChart({ team: 1, seasons: [season(2026, 10), unranked(2025), season(2024, 30)] }, 1010);
    expect(lone).not.toContain("<polyline");
  });

  it("draws wider than the screen and sets its width when columns would be under HISTORY_MIN_COL", () => {
    const html = historyChart({ team: 1, seasons: [season(2026, 10), season(2025, 40), season(2024, 20)] }, 330);
    const W = "top 40%".length * 7 + 10 + 8 + 3 * HISTORY_MIN_COL;
    expect(html).toContain(`viewBox="0 0 ${W} `);
    expect(html).toContain(`style="width: ${W}px"`);
  });

  it("puts a label below a point near the top", () => {
    const html = historyChart({ team: 1, seasons: [season(2026, 1), season(2025, 40)] }, 1010);
    // oldest first: 2025 at the bottom with its label above, 2026 near the top with its label below
    const cy = all(/<circle class="opr-point" cx="[\d.]+" cy="([\d.]+)"/g, html).map((m) => Number(m[1]));
    const first = all(/<text class="opr-value" text-anchor="middle"><tspan x="[\d.]+" y="([\d.]+)"/g, html).map((m) => Number(m[1]));
    expect(first[0]).toBeLessThan(cy[0]);
    expect(first[1]).toBeGreaterThan(cy[1]);
  });
});
