# Notes as an array (deferred)

Deferred — captured while designing roundup/list ingest
(`2026-12-08-roundup-list-ingest-design.md`). Do not implement yet.

## Problem

`music_items.notes` is one TEXT column, and several voices already compose into
it with " — " joins:

- the user's share-sheet note (`composeNotes`, `app/music-item-creator.ts`),
- the page provenance line (`formatPageSourceNote`),
- MusicBrainz notes enrichment (`composeEnrichedNotes`, `domain/link-sources.ts`).

Roundup ingest adds a fourth voice: the entry's prose description, per item.
One blob means editing one voice rewrites all; provenance is prose rather than
structure; the share sheet can't show or edit per-candidate notes; and notes
from different sources can't be told apart.

## Direction (when picked up)

- Notes become ordered entries:
  `{ text, kind: "user" | "extracted" | "enriched", source?: { displayName, url }, addedAt }`.
- Storage: a `music_item_notes` table (itemId, position, …) vs a JSON column —
  decide at implementation; migrations live in `drizzle/`.
- Rendering: joined on the release page, each entry editable/removable on its
  own; provenance renders from structure, not a parsed suffix.
- API: additive — keep the composed string on reads until clients move; writes
  accept entries.
- Migration: existing blobs stay one "user" entry; don't guess-split historical
  prose.

## Interim (the roundup PR)

The description is composed server-side per candidate into the single string,
in the settled order (description — user note — provenance). Notes-as-array
must not block that.

## Out of scope

- Per-candidate note editing in the share-sheet picker.
- Splitting existing composed blobs into voices.
