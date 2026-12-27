// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { $, CONFIG, S, boot, click, fail, fetched, flush, key, teamRoutes, text, visible } from "./dom.js";

const ev = (code, status = "completed") =>
  ({ code, name: `Event ${code}`, status, dateStart: "2026-11-01", dateEnd: "2026-11-02", videos: [] });
const PAST = ev("USMIPAST");
const LIVE = ev("USMILIVE", "live");

const Q1 = {
  name: "Q1", level: "qual", alliance: "red", partners: [111], opponents: [222, 333], redScore: 90, blueScore: 70,
  result: "W", watchUrl: "https://video.example/q1",
};
const Q2 = { ...Q1, name: "Q2", watchUrl: null };
const Q9 = { name: "Q9", level: "qual", alliance: "blue", partners: [444], opponents: [555, 666], predictedRed: null, predictedBlue: null };
// Team 555's match with the saved team 25819 as its partner
const Q4 = { ...Q1, name: "Q4", partners: [25819], opponents: [222, 333], watchUrl: null };

const ROUTES = {
  "/api/config": CONFIG,
  ...teamRoutes(25819, [PAST, LIVE], {
    results: { USMIPAST: { opr: 60, matches: [Q1, Q2] }, USMILIVE: { matches: [], upcomingMatches: [Q9] } },
  }),
  ...teamRoutes(111, [PAST], { results: { USMIPAST: { opr: 30, matches: [] } } }),
  ...teamRoutes(222, []),
  ...teamRoutes(333, []),
  ...teamRoutes(444, []),
  ...teamRoutes(666, []),
  ...teamRoutes(555, [PAST], { results: { USMIPAST: { opr: 40, matches: [Q4] } } }),
};

const card = (code) => document.querySelector(`.event[data-event="${code}"]`);
const header = () => text(document.querySelector(".team-header .team-number"));
const slotValues = () => [0, 1, 2, 3].map((i) => $(`slot-${i}`).value);
const info = (i) => document.querySelector(`.slot[data-slot="${i}"] .slot-info`);
const home = (storage = { "ftcScout.team": "25819" }) => boot({ routes: { ...ROUTES }, storage });

async function openTeam555() {
  const fetch = await home();
  click(card("USMILIVE").querySelector('.match[data-list="upcoming"] .team-link[data-team="555"]'));
  await flush();
  return fetch;
}

describe("team links in match rows", () => {
  it("renders each partner and opponent as a team link, with no control inside another", async () => {
    await home();
    const rows = [...card("USMIPAST").querySelectorAll(".match")];
    expect(rows.map((r) => r.tagName)).toEqual(["DIV", "DIV"]);
    expect(text(rows[0].querySelector(".match-teams"))).toBe("Red with 111 vs 222, 333");
    expect([...rows[0].querySelectorAll(".match-teams button.team-link")].map((b) => [b.dataset.team, text(b)]))
      .toEqual([["111", "111"], ["222", "222"], ["333", "333"]]);
    const controls = [...document.querySelectorAll("#app button, #app a")];
    expect(controls.length).toBeGreaterThan(0);
    for (const el of controls) expect(el.parentElement.closest("button, a")).toBeNull();
    const open = rows[0].querySelector("button.match-open");
    expect(open.type).toBe("button");
    expect(open.getAttribute("aria-label")).toBe("Open Q1 in alliance builder");
    expect([open.dataset.code, open.dataset.match]).toEqual(["USMIPAST", "0"]);
    expect(card("USMILIVE").querySelector(".match-open").dataset.list).toBe("upcoming");
  });

  it("opens a partner's page from a completed row without saving it or opening the builder", async () => {
    const fetch = await home();
    click(card("USMIPAST").querySelector('.team-link[data-team="111"]'));
    await flush();
    expect(fetched(fetch)).toContain(`/api/team/111/summary${S}`);
    expect(visible("view-home")).toBe(true);
    expect(visible("view-alliance")).toBe(false);
    expect(header()).toBe("111");
    expect(localStorage.getItem("ftcScout.team")).toBe("25819");
  });

  it("opens an opponent's page from an upcoming row of a live event", async () => {
    const fetch = await openTeam555();
    expect(fetched(fetch)).toContain(`/api/team/555/summary${S}`);
    expect(visible("view-home")).toBe(true);
    expect(header()).toBe("555");
    expect(localStorage.getItem("ftcScout.team")).toBe("25819");
  });

  it("opens the builder from the chip or the row, never from Watch", async () => {
    await home();
    click(card("USMIPAST").querySelector(".match-open"));
    expect(visible("view-alliance")).toBe(true);
    expect(slotValues()).toEqual(["25819", "111", "222", "333"]);

    click($("alliance-back"));
    click(card("USMILIVE").querySelector(".match-open"));
    expect(visible("view-alliance")).toBe(true);
    expect(slotValues()).toEqual(["555", "666", "25819", "444"]);

    click($("alliance-back"));
    click(card("USMIPAST").querySelectorAll(".match")[1].querySelector(".match-name"));
    expect(visible("view-alliance")).toBe(true);
    expect(slotValues()).toEqual(["25819", "111", "222", "333"]);

    click($("alliance-back"));
    const watch = card("USMIPAST").querySelector("a.match-watch");
    watch.addEventListener("click", (e) => e.preventDefault());
    click(watch);
    expect(visible("view-home")).toBe(true);
    expect(watch.getAttribute("aria-label")).toBe("Watch Q1 video, opens in a new tab");
    expect(watch.parentElement.className).toBe("match-row");
  });

  it("ignores a click on a row whose match is gone", async () => {
    await home();
    const row = card("USMIPAST").querySelector(".match");
    row.dataset.match = "9";
    click(row);
    row.dataset.code = "NOPE";
    click(row);
    expect(visible("view-home")).toBe(true);
  });

  it("highlights the saved team's links on another team's page", async () => {
    await openTeam555();
    const links = [...card("USMIPAST").querySelectorAll(".team-link")];
    expect(links.map((b) => [b.dataset.team, b.className])).toEqual([
      ["25819", "team-link is-mine"], ["222", "team-link"], ["333", "team-link"],
    ]);
    expect(links[0].getAttribute("aria-label")).toBe("Open team 25819, my team");
  });
});

describe("team links in builder slots", () => {
  it("shows each ready slot's number as a team link that opens its page", async () => {
    const fetch = await home();
    click(card("USMIPAST").querySelector(".match-open"));
    await flush();
    const link = info(1).querySelector("b > button.team-link");
    expect(text(link)).toBe("111");
    expect(info(0).querySelector(".team-link").className).toBe("team-link is-mine");
    expect(link.className).toBe("team-link");
    click(link);
    await flush();
    expect(fetched(fetch).filter((u) => u === `/api/team/111/summary${S}`)).toHaveLength(2);
    expect(visible("view-home")).toBe(true);
    expect(header()).toBe("111");
    expect(localStorage.getItem("ftcScout.team")).toBe("25819");
  });
});

describe("my team", () => {
  it("has no Make this my team button on the saved team's page", async () => {
    await home();
    expect($("make-my-team")).toBeNull();
    expect($("nav-team").getAttribute("aria-current")).toBe("page");
  });

  it("offers Make this my team on another team's page and with no saved team", async () => {
    await openTeam555();
    expect(text($("make-my-team"))).toBe("Make this my team");
    await boot({ routes: { ...ROUTES } });
    click($("nav-alliance"));
    // with nothing saved, a builder slot's link opens that team's page
    $("slot-0").value = "111";
    key($("slot-0"), "Enter");
    await flush();
    click(info(0).querySelector(".team-link"));
    await flush();
    expect(header()).toBe("111");
    expect(text($("make-my-team"))).toBe("Make this my team");
    expect($("nav-team").hasAttribute("aria-current")).toBe(false);
  });

  it("saves the viewed team without reloading anything", async () => {
    const fetch = await openTeam555();
    const calls = fetch.mock.calls.length;
    const allCards = [...document.querySelectorAll(".event")].map((e) => e.outerHTML);
    click($("make-my-team"));
    expect(localStorage.getItem("ftcScout.team")).toBe("555");
    expect(fetch.mock.calls.length).toBe(calls);
    expect([...document.querySelectorAll(".event")].map((e) => e.outerHTML)).toEqual(allCards);
    expect($("make-my-team")).toBeNull();
    const status = document.querySelector('.team-header [role="status"]');
    expect(text(status)).toBe("Saved as your team.");
    expect(status.className).toBe("muted");
    expect($("nav-team").getAttribute("aria-current")).toBe("page");

    click($("nav-team"));
    expect(fetch.mock.calls.length).toBe(calls);
    expect(visible("view-home")).toBe(true);
    expect(header()).toBe("555");
  });

  it("marks My team current on another team's history only once it is saved", async () => {
    const routes = { ...ROUTES, "/api/team/555/history": { team: 555, seasons: [] } };
    await boot({ routes, storage: { "ftcScout.team": "25819" } });
    click(card("USMILIVE").querySelector('.team-link[data-team="555"]'));
    await flush();
    click($("opr-history-btn"));
    await flush();
    expect(visible("view-history")).toBe(true);
    expect($("nav-team").hasAttribute("aria-current")).toBe(false);
    expect($("nav-alliance").hasAttribute("aria-current")).toBe(false);
    click($("history-back"));
    click($("make-my-team"));
    click($("opr-history-btn"));
    await flush();
    expect($("nav-team").getAttribute("aria-current")).toBe("page");
  });

  it("doesn't mark My team current on a linked team's error view", async () => {
    const routes = { ...ROUTES, [`/api/team/111/summary${S}`]: fail(404, "Team 111 has no 2026–27 season.") };
    await boot({ routes, storage: { "ftcScout.team": "25819" } });
    click(card("USMIPAST").querySelector('.team-link[data-team="111"]'));
    await flush();
    expect(visible("view-error")).toBe(true);
    expect(visible("main-nav")).toBe(true);
    expect($("nav-team").hasAttribute("aria-current")).toBe(false);
    click($("nav-team"));
    await flush();
    expect(header()).toBe("25819");
    expect($("nav-team").getAttribute("aria-current")).toBe("page");
  });

  it("marks My team current only on the saved team's page", async () => {
    const fetch = await openTeam555();
    expect($("nav-team").hasAttribute("aria-current")).toBe(false);
    expect($("nav-alliance").hasAttribute("aria-current")).toBe(false);
    click($("nav-team"));
    await flush();
    expect(fetched(fetch).filter((u) => u === `/api/team/25819/summary${S}`)).toHaveLength(2);
    expect(header()).toBe("25819");
    expect($("nav-team").getAttribute("aria-current")).toBe("page");
    click($("change-team"));
    expect(visible("view-select")).toBe(true);
  });
});
