/**
 * Scraping a music link into draft-item metadata.
 *
 * This is the use case the source adapters serve: classify the URL (registry),
 * hand it to the source's adapter, and fall back to the web adapter for a
 * source we model only by its OG tags — or not at all.
 *
 * A scrape that named several releases is kept for the picker's re-post (see
 * `scrape-cache.ts`): reading a roundup is expensive, and the second request
 * should not pay for it twice.
 */
import type { SourceName } from "../domain/types";
import type { ScrapedMetadata } from "../adapters/web/html-metadata";
import { parseUrl, SOURCE_SCRAPERS } from "../adapters/registry";
import { scrapeOgPage, scrapeUnknownWebPage } from "../adapters/web";
import { cachedScrape, storeScrape } from "./scrape-cache";

export { UnsupportedMusicLinkError } from "../adapters/web";
export type { ScrapedMetadata } from "../adapters/web/html-metadata";
export { clearScrapeCache } from "./scrape-cache";

/** Overlapping shares of one URL ride the same scrape — reading a list is expensive. */
const inFlightScrapes = new Map<string, Promise<ScrapedMetadata | null>>();

export async function scrapeUrl(
  url: string,
  source: SourceName,
  timeoutMs = 5000,
): Promise<ScrapedMetadata | null> {
  const key = parseUrl(url).normalizedUrl;
  const cached = cachedScrape(key);
  if (cached) return cached;

  const pending = inFlightScrapes.get(key);
  if (pending) return pending;

  const scrape = (async () => {
    const metadata =
      source === "unknown"
        ? await scrapeUnknownWebPage(url, timeoutMs)
        : await (SOURCE_SCRAPERS[source] ?? scrapeOgPage)(url, timeoutMs);

    if (metadata && (metadata.releases?.length ?? 0) > 1) {
      storeScrape(key, metadata);
    }
    return metadata;
  })();

  inFlightScrapes.set(key, scrape);
  try {
    return await scrape;
  } finally {
    inFlightScrapes.delete(key);
  }
}
