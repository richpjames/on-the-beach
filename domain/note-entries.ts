// ---------------------------------------------------------------------------
// Note entries — the structured form of an item's notes.
//
// `music_items.notes` used to be one TEXT blob into which several voices were
// composed with " — " joins: the user's share-sheet note, the page provenance
// line, and the MusicBrainz notes enrichment — joined later by the roundup
// entry's prose. One blob meant editing one voice rewrote them all, provenance
// was prose rather than structure, and the voices couldn't be told apart.
//
// Notes are now an ordered list of entries, one per voice, each edited and
// removed on its own, with provenance carried as structure (`source`) rather
// than a parsed suffix. The composed string survives only as a denormalized
// convenience for clients that still read `music_items.notes`; it is always
// the join of the entries, never a source of truth on its own.
// ---------------------------------------------------------------------------

export type NoteEntryKind = "user" | "extracted" | "enriched";

export interface NoteEntrySource {
  /** The site or page the text came from, as a person would name it. */
  displayName: string;
  url: string;
}

export interface NoteEntry {
  /** Where the entry sits in the item's notes — 0 is first. */
  position: number;
  kind: NoteEntryKind;
  /** The entry's own words. Empty for a bare provenance line — see `source`. */
  text: string;
  source: NoteEntrySource | null;
  addedAt: string;
}

/** A note entry before it has an order or a timestamp — what the write side produces. */
export interface NoteEntryDraft {
  kind: NoteEntryKind;
  text: string;
  source: NoteEntrySource | null;
}

const MAX_SOURCE_NOTE_TITLE_CHARS = 120;

function collapseTitle(pageTitle?: string): string {
  return pageTitle?.replace(/\s+/g, " ").trim() ?? "";
}

function truncateTitle(title: string): string {
  return title.length > MAX_SOURCE_NOTE_TITLE_CHARS
    ? `${title.slice(0, MAX_SOURCE_NOTE_TITLE_CHARS - 1).trimEnd()}…`
    : title;
}

/**
 * The provenance line stamped on items pulled off a page listing several
 * releases. A single item's title says nothing about the round-up, chart, or
 * label page it came from, so record the page itself: its title when the
 * scrape found one, and the URL either way.
 */
export function formatPageSourceNote(url: string, pageTitle?: string): string {
  const title = collapseTitle(pageTitle);
  if (!title) return `From ${url}`;
  return `From ${truncateTitle(title)} (${url})`;
}

/**
 * The structured source of a page-provenance entry — the display name and URL
 * the release page renders as a link rather than parsing off a "From X (url)"
 * suffix. `displayName` is the (truncated) page title, or empty when the scrape
 * found none; the URL carries the rest.
 */
export function pageSourceFor(url: string, pageTitle?: string): NoteEntrySource {
  const title = collapseTitle(pageTitle);
  return { displayName: title ? truncateTitle(title) : "", url };
}

/**
 * Render one entry as the prose it contributes to the composed string. An
 * enriched entry re-attaches its provenance ("— From X (url)") so the legacy
 * string reads as before; a bare provenance entry (extracted, with a source and
 * no text) renders "From X (url)" from its source. A user entry's own words
 * always win — its text is returned as-is even if it somehow carries a source.
 */
export function renderNoteEntry(entry: NoteEntry | NoteEntryDraft): string {
  if (entry.source) {
    const name = entry.source.displayName;
    const url = entry.source.url;
    if (entry.kind === "enriched") {
      return `${entry.text} — From ${name} (${url})`;
    }
    if (entry.kind === "extracted") {
      return name ? `From ${name} (${url})` : `From ${url}`;
    }
  }
  return entry.text;
}

/**
 * The composed string for a set of entries — the value `music_items.notes`
 * holds. Entries are joined verbatim with a blank line between them (prose
 * paragraphs keep their own spacing). Returns null when nothing is there.
 */
export function joinNoteEntries(entries: Array<NoteEntry | NoteEntryDraft>): string | null {
  const parts = entries.map(renderNoteEntry).filter((part) => Boolean(part.trim()));
  return parts.length ? parts.join("\n\n") : null;
}

/**
 * Compose the voices of a freshly created item into ordered entries, in the
 * settled order: the roundup entry's prose first, then the user's own note,
 * then the page's provenance line — last, so the writing reads before the
 * bookkeeping. Empty voices are dropped; the result may be empty.
 */
export function composeNoteEntries(input: {
  /** The user's share-sheet note. */
  userNote?: string | null;
  /** The page a release was lifted off, when it named several. */
  pageSource?: { url: string; displayName: string | null } | null;
  /** The roundup entry's editorial prose. */
  description?: string | null;
}): NoteEntryDraft[] {
  const entries: NoteEntryDraft[] = [];

  if (input.description?.trim()) {
    entries.push({ kind: "extracted", text: input.description.trim(), source: null });
  }
  if (input.userNote?.trim()) {
    entries.push({ kind: "user", text: input.userNote.trim(), source: null });
  }
  if (input.pageSource) {
    entries.push({
      kind: "extracted",
      text: "",
      source: pageSourceFor(input.pageSource.url, input.pageSource.displayName ?? undefined),
    });
  }

  return entries;
}

/**
 * The entry a MusicBrainz notes-enrichment paragraph produces: the paragraph
 * itself, with its source carried as structure. `renderNoteEntry` re-attaches
 * the " — From X (url)" line so the composed string reads as before.
 */
export function enrichedNoteDraft(
  paragraph: string,
  displayName: string,
  url: string,
): NoteEntryDraft {
  return { kind: "enriched", text: paragraph, source: { displayName, url } };
}
