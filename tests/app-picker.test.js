// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  $, CONFIG, S, blur, boot, deferred, fail, fetched, flush, key, sleep, teamRoutes, text, type, visible,
} from "./dom.js";

const SEARCH = (q) => `/api/teams/search?q=${encodeURIComponent(q)}`;
const TEAMS = [
  { number: 25819, name: "Bio <Buzz>", city: "Detroit", stateProv: "MI", country: "USA" },
  { number: 25820, name: "", city: null, stateProv: null, country: null },
  { number: 2581, name: "Gears", country: "Canada" },
];

const input = () => $("team-input");
const list = () => document.querySelector(".team-picker-list");
const options = () => [...list().children];
const active = () => options().findIndex((li) => li.getAttribute("aria-selected") === "true");

// Types `q` and waits out the 200 ms debounce and the response.
async function search(q) {
  type(input(), q);
  await sleep(220);
  await flush();
}

const start = (routes = {}) => boot({ routes: { "/api/config": CONFIG, [SEARCH("258")]: { teams: TEAMS }, ...routes } });

describe("attachTeamPicker", () => {
  it("makes the input a combobox", async () => {
    await start();
    const el = input();
    expect(el.parentElement.className).toBe("team-picker");
    expect(el.getAttribute("role")).toBe("combobox");
    expect(el.getAttribute("aria-controls")).toBe(list().id);
    expect(el.getAttribute("aria-expanded")).toBe("false");
    expect(el.getAttribute("autocomplete")).toBe("off");
    expect(list().hidden).toBe(true);
  });

  it("searches after typing and lists the teams", async () => {
    const fetch = await start();
    await search("258");
    expect(fetched(fetch).at(-1)).toBe(SEARCH("258"));
    expect(list().hidden).toBe(false);
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(options().map(text)).toEqual(["25819 – Bio <Buzz> (Detroit, MI, USA)", "25820", "2581 – Gears (Canada)"]);
    expect(options()[0].getAttribute("role")).toBe("option");
  });

  it("doesn't search for fewer than 2 characters and closes the list", async () => {
    const fetch = await start();
    await search("258");
    await search("2");
    expect(list().hidden).toBe(true);
    expect(fetched(fetch).filter((u) => u.startsWith("/api/teams"))).toHaveLength(1);
  });

  it("moves through the list with ArrowDown and ArrowUp, wrapping", async () => {
    await start();
    await search("258");
    key(input(), "ArrowDown");
    expect(active()).toBe(0);
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0].id);
    expect(options()[0].classList.contains("active")).toBe(true);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    key(input(), "ArrowDown");
    key(input(), "ArrowDown");
    key(input(), "ArrowDown");
    expect(active()).toBe(0);
    key(input(), "ArrowUp");
    expect(active()).toBe(2);
    key(input(), "ArrowUp");
    expect(active()).toBe(1);
    expect(key(input(), "a").defaultPrevented).toBe(false);
  });

  it("Enter with nothing active leaves the list open and the form free to submit", async () => {
    await start();
    await search("258");
    const e = key(input(), "Enter");
    expect(e.defaultPrevented).toBe(false);
    expect(list().hidden).toBe(false);
  });

  it("Enter selects the active team and submits the form", async () => {
    const fetch = await start({ [`/api/team/25820${S}`]: {}, ...teamRoutes(25820, []) });
    await search("258");
    key(input(), "ArrowDown");
    key(input(), "ArrowDown");
    expect(key(input(), "Enter").defaultPrevented).toBe(true);
    expect(input().value).toBe("25820");
    expect(list().hidden).toBe(true);
    await flush();
    expect(fetched(fetch)).toContain(`/api/team/25820${S}`);
    expect(visible("view-home")).toBe(true);
  });

  it("Escape closes the list, and keys do nothing while it is closed", async () => {
    await start();
    await search("258");
    expect(key(input(), "Escape").defaultPrevented).toBe(true);
    expect(list().hidden).toBe(true);
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
    expect(key(input(), "ArrowDown").defaultPrevented).toBe(false);
  });

  it("mousedown on an option selects it; elsewhere in the list it does nothing", async () => {
    await start({ [`/api/team/2581${S}`]: fail(404, "Team 2581 not found.") });
    await search("258");
    const miss = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    list().dispatchEvent(miss);
    expect(miss.defaultPrevented).toBe(false);
    expect(list().hidden).toBe(false);
    const e = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    options()[2].querySelector("span").dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(input().value).toBe("2581");
    await flush();
    expect(text($("select-error"))).toBe("Team 2581 not found.");
  });

  it("closes on blur and on submit", async () => {
    await start();
    await search("258");
    blur(input());
    expect(list().hidden).toBe(true);
    await search("258");
    input().value = "abc";
    $("team-form").dispatchEvent(new Event("submit", { cancelable: true }));
    expect(list().hidden).toBe(true);
  });

  it("closes on an empty result and on a failed search", async () => {
    await start({ [SEARCH("zz")]: { teams: [] }, [SEARCH("yy")]: {}, [SEARCH("xx")]: fail(503, "Team list not ready.") });
    await search("258");
    await search("zz");
    expect(list().hidden).toBe(true);
    await search("258");
    await search("yy");
    expect(list().hidden).toBe(true);
    await search("258");
    await search("xx");
    expect(list().hidden).toBe(true);
    expect(options()).toEqual([]);
  });

  it("drops a late result or failure from an older search", async () => {
    const late = deferred(), lateFail = deferred();
    await start({ [SEARCH("25")]: late.promise, [SEARCH("99")]: lateFail.promise, [SEARCH("2581")]: { teams: [TEAMS[2]] } });
    await search("25");
    await search("2581");
    late.resolve({ teams: TEAMS });
    await flush();
    expect(options().map(text)).toEqual(["2581 – Gears (Canada)"]);
    await search("99");
    await search("2581");
    lateFail.resolve(fail(500, "late"));
    await flush();
    expect(list().hidden).toBe(false);
  });

  it("cancels a pending search on blur", async () => {
    const fetch = await start();
    type(input(), "258");
    blur(input());
    await sleep(220);
    expect(fetched(fetch).filter((u) => u.startsWith("/api/teams"))).toHaveLength(0);
  });
});
