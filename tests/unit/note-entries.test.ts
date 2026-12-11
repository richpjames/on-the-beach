import { describe, expect, test } from "bun:test";
import {
  composeNoteEntries,
  enrichedNoteDraft,
  formatPageSourceNote,
  joinNoteEntries,
  pageSourceFor,
  renderNoteEntry,
} from "../../domain/note-entries";

// The notes-as-array semantics: three voices become ordered, typed entries,
// each with provenance as structure rather than a parsed suffix, and the
// composed string is always the join of the entries.

const URL = "https://pitchfork.com/story/best-of-2026/";
const TITLE = "The 30 Best Electronic Albums of 2026";

describe("composeNoteEntries", () => {
  test("orders the roundup voices — description, user note, then the page provenance", () => {
    const entries = composeNoteEntries({
      description: "A brilliant record.",
      userNote: "Shared by a friend",
      pageSource: { url: URL, displayName: TITLE },
    });

    expect(entries).toEqual([
      { kind: "extracted", text: "A brilliant record.", source: null },
      { kind: "user", text: "Shared by a friend", source: null },
      {
        kind: "extracted",
        text: "",
        source: { displayName: TITLE, url: URL },
      },
    ]);
  });

  test("drops empty voices and yields an empty list when nothing is there", () => {
    expect(composeNoteEntries({})).toEqual([]);
    expect(composeNoteEntries({ userNote: "   ", description: null, pageSource: null })).toEqual(
      [],
    );
  });

  test("carries the page provenance as structure, not a parsed suffix", () => {
    const [provenance] = composeNoteEntries({ pageSource: { url: URL, displayName: TITLE } });
    expect(provenance!.kind).toBe("extracted");
    expect(provenance!.text).toBe("");
    expect(provenance!.source).toEqual({ displayName: TITLE, url: URL });
  });

  test("a title-less page keeps its URL as the provenance", () => {
    const [provenance] = composeNoteEntries({ pageSource: { url: URL, displayName: null } });
    expect(provenance!.source).toEqual({ displayName: "", url: URL });
    expect(renderNoteEntry(provenance!)).toBe(`From ${URL}`);
  });

  test("the page source display name is the truncated title, matching the rendered line", () => {
    const long = `A very long title ${"x".repeat(200)}`;
    const source = pageSourceFor(URL, long);
    const line = formatPageSourceNote(URL, long);
    // "From {truncated} (url)" — the display name is the title between them.
    const truncated = line.slice("From ".length, line.lastIndexOf(` (${URL})`));
    expect(source.displayName).toBe(truncated);
    expect(source.displayName.endsWith("…")).toBe(true);
  });
});

describe("renderNoteEntry and joinNoteEntries", () => {
  test("an enriched entry re-attaches its provenance to the composed string", () => {
    const entry = enrichedNoteDraft("In Rainbows is Radiohead's seventh album.", "Wikipedia", "https://en.wikipedia.org/wiki/In_Rainbows");
    expect(renderNoteEntry(entry)).toBe(
      "In Rainbows is Radiohead's seventh album. — From Wikipedia (https://en.wikipedia.org/wiki/In_Rainbows)",
    );
  });

  test("the composed string is the join of the entries, blank-line separated", () => {
    const entries = composeNoteEntries({
      description: "A brilliant record.",
      userNote: "Shared by a friend",
      pageSource: { url: URL, displayName: TITLE },
    });
    expect(joinNoteEntries(entries)).toBe(
      `A brilliant record.\n\nShared by a friend\n\nFrom ${TITLE} (${URL})`,
    );
  });

  test("a bare user note is one entry and joins back to itself", () => {
    const entries = composeNoteEntries({ userNote: "love this one" });
    expect(entries).toEqual([{ kind: "user", text: "love this one", source: null }]);
    expect(joinNoteEntries(entries)).toBe("love this one");
  });

  test("joinNoteEntries returns null when there are no entries", () => {
    expect(joinNoteEntries([])).toBeNull();
  });

  test("an entry with both text and a source keeps its words ahead of the provenance", () => {
    const entry = {
      kind: "extracted",
      text: "A brilliant record.",
      source: { displayName: "Pitchfork", url: "https://pitchfork.com/x" },
    };
    expect(renderNoteEntry(entry)).toBe(
      "A brilliant record. — From Pitchfork (https://pitchfork.com/x)",
    );
  });

  test("a source-only entry renders just the provenance, with no stray separator", () => {
    const entry = {
      kind: "enriched",
      text: "",
      source: { displayName: "Wikipedia", url: "https://en.wikipedia.org/wiki/X" },
    };
    expect(renderNoteEntry(entry)).toBe("From Wikipedia (https://en.wikipedia.org/wiki/X)");
  });
});
