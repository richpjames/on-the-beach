/**
 * Reading a roundup/list: discrete release-headed entries, each with its own
 * editorial prose, cover art, rank, label and store links.
 *
 * Deterministic first — Pitchfork's current markup (and any page that separates
 * entries with `<hr>` or repeats "Artist: Title" headings) parses with zero LLM:
 * exact prose, exact links, exact art. A per-entry model fallback recovers
 * entries the split can't read, concurrency-capped; a failed entry degrades
 * alone, not the whole page.
 *
 * Listicle mode is a structure gate, not a hostname one: ≥2 release-headed
 * entries whose scoped blocks carry editorial prose. A catalogue of product
 * rows (no prose) or a bio that merely mentions releases in flowing prose never
 * qualifies — those keep the generic flow. See the design doc
 * `docs/plans/2026-12-08-roundup-list-ingest-design.md`.
 */
import type { ItemType, SourceName, StoreLink } from "../../domain/types";
import { structuralItemType } from "../../domain/item-types";
import { hostSourceForUrl, stripTrackingParams } from "../../domain/host-source";
import { appleMusicAlbumUrl } from "../../domain/apple-music";
import { isAtLeastASentence } from "../../domain/link-sources";
import { inferGenreFromTitle, inferYearFromTitle } from "../../domain/roundup";
import { completeJsonPrompt } from "../ai/complete";
import { isAiConfigured } from "../ai/config";
import { parseUrl } from "../registry";
import { decodeHtmlEntities, type OgData, type ScrapedMetadata } from "./html-metadata";
import { buildCandidateId, type ExtractedReleaseCandidate } from "./link-extractor";
import { fetchPageHtml, MAX_REVIEW_BYTES } from "./fetch-page";

/** A list can sit a third of a megabyte into the document — read the whole body. */
export const ROUNDUP_FETCH_TIMEOUT_MS = 20_000;

/** Per-entry fallback calls run this many at a time. */
const FALLBACK_CONCURRENCY = 5;
/** Bound the fallback so a malformed page can't fan out without limit. */
const MAX_FALLBACK_ENTRIES = 40;

const MAX_ENTRY_TEXT_CHARS = 6_000;

/** One parsed entry. `description` is null when the page offers no scoped prose. */
export interface RoundupEntry {
  artist?: string;
  title: string;
  itemType: ItemType;
  rank?: number;
  description: string | null;
  artworkUrl?: string;
  label?: string;
  storeLinks: StoreLink[];
  contentPageUrl?: string;
}

export interface RoundupExtraction {
  entries: RoundupEntry[];
  /** ≥2 release-headed entries with scoped editorial prose. */
  listicle: boolean;
}

// ---------------------------------------------------------------------------
// Small HTML helpers
// ---------------------------------------------------------------------------

/** Visible content only — scripts, styles and the site's chrome are not entries. */
function stripNonContent(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<(header|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
}

/** Visible text: tags stripped, entities decoded, whitespace collapsed. */
function textOf(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** One attribute off a tag's attribute list — `href`, not `data-offer-url`. */
function readAttr(attrs: string, name: string): string | undefined {
  const match = attrs.match(
    new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"),
  );
  if (!match) return undefined;
  return match[1] ?? match[2] ?? match[3];
}

const FIGURE_PATTERN = /<figure\b[^>]*>[\s\S]*?<\/figure>/gi;
const PARAGRAPH_PATTERN = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
const ANCHOR_OPEN_PATTERN = /<a\b([^>]*)>/gi;

function removeFigures(html: string): string {
  return html.replace(FIGURE_PATTERN, " ");
}

// ---------------------------------------------------------------------------
// Entry split
// ---------------------------------------------------------------------------

function hrSegments(cleaned: string): string[] {
  const hrs = [...cleaned.matchAll(/<hr\b[^>]*>/gi)].map((m) => m.index ?? 0);
  if (hrs.length < 2) return [];
  const segments: string[] = [];
  // The head before the first rule and the tail after the last one count too:
  // a page separating N entries with N-1 rules keeps its first and last entry.
  // Each joins the split bounded at its own entry's lead block — masthead, dek
  // and footer stay out — and only when it carries a release-naming heading, so
  // a page's title/dek and footer never become phantom entries or fallback calls.
  const head = cleaned.slice(0, hrs[0]);
  const headStart = releaseHeadingStart(head)?.start;
  if (headStart !== undefined) segments.push(head.slice(headStart));
  for (let i = 0; i < hrs.length - 1; i += 1) {
    segments.push(cleaned.slice(hrs[i], hrs[i + 1]));
  }
  const tail = cleaned.slice(hrs[hrs.length - 1]);
  const tailStart = releaseHeadingStart(tail)?.start;
  if (tailStart !== undefined) segments.push(tail.slice(tailStart));
  return segments;
}

/**
 * A figure or standalone rank number sitting immediately above a heading —
 * the lead block of the entry that heading names, not the previous entry's.
 * The figure body is tempered so one figure's match can never stretch across
 * another figure's opening and swallow the entries between.
 */
const LEAD_BLOCK_PATTERN =
  /(?:<figure\b[^>]*>(?:(?!<figure\b)[\s\S])*?<\/figure>|<(?:div|h[1-6])\b[^>]*>\s*#?\d{1,3}[.)]?\s*<\/(?:div|h[1-6])>|\s)+$/i;

/**
 * Every release-naming h2/h3's offset. The colon structure is what marks a
 * heading as release-naming rather than a section title; a bare number is a
 * rank, not a name.
 */
function releaseHeadingStarts(cleaned: string): number[] {
  const starts: number[] = [];
  for (const m of cleaned.matchAll(/<h([23])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const text = textOf(m[2] ?? "");
    if (!text || /^#?\d{1,3}[.)]?$/.test(text)) continue;
    if (!text.includes(":")) continue;
    starts.push(m.index ?? 0);
  }
  return starts;
}

/**
 * Heading-driven split for pages whose rules don't separate every entry: each
 * "Artist: Title" h2/h3 starts an entry that runs to the next such heading. A
 * figure or rank placed above its heading is pulled back into its own segment,
 * so art and rank stay with the release they belong to.
 */
function headingSegments(cleaned: string, starts: number[]): string[] {
  if (starts.length < 2) return [];
  const extended = starts.map((start) => {
    const lead = cleaned.slice(0, start).match(LEAD_BLOCK_PATTERN);
    return lead ? start - lead[0].length : start;
  });
  const segments: string[] = [];
  for (let i = 0; i < extended.length; i += 1) {
    segments.push(cleaned.slice(extended[i], extended[i + 1] ?? cleaned.length));
  }
  return segments;
}

// ---------------------------------------------------------------------------
// Entry parse
// ---------------------------------------------------------------------------

/** The largest sensible srcset candidate, else the img's src. */
function figureArtwork(figure: string): string | undefined {
  const img = figure.match(/<img\b[^>]*>/i)?.[0];
  if (!img) return undefined;
  const srcset = readAttr(img, "srcset");
  if (srcset) {
    let best: { url: string; width: number } | null = null;
    // URLs carry no spaces (percent-encoded), so `\S+` captures one whole even
    // when it contains commas (`w_120,c_limit`); the descriptor is the `Nw` after it.
    for (const m of srcset.matchAll(/(\S+)\s+(\d+(?:\.\d+)?)w\b/g)) {
      const width = Number.parseFloat(m[2] ?? "0");
      // The compact srcset form ("a.jpg 300w,b.jpg 600w") leaves the candidate
      // separator comma stuck to the next URL — it is not part of the path.
      const url = (m[1] ?? "").replace(/^,+/, "");
      if (url && (!best || width > best.width)) best = { url, width };
    }
    if (best?.url) return decodeHtmlEntities(best.url);
  }
  const src = readAttr(img, "src");
  return src ? decodeHtmlEntities(src) : undefined;
}

/** The entry caption — figcaption, else the figure's last paragraph ("Self-released"). */
function figureCaption(figure: string): string | undefined {
  const figcaption = figure.match(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i);
  if (figcaption) {
    const text = textOf(figcaption[1] ?? "");
    if (text) return text;
  }
  const paragraphs = [...figure.matchAll(PARAGRAPH_PATTERN)];
  const last = paragraphs[paragraphs.length - 1];
  if (last) {
    const text = textOf(last[1] ?? "");
    if (text) return text;
  }
  return undefined;
}

/**
 * The first non-numeric h2/h3 that names a release, and where its entry begins
 * — the heading pulled back over any figure/rank lead block. The colon is the
 * release-naming gate on both splits: "Introduction" heads a section, not a
 * release, whether or not an `<hr>` set it apart.
 */
function releaseHeadingStart(segment: string): { text: string; start: number } | null {
  for (const m of segment.matchAll(/<h([23])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const text = textOf(m[2] ?? "");
    if (!text || /^#?\d{1,3}[.)]?$/.test(text)) continue;
    if (!text.includes(":")) continue;
    const start = m.index ?? 0;
    const lead = segment.slice(0, start).match(LEAD_BLOCK_PATTERN);
    return { text, start: lead ? start - lead[0].length : start };
  }
  return null;
}

/** The release name a segment's first release-naming heading carries. */
function releaseHeading(segment: string): string | null {
  return releaseHeadingStart(segment)?.text ?? null;
}

/** A rank from a leading "N." in the heading, or a standalone numeric heading. */
function entryRank(segment: string, headingText: string): { rank?: number; headingText: string } {
  const leading = headingText.match(/^#?(\d{1,3})[.)]\s+(.*)$/);
  if (leading) {
    return { rank: Number.parseInt(leading[1] ?? "", 10), headingText: leading[2] ?? "" };
  }
  const numeric = segment.match(/<(?:div|h[1-6])\b[^>]*>\s*#?(\d{1,3})[.)]?\s*<\/(?:div|h[1-6])>/i);
  if (numeric) return { rank: Number.parseInt(numeric[1] ?? "", 10), headingText };
  return { headingText };
}

const COMMERCE_PREFIX = /^(?:listen\s*\/\s*buy|listen|buy|stream|purchase|get it|watch|order)\b/i;

/**
 * A paragraph is editorial prose when it carries words of its own — not just a
 * row of links — and isn't a Listen/Buy commerce block. Captions live in figures
 * and never reach here.
 */
function isEditorialProse(inner: string): boolean {
  const text = textOf(inner);
  if (!text) return false;
  const nonAnchorText = textOf(inner.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, " "));
  // A paragraph that is only links carries no prose.
  if (!nonAnchorText) return false;
  // The Listen/Buy block: commerce prefix and anchors.
  return !(/<a\b/i.test(inner) && COMMERCE_PREFIX.test(text));
}

/** The entry's editorial paragraphs — captions and Listen/Buy blocks excluded. */
function entryProse(segment: string): string[] {
  const noFigures = removeFigures(segment);
  const paragraphs: string[] = [];
  for (const m of noFigures.matchAll(PARAGRAPH_PATTERN)) {
    const inner = m[1] ?? "";
    if (isEditorialProse(inner)) paragraphs.push(textOf(inner));
  }
  return paragraphs;
}

/**
 * The markup with editorial prose paragraphs blanked out. Prose links point at
 * other records and press/social pages, not this entry's stores — collecting
 * them would file another album's Bandcamp as this one's, or a staff page as its
 * content page. Commerce blocks, link-only rows and bare anchors stay.
 */
function withoutProseParagraphs(html: string): string {
  return html.replace(PARAGRAPH_PATTERN, (whole, inner: string) =>
    isEditorialProse(inner) ? " " : whole,
  );
}

function isSameSite(url: string, pageUrl: string): boolean {
  const pageName = hostSourceForUrl(pageUrl)?.name ?? null;
  const anchorName = hostSourceForUrl(url)?.name ?? null;
  if (pageName && anchorName) return pageName === anchorName;
  try {
    const pageHost = new URL(pageUrl).hostname.toLowerCase().replace(/^www\./, "");
    const anchorHost = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    return pageHost === anchorHost;
  } catch {
    return false;
  }
}

/** Every store link per entry, plus the entry's own content page on the site. */
function entryLinks(
  segment: string,
  pageUrl: string,
): { storeLinks: StoreLink[]; contentPageUrl?: string } {
  const linkMarkup = withoutProseParagraphs(removeFigures(segment));
  const storeLinks: StoreLink[] = [];
  const seen = new Set<string>();
  const pageWithoutTracking = stripTrackingParams(pageUrl);
  let contentPageUrl: string | undefined;

  for (const m of linkMarkup.matchAll(ANCHOR_OPEN_PATTERN)) {
    const href = readAttr(m[1] ?? "", "href");
    if (!href) continue;
    let resolved: URL;
    try {
      resolved = new URL(decodeHtmlEntities(href), pageUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") continue;
    resolved.hash = "";
    const url = resolved.toString();
    if (url === pageUrl) continue;

    if (isSameSite(url, pageUrl)) {
      // Never the listing itself — a self-link differing only by tracking
      // params would otherwise be saved as a duplicate of the primary link.
      const cleanedSameSite = stripTrackingParams(url);
      if (cleanedSameSite === pageWithoutTracking) continue;
      // The entry's own review/content page stays secondary; the first one wins.
      if (!contentPageUrl) contentPageUrl = cleanedSameSite;
      continue;
    }

    let cleaned = stripTrackingParams(url);
    const parsed = parseUrl(cleaned);
    const source: SourceName | null = parsed.source === "unknown" ? null : parsed.source;
    // An Apple track deep-link (?i=) reduces to the album it belongs to.
    if (source === "apple_music") cleaned = appleMusicAlbumUrl(cleaned) ?? cleaned;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    storeLinks.push({ url: cleaned, source });
  }

  return { storeLinks, contentPageUrl };
}

/**
 * Parse one entry segment deterministically, or null when it names no release.
 * Pure: no network, no LLM — the same markup always reads the same way.
 */
export function parseRoundupEntry(segment: string, pageUrl: string): RoundupEntry | null {
  const heading = releaseHeading(segment);
  if (!heading) return null;

  const { rank, headingText } = entryRank(segment, heading);
  const colonIdx = headingText.indexOf(":");
  const artist = colonIdx > 0 ? headingText.slice(0, colonIdx).trim() : undefined;
  const title = (colonIdx > 0 ? headingText.slice(colonIdx + 1) : headingText).trim();
  if (!title) return null;

  const figure = segment.match(FIGURE_PATTERN)?.[0];
  const prose = entryProse(segment);
  const { storeLinks, contentPageUrl } = entryLinks(segment, pageUrl);

  // Art must be an absolute http(s) URL: lazy-load placeholders (data:) and
  // root-relative srcs would otherwise be stored verbatim and never render.
  let artworkUrl: string | undefined;
  const rawArtwork = figure ? figureArtwork(figure) : undefined;
  if (rawArtwork) {
    try {
      const resolved = new URL(rawArtwork, pageUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        artworkUrl = resolved.toString();
      }
    } catch {
      // An unresolvable src is no art at all.
    }
  }

  return {
    ...(artist ? { artist } : {}),
    title,
    itemType: structuralItemType({ artist, title, text: `${headingText} ${prose.join(" ")}` }),
    ...(rank !== undefined && Number.isFinite(rank) ? { rank } : {}),
    description: prose.length ? prose.join("\n\n") : null,
    ...(artworkUrl ? { artworkUrl } : {}),
    ...(figure ? { label: figureCaption(figure) } : {}),
    storeLinks,
    ...(contentPageUrl ? { contentPageUrl } : {}),
  };
}

// ---------------------------------------------------------------------------
// Per-entry model fallback
// ---------------------------------------------------------------------------

const ROUNDUP_ENTRY_PROMPT =
  "You are reading one entry of a music roundup/list. " +
  "Respond with JSON only: " +
  '{"artist":"string|null","title":"string|null","itemType":"album|ep|single|track|mix|compilation|null","description":"string|null"}. ' +
  "The artist and title name the one release this entry is about; split an 'Artist: Title' heading on the first colon. " +
  "itemType: a various-artists credit is 'compilation'; an explicit EP is 'ep'; a continuous DJ mix, radio show or episode is 'mix'; otherwise 'album'. " +
  "description is the entry's editorial prose quoted VERBATIM as one contiguous block scoped to this entry — " +
  "null when the entry offers none. A sentence merely mentioning a release in flowing prose is NOT a description. " +
  "Do not invent a release. Return null title when the entry names no concrete release.";

interface LlmEntry {
  artist?: string;
  title?: string;
  itemType?: ItemType;
  description?: string | null;
}

function parseLlmEntry(raw: string): LlmEntry | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  try {
    const parsed = JSON.parse(fenced ? (fenced[1] ?? "") : trimmed) as Record<string, unknown>;
    const title = typeof parsed.title === "string" ? parsed.title.trim() : "";
    if (!title || title.toLowerCase() === "null") return null;
    const artist =
      typeof parsed.artist === "string" &&
      parsed.artist.trim() &&
      parsed.artist.toLowerCase() !== "null"
        ? parsed.artist.trim()
        : undefined;
    const itemType = normalizeItemType(parsed.itemType);
    const description =
      typeof parsed.description === "string" &&
      parsed.description.trim() &&
      parsed.description.toLowerCase() !== "null"
        ? parsed.description.trim()
        : null;
    return { artist, title, itemType, description };
  } catch {
    return null;
  }
}

function normalizeItemType(value: unknown): ItemType | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "album":
      return "album";
    case "ep":
      return "ep";
    case "single":
      return "single";
    case "track":
      return "track";
    case "mix":
    case "mixtape":
      return "mix";
    case "compilation":
      return "compilation";
    default:
      return undefined;
  }
}

async function recoverEntry(blockText: string, pageUrl: string): Promise<RoundupEntry | null> {
  if (!isAiConfigured()) return null;
  const snippet = blockText.trim().slice(0, MAX_ENTRY_TEXT_CHARS);
  if (!snippet) return null;
  try {
    // The shared AI seam: whichever provider/model the environment names,
    // temperature 0, no retries — a failed entry degrades alone below.
    const text = await completeJsonPrompt(
      "link",
      `${ROUNDUP_ENTRY_PROMPT}\n\nURL: ${pageUrl}\n\nEntry:\n${snippet}`,
      undefined,
      { operationName: "extract-release-from-roundup-entry" },
    );
    if (!text) return null;
    const parsed = parseLlmEntry(text);
    if (!parsed?.title) return null;
    return {
      ...(parsed.artist ? { artist: parsed.artist } : {}),
      title: parsed.title,
      itemType:
        parsed.itemType ??
        structuralItemType({
          artist: parsed.artist,
          title: parsed.title,
          text: parsed.description ?? "",
        }),
      description: parsed.description ?? null,
      storeLinks: [],
    };
  } catch (err) {
    // A failed entry degrades alone — the page's other entries still stand.
    console.error("[roundup] per-entry extraction failed:", err);
    return null;
  }
}

/** One answer per block, in block order — null where the recovery named nothing. */
async function recoverEntries(blocks: string[], pageUrl: string): Promise<(RoundupEntry | null)[]> {
  const capped = blocks.slice(0, MAX_FALLBACK_ENTRIES);
  const recovered: (RoundupEntry | null)[] = [];
  for (let i = 0; i < capped.length; i += FALLBACK_CONCURRENCY) {
    const batch = capped.slice(i, i + FALLBACK_CONCURRENCY);
    const results = await Promise.all(batch.map((block) => recoverEntry(textOf(block), pageUrl)));
    recovered.push(...results);
  }
  return recovered;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/**
 * Read a page's roundup entries: deterministic split first, per-entry model
 * fallback for blocks the split can't read (only once ≥2 entries parsed, so an
 * ordinary article costs nothing here). The listicle gate counts entries whose
 * scoped prose reads as at least a sentence.
 */
export async function extractRoundup(html: string, pageUrl: string): Promise<RoundupExtraction> {
  const cleaned = stripNonContent(html);

  let segments = hrSegments(cleaned);
  let parsed = segments.map((segment) => ({ segment, entry: parseRoundupEntry(segment, pageUrl) }));
  let entries = parsed.flatMap((p) => (p.entry ? [p.entry] : []));

  // The heading split gets a chance whenever the rule split may have missed
  // entries: fewer than two parsed, or more release-naming headings on the page
  // than entries read. Rules sparser than headings — one after the intro, one
  // mid-list, one before the footer — leave each span offering only its first
  // heading, so the rest of the list would never reach the picker.
  const headingStarts = releaseHeadingStarts(cleaned);
  if (entries.length < 2 || headingStarts.length > entries.length) {
    const headingParsed = headingSegments(cleaned, headingStarts).map((segment) => ({
      segment,
      entry: parseRoundupEntry(segment, pageUrl),
    }));
    const headingEntries = headingParsed.flatMap((p) => (p.entry ? [p.entry] : []));
    if (headingEntries.length > entries.length) {
      parsed = headingParsed;
      entries = headingEntries;
    }
  }

  // Per-entry fallback only once the page reads as a list — ≥2 release-headed
  // entries, the same structure gate listicle mode uses. A long-form article
  // with one colon-bearing section heading ("The Verdict: …") stays cheap: its
  // one entry stands and the generic whole-page flow handles the rest. Recovered
  // entries go back into their own slot so article order is preserved.
  if (entries.length >= 2 && isAiConfigured()) {
    const failedIdx = parsed
      .map((p, index) => ({ p, index }))
      .filter(({ p }) => !p.entry && textOf(p.segment).length > 80)
      .map(({ index }) => index)
      .slice(0, MAX_FALLBACK_ENTRIES);
    if (failedIdx.length) {
      const recovered = await recoverEntries(
        failedIdx.map((index) => parsed[index]!.segment),
        pageUrl,
      );
      failedIdx.forEach((index, i) => {
        parsed[index]!.entry = recovered[i] ?? null;
      });
      entries = parsed.flatMap((p) => (p.entry ? [p.entry] : []));
    }
  }

  const proseEntries = entries.filter(
    (entry) => entry.description && isAtLeastASentence(entry.description),
  );
  return { entries, listicle: proseEntries.length >= 2 };
}

/** Fetch a page far enough to reach a list: 1.5 MB, whole body, 20 s budget. */
export function fetchRoundupHtml(url: string): Promise<string | null> {
  return fetchPageHtml(url, ROUNDUP_FETCH_TIMEOUT_MS, {
    maxBytes: MAX_REVIEW_BYTES,
    stopAt: "</body>",
  });
}

/** One entry as a release candidate — deterministic id, prose, art, rank, links. */
export function roundupCandidate(entry: RoundupEntry, index: number): ExtractedReleaseCandidate {
  return {
    candidateId: buildCandidateId(entry.artist, entry.title, index),
    ...(entry.artist ? { artist: entry.artist } : {}),
    title: entry.title,
    itemType: entry.itemType,
    description: entry.description,
    ...(entry.rank !== undefined ? { rank: entry.rank } : {}),
    ...(entry.artworkUrl ? { artworkUrl: entry.artworkUrl } : {}),
    ...(entry.label ? { label: entry.label } : {}),
    storeLinks: entry.storeLinks,
    ...(entry.contentPageUrl ? { contentPageUrl: entry.contentPageUrl } : {}),
    evidence: "roundup entry",
  };
}

/**
 * The listicle scrape: every entry a candidate, the listing URL primary (no
 * per-entry promotion), year/genre inferred from the page title. No `imageUrl` —
 * the page's OG banner is the list's art, not any entry's, and must never stamp
 * all thirty.
 */
export function listicleMetadata(
  entries: RoundupEntry[],
  og: OgData,
  pageUrl: string,
): ScrapedMetadata {
  const pageTitle = og.ogTitle || og.title;
  return {
    releases: entries.map(roundupCandidate),
    listicle: true,
    pageTitle,
    siteName: og.ogSiteName,
    year: inferYearFromTitle(pageTitle ?? ""),
    genre: inferGenreFromTitle(pageTitle ?? ""),
    canonicalUrl: pageUrl,
  };
}
