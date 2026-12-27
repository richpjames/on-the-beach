# Architecture

As of 2026-08-28 the codebase is split by **role** at the top level (`domain/`, `ports/`, `app/`, `adapters/`, with `src/` and `server/` as the driving adapters) and by **source** (Apple Music, Discogs, MusicBrainz…) only inside `adapters/`. The app stays **one package** — no separate package for the core.

- `domain/` — pure core: types, parsing, date and similarity logic. Imports nothing from outside itself (enforced).
- `ports/` — contracts the layers meet at (e.g. `ServiceSearch`). Types only, imports nothing (enforced).
- `app/` — the use cases: item creation, reminders, suggestions, scraping orchestration, plus `app/queries/`. May import `domain/`, `ports/` and `adapters/`; never `server/` or `src/` (enforced).
- `adapters/` — one folder per outside thing a source lives behind (`apple-music/`, `discogs/`, `musicbrainz/`, …) plus `db/`, `web/` and `ai/`. May import `domain/`, `ports/` and each other; never `server/`, `src/` or `app/` (enforced).
- `adapters/registry.ts` — where a source is wired in: URL classification, the scrape map, and the release-date capability flag.
- `server/` — the HTTP host (Hono routes, uploads, CSRF) and nothing else.
- `src/` — the SvelteKit app, the other driving adapter.

Boundaries are enforced by `no-restricted-imports` overrides in `.oxlintrc.json`; `tests/unit/layer-boundaries.test.ts` covers the `.svelte` gap oxlint can't parse. The same enforcement keeps `scripts/stryker-bun/` (the Stryker↔Bun mutation-testing runner) self-contained: it must never import app code.

When adding a new music source, it becomes a folder under `adapters/` plus a registry entry — not an edit to a large shared file. Don't reintroduce imports from `server/` into `src/`- or `app/`-owned modules, from `adapters/` into `server/`, `src/` or `app/`, or from `domain/` or `ports/` outward.

See `docs/areas/architecture/layers.md` for the compact map of the layers and the source-addition flow.
