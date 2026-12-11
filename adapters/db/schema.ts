import { sqliteTable, text, integer, unique, index, primaryKey } from "drizzle-orm/sqlite-core";

// What a source lets you *do* with a record, as opposed to which service it is.
// `SourceName` answers "who", these answer "what for": Pitchfork and Apple Music
// are both places a release turns up, but only one of them plays it. The three
// are independent rather than a single role, because the useful cases overlap —
// Bandcamp both plays and sells, Discogs sells without playing.
//
// Defaults are all-false so a source added by a migration is inert until it is
// classified, rather than silently claiming it can play.
export const sources = sqliteTable("sources", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  displayName: text("display_name").notNull(),
  urlPattern: text("url_pattern"),
  /** You can hear the recording here, in full or as a preview. */
  canPlay: integer("can_play", { mode: "boolean" }).notNull().default(false),
  /** You can acquire a copy here, digital or physical. */
  canBuy: integer("can_buy", { mode: "boolean" }).notNull().default(false),
  /** The page writes *about* the record rather than carrying it. */
  isEditorial: integer("is_editorial", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const artists = sqliteTable(
  "artists",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    // ---- Artist watch (see server/artist-identity.ts, server/artist-watch.ts) ----
    // The artist's MusicBrainz id, promoted from music_items so that an artist —
    // not an item — is the unit of release tracking.
    musicbrainzArtistId: text("musicbrainz_artist_id"),
    // 'confirmed' | 'probable' | 'unresolved'. Only the first two are polled:
    // no alerts is the correct failure mode, alerts for the wrong band is not.
    mbidConfidence: text("mbid_confidence"),
    // Last resolution attempt, hit or miss — throttles re-resolution.
    mbidResolvedAt: integer("mbid_resolved_at", { mode: "timestamp" }),
    // 'auto' | 'always' | 'muted'. `auto` defers to the derived rule (tracked
    // iff the artist has a listened item).
    followState: text("follow_state").notNull().default("auto"),
    lastPolledAt: integer("last_polled_at", { mode: "timestamp" }),
    // Due time — the sweep's work queue. Held in the database, not the timer,
    // so a restart neither skips nor double-polls.
    nextPollAt: integer("next_poll_at", { mode: "timestamp" }),
    pollFailureCount: integer("poll_failure_count").notNull().default(0),
  },
  (table) => [index("idx_artists_next_poll_at").on(table.nextPollAt)],
);

export const musicItems = sqliteTable(
  "music_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    title: text("title").notNull(),
    normalizedTitle: text("normalized_title").notNull(),
    itemType: text("item_type").notNull().default("album"),
    artistId: integer("artist_id").references(() => artists.id, { onDelete: "set null" }),
    listenStatus: text("listen_status").notNull().default("to-listen"),
    purchaseIntent: text("purchase_intent").notNull().default("no"),
    priceCents: integer("price_cents"),
    currency: text("currency").default("USD"),
    notes: text("notes"),
    // Out of 100, two decimals, null = unrated — see domain/rating.ts. The
    // stars on screen are a setting; the stored value survives the scale
    // changing (5 stars to 2 and back to 10). Declared integer but holds
    // decimals — SQLite keeps a REAL in an integer-affinity column, exactly
    // as it already did for the old half-star values.
    rating: integer("rating"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    addedToListenAt: integer("added_to_listen_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    listenedAt: integer("listened_at", { mode: "timestamp" }),
    artworkUrl: text("artwork_url"),
    isPhysical: integer("is_physical", { mode: "boolean" }).notNull().default(false),
    physicalFormat: text("physical_format"),
    label: text("label"),
    year: integer("year"),
    country: text("country"),
    genre: text("genre"),
    catalogueNumber: text("catalogue_number"),
    musicbrainzReleaseId: text("musicbrainz_release_id"),
    musicbrainzArtistId: text("musicbrainz_artist_id"),
    musicbrainzReleaseGroupId: text("musicbrainz_release_group_id"),
    discogsReleaseId: integer("discogs_release_id"),
    discogsMasterId: integer("discogs_master_id"),
    // 'matched' | 'partial' | 'absent' | 'failed', or null when resolution has
    // never been attempted. Without this an absent identifier is ambiguous — it
    // could mean "we looked and the record is in neither database" or "we never
    // looked". Roughly 7% of the catalogue we ingest exists in neither
    // MusicBrainz nor Discogs, so a background sweep that reads only the id
    // columns would re-query those records forever. 'absent' is terminal;
    // 'failed' (a timeout, a 503) is retryable.
    resolutionStatus: text("resolution_status"),
    // Last resolution attempt, set on both a hit and a miss, for the same
    // reason as `lookupAttemptedAt` below.
    resolutionAttemptedAt: integer("resolution_attempted_at", { mode: "timestamp" }),
    // Timestamp of the last secondary-link lookup attempt against the active
    // streaming service. Set on both a hit and a miss so we don't re-query on
    // every page view for items with no match. Cleared for all items when the
    // active service is switched (see app/settings.ts) so they're re-queried
    // against the new service. The column keeps its original name for migration
    // continuity; the field name is service-agnostic.
    lookupAttemptedAt: integer("apple_music_lookup_at", { mode: "timestamp" }),
    // Last notes-enrichment attempt (the first paragraph of the release's
    // best-ranked MusicBrainz external link), set on both a hit and a miss so
    // an item with nothing to ingest isn't re-fetched on every page view.
    // Same role as `lookupAttemptedAt` above, for the notes rather than links.
    notesEnrichmentAttemptedAt: integer("notes_enrichment_attempted_at", { mode: "timestamp" }),
    remindAt: integer("remind_at", { mode: "timestamp" }),
    reminderPending: integer("reminder_pending", { mode: "boolean" }).notNull().default(false),
    // How the item entered the list: 'manual' | 'link' | 'email' | 'photo' |
    // 'alert' | 'suggestion' | 'seed' | 'unknown'. Stamped by the route that
    // handled the entry, never by the client; 'unknown' is the default for rows
    // that predate the column. Plain text, no CHECK — a future value (an
    // artist-watch automated add, say) is a one-line addition, and the human
    // detail of provenance stays in `notes`.
    origin: text("origin").notNull().default("unknown"),
  },
  (table) => [
    index("idx_music_items_listen_status").on(table.listenStatus),
    index("idx_music_items_purchase_intent").on(table.purchaseIntent),
    index("idx_music_items_artist_id").on(table.artistId),
    index("idx_music_items_created_at").on(table.createdAt),
    index("idx_music_items_added_to_listen_at").on(table.addedToListenAt),
  ],
);

/**
 * One voice in an item's notes — the structured form of the old single
 * `music_items.notes` blob. Each entry is edited and removed on its own,
 * ordered by `position`, with provenance carried as structure
 * (`sourceDisplayName`/`sourceUrl`) rather than a parsed suffix. `kind` is
 * 'user' (the share-sheet note), 'extracted' (the roundup description and the
 * page provenance line), or 'enriched' (the MusicBrainz notes enrichment). The
 * composed string stays on `music_items.notes` as a denormalized convenience;
 * it is always the join of these entries, never a source of truth on its own.
 */
export const musicItemNotes = sqliteTable(
  "music_item_notes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    musicItemId: integer("music_item_id")
      .notNull()
      .references(() => musicItems.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    sourceDisplayName: text("source_display_name"),
    sourceUrl: text("source_url"),
    addedAt: integer("added_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    index("idx_music_item_notes_music_item_id").on(table.musicItemId, table.position),
  ],
);

export const musicLinks = sqliteTable(
  "music_links",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    musicItemId: integer("music_item_id")
      .notNull()
      .references(() => musicItems.id, { onDelete: "cascade" }),
    sourceId: integer("source_id").references(() => sources.id, { onDelete: "set null" }),
    url: text("url").notNull(),
    isPrimary: integer("is_primary", { mode: "boolean" }).notNull().default(false),
    // Marketplace dedupe key, `<source>:<listing id>`, stamped at insert for
    // marketplace links only. Listing ids are global across a marketplace's
    // country sites, so ebay.es/itm/<id> and ebay.com/itm/<id> are one listing:
    // the key matches every site variant while the TLD-bearing URL stays
    // stored (it sets the currency and the enricher's marketplace header).
    // No backfill — marketplace sources are new, so no existing row carries a
    // key; everything else keeps deduping on the exact URL.
    listingKey: text("listing_key"),
    // Source-specific embed metadata as JSON (e.g. { album_id, item_type } for Bandcamp)
    metadata: text("metadata"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    unique("music_links_item_url").on(table.musicItemId, table.url),
    index("idx_music_links_music_item_id").on(table.musicItemId),
    index("idx_music_links_url").on(table.url),
    index("idx_music_links_listing_key").on(table.listingKey),
  ],
);

export const stacks = sqliteTable("stacks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const musicItemOrder = sqliteTable("music_item_order", {
  contextKey: text("context_key").primaryKey(),
  itemIds: text("item_ids").notNull(), // JSON array of item IDs
});

export const musicItemStacks = sqliteTable(
  "music_item_stacks",
  {
    musicItemId: integer("music_item_id")
      .notNull()
      .references(() => musicItems.id, { onDelete: "cascade" }),
    stackId: integer("stack_id")
      .notNull()
      .references(() => stacks.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.musicItemId, table.stackId] }),
    index("idx_music_item_stacks_stack_id").on(table.stackId),
    index("idx_music_item_stacks_music_item_id").on(table.musicItemId),
  ],
);

export const stackParents = sqliteTable(
  "stack_parents",
  {
    parentStackId: integer("parent_stack_id")
      .notNull()
      .references(() => stacks.id, { onDelete: "cascade" }),
    childStackId: integer("child_stack_id")
      .notNull()
      .references(() => stacks.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.parentStackId, table.childStackId] }),
    index("idx_stack_parents_parent_stack_id").on(table.parentStackId),
    index("idx_stack_parents_child_stack_id").on(table.childStackId),
  ],
);

export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * The hosts encountered among MusicBrainz external links, and how much their
 * prose is worth when several links compete to supply an item's notes. Rows
 * appear as links are met (one per host, `www.` stripped, subdomains folded
 * into their known parent — en.wikipedia.org is wikipedia.org); the rank is
 * the user's to change on the admin page. Unknown hosts start at 0 and are
 * still fetched when nothing better is attached.
 */
export const externalLinkSources = sqliteTable("external_link_sources", {
  host: text("host").primaryKey(),
  displayName: text("display_name").notNull(),
  rank: integer("rank").notNull().default(0),
  firstSeenAt: integer("first_seen_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const itemSuggestions = sqliteTable(
  "item_suggestions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sourceItemId: integer("source_item_id")
      .notNull()
      .references(() => musicItems.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    artistName: text("artist_name").notNull(),
    itemType: text("item_type").notNull().default("album"),
    year: integer("year"),
    musicbrainzReleaseId: text("musicbrainz_release_id"),
    musicbrainzReleaseGroupId: text("musicbrainz_release_group_id"),
    status: text("status").notNull().default("pending"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [index("idx_item_suggestions_source_item_id").on(table.sourceItemId)],
);

/**
 * Every MusicBrainz release group we've seen for a tracked artist. The first
 * successful poll writes the artist's whole discography with `isBaseline` set
 * and raises no alerts; only rows first seen after that can alert.
 */
export const artistReleases = sqliteTable(
  "artist_releases",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    artistId: integer("artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "cascade" }),
    mbReleaseGroupId: text("mb_release_group_id").notNull(),
    title: text("title").notNull(),
    normalizedTitle: text("normalized_title").notNull(),
    primaryType: text("primary_type"),
    secondaryTypes: text("secondary_types"), // JSON array
    // MusicBrainz's date verbatim — partial dates ("1974", "1974-05") are
    // normal and coercing them to a full Date invents precision.
    firstReleaseDate: text("first_release_date"),
    firstReleaseYear: integer("first_release_year"),
    isBaseline: integer("is_baseline", { mode: "boolean" }).notNull().default(false),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    unique("artist_releases_artist_group").on(table.artistId, table.mbReleaseGroupId),
    index("idx_artist_releases_artist_id").on(table.artistId),
  ],
);

/**
 * The user-facing alert queue. The unique index on `artistReleaseId` is the
 * idempotency guarantee: a release can alert once, ever, however the sweep is
 * retried or restarted.
 */
export const releaseAlerts = sqliteTable(
  "release_alerts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    artistId: integer("artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "cascade" }),
    artistReleaseId: integer("artist_release_id")
      .notNull()
      .references(() => artistReleases.id, { onDelete: "cascade" }),
    // pending | seen | added | dismissed
    status: text("status").notNull().default("pending"),
    // Why it fired: announced | new-release | catalogue-addition
    reason: text("reason").notNull().default("new-release"),
    musicItemId: integer("music_item_id").references(() => musicItems.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  },
  (table) => [
    unique("release_alerts_release").on(table.artistReleaseId),
    index("idx_release_alerts_status").on(table.status),
  ],
);
