import { describe, test, expect } from "bun:test";
import { cachedListItems, rememberListView } from "../../src/ui/state/list-view-cache";
import type { MusicItemFull } from "../../domain/types";

// The cache keeps the items arrays by reference — nothing is copied — so a
// handful of stand-ins are enough to test what it holds and what it evicts.
const items = (...ids: number[]): MusicItemFull[] => ids.map((id) => ({ id }) as MusicItemFull);

describe("list view cache", () => {
  test("returns the items last remembered for an href", () => {
    const shown = items(1, 2);
    rememberListView("/?filter=to-listen", shown);
    expect(cachedListItems("/?filter=to-listen")).toBe(shown);
    expect(cachedListItems("/")).toBeUndefined();
  });

  test("a newer view replaces the items for the same href", () => {
    rememberListView("/?filter=all", items(1));
    const refreshed = items(1, 2);
    rememberListView("/?filter=all", refreshed);
    expect(cachedListItems("/?filter=all")).toBe(refreshed);
  });

  test("evicts the least recently shown view past four", () => {
    // Four fresh views fill the cache whatever it held before: each insert
    // evicts the oldest, and anything left over from other tests is older.
    rememberListView("/one", items(1));
    rememberListView("/two", items(2));
    rememberListView("/three", items(3));
    rememberListView("/four", items(4));
    // Showing /one again makes it the most recent, so /two is the one to go.
    rememberListView("/one", items(1));
    rememberListView("/five", items(5));
    expect(cachedListItems("/two")).toBeUndefined();
    expect(cachedListItems("/one")).toBeDefined();
    expect(cachedListItems("/three")).toBeDefined();
    expect(cachedListItems("/four")).toBeDefined();
    expect(cachedListItems("/five")).toBeDefined();
  });
});
