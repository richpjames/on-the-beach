import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import { Hono } from "hono";

import { db } from "../../adapters/db/index";
import { musicItems } from "../../adapters/db/schema";
import { musicItemRoutes } from "../../server/routes/music-items";
import { createMusicItemDirect, fetchFullItem } from "../../app/music-item-store";
import { fetchNoteEntries, insertNoteEntries } from "../../app/note-entry-store";

// The note-entry store's round-trip: entries are written alongside the composed
// string and read back ordered, and the update path replaces the set wholesale
// while recomputing `notes`.

// Freshly created items kick off background lookups; keep them off the network
// (and off other files' mocked fetch) the same way the other DB test files do.
const ENV_BEFORE = {
  OTB_DISABLE_EXTERNAL_LOOKUPS: process.env.OTB_DISABLE_EXTERNAL_LOOKUPS,
};
process.env.OTB_DISABLE_EXTERNAL_LOOKUPS = "1";

const createdIds: number[] = [];

function makeApp() {
  const app = new Hono();
  app.route("/api/music-items", musicItemRoutes);
  return app;
}

function patch(id: number, body: Record<string, unknown>) {
  return makeApp().request(`http://localhost/api/music-items/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  if (createdIds.length === 0) return;
  await db.delete(musicItems).where(inArray(musicItems.id, createdIds));
  createdIds.length = 0;
});

// Restore the env flag so it doesn't leak into whichever file runs next — bun
// runs the whole suite in one process, and file order isn't stable.
afterAll(() => {
  for (const [key, value] of Object.entries(ENV_BEFORE)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("note entries round-trip through the store", () => {
  test("a direct item's note is one user entry, with the composed string as its join", async () => {
    const { item } = await createMusicItemDirect({
      title: "Round Trip",
      artistName: "Notes Artist",
      notes: "love this one",
    });
    createdIds.push(item.id);

    expect(item.notes).toBe("love this one");
    expect(item.noteEntries).toEqual([
      {
        position: 0,
        kind: "user",
        text: "love this one",
        source: null,
        addedAt: expect.any(String),
      },
    ]);
  });

  test("insertNoteEntries assigns positions by array order and reads back ordered", async () => {
    const { item } = await createMusicItemDirect({ title: "No Notes", artistName: "Notes Artist" });
    createdIds.push(item.id);

    await insertNoteEntries(item.id, [
      { kind: "user", text: "first", source: null },
      {
        kind: "enriched",
        text: "second paragraph",
        source: { displayName: "Wikipedia", url: "https://en.wikipedia.org/wiki/X" },
      },
    ]);

    const entries = await fetchNoteEntries(item.id);
    expect(entries.map((e) => e.position)).toEqual([0, 1]);
    expect(entries.map((e) => e.text)).toEqual(["first", "second paragraph"]);
    expect(entries[1]!.source).toEqual({
      displayName: "Wikipedia",
      url: "https://en.wikipedia.org/wiki/X",
    });
  });

  test("fetchFullItem hydrates the entries for a freshly inserted item", async () => {
    const { item } = await createMusicItemDirect({
      title: "Hydrate",
      artistName: "Notes Artist",
      notes: "note",
    });
    createdIds.push(item.id);

    const fetched = await fetchFullItem(item.id);
    expect(fetched!.noteEntries).toHaveLength(1);
    expect(fetched!.noteEntries[0]!.text).toBe("note");
  });
});

describe("PATCH /api/music-items/:id — note entries", () => {
  test("noteEntries replace the set and recompute the composed string", async () => {
    const { item } = await createMusicItemDirect({
      title: "Update Path",
      artistName: "Notes Artist",
      notes: "original",
    });
    createdIds.push(item.id);

    const res = await patch(item.id, {
      noteEntries: [
        { kind: "user", text: "edited note", source: null },
        {
          kind: "extracted",
          text: "",
          source: { displayName: "Pitchfork", url: "https://pitchfork.com/x" },
        },
      ],
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.item.notes).toBe("edited note\n\nFrom Pitchfork (https://pitchfork.com/x)");
    expect(json.item.noteEntries).toHaveLength(2);
    expect(json.item.noteEntries[0]).toMatchObject({ kind: "user", text: "edited note" });
    expect(json.item.noteEntries[1]).toMatchObject({
      kind: "extracted",
      text: "",
      source: { displayName: "Pitchfork", url: "https://pitchfork.com/x" },
    });
  });

  test("a bare notes string becomes a single user entry, for legacy clients", async () => {
    const { item } = await createMusicItemDirect({
      title: "Legacy Path",
      artistName: "Notes Artist",
      notes: "before",
    });
    createdIds.push(item.id);

    const res = await patch(item.id, { notes: "after" });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.item.notes).toBe("after");
    expect(json.item.noteEntries).toEqual([
      {
        position: 0,
        kind: "user",
        text: "after",
        source: null,
        addedAt: expect.any(String),
      },
    ]);
  });

  test("malformed entries are dropped rather than stored", async () => {
    const { item } = await createMusicItemDirect({
      title: "Sanitize",
      artistName: "Notes Artist",
    });
    createdIds.push(item.id);

    const res = await patch(item.id, {
      noteEntries: [
        { kind: "user", text: "kept", source: null },
        { kind: "not-a-kind", text: "dropped", source: null },
        { kind: "user", text: "   ", source: null },
        null,
      ],
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.item.noteEntries).toHaveLength(1);
    expect(json.item.noteEntries[0]!.text).toBe("kept");
    expect(json.item.notes).toBe("kept");
  });

  test("a non-http(s) source URL is dropped rather than stored as a link", async () => {
    const { item } = await createMusicItemDirect({
      title: "Scheme Check",
      artistName: "Notes Artist",
    });
    createdIds.push(item.id);

    const res = await patch(item.id, {
      noteEntries: [
        {
          kind: "extracted",
          text: "",
          source: { displayName: "x", url: "javascript:alert(1)" },
        },
        {
          kind: "enriched",
          text: "A paragraph.",
          source: { displayName: "Wikipedia", url: "https://en.wikipedia.org/wiki/X" },
        },
      ],
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    // The javascript: source is dropped; only the http(s) enriched entry stays.
    expect(json.item.noteEntries).toHaveLength(1);
    expect(json.item.noteEntries[0]).toMatchObject({
      kind: "enriched",
      text: "A paragraph.",
      source: { displayName: "Wikipedia", url: "https://en.wikipedia.org/wiki/X" },
    });
  });
});
