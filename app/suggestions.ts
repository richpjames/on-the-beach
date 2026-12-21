import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { isVariousArtists } from "./artist-identity";
import { db } from "../adapters/db/index";
import { musicItems, artists, itemSuggestions } from "../adapters/db/schema";
import {
  fetchReleaseGroupIdForRelease,
  findSuggestedReleases,
  yearDistance,
  type SuggestedRelease,
} from "../adapters/musicbrainz/index";
import { checkSuggestionLink } from "./release-link-check";
import { getReleaseLengthPreference } from "./settings";
import { enqueueEnrichment } from "./enrichment-queue";
import { normalize } from "../domain/text";

// ---------------------------------------------------------------------------
// Suggestion prefetch
//
// Every artist with at least one 'to-listen' item should have up to
// SUGGESTION_TARGET pending suggestions (other releases by that artist, looked
// up on MusicBrainz) stored ahead of time, so that when an item is marked
// 'listened' the "you might also like" prompt has something to show
// instantly — and enough of it that the user gets a choice rather than a
// single take-it-or-leave-it release. The prefetch runs in three places:
//   1. Eagerly, fire-and-forget, when an item is created (music-item-creator)
//      — this covers the web add form and all ingest paths (share extension,
//      email, photo).
//   2. In bulk, via the hourly sweep started from hooks.server.ts, which
//      backfills artists whose items predate this feature and refills after
//      a suggestion is accepted or dismissed.
//   3. Indirectly, when a suggestion is accepted: the newly created item
//      re-enters path 1 and queues up the next release by that artist.
// ---------------------------------------------------------------------------

/**
 * How many pending suggestions an artist should have on file — and therefore
 * how many options the "you might also like" prompt offers. Artists with fewer
 * suggestible releases than this simply get what MusicBrainz has.
 */
export const SUGGESTION_TARGET = 3;

/**
 * How many ranked candidates to ask MusicBrainz for per slot to fill. Every
 * candidate must pass the listening-link gate before it is stored, and some
 * records have nowhere to hear them — the pool is the headroom to walk past
 * those and still fill the set.
 */
export const SUGGESTION_POOL_MULTIPLIER = 3;

/**
 * Cooldown after a lookup where every link check failed and nothing could be
 * stored. A failure is not a refusal — it may recover any minute — so this is
 * far shorter than the empty-lookup day. But it must outlast the hourly sweep:
 * a persistent failure (expired provider credentials, say) would otherwise
 * re-browse the artist's whole discography every hour, indefinitely.
 */
export const FAILED_CHECK_BACKOFF_MS = 6 * 60 * 60 * 1000;

interface ItemSummary {
  id: number;
  artist_name: string | null;
  year: number | null;
  musicbrainz_artist_id: string | null;
}

export interface StoredSuggestion {
  id: number;
  sourceItemId: number;
  title: string;
  artistName: string;
  itemType: string;
  year: number | null;
  musicbrainzReleaseId: string | null;
  musicbrainzReleaseGroupId: string | null;
  status: string;
  createdAt: Date;
}

/** All suggestion rows for an artist, matched on normalized name. */
async function suggestionsForArtist(artistName: string): Promise<StoredSuggestion[]> {
  const target = normalize(artistName);
  const rows = await db.select().from(itemSuggestions);
  return rows.filter((row) => normalize(row.artistName) === target);
}

/** The artist's pending suggestions, oldest first. */
export async function findPendingSuggestionsForArtist(
  artistName: string,
): Promise<StoredSuggestion[]> {
  const rows = await suggestionsForArtist(artistName);
  return rows.filter((row) => row.status === "pending").sort((a, b) => a.id - b.id);
}

/**
 * Resolve the pending suggestions to surface for an item, best first and at
 * most `limit` of them: those keyed to the item itself lead, and the artist's
 * other pending suggestions fill the remaining slots — items created before
 * the prefetch existed (or whose sibling triggered it) still get the
 * artist-level ones.
 *
 * When the item has a year, the combined set is then re-ordered by how close
 * each suggestion came out to it. The stored rows were ranked against whatever
 * item triggered the lookup, which for the artist-level ones is a sibling with
 * a year of its own — so without this the prompt for a 1972 record can lead
 * with the artist's 1989 comeback simply because that row was fetched first.
 * Ties keep the own-item-first order above.
 */
export async function findPendingSuggestionsForItem(
  itemId: number,
  limit = SUGGESTION_TARGET,
): Promise<StoredSuggestion[]> {
  const own = await db
    .select()
    .from(itemSuggestions)
    .where(and(eq(itemSuggestions.sourceItemId, itemId), eq(itemSuggestions.status, "pending")))
    .orderBy(itemSuggestions.id);

  const itemRow = await db
    .select({ artistName: artists.name, year: musicItems.year })
    .from(musicItems)
    .innerJoin(artists, eq(musicItems.artistId, artists.id))
    .where(eq(musicItems.id, itemId))
    .get();

  const forArtist = itemRow?.artistName
    ? await findPendingSuggestionsForArtist(itemRow.artistName)
    : [];

  const seen = new Set<number>();
  const combined: StoredSuggestion[] = [];
  for (const row of [...own, ...forArtist]) {
    if (seen.has(row.id)) continue;
    // Rows stored before compilations were excluded from the lookup.
    if (isVariousArtists(row.artistName)) continue;
    seen.add(row.id);
    combined.push(row);
  }

  const sourceYear = itemRow?.year ?? null;
  if (sourceYear !== null) {
    combined.sort((a, b) => yearDistance(a.year, sourceYear) - yearDistance(b.year, sourceYear));
  }
  return combined.slice(0, limit);
}

export type SuggestionFetchOutcome =
  // At least one new pending suggestion was stored.
  | "stored"
  // The artist already has a full set of pending suggestions — nothing to do.
  | "already-pending"
  // MusicBrainz has no untracked release to suggest; retried after a day.
  | "no-candidates"
  // The lookup failed (network, rate limit, blocked UA), or every link check
  // failed and nothing could be stored. Retried well before the 24h
  // no-candidates backoff — a failure is not a refusal — but failed checks
  // cool down for a few hours so a persistent one does not re-browse every
  // sweep.
  | "error"
  // No artist name, a compilation rather than a real artist, or the artist is
  // inside its backoff window (no-candidates or failed-check).
  | "skipped";

// Artists whose last lookup found nothing suggestible, or whose link checks
// all failed — don't hammer MusicBrainz for them on every attempt. Cleared on
// server restart. Lookup *throws* deliberately do not enter this map.
const lookupBackoff = new Map<string, number>();
const EMPTY_LOOKUP_BACKOFF_MS = 24 * 60 * 60 * 1000;

// One lookup per artist at a time. Without this, the on-demand lookup at
// state-change time can race the background prefetch fired at creation: both
// pass the "no pending suggestion" check and both insert a row. A concurrent
// caller joins the in-flight lookup instead.
const inFlightByArtist = new Map<string, Promise<SuggestionFetchOutcome>>();

/**
 * Look up extra releases by the item's artist on MusicBrainz and store them as
 * pending suggestions, topping the artist up to SUGGESTION_TARGET. Skips
 * artists that already have a full set and never re-suggests a release that is
 * already tracked or was previously suggested (accepted or dismissed). Only
 * releases with a listening link are stored — see ./release-link-check.ts.
 */
export async function fetchAndStoreSuggestion(item: ItemSummary): Promise<SuggestionFetchOutcome> {
  const artistName = item.artist_name;
  if (!artistName) return "skipped";
  // "Various Artists" is a placeholder, not an artist: its "discography" is
  // every compilation ever pressed, so suggesting from it is noise.
  if (isVariousArtists(artistName, item.musicbrainz_artist_id)) return "skipped";

  const artistKey = normalize(artistName);
  const inFlight = inFlightByArtist.get(artistKey);
  if (inFlight) return inFlight;

  const run = fetchAndStoreSuggestionLocked({ ...item, artist_name: artistName }, artistKey);
  inFlightByArtist.set(artistKey, run);
  try {
    return await run;
  } finally {
    inFlightByArtist.delete(artistKey);
  }
}

async function fetchAndStoreSuggestionLocked(
  item: ItemSummary & { artist_name: string },
  backoffKey: string,
): Promise<SuggestionFetchOutcome> {
  const backoffUntil = lookupBackoff.get(backoffKey);
  if (backoffUntil !== undefined && backoffUntil > Date.now()) {
    return "skipped";
  }

  try {
    const previousSuggestions = await suggestionsForArtist(item.artist_name);
    const pendingCount = previousSuggestions.filter((row) => row.status === "pending").length;
    const wanted = SUGGESTION_TARGET - pendingCount;
    if (wanted <= 0) {
      return "already-pending";
    }

    // Exclude anything already in the library — every artist, every listen
    // status. Title-only matching across artists can rarely block a legit
    // suggestion (self-titled albums, "Greatest Hits"), but a duplicate
    // suggestion is worse than a missed one.
    const libraryRows = await db
      .select({ normalizedTitle: musicItems.normalizedTitle })
      .from(musicItems);

    const trackedTitles = new Set(libraryRows.map((r) => r.normalizedTitle));

    // …and releases the user already saw suggested (dismissed or accepted).
    for (const row of previousSuggestions) {
      trackedTitles.add(row.title.toLowerCase().trim());
      trackedTitles.add(normalize(row.title));
    }

    const candidates = await findSuggestedReleases({
      mbArtistId: item.musicbrainz_artist_id,
      artistName: item.artist_name,
      trackedTitles,
      sourceYear: item.year,
      lengthPreference: await getReleaseLengthPreference(),
      limit: wanted * SUGGESTION_POOL_MULTIPLIER,
    });

    if (candidates.length === 0) {
      lookupBackoff.set(backoffKey, Date.now() + EMPTY_LOOKUP_BACKOFF_MS);
      return "no-candidates";
    }

    // A suggestion is offered unasked, so it must point somewhere the record
    // can actually be heard — the provider of choice carries it, or
    // MusicBrainz's external links do. Walk the ranking best-first and keep
    // the first `wanted` that pass; a check that failed is not a refusal —
    // it gets the short failure cooldown below, not the 24h write-off.
    const suggestions: SuggestedRelease[] = [];
    let checkFailed = false;
    for (const candidate of candidates) {
      if (suggestions.length >= wanted) break;
      const outcome = await checkSuggestionLink({
        title: candidate.title,
        artistName: item.artist_name,
        musicbrainzReleaseId: candidate.musicbrainzReleaseId,
        musicbrainzReleaseGroupId: candidate.musicbrainzReleaseGroupId,
      });
      if (outcome.kind === "found" || outcome.kind === "unchecked") {
        // Store as we go: an on-demand lookup that outruns its timeout still
        // leaves the prompt whatever has been verified so far, and a walk
        // that dies mid-way keeps the rows it already proved.
        await db.insert(itemSuggestions).values({
          sourceItemId: item.id,
          title: candidate.title,
          artistName: item.artist_name,
          itemType: candidate.itemType,
          year: candidate.year,
          musicbrainzReleaseId: candidate.musicbrainzReleaseId,
          musicbrainzReleaseGroupId: candidate.musicbrainzReleaseGroupId,
          status: "pending",
        });
        suggestions.push(candidate);
      } else if (outcome.kind === "failed") {
        checkFailed = true;
      }
    }

    if (suggestions.length === 0) {
      if (checkFailed) {
        lookupBackoff.set(backoffKey, Date.now() + FAILED_CHECK_BACKOFF_MS);
        return "error";
      }
      lookupBackoff.set(backoffKey, Date.now() + EMPTY_LOOKUP_BACKOFF_MS);
      return "no-candidates";
    }

    // An artist with fewer suggestible releases than we asked for would
    // otherwise be re-looked-up on every sweep for the slots nothing can
    // fill; the backoff makes that a daily retry instead. When some checks
    // passed, a failure leaves the backoff alone — the next sweep tops up
    // the remaining slots while it's fresh.
    if (!checkFailed) {
      if (suggestions.length < wanted) {
        lookupBackoff.set(backoffKey, Date.now() + EMPTY_LOOKUP_BACKOFF_MS);
      } else {
        lookupBackoff.delete(backoffKey);
      }
    }
    console.info("[suggestions] stored suggestions", {
      artist: item.artist_name,
      titles: suggestions.map((suggestion) => suggestion.title),
      sourceItemId: item.id,
      candidates: candidates.length,
    });
    return "stored";
  } catch (err) {
    console.error(
      `[suggestions] lookup failed for artist "${item.artist_name}" (item ${item.id}):`,
      err,
    );
    return "error";
  }
}

/**
 * Fire-and-forget prefetch for a freshly created item. Never throws and never
 * blocks the caller. No-ops under `OTB_DISABLE_EXTERNAL_LOOKUPS` (tests).
 */
export function fetchSuggestionInBackground(item: ItemSummary): void {
  if (process.env.OTB_DISABLE_EXTERNAL_LOOKUPS) return;

  void enqueueEnrichment(() => fetchAndStoreSuggestion(item)).catch((err) => {
    console.error("[suggestions] background prefetch failed for item", item.id, err);
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Resolve the suggestions for an item at state-change time, looking them up on
 * the spot when nothing was prefetched — e.g. the item was marked listened
 * seconds after being added (before the background prefetch finished), or the
 * earlier prefetch failed. Bounded so the status update stays responsive: on
 * timeout the prompt gets whatever the lookup has verified and stored so far,
 * and the lookup keeps running in the background for next time.
 *
 * Whatever was prefetched is used as-is, even if it's a single suggestion:
 * making the user wait on a live MusicBrainz round trip to pad the prompt out
 * to three options is a worse trade than showing the one we have.
 */
export async function ensureSuggestionsForItemNow(
  itemId: number,
  timeoutMs = 4_500,
): Promise<StoredSuggestion[]> {
  const prefetched = await findPendingSuggestionsForItem(itemId);
  if (prefetched.length > 0) return prefetched;

  if (process.env.OTB_DISABLE_EXTERNAL_LOOKUPS) return [];

  const itemRow = await db
    .select({
      artistName: artists.name,
      year: musicItems.year,
      mbArtistId: musicItems.musicbrainzArtistId,
    })
    .from(musicItems)
    .innerJoin(artists, eq(musicItems.artistId, artists.id))
    .where(eq(musicItems.id, itemId))
    .get();
  if (!itemRow?.artistName) return [];
  if (isVariousArtists(itemRow.artistName, itemRow.mbArtistId)) return [];

  console.info("[suggestions] no prefetched suggestion — looking up on demand", {
    itemId,
    artist: itemRow.artistName,
  });

  const lookup = fetchAndStoreSuggestion({
    id: itemId,
    artist_name: itemRow.artistName,
    year: itemRow.year,
    musicbrainz_artist_id: itemRow.mbArtistId,
  });
  const outcome = await Promise.race([lookup, sleep(timeoutMs).then(() => "timeout" as const)]);

  if (outcome === "timeout") {
    console.warn("[suggestions] on-demand lookup timed out; result will store in background", {
      itemId,
    });
    return findPendingSuggestionsForItem(itemId);
  }

  return findPendingSuggestionsForItem(itemId);
}

/**
 * Breathing room between artists on top of the shared MB request gate, which
 * paces every outbound request (~1/second) — an artist lookup now browses
 * several pages and link-checks its candidates, so the gate does the real
 * rate-limit work and this only keeps the sweep from monopolising it.
 */
function sweepThrottleMs(): number {
  const fromEnv = Number(process.env.OTB_SUGGESTION_SWEEP_THROTTLE_MS);
  return Number.isFinite(fromEnv) && fromEnv >= 0 ? fromEnv : 2_500;
}

/** How many release-group backfills one sweep will spend MB requests on. */
const BACKFILL_BATCH_SIZE = 25;

/**
 * Fill in `musicbrainzReleaseGroupId` for pending suggestions stored before it
 * was captured. Without it the prompt can only ask Cover Art Archive for the
 * exact pressing, which usually has no scan — and a pending suggestion sticks
 * around until it's accepted or dismissed, so these would otherwise stay
 * artwork-less indefinitely. Failures are left for the next sweep.
 */
export async function backfillSuggestionReleaseGroups(
  limit = BACKFILL_BATCH_SIZE,
): Promise<number> {
  if (process.env.OTB_DISABLE_EXTERNAL_LOOKUPS) return 0;

  const rows = await db
    .select({ id: itemSuggestions.id, releaseId: itemSuggestions.musicbrainzReleaseId })
    .from(itemSuggestions)
    .where(
      and(
        eq(itemSuggestions.status, "pending"),
        isNotNull(itemSuggestions.musicbrainzReleaseId),
        isNull(itemSuggestions.musicbrainzReleaseGroupId),
      ),
    )
    .limit(limit);

  let filled = 0;
  for (const row of rows) {
    if (!row.releaseId) continue;
    try {
      const groupId = await fetchReleaseGroupIdForRelease(row.releaseId);
      if (!groupId) continue;
      await db
        .update(itemSuggestions)
        .set({ musicbrainzReleaseGroupId: groupId })
        .where(eq(itemSuggestions.id, row.id));
      filled += 1;
    } catch (err) {
      console.error("[suggestions] release-group backfill failed for suggestion", row.id, err);
    }
  }

  if (filled > 0) {
    console.log(`[suggestions] backfilled release-group id for ${filled} suggestion(s)`);
  }
  return filled;
}

/**
 * Ensure every artist with at least one 'to-listen' item has a pending
 * suggestion ready. Runs on startup and hourly (see hooks.server.ts) so items
 * that predate the prefetch — or artists whose suggestion was just accepted
 * or dismissed — get one queued up in the background. Sequential and
 * throttled to respect MusicBrainz rate limits.
 */
export async function ensureSuggestionsForToListenArtists(): Promise<void> {
  if (process.env.OTB_DISABLE_EXTERNAL_LOOKUPS) return;

  // Suggestions already on file come first: an artist with a pending
  // suggestion is skipped below, so this is the only thing that gets their
  // artwork working. The shared MB request gate paces these.
  await backfillSuggestionReleaseGroups();

  const candidates = await db
    .selectDistinct({
      itemId: musicItems.id,
      artistName: artists.name,
      year: musicItems.year,
      mbArtistId: musicItems.musicbrainzArtistId,
    })
    .from(musicItems)
    .innerJoin(artists, eq(musicItems.artistId, artists.id))
    .where(eq(musicItems.listenStatus, "to-listen"))
    .orderBy(desc(musicItems.id));

  if (candidates.length === 0) return;

  const pendingRows = await db
    .select({ artistName: itemSuggestions.artistName })
    .from(itemSuggestions)
    .where(eq(itemSuggestions.status, "pending"));
  // Artists are only "covered" once they have a full set — one pending
  // suggestion on file is no longer enough now the prompt offers a choice.
  const pendingPerArtist = new Map<string, number>();
  for (const row of pendingRows) {
    const key = normalize(row.artistName);
    pendingPerArtist.set(key, (pendingPerArtist.get(key) ?? 0) + 1);
  }
  const covered = new Set(
    [...pendingPerArtist]
      .filter(([, count]) => count >= SUGGESTION_TARGET)
      .map(([artistKey]) => artistKey),
  );

  // Most recent to-listen item per artist represents that artist in the lookup.
  const perArtist = new Map<string, (typeof candidates)[number]>();
  for (const candidate of candidates) {
    if (isVariousArtists(candidate.artistName, candidate.mbArtistId)) continue;
    const key = normalize(candidate.artistName);
    if (!perArtist.has(key)) perArtist.set(key, candidate);
  }

  const now = Date.now();
  let fetched = 0;
  const outcomes: Record<string, number> = {};
  for (const [key, candidate] of perArtist) {
    if (covered.has(key)) continue;
    const backoffUntil = lookupBackoff.get(key);
    if (backoffUntil !== undefined && backoffUntil > now) continue;

    if (fetched > 0) await sleep(sweepThrottleMs());
    fetched += 1;

    const outcome = await fetchAndStoreSuggestion({
      id: candidate.itemId,
      artist_name: candidate.artistName,
      year: candidate.year,
      musicbrainz_artist_id: candidate.mbArtistId,
    });
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  }

  if (fetched > 0) {
    console.log(`[suggestions] sweep looked up ${fetched} artist(s):`, outcomes);
  }
}

/** Test hook: forget lookup backoff state. */
export function __clearSuggestionSweepBackoff(): void {
  lookupBackoff.clear();
}
