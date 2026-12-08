# Roundup / list ingest — pick entries off a shared article

Design settled by grill on 2026-12-08. Reference page:
`https://pitchfork.com/story/the-30-best-electronic-albums-of-2026/` (fetched,
1.29 MB; `</head>` ends ~318 KB in, first entry ~343 KB in — today's 250 KB
generic fetch never reaches the list, so the share currently degrades to one
`mix` item named after the article).

Companion deferrals: `2026-12-08-notes-as-array-design.md`,
`2026-12-08-enrichment-burst-pacing-design.md`.

## Problem

Sharing a best-of list should let the user pick which entries to add, with the
entry's prose as the note, the site as the source, the entry's cover art, its
rank, and a link on the active streaming service — in the share sheet and the
web add form alike. The picker machinery already exists end-to-end
(`409 ambiguous_link` → release picker → `selectedCandidateIds` → one item per
pick); the gaps are extraction, the candidate payload, and creation-time
link/notes handling.

## Decisions (grill answers)

- **Any roundup/list, any site** — not Pitchfork-only.
- **All `pitchfork.com` URLs → pitchfork source** (reviews keep today's scrape).
- **Hostname sources now** for unmodeled sites (badge shows the site, not "Link").
- **Listicles only**: the roundup URL is primary and store links secondary for
  article-style lists. Mixcloud profiles / label catalogues keep today's
  convention (the release's own page promoted to primary).
- An entry's own **review/content page stays secondary** (editorial link);
  the roundup URL remains primary.
- **Save all store links** found per entry (Apple, Bandcamp, Spotify, Tidal,
  Amazon, Rough Trade…); unmodeled hosts save with a null source. Read from the
  entry's commerce and link-only rows, not its editorial prose — a prose link to
  another record or a press page is neither this entry's store nor its content
  page.
- **Deterministic extraction first**; a per-entry model call as the generic
  fallback, concurrency-capped. **~10 min scrape cache** between the 409 and the
  re-post. **20 s fetch budget** with "Reading the list…" progress.
- **Notes**: all prose paragraphs, verbatim, no cap; order
  **description — user's share note — From {title} (url)** (provenance last).
  Notes-as-array deferred.
- **Rank** in the picker row and candidate evidence — not in the notes.
- **itemType inferred** across the full vocabulary, **defined once in domain**
  (album, compilation, ep, mix…); no mix-series keyword list;
  Various Artists → compilation under a **canonical VA artist pinned `muted`**
  (never watched/polled). The resolver's VA search already exists
  (`resolveMusicBrainzCompilation`).
- **Active service setting** drives gap-fill search; store links captured from
  the page mean most items need no search at all. Burst pacing deferred.
- **Dupe premark**: rows flagged "In your list", default unchecked, still
  selectable (insert skips them; `items_skipped` reports the count);
  "Select all" excludes premarked rows.
- **Picker**: article order (30→1), compact rows (cover thumb + rank + title +
  artist, no prose snippet), same upgrades in the web picker.
- **Year + genre inferred from the page title**; label from the entry caption.
- Zero-release Pitchfork story → **OG fallback** (article filed as a `mix`).
  One-release story → single item, story URL primary, **no picker**.
- Glyph titles (Four Tet) stored **verbatim**; degradation accepted. Verified:
  `normalize()` is lowercase+trim only — no false dedupe collisions; candidate
  ids carry an index prefix.
- Tracking params stripped where easy; storefront left as printed.

## Approach

### 1. Sources

**Registry** (`adapters/registry.ts`): widen the pitchfork pattern to
`^https?://(?:www\.)?pitchfork\.com/` (any path). `scrapePitchfork` branches:
`/reviews/albums/` keeps the head-only OG/JSON-LD review scrape; every other
path runs the story scrape (§2). `sourceNamesReleaseDate("pitchfork")` stays
false — lists name released records, and the link-preview must not pay for a
1.5 MB fetch.

**Hostname sources** are a *display/storage* concern, not a classification one:
`parseUrl` keeps returning `unknown` for unmodeled hosts, so the registry
contract and the closed `SourceName` union (the modeled-source vocabulary for
adapters) stay intact, and hostname pages keep flowing through the generic
releases path with per-release dedupe — never the known-source URL
short-circuit.

- New domain helper `hostSourceForUrl(url)` → `{ name }`: strip `www.`, take the
  registrable label (`blog.stereogum.com` → `stereogum`, `ra.co` → `ra`), with a
  small two-part-TLD list (`co.uk`, `com.au`, `co.jp`, `co.nz`, `com.br`…).
  Look-alike domains get their own row and never borrow a modeled source's
  capabilities or listing key (the `ebay.com.de` lesson).
- At insert, the creator resolves-or-creates the `sources` row
  (`getOrCreateSource`): `displayName` from `og:site_name` when the scrape has
  one and the link's host is the page's own — a candidate pointing at another
  site (a label's shop) never borrows the listing's name, which is only written
  at creation — else the capitalized name; capabilities **inert** (all false —
  the schema's stated convention for unclassified sources; correctable later by
  migration, like `drizzle/0016_great_sandman.sql`).
- DB-facing types that read `sources.name` widen to `string` (`Source.name`,
  `MusicItemFull.primary_source`, …). Clients already cope: the release page
  prefers `link.display_name`, and `r/[id]`'s server fallback capitalizes the
  raw name. The mark stays generic; the label says the site.

### 2. Reading a list (`adapters/web`, shared by the pitchfork story branch and the generic path)

New roundup extractor beside `link-extractor.ts`:

- **Fetch**: `MAX_REVIEW_BYTES` (1.5 MB), `stopAt: "</body>"`, **20 s** budget.
- **Deterministic entry split first**: rank heading (`role="heading"` /
  numbered heading) → `h2`/`h3` "Artist: Title" (split on the **first** colon,
  so "A: X: Y" titles survive) → prose paragraphs → store-link anchors →
  figure `img` + caption. Pitchfork's current markup parses with **zero LLM**:
  exact prose, exact links, exact art.
- **Per-entry model fallback** for blocks the split can't read, once **≥2
  entries parsed deterministically** (the listicle structure gate — an ordinary
  article with one colon-bearing section heading stays cheap): one small call
  per entry returning `{artist, title, itemType, description}`, `temperature: 0`,
  concurrency cap ~5, through the shared AI seam (`completeJsonPrompt`, feature
  `link`) so whichever provider/model the environment names answers.
  `description` is a verbatim contiguous block scoped to the entry, **null when
  the page offers none** — a sentence merely mentioning a release in flowing
  prose is not a description. No key → deterministic-only; a failed entry
  degrades alone, not the whole page.
- **Listicle detection — structure gates, prose distinguishes**: listicle mode
  requires the page to parse into **≥2 discrete entries, each headed by a
  release name, with a content block scoped to that entry**, and those blocks
  carrying editorial prose. Repeated release-naming headings (ranked or not)
  are the gate; ranks corroborate but are not required.
  - Entry structure **with** scoped prose → listicle mode (roundup URL primary,
    store links secondary, description notes, rank).
  - Entry structure **without** prose (profiles, catalogues, product rows —
    price/availability lines are not editorial prose) → today's
    `matchReleaseUrls` promotion, unchanged.
  - **Flowing prose that merely mentions releases** (bios, news, features)
    produces no entries: the split finds no repeated release-heading structure,
    and the LLM fallback returns releases with `description: null` (it may only
    quote a contiguous block scoped to an entry). Those pages stay on today's
    generic flow — own-page promotion where matched, provenance note, no
    description notes. "Has prose" alone never makes a listicle.
- **Store links**: capture all per entry; classify with `parseUrl`
  (apple_music/spotify/bandcamp/tidal…), else null-source host links. Strip
  tracking where easy (`si`, `utm_*`, `ref`, affiliate `tag`/`asc` params);
  Apple `?i=` track deep-links reduced to the album via the existing
  `appleMusicAlbumUrl`; storefront path kept.
- **Artwork**: the entry's figure image (largest sensible srcset candidate) —
  never the page's OG banner, which today would stamp the list's GIF on all 30.
- **Label**: the entry caption ("Self-released") when present.
- **Year / genre**: inferred from the page title — year `\b(19|20)\d{2}\b`;
  genre matched against a small domain vocabulary (electronic, rock, jazz,
  hip-hop, rap, pop, folk, country, metal, ambient, experimental, r&b, soul,
  funk, reggae, latin, classical, blues, punk, indie…). No match → null;
  entry-level evidence wins over page-level inference.
- **itemType**: full vocabulary, **defined once in domain**. Today "mix" has no
  central definition — the union (`domain/types.ts`) carries no semantics, and
  the meaning lives scattered in the LLM prompt ("DJ mix, radio show or
  episode"), hardcoded NTS/Qobuz scrapes, the Discogs format table
  ("mixtape" → mix) and the OG fallback. Write the semantics beside the union
  (or `domain/item-types.ts`): mix = a continuous DJ mix, radio show or episode
  — a mix/broadcast recording, not a studio album; compilation = a
  various-artists collection; etc. Prompts and adapters reference it.
  - Roundup extraction uses **structural cues only**: VA artist → compilation;
    explicit " EP"/" E.P." in the title → ep; the entry's own heading/prose says
    mix/show/episode → mix; else album. **No mix-series keyword list** —
    DJ-Kicks is caught because its prose calls it a mix. The per-entry LLM
    fallback applies the domain definition.
  - **Resolution corrects type from MB secondary types** (`DJ-mix`,
    `Mixtape/Street` → mix; `Compilation` → compilation). Today
    `itemTypeForReleaseGroup` maps primary types only, so MB can never produce
    "mix" and a misfiled album stays album. Verify the auto-resolution
    write-back applies itemType; if it doesn't, that is the gap to fix.

`ExtractedReleaseCandidate` gains `description`, `rank`, `artworkUrl`, `label`,
`storeLinks`, and any per-entry content-page link. `ScrapedMetadata` gains
page-level `year`/`genre` inference results and the listicle flag.

### 3. Cache between picker and Add (`app/`)

The re-post re-scrapes from scratch today — with a per-entry model call that's
30 calls twice. New in-memory cache keyed by normalized URL, **TTL ~10 min**,
bounded (~50 entries, oldest evicted), storing the `ScrapedMetadata`. The 409
pass populates it; the re-post hits it. Candidate ids are deterministic
(index + slug), so a selection usually survives even a cache miss; stale ids
already fall through to the picker again.

### 4. Creation (`app/music-item-creator.ts`)

- **Known-source roundup branch**: a modeled source whose scrape returns
  `releases[]` routes through the multi-candidate flow (today known sources
  always yield one candidate), with the `listingNamesSeveralReleases`-style
  flag so URL dedupe runs per release, not per listing.
- **Listicle mode**: `candidate.url` is *not* promoted to primary. The roundup
  URL is primary; store links and any entry content-page link are saved as
  **secondary at insert** (`saveLink`, modeled source or null). The
  active-service link therefore exists immediately for ~97% of entries —
  gap-fill search (`enrichSecondaryLinkInBackground`, unchanged) only runs for
  the rest.
- **Notes**: `composeNotes` becomes description — user note — provenance.
  Prose paragraphs joined verbatim (blank line between), no cap; the user's
  share-sheet note applies to every selected item; `formatPageSourceNote`
  stays last. A full paragraph counts as "at least a sentence", so MusicBrainz
  notes-enrichment skips these items (`notes_complete`) — Pitchfork prose wins.
- **VA**: `getOrCreateArtist` already shares one "Various Artists" row by
  normalized name; pin it `followState: 'muted'` so artist-watch never resolves
  or polls it. Compilation resolution uses the existing
  `resolveMusicBrainzCompilation` cascade.
- **Dupe premark**: when building the ambiguous payload, check candidates
  against the library (URL items + `findDuplicateItems`, batched, within
  `DUPLICATE_MATCH_LIMIT`) and flag each. Insert-time skip is unchanged
  (`created: false` → `items_skipped`).
- **Zero/one-release stories**: zero → `ogFallbackCandidate` (article as a
  `mix`, pitchfork source); one → single item, story URL primary, no picker.

### 5. Payload + clients

`LinkReleaseCandidate` gains `artworkUrl?`, `rank?`, `inLibrary?`. The
description stays **server-side** (composed at creation from the cached
scrape) — the picker is compact and never shows prose, so the payload stays
lean. `AmbiguousLinkPayload` is otherwise unchanged.

- **Share sheet** (`ReleasePickerViewController`): compact custom cell (cover
  thumb + rank + title + artist) replacing the subtitle cell; "In your list"
  premark (default unchecked, selectable, select-all excludes); article order
  preserved; "Reading the list…" progress during the scrape (the
  `PostingIndicator` already takes a progress string); the post-Add summary
  surfaces `items_created` / `items_skipped` ("27 added, 3 already in list").
- **Web picker** (`AddForm.svelte` + `add-form-machine.ts` `linkPickerOpen`):
  same payload upgrades, same premark/order/compact rules, retro styling
  consistent with the Winamp playlist treatment, mobile-safe row heights.

## Edge decisions

- **Glyph titles**: verbatim everywhere; slug/search degrade as accepted.
- **Multi-artist credits** ("username / Marsh crane", "Saint Abdullah / Eomac"):
  kept as printed; the artist row is shared by normalized name and the
  resolver handles credits.
- **Self-titled entries**: artist == title is fine.
- **Pages classify by structure, not hostname**: a label site publishing an
  article with per-release editorial write-ups *is* a listicle (the write-up is
  the content, the article the provenance); a product catalog with
  price/availability rows is not. A bio/news/feature page keeps the generic
  flow however much prose it carries.
- **Paywall / blocked fetch**: null → "Couldn't fetch this link's page to read
  it" (existing message). A listicle whose parse fails entirely degrades to the
  OG fallback, same as a zero-release story.
- **Cache expiry mid-picker** (>10 min): re-scrape regenerates deterministic
  ids; a changed page falls through to the picker again.
- **30 inserts** run sequentially (existing loop); each fires background
  enrichment — pacing is the deferred companion plan.
- **`scheduleAppleMusicBackfill` overlap** with the secondary lookup is noted
  in the pacing plan, not fixed here.

## Testing

- Fixture: the captured Pitchfork story (trimmed to a representative body:
  first/last entries + the edge entries — glyph title, VA comp, slash credits,
  EP, DJ-Kicks, self-titled, colon-in-title).
- Unit: deterministic split (30 entries, ranks, prose, links, art, captions);
  listicle vs catalogue detection; tracking strip; year/genre inference;
  itemType structural cues + MB secondary-type mapping; cache TTL/eviction;
  notes composition order; dupe
  premark payload; hostname derivation (www, subdomains, two-part TLDs,
  look-alikes); VA muted pinning.
- E2E: the wire-level share flow (`tests/e2e/ingest-prod.test.ts` style) —
  409 → select → create with secondary links and composed notes; web picker
  flow.
- Layer boundaries: extractor in `adapters/web`, pitchfork story branch imports
  it (adapters may import each other), heuristics in `domain/`, cache and
  creation in `app/` — `tests/unit/layer-boundaries.test.ts` stays green.
- Stryker coverage on the parser.

## Deferred / out of scope

- Notes as an array (companion plan).
- Enrichment burst pacing / jitter (companion plan).
- Per-candidate note editing in the picker.
- Hostname-source capability classification UI (rows stay inert until a
  migration classifies them).
- Apple storefront normalization (links keep the printed storefront).
