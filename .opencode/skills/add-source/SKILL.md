---
name: add-source
description: Add or change a music source adapter — URL recognition, scraping, release dates, marketplace handling, or catalogue search.
---

# Adding a music source

A source is a folder in `adapters/` plus wiring in `adapters/registry.ts`. It is **never** an edit to a shared scraper file.

## Rules

- Create `adapters/<source>/` and keep all source-specific parsing, API calls, and fallbacks inside it.
- Wire the source in `adapters/registry.ts` only: add `URL_PATTERNS` entries (with `normalizer` / `extractor` / `listingId` / `slugText` when needed) and a `SOURCE_SCRAPERS` entry. Sources without a bespoke scrape fall back to the generic OG scrape — don't add an empty scraper.
- If the source's pages state a release date, set `ScrapedMetadata.releaseDate` (in `adapters/web/html-metadata.ts` vocabulary) and add the source to `sourceNamesReleaseDate`. Release-date parsing lives in `domain/` when pure.
- Update every closed source list together:
  - `SourceName` union in `domain/types.ts`
  - `SEED_SOURCES` in `adapters/db/seed-sources.ts` — initial seed only, so changing an existing install needs a Drizzle migration (use the `db-migration` skill)
  - client mapping in `src/ui/logic/link-service.ts` (`KNOWN_SOURCES`, `HOSTS`, `DISPLAY_NAMES`) — keep its host matching in step with `adapters/registry.ts`
- For catalogue search implement the `ServiceSearch` contract in `ports/service-search.ts`. Return `ServiceSearchResult`; don't invent a parallel interface.
- Use `adapters/web/html-metadata.ts` for generic OG / JSON-LD reading; don't edit it for one source. Don't import the scraper orchestration (`app/scrape.ts`) from an adapter.
- Respect the layer boundaries: `adapters/` may import `domain/`, `ports/`, and other adapters — never `app/`, `server/`, or `src/`. Use `source` / `SourceName` terminology, not "provider".
- Marketplaces are special-cased: add `sourceIsMarketplace` (and `listingId` + `marketplaceListingKey` support) when pages block server fetches and dedupe is by listing id, not URL.

## Tests

- Add URL-pattern cases to `tests/unit/parse-url.test.ts` and a source test in `tests/unit/`.
- Mock `globalThis.fetch` / never hit the network. Restore spies and env flags in `afterEach` — bun runs the whole unit suite in one process.
- Respect `OTB_DISABLE_EXTERNAL_LOOKUPS=1` in code paths that call external APIs.
- Verify with `bun run lint`, `bun run test:unit`, and `bun run typecheck` (Bun, not node/npm).
