import { describe, test, expect } from "bun:test";
import {
  ITEM_TYPE_DEFINITIONS,
  VARIOUS_ARTISTS_NAME,
  isVariousArtistsName,
  structuralItemType,
} from "../../domain/item-types";
import type { ItemType } from "../../domain/types";

describe("ITEM_TYPE_DEFINITIONS", () => {
  test("defines every type in the vocabulary, mix included", () => {
    const types: ItemType[] = ["album", "ep", "single", "track", "mix", "compilation"];
    for (const type of types) {
      expect(ITEM_TYPE_DEFINITIONS[type]).toBeTruthy();
    }
    expect(ITEM_TYPE_DEFINITIONS.mix).toContain("DJ mix");
    expect(ITEM_TYPE_DEFINITIONS.compilation).toContain("various-artists");
  });
});

describe("isVariousArtistsName", () => {
  test("matches the canonical credit case- and whitespace-insensitively", () => {
    expect(isVariousArtistsName(VARIOUS_ARTISTS_NAME)).toBe(true);
    expect(isVariousArtistsName("  various artists ")).toBe(true);
    expect(isVariousArtistsName("VARIOUS ARTISTS")).toBe(true);
    expect(isVariousArtistsName("Various Artist")).toBe(false);
    expect(isVariousArtistsName("VA")).toBe(false);
  });
});

describe("structuralItemType — cues only, no mix-series keyword list", () => {
  test("a Various Artists credit is a compilation", () => {
    expect(
      structuralItemType({ artist: "Various Artists", title: "Mzansi Bass Curated by Shannen SP" }),
    ).toBe("compilation");
  });

  test("an explicit EP in the title is an ep", () => {
    expect(structuralItemType({ artist: "The Field", title: "Now You Exist EP" })).toBe("ep");
    expect(structuralItemType({ title: "Something E.P." })).toBe("ep");
    expect(structuralItemType({ title: "The EP" })).toBe("ep");
  });

  test("the entry's own prose calling it a mix/show/episode makes it a mix", () => {
    // DJ-Kicks is caught because the prose calls it a mix — not because the
    // series is on a list.
    expect(
      structuralItemType({
        artist: "Djrum",
        title: "DJ-Kicks",
        text: "His double-disc DJ-Kicks mix is a mind-bending cross-section.",
      }),
    ).toBe("mix");
    expect(
      structuralItemType({
        artist: "Traumprinz",
        title: "Life",
        text: "Originally appearing as a continuous, 86-minute mix on SoundCloud.",
      }),
    ).toBe("mix");
    expect(structuralItemType({ title: "Radio Show", text: "episode 42" })).toBe("mix");
  });

  test("a series name alone is not a cue — everything else is an album", () => {
    expect(structuralItemType({ artist: "Djrum", title: "DJ-Kicks", text: "A new record." })).toBe(
      "album",
    );
    expect(structuralItemType({ artist: "Four Tet", title: "ʅ͡(̸̢)̸͚" })).toBe("album");
    expect(structuralItemType({})).toBe("album");
  });

  test("the VA credit wins over an EP title, and cues are scoped to the entry", () => {
    expect(structuralItemType({ artist: "Various Artists", title: "Hits EP" })).toBe("compilation");
    // "mix" appearing as part of another word is not a cue.
    expect(structuralItemType({ title: "Remixes", text: "A remix album." })).toBe("album");
  });
});
