/**
 * The scrape cache between the picker and Add.
 *
 * Sharing a roundup is two requests: the first scrapes the page and answers
 * 409 with the candidates; the second re-posts the selection. Without a cache
 * the re-post scrapes from scratch — with per-entry Mistral that's thirty
 * calls twice. Results are kept in memory keyed by normalized URL for ~10
 * minutes, bounded so a busy server can't grow it without limit.
 *
 * Only multi-release scrapes are worth caching: a single-release page is one
 * cheap fetch, and caching it would serve stale metadata to a correction.
 * Candidate ids are deterministic (index + slug), so a selection usually
 * survives even a cache miss; stale ids fall through to the picker again.
 */
import type { ScrapedMetadata } from "../adapters/web/html-metadata";

/** Long enough to cover reading the picker and choosing; short enough to stay fresh. */
export const SCRAPE_CACHE_TTL_MS = 10 * 60 * 1000;

/** Beyond this many pages the oldest scrape is evicted — memory stays bounded. */
export const SCRAPE_CACHE_MAX_ENTRIES = 50;

interface CacheEntry {
  metadata: ScrapedMetadata;
  storedAt: number;
}

const cache = new Map<string, CacheEntry>();

/** The cached scrape for a normalized URL, or null when absent or expired. */
export function cachedScrape(key: string, now: number = Date.now()): ScrapedMetadata | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (now - entry.storedAt >= SCRAPE_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.metadata;
}

/** Keep a multi-release scrape for the re-post; the oldest entry makes room when full. */
export function storeScrape(
  key: string,
  metadata: ScrapedMetadata,
  now: number = Date.now(),
): void {
  if (!cache.has(key) && cache.size >= SCRAPE_CACHE_MAX_ENTRIES) {
    let oldestKey: string | null = null;
    let oldestTime = Number.POSITIVE_INFINITY;
    for (const [candidateKey, entry] of cache) {
      if (entry.storedAt < oldestTime) {
        oldestTime = entry.storedAt;
        oldestKey = candidateKey;
      }
    }
    if (oldestKey !== null) cache.delete(oldestKey);
  }
  cache.set(key, { metadata, storedAt: now });
}

/** Drop everything — the test seam, and the honest answer to "start over". */
export function clearScrapeCache(): void {
  cache.clear();
}
