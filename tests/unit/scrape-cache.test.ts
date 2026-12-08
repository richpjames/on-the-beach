import { describe, test, expect, spyOn, mock, afterEach, afterAll } from "bun:test";
import {
  cachedScrape,
  storeScrape,
  clearScrapeCache,
  SCRAPE_CACHE_TTL_MS,
  SCRAPE_CACHE_MAX_ENTRIES,
} from "../../app/scrape-cache";
import { scrapeUrl } from "../../app/scrape";
import type { ScrapedMetadata } from "../../adapters/web/html-metadata";

// The unknown-page flow runs the Mistral extractor; keep it off the network
// and restore the env afterwards so nothing leaks into the next test file.
const ENV_BEFORE = {
  MISTRAL_API_KEY: process.env.MISTRAL_API_KEY,
  AI_API_KEY: process.env.AI_API_KEY,
  OTB_DISABLE_EXTERNAL_LOOKUPS: process.env.OTB_DISABLE_EXTERNAL_LOOKUPS,
};
process.env.MISTRAL_API_KEY = "test-key";
process.env.OTB_DISABLE_EXTERNAL_LOOKUPS = "1";

afterAll(() => {
  for (const [key, value] of Object.entries(ENV_BEFORE)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(() => {
  mock.restore();
  clearScrapeCache();
});

const METADATA: ScrapedMetadata = { potentialTitle: "A Record", itemType: "album" };

describe("scrape cache — TTL and eviction", () => {
  test("a stored scrape is served until the TTL expires", () => {
    const t0 = 1_000_000;
    storeScrape("https://example.com/list", METADATA, t0);
    expect(cachedScrape("https://example.com/list", t0)).toEqual(METADATA);
    expect(cachedScrape("https://example.com/list", t0 + SCRAPE_CACHE_TTL_MS - 1)).toEqual(
      METADATA,
    );
    expect(cachedScrape("https://example.com/list", t0 + SCRAPE_CACHE_TTL_MS)).toBeNull();
    // Expired entries are gone, not merely hidden.
    expect(cachedScrape("https://example.com/list", t0)).toBeNull();
  });

  test("a miss answers null", () => {
    expect(cachedScrape("https://example.com/never-scraped")).toBeNull();
  });

  test("the oldest entry is evicted when the cache is full", () => {
    const t0 = 1_000_000;
    for (let i = 0; i < SCRAPE_CACHE_MAX_ENTRIES; i += 1) {
      storeScrape(`https://example.com/${i}`, METADATA, t0 + i);
    }
    storeScrape("https://example.com/new", METADATA, t0 + SCRAPE_CACHE_MAX_ENTRIES);
    expect(cachedScrape("https://example.com/0", t0 + SCRAPE_CACHE_MAX_ENTRIES)).toBeNull();
    expect(cachedScrape("https://example.com/1", t0 + SCRAPE_CACHE_MAX_ENTRIES)).toEqual(METADATA);
    expect(cachedScrape("https://example.com/new", t0 + SCRAPE_CACHE_MAX_ENTRIES)).toEqual(
      METADATA,
    );
  });

  test("re-storing a key refreshes its age without growing the cache", () => {
    const t0 = 1_000_000;
    for (let i = 0; i < SCRAPE_CACHE_MAX_ENTRIES; i += 1) {
      storeScrape(`https://example.com/${i}`, METADATA, t0 + i);
    }
    // Refresh the oldest, then add one more: the refreshed entry stays.
    storeScrape("https://example.com/0", METADATA, t0 + SCRAPE_CACHE_MAX_ENTRIES);
    storeScrape("https://example.com/new", METADATA, t0 + SCRAPE_CACHE_MAX_ENTRIES + 1);
    expect(cachedScrape("https://example.com/0", t0 + SCRAPE_CACHE_MAX_ENTRIES + 1)).toEqual(
      METADATA,
    );
    expect(cachedScrape("https://example.com/1", t0 + SCRAPE_CACHE_MAX_ENTRIES + 1)).toBeNull();
  });
});

/** The chat-completion shape the AI SDK's providers expect back. */
function mockChatCompletionResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: "cmpl_test_1",
      object: "chat.completion",
      created: 1,
      model: "mistral-small-latest",
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
    }),
    { headers: { "content-type": "application/json" } },
  );
}

const TWO_RELEASES_JSON =
  '{"releases":[' +
  '{"artist":"Kalte Sterne","title":"Nachtfahrt","itemType":"album"},' +
  '{"artist":"Rue Basse","title":"Onze","itemType":"ep"}]}';

const PAGE_HTML = `
  <html>
    <head><meta property="og:title" content="Best albums of 2026"></head>
    <body><h1>Best albums of 2026</h1><p>Our favourite album releases of the year.</p></body>
  </html>
`;

describe("scrapeUrl — the cache between the picker and Add", () => {
  test("a multi-release scrape is served from cache on the re-post", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
      new Response(PAGE_HTML, { headers: { "content-type": "text/html; charset=utf-8" } }),
    );
    fetchSpy.mockResolvedValueOnce(mockChatCompletionResponse(TWO_RELEASES_JSON));

    const url = "https://roundup.example/best-of-2026";
    const first = await scrapeUrl(url, "unknown");
    expect(first?.releases).toHaveLength(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const second = await scrapeUrl(url, "unknown");
    expect(second).toEqual(first);
    // No second fetch, no second extraction — the re-post rides the cache.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test("the key is the normalized URL — query spellings share one scrape", async () => {
    const fixture = await Bun.file(
      new URL("../fixtures/pitchfork-best-electronic-2026.html", import.meta.url),
    ).text();
    const fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
      new Response(fixture, { headers: { "content-type": "text/html; charset=utf-8" } }),
    );

    // A modelled source normalizes the query off; both spellings hit one key.
    const story = "https://pitchfork.com/story/the-30-best-electronic-albums-of-2026/";
    const first = await scrapeUrl(`${story}?utm_source=tw`, "pitchfork");
    expect(first?.listicle).toBe(true);
    expect(first?.releases?.length).toBe(30);
    const second = await scrapeUrl(story, "pitchfork");
    expect(second).toEqual(first);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("a single-release scrape is not cached — a correction re-scrapes", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    const singleJson =
      '{"releases":[{"artist":"Marta Vega","title":"Bajamar","itemType":"album"}]}';
    for (let i = 0; i < 2; i += 1) {
      fetchSpy.mockResolvedValueOnce(
        new Response(PAGE_HTML, { headers: { "content-type": "text/html; charset=utf-8" } }),
      );
      fetchSpy.mockResolvedValueOnce(mockChatCompletionResponse(singleJson));
    }

    const url = "https://label.example/bajamar";
    await scrapeUrl(url, "unknown");
    await scrapeUrl(url, "unknown");
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  test("two overlapping shares of one list pay for one scrape", async () => {
    // Hold the page fetch open so the second share arrives mid-scrape.
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let calls = 0;
    const fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        return new Response(PAGE_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      return mockChatCompletionResponse(TWO_RELEASES_JSON);
    });

    const url = "https://roundup.example/best-of-2026";
    const first = scrapeUrl(url, "unknown");
    const second = scrapeUrl(url, "unknown");
    releaseFetch();
    const [a, b] = await Promise.all([first, second]);
    expect(a?.releases).toHaveLength(2);
    expect(b).toEqual(a);
    // One page fetch, one extraction — the second share rode the first's promise.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
