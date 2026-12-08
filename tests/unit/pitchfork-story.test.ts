import { describe, test, expect, spyOn, mock, afterEach, afterAll } from "bun:test";
import { scrapePitchfork } from "../../adapters/pitchfork";

// The story scrape's fallback reads its key at call time; the deterministic
// pages here never reach it, but the env is set and restored like every other
// creator-facing file so nothing leaks into the next one.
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
});

function htmlResponse(html: string): Response {
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function fixtureHtml(): Promise<string> {
  return Bun.file(
    new URL("../fixtures/pitchfork-best-electronic-2026.html", import.meta.url),
  ).text();
}

const REVIEW_URL = "https://pitchfork.com/reviews/albums/some-artist-some-album/";
const STORY_URL = "https://pitchfork.com/story/the-30-best-electronic-albums-of-2026/";

/** A review head — OG title plus a JSON-LD Review naming the record. */
const REVIEW_HTML = `<html><head>
  <meta property="og:title" content="Some Artist: Some Album Album Review | Pitchfork">
  <meta property="og:image" content="https://media.pitchfork.com/photos/og-banner.jpg">
  <script type="application/ld+json">
    {"@type":"Review","itemReviewed":{"@type":"MusicAlbum","name":"Some Album",
      "byArtist":{"@type":"MusicGroup","name":"Some Artist"},"datePublished":"2026-03-01"}}
  </script>
</head><body>
  <hr/><h2>Decoy One: Not A Review</h2><p>Prose that a story scrape would read as an entry.</p>
  <hr/><h2>Decoy Two: Also Not A Review</h2><p>More prose the review path must never see.</p>
  <hr/>
</body></html>`;

describe("scrapePitchfork — reviews keep the head-only scrape", () => {
  test("OG and JSON-LD merge exactly as before; the body's list structure is never read", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(htmlResponse(REVIEW_HTML));

    const scraped = await scrapePitchfork(REVIEW_URL, 5000);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(scraped?.potentialArtist).toBe("Some Artist");
    expect(scraped?.potentialTitle).toBe("Some Album");
    expect(scraped?.itemType).toBe("album");
    expect(scraped?.year).toBe(2026);
    // The decoy entries in the body must not turn a review into a roundup.
    expect(scraped?.releases).toBeUndefined();
    expect(scraped?.listicle).toBeUndefined();
  });
});

describe("scrapePitchfork — a best-of story reads as a roundup", () => {
  test("every entry a candidate, the story URL primary, page-level year and genre", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      htmlResponse(await fixtureHtml()),
    );

    const scraped = await scrapePitchfork(STORY_URL, 5000);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(scraped?.listicle).toBe(true);
    expect(scraped?.releases).toHaveLength(30);
    expect(scraped?.year).toBe(2026);
    expect(scraped?.genre).toBe("electronic");
    expect(scraped?.siteName).toBe("Pitchfork");
    expect(scraped?.canonicalUrl).toBe(STORY_URL);
    // No page image: the OG banner is the list's art, not any entry's.
    expect(scraped?.imageUrl).toBeUndefined();
    expect(scraped?.releases![0]!.rank).toBe(30);
    expect(scraped?.releases![29]!.rank).toBe(1);
    expect(scraped?.releases![29]!.artist).toBe("Carmen Villain");
  });
});

/** One release-headed entry between three hrs — a story naming one release. */
function singleEntryStory(figure: string): string {
  return `<html><head>
    <meta property="og:title" content="Artist One's Album One Is a Quiet Triumph">
    <meta property="og:image" content="https://media.pitchfork.com/photos/og-banner.jpg">
    <meta property="og:site_name" content="Pitchfork">
  </head><body>
    <hr/><p>An introduction to the record.</p>
    <hr/>${figure}<h2>Artist One: Album One</h2><p>A brilliant record that reinvents the genre. Truly special.</p>
    <hr/>
  </body></html>`;
}

describe("scrapePitchfork — a story naming one release is that release's item", () => {
  test("the entry's artist, title and type carry; the OG banner fills absent art", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(htmlResponse(singleEntryStory("")));

    const scraped = await scrapePitchfork(
      "https://pitchfork.com/story/artist-one-album-one/",
      5000,
    );

    expect(scraped?.potentialArtist).toBe("Artist One");
    expect(scraped?.potentialTitle).toBe("Album One");
    expect(scraped?.itemType).toBe("album");
    expect(scraped?.imageUrl).toBe("https://media.pitchfork.com/photos/og-banner.jpg");
    expect(scraped?.listicle).toBeUndefined();
    expect(scraped?.releases).toHaveLength(1);
    expect(scraped?.releases![0]!.description).toBe(
      "A brilliant record that reinvents the genre. Truly special.",
    );
  });

  test("the entry's own figure art wins over the OG banner", async () => {
    const figure = `<figure>
      <img src="https://media.pitchfork.com/photos/small.jpg"
        srcset="https://media.pitchfork.com/photos/w_1600,c_limit/cover.jpg 1600w"/>
      <p>Some Label</p>
    </figure>`;
    spyOn(globalThis, "fetch").mockResolvedValueOnce(htmlResponse(singleEntryStory(figure)));

    const scraped = await scrapePitchfork(
      "https://pitchfork.com/story/artist-one-album-one/",
      5000,
    );

    expect(scraped?.imageUrl).toBe("https://media.pitchfork.com/photos/w_1600,c_limit/cover.jpg");
    expect(scraped?.releases![0]!.artworkUrl).toBe(
      "https://media.pitchfork.com/photos/w_1600,c_limit/cover.jpg",
    );
    expect(scraped?.releases![0]!.label).toBe("Some Label");
  });
});

describe("scrapePitchfork — a story naming no release degrades to the OG fallback mix", () => {
  test("flowing prose with an OG title files the article itself as a mix", async () => {
    const html = `<html><head>
      <meta property="og:title" content="A Long Essay About the Year in Music | Pitchfork">
      <meta property="og:image" content="https://media.pitchfork.com/photos/essay.jpg">
      <meta property="og:site_name" content="Pitchfork">
    </head><body>
      <p>It was a year of remarkable records, and this essay considers them all at length.</p>
    </body></html>`;
    spyOn(globalThis, "fetch").mockResolvedValueOnce(htmlResponse(html));

    const scraped = await scrapePitchfork("https://pitchfork.com/story/year-in-music/", 5000);

    expect(scraped?.itemType).toBe("mix");
    expect(scraped?.potentialTitle).toBe("A Long Essay About the Year in Music");
    expect(scraped?.imageUrl).toBe("https://media.pitchfork.com/photos/essay.jpg");
    expect(scraped?.releases).toHaveLength(1);
    expect(scraped?.releases![0]!.itemType).toBe("mix");
    expect(scraped?.releases![0]!.title).toBe("A Long Essay About the Year in Music");
  });

  test("entries without editorial prose are a catalogue, not a list — the fallback still applies", async () => {
    const html = `<html><head>
      <meta property="og:title" content="New Arrivals | Pitchfork">
      <meta property="og:site_name" content="Pitchfork">
    </head><body>
      <hr/><h2>Artist One: Album One</h2><p>$12.99 — In stock</p>
      <hr/><h2>Artist Two: Album Two</h2><p>$14.99 — Ships Friday</p>
      <hr/>
    </body></html>`;
    spyOn(globalThis, "fetch").mockResolvedValueOnce(htmlResponse(html));

    const scraped = await scrapePitchfork("https://pitchfork.com/story/new-arrivals/", 5000);

    expect(scraped?.itemType).toBe("mix");
    expect(scraped?.potentialTitle).toBe("New Arrivals");
    expect(scraped?.releases).toHaveLength(1);
  });

  test("a page that never answered scrapes to null", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("nope", { status: 503 }));
    expect(await scrapePitchfork("https://pitchfork.com/story/gone/", 5000)).toBeNull();
  });

  test("a title that is only the site's own name names nothing — null, not an empty mix", async () => {
    const html = `<html><head>
      <meta property="og:title" content="Pitchfork">
      <meta property="og:site_name" content="Pitchfork">
    </head><body><p>Nothing to see here.</p></body></html>`;
    spyOn(globalThis, "fetch").mockResolvedValueOnce(htmlResponse(html));

    expect(await scrapePitchfork("https://pitchfork.com/story/empty/", 5000)).toBeNull();
  });
});
