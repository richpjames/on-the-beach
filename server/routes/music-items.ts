import { Hono } from "hono";
import { eq, and, inArray, isNotNull, isNull, sql, desc, asc } from "drizzle-orm";
import { db } from "../../adapters/db/index";
import {
  musicItems,
  artists,
  musicItemStacks,
  stacks,
  musicItemOrder,
  musicLinks,
  sources,
  itemSuggestions,
} from "../../adapters/db/schema";
import { isValidUrl, normalize } from "../../domain/text";
import { isValidStoredRating, roundStoredRating } from "../../domain/rating";
import { applyOrder, buildContextKey } from "../../domain/music-list-context";
import { joinNoteEntries } from "../../domain/note-entries";
import { replaceNoteEntries } from "../../app/note-entry-store";
import {
  AmbiguousLinkSelectionError,
  fullItemSelect,
  fetchFullItem,
  getOrCreateArtist,
  createMusicItemFromUrl,
  createMusicItemDirect,
} from "../../app/music-item-creator";
// Imported from the store, not the creator re-export, for the same
// mock-isolation reason that module's header describes.
import { DuplicateItemSelectionError } from "../../app/music-item-store";
import { hydrateItemStacks } from "../../domain/hydrate-item-stacks";
import { scrapeAddedLink } from "../../app/added-link-scrape";
import { collectDescendantStackIds } from "../../app/queries/stack-tree";
import { fetchReleaseGroupIdForRelease } from "../../adapters/musicbrainz/index";
import { saveArtwork, saveLabel } from "../../app/secondary-link-enrichment";
import { UnsupportedMusicLinkError } from "../../app/scrape";
import { ensureSuggestionsForItemNow, findPendingSuggestionsForItem } from "../../app/suggestions";
import { scheduleAppleMusicBackfill } from "../../app/apple-music-backfill";
import { MAX_PAGE_TITLE_CHARS } from "./ingest";
import {
  NO_SOURCE_CAPABILITIES,
  type CreateMusicItemInput,
  type UpdateMusicItemInput,
  type ListenStatus,
  type PurchaseIntent,
  type ItemType,
  type MusicItemFull,
  type NoteEntryDraft,
  type NoteEntrySource,
} from "../../domain/types";

export const musicItemRoutes = new Hono();
const LOCAL_UPLOADS_PATTERN = /^\/uploads\/[A-Za-z0-9._-]+$/;
type MusicItemUpdateSet = Record<string, unknown>;

const DIRECT_UPDATE_FIELDS: ReadonlyArray<
  | "itemType"
  | "purchaseIntent"
  | "priceCents"
  | "currency"
  | "label"
  | "year"
  | "country"
  | "genre"
  | "catalogueNumber"
  | "musicbrainzReleaseId"
  | "musicbrainzArtistId"
> = [
  "itemType",
  "purchaseIntent",
  "priceCents",
  "currency",
  "label",
  "year",
  "country",
  "genre",
  "catalogueNumber",
  "musicbrainzArtistId",
];

function isValidArtworkUrl(value: string): boolean {
  return isValidUrl(value) || LOCAL_UPLOADS_PATTERN.test(value);
}

function applyTitleUpdate(setFields: MusicItemUpdateSet, input: UpdateMusicItemInput): void {
  if (input.title === undefined) {
    return;
  }

  setFields.title = input.title;
  setFields.normalizedTitle = normalize(input.title);
}

function applyListenStatusUpdate(setFields: MusicItemUpdateSet, input: UpdateMusicItemInput): void {
  if (input.listenStatus === undefined) {
    return;
  }

  setFields.listenStatus = input.listenStatus;
  if (input.listenStatus === "listened" || (input.listenStatus as string) === "done") {
    setFields.listenedAt = new Date();
  }
}

function applyDirectUpdateFields(setFields: MusicItemUpdateSet, input: UpdateMusicItemInput): void {
  for (const field of DIRECT_UPDATE_FIELDS) {
    const value = input[field];
    if (value !== undefined) {
      setFields[field] = value;
    }
  }
}

const NOTE_ENTRY_KINDS = new Set(["user", "extracted", "enriched"]);

/**
 * The note entries a client is allowed to store: only `kind`, `text` and
 * `source` survive; position and `addedAt` are the server's to assign. Empty
 * or malformed entries are dropped rather than rejected — a note that reads as
 * nothing stores nothing.
 */
function sanitizeNoteEntries(raw: NoteEntryDraft[] | null | undefined): NoteEntryDraft[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): NoteEntryDraft[] => {
    if (!entry || typeof entry !== "object" || !NOTE_ENTRY_KINDS.has(entry.kind)) return [];
    const text = typeof entry.text === "string" ? entry.text.trim() : "";
    let source: NoteEntrySource | null = null;
    if (entry.source && typeof entry.source === "object") {
      const displayName =
        typeof entry.source.displayName === "string" ? entry.source.displayName.trim() : "";
      const url = typeof entry.source.url === "string" ? entry.source.url.trim() : "";
      // The source URL is rendered as a link, so it must be an http(s) URL —
      // a `javascript:` or other scheme is dropped rather than stored.
      if ((displayName || url) && isValidUrl(url)) source = { displayName, url };
    }
    // A bare provenance line is empty text with a source — keep it. Anything
    // with neither a word nor a source stores nothing.
    if (!text && !source) return [];
    return [{ kind: entry.kind, text, source }];
  });
}

/**
 * The notes update: `noteEntries` replaces the set wholesale; a bare `notes`
 * string is the legacy single-blob form and becomes one `user` entry. Returns
 * the entries to store, or null when the request sent neither.
 */
function applyNotesUpdate(
  setFields: MusicItemUpdateSet,
  input: UpdateMusicItemInput,
): NoteEntryDraft[] | null {
  if (input.noteEntries !== undefined) {
    const entries = sanitizeNoteEntries(input.noteEntries);
    setFields.notes = joinNoteEntries(entries);
    return entries;
  }
  if (input.notes !== undefined) {
    const trimmed = input.notes?.trim();
    const entries: NoteEntryDraft[] = trimmed
      ? [{ kind: "user", text: trimmed, source: null }]
      : [];
    setFields.notes = joinNoteEntries(entries);
    return entries;
  }
  return null;
}

/**
 * Ratings travel as the stored out-of-100 value (see domain/rating.ts):
 * null clears, anything else must be a finite 0–100 number and is rounded to
 * the two decimals the scale keeps.
 */
function applyRatingUpdate(setFields: MusicItemUpdateSet, input: UpdateMusicItemInput): boolean {
  if (input.rating === undefined) {
    return true;
  }

  if (!isValidStoredRating(input.rating)) {
    return false;
  }

  setFields.rating = input.rating === null ? null : roundStoredRating(input.rating);
  return true;
}

function applyArtworkUpdate(setFields: MusicItemUpdateSet, input: UpdateMusicItemInput): boolean {
  if (input.artworkUrl === undefined) {
    return true;
  }

  if (input.artworkUrl !== null && !isValidArtworkUrl(input.artworkUrl)) {
    return false;
  }

  setFields.artworkUrl = input.artworkUrl;
  return true;
}

async function applyArtistUpdate(
  setFields: MusicItemUpdateSet,
  input: UpdateMusicItemInput,
): Promise<void> {
  if (input.artistName === undefined) {
    return;
  }

  if (input.artistName) {
    setFields.artistId = await getOrCreateArtist(input.artistName);
    return;
  }

  setFields.artistId = null;
}

/**
 * The streaming-service catalogue search keys off nothing but the item's title
 * and artist, so correcting either invalidates an earlier miss: clear the
 * attempt marker (`lookupAttemptedAt`) so the next release-page view re-queries
 * under the new name instead of short-circuiting on "already attempted".
 *
 * Only a real change resets it — re-saving the edit form with the same title
 * must not re-open the search. An item that already carries a link on the
 * active service is unaffected either way: the lookup returns that existing
 * link before it ever consults the marker.
 */
async function applyLookupMarkerReset(id: number, setFields: MusicItemUpdateSet): Promise<void> {
  const titleChanging = setFields.title !== undefined;
  const artistChanging = setFields.artistId !== undefined;
  if (!titleChanging && !artistChanging) {
    return;
  }

  const rows = await db
    .select({ title: musicItems.title, artistId: musicItems.artistId })
    .from(musicItems)
    .where(eq(musicItems.id, id))
    .limit(1);

  const current = rows[0];
  if (!current) {
    return;
  }

  const renamed = titleChanging && setFields.title !== current.title;
  const reattributed = artistChanging && setFields.artistId !== current.artistId;

  if (renamed || reattributed) {
    setFields.lookupAttemptedAt = null;
  }
}

/**
 * A hand-corrected catalogue match — the fix for a resolver false-ID. Any of
 * the four id fields being present (null included; null clears) means the
 * match was corrected by hand, which outranks whatever the resolver
 * concluded: ids remaining → `matched`, stamped now as the strongest
 * verification there is; all four cleared → back to never-attempted, so a
 * future sweep can try again. Setting a MusicBrainz release id also derives
 * its release-group — overwriting a stale one from the match being corrected
 * — so work-key duplicate matching keeps working on hand-corrected rows.
 * Best-effort: a failed lookup leaves the group as stored, never the whole
 * edit.
 *
 * Returns an error message for a malformed id, or null when the update is
 * fine (including when nothing resolution-shaped was sent at all).
 */
const RESOLUTION_ID_FIELDS = [
  "musicbrainzReleaseId",
  "musicbrainzReleaseGroupId",
  "discogsReleaseId",
  "discogsMasterId",
] as const;

type ResolutionIdField = (typeof RESOLUTION_ID_FIELDS)[number];

async function applyResolutionUpdate(
  id: number,
  setFields: MusicItemUpdateSet,
  input: UpdateMusicItemInput,
): Promise<string | null> {
  const sent = RESOLUTION_ID_FIELDS.filter((field) => input[field] !== undefined);
  if (sent.length === 0) return null;

  const picked: Partial<Record<ResolutionIdField, string | number | null>> = {};
  for (const field of sent) {
    const value = input[field];
    if (value === null) {
      picked[field] = null;
      setFields[field] = null;
      continue;
    }
    if (field === "discogsReleaseId" || field === "discogsMasterId") {
      const numeric = typeof value === "number" ? value : Number(value);
      if (!Number.isInteger(numeric) || numeric <= 0) {
        return `${field} must be a whole number or null`;
      }
      picked[field] = numeric;
    } else {
      if (typeof value !== "string" || !value.trim()) {
        return `${field} must be an id or null`;
      }
      picked[field] = value.trim();
    }
    setFields[field] = picked[field];
  }

  // The verdict is judged on the merged row, not just what was sent: a
  // correction can set one id while others stay stored.
  const rows = await db
    .select({
      musicbrainzReleaseId: musicItems.musicbrainzReleaseId,
      musicbrainzReleaseGroupId: musicItems.musicbrainzReleaseGroupId,
      discogsReleaseId: musicItems.discogsReleaseId,
      discogsMasterId: musicItems.discogsMasterId,
    })
    .from(musicItems)
    .where(eq(musicItems.id, id))
    .limit(1);
  const current = rows[0];
  if (!current) return null; // the fetch below answers 404

  const merged = { ...current, ...picked };
  const anyId =
    merged.musicbrainzReleaseId ||
    merged.musicbrainzReleaseGroupId ||
    merged.discogsReleaseId ||
    merged.discogsMasterId;
  setFields.resolutionStatus = anyId ? "matched" : null;
  setFields.resolutionAttemptedAt = anyId ? new Date() : null;

  if (
    typeof picked.musicbrainzReleaseId === "string" &&
    process.env.OTB_DISABLE_EXTERNAL_LOOKUPS !== "1"
  ) {
    try {
      // Derive on every hand-set release id, overwriting a stale group from
      // the match being corrected — the old group belongs to the wrong record.
      const groupId = await fetchReleaseGroupIdForRelease(picked.musicbrainzReleaseId);
      if (groupId) setFields.musicbrainzReleaseGroupId = groupId;
    } catch {
      // Best-effort, as promised — the release id is stored either way.
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// GET / — list music items
// ---------------------------------------------------------------------------

musicItemRoutes.get("/", async (c) => {
  const { listenStatus, purchaseIntent, search, sort, sortDirection, stackId, hasReminder } =
    c.req.query();
  const parsedStackId = stackId ? Number(stackId) : null;
  if (parsedStackId !== null && (!Number.isInteger(parsedStackId) || parsedStackId <= 0)) {
    return c.json({ error: "Invalid stack ID" }, 400);
  }

  const validSorts = [
    "date-added",
    "date-listened",
    "artist-name",
    "release-name",
    "star-rating",
  ] as const;
  type ValidSort = (typeof validSorts)[number];
  const requestedSort: ValidSort = validSorts.includes(sort as ValidSort)
    ? (sort as ValidSort)
    : "date-added";
  if (sort && !validSorts.includes(sort as ValidSort)) {
    return c.json({ error: "Invalid sort" }, 400);
  }

  const dir = sortDirection === "asc" ? "asc" : "desc";

  // Start building conditions
  const conditions = [];

  if (hasReminder === "true") {
    conditions.push(isNotNull(musicItems.remindAt));
  } else if (listenStatus) {
    const statuses = listenStatus.split(",") as ListenStatus[];
    // Scheduled items (remind_at IS NOT NULL) belong to the "Scheduled" filter
    // only — exclude them from listen-status buckets so a scheduled item never
    // shows up under "To Listen"/"Listened" with a misleading label.
    conditions.push(and(inArray(musicItems.listenStatus, statuses), isNull(musicItems.remindAt))!);
  }

  if (purchaseIntent) {
    const intents = purchaseIntent.split(",") as PurchaseIntent[];
    conditions.push(inArray(musicItems.purchaseIntent, intents));
  }

  if (search) {
    const term = `%${normalize(search)}%`;
    conditions.push(
      sql`(
        ${musicItems.normalizedTitle} LIKE ${term}
        OR ${artists.normalizedName} LIKE ${term}
        OR EXISTS (
          SELECT 1
          FROM ${musicItemStacks}
          INNER JOIN ${stacks} ON ${stacks.id} = ${musicItemStacks.stackId}
          WHERE ${musicItemStacks.musicItemId} = ${musicItems.id}
            AND LOWER(${stacks.name}) LIKE ${term}
        )
      )`,
    );
  }

  if (parsedStackId !== null) {
    const stackIds = await collectDescendantStackIds(parsedStackId);
    const memberships = await db
      .select({ musicItemId: musicItemStacks.musicItemId })
      .from(musicItemStacks)
      .where(inArray(musicItemStacks.stackId, stackIds));
    const itemIds = [...new Set(memberships.map((membership) => membership.musicItemId))];

    if (itemIds.length === 0) {
      return c.json({ items: [], total: 0 });
    }

    conditions.push(inArray(musicItems.id, itemIds));
  }

  let query = fullItemSelect().$dynamic();

  if (conditions.length > 0) {
    query = query.where(and(...conditions));
  }

  if (requestedSort === "artist-name") {
    query = query.orderBy(
      sql`CASE WHEN ${artists.normalizedName} IS NULL OR ${artists.normalizedName} = '' THEN 1 ELSE 0 END`,
      dir === "asc" ? asc(artists.normalizedName) : desc(artists.normalizedName),
      dir === "asc" ? asc(musicItems.normalizedTitle) : desc(musicItems.normalizedTitle),
      desc(musicItems.id),
    );
  } else if (requestedSort === "release-name") {
    query = query.orderBy(
      dir === "asc" ? asc(musicItems.normalizedTitle) : desc(musicItems.normalizedTitle),
      sql`CASE WHEN ${artists.normalizedName} IS NULL OR ${artists.normalizedName} = '' THEN 1 ELSE 0 END`,
      dir === "asc" ? asc(artists.normalizedName) : desc(artists.normalizedName),
      desc(musicItems.id),
    );
  } else if (requestedSort === "star-rating") {
    query = query.orderBy(
      sql`CASE WHEN ${musicItems.rating} IS NULL THEN 1 ELSE 0 END`,
      dir === "asc" ? asc(musicItems.rating) : desc(musicItems.rating),
      sql`CASE WHEN ${artists.normalizedName} IS NULL OR ${artists.normalizedName} = '' THEN 1 ELSE 0 END`,
      asc(artists.normalizedName),
      asc(musicItems.normalizedTitle),
      desc(musicItems.id),
    );
  } else if (requestedSort === "date-listened") {
    query = query.orderBy(
      sql`CASE WHEN ${musicItems.listenedAt} IS NULL THEN 1 ELSE 0 END`,
      dir === "asc" ? asc(musicItems.listenedAt) : desc(musicItems.listenedAt),
      dir === "asc" ? asc(musicItems.id) : desc(musicItems.id),
    );
  } else {
    // date-added (default) — sorts by addedToListenAt so cron-fired reminders
    // bubble to the top of the to-listen list as if freshly added.
    query = query.orderBy(
      dir === "asc" ? asc(musicItems.addedToListenAt) : desc(musicItems.addedToListenAt),
      dir === "asc" ? asc(musicItems.id) : desc(musicItems.id),
    );
  }

  const items = await query;

  // Hydrate stacks for all returned items in a single extra query
  let stackRows: Array<{ musicItemId: number; id: number; name: string }> = [];
  if (items.length > 0) {
    stackRows = await db
      .select({
        musicItemId: musicItemStacks.musicItemId,
        id: stacks.id,
        name: stacks.name,
      })
      .from(musicItemStacks)
      .innerJoin(stacks, eq(stacks.id, musicItemStacks.stackId))
      .where(
        inArray(
          musicItemStacks.musicItemId,
          items.map((i) => i.id),
        ),
      );
  }

  const enriched = hydrateItemStacks(items, stackRows);

  // Apply custom sort order if one exists for this context. It only belongs
  // to the default view order (date-added, newest first, no search) — the
  // same view the SSR renders and the only one the UI allows dragging in.
  const contextKey = buildContextKey(listenStatus, parsedStackId);
  const orderRow = await db
    .select()
    .from(musicItemOrder)
    .where(eq(musicItemOrder.contextKey, contextKey))
    .get();

  let finalItems: typeof enriched = enriched;
  if (orderRow && requestedSort === "date-added" && dir === "desc" && !search) {
    const parsed = JSON.parse(orderRow.itemIds);
    if (Array.isArray(parsed) && parsed.length > 0) {
      if (typeof parsed[0] === "number") {
        // Legacy format: plain item IDs
        finalItems = applyOrder(enriched, parsed as number[]);
      } else {
        // New format: extract item IDs in order, ignore stack entries for item sorting
        const itemIds = (parsed as string[])
          .filter((e: string) => e.startsWith("i:"))
          .map((e: string) => Number(e.slice(2)));
        finalItems = applyOrder(enriched, itemIds);
      }
    }
  }

  return c.json({ items: finalItems, total: finalItems.length });
});

// ---------------------------------------------------------------------------
// POST / — create a music item
// ---------------------------------------------------------------------------

musicItemRoutes.post("/", async (c) => {
  const input = (await c.req.json()) as CreateMusicItemInput;
  if (input.artworkUrl !== undefined && !isValidArtworkUrl(input.artworkUrl)) {
    return c.json({ error: "Invalid artwork URL" }, 400);
  }
  // Same untrusted-input cap as the ingest route: a captured page title is
  // evidence text for the extractor, never a fetch target. Anything that isn't
  // a string is dropped here, not passed through to the creator's `.trim()`.
  if (typeof input.pageTitle === "string") {
    input.pageTitle = input.pageTitle.trim().slice(0, MAX_PAGE_TITLE_CHARS);
  } else {
    delete input.pageTitle;
  }
  // Price and currency are untrusted body fields like pageTitle: a whole,
  // non-negative number of cents and a three-letter currency code only.
  // Anything else is dropped here, not bound to the insert — a non-number
  // would throw at the SQLite bind as a 500, and an oversized value such as
  // 1e21 is no safe integer even once rounded. Fractional cents round.
  if (
    typeof input.priceCents === "number" &&
    Number.isFinite(input.priceCents) &&
    input.priceCents >= 0 &&
    Number.isSafeInteger(Math.round(input.priceCents))
  ) {
    input.priceCents = Math.round(input.priceCents);
  } else {
    delete input.priceCents;
  }
  if (typeof input.currency === "string" && /^[a-z]{3}$/i.test(input.currency.trim())) {
    input.currency = input.currency.trim().toUpperCase();
  } else {
    delete input.currency;
  }

  try {
    // The web add form asks for duplicate warnings; everything else (ingest,
    // share sheet, release alerts) adds silently, as before.
    const duplicateCheck = {
      warnOnDuplicate: input.warnOnDuplicate === true,
      forceDuplicate: input.forceDuplicate === true,
    };
    let result;
    // Origin is a system stamp: the route decides it from how the item is
    // arriving — a pasted URL or a hand-typed form — overwriting whatever the
    // request body claimed.
    if (input.url && isValidUrl(input.url)) {
      result = await createMusicItemFromUrl(
        input.url,
        { ...input, origin: "link" },
        duplicateCheck,
      );
    } else if (input.url) {
      return c.json({ error: "Invalid URL" }, 400);
    } else {
      result = await createMusicItemDirect({ ...input, origin: "manual" }, duplicateCheck);
    }
    // Newly added non-Apple-Music releases get an Apple Music link backfilled in
    // the background, so a playable secondary link is ready by the time the
    // release page is opened. No-ops if the primary link is already Apple Music.
    if (result.created) {
      scheduleAppleMusicBackfill(result.item.id);
    }
    return c.json(result.item, 201);
  } catch (err) {
    if (err instanceof DuplicateItemSelectionError) {
      return c.json(err.payload, 409);
    }

    if (err instanceof AmbiguousLinkSelectionError) {
      return c.json(err.payload, 409);
    }

    if (err instanceof UnsupportedMusicLinkError) {
      return c.json({ error: err.message }, 400);
    }

    console.error("[api] POST /api/music-items error:", err);
    return c.json({ error: "Failed to create music item" }, 500);
  }
});

// ---------------------------------------------------------------------------
// PUT /order — save custom sort order for a context
// ---------------------------------------------------------------------------

musicItemRoutes.put("/order", async (c) => {
  const body = (await c.req.json()) as {
    contextKey?: string;
    itemIds?: number[];
    entries?: string[];
  };

  if (!body.contextKey) {
    return c.json({ error: "contextKey is required" }, 400);
  }

  let serialized: string;
  if (body.entries) {
    serialized = JSON.stringify(body.entries);
  } else if (body.itemIds) {
    serialized = JSON.stringify(body.itemIds);
  } else {
    return c.json({ error: "entries or itemIds are required" }, 400);
  }

  await db
    .insert(musicItemOrder)
    .values({ contextKey: body.contextKey, itemIds: serialized })
    .onConflictDoUpdate({
      target: musicItemOrder.contextKey,
      set: { itemIds: serialized },
    });

  return c.json({ success: true });
});

// ---------------------------------------------------------------------------
// GET /reminders/pending — consume pending reminders (clears the flag)
// ---------------------------------------------------------------------------

// GET /api/music-items/reminders/pending
// Returns items with reminder_pending=true and clears the flag (consume semantics)
musicItemRoutes.get("/reminders/pending", async (c) => {
  const pending = await db
    .select({ id: musicItems.id, title: musicItems.title })
    .from(musicItems)
    .where(eq(musicItems.reminderPending, true));

  if (pending.length > 0) {
    const ids = pending.map((r) => r.id);
    await db
      .update(musicItems)
      .set({ reminderPending: false, updatedAt: new Date() })
      .where(inArray(musicItems.id, ids));
  }

  return c.json({ items: pending });
});

// ---------------------------------------------------------------------------
// GET /:id — get a single music item
// ---------------------------------------------------------------------------

musicItemRoutes.get("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (Number.isNaN(id)) {
    return c.json({ error: "Invalid ID" }, 400);
  }

  const item = await fetchFullItem(id);
  if (!item) {
    return c.json({ error: "Not found" }, 404);
  }

  return c.json(item);
});

// ---------------------------------------------------------------------------
// PATCH /:id — update a music item
// ---------------------------------------------------------------------------

musicItemRoutes.patch("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (Number.isNaN(id)) {
    return c.json({ error: "Invalid ID" }, 400);
  }

  const input = (await c.req.json()) as UpdateMusicItemInput;

  const setFields: MusicItemUpdateSet = {};
  applyTitleUpdate(setFields, input);
  applyListenStatusUpdate(setFields, input);
  applyDirectUpdateFields(setFields, input);
  const noteEntries = applyNotesUpdate(setFields, input);

  const resolutionError = await applyResolutionUpdate(id, setFields, input);
  if (resolutionError) {
    return c.json({ error: resolutionError }, 400);
  }

  if (!applyRatingUpdate(setFields, input)) {
    return c.json({ error: "rating must be null or a number from 0 to 100" }, 400);
  }

  if (!applyArtworkUpdate(setFields, input)) {
    return c.json({ error: "Invalid artwork URL" }, 400);
  }

  await applyArtistUpdate(setFields, input);
  await applyLookupMarkerReset(id, setFields);

  if (Object.keys(setFields).length > 0) {
    setFields.updatedAt = new Date();

    // The structured notes and the composed string are written in one
    // transaction, so a notes edit is never left half-applied.
    await db.transaction(async (tx) => {
      await tx.update(musicItems).set(setFields).where(eq(musicItems.id, id));
      if (noteEntries !== null) {
        await replaceNoteEntries(id, noteEntries, tx);
      }
    });
  }

  const item = await fetchFullItem(id);
  if (!item) {
    return c.json({ error: "Not found" }, 404);
  }

  let suggestions: Awaited<ReturnType<typeof ensureSuggestionsForItemNow>> = [];
  if (input.listenStatus === "listened") {
    try {
      // Prefetched suggestions if any are ready, else a bounded on-demand
      // lookup — covers items marked listened before the background prefetch
      // finished (or whose prefetch failed).
      suggestions = await ensureSuggestionsForItemNow(id);
    } catch (err) {
      // Non-critical — suggestion lookup must not block the status update
      console.error("[api] suggestion lookup failed during PATCH", id, err);
    }
  }

  // `suggestion` is the first of `suggestions`, kept for clients built before
  // the prompt offered a choice (a bundled native build can lag the server).
  return c.json({ item, suggestion: suggestions[0] ?? null, suggestions });
});

// ---------------------------------------------------------------------------
// DELETE /:id — delete a music item
// ---------------------------------------------------------------------------

musicItemRoutes.delete("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (Number.isNaN(id)) {
    return c.json({ error: "Invalid ID" }, 400);
  }

  const result = await db
    .delete(musicItems)
    .where(eq(musicItems.id, id))
    .returning({ id: musicItems.id });

  return c.json({ success: result.length > 0 });
});

// ---------------------------------------------------------------------------
// POST /:id/suggestion/accept — accept a pending suggestion
// ---------------------------------------------------------------------------

musicItemRoutes.post("/:id/suggestion/accept", async (c) => {
  const id = Number(c.req.param("id"));
  if (Number.isNaN(id)) return c.json({ error: "Invalid ID" }, 400);

  // Which of the offered suggestions the user picked. `suggestionIds` is the
  // list the multi-select prompt sends; `suggestionId` is the single pick from
  // older clients, and its absence means the first.
  const body = (await c.req.json().catch(() => null)) as {
    suggestionId?: unknown;
    suggestionIds?: unknown;
  } | null;
  const requestedIds = Array.isArray(body?.suggestionIds)
    ? body.suggestionIds.filter((value: unknown): value is number => typeof value === "number")
    : null;
  const singleId = typeof body?.suggestionId === "number" ? body.suggestionId : null;

  const pending = await findPendingSuggestionsForItem(id);
  let picked: Awaited<ReturnType<typeof findPendingSuggestionsForItem>>;
  if (requestedIds !== null) {
    picked = pending.filter((row) => requestedIds.includes(row.id));
  } else {
    const single = singleId === null ? pending[0] : pending.find((row) => row.id === singleId);
    picked = single ? [single] : [];
  }

  if (picked.length === 0) return c.json({ error: "No pending suggestion" }, 404);

  // Consume every pick before creating anything: creation triggers the
  // background prefetch of the artist's next suggestion, which skips artists
  // that still have a pending one.
  await db
    .update(itemSuggestions)
    .set({ status: "accepted" })
    .where(
      inArray(
        itemSuggestions.id,
        picked.map((row) => row.id),
      ),
    );

  const created: MusicItemFull[] = [];
  const failedTitles: string[] = [];
  for (const suggestion of picked) {
    try {
      const result = await createMusicItemDirect({
        title: suggestion.title,
        artistName: suggestion.artistName,
        itemType: suggestion.itemType as ItemType,
        listenStatus: "to-listen",
        year: suggestion.year ?? undefined,
        musicbrainzReleaseId: suggestion.musicbrainzReleaseId ?? undefined,
        // The group id is what the release group's url relations — and so the
        // Bandcamp fallback in the secondary-link enrichment — hang off.
        musicbrainzReleaseGroupId: suggestion.musicbrainzReleaseGroupId ?? undefined,
        origin: "suggestion",
      });
      created.push(result.item);
    } catch (err) {
      // Hand the failed one back so it can be offered again.
      await db
        .update(itemSuggestions)
        .set({ status: "pending" })
        .where(eq(itemSuggestions.id, suggestion.id));
      failedTitles.push(suggestion.title);
      console.error("[api] POST /suggestion/accept failed to create item:", err);
    }
  }

  if (created.length === 0) {
    return c.json({ error: "Failed to add suggested release" }, 500);
  }

  // Older single-pick clients expect the bare created item.
  if (requestedIds === null) return c.json(created[0], 201);
  return c.json({ items: created, failedTitles }, 201);
});

// ---------------------------------------------------------------------------
// POST /:id/suggestion/dismiss — dismiss a pending suggestion
// ---------------------------------------------------------------------------

musicItemRoutes.post("/:id/suggestion/dismiss", async (c) => {
  const id = Number(c.req.param("id"));
  if (Number.isNaN(id)) return c.json({ error: "Invalid ID" }, 400);

  // Dismissing the prompt turns down everything it offered, so the client
  // sends back the ids it showed. Without a list, only the first is dismissed
  // — an older client can't have shown more than that.
  const body = (await c.req.json().catch(() => null)) as { suggestionIds?: unknown } | null;
  const requestedIds = Array.isArray(body?.suggestionIds)
    ? body.suggestionIds.filter((value: unknown): value is number => typeof value === "number")
    : null;

  const pending = await findPendingSuggestionsForItem(id);
  const toDismiss =
    requestedIds === null
      ? pending.slice(0, 1)
      : pending.filter((row) => requestedIds.includes(row.id));

  if (toDismiss.length > 0) {
    await db
      .update(itemSuggestions)
      .set({ status: "dismissed" })
      .where(
        inArray(
          itemSuggestions.id,
          toDismiss.map((row) => row.id),
        ),
      );
  }

  return c.json({ success: true });
});

// ---------------------------------------------------------------------------
// GET /:id/links — list all links for a music item
// ---------------------------------------------------------------------------

musicItemRoutes.get("/:id/links", async (c) => {
  const id = Number(c.req.param("id"));
  if (Number.isNaN(id)) return c.json({ error: "Invalid ID" }, 400);

  const rows = await db
    .select({
      id: musicLinks.id,
      url: musicLinks.url,
      source_name: sources.name,
      display_name: sources.displayName,
      is_primary: musicLinks.isPrimary,
      can_play: sources.canPlay,
      can_buy: sources.canBuy,
      is_editorial: sources.isEditorial,
    })
    .from(musicLinks)
    .leftJoin(sources, eq(musicLinks.sourceId, sources.id))
    .where(eq(musicLinks.musicItemId, id));

  // A link on a source we don't model joins to nothing; it offers nothing.
  return c.json(
    rows.map((r) => ({
      ...r,
      can_play: r.can_play ?? NO_SOURCE_CAPABILITIES.can_play,
      can_buy: r.can_buy ?? NO_SOURCE_CAPABILITIES.can_buy,
      is_editorial: r.is_editorial ?? NO_SOURCE_CAPABILITIES.is_editorial,
    })),
  );
});

// ---------------------------------------------------------------------------
// POST /:id/links — add a link to a music item
// ---------------------------------------------------------------------------

musicItemRoutes.post("/:id/links", async (c) => {
  const id = Number(c.req.param("id"));
  if (Number.isNaN(id)) return c.json({ error: "Invalid ID" }, 400);

  const body = (await c.req.json()) as { sourceName?: unknown; url?: unknown };

  if (typeof body.url !== "string" || !isValidUrl(body.url)) {
    return c.json({ error: "Valid url is required" }, 400);
  }
  if (typeof body.sourceName !== "string" || !body.sourceName.trim()) {
    return c.json({ error: "sourceName is required" }, 400);
  }

  const url = body.url.trim();
  const rawName = body.sourceName.trim();
  const name = rawName.toLowerCase().replace(/\s+/g, "_");
  const displayName = rawName.charAt(0).toUpperCase() + rawName.slice(1);

  // Upsert source — insert if new, reuse if existing. A source invented here
  // from a user-supplied name keeps the all-false capability defaults: we know
  // nothing about what it offers, so it promises nothing until classified in
  // adapters/db/seed-sources.ts.
  await db.insert(sources).values({ name, displayName }).onConflictDoNothing();

  const [source] = await db
    .select({
      id: sources.id,
      name: sources.name,
      displayName: sources.displayName,
      canPlay: sources.canPlay,
      canBuy: sources.canBuy,
      isEditorial: sources.isEditorial,
    })
    .from(sources)
    .where(eq(sources.name, name))
    .limit(1);

  // Check whether this item already has any link (to determine isPrimary)
  const existing = await db
    .select({ id: musicLinks.id })
    .from(musicLinks)
    .where(eq(musicLinks.musicItemId, id))
    .limit(1);

  const isPrimary = existing.length === 0;

  const [item] = await db
    .select({ artworkUrl: musicItems.artworkUrl, label: musicItems.label })
    .from(musicItems)
    .where(eq(musicItems.id, id))
    .limit(1);

  // Scraped here rather than at creation time, because this link never went
  // through the creation path — without it a hand-added Bandcamp link can't
  // produce a player, and a release with no picture of its own never gets one
  // from the page just linked to it. The label rides the same scrape, from
  // the sources that name one.
  const scraped = await scrapeAddedLink(url, {
    artwork: !item?.artworkUrl,
    label: !item?.label,
  });

  const [link] = await db
    .insert(musicLinks)
    .values({ musicItemId: id, sourceId: source.id, url, isPrimary, metadata: scraped.metadata })
    .onConflictDoNothing()
    .returning({
      id: musicLinks.id,
      url: musicLinks.url,
      isPrimary: musicLinks.isPrimary,
      metadata: musicLinks.metadata,
    });

  if (!link) {
    return c.json({ error: "Link already exists for this release" }, 409);
  }

  // Only fills the gap: the `IS NULL` guard inside means an artwork set while
  // the scrape was in flight is never clobbered. The label is guarded the
  // same way.
  if (scraped.imageUrl) {
    await saveArtwork(id, scraped.imageUrl);
  }
  if (scraped.label) {
    await saveLabel(id, scraped.label);
  }

  return c.json(
    {
      id: link.id,
      url: link.url,
      source_name: source.name,
      display_name: source.displayName,
      is_primary: link.isPrimary,
      metadata: link.metadata,
      can_play: source.canPlay,
      can_buy: source.canBuy,
      is_editorial: source.isEditorial,
      artwork_url: item?.artworkUrl ?? scraped.imageUrl,
      label: item?.label ?? scraped.label,
    },
    201,
  );
});

// ---------------------------------------------------------------------------
// DELETE /:id/links/:linkId — remove a link from a music item
// ---------------------------------------------------------------------------

musicItemRoutes.delete("/:id/links/:linkId", async (c) => {
  const id = Number(c.req.param("id"));
  const linkId = Number(c.req.param("linkId"));
  if (Number.isNaN(id) || Number.isNaN(linkId)) return c.json({ error: "Invalid ID" }, 400);

  const result = await db
    .delete(musicLinks)
    .where(and(eq(musicLinks.id, linkId), eq(musicLinks.musicItemId, id)))
    .returning({ id: musicLinks.id });

  return c.json({ success: result.length > 0 });
});

// PUT /api/music-items/:id/reminder
musicItemRoutes.put("/:id/reminder", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: "Invalid id" }, 400);
  }

  const body = await c.req.json().catch(() => null);
  if (!body || typeof body.remindAt !== "string") {
    return c.json({ error: "remindAt is required" }, 400);
  }

  const date = new Date(body.remindAt);
  if (isNaN(date.getTime())) {
    return c.json({ error: "remindAt must be a valid date" }, 400);
  }

  await db
    .update(musicItems)
    .set({ remindAt: date, updatedAt: new Date() })
    .where(eq(musicItems.id, id));

  return c.json({ ok: true });
});

// DELETE /api/music-items/:id/reminder
musicItemRoutes.delete("/:id/reminder", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: "Invalid id" }, 400);
  }

  await db
    .update(musicItems)
    .set({ remindAt: null, reminderPending: false, updatedAt: new Date() })
    .where(eq(musicItems.id, id));

  return c.json({ ok: true });
});
