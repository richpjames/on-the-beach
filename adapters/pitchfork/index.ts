/**
 * The Pitchfork adapter. A review page tells you who and what it is about in
 * two places: the OG title ("{Artist}: {Album} Album Review | Pitchfork") and
 * a JSON-LD Review record naming the reviewed MusicRelease directly. JSON-LD
 * wins where the two disagree — it is structured, not pattern-matched.
 *
 * Every other path on the site is a story: a best-of list parses as a roundup
 * (every entry a candidate), a story naming one release is that release's
 * item, and a story naming none is filed as a mix under its own title — the
 * way radio episodes are.
 */
import {
  extractImageFromJsonLdValue,
  extractName,
  firstDefined,
  getString,
  getTypeText,
  hasScrapedMetadata,
  isRecord,
  parseJsonLdScripts,
  parseOgTags,
  type OgData,
  type ScrapedMetadata,
} from "../web/html-metadata";
import { fetchPageHtml, MAX_HEAD_BYTES } from "../web/fetch-page";
import { ogFallbackCandidate } from "../web/index";
import {
  extractRoundup,
  fetchRoundupHtml,
  listicleMetadata,
  roundupCandidate,
} from "../web/roundup-extractor";

// Pitchfork og:title is "{Artist}: {Album} Album Review | Pitchfork".
// For multi-artist reviews it's "{Artist1} / {Artist2}: {Album} ...".
export function parsePitchforkOg(og: OgData): ScrapedMetadata {
  const rawTitle = og.ogTitle || og.title || "";
  const stripped = rawTitle
    .replace(/\s*\|\s*Pitchfork\s*$/i, "")
    .replace(/\s+Album\s+Review\s*$/i, "")
    .replace(/\s+EP\s+Review\s*$/i, "")
    .trim();

  const colonIdx = stripped.indexOf(":");
  if (colonIdx > 0) {
    const artist = stripped
      .slice(0, colonIdx)
      .replace(/\s*\/\s*/g, ", ")
      .trim();
    const title = stripped.slice(colonIdx + 1).trim();
    return {
      potentialArtist: artist || undefined,
      potentialTitle: title || undefined,
      imageUrl: og.ogImage,
      itemType: "album",
    };
  }

  return {
    potentialTitle: stripped || undefined,
    imageUrl: og.ogImage,
    itemType: "album",
  };
}

function extractArtistsFromJsonLdValue(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const names = value
      .map((item) => extractName(item))
      .filter((name): name is string => Boolean(name));
    return names.length ? names.join(", ") : undefined;
  }
  return extractName(value);
}

function extractYearFromJsonLdValue(value: unknown): number | undefined {
  const str = getString(value);
  if (!str) return undefined;
  const match = str.match(/\b(19|20)\d{2}\b/);
  if (!match) return undefined;
  const year = Number.parseInt(match[0], 10);
  return Number.isFinite(year) ? year : undefined;
}

export function parsePitchforkJsonLd(html: string): ScrapedMetadata {
  const entries = parseJsonLdScripts(html);

  for (const entry of entries) {
    const typeText = getTypeText(entry["@type"]);
    if (!/review/i.test(typeText)) continue;

    const reviewed = entry.itemReviewed;
    if (!isRecord(reviewed)) continue;

    const reviewedType = getTypeText(reviewed["@type"]);
    if (!/musicalbum|musicrelease/i.test(reviewedType)) continue;

    const potentialTitle = getString(reviewed.name);
    const potentialArtist = extractArtistsFromJsonLdValue(reviewed.byArtist);
    const imageUrl =
      extractImageFromJsonLdValue(reviewed.image) ?? extractImageFromJsonLdValue(entry.image);
    const year = extractYearFromJsonLdValue(reviewed.datePublished);

    if (potentialArtist || potentialTitle || imageUrl || year !== undefined) {
      return {
        potentialArtist,
        potentialTitle,
        imageUrl,
        year,
        itemType: "album",
      };
    }
  }

  return {};
}

/** Scrape a Pitchfork review: OG title and JSON-LD Review, merged. */
async function scrapePitchforkReview(
  url: string,
  timeoutMs: number,
): Promise<ScrapedMetadata | null> {
  const html = await fetchPageHtml(url, timeoutMs, { maxBytes: MAX_HEAD_BYTES, stopAt: "</head>" });
  if (html === null) return null;

  const ogResult = parsePitchforkOg(parseOgTags(html));
  const jsonLd = parsePitchforkJsonLd(html);
  const merged: ScrapedMetadata = {
    potentialArtist: firstDefined(jsonLd.potentialArtist, ogResult.potentialArtist),
    potentialTitle: firstDefined(jsonLd.potentialTitle, ogResult.potentialTitle),
    imageUrl: firstDefined(jsonLd.imageUrl, ogResult.imageUrl),
    year: jsonLd.year ?? ogResult.year,
    itemType: ogResult.itemType ?? "album",
  };
  return hasScrapedMetadata(merged) ? merged : null;
}

/**
 * Scrape a Pitchfork story — anything that isn't an album review. A best-of
 * list reads as a roundup: every entry a candidate, the story URL primary.
 * A story naming exactly one release is that release's item (story URL still
 * primary — the article is what was shared). A story naming none — or entries
 * without editorial prose — degrades to the OG fallback: the article itself,
 * filed as a mix.
 */
async function scrapePitchforkStory(url: string): Promise<ScrapedMetadata | null> {
  const html = await fetchRoundupHtml(url);
  if (html === null) return null;

  const og = parseOgTags(html);
  const { entries, listicle } = await extractRoundup(html, url);

  if (listicle) return listicleMetadata(entries, og, url);

  if (entries.length === 1) {
    const entry = entries[0]!;
    return {
      potentialArtist: entry.artist,
      potentialTitle: entry.title,
      itemType: entry.itemType,
      imageUrl: entry.artworkUrl ?? og.ogImage,
      releases: [roundupCandidate(entry, 0)],
      pageTitle: og.ogTitle || og.title,
      siteName: og.ogSiteName,
    };
  }

  const fallback = ogFallbackCandidate(og);
  if (!fallback) return null;
  return {
    potentialTitle: fallback.title,
    itemType: "mix",
    imageUrl: og.ogImage,
    releases: [fallback],
    pageTitle: og.ogTitle || og.title,
    siteName: og.ogSiteName,
  };
}

/**
 * Scrape any Pitchfork URL: album reviews keep the head-only OG/JSON-LD
 * scrape; every other path runs the story scrape.
 */
export async function scrapePitchfork(
  url: string,
  timeoutMs: number,
): Promise<ScrapedMetadata | null> {
  let pathname = "";
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = "";
  }
  if (pathname.startsWith("/reviews/albums/")) {
    return scrapePitchforkReview(url, timeoutMs);
  }
  return scrapePitchforkStory(url);
}
