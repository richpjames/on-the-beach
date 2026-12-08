import { eq } from "drizzle-orm";
import { assign, createActor, fromPromise, setup, waitFor } from "xstate";
import { db } from "../adapters/db/index";
import { musicItems, musicLinks, sources } from "../adapters/db/schema";
import {
  parseUrl,
  sourceIsMarketplace,
  marketplaceListingKey,
  SOURCE_SCRAPERS,
  type ParsedUrl,
} from "../adapters/registry";
import { isValidUrl, normalize, capitalize } from "../domain/text";
import { hostSourceForUrl } from "../domain/host-source";
import { scrapeUrl, UnsupportedMusicLinkError } from "./scrape";
import { remindAtForReleaseDate } from "../domain/release-dates";
import { getArtistWatchSettings } from "./settings";
import { enrichSecondaryLinkInBackground, saveLink } from "./secondary-link-enrichment";
import { enrichNotesInBackground } from "./notes-enrichment";
import {
  pickPrimaryReleaseCandidate,
  extractReleaseCandidatesFromWebText,
  buildCandidateId,
  type ExtractedReleaseCandidate,
} from "../adapters/web/link-extractor";
import { stripSiteSuffix } from "../adapters/web/index";
import type { ScrapedMetadata } from "../adapters/web/html-metadata";
import { fullItemSelect } from "./queries/full-item-select";
import {
  createMusicItemDirect as createMusicItemDirectInStore,
  DuplicateItemSelectionError,
  fetchFullItem,
  findDuplicateItems,
  getOrCreateArtist,
  getOrCreateSource,
  queueSuggestionPrefetch,
  DUPLICATE_MATCH_LIMIT,
  type CreateMusicItemDirectOptions,
  type CreateResult,
  type DuplicateCheckOptions,
} from "./music-item-store";
import type {
  AmbiguousLinkPayload,
  CreateMusicItemInput,
  ItemType,
  LinkReleaseCandidate,
  MusicItemFull,
  SourceName,
  StoreLink,
} from "../domain/types";

// ---------------------------------------------------------------------------
// Helpers (moved from routes/music-items.ts for shared use)
// ---------------------------------------------------------------------------

// Re-exported for backwards compatibility — see ./queries/full-item-select.ts
// for the actual implementation. New code should prefer importing it from
// there directly so that mocking this module in tests doesn't accidentally
// break SSR paths that need the real query builder.
export { fullItemSelect };

// Item reads and URL-less writes live in ./music-item-store.ts, out of reach
// of the process-wide `mock.module` on this file (see that module's header).
export { getOrCreateArtist, fetchFullItem };
export type { CreateResult, CreateMusicItemDirectOptions };

/**
 * Create a music item without a URL — no scraping, no link inserted.
 *
 * A wrapper, deliberately: a bare `export { createMusicItemDirect }` would be
 * a re-export, and bun's `mock.module` on *this* module follows re-export
 * chains all the way back to the defining module — which would hand the stub
 * to callers that import from `./music-item-store` precisely to avoid it.
 */
export async function createMusicItemDirect(
  overrides: Partial<CreateMusicItemInput>,
  options?: CreateMusicItemDirectOptions,
): Promise<CreateResult> {
  return createMusicItemDirectInStore(overrides, options);
}

/** Resolve the DB id for a source name (e.g. "bandcamp"). */
export async function getSourceId(sourceName: string): Promise<number | null> {
  const rows = await db
    .select({ id: sources.id })
    .from(sources)
    .where(eq(sources.name, sourceName))
    .limit(1);

  return rows[0]?.id ?? null;
}

export type { ItemWithStacks } from "../domain/hydrate-item-stacks";
// `hydrateItemStacks` is intentionally not re-exported. Importing it from this
// module would let `mock.module(".../music-item-creator")` (used by ingest
// tests) shadow the real implementation, which then breaks unrelated tests
// that import the helper from `./hydrate-item-stacks` directly. New code
// should import it from `./hydrate-item-stacks`.

// ---------------------------------------------------------------------------
// Shared creation logic
// ---------------------------------------------------------------------------

interface ReleaseCandidateInput {
  candidateId?: string;
  title: string;
  artistName?: string;
  itemType: ItemType;
  /** The release's own page, when the added link merely listed it. */
  url?: string;
  /** Source of `url`, when the release has one of its own. */
  source?: SourceName;
  artworkUrl?: string | null;
  confidence?: number;
  evidence?: string;
  isPrimary?: boolean;
  embedMetadata?: Record<string, string>;
  /** `YYYY-MM-DD` where the page named one — a date still to come is scheduled. */
  releaseDate?: string;
  year?: number;
  genre?: string;
  label?: string;
  /** Provenance line for a release lifted off a page that named several — see `formatPageSourceNote`. */
  sourceNote?: string;
  /** What the copy costs, where the source names a price (the eBay enricher does). */
  priceCents?: number;
  currency?: string;
  /** The entry's editorial prose, verbatim — composed into the notes ahead of the user's own. */
  description?: string | null;
  /** The entry's rank in the list, where the page numbered it. */
  rank?: number;
  /** Every store link found per entry — saved secondary at insert, never promoted. */
  storeLinks?: StoreLink[];
  /** The entry's own review/content page on the listing's site, kept secondary. */
  contentPageUrl?: string;
  /** The site's own name for itself (`og:site_name`) — names a hostname source's display label. */
  sourceDisplayName?: string;
  /** Already in the library — the picker premarks it "In your list", still selectable. */
  inLibrary?: boolean;
}

const MAX_SOURCE_NOTE_TITLE_CHARS = 120;

/**
 * The provenance line stamped on items pulled off a page listing several
 * releases. A single item's title says nothing about the round-up, chart, or
 * label page it came from, so record the page itself: its title when the
 * scrape found one, and the URL either way.
 */
export function formatPageSourceNote(url: string, pageTitle?: string): string {
  const title = pageTitle?.replace(/\s+/g, " ").trim();
  if (!title) return `From ${url}`;

  const truncated =
    title.length > MAX_SOURCE_NOTE_TITLE_CHARS
      ? `${title.slice(0, MAX_SOURCE_NOTE_TITLE_CHARS - 1).trimEnd()}…`
      : title;
  return `From ${truncated} (${url})`;
}

/**
 * Compose the stored note: the entry's editorial prose first, then whatever
 * note the request supplied, then the page's provenance line — last, so the
 * writing reads before the bookkeeping. Parts are joined verbatim with a blank
 * line between them (prose paragraphs keep their own spacing); no cap. Returns
 * null when there's nothing to store.
 */
function composeNotes(
  notes: string | null | undefined,
  sourceNote?: string,
  description?: string | null,
): string | null {
  const parts = [description, notes, sourceNote]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part));

  return parts.length ? parts.join("\n\n") : null;
}

/**
 * The schedule a scraped release date earns, or null for one that's already
 * out. A Bandcamp pre-order page says "releases 14 March 2026"; an item added
 * from it belongs in Scheduled until that day rather than in To Listen now.
 *
 * Gated on the same setting as an accepted release alert ("Schedule unreleased
 * records to arrive in To Listen on release day") — turning that off means it
 * everywhere. The setting is only read once there's a future date to weigh, so
 * the overwhelmingly common case costs nothing.
 */
export async function remindAtForScrapedRelease(
  releaseDate: string | undefined,
  now: Date = new Date(),
): Promise<Date | null> {
  const remindAt = remindAtForReleaseDate(releaseDate ?? null, now);
  if (!remindAt) return null;

  const settings = await getArtistWatchSettings();
  return settings.scheduleAnnouncedReleases ? remindAt : null;
}

export class AmbiguousLinkSelectionError extends Error {
  payload: AmbiguousLinkPayload;

  constructor(payload: AmbiguousLinkPayload) {
    super(payload.message);
    this.name = "AmbiguousLinkSelectionError";
    this.payload = payload;
  }
}

function toReleaseCandidate(input: ReleaseCandidateInput): LinkReleaseCandidate {
  return {
    candidateId: input.candidateId ?? `${normalize(input.title)}`,
    artist: input.artistName,
    title: input.title,
    itemType: input.itemType,
    confidence: input.confidence,
    evidence: input.evidence,
    isPrimary: input.isPrimary,
    url: input.url,
    ...(input.artworkUrl ? { artworkUrl: input.artworkUrl } : {}),
    ...(input.rank !== undefined ? { rank: input.rank } : {}),
    ...(input.inLibrary !== undefined ? { inLibrary: input.inLibrary } : {}),
  };
}

function matchExistingItem(
  items: MusicItemFull[],
  candidate: ReleaseCandidateInput,
): MusicItemFull | null {
  const normalizedTitle = normalize(candidate.title);
  const normalizedArtist = candidate.artistName ? normalize(candidate.artistName) : null;

  for (const item of items) {
    if (item.normalized_title !== normalizedTitle) {
      continue;
    }

    const itemArtist = item.artist_name ? normalize(item.artist_name) : null;
    if (normalizedArtist !== itemArtist) {
      continue;
    }

    return item;
  }

  return null;
}

async function fetchItemsByUrl(url: string): Promise<MusicItemFull[]> {
  const rows = await db
    .select({ musicItemId: musicLinks.musicItemId })
    .from(musicLinks)
    .where(eq(musicLinks.url, url));

  const items = await Promise.all(rows.map((row) => fetchFullItem(row.musicItemId)));
  return items.filter((item): item is MusicItemFull => item !== null);
}

/** Everything already filed under a marketplace listing key — every site variant of one listing. */
async function fetchItemsByListingKey(listingKey: string): Promise<MusicItemFull[]> {
  const rows = await db
    .select({ musicItemId: musicLinks.musicItemId })
    .from(musicLinks)
    .where(eq(musicLinks.listingKey, listingKey));

  const items = await Promise.all(rows.map((row) => fetchFullItem(row.musicItemId)));
  return items.filter((item): item is MusicItemFull => item !== null);
}

/**
 * Everything already filed under any of these URLs, de-duplicated by item.
 *
 * Releases picked off a listing page are stored under their own links, so
 * re-adding the listing has to look those up too — checking the listing URL
 * alone would find nothing and add the whole page over again.
 *
 * A marketplace listing additionally looks up its `listingKey` when the
 * registry's hook yields one: listing ids are global across the site's country
 * domains, so the key catches the same listing shared from ebay.com after
 * ebay.es — which the exact-URL check, TLD and all, would file twice.
 */
async function fetchItemsByUrls(
  urls: string[],
  listingKey?: string | null,
): Promise<MusicItemFull[]> {
  const seen = new Set<string>();
  const unique = urls.filter((url) => url && !seen.has(url) && (seen.add(url), true));

  const found = await Promise.all([
    ...unique.map((url) => fetchItemsByUrl(url)),
    ...(listingKey ? [fetchItemsByListingKey(listingKey)] : []),
  ]);
  const byId = new Map<number, MusicItemFull>();
  for (const item of found.flat()) {
    byId.set(item.id, item);
  }

  return [...byId.values()];
}

/**
 * The source row for an unmodelled link: the host's registrable label, resolved
 * or created inert. A URL that names no public site (an IP literal, an intranet
 * name) gets no row — its link carries a null source, as before.
 */
async function hostnameSourceId(url: string, displayName?: string): Promise<number | null> {
  const host = hostSourceForUrl(url);
  if (!host) return null;
  return getOrCreateSource(host.name, displayName);
}

async function insertMusicItemWithLink(
  normalizedUrl: string,
  sourceName: string,
  candidate: ReleaseCandidateInput,
  overrides?: Partial<CreateMusicItemInput>,
): Promise<MusicItemFull> {
  let artistId: number | null = null;
  if (candidate.artistName) {
    artistId = await getOrCreateArtist(candidate.artistName);
  }

  // A release lifted off a listing page links to its own page, and is filed
  // under that page's source — a Mixcloud show picked off a profile is a
  // Mixcloud link, not an unknown one.
  const linkUrl = candidate.url ?? normalizedUrl;
  const linkSource = candidate.url ? (candidate.source ?? "unknown") : sourceName;
  // An unmodelled host earns a hostname source row ("stereogum") so the badge
  // says the site, not "Link" — inert capabilities, display name from the
  // site's own og:site_name where the scrape carried one. That name belongs to
  // the scraped page's host alone: a candidate linking to a different site (a
  // label's own shop) must not borrow it — the display name is only written at
  // creation, so a borrowed name would mislabel that host for every later link.
  const linkHost = hostSourceForUrl(linkUrl)?.name;
  const displayName =
    linkHost !== undefined && linkHost === hostSourceForUrl(normalizedUrl)?.name
      ? candidate.sourceDisplayName
      : undefined;
  const sourceId =
    linkSource === "unknown"
      ? await hostnameSourceId(linkUrl, displayName)
      : await getSourceId(linkSource);

  const remindAt = await remindAtForScrapedRelease(candidate.releaseDate);

  const [inserted] = await db
    .insert(musicItems)
    .values({
      title: capitalize(candidate.title),
      normalizedTitle: normalize(candidate.title),
      itemType: candidate.itemType,
      artistId,
      listenStatus: overrides?.listenStatus ?? "to-listen",
      purchaseIntent: overrides?.purchaseIntent ?? "no",
      notes: composeNotes(overrides?.notes, candidate.sourceNote, candidate.description),
      artworkUrl: overrides?.artworkUrl ?? candidate.artworkUrl ?? null,
      label: overrides?.label ?? candidate.label ?? null,
      year: overrides?.year ?? candidate.year ?? null,
      country: overrides?.country ?? null,
      genre: overrides?.genre ?? candidate.genre ?? null,
      catalogueNumber: overrides?.catalogueNumber ?? null,
      musicbrainzReleaseId: overrides?.musicbrainzReleaseId ?? null,
      musicbrainzReleaseGroupId: overrides?.musicbrainzReleaseGroupId ?? null,
      musicbrainzArtistId: overrides?.musicbrainzArtistId ?? null,
      discogsReleaseId: overrides?.discogsReleaseId ?? null,
      discogsMasterId: overrides?.discogsMasterId ?? null,
      resolutionStatus: overrides?.resolutionStatus ?? null,
      resolutionAttemptedAt:
        overrides?.musicbrainzReleaseId || overrides?.discogsReleaseId ? new Date() : null,
      // Everything through this function came in as a URL, so "link" is the
      // honest default; the email ingest overrides it with "email".
      origin: overrides?.origin ?? "link",
      priceCents: overrides?.priceCents ?? candidate.priceCents ?? null,
      currency: overrides?.currency ?? candidate.currency,
      remindAt,
    })
    .returning({ id: musicItems.id });

  await db.insert(musicLinks).values({
    musicItemId: inserted.id,
    sourceId,
    url: linkUrl,
    isPrimary: true,
    // Marketplace links only — null for everything else, which keeps deduping
    // on the exact URL. See `marketplaceListingKey`.
    listingKey: marketplaceListingKey(linkUrl),
    metadata: candidate.embedMetadata ? JSON.stringify(candidate.embedMetadata) : null,
  });

  // A roundup entry's store links and its own content page are saved secondary
  // at insert — the listing URL stays primary. The active-service link thereby
  // exists immediately for most entries; the background gap-fill search only
  // runs for the rest. Unmodelled hosts save with a null source.
  for (const storeLink of candidate.storeLinks ?? []) {
    await saveLink(inserted.id, storeLink.url, storeLink.source);
  }
  if (candidate.contentPageUrl) {
    const contentSource = parseUrl(candidate.contentPageUrl).source;
    await saveLink(
      inserted.id,
      candidate.contentPageUrl,
      contentSource === "unknown" ? null : contentSource,
    );
  }

  const item = await fetchFullItem(inserted.id);
  if (!item) {
    throw new Error("Failed to fetch created item");
  }

  // Eagerly look up a secondary link on the active streaming service in the
  // background so it's ready by the time the item is viewed. Non-blocking —
  // never delays creation.
  enrichSecondaryLinkInBackground(inserted.id);
  // Same fire-and-forget terms for the notes: the best-ranked MusicBrainz
  // external link's first paragraph, when the item's notes need it.
  enrichNotesInBackground(inserted.id);
  queueSuggestionPrefetch(item);

  return item;
}

/**
 * The candidates a client explicitly picked, in selection order. Accepts both
 * the single `selectedCandidateId` (web link picker resubmits one at a time)
 * and the plural `selectedCandidateIds` (the share sheet's release picker
 * posts its whole selection in one request). Unknown ids are dropped — a
 * candidate list is regenerated per scrape, so a stale id just falls through
 * to the ambiguous flow again rather than erroring.
 */
function resolveSelectedCandidates(
  candidates: ReleaseCandidateInput[],
  overrides: Partial<CreateMusicItemInput> | undefined,
): ReleaseCandidateInput[] {
  const ids: string[] = [];
  if (overrides?.selectedCandidateId) ids.push(overrides.selectedCandidateId);
  for (const id of overrides?.selectedCandidateIds ?? []) {
    if (typeof id === "string" && id && !ids.includes(id)) ids.push(id);
  }

  return ids
    .map((id) => candidates.find((candidate) => candidate.candidateId === id))
    .filter((candidate): candidate is ReleaseCandidateInput => candidate != null);
}

/** The honest answer for a marketplace listing with no usable title and no slug evidence. */
const MARKETPLACE_NO_TITLE_MESSAGE = "This site blocks server requests — paste the listing title";

/**
 * The client-captured listing title, when it names something of its own.
 * Rejects the two shapes that carry no evidence: the URL itself (what the
 * "Title\nURL" split yields when no title line exists) and a bare site name
 * (what a still-loading page shares). `stripSiteSuffix` already answers empty
 * for the latter, and drops the site's name off a real title's end. The site's
 * name is the source's name ("eBay", "Wallapop"); the hostname's first label
 * says it too where no country subdomain stands in front (es.wallapop.com's
 * first label is "es", so the source name is what catches "Wallapop").
 */
function usableListingTitle(pageTitle: string | undefined, parsed: ParsedUrl): string | undefined {
  const trimmed = pageTitle?.trim();
  if (!trimmed) return undefined;

  // A URL posted as the title carries no evidence, whatever spelling it arrives
  // in. Comparing against the normalised URL would let slug-bearing and
  // tracking-param spellings through — the normaliser drops both — so reject
  // any whitespace-free value that parses as an http(s) URL outright.
  if (!/\s/.test(trimmed) && isValidUrl(trimmed)) {
    return undefined;
  }

  let hostLabel: string | undefined;
  try {
    hostLabel = new URL(parsed.normalizedUrl).hostname.replace(/^www\./, "").split(".")[0];
  } catch {
    hostLabel = undefined;
  }

  const stripped = stripSiteSuffix(trimmed, parsed.source);
  const usable = (hostLabel ? stripSiteSuffix(stripped, hostLabel) : stripped).trim();
  // The site suffix can hide the URL ("https://…/itm/123 | eBay"): the check
  // above saw whitespace and let it through, so re-check the stripped value —
  // a URL is never filed as the listing's evidence.
  if (!usable || (!/\s/.test(usable) && isValidUrl(usable))) return undefined;
  return usable;
}

/**
 * A marketplace listing: one copy of one release for sale, on a site that
 * blocks server fetches. The evidence is what the share client captured while
 * the page was loaded in the user's browser — the seller-written title — or,
 * failing that, the words the URL slug carries. The page itself is never
 * fetched.
 *
 * The extraction is the same one unknown pages get; the fallback is not: a
 * listing *is* one item for sale, so a usable raw title becomes a single
 * album-shaped candidate rather than the unknown path's "mix". With no usable
 * title and no slug evidence, the honest answer is to ask for the title.
 */
async function resolveMarketplaceListing(
  parsed: ParsedUrl,
  overrides?: Partial<CreateMusicItemInput>,
): Promise<ResolveOutput> {
  // The user's own title wins outright — the web form's recovery for a listing
  // shared with no title: one paste into the field that's already there.
  if (overrides?.title?.trim()) {
    return {
      normalizedUrl: parsed.normalizedUrl,
      source: parsed.source,
      candidates: [
        {
          title: overrides.title.trim(),
          artistName: overrides.artistName?.trim() || undefined,
          itemType: overrides.itemType ?? "album",
          artworkUrl: overrides.artworkUrl ?? null,
        },
      ],
    };
  }

  const title = usableListingTitle(overrides?.pageTitle, parsed);
  const evidenceText = title ?? parsed.slugText;

  let releases = evidenceText
    ? (await extractReleaseCandidatesFromWebText(parsed.normalizedUrl, evidenceText)).releases
    : [];

  if (releases.length === 0 && title) {
    releases = [
      {
        candidateId: buildCandidateId(undefined, title, 0),
        title,
        itemType: "album",
        isPrimary: true,
        evidence: "listing title",
      },
    ];
  }

  if (releases.length === 0) {
    throw new UnsupportedMusicLinkError(MARKETPLACE_NO_TITLE_MESSAGE);
  }

  // The marketplace URL stays the item's primary link — the place to buy it.
  // Candidates carry no page of their own, so no provenance note is stamped:
  // the link already says where the item came from.
  const candidates: ReleaseCandidateInput[] = releases.map((release) => ({
    candidateId: release.candidateId,
    title: release.title || "Untitled",
    artistName: release.artist,
    itemType: release.itemType ?? "album",
    confidence: release.confidence,
    evidence: release.evidence,
    isPrimary: release.isPrimary,
  }));

  const resolved = await selectReleaseCandidates(parsed, candidates, overrides);
  // A lot — several releases in one listing — dedupes per release, like a
  // round-up page: filing release A today must not block adding release B from
  // the same listing tomorrow. A single-release listing keeps the strong
  // listing-key short-circuit, which survives title drift between shares.
  return releases.length > 1 ? { ...resolved, listingNamesSeveralReleases: true } : resolved;
}

/**
 * One scraped release as a creation candidate. Entry-level evidence — the
 * entry's own art, prose, rank, label, store links — wins over page-level
 * metadata; the page's year/genre inference only fills gaps the entry leaves.
 * In listicle mode the scrape carries no page image at all: the OG banner is
 * the list's art, not any entry's.
 */
function mapReleaseCandidate(
  release: ExtractedReleaseCandidate,
  scraped: ScrapedMetadata | null,
  sourceNote: string | undefined,
  overrides?: Partial<CreateMusicItemInput>,
): ReleaseCandidateInput {
  const releaseLink = release.url ? parseUrl(release.url) : null;

  return {
    candidateId: release.candidateId,
    title: release.title || "Untitled",
    artistName: release.artist,
    itemType: release.itemType ?? "album",
    artworkUrl: overrides?.artworkUrl ?? release.artworkUrl ?? scraped?.imageUrl ?? null,
    confidence: release.confidence,
    evidence: release.evidence,
    isPrimary: release.isPrimary,
    ...(releaseLink ? { url: releaseLink.normalizedUrl, source: releaseLink.source } : {}),
    sourceNote,
    description: release.description ?? null,
    ...(release.rank !== undefined ? { rank: release.rank } : {}),
    ...(release.label ? { label: release.label } : {}),
    ...(release.storeLinks?.length ? { storeLinks: release.storeLinks } : {}),
    ...(release.contentPageUrl ? { contentPageUrl: release.contentPageUrl } : {}),
    ...(scraped?.year !== undefined ? { year: overrides?.year ?? scraped.year } : {}),
    ...(scraped?.genre ? { genre: overrides?.genre ?? scraped.genre } : {}),
    ...(scraped?.siteName ? { sourceDisplayName: scraped.siteName } : {}),
  };
}

/**
 * Flag candidates already in the library so the picker can premark them
 * "In your list" — a hint, not a gate: premarked rows stay selectable, and
 * insert-time skipping is unchanged. Mirrors the warn-mode library check:
 * items filed under these URLs seed the set (one batched fetch — on a re-share
 * of the same listing they are every previously added entry), then per-candidate
 * work-level matches accumulate within `DUPLICATE_MATCH_LIMIT`.
 */
async function premarkInLibrary(
  parsed: ParsedUrl,
  candidates: ReleaseCandidateInput[],
  overrides?: Partial<CreateMusicItemInput>,
): Promise<void> {
  const existingItems = await fetchItemsByUrls(
    [
      parsed.normalizedUrl,
      ...candidates.map((candidate) => candidate.url).filter((url): url is string => Boolean(url)),
    ],
    marketplaceListingKey(parsed.normalizedUrl),
  );
  const byId = new Map<number, MusicItemFull>(existingItems.map((item) => [item.id, item]));
  for (const candidate of candidates) {
    if (byId.size >= DUPLICATE_MATCH_LIMIT) break;
    const found = await findDuplicateItems(candidate.artistName, candidate.title, {
      musicbrainzReleaseId: overrides?.musicbrainzReleaseId,
      musicbrainzReleaseGroupId: overrides?.musicbrainzReleaseGroupId,
      discogsReleaseId: overrides?.discogsReleaseId,
      discogsMasterId: overrides?.discogsMasterId,
    });
    for (const item of found) byId.set(item.id, item);
  }

  const items = [...byId.values()];
  for (const candidate of candidates) {
    candidate.inLibrary = matchExistingItem(items, candidate) !== null;
  }
}

/**
 * The downstream half shared by the unknown-page, known-source roundup and
 * marketplace paths: the user's selection, their title override, the
 * primary-candidate pick, and the ambiguous picker when several releases
 * remain and none stood out.
 */
async function selectReleaseCandidates(
  parsed: ParsedUrl,
  extractedCandidates: ReleaseCandidateInput[],
  overrides?: Partial<CreateMusicItemInput>,
  pageFallback?: { artworkUrl?: string | null; sourceNote?: string; listicle?: boolean },
): Promise<ResolveOutput> {
  const selectedCandidates = resolveSelectedCandidates(extractedCandidates, overrides);

  if (selectedCandidates.length === 1) {
    const selectedCandidate = selectedCandidates[0]!;
    return {
      normalizedUrl: parsed.normalizedUrl,
      source: parsed.source,
      candidates: [
        {
          ...selectedCandidate,
          title: overrides?.title || selectedCandidate.title,
          artistName: overrides?.artistName || selectedCandidate.artistName,
          itemType: overrides?.itemType ?? selectedCandidate.itemType,
        },
      ],
    };
  }

  if (selectedCandidates.length > 1) {
    // Several releases picked from one page: create each as extracted. The
    // title/artist/itemType overrides are per-item corrections, so they only
    // make sense for a single selection and are ignored here.
    return {
      normalizedUrl: parsed.normalizedUrl,
      source: parsed.source,
      candidates: selectedCandidates,
    };
  }

  if (overrides?.title?.trim()) {
    return {
      normalizedUrl: parsed.normalizedUrl,
      source: parsed.source,
      candidates: [
        {
          title: overrides.title.trim(),
          artistName: overrides.artistName?.trim() || undefined,
          itemType: overrides?.itemType ?? "album",
          artworkUrl: overrides?.artworkUrl ?? pageFallback?.artworkUrl ?? null,
          sourceNote: pageFallback?.sourceNote,
        },
      ],
    };
  }

  // A listicle never promotes one entry: the listing URL is primary for every
  // pick, and choosing entries is the whole point — skip the primary guess.
  const primaryCandidate = pageFallback?.listicle
    ? null
    : pickPrimaryReleaseCandidate(
        parsed.normalizedUrl,
        extractedCandidates.map(toReleaseCandidate),
      );

  if (primaryCandidate) {
    const chosen = extractedCandidates.find(
      (candidate) => candidate.candidateId === primaryCandidate.candidateId,
    );
    if (chosen) {
      return {
        normalizedUrl: parsed.normalizedUrl,
        source: parsed.source,
        // The page mentioned others but is mainly about this release — it *is*
        // the release's page, so its own URL is the link to keep, and a
        // provenance note would only repeat what that link already says.
        candidates: [{ ...chosen, url: undefined, source: undefined, sourceNote: undefined }],
      };
    }
  }

  await premarkInLibrary(parsed, extractedCandidates, overrides);

  throw new AmbiguousLinkSelectionError({
    kind: "ambiguous_link",
    url: parsed.normalizedUrl,
    message: "This link mentions several releases. Pick one or more to add.",
    candidates: extractedCandidates.map(toReleaseCandidate),
  });
}

async function resolveReleaseCandidates(
  normalizedUrl: string,
  overrides?: Partial<CreateMusicItemInput>,
): Promise<ResolveOutput> {
  const parsed = parseUrl(normalizedUrl);

  // A marketplace without a bespoke scraper is never fetched: its pages block
  // server traffic, and the share client already captured what the page says.
  // A marketplace with a scraper of its own (the eBay enricher, say) takes
  // precedence through SOURCE_SCRAPERS below, exactly as Discogs does today.
  if (sourceIsMarketplace(parsed.source) && !SOURCE_SCRAPERS[parsed.source]) {
    return resolveMarketplaceListing(parsed, overrides);
  }

  const scraped = await scrapeUrl(parsed.normalizedUrl, parsed.source);

  if (parsed.source !== "unknown") {
    // A marketplace enricher that couldn't answer — unconfigured or failed —
    // falls back to the client-captured title, not to "Untitled".
    if (sourceIsMarketplace(parsed.source) && scraped === null) {
      return resolveMarketplaceListing(parsed, overrides);
    }

    const knownReleases = scraped?.releases ?? [];

    // A modelled source whose scrape named several releases is a roundup too
    // (a Pitchfork best-of list): route through the multi-candidate flow, with
    // the listing flag so URL dedupe runs per release, not per listing.
    if (knownReleases.length > 1) {
      const sourceNote = formatPageSourceNote(parsed.normalizedUrl, scraped?.pageTitle);
      const candidates = knownReleases.map((release) =>
        mapReleaseCandidate(release, scraped, sourceNote, overrides),
      );
      const resolved = await selectReleaseCandidates(parsed, candidates, overrides, {
        artworkUrl: scraped?.imageUrl ?? null,
        sourceNote,
        listicle: scraped?.listicle === true,
      });
      return { ...resolved, listingNamesSeveralReleases: true };
    }

    // One release (or none): the scrape's own candidate carries the entry's
    // prose, art and links where it has them — a story naming one release is
    // that release's item, the story URL still primary.
    const single = knownReleases[0];
    const title =
      overrides?.title ||
      single?.title ||
      scraped?.potentialTitle ||
      parsed.potentialTitle ||
      "Untitled";
    const artistName =
      overrides?.artistName || single?.artist || scraped?.potentialArtist || parsed.potentialArtist;

    return {
      normalizedUrl: scraped?.canonicalUrl || parsed.normalizedUrl,
      source: parsed.source,
      candidates: [
        {
          title,
          artistName,
          itemType: overrides?.itemType ?? single?.itemType ?? scraped?.itemType ?? "album",
          artworkUrl: overrides?.artworkUrl ?? single?.artworkUrl ?? scraped?.imageUrl ?? null,
          embedMetadata: scraped?.embedMetadata,
          releaseDate: scraped?.releaseDate,
          year: overrides?.year ?? scraped?.year,
          genre: overrides?.genre ?? scraped?.genre,
          label: overrides?.label ?? single?.label ?? scraped?.label,
          priceCents: overrides?.priceCents ?? scraped?.priceCents,
          currency: overrides?.currency ?? scraped?.currency,
          description: single?.description ?? null,
          ...(single?.storeLinks?.length ? { storeLinks: single.storeLinks } : {}),
          ...(single?.contentPageUrl ? { contentPageUrl: single.contentPageUrl } : {}),
          ...(scraped?.siteName ? { sourceDisplayName: scraped.siteName } : {}),
        },
      ],
    };
  }

  const releases = scraped?.releases ?? [];

  // A page naming several releases is a round-up, chart, or label page rather
  // than a release page: which page an item came off is worth keeping, so every
  // item created from it gets the page stamped on its notes. A page that named
  // just the one release needs no such note — its link says it all.
  const sourceNote =
    releases.length > 1
      ? formatPageSourceNote(parsed.normalizedUrl, scraped?.pageTitle)
      : undefined;

  const extractedCandidates = releases.map((release) =>
    mapReleaseCandidate(release, scraped, sourceNote, overrides),
  );

  if (extractedCandidates.length === 0) {
    // A null scrape means the page never answered; anything else named nothing
    // the extractor could use. Say which, rather than one message for both.
    throw new UnsupportedMusicLinkError(
      scraped === null
        ? "Couldn't fetch this link's page to read it"
        : "Couldn't extract a release from this link",
    );
  }

  return selectReleaseCandidates(parsed, extractedCandidates, overrides, {
    artworkUrl: scraped?.imageUrl ?? null,
    sourceNote,
    listicle: scraped?.listicle === true,
  });
}

// ---------------------------------------------------------------------------
// XState scraping machine
// ---------------------------------------------------------------------------

type ResolveOutput = {
  normalizedUrl: string;
  source: ReturnType<typeof parseUrl>["source"];
  candidates: ReleaseCandidateInput[];
  /**
   * True when a marketplace listing's own text named several releases — a lot.
   * The user's selection collapses the candidates to the picked ones before the
   * duplicate check runs, so their count can't say it later; this flag carries
   * the listing's nature through, so dedupe runs per release, not per listing.
   */
  listingNamesSeveralReleases?: boolean;
};

interface ScrapingMachineContext {
  url: string;
  overrides: Partial<CreateMusicItemInput> | undefined;
  resolvedUrl: string;
  resolvedSource: ReturnType<typeof parseUrl>["source"];
  candidates: ReleaseCandidateInput[];
  listingNamesSeveralReleases: boolean;
  existingItems: MusicItemFull[];
  results: CreateResult[];
  ambiguousPayload: AmbiguousLinkPayload | null;
  duplicateItems: MusicItemFull[] | null;
  warnOnDuplicate: boolean;
  forceDuplicate: boolean;
  error: Error | null;
}

const scrapingMachine = setup({
  types: {} as {
    context: ScrapingMachineContext;
    input: {
      url: string;
      overrides?: Partial<CreateMusicItemInput>;
      warnOnDuplicate?: boolean;
      forceDuplicate?: boolean;
    };
  },
  actors: {
    resolve: fromPromise<ResolveOutput, { url: string; overrides?: Partial<CreateMusicItemInput> }>(
      async ({ input }) => resolveReleaseCandidates(input.url, input.overrides),
    ),
    checkDuplicates: fromPromise<MusicItemFull[], { urls: string[]; listingKey?: string | null }>(
      async ({ input }) => fetchItemsByUrls(input.urls, input.listingKey),
    ),
    checkLibraryDuplicates: fromPromise<
      MusicItemFull[],
      {
        candidates: ReleaseCandidateInput[];
        existingItems: MusicItemFull[];
        overrides?: Partial<CreateMusicItemInput>;
      }
    >(async ({ input }) => {
      const { candidates, existingItems, overrides } = input;
      // Items already filed under this URL are duplicates by the strongest
      // signal there is, so they seed the set even when the resolved title has
      // drifted from what's stored.
      const byId = new Map<number, MusicItemFull>(existingItems.map((item) => [item.id, item]));
      for (const candidate of candidates) {
        if (byId.size >= DUPLICATE_MATCH_LIMIT) break;
        const found = await findDuplicateItems(candidate.artistName, candidate.title, {
          musicbrainzReleaseId: overrides?.musicbrainzReleaseId,
          musicbrainzReleaseGroupId: overrides?.musicbrainzReleaseGroupId,
          discogsReleaseId: overrides?.discogsReleaseId,
          discogsMasterId: overrides?.discogsMasterId,
        });
        for (const item of found) byId.set(item.id, item);
      }
      return [...byId.values()].slice(0, DUPLICATE_MATCH_LIMIT);
    }),
    insert: fromPromise<
      CreateResult[],
      {
        normalizedUrl: string;
        source: ReturnType<typeof parseUrl>["source"];
        candidates: ReleaseCandidateInput[];
        existingItems: MusicItemFull[];
        overrides?: Partial<CreateMusicItemInput>;
        forceDuplicate: boolean;
      }
    >(async ({ input }) => {
      const { normalizedUrl, source, candidates, existingItems: baseItems, overrides } = input;
      const existingItems = [...baseItems];
      const results: CreateResult[] = [];

      for (const candidate of candidates) {
        const existing = input.forceDuplicate ? null : matchExistingItem(existingItems, candidate);
        if (existing) {
          results.push({ item: existing, created: false });
          continue;
        }

        const item = await insertMusicItemWithLink(normalizedUrl, source, candidate, overrides);
        existingItems.push(item);
        results.push({ item, created: true });
      }

      return results;
    }),
  },
}).createMachine({
  context: ({ input }) => ({
    url: input.url,
    overrides: input.overrides,
    resolvedUrl: "",
    resolvedSource: "unknown" as ReturnType<typeof parseUrl>["source"],
    candidates: [],
    listingNamesSeveralReleases: false,
    existingItems: [],
    results: [],
    ambiguousPayload: null,
    duplicateItems: null,
    warnOnDuplicate: input.warnOnDuplicate === true,
    forceDuplicate: input.forceDuplicate === true,
    error: null,
  }),
  initial: "resolving",
  states: {
    resolving: {
      invoke: {
        src: "resolve",
        input: ({ context }) => ({ url: context.url, overrides: context.overrides }),
        onDone: {
          target: "checkingDuplicates",
          actions: assign(({ event }) => ({
            resolvedUrl: event.output.normalizedUrl,
            resolvedSource: event.output.source,
            candidates: event.output.candidates,
            listingNamesSeveralReleases: event.output.listingNamesSeveralReleases === true,
          })),
        },
        onError: [
          {
            guard: ({ event }) => event.error instanceof AmbiguousLinkSelectionError,
            target: "ambiguous",
            actions: assign(({ event }) => ({
              ambiguousPayload: (event.error as AmbiguousLinkSelectionError).payload,
            })),
          },
          {
            target: "failed",
            actions: assign(({ event }) => ({
              error: event.error instanceof Error ? event.error : new Error(String(event.error)),
            })),
          },
        ],
      },
    },
    checkingDuplicates: {
      invoke: {
        src: "checkDuplicates",
        input: ({ context }) => ({
          urls: [
            context.resolvedUrl,
            ...context.candidates
              .map((candidate) => candidate.url)
              .filter((url): url is string => Boolean(url)),
          ],
          // A marketplace listing dedupes on source + listing id, catching
          // every country-site variant of the same listing; null elsewhere.
          listingKey: marketplaceListingKey(context.resolvedUrl),
        }),
        onDone: [
          {
            // Warn mode: never short-circuit on a URL hit — re-adding a link
            // that's already filed should warn too, not silently return the
            // existing item.
            guard: ({ context }) => context.warnOnDuplicate && !context.forceDuplicate,
            target: "checkingLibraryDuplicates",
            actions: assign(({ event }) => ({ existingItems: event.output })),
          },
          {
            // Known source with an existing item — return it without inserting.
            // A forced add deliberately bypasses this to insert a second copy.
            // A lot bypasses it too: its releases dedupe one by one at insert,
            // so picking another release from the same listing still adds it.
            guard: ({ context, event }) =>
              context.resolvedSource !== "unknown" &&
              event.output.length > 0 &&
              !context.forceDuplicate &&
              !context.listingNamesSeveralReleases,
            target: "done",
            actions: assign(({ event }) => ({
              results: [{ item: event.output[0]!, created: false }],
            })),
          },
          {
            target: "inserting",
            actions: assign(({ event }) => ({ existingItems: event.output })),
          },
        ],
        onError: {
          target: "failed",
          actions: assign(({ event }) => ({
            error: event.error instanceof Error ? event.error : new Error(String(event.error)),
          })),
        },
      },
    },
    checkingLibraryDuplicates: {
      invoke: {
        src: "checkLibraryDuplicates",
        input: ({ context }) => ({
          candidates: context.candidates,
          existingItems: context.existingItems,
          overrides: context.overrides,
        }),
        onDone: [
          {
            guard: ({ event }) => event.output.length > 0,
            target: "duplicate",
            actions: assign(({ event }) => ({ duplicateItems: event.output })),
          },
          {
            target: "inserting",
          },
        ],
        onError: {
          target: "failed",
          actions: assign(({ event }) => ({
            error: event.error instanceof Error ? event.error : new Error(String(event.error)),
          })),
        },
      },
    },
    inserting: {
      invoke: {
        src: "insert",
        input: ({ context }) => ({
          normalizedUrl: context.resolvedUrl,
          source: context.resolvedSource,
          candidates: context.candidates,
          existingItems: context.existingItems,
          overrides: context.overrides,
          forceDuplicate: context.forceDuplicate,
        }),
        onDone: {
          target: "done",
          actions: assign(({ event }) => ({ results: event.output })),
        },
        onError: {
          target: "failed",
          actions: assign(({ event }) => ({
            error: event.error instanceof Error ? event.error : new Error(String(event.error)),
          })),
        },
      },
    },
    done: { type: "final" },
    ambiguous: { type: "final" },
    duplicate: { type: "final" },
    failed: { type: "final" },
  },
});

/**
 * Create a music item from a URL. Handles URL parsing, OG scraping,
 * artist resolution, and duplicate detection.
 *
 * Returns `{ created: false }` if the URL already exists in music_links.
 * With `warnOnDuplicate` it instead throws `DuplicateItemSelectionError` for
 * any match — URL or library-wide — unless `forceDuplicate` is also set.
 */
export async function createMusicItemFromUrl(
  url: string,
  overrides?: Partial<CreateMusicItemInput>,
  options?: DuplicateCheckOptions,
): Promise<CreateResult> {
  const results = await createMusicItemsFromUrl(url, overrides, options);
  const preferred = results.find((result) => result.created) ?? results[0];
  if (!preferred) {
    throw new Error("Failed to create music item");
  }

  return preferred;
}

/**
 * Create music items from a URL, returning results as an array.
 * Orchestrated via an XState machine with explicit states for resolving,
 * duplicate checking, and inserting.
 */
export async function createMusicItemsFromUrl(
  url: string,
  overrides?: Partial<CreateMusicItemInput>,
  options?: DuplicateCheckOptions,
): Promise<CreateResult[]> {
  if (!isValidUrl(url)) {
    throw new Error("Invalid URL");
  }

  const { normalizedUrl } = parseUrl(url);
  const actor = createActor(scrapingMachine, {
    input: {
      url: normalizedUrl,
      overrides,
      warnOnDuplicate: options?.warnOnDuplicate === true,
      forceDuplicate: options?.forceDuplicate === true,
    },
  });
  actor.start();

  const snapshot = await waitFor(
    actor,
    (state) =>
      state.matches("done") ||
      state.matches("ambiguous") ||
      state.matches("duplicate") ||
      state.matches("failed"),
  );

  actor.stop();

  if (snapshot.matches("ambiguous")) {
    throw new AmbiguousLinkSelectionError(snapshot.context.ambiguousPayload!);
  }

  if (snapshot.matches("duplicate")) {
    throw new DuplicateItemSelectionError({
      kind: "duplicate_item",
      url: normalizedUrl,
      message: "This looks like something already in your list.",
      items: snapshot.context.duplicateItems ?? [],
    });
  }

  if (snapshot.matches("failed")) {
    throw snapshot.context.error!;
  }

  return snapshot.context.results;
}
