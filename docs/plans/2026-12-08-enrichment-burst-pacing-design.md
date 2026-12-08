# Pacing background enrichment bursts (deferred)

Deferred — captured while designing roundup/list ingest
(`2026-12-08-roundup-list-ingest-design.md`). Do not implement yet.

## Problem

Picking N releases off a roundup creates N items at once. Each fires
`enrichSecondaryLinkInBackground`, `enrichNotesInBackground`,
`queueSuggestionPrefetch`, and (via ingest) `scheduleAppleMusicBackfill` — all
fire-and-forget, none paced.

MusicBrainz is already paced by its adapter's shared queue
(`adapters/musicbrainz/index.ts`), but catalogue searches (iTunes / Spotify /
Qobuz), the YouTube fallback, and the artwork/label page scrapes are not: a
30-item burst risks throttling and wasted duplicate work — the Apple backfill
and the secondary lookup can both search Apple for the same fresh item
(`getExisting` makes it idempotent, but racy).

The ask: "some flutter so they don't all land at once" — deferred to a later PR.

## Direction (when picked up)

- One in-process paced queue for background enrichment: a concurrency cap
  (e.g. 3–4) plus small random jitter between dispatches. Reuse the MB
  adapter's queue pattern (tail-chained promises, minimum gap, failures don't
  wedge the tail).
- Consider folding `scheduleAppleMusicBackfill` into the secondary lookup when
  the active service is Apple — they overlap today.
- Pacing is dispatch-side, not retry-side: no retries, sleeps or looser
  timeouts masking failures (AGENTS.md).

## Interim (the roundup PR)

Fire-and-forget stays. Store links captured from the page mean most items need
no search at all, so the burst is smaller than it looks.

## Out of scope

- Making provider links exist before the share sheet's Add completes.
- A DB-backed work queue (artist-watch style) — only if in-process proves
  insufficient.
