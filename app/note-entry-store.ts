import { eq } from "drizzle-orm";
import { db } from "../adapters/db/index";
import { musicItemNotes } from "../adapters/db/schema";
import type { NoteEntry, NoteEntryDraft } from "../domain/note-entries";

// ---------------------------------------------------------------------------
// Note-entry storage — the reads and writes behind an item's structured notes.
//
// The entries live in `music_item_notes`, one row per voice, ordered by
// `position`. Writes accept drafts (no order or timestamp); `position` is the
// array index and `addedAt` the write time. `music_items.notes` stays as the
// composed string the callers write alongside, so this module never touches it.
//
// Every write accepts the executor to run against, defaulting to the shared
// database — so a caller that keeps the composed string and the entries in one
// transaction can hand in the transaction instead.
// ---------------------------------------------------------------------------

/** The slice of the database the writes need — `db` and a transaction both satisfy it. */
type NoteExecutor = Pick<typeof db, "insert" | "select" | "delete">;

function rowValues(itemId: number, entry: NoteEntryDraft, position: number) {
  return {
    musicItemId: itemId,
    position,
    kind: entry.kind,
    text: entry.text,
    // A source with an empty display name (a title-less page) is still a
    // source; the URL is the part that never goes missing, so it is the
    // presence signal on read.
    sourceDisplayName: entry.source?.displayName || null,
    sourceUrl: entry.source?.url || null,
  };
}

function entryFromRow(row: (typeof musicItemNotes)["$inferSelect"]): NoteEntry {
  return {
    position: row.position,
    kind: row.kind as NoteEntry["kind"],
    text: row.text,
    source: row.sourceUrl ? { displayName: row.sourceDisplayName ?? "", url: row.sourceUrl } : null,
    addedAt: row.addedAt.toISOString(),
  };
}

/** Append a set of entries to an item, positions assigned by array order. */
export async function insertNoteEntries(
  itemId: number,
  entries: NoteEntryDraft[],
  executor: NoteExecutor = db,
): Promise<void> {
  if (entries.length === 0) return;
  await executor
    .insert(musicItemNotes)
    .values(entries.map((entry, position) => rowValues(itemId, entry, position)));
}

/** Replace an item's entries wholesale — the update path's write. */
export async function replaceNoteEntries(
  itemId: number,
  entries: NoteEntryDraft[],
  executor: NoteExecutor = db,
): Promise<void> {
  await executor.delete(musicItemNotes).where(eq(musicItemNotes.musicItemId, itemId));
  await insertNoteEntries(itemId, entries, executor);
}

/**
 * Append a single entry after whatever is stored, without touching the
 * positions or timestamps of the entries already there — the notes-enrichment
 * write appends one `enriched` entry to a settled item.
 */
export async function appendNoteEntry(
  itemId: number,
  entry: NoteEntryDraft,
  executor: NoteExecutor = db,
): Promise<void> {
  const existing = await executor
    .select({ position: musicItemNotes.position })
    .from(musicItemNotes)
    .where(eq(musicItemNotes.musicItemId, itemId));
  const nextPosition = existing.reduce((max, row) => Math.max(max, row.position), -1) + 1;
  await executor.insert(musicItemNotes).values(rowValues(itemId, entry, nextPosition));
}

/** Read an item's entries back, ordered, as the `NoteEntry` shape the API serves. */
export async function fetchNoteEntries(itemId: number): Promise<NoteEntry[]> {
  const rows = await db
    .select()
    .from(musicItemNotes)
    .where(eq(musicItemNotes.musicItemId, itemId))
    .orderBy(musicItemNotes.position);

  return rows.map(entryFromRow);
}
