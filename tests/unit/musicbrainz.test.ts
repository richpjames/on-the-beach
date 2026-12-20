import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  findSuggestedReleases,
  fetchReleaseGroupDetail,
  fetchReleaseGroupIdForRelease,
  fetchReleaseGroupUrlRelations,
  fetchReleaseUrlRelations,
  fetchArtistReleaseGroups,
  searchArtistCandidates,
  searchReleaseCandidates,
  escapeLucene,
  MusicBrainzHttpError,
  VARIOUS_ARTISTS_MBID,
} from "../../adapters/musicbrainz/index";
import type { SuggestedRelease } from "../../adapters/musicbrainz/index";

/** The single top pick, which is what most of these cases are about. */
async function findSuggestedRelease(
  opts: Parameters<typeof findSuggestedReleases>[0],
): Promise<SuggestedRelease | null> {
  const [first] = await findSuggestedReleases(opts);
  return first ?? null;
}

function makeMbArtistSearchResponse(artists: unknown[]): Response {
  return new Response(JSON.stringify({ artists }), {
    headers: { "content-type": "application/json" },
  });
}

function makeMbArtistReleasesResponse(releases: unknown[]): Response {
  return new Response(JSON.stringify({ releases, "release-count": releases.length }), {
    headers: { "content-type": "application/json" },
  });
}

/**
 * The `query` parameter of a captured fetch call.
 *
 * URLSearchParams encodes a space as "+", which decodeURIComponent does not
 * undo — comparing against a decodeURIComponent'd URL fails on any query
 * containing a space.
 */
function queryOf(call: unknown): string {
  return new URL(String(call)).searchParams.get("query") ?? "";
}

// `bun test` runs every file in one process, so `globalThis.fetch` can arrive
// here still spied on — with responses another file queued and never spent. A
// `mockResolvedValueOnce` set below would then queue *behind* those, and the
// first request in this file gets served someone else's body: that's how
// "returns the release closest in year to sourceYear" came to see zero releases
// on CI (a `{ artists: [...] }` shape has no `releases` key) while passing
// locally, where the file order put it first. Start every test from an
// unmocked fetch rather than trusting whatever ran before.
beforeEach(() => {
  mock.restore();
});

describe("findSuggestedReleases", () => {
  afterEach(() => {
    mock.restore();
  });

  test("returns the release closest in year to sourceYear", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Amber", date: "1994" },
        { id: "r2", title: "Tri Repetae", date: "1995" },
        { id: "r3", title: "Chiastic Slide", date: "1997" },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(["amber"]),
      sourceYear: 1996,
    });

    expect(result?.title).toBe("Tri Repetae");
  });

  test("excludes titles already in trackedTitles (normalised)", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Amber", date: "1994" },
        { id: "r2", title: "Tri Repetae", date: "1995" },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(["amber", "tri repetae"]),
      sourceYear: 1994,
    });

    expect(result).toBeNull();
  });

  test("falls back to artist name search when no mbArtistId", async () => {
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        makeMbArtistSearchResponse([{ id: "found-artist-uuid", name: "Autechre" }]),
      )
      .mockResolvedValueOnce(
        makeMbArtistReleasesResponse([{ id: "r1", title: "Amber", date: "1994" }]),
      );

    const result = await findSuggestedRelease({
      mbArtistId: null,
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1994,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(result?.title).toBe("Amber");
  });

  test("returns null when artist name search finds no artists", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(makeMbArtistSearchResponse([]));

    const result = await findSuggestedRelease({
      mbArtistId: null,
      artistName: "Unknown Artist",
      trackedTitles: new Set(),
      sourceYear: 2000,
    });

    expect(result).toBeNull();
  });

  test("falls back to most recent release when sourceYear is null", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Amber", date: "1994" },
        { id: "r2", title: "Tri Repetae", date: "1995" },
        { id: "r3", title: "Chiastic Slide", date: "1997" },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: null,
    });

    expect(result?.title).toBe("Chiastic Slide");
  });

  test("ranks undated releases last instead of treating them as a perfect year match", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Undated Compilation" },
        { id: "r2", title: "Dead Men Don't Smoke Marijuana", date: "1994" },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "S. E. Rogie",
      trackedTitles: new Set(),
      sourceYear: 2022,
    });

    expect(result?.title).toBe("Dead Men Don't Smoke Marijuana");
  });

  test("excludes titles close to tracked ones (edition variants, punctuation)", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Amber (Deluxe Edition)", date: "2014" },
        { id: "r2", title: "Tri Repetae++", date: "1996" },
        { id: "r3", title: "Confield", date: "2001" },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(["amber", "tri repetae"]),
      sourceYear: 1995,
    });

    expect(result?.title).toBe("Confield");
  });

  test("returns null when every candidate is close to a tracked title", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Amber [2009 Remaster]", date: "2009" },
        { id: "r2", title: "Amber (Deluxe Edition)", date: "2014" },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(["amber"]),
      sourceYear: 1994,
    });

    expect(result).toBeNull();
  });

  test("prefers the release closest in year over the preferred length", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Anvil Vapre", date: "1995", media: [{ "track-count": 4 }] },
        { id: "r2", title: "Chiastic Slide", date: "1997", media: [{ "track-count": 9 }] },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    // The EP shares the source release's year, so it wins despite "longer"
    // being the default length preference.
    expect(result?.title).toBe("Anvil Vapre");
  });

  test("breaks year ties with the length preference", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Anvil Vapre", date: "1995", media: [{ "track-count": 4 }] },
        { id: "r2", title: "Tri Repetae", date: "1995", media: [{ "track-count": 9 }] },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    expect(result?.title).toBe("Tri Repetae");
  });

  test("breaks year ties towards shorter releases when asked to", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Anvil Vapre", date: "1995", media: [{ "track-count": 4 }] },
        { id: "r2", title: "Tri Repetae", date: "1995", media: [{ "track-count": 9 }] },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
      lengthPreference: "shorter",
    });

    expect(result?.title).toBe("Anvil Vapre");
  });

  test("treats years either side of the source as equally close", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Anvil Vapre", date: "1997", media: [{ "track-count": 4 }] },
        { id: "r2", title: "Incunabula", date: "1993", media: [{ "track-count": 9 }] },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    // Two years before and two years after are the same distance, so the
    // length preference decides — a suggestion is not biased towards later work.
    expect(result?.title).toBe("Incunabula");
  });

  test("falls back to the length preference when there is no source year", async () => {
    // Nothing to be close to, so the old ranking stands: preferred length
    // first, most recent breaking its ties.
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Anvil Vapre", date: "2005", media: [{ "track-count": 4 }] },
        { id: "r2", title: "Chiastic Slide", date: "1997", media: [{ "track-count": 9 }] },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: null,
    });

    expect(result?.title).toBe("Chiastic Slide");
  });

  test("ranks releases without track data below sized ones", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Mystery Comp", date: "1995" },
        {
          id: "r2",
          title: "Tri Repetae",
          date: "1995",
          media: [{ "track-count": 5 }, { "track-count": 5 }],
        },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    // Track counts sum across media (5 + 5 = 10) and a sized release always
    // beats one MusicBrainz has no media data for.
    expect(result?.title).toBe("Tri Repetae");
  });

  test("browses the artist's releases with media and release groups", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([]),
    );

    await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    // A release browse, not an artist lookup: the lookup caps at 25 releases
    // and nests no release-group, so every suggestion read as an album.
    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/release?");
    expect(url).toContain("artist=artist-uuid");
    expect(url).toContain("inc=media%2Brelease-groups");
    expect(url).toContain("limit=100");
  });

  test("pages through a discography larger than one browse page", async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      id: `r${i}`,
      title: `Early Record ${i}`,
      date: "1990",
      "release-group": { id: `rg${i}`, "primary-type": "Album" },
    }));
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(makeMbArtistReleasesResponse(firstPage))
      .mockResolvedValueOnce(
        makeMbArtistReleasesResponse([
          {
            id: "r-late",
            title: "Late Album",
            date: "2020",
            "release-group": { id: "rg-late", "primary-type": "Album" },
          },
        ]),
      );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Prolific Artist",
      trackedTitles: new Set(),
      sourceYear: 2020,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const [secondUrl] = fetchSpy.mock.calls[1] as [string, RequestInit];
    expect(secondUrl).toContain("offset=100");
    expect(result?.title).toBe("Late Album");
  });

  test("stops paging at the cap even when every page comes back full", async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: `r${i}`,
      title: `Record ${i}`,
      date: "1990",
    }));
    // A fresh Response per call — a body can only be read once.
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () =>
      makeMbArtistReleasesResponse(fullPage),
    );

    await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Endless Artist",
      trackedTitles: new Set(),
      sourceYear: 1990,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(10);
  });

  test("excludes promos and bootlegs — they have nowhere to hear them", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Promo Only", date: "1995", status: "Promotion" },
        { id: "r2", title: "Bootleg Only", date: "1995", status: "Bootleg" },
        { id: "r3", title: "Official Record", date: "1995", status: "Official" },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    expect(result?.title).toBe("Official Record");
  });

  test("keeps releases MusicBrainz gives no status for", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([{ id: "r1", title: "Status Unknown", date: "1995" }]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    expect(result?.title).toBe("Status Unknown");
  });

  test("drops singles under the longer preference even when they share the source year", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        {
          id: "r1",
          title: "Same Year Single",
          date: "1995",
          "release-group": { id: "rg1", "primary-type": "Single" },
          media: [{ "track-count": 2 }],
        },
        {
          id: "r2",
          title: "Later Album",
          date: "1997",
          "release-group": { id: "rg2", "primary-type": "Album" },
          media: [{ "track-count": 9 }],
        },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    // Year proximity used to hand every slot to the single; the album wins
    // now the single is out of the running.
    expect(result?.title).toBe("Later Album");
  });

  test("falls back to singles when the artist has nothing else", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        {
          id: "r1",
          title: "Only Single",
          date: "1995",
          "release-group": { id: "rg1", "primary-type": "Single" },
        },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "One Single Band",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    expect(result?.title).toBe("Only Single");
  });

  test("keeps singles in the running under the shorter preference", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        {
          id: "r1",
          title: "Same Year Single",
          date: "1995",
          "release-group": { id: "rg1", "primary-type": "Single" },
          media: [{ "track-count": 2 }],
        },
        {
          id: "r2",
          title: "Later Album",
          date: "1997",
          "release-group": { id: "rg2", "primary-type": "Album" },
          media: [{ "track-count": 9 }],
        },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
      lengthPreference: "shorter",
    });

    expect(result?.title).toBe("Same Year Single");
  });

  test("carries the release group's MBID so artwork can be looked up at group level", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        {
          id: "r1",
          title: "Tri Repetae",
          date: "1995",
          "release-group": { id: "rg1", "primary-type": "Album" },
        },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    expect(result?.musicbrainzReleaseGroupId).toBe("rg1");
  });

  test("takes itemType from the release group — releases have no primary type", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        {
          id: "r1",
          title: "Anvil Vapre",
          date: "1995",
          "release-group": { id: "rg1", "primary-type": "EP" },
        },
      ]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    expect(result?.itemType).toBe("ep");
  });

  test("leaves the release group MBID null when MusicBrainz omits the group", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([{ id: "r1", title: "Tri Repetae", date: "1995" }]),
    );

    const result = await findSuggestedRelease({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1995,
    });

    expect(result?.musicbrainzReleaseGroupId).toBeNull();
    expect(result?.itemType).toBe("album");
  });

  test("returns up to `limit` releases, best first", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Amber", date: "1994" },
        { id: "r2", title: "Tri Repetae", date: "1995" },
        { id: "r3", title: "Chiastic Slide", date: "1997" },
        { id: "r4", title: "Confield", date: "2001" },
      ]),
    );

    const results = await findSuggestedReleases({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1996,
      limit: 3,
    });

    expect(results.map((r) => r.title)).toEqual(["Tri Repetae", "Chiastic Slide", "Amber"]);
  });

  test("returns fewer than `limit` when the artist has fewer untracked releases", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Amber", date: "1994" },
        { id: "r2", title: "Tri Repetae", date: "1995" },
      ]),
    );

    const results = await findSuggestedReleases({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(["amber"]),
      sourceYear: 1996,
      limit: 3,
    });

    expect(results.map((r) => r.title)).toEqual(["Tri Repetae"]);
  });

  test("offers distinct records, not several pressings of one", async () => {
    // MB lists each pressing separately — same release group, different ids.
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Tri Repetae", date: "1995", "release-group": { id: "rg-tri" } },
        {
          id: "r2",
          title: "Tri Repetae (Japanese Edition)",
          date: "1995",
          "release-group": { id: "rg-tri" },
        },
        { id: "r3", title: "Chiastic Slide", date: "1997", "release-group": { id: "rg-chi" } },
      ]),
    );

    const results = await findSuggestedReleases({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1996,
      limit: 3,
    });

    expect(results.map((r) => r.title)).toEqual(["Tri Repetae", "Chiastic Slide"]);
  });

  test("treats near-identical titles as the same record when there are no group ids", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistReleasesResponse([
        { id: "r1", title: "Tri Repetae", date: "1995" },
        { id: "r2", title: "Tri Repetae [2009 Remaster]", date: "2009" },
      ]),
    );

    const results = await findSuggestedReleases({
      mbArtistId: "artist-uuid",
      artistName: "Autechre",
      trackedTitles: new Set(),
      sourceYear: 1996,
      limit: 3,
    });

    expect(results.map((r) => r.title)).toEqual(["Tri Repetae"]);
  });

  test("throws on fetch error so callers can distinguish failure from no-candidates", async () => {
    spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("network error"));

    expect(
      findSuggestedRelease({
        mbArtistId: "artist-uuid",
        artistName: "Autechre",
        trackedTitles: new Set(),
        sourceYear: 1995,
      }),
    ).rejects.toThrow("network error");
  });

  test("throws on a non-2xx MusicBrainz response (e.g. rate limiting)", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(new Response("rate limited", { status: 503 }));

    expect(
      findSuggestedRelease({
        mbArtistId: "artist-uuid",
        artistName: "Autechre",
        trackedTitles: new Set(),
        sourceYear: 1995,
      }),
    ).rejects.toThrow("503");
  });
});

describe("fetchReleaseGroupIdForRelease", () => {
  afterEach(() => {
    mock.restore();
  });

  test("returns the release's parent group MBID", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "r1", "release-group": { id: "rg1" } }), {
        headers: { "content-type": "application/json" },
      }),
    );

    const result = await fetchReleaseGroupIdForRelease("r1");

    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/release/r1?");
    expect(url).toContain("inc=release-groups");
    expect(result).toBe("rg1");
  });

  test("returns null when the release carries no group", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "r1" }), {
        headers: { "content-type": "application/json" },
      }),
    );

    expect(await fetchReleaseGroupIdForRelease("r1")).toBeNull();
  });

  test("throws on a non-2xx response so the caller can retry later", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(new Response("rate limited", { status: 503 }));

    expect(fetchReleaseGroupIdForRelease("r1")).rejects.toThrow("503");
  });
});

describe("fetchReleaseGroupUrlRelations", () => {
  afterEach(() => {
    mock.restore();
  });

  test("reads the external links off a release group", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "rg1",
          relations: [
            { type: "streaming", url: { resource: "https://open.spotify.com/album/1" } },
            { type: "discogs", url: { resource: "https://www.discogs.com/master/1" } },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      ),
    );

    const relations = await fetchReleaseGroupUrlRelations("rg1");

    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/release-group/rg1?");
    expect(url).toContain("inc=url-rels");
    expect(relations).toEqual([
      { type: "streaming", url: "https://open.spotify.com/album/1" },
      { type: "discogs", url: "https://www.discogs.com/master/1" },
    ]);
  });

  test("skips relations with no url, and a group with none at all is empty", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "rg1", relations: [{ type: "part of", target: "rg2" }] }), {
        headers: { "content-type": "application/json" },
      }),
    );

    expect(await fetchReleaseGroupUrlRelations("rg1")).toEqual([]);
  });

  test("throws on a non-2xx response — a throttled request is not an absence of links", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(new Response("rate limited", { status: 503 }));

    expect(fetchReleaseGroupUrlRelations("rg1")).rejects.toThrow("503");
  });
});

describe("fetchReleaseUrlRelations", () => {
  afterEach(() => {
    mock.restore();
  });

  test("reads the external links off a release", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "r1",
          relations: [
            { type: "streaming", url: { resource: "https://music.apple.com/gb/album/6769093260" } },
            {
              type: "purchase for download",
              url: { resource: "https://music.apple.com/gb/album/6769093260" },
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      ),
    );

    const relations = await fetchReleaseUrlRelations("r1");

    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/release/r1?");
    expect(url).toContain("inc=url-rels");
    expect(relations).toEqual([
      { type: "streaming", url: "https://music.apple.com/gb/album/6769093260" },
      { type: "purchase for download", url: "https://music.apple.com/gb/album/6769093260" },
    ]);
  });

  test("a release with no relations is empty", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "r1" }), {
        headers: { "content-type": "application/json" },
      }),
    );

    expect(await fetchReleaseUrlRelations("r1")).toEqual([]);
  });

  test("throws on a non-2xx response — a throttled request is not an absence of links", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(new Response("rate limited", { status: 503 }));

    expect(fetchReleaseUrlRelations("r1")).rejects.toThrow("503");
  });
});

// ---------------------------------------------------------------------------
// Release groups & artist search (artist watch)
// ---------------------------------------------------------------------------

function makeReleaseGroupResponse(groups: unknown[]): Response {
  return new Response(JSON.stringify({ "release-groups": groups }), {
    headers: { "content-type": "application/json" },
  });
}

function releaseGroup(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `rg-${Math.random().toString(36).slice(2)}`,
    title: "A Record",
    "primary-type": "Album",
    "secondary-types": [],
    "first-release-date": "2026-06-01",
    ...overrides,
  };
}

describe("fetchArtistReleaseGroups", () => {
  afterEach(() => {
    mock.restore();
  });

  test("parses a page of release groups", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeReleaseGroupResponse([
        releaseGroup({
          id: "rg-1",
          title: "On the Beach",
          "secondary-types": ["Live"],
          "first-release-date": "1974-07-19",
        }),
      ]),
    );

    const groups = await fetchArtistReleaseGroups("artist-uuid");

    expect(groups).toEqual([
      {
        id: "rg-1",
        title: "On the Beach",
        primaryType: "Album",
        secondaryTypes: ["Live"],
        firstReleaseDate: "1974-07-19",
      },
    ]);
  });

  test("keeps a missing first-release-date as null rather than inventing one", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeReleaseGroupResponse([releaseGroup({ "first-release-date": "" })]),
    );

    const groups = await fetchArtistReleaseGroups("artist-uuid");

    expect(groups[0].firstReleaseDate).toBeNull();
  });

  test("paginates only when a page comes back full", async () => {
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        makeReleaseGroupResponse(Array.from({ length: 100 }, () => releaseGroup())),
      )
      .mockResolvedValueOnce(makeReleaseGroupResponse([releaseGroup()]));

    const groups = await fetchArtistReleaseGroups("artist-uuid");

    expect(groups).toHaveLength(101);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[1][0])).toContain("offset=100");
  });

  test("throws with the status so the caller can tell a 503 from a miss", async () => {
    // A partial fetch must never be written as a baseline: every group it
    // missed would alert as new on the next successful poll.
    spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 503 }));

    let caught: unknown;
    try {
      await fetchArtistReleaseGroups("artist-uuid");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MusicBrainzHttpError);
    expect((caught as MusicBrainzHttpError).status).toBe(503);
  });
});

describe("searchArtistCandidates", () => {
  afterEach(() => {
    mock.restore();
  });

  test("returns the fields a human needs to tell two artists apart", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistSearchResponse([
        {
          id: "us-band",
          name: "Nirvana",
          score: 100,
          disambiguation: "90s US grunge band",
          country: "US",
          type: "Group",
          "life-span": { begin: "1987", end: "1994" },
        },
      ]),
    );

    const candidates = await searchArtistCandidates("Nirvana");

    expect(candidates).toEqual([
      {
        id: "us-band",
        name: "Nirvana",
        score: 100,
        disambiguation: "90s US grunge band",
        country: "US",
        type: "Group",
        lifeSpanBegin: "1987",
        lifeSpanEnd: "1994",
      },
    ]);
  });

  test("skips malformed entries rather than failing the whole search", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeMbArtistSearchResponse([{ name: "No Id" }, { id: "ok", name: "Real", score: 90 }]),
    );

    const candidates = await searchArtistCandidates("Whoever");

    expect(candidates.map((candidate) => candidate.id)).toEqual(["ok"]);
  });
});

describe("escapeLucene", () => {
  test("escapes reserved characters that would otherwise change the query", () => {
    // "Curtis/Live!" and "Cabra (Seiji Re-Rinse)" are both real fixture titles;
    // unescaped, the slash opens a regex and the parens open a group.
    expect(escapeLucene("Curtis/Live!")).toBe("Curtis\\/Live\\!");
    expect(escapeLucene("Cabra (Seiji Re-Rinse)")).toBe("Cabra \\(Seiji Re\\-Rinse\\)");
  });

  test("leaves ordinary text alone", () => {
    expect(escapeLucene("Land Of Hunger")).toBe("Land Of Hunger");
  });
});

describe("searchReleaseCandidates", () => {
  afterEach(() => {
    mock.restore();
  });

  /**
   * The `query` param as MusicBrainz receives it. URLSearchParams encodes
   * spaces as "+", which decodeURIComponent does not undo — asserting on the
   * raw string silently compares against "artist:Pipo's+4".
   */
  function makeSearchResponse(releases: unknown[]): Response {
    return new Response(JSON.stringify({ releases }), {
      headers: { "content-type": "application/json" },
    });
  }

  const CANDIDATE = {
    id: "release-uuid",
    title: "Un río de sangre",
    score: 100,
    date: "1978",
    country: "ES",
    "artist-credit": [{ name: "Violeta Parra", artist: { id: "artist-uuid" } }],
    "release-group": { id: "group-uuid" },
    "label-info": [{ label: { name: "Movieplay" }, "catalog-number": "17.1282" }],
  };

  test("quotes phrases by default", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(makeSearchResponse([]));

    await searchReleaseCandidates({ artist: "Violeta Parra", title: "Un Rio de Sangre" });

    const query = queryOf(fetchSpy.mock.calls[0]?.[0]);
    expect(query).toContain('artist:"Violeta Parra"');
    expect(query).toContain('release:"Un Rio de Sangre"');
  });

  test("a 503 is retried, not answered as a failure", async () => {
    // Throttling means "ask again slower" — a single 503 must not fail the
    // search. The backoff ladder is collapsed to nothing by the preload, so
    // the retry is immediate here.
    const fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(new Response("rate limited", { status: 503 }));
    fetchSpy.mockResolvedValueOnce(makeSearchResponse([{ ...CANDIDATE }]));

    const candidates = await searchReleaseCandidates({
      artist: "Violeta Parra",
      title: "Un Rio de Sangre",
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(candidates[0]?.id).toBe("release-uuid");
  });

  test("omits the quotes when asked, for the loose pass of a cascade", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(makeSearchResponse([]));

    await searchReleaseCandidates({ artist: "Pipo's 4", title: "O Encontro", quoted: false });

    const query = queryOf(fetchSpy.mock.calls[0]?.[0]);
    expect(query).toContain("artist:Pipo's 4");
    expect(query).not.toContain('artist:"');
  });

  test("escapes reserved characters inside a quoted phrase", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(makeSearchResponse([]));

    await searchReleaseCandidates({ artist: "Curtis Mayfield", title: "Curtis/Live!" });

    const query = queryOf(fetchSpy.mock.calls[0]?.[0]);
    expect(query).toContain('release:"Curtis\\/Live\\!"');
  });

  test("adds a date term only when a year is given", async () => {
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(makeSearchResponse([]))
      .mockResolvedValueOnce(makeSearchResponse([]));

    await searchReleaseCandidates({ artist: "a", title: "b" });
    expect(queryOf(fetchSpy.mock.calls[0]?.[0])).not.toContain("date:");

    await searchReleaseCandidates({ artist: "a", title: "b", year: 1978 });
    expect(queryOf(fetchSpy.mock.calls[1]?.[0])).toContain("AND date:1978");
  });

  test("requests five candidates, not one", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(makeSearchResponse([]));

    await searchReleaseCandidates({ artist: "a", title: "b" });

    // Taking the top hit on faith is how the old lookup returned J Balvin for
    // "Mi Raza"; verification needs alternatives to choose between.
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("limit=5");
  });

  test("extracts the release-group, artist id and label info", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(makeSearchResponse([CANDIDATE]));

    const [candidate] = await searchReleaseCandidates({ artist: "Violeta Parra", title: "x" });

    expect(candidate?.releaseGroupId).toBe("group-uuid");
    expect(candidate?.artistId).toBe("artist-uuid");
    expect(candidate?.artistCredit).toBe("Violeta Parra");
    expect(candidate?.label).toBe("Movieplay");
    expect(candidate?.catalogueNumber).toBe("17.1282");
    expect(candidate?.score).toBe(100);
  });

  test("carries the release group's primary type", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeSearchResponse([
        {
          id: "single-uuid",
          title: "Ainsi soit-il",
          "release-group": { id: "rg-single", "primary-type": "Single" },
        },
        {
          id: "album-uuid",
          title: "Ainsi soit\u2010il",
          "release-group": { id: "rg-album", "primary-type": "Album" },
        },
      ]),
    );

    const candidates = await searchReleaseCandidates({ artist: "Louis Chedid", title: "x" });

    expect(candidates.map((c) => c.itemType)).toEqual(["single", "album"]);
  });

  test("an untyped release group falls back to album", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(makeSearchResponse([CANDIDATE]));

    const [candidate] = await searchReleaseCandidates({ artist: "Violeta Parra", title: "x" });

    expect(candidate?.itemType).toBe("album");
  });

  test("joins a multi-artist credit with its join phrases", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeSearchResponse([
        {
          id: "r",
          title: "Two Giants Clash",
          "artist-credit": [{ name: "Yellowman", joinphrase: " & " }, { name: "Josey Wales" }],
        },
      ]),
    );

    const [candidate] = await searchReleaseCandidates({ artist: "Yellowman", title: "x" });

    expect(candidate?.artistCredit).toBe("Yellowman & Josey Wales");
  });

  test("throws on a non-2xx so throttling is not mistaken for absence", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 503 }));

    await expect(searchReleaseCandidates({ artist: "a", title: "b" })).rejects.toBeInstanceOf(
      MusicBrainzHttpError,
    );
  });

  test("skips malformed entries rather than failing the search", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      makeSearchResponse([null, { title: "no id" }, CANDIDATE]),
    );

    const candidates = await searchReleaseCandidates({ artist: "a", title: "b" });

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.id).toBe("release-uuid");
  });
});

describe("searchReleaseCandidates — compilations", () => {
  afterEach(() => {
    mock.restore();
  });

  test("pins a compilation search to the Various Artists entity", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ releases: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await searchReleaseCandidates({
      artist: "Antonio Carlos e Jocafi",
      title: "O Primeiro Amor",
      variousArtists: true,
    });

    const query = queryOf(fetchSpy.mock.calls[0]?.[0]);
    // The act on the sleeve must not be in the query — the record is filed
    // under Various Artists and searching for the duo returns nothing.
    expect(query).not.toContain("Antonio Carlos");
    expect(query).toContain(`arid:${VARIOUS_ARTISTS_MBID}`);
    expect(query).toContain('release:"O Primeiro Amor"');
  });
});

describe("fetchReleaseGroupDetail", () => {
  afterEach(() => {
    mock.restore();
  });

  function json(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
  }

  const GROUP = {
    id: "rg1",
    title: "Tri Repetae",
    "primary-type": "Album",
    "secondary-types": ["Live"],
    "first-release-date": "1995-11-13",
    disambiguation: "original UK pressing",
    "artist-credit": [{ name: "Autechre", joinphrase: " & " }, { name: "Gescom" }],
    relations: [
      { type: "streaming", url: { resource: "https://open.spotify.com/album/1" } },
      { type: "discogs", url: { resource: "https://www.discogs.com/master/1" } },
    ],
  };

  test("assembles the group, its links and a stand-in tracklist", async () => {
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json(GROUP))
      .mockResolvedValueOnce(
        json({
          releases: [
            {
              id: "rel1",
              title: "Tri Repetae",
              date: "1995-11-13",
              status: "Official",
              country: "GB",
              "label-info": [{ label: { name: "Warp" }, "catalog-number": "WARP38" }],
              media: [
                {
                  format: ' 12" Vinyl',
                  tracks: [
                    { number: "A1", title: "Dael", length: 300_000 },
                    { number: "A2", title: "Clipper", recording: { length: 420_000 } },
                  ],
                },
              ],
            },
          ],
        }),
      );

    const detail = await fetchReleaseGroupDetail("rg1");

    const [groupUrl] = fetchSpy.mock.calls[0] as [string];
    expect(groupUrl).toContain("/release-group/rg1?");
    expect(groupUrl).toContain("inc=url-rels%2Bartist-credits");
    const [browseUrl] = fetchSpy.mock.calls[1] as [string];
    expect(browseUrl).toContain("release-group=rg1");

    expect(detail.primaryType).toBe("Album");
    expect(detail.secondaryTypes).toEqual(["Live"]);
    expect(detail.firstReleaseDate).toBe("1995-11-13");
    expect(detail.disambiguation).toBe("original UK pressing");
    expect(detail.artistCredit).toBe("Autechre & Gescom");
    expect(detail.links).toEqual([
      { type: "streaming", url: "https://open.spotify.com/album/1" },
      { type: "discogs", url: "https://www.discogs.com/master/1" },
    ]);

    // A track's own length wins; the recording's stands in when it has none.
    expect(detail.tracks).toEqual([
      { number: "A1", title: "Dael", lengthMs: 300_000 },
      { number: "A2", title: "Clipper", lengthMs: 420_000 },
    ]);
    expect(detail.trackCount).toBe(2);
    expect(detail.totalLengthMs).toBe(720_000);
    expect(detail.label).toBe("Warp");
    expect(detail.country).toBe("GB");
    expect(detail.format).toBe(' 12" Vinyl');
    expect(detail.releaseTitle).toBe("Tri Repetae");
    expect(detail.releaseDate).toBe("1995-11-13");
  });

  test("stands the group in with the earliest official release that has a tracklist", async () => {
    spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json(GROUP))
      .mockResolvedValueOnce(
        json({
          releases: [
            // No tracklist at all — never the answer, however early.
            { id: "rel0", title: "Promo", date: "1995-01-01", status: "Official", media: [] },
            {
              id: "rel2",
              title: "2008 reissue",
              date: "2008-01-01",
              status: "Official",
              media: [{ tracks: [{ number: "1", title: "Dael" }] }],
            },
            {
              id: "rel1",
              title: "Original",
              date: "1995-11-13",
              status: "Official",
              media: [{ tracks: [{ number: "1", title: "Dael" }] }],
            },
            // Earlier still, but a bootleg is not the record people mean.
            {
              id: "rel3",
              title: "Bootleg",
              date: "1995-01-02",
              status: "Bootleg",
              media: [{ tracks: [{ number: "1", title: "Dael" }] }],
            },
          ],
        }),
      );

    const detail = await fetchReleaseGroupDetail("rg1");
    expect(detail.releaseTitle).toBe("Original");
  });

  test("a total length is only claimed when every track carries one", async () => {
    spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json(GROUP))
      .mockResolvedValueOnce(
        json({
          releases: [
            {
              id: "rel1",
              media: [
                {
                  tracks: [
                    { number: "1", title: "Dael", length: 300_000 },
                    { number: "2", title: "Clipper" },
                  ],
                },
              ],
            },
          ],
        }),
      );

    const detail = await fetchReleaseGroupDetail("rg1");
    expect(detail.tracks).toHaveLength(2);
    expect(detail.totalLengthMs).toBeNull();
  });

  test("a failed release browse still yields the group — the tracklist is the nice-to-have", async () => {
    spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json(GROUP))
      .mockResolvedValue(new Response("rate limited", { status: 503 }));

    const detail = await fetchReleaseGroupDetail("rg1");
    expect(detail.tracks).toEqual([]);
    expect(detail.trackCount).toBeNull();
    expect(detail.releaseTitle).toBeNull();
    expect(detail.links).toHaveLength(2);
  });

  test("throws on a non-2xx group lookup — a throttled request is not an empty record", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 503 }));
    expect(fetchReleaseGroupDetail("rg1")).rejects.toThrow("503");
  });
});
