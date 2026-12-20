import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  checkReleaseLink,
  checkSuggestionLink,
  isListenableRelation,
  pickExternalLink,
  type ReleaseLinkDeps,
  type SuggestionLinkDeps,
} from "../../app/release-link-check";
import type { MbUrlRelation } from "../../adapters/musicbrainz/index";
import type { ServiceSearchResult } from "../../ports/service-search";

const QUERY = {
  title: "Ordinary Record",
  artistName: "Ordinary Artist",
  mbReleaseGroupId: "rg-1",
};

function makeDeps(overrides: Partial<ReleaseLinkDeps> = {}): ReleaseLinkDeps {
  return {
    getService: async () => "apple_music",
    searchService: async () => null,
    fetchExternalLinks: async () => [],
    ...overrides,
  };
}

const APPLE_HIT: ServiceSearchResult = {
  url: "https://music.apple.com/gb/album/ordinary-record/1",
  artworkUrl: "https://example.test/cover.jpg",
};

// The gate is a no-op with external lookups switched off (see the module note).
// The flag is cleared around every test in both directions: bun runs the whole
// suite in one process, and files like release-route.test.ts need it unset —
// a leak here would silently disable their lookups.
beforeEach(() => {
  delete process.env.OTB_DISABLE_EXTERNAL_LOOKUPS;
});

afterEach(() => {
  mock.restore();
  delete process.env.OTB_DISABLE_EXTERNAL_LOOKUPS;
});

describe("pickExternalLink", () => {
  test("prefers a streaming relation over a database one", () => {
    const relations: MbUrlRelation[] = [
      { type: "discogs", url: "https://www.discogs.com/master/1" },
      { type: "streaming", url: "https://open.spotify.com/album/1" },
    ];
    expect(pickExternalLink(relations)?.url).toBe("https://open.spotify.com/album/1");
  });

  test("still returns a relation type we don't rank — any external link is evidence", () => {
    const relations: MbUrlRelation[] = [{ type: "wikidata", url: "https://www.wikidata.org/Q1" }];
    expect(pickExternalLink(relations)?.url).toBe("https://www.wikidata.org/Q1");
  });

  test("returns null when there are no relations at all", () => {
    expect(pickExternalLink([])).toBeNull();
  });
});

describe("checkReleaseLink", () => {
  test("the provider of choice answering is the whole check", async () => {
    const fetchExternalLinks = mock(async () => []);
    const outcome = await checkReleaseLink(
      QUERY,
      makeDeps({ searchService: async () => APPLE_HIT, fetchExternalLinks }),
    );

    expect(outcome.kind).toBe("found");
    if (outcome.kind !== "found") return;
    expect(outcome.link.via).toBe("provider");
    expect(outcome.link.url).toBe(APPLE_HIT.url);
    expect(outcome.link.sourceName).toBe("apple_music");
    expect(outcome.link.foundBy).toBe("Apple Music");
    // The cover art comes free with the match, and MusicBrainz isn't troubled.
    expect(outcome.link.artworkUrl).toBe(APPLE_HIT.artworkUrl);
    expect(fetchExternalLinks).not.toHaveBeenCalled();
  });

  test("falls back to the release group's external links", async () => {
    const outcome = await checkReleaseLink(
      QUERY,
      makeDeps({
        fetchExternalLinks: async () => [
          { type: "free streaming", url: "https://ordinary.bandcamp.com/album/ordinary-record" },
        ],
      }),
    );

    expect(outcome.kind).toBe("found");
    if (outcome.kind !== "found") return;
    expect(outcome.link.via).toBe("musicbrainz");
    expect(outcome.link.sourceName).toBe("bandcamp");
    expect(outcome.link.foundBy).toBe("MusicBrainz");
    expect(outcome.link.providerSearched).toBe(true);
  });

  test("an external link on no service we model still counts, with no source", async () => {
    const outcome = await checkReleaseLink(
      QUERY,
      makeDeps({
        fetchExternalLinks: async () => [
          { type: "official homepage", url: "https://label.test/1" },
        ],
      }),
    );

    expect(outcome.kind).toBe("found");
    if (outcome.kind !== "found") return;
    expect(outcome.link.sourceName).toBeNull();
  });

  test("neither source has anything", async () => {
    const outcome = await checkReleaseLink(QUERY, makeDeps());
    expect(outcome).toEqual({ kind: "none", service: "apple_music", providerSearched: true });
  });

  test("a release with no release group id falls back to nothing", async () => {
    const fetchExternalLinks = mock(async () => []);
    const outcome = await checkReleaseLink(
      { ...QUERY, mbReleaseGroupId: null },
      makeDeps({ fetchExternalLinks }),
    );

    expect(outcome.kind).toBe("none");
    expect(fetchExternalLinks).not.toHaveBeenCalled();
  });

  test("a MusicBrainz failure is not an absence", async () => {
    const outcome = await checkReleaseLink(
      QUERY,
      makeDeps({
        fetchExternalLinks: async () => {
          throw new Error("MusicBrainz returned 503");
        },
      }),
    );

    expect(outcome).toEqual({ kind: "failed", message: "MusicBrainz returned 503" });
  });

  test("a provider failure is survivable while MusicBrainz still answers", async () => {
    const outcome = await checkReleaseLink(
      QUERY,
      makeDeps({
        searchService: async () => {
          throw new Error("itunes timed out");
        },
        fetchExternalLinks: async () => [
          { type: "streaming", url: "https://open.spotify.com/album/1" },
        ],
      }),
    );

    expect(outcome.kind).toBe("found");
    if (outcome.kind !== "found") return;
    expect(outcome.link.providerSearched).toBe(false);
  });

  test("a provider failure with nothing on MusicBrainz is a failure, not a refusal", async () => {
    const outcome = await checkReleaseLink(
      QUERY,
      makeDeps({
        searchService: async () => {
          throw new Error("itunes timed out");
        },
      }),
    );

    expect(outcome).toEqual({ kind: "failed", message: "itunes timed out" });
  });

  test("nothing is asked when external lookups are switched off", async () => {
    process.env.OTB_DISABLE_EXTERNAL_LOOKUPS = "1";
    const searchService = mock(async () => null);
    const fetchExternalLinks = mock(async () => []);

    const outcome = await checkReleaseLink(QUERY, makeDeps({ searchService, fetchExternalLinks }));

    expect(outcome).toEqual({ kind: "unchecked" });
    expect(searchService).not.toHaveBeenCalled();
    expect(fetchExternalLinks).not.toHaveBeenCalled();
  });
});

describe("isListenableRelation", () => {
  test("streaming and free-download relations are listenable", () => {
    for (const type of ["streaming", "free streaming", "download for free"]) {
      expect(isListenableRelation({ type, url: "https://example.test/1" })).toBe(true);
    }
  });

  test("database and prose relations are not listenable", () => {
    for (const type of ["discogs", "wikidata", "wikipedia", "official homepage"]) {
      expect(isListenableRelation({ type, url: "https://example.test/1" })).toBe(false);
    }
  });

  test("a known listenable host counts when the relation has no type", () => {
    expect(isListenableRelation({ type: null, url: "https://ordinary.bandcamp.com/album/1" })).toBe(
      true,
    );
    expect(isListenableRelation({ type: null, url: "https://en.wikipedia.org/wiki/1" })).toBe(
      false,
    );
  });

  test("the relation type is the authority over the host", () => {
    // A Bandcamp page MB marks as mail-order only is not somewhere to listen.
    expect(
      isListenableRelation({
        type: "purchase for mail-order",
        url: "https://ordinary.bandcamp.com/album/1",
      }),
    ).toBe(false);
  });

  test("an unparseable url is not a link", () => {
    expect(isListenableRelation({ type: "streaming", url: "not a url" })).toBe(false);
  });
});

describe("checkSuggestionLink", () => {
  const SUGGESTION_QUERY = {
    title: "Ordinary Record",
    artistName: "Ordinary Artist",
    musicbrainzReleaseId: "r-1",
    musicbrainzReleaseGroupId: "rg-1",
  };

  function makeSuggestionDeps(overrides: Partial<SuggestionLinkDeps> = {}): SuggestionLinkDeps {
    return {
      getService: async () => "apple_music",
      searchService: async () => null,
      fetchReleaseLinks: async () => [],
      fetchGroupLinks: async () => [],
      ...overrides,
    };
  }

  test("the provider of choice answering is the whole check", async () => {
    const fetchReleaseLinks = mock(async () => []);
    const fetchGroupLinks = mock(async () => []);
    const outcome = await checkSuggestionLink(
      SUGGESTION_QUERY,
      makeSuggestionDeps({
        searchService: async () => APPLE_HIT,
        fetchReleaseLinks,
        fetchGroupLinks,
      }),
    );

    expect(outcome).toEqual({
      kind: "found",
      url: APPLE_HIT.url,
      foundBy: "Apple Music",
    });
    expect(fetchReleaseLinks).not.toHaveBeenCalled();
    expect(fetchGroupLinks).not.toHaveBeenCalled();
  });

  test("a listenable link on the release counts when the provider has nothing", async () => {
    const fetchGroupLinks = mock(async () => []);
    const outcome = await checkSuggestionLink(
      SUGGESTION_QUERY,
      makeSuggestionDeps({
        fetchReleaseLinks: async () => [
          { type: "streaming", url: "https://open.spotify.com/album/1" },
        ],
        fetchGroupLinks,
      }),
    );

    expect(outcome).toEqual({
      kind: "found",
      url: "https://open.spotify.com/album/1",
      foundBy: "MusicBrainz",
    });
    expect(fetchGroupLinks).not.toHaveBeenCalled();
  });

  test("falls back to the group's links when the release has none", async () => {
    const outcome = await checkSuggestionLink(
      SUGGESTION_QUERY,
      makeSuggestionDeps({
        fetchGroupLinks: async () => [
          { type: null, url: "https://ordinary.bandcamp.com/album/ordinary-record" },
        ],
      }),
    );

    expect(outcome.kind).toBe("found");
    if (outcome.kind !== "found") return;
    expect(outcome.url).toBe("https://ordinary.bandcamp.com/album/ordinary-record");
  });

  test("database-only links are not somewhere to listen", async () => {
    const outcome = await checkSuggestionLink(
      SUGGESTION_QUERY,
      makeSuggestionDeps({
        fetchReleaseLinks: async () => [
          { type: "discogs", url: "https://www.discogs.com/master/1" },
        ],
        fetchGroupLinks: async () => [
          { type: "wikipedia", url: "https://en.wikipedia.org/wiki/1" },
        ],
      }),
    );

    expect(outcome).toEqual({ kind: "none" });
  });

  test("a MusicBrainz failure is not an absence", async () => {
    const outcome = await checkSuggestionLink(
      SUGGESTION_QUERY,
      makeSuggestionDeps({
        fetchReleaseLinks: async () => {
          throw new Error("MusicBrainz returned 503");
        },
      }),
    );

    expect(outcome).toEqual({ kind: "failed", message: "MusicBrainz returned 503" });
  });

  test("the group can still answer when the release lookup failed", async () => {
    const outcome = await checkSuggestionLink(
      SUGGESTION_QUERY,
      makeSuggestionDeps({
        fetchReleaseLinks: async () => {
          throw new Error("MusicBrainz returned 503");
        },
        fetchGroupLinks: async () => [
          { type: "streaming", url: "https://open.spotify.com/album/1" },
        ],
      }),
    );

    expect(outcome.kind).toBe("found");
  });

  test("a provider failure with nothing listenable on MusicBrainz is a failure", async () => {
    const outcome = await checkSuggestionLink(
      SUGGESTION_QUERY,
      makeSuggestionDeps({
        searchService: async () => {
          throw new Error("itunes timed out");
        },
      }),
    );

    expect(outcome).toEqual({ kind: "failed", message: "itunes timed out" });
  });

  test("skips entities whose id is missing", async () => {
    const fetchReleaseLinks = mock(async () => []);
    const fetchGroupLinks = mock(async () => []);
    const outcome = await checkSuggestionLink(
      { ...SUGGESTION_QUERY, musicbrainzReleaseId: null, musicbrainzReleaseGroupId: null },
      makeSuggestionDeps({ fetchReleaseLinks, fetchGroupLinks }),
    );

    expect(outcome).toEqual({ kind: "none" });
    expect(fetchReleaseLinks).not.toHaveBeenCalled();
    expect(fetchGroupLinks).not.toHaveBeenCalled();
  });

  test("nothing is asked when external lookups are switched off", async () => {
    process.env.OTB_DISABLE_EXTERNAL_LOOKUPS = "1";
    const searchService = mock(async () => null);

    const outcome = await checkSuggestionLink(
      SUGGESTION_QUERY,
      makeSuggestionDeps({ searchService }),
    );

    expect(outcome).toEqual({ kind: "unchecked" });
    expect(searchService).not.toHaveBeenCalled();
  });
});
