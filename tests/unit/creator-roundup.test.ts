import { describe, test, expect, spyOn, mock, beforeEach, afterEach, afterAll } from "bun:test";
import { eq } from "drizzle-orm";
import { createMusicItemsFromUrl, AmbiguousLinkSelectionError } from "../../app/music-item-creator";
import { db } from "../../adapters/db/index";
import { musicItems, artists, sources } from "../../adapters/db/schema";
import type { AmbiguousLinkPayload } from "../../domain/types";

// Same env terms as the other creator files: the key is read when this file's
// imports evaluate, and both flags are restored so nothing leaks into the next
// file. OTB_DISABLE_EXTERNAL_LOOKUPS keeps the background lookups a fresh item
// kicks off off the network.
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

// The payloads are asserted entry-by-entry; start every case from an empty
// library so a stray row from an earlier file can't join the match.
beforeEach(async () => {
  await db.delete(musicItems);
});

const STORY_URL = "https://pitchfork.com/story/the-30-best-electronic-albums-of-2026/";
const SOURCE_NOTE = `From The 30 Best Electronic Albums of 2026 (${STORY_URL})`;

const CARMEN_PROSE =
  "Since her 2013 debut album, an unusually atmospheric stab at indie rock, Carmen Villain has tilted her ear toward sounds lurking in the shadows. The Oslo musician’s pursuit of the ethereal has taken her through the outskirts of dream pop, trip-hop, ambient, and even experimental techno. But this year’s Memoria feels like the first time all of her instincts and interests have converged. The album is the fullest expression of her musical vision yet, where new-age flutes meet hollowed-out dub, and beatless soundscaping crystallizes into fractal rhythms. For all the ground it covers, the whole thing is held together by its abiding sense of mystery, beckoning you ever deeper into its recesses.";

function htmlResponse(html: string): Response {
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function serveFixture() {
  const html = await Bun.file(
    new URL("../fixtures/pitchfork-best-electronic-2026.html", import.meta.url),
  ).text();
  return spyOn(globalThis, "fetch").mockResolvedValueOnce(htmlResponse(html));
}

/** Post the listing and return the picker payload it throws. */
async function postForPicker(url: string): Promise<AmbiguousLinkPayload> {
  try {
    await createMusicItemsFromUrl(url);
  } catch (error) {
    if (error instanceof AmbiguousLinkSelectionError) return error.payload;
    throw error;
  }
  throw new Error("Expected the ambiguous-link picker");
}

function candidateFor(payload: AmbiguousLinkPayload, artist: string) {
  const candidate = payload.candidates.find((c) => c.artist === artist);
  if (!candidate) throw new Error(`No candidate for ${artist}`);
  return candidate;
}

describe("createMusicItemsFromUrl — a known-source roundup", () => {
  test("the picker payload carries every entry's rank, art and library premark", async () => {
    await serveFixture();
    const payload = await postForPicker(STORY_URL);

    expect(payload.kind).toBe("ambiguous_link");
    expect(payload.url).toBe(STORY_URL);
    expect(payload.candidates).toHaveLength(30);
    expect(payload.candidates.map((c) => c.rank)).toEqual(
      Array.from({ length: 30 }, (_, i) => 30 - i),
    );
    for (const candidate of payload.candidates) {
      expect(candidate.artworkUrl).toBeTruthy();
      expect(candidate.artworkUrl).toContain("media.pitchfork.com");
      expect(candidate.inLibrary).toBe(false);
      // No entry is promoted: the listing URL is primary for every pick.
      expect(candidate.isPrimary).toBeUndefined();
      expect(candidate.url).toBeUndefined();
    }
    expect(candidateFor(payload, "Various Artists").itemType).toBe("compilation");
    expect(candidateFor(payload, "The Field").itemType).toBe("ep");
    expect(candidateFor(payload, "Djrum").itemType).toBe("mix");
  });

  test("picked entries create with the listing primary, store links secondary, composed notes", async () => {
    await serveFixture();
    const payload = await postForPicker(STORY_URL);
    const carmen = candidateFor(payload, "Carmen Villain");
    const fourTet = candidateFor(payload, "Four Tet");

    const results = await createMusicItemsFromUrl(STORY_URL, {
      selectedCandidateIds: [carmen.candidateId, fourTet.candidateId],
      notes: "Shared by a friend",
    });

    expect(results).toHaveLength(2);
    expect(results.every((result) => result.created)).toBe(true);

    const memoria = results[0]!.item;
    expect(memoria.title).toBe("Memoria");
    expect(memoria.artist_name).toBe("Carmen Villain");
    expect(memoria.item_type).toBe("album");
    expect(memoria.year).toBe(2026);
    expect(memoria.genre).toBe("electronic");
    expect(memoria.label).toBe("Smalltown Supersound");
    expect(memoria.artwork_url).toBe(carmen.artworkUrl);
    // Prose first, then the user's note, then the provenance line — last.
    expect(memoria.notes).toBe(`${CARMEN_PROSE}\n\nShared by a friend\n\n${SOURCE_NOTE}`);

    // The same voices, structured: description (extracted) → user → provenance
    // (extracted, with the page as its source rather than a parsed suffix).
    expect(memoria.noteEntries).toEqual([
      { position: 0, kind: "extracted", text: CARMEN_PROSE, source: null, addedAt: expect.any(String) },
      { position: 1, kind: "user", text: "Shared by a friend", source: null, addedAt: expect.any(String) },
      {
        position: 2,
        kind: "extracted",
        text: "",
        source: { displayName: "The 30 Best Electronic Albums of 2026", url: STORY_URL },
        addedAt: expect.any(String),
      },
    ]);

    // The listing URL stays primary; every store link is saved secondary.
    const primary = memoria.links.filter((link) => link.is_primary);
    expect(primary).toHaveLength(1);
    expect(primary[0]!.url).toBe(STORY_URL);
    expect(primary[0]!.source_name).toBe("pitchfork");
    const secondaryUrls = memoria.links.filter((link) => !link.is_primary).map((link) => link.url);
    expect(secondaryUrls).toEqual([
      "https://music.amazon.com/albums/B0H6H1ZX1H?marketplaceId=ATVPDKIKX0DER&musicTerritory=US",
      "https://music.apple.com/us/album/memoria/6783470771",
      "https://carmenvillain.bandcamp.com/album/memoria",
      "https://www.roughtrade.com/en-us/product/carmen-villain/memoria-1",
      "https://open.spotify.com/album/3ft2ciSLYU5tmxZGDVuBv3",
      "https://tidal.com/album/536002349/u",
    ]);

    const fourTetItem = results[1]!.item;
    expect(fourTetItem.artist_name).toBe("Four Tet");
    expect(fourTetItem.notes!.endsWith(`Shared by a friend\n\n${SOURCE_NOTE}`)).toBe(true);
  });

  test("re-sharing premarks the added entries and costs no second fetch", async () => {
    const fetchSpy = await serveFixture();
    const first = await postForPicker(STORY_URL);
    const carmen = candidateFor(first, "Carmen Villain");
    await createMusicItemsFromUrl(STORY_URL, { selectedCandidateIds: [carmen.candidateId] });

    const second = await postForPicker(STORY_URL);
    expect(candidateFor(second, "Carmen Villain").inLibrary).toBe(true);
    expect(candidateFor(second, "Boards of Canada").inLibrary).toBe(false);
    // The cached scrape served the re-post: the page was fetched exactly once.
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // A premark is a hint, not a gate — but insert-time dedupe still holds:
    // picking the already-added entry returns it rather than filing a copy.
    const again = await createMusicItemsFromUrl(STORY_URL, {
      selectedCandidateIds: [candidateFor(second, "Carmen Villain").candidateId],
    });
    expect(again).toHaveLength(1);
    expect(again[0]!.created).toBe(false);
    expect(again[0]!.item.title).toBe("Memoria");
  });

  test("a various-artists entry files a compilation under the muted VA row", async () => {
    await serveFixture();
    const payload = await postForPicker(STORY_URL);
    const va = candidateFor(payload, "Various Artists");

    const results = await createMusicItemsFromUrl(STORY_URL, {
      selectedCandidateIds: [va.candidateId],
    });

    expect(results[0]!.item.item_type).toBe("compilation");
    expect(results[0]!.item.artist_name).toBe("Various Artists");
    const [row] = await db
      .select({ followState: artists.followState })
      .from(artists)
      .where(eq(artists.normalizedName, "various artists"));
    expect(row!.followState).toBe("muted");
  });

  test("a VA row that predates the rule is pinned muted too — no second row", async () => {
    // Reset any VA row an earlier case left to the default follow state.
    const [existing] = await db
      .insert(artists)
      .values({ name: "Various Artists", normalizedName: "various artists", followState: "auto" })
      .onConflictDoUpdate({ target: artists.normalizedName, set: { followState: "auto" } })
      .returning({ id: artists.id });

    await serveFixture();
    const payload = await postForPicker(STORY_URL);
    await createMusicItemsFromUrl(STORY_URL, {
      selectedCandidateIds: [candidateFor(payload, "Various Artists").candidateId],
    });

    const rows = await db
      .select({ id: artists.id, followState: artists.followState })
      .from(artists)
      .where(eq(artists.normalizedName, "various artists"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(existing!.id);
    expect(rows[0]!.followState).toBe("muted");
  });
});

describe("createMusicItemsFromUrl — an unmodelled host's list", () => {
  const LIST_URL = "https://stereogum.com/best-of-2026";
  const LIST_HTML = `<html><head>
    <meta property="og:title" content="The 10 Best Albums of 2026">
    <meta property="og:site_name" content="Stereogum">
  </head><body>
    <p>Our favourite album releases of the year, on vinyl and cassette.</p>
    <hr/>
    <h2>Artist One: Album One</h2>
    <p>A brilliant record that reinvents the genre. Truly special.</p>
    <p><a href="https://stereogum.com/reviews/artist-one-album-one/">Review</a></p>
    <p><strong>Listen/Buy: <a href="https://open.spotify.com/album/abc?si=x">Spotify</a></strong></p>
    <hr/>
    <h2>Artist Two: Album Two</h2>
    <p>Another standout release, full of surprises. A joy.</p>
    <hr/>
  </body></html>`;

  test("the list parses deterministically and earns an inert hostname source row", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(htmlResponse(LIST_HTML));
    const payload = await postForPicker(LIST_URL);
    expect(payload.candidates).toHaveLength(2);
    // Deterministic split: the page fetch was the only call — no LLM.
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const results = await createMusicItemsFromUrl(LIST_URL, {
      selectedCandidateIds: [payload.candidates[0]!.candidateId],
    });
    const item = results[0]!.item;
    expect(item.title).toBe("Album One");
    expect(item.year).toBe(2026);
    expect(item.notes).toBe(
      `A brilliant record that reinvents the genre. Truly special.\n\nFrom The 10 Best Albums of 2026 (${LIST_URL})`,
    );

    // The primary link is filed under the hostname source, display name from
    // the site's own og:site_name, capabilities inert.
    const primary = item.links.find((link) => link.is_primary)!;
    expect(primary.url).toBe(LIST_URL);
    expect(primary.source_name).toBe("stereogum");
    expect(primary.display_name).toBe("Stereogum");
    expect(primary.can_play).toBe(false);
    expect(primary.can_buy).toBe(false);
    const [sourceRow] = await db.select().from(sources).where(eq(sources.name, "stereogum"));
    expect(sourceRow!.displayName).toBe("Stereogum");
    expect(sourceRow!.canPlay).toBe(false);
    expect(sourceRow!.canBuy).toBe(false);

    // The entry's own content page and store link are secondary; the content
    // page is on an unmodelled host, so it carries a null source.
    const secondary = item.links.filter((link) => !link.is_primary);
    expect(secondary.map((link) => link.url)).toEqual([
      "https://open.spotify.com/album/abc",
      "https://stereogum.com/reviews/artist-one-album-one/",
    ]);
    expect(secondary[0]!.source_name).toBe("spotify");
    expect(secondary[1]!.source_name).toBeNull();
  });
});

describe("createMusicItemsFromUrl — Pitchfork stories that name one release or none", () => {
  test("a story naming one release creates it directly — prose as notes, no provenance line", async () => {
    const html = `<html><head>
      <meta property="og:title" content="Artist One's Album One Is a Quiet Triumph">
      <meta property="og:image" content="https://media.pitchfork.com/photos/og-banner.jpg">
      <meta property="og:site_name" content="Pitchfork">
    </head><body>
      <hr/><p>An introduction to the record.</p>
      <hr/><h2>Artist One: Album One</h2><p>A brilliant record that reinvents the genre. Truly special.</p>
      <hr/>
    </body></html>`;
    spyOn(globalThis, "fetch").mockResolvedValueOnce(htmlResponse(html));

    const results = await createMusicItemsFromUrl(
      "https://pitchfork.com/story/artist-one-album-one/",
    );

    expect(results).toHaveLength(1);
    expect(results[0]!.created).toBe(true);
    const item = results[0]!.item;
    expect(item.title).toBe("Album One");
    expect(item.artist_name).toBe("Artist One");
    expect(item.item_type).toBe("album");
    expect(item.notes).toBe("A brilliant record that reinvents the genre. Truly special.");
    const primary = item.links.find((link) => link.is_primary)!;
    expect(primary.url).toBe("https://pitchfork.com/story/artist-one-album-one/");
    expect(primary.source_name).toBe("pitchfork");
  });

  test("a story naming no release files the article itself as a mix", async () => {
    const html = `<html><head>
      <meta property="og:title" content="A Long Essay About the Year in Music | Pitchfork">
      <meta property="og:site_name" content="Pitchfork">
    </head><body>
      <p>It was a year of remarkable records, and this essay considers them all at length.</p>
    </body></html>`;
    spyOn(globalThis, "fetch").mockResolvedValueOnce(htmlResponse(html));

    const results = await createMusicItemsFromUrl("https://pitchfork.com/story/year-in-music/");

    expect(results).toHaveLength(1);
    expect(results[0]!.created).toBe(true);
    const item = results[0]!.item;
    expect(item.item_type).toBe("mix");
    // Stored titles are capitalized word-by-word, like every other item.
    expect(item.title).toBe("A Long Essay About The Year In Music");
    expect(item.notes).toBeNull();
  });
});
