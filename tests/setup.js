// Shared Vitest setup: in-memory Cache API, a fetch that fails on any unstubbed upstream call,
// and a clean team-list cache before each test.

import { afterEach, beforeEach, expect, vi } from "vitest";
import { resetTeamLists } from "../src/teams.js";

export class FakeCache {
  constructor() {
    this.store = new Map(); // url → stored Response
    this.puts = []; // [Request, Response] pairs as written, for inspection
  }

  async match(request) {
    return this.store.get(request.url)?.clone();
  }

  async put(request, response) {
    this.puts.push([request, response.clone()]);
    this.store.set(request.url, response);
  }
}

let unstubbed;

beforeEach(() => {
  resetTeamLists();
  unstubbed = [];
  vi.stubGlobal("caches", { default: new FakeCache() });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    unstubbed.push(String(url));
    throw new Error(`unstubbed upstream call: ${url}`);
  }));
});

afterEach(() => {
  expect(unstubbed, "unstubbed upstream calls").toEqual([]);
});
