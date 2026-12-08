import { describe, test, expect, spyOn, mock, afterEach, afterAll } from "bun:test";
import {
  extractRoundup,
  parseRoundupEntry,
  listicleMetadata,
  ROUNDUP_FETCH_TIMEOUT_MS,
} from "../../adapters/web/roundup-extractor";
import { parseOgTags } from "../../adapters/web/html-metadata";

// The per-entry fallback reads its key at call time, but the whole-page flow
// this file's imports drag in reads it at module scope — set it here and
// restore it afterwards so nothing leaks into the next test file.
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

const FIXTURE_URL = "https://pitchfork.com/story/the-30-best-electronic-albums-of-2026/";

async function fixtureHtml(): Promise<string> {
  return Bun.file(
    new URL("../fixtures/pitchfork-best-electronic-2026.html", import.meta.url),
  ).text();
}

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

describe("extractRoundup — the captured Pitchfork list, deterministic", () => {
  test("parses all 30 entries with zero LLM calls, in article order", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    const { entries, listicle } = await extractRoundup(await fixtureHtml(), FIXTURE_URL);

    expect(listicle).toBe(true);
    expect(entries).toHaveLength(30);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(entries.map((entry) => entry.rank)).toEqual(
      Array.from({ length: 30 }, (_, i) => 30 - i),
    );
    expect(entries[0]!.artist).toBe("Four Tet");
    expect(entries[29]!.artist).toBe("Carmen Villain");
    expect(entries[29]!.title).toBe("Memoria");
  });

  test("the glyph title is stored verbatim — colons inside it survive the split", async () => {
    const { entries } = await extractRoundup(await fixtureHtml(), FIXTURE_URL);
    const fourTet = entries[0]!;
    expect(fourTet.artist).toBe("Four Tet");
    // The title is the heading after the FIRST colon, glyphs and all.
    expect(fourTet.title.startsWith("ʅ")).toBe(true);
    expect(fourTet.title).toContain(":");
    expect(fourTet.itemType).toBe("album");
  });

  test("structural cues: VA compilation, explicit EP, prose-named mixes", async () => {
    const { entries } = await extractRoundup(await fixtureHtml(), FIXTURE_URL);
    const byArtist = new Map(entries.map((entry) => [entry.artist, entry]));

    expect(byArtist.get("Various Artists")!.itemType).toBe("compilation");
    expect(byArtist.get("Various Artists")!.title).toBe("Mzansi Bass Curated by Shannen SP");
    expect(byArtist.get("The Field")!.title).toBe("Now You Exist EP");
    expect(byArtist.get("The Field")!.itemType).toBe("ep");
    // DJ-Kicks and Life are mixes because their prose says so — no series list.
    expect(byArtist.get("Djrum")!.itemType).toBe("mix");
    expect(byArtist.get("Traumprinz")!.itemType).toBe("mix");
    expect(byArtist.get("Boards of Canada")!.itemType).toBe("album");
  });

  test("slash credits and self-titled entries are kept as printed", async () => {
    const { entries } = await extractRoundup(await fixtureHtml(), FIXTURE_URL);
    const byArtist = new Map(entries.map((entry) => [entry.artist, entry]));

    expect(byArtist.get("username / Marsh crane")!.title).toBe("OVERTIME");
    expect(byArtist.get("Saint Abdullah / Eomac")!.title).toBe("When the Sandbox Has No Edge");
    const sisters = byArtist.get("Alchemical Sisters")!;
    expect(sisters.title).toBe("Alchemical Sisters");
  });

  test("prose is verbatim, scoped to the entry — captions and Listen/Buy excluded", async () => {
    const { entries } = await extractRoundup(await fixtureHtml(), FIXTURE_URL);
    const carmen = entries[29]!;
    expect(carmen.description).toBe(
      "Since her 2013 debut album, an unusually atmospheric stab at indie rock, Carmen Villain has tilted her ear toward sounds lurking in the shadows. The Oslo musician’s pursuit of the ethereal has taken her through the outskirts of dream pop, trip-hop, ambient, and even experimental techno. But this year’s Memoria feels like the first time all of her instincts and interests have converged. The album is the fullest expression of her musical vision yet, where new-age flutes meet hollowed-out dub, and beatless soundscaping crystallizes into fractal rhythms. For all the ground it covers, the whole thing is held together by its abiding sense of mystery, beckoning you ever deeper into its recesses.",
    );
    expect(carmen.description).not.toContain("Listen");
    expect(carmen.description).not.toContain("Smalltown Supersound");
  });

  test("artwork is the entry figure's largest srcset candidate — never the OG banner", async () => {
    const html = await fixtureHtml();
    const { entries } = await extractRoundup(html, FIXTURE_URL);
    const carmen = entries[29]!;
    expect(carmen.artworkUrl).toBe(
      "https://media.pitchfork.com/photos/6a4be596c4273483fabf1d05/master/w_1600,c_limit/Carmen-Villain-Memoria.jpg",
    );
    const og = parseOgTags(html);
    for (const entry of entries) {
      expect(entry.artworkUrl).toBeTruthy();
      expect(entry.artworkUrl).not.toBe(og.ogImage);
    }
  });

  test("the label comes from the entry caption", async () => {
    const { entries } = await extractRoundup(await fixtureHtml(), FIXTURE_URL);
    const byArtist = new Map(entries.map((entry) => [entry.artist, entry]));
    expect(byArtist.get("Carmen Villain")!.label).toBe("Smalltown Supersound");
    expect(byArtist.get("Four Tet")!.label).toBe("Self-released");
    expect(byArtist.get("Djrum")!.label).toBe("!K7");
  });

  test("every store link is captured, classified, and stripped of tracking", async () => {
    const { entries } = await extractRoundup(await fixtureHtml(), FIXTURE_URL);
    const carmen = entries[29]!;
    expect(carmen.storeLinks).toEqual([
      {
        url: "https://music.amazon.com/albums/B0H6H1ZX1H?marketplaceId=ATVPDKIKX0DER&musicTerritory=US",
        source: null,
      },
      { url: "https://music.apple.com/us/album/memoria/6783470771", source: "apple_music" },
      { url: "https://carmenvillain.bandcamp.com/album/memoria", source: "bandcamp" },
      { url: "https://www.roughtrade.com/en-us/product/carmen-villain/memoria-1", source: null },
      { url: "https://open.spotify.com/album/3ft2ciSLYU5tmxZGDVuBv3", source: "spotify" },
      { url: "https://tidal.com/album/536002349/u", source: "tidal" },
    ]);
    // Traumprinz's entry offers Bandcamp alone — one link is still every link.
    const traumprinz = entries.find((entry) => entry.artist === "Traumprinz")!;
    expect(traumprinz.storeLinks).toHaveLength(1);
    expect(traumprinz.storeLinks[0]!.source).toBe("bandcamp");
  });

  test("listicleMetadata: listing URL primary, page-level year and genre, no banner", async () => {
    const html = await fixtureHtml();
    const { entries } = await extractRoundup(html, FIXTURE_URL);
    const metadata = listicleMetadata(entries, parseOgTags(html), FIXTURE_URL);

    expect(metadata.listicle).toBe(true);
    expect(metadata.releases).toHaveLength(30);
    expect(metadata.year).toBe(2026);
    expect(metadata.genre).toBe("electronic");
    expect(metadata.siteName).toBe("Pitchfork");
    expect(metadata.pageTitle).toBe("The 30 Best Electronic Albums of 2026");
    expect(metadata.canonicalUrl).toBe(FIXTURE_URL);
    // The OG banner is the list's art, not any entry's — it must not stamp all 30.
    expect(metadata.imageUrl).toBeUndefined();
    for (const release of metadata.releases!) {
      expect(release.url).toBeUndefined();
      expect(release.isPrimary).toBeUndefined();
      expect(release.artworkUrl).toBeTruthy();
      expect(release.description).toBeTruthy();
    }
    expect(metadata.releases![0]!.rank).toBe(30);
    expect(metadata.releases![29]!.rank).toBe(1);
  });
});

describe("extractRoundup — structure gates, prose distinguishes", () => {
  const PAGE = "https://example.com/best-of";

  test("two release-headed entries with scoped prose make a listicle", async () => {
    const html = `<html><body>
      <hr/>
      <h2>Artist One: Album One</h2><p>A brilliant record that reinvents the genre. Truly special.</p>
      <hr/>
      <h2>Artist Two: Album Two</h2><p>Another standout release, full of surprises. A joy.</p>
      <hr/>
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries).toHaveLength(2);
    expect(listicle).toBe(true);
  });

  test("attributed rules separate entries too — a WordPress separator is still a rule", async () => {
    const html = `<html><body>
      <hr class="wp-block-separator"/>
      <h2>Artist One: Album One</h2><p>A brilliant record. Truly special.</p>
      <hr class="wp-block-separator is-style-wide"/>
      <h2>Artist Two: Album Two</h2><p>Another standout release. A joy.</p>
      <hr class="wp-block-separator"/>
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries.map((entry) => entry.artist)).toEqual(["Artist One", "Artist Two"]);
    expect(listicle).toBe(true);
  });

  test("rules sparser than headings — the heading split reads every entry, art with its own", async () => {
    // Two rules for six entries: the hr split offers only the first heading of
    // each span (1, 3, 5); the heading split must win and read all six.
    const entry = (n: number) => `
      <figure><img src="https://media.example.com/${n}.jpg"/><p>Label ${n}</p></figure>
      <h2>Artist ${n}: Album ${n}</h2>
      <p>A brilliant record number ${n}. Truly special.</p>`;
    const html = `<html><body>
      <p>An introduction to the list.</p>
      ${entry(1)}${entry(2)}
      <hr/>
      ${entry(3)}${entry(4)}
      <hr/>
      ${entry(5)}${entry(6)}
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries.map((e) => e.artist)).toEqual([
      "Artist 1",
      "Artist 2",
      "Artist 3",
      "Artist 4",
      "Artist 5",
      "Artist 6",
    ]);
    expect(entries.map((e) => e.artworkUrl)).toEqual([
      "https://media.example.com/1.jpg",
      "https://media.example.com/2.jpg",
      "https://media.example.com/3.jpg",
      "https://media.example.com/4.jpg",
      "https://media.example.com/5.jpg",
      "https://media.example.com/6.jpg",
    ]);
    expect(listicle).toBe(true);
  });

  test("a catalogue of product rows — price lines, no prose — is not a listicle", async () => {
    const html = `<html><body>
      <hr/>
      <h2>Artist One: Album One</h2><p>$12.99 — In stock</p>
      <hr/>
      <h2>Artist Two: Album Two</h2><p>$14.99 — Ships Friday</p>
      <hr/>
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries).toHaveLength(2);
    expect(listicle).toBe(false);
  });

  test("link-only rows carry no prose at all", async () => {
    const html = `<html><body>
      <hr/>
      <h2>Artist One: Album One</h2><p><a href="https://store.example/1">Buy</a></p>
      <hr/>
      <h2>Artist Two: Album Two</h2><p><a href="https://store.example/2">Buy</a></p>
      <hr/>
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries).toHaveLength(2);
    expect(entries.every((entry) => entry.description === null)).toBe(true);
    expect(listicle).toBe(false);
  });

  test("flowing prose that merely mentions releases produces no entries", async () => {
    const html = `<html><body>
      <p>Artist One released Album One in 2020. Then Artist Two put out Album Two. Both were great.</p>
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries).toHaveLength(0);
    expect(listicle).toBe(false);
  });

  test("headings without hr separators still split — the colon structure is the gate", async () => {
    const html = `<html><body>
      <h2>Artist One: Album One</h2><p>Prose one. A great record.</p>
      <h2>Artist Two: Album Two</h2><p>Prose two. Another gem.</p>
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries).toHaveLength(2);
    expect(listicle).toBe(true);
  });

  test("a figure and rank above their heading stay with their own entry on the no-hr path", async () => {
    const html = `<html><body>
      <figure><img src="https://media.example.com/one.jpg"/><p>Label One</p></figure>
      <div>1.</div>
      <h2>Artist One: Album One</h2><p>A brilliant record. Truly special.</p>
      <figure><img src="https://media.example.com/two.jpg"/><p>Label Two</p></figure>
      <div>2.</div>
      <h2>Artist Two: Album Two</h2><p>Another standout release. A joy.</p>
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries).toHaveLength(2);
    expect(listicle).toBe(true);
    expect(entries[0]!.artworkUrl).toBe("https://media.example.com/one.jpg");
    expect(entries[0]!.label).toBe("Label One");
    expect(entries[0]!.rank).toBe(1);
    expect(entries[1]!.artworkUrl).toBe("https://media.example.com/two.jpg");
    expect(entries[1]!.label).toBe("Label Two");
    expect(entries[1]!.rank).toBe(2);
  });

  test("section headings without colons are not release headings", async () => {
    const html = `<html><body>
      <h2>Introduction</h2><p>A long essay about the year in music. Many words.</p>
      <h2>The Winners</h2><p>More essay prose, no discrete entries. Still flowing.</p>
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries).toHaveLength(0);
    expect(listicle).toBe(false);
  });

  test("hr-separated essay sections are not entries — the colon gate holds on the hr path", async () => {
    const html = `<html><body>
      <hr/>
      <h2>Introduction</h2><p>A long essay about the year in music. Many words flow here.</p>
      <hr/>
      <h2>The Winners</h2><p>More essay prose, no discrete entries. Still flowing along.</p>
      <hr/>
      <h2>Conclusion</h2><p>The year ends as it began. The words keep on flowing.</p>
      <hr/>
    </body></html>`;
    const fetchSpy = spyOn(globalThis, "fetch");
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries).toHaveLength(0);
    expect(listicle).toBe(false);
    // No entry structure at all — not even a fallback call.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("N entries separated by N-1 rules keep the first and last — head and tail are segments", async () => {
    const html = `<html><body>
      <figure><img src="https://media.example.com/one.jpg"/><p>Label One</p></figure>
      <h2>Artist One: Album One</h2><p>A brilliant record. Truly special.</p>
      <hr/>
      <h2>Artist Two: Album Two</h2><p>Another standout release. A joy.</p>
      <hr/>
      <h2>Artist Three: Album Three</h2><p>A third gem, full of surprises.</p>
      <hr/>
      <h2>Artist Four: Album Four</h2><p>The fourth record closes the list.</p>
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries.map((entry) => entry.artist)).toEqual([
      "Artist One",
      "Artist Two",
      "Artist Three",
      "Artist Four",
    ]);
    expect(listicle).toBe(true);
    // The head span keeps the figure with its own entry, not the next one's.
    expect(entries[0]!.artworkUrl).toBe("https://media.example.com/one.jpg");
    expect(entries[0]!.label).toBe("Label One");
  });

  test("a page's title/dek and footer never join the split as phantom blocks", async () => {
    const html = `<html><body>
      <h1>The Best Albums</h1><p>A dek about the year's finest records, long enough to read as prose.</p>
      <hr/>
      <h2>Artist One: Album One</h2><p>A brilliant record. Truly special.</p>
      <hr/>
      <h2>Artist Two: Album Two</h2><p>Another standout release. A joy.</p>
      <hr/>
      <p>Footer prose about the publication, long enough to tempt a fallback call.</p>
    </body></html>`;
    const fetchSpy = spyOn(globalThis, "fetch");
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries).toHaveLength(2);
    expect(listicle).toBe(true);
    // Head and tail carry no release heading — they are not entries, and not
    // fallback blocks either.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("masthead, dek and footer stay out of the first and last entry", async () => {
    const html = `<html><body>
      <header><nav><a href="https://example.com/about">About</a></nav></header>
      <h1>The Best Albums</h1><p>A dek about the year's finest records, long enough to read as prose.</p>
      <h2>Artist One: Album One</h2><p>A brilliant record. Truly special.</p>
      <hr/>
      <h2>Artist Two: Album Two</h2><p>Another standout release. A joy.</p>
      <hr/>
      <h2>Artist Three: Album Three</h2><p>The third record closes the list.</p>
      <footer><p>Subscribe to our newsletter for more reviews.</p><a href="https://social.example/us">Social</a><img src="https://media.example.com/logo.png"/></footer>
    </body></html>`;
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries.map((entry) => entry.artist)).toEqual([
      "Artist One",
      "Artist Two",
      "Artist Three",
    ]);
    expect(listicle).toBe(true);
    // The head slice starts at the first entry, not the masthead or the dek.
    expect(entries[0]!.description).toBe("A brilliant record. Truly special.");
    expect(entries[0]!.storeLinks).toEqual([]);
    // The tail slice carries no footer prose, links or logo art.
    expect(entries[2]!.description).toBe("The third record closes the list.");
    expect(entries[2]!.storeLinks).toEqual([]);
    expect(entries[2]!.artworkUrl).toBeUndefined();
  });
});

describe("parseRoundupEntry — links and art details", () => {
  const PAGE = "https://pitchfork.com/story/best-of/";

  test("an Apple track deep-link reduces to its album; the storefront stays", () => {
    const segment = `<h2>Artist One: Album One</h2>
      <p>A great record. Truly special.</p>
      <p><strong>Listen/Buy: <a href="https://music.apple.com/us/album/album-one/123456?i=789">Apple</a></strong></p>`;
    const entry = parseRoundupEntry(segment, PAGE)!;
    expect(entry.storeLinks).toEqual([
      { url: "https://music.apple.com/us/album/album-one/123456", source: "apple_music" },
    ]);
  });

  test("the entry's own content page on the site stays secondary, tracking stripped", () => {
    const segment = `<h2>Artist One: Album One</h2>
      <p>A great record. Truly special.</p>
      <p><a href="https://pitchfork.com/reviews/albums/artist-one-album-one/?utm_source=roundup">Review</a>
      <a href="https://open.spotify.com/album/abc?si=xyz">Spotify</a></p>`;
    const entry = parseRoundupEntry(segment, PAGE)!;
    expect(entry.contentPageUrl).toBe("https://pitchfork.com/reviews/albums/artist-one-album-one/");
    expect(entry.storeLinks).toEqual([
      { url: "https://open.spotify.com/album/abc", source: "spotify" },
    ]);
  });

  test("duplicate links collapse; the page's own URL is never a store link", () => {
    const segment = `<h2>Artist One: Album One</h2>
      <p>A great record. Truly special.</p>
      <p><a href="https://open.spotify.com/album/abc?si=one">Spotify</a>
      <a href="https://open.spotify.com/album/abc?si=two">Spotify again</a>
      <a href="${PAGE}">The list itself</a></p>`;
    const entry = parseRoundupEntry(segment, PAGE)!;
    expect(entry.storeLinks).toEqual([
      { url: "https://open.spotify.com/album/abc", source: "spotify" },
    ]);
  });

  test("a self-link differing only by tracking params is not a content page", () => {
    const segment = `<h2>Artist One: Album One</h2>
      <p>A great record. Truly special.</p>
      <p><a href="${PAGE}?utm_source=roundup">The list itself</a></p>`;
    const entry = parseRoundupEntry(segment, PAGE)!;
    expect(entry.contentPageUrl).toBeUndefined();
    expect(entry.storeLinks).toEqual([]);
  });

  test("prose links to other records and press pages stay out of the entry's links", () => {
    const segment = `<h2>Artist One: Album One</h2>
      <p>A great record. Fans of <a href="https://otherartist.bandcamp.com/album/other">Other Artist</a>
        will love it; see our <a href="https://pitchfork.com/staff/">staff page</a>.</p>
      <p><strong>Listen/Buy: <a href="https://open.spotify.com/album/one">Spotify</a></strong></p>
      <p><a href="https://pitchfork.com/reviews/albums/artist-one-album-one/">Review</a></p>`;
    const entry = parseRoundupEntry(segment, PAGE)!;
    // The prose's Bandcamp link is another record's and its staff link is press —
    // neither belongs to this entry. Only the Listen/Buy block is a store link.
    expect(entry.storeLinks).toEqual([
      { url: "https://open.spotify.com/album/one", source: "spotify" },
    ]);
    // The content page is the link-only Review row, not the prose's staff page.
    expect(entry.contentPageUrl).toBe("https://pitchfork.com/reviews/albums/artist-one-album-one/");
  });

  test("a figure's srcset picks the largest width; commas in URLs survive", () => {
    const segment = `<figure>
      <img src="https://media.example.com/small.jpg"
        srcset="https://media.example.com/w_120,c_limit/a.jpg 120w, https://media.example.com/w_1600,c_limit/a.jpg 1600w"/>
      <p>Self-released</p>
      </figure>
      <h2>Artist One: Album One</h2><p>A great record. Truly special.</p>`;
    const entry = parseRoundupEntry(segment, PAGE)!;
    expect(entry.artworkUrl).toBe("https://media.example.com/w_1600,c_limit/a.jpg");
    expect(entry.label).toBe("Self-released");
  });

  test("a lazy-load data: placeholder is no art; a root-relative src resolves against the page", () => {
    const lazy = `<figure><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="/></figure>
      <h2>Artist One: Album One</h2><p>A great record. Truly special.</p>`;
    expect(parseRoundupEntry(lazy, PAGE)!.artworkUrl).toBeUndefined();

    const relative = `<figure><img src="/photos/cover.jpg"/></figure>
      <h2>Artist One: Album One</h2><p>A great record. Truly special.</p>`;
    expect(parseRoundupEntry(relative, PAGE)!.artworkUrl).toBe(
      "https://pitchfork.com/photos/cover.jpg",
    );
  });

  test("a compact srcset without spaces after commas still picks the widest URL", () => {
    const segment = `<figure>
      <img src="https://media.example.com/small.jpg"
        srcset="https://media.example.com/a.jpg 300w,https://media.example.com/b.jpg 600w"/>
      <p>Self-released</p>
      </figure>
      <h2>Artist One: Album One</h2><p>A great record. Truly special.</p>`;
    const entry = parseRoundupEntry(segment, PAGE)!;
    expect(entry.artworkUrl).toBe("https://media.example.com/b.jpg");
  });

  test("a rank heading numbers the entry; the heading text keeps the release name", () => {
    const segment = `<div role="heading" aria-level="3">7.</div>
      <h2>Artist One: Album One</h2><p>A great record. Truly special.</p>`;
    const entry = parseRoundupEntry(segment, PAGE)!;
    expect(entry.rank).toBe(7);
    expect(entry.title).toBe("Album One");
  });

  test("a block with no release heading parses to null", () => {
    expect(parseRoundupEntry("<p>Just some prose about the year.</p>", PAGE)).toBeNull();
  });
});

describe("extractRoundup — per-entry model fallback", () => {
  const PAGE = "https://example.com/best-of";

  /** Two parseable entries around one block the split can't read (no heading, real text). */
  const MIXED_PAGE = `<html><body>
    <hr/>
    <h2>Artist One: Album One</h2><p>A brilliant record. Truly special.</p>
    <hr/>
    <div class="entry"><p>Artist Two's Album Two is a stunning piece of work, full of wonder and surprise from start to finish.</p></div>
    <hr/>
    <h2>Artist Three: Album Three</h2><p>A third gem, full of surprises and delight.</p>
    <hr/>
  </body></html>`;

  test("a failed block is recovered by one small call at temperature 0", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
      mockChatCompletionResponse(
        '{"artist":"Artist Two","title":"Album Two","itemType":"album","description":"Artist Two\'s Album Two is a stunning piece of work, full of wonder and surprise."}',
      ),
    );

    const { entries, listicle } = await extractRoundup(MIXED_PAGE, PAGE);
    expect(entries).toHaveLength(3);
    expect(listicle).toBe(true);
    expect(entries[1]!.artist).toBe("Artist Two");
    expect(entries[1]!.title).toBe("Album Two");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // The AI seam posts to the provider's chat-completions endpoint.
    const [requestUrl, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(requestUrl).toContain("/chat/completions");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.temperature).toBe(0);
  });

  test("a failed entry degrades alone — the page's other entries still stand", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockRejectedValueOnce(new Error("provider down"));

    const { entries, listicle } = await extractRoundup(MIXED_PAGE, PAGE);
    expect(entries.map((entry) => entry.artist)).toEqual(["Artist One", "Artist Three"]);
    expect(listicle).toBe(true);
  });

  test("recovered entries keep their place in article order", async () => {
    const html = `<html><body>
      <hr/>
      <h2>Artist One: Album One</h2><p>A brilliant record. Truly special.</p>
      <hr/>
      <div><p>Artist Two's Album Two is a stunning piece of work, full of wonder and surprise from start to finish.</p></div>
      <hr/>
      <h2>Artist Three: Album Three</h2><p>A third gem, full of surprises and delight.</p>
      <hr/>
    </body></html>`;
    const fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
      mockChatCompletionResponse(
        '{"artist":"Artist Two","title":"Album Two","itemType":"album","description":"Artist Two\'s Album Two is a stunning piece of work."}',
      ),
    );

    const { entries } = await extractRoundup(html, PAGE);
    expect(entries.map((entry) => entry.artist)).toEqual([
      "Artist One",
      "Artist Two",
      "Artist Three",
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("no key means deterministic-only — no fallback calls", async () => {
    const keyBefore = process.env.MISTRAL_API_KEY;
    const aiKeyBefore = process.env.AI_API_KEY;
    delete process.env.MISTRAL_API_KEY;
    delete process.env.AI_API_KEY;
    try {
      const fetchSpy = spyOn(globalThis, "fetch");
      const { entries } = await extractRoundup(MIXED_PAGE, PAGE);
      expect(entries).toHaveLength(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      process.env.MISTRAL_API_KEY = keyBefore;
      process.env.AI_API_KEY = aiKeyBefore;
    }
  });

  test("a structureless page costs nothing — the fallback only runs once structure was found", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    const { entries } = await extractRoundup(
      "<html><body><p>A flowing essay about the year in music, with no entries at all.</p></body></html>",
      PAGE,
    );
    expect(entries).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("a single-entry article opens no fallback — one colon heading is not a list", async () => {
    const html = `<html><body>
      <hr/>
      <h2>Introduction</h2><p>A long essay about the year in music, with many words flowing along.</p>
      <hr/>
      <h2>The Verdict: A Year of Remarkable Records</h2><p>The year's finest, considered at length. A brilliant record.</p>
      <hr/>
      <h2>Conclusion</h2><p>The year ends as it began, and the words keep on flowing here.</p>
      <hr/>
    </body></html>`;
    const fetchSpy = spyOn(globalThis, "fetch");
    const { entries, listicle } = await extractRoundup(html, PAGE);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.title).toBe("A Year of Remarkable Records");
    expect(listicle).toBe(false);
    // The other sections are prose, not unreadable entries — no provider spend.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("fallback calls run concurrency-capped and bounded", async () => {
    // Two readable entries open the fallback gate; 45 unreadable blocks follow,
    // and the cap keeps only 40, five at a time.
    const blocks = Array.from(
      { length: 45 },
      (_, i) =>
        `<div><p>Entry number ${i} is a remarkable record that deserves your attention right now and forever.</p></div>`,
    ).join("\n<hr/>\n");
    const html = `<html><body><hr/>
      <h2>Artist One: Album One</h2><p>A brilliant record. Truly special.</p>
      <hr/>\n${blocks}\n<hr/>
      <h2>Artist Two: Album Two</h2><p>Another standout release. A joy.</p>
      <hr/></body></html>`;

    let inFlight = 0;
    let maxInFlight = 0;
    const fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight -= 1;
      return mockChatCompletionResponse(
        '{"artist":null,"title":null,"itemType":null,"description":null}',
      );
    });

    const { entries } = await extractRoundup(html, PAGE);
    expect(fetchSpy).toHaveBeenCalledTimes(40);
    expect(maxInFlight).toBeLessThanOrEqual(5);
    // Every answer named nothing — only the deterministic entries stand.
    expect(entries.map((entry) => entry.artist)).toEqual(["Artist One", "Artist Two"]);
  });
});

describe("fetch budget", () => {
  test("the list-reading budget is 20 seconds", () => {
    expect(ROUNDUP_FETCH_TIMEOUT_MS).toBe(20_000);
  });
});
