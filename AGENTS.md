# AGENTS.md

This project uses Bun, not node.

- All visual elements must be consistent with the retro design, think Encarta, Windows 97, Discworld.
### Before pushing
- Ensure you have run all the tests locally 
### When work is finished
- Open a PR without being asked — only skip it if the user explicitly says not to.
- Check the GitHub checks for the branch have passed. If they fail investigate and fix the error.

- When making visual changes always consider how they will look on smaller screens (mobiles/tablets etc).

## Inspecting the production DB
Read-only access over SSH via `bun run db:prod` (setup: README, "Querying Production From Local"):
- `bun run db:prod -- --schema` — start here: tables, row counts, DDL, the distinct values of status columns, and storage quirks (unix-second timestamps, 0/1 booleans, rating out of 100).
- `bun run db:prod -- "<sql>"` — one read-only query, JSON rows on stdout. The item table is `music_items`, not `items`.
- `bun run db:prod -- --pull` — for a session of many queries: copies a consistent snapshot locally and prints its path; query the copy with `sqlite3` or `bun:sqlite` instead of one SSH round-trip per query.

## Working preferences

### Finishing work means opening a PR
Whenever work is finished, open a PR — don't wait to be asked (unless the user explicitly says not to). Opening a PR means the full loop:
1. Fetch `origin/main` and update your branch against it (merge or rebase, resolving conflicts and pushing) — before opening the PR and again before calling it ready. Never open or leave a PR on a branch that is behind `main`.
2. Create the PR.
3. Watch CI until it passes GREEN (e.g. `gh pr checks --watch` / `gh run watch`) — don't fire-and-forget.
4. Ensure there are no merge conflicts against `main` (`gh pr view --json mergeable,mergeStateStatus`).
If CI fails or conflicts exist, fix or surface them rather than reporting the PR as opened.

### PR hygiene
- Never add a "Generated with Claude Code" footer (or any generated-by line) to PR bodies.
- Always state the full PR URL prominently, on its own line, every time a PR is created or updated.

### CI flakes: find and fix, never retry
Any CI flake is dealt with aggressively: reproduce it, find the root cause, fix it. Never add retries, sleeps or looser timeouts to mask one — `playwright.config.ts` sets `retries: 0` deliberately, and a test that only passes on the second attempt is a bug to fix.
- Order-dependent unit failures: the random-order pass prints its seed in the CI log; replay it with `bun test tests/unit --randomize --seed=<n>`. The usual cause is a file leaking state into its neighbours (env flags, `globalThis.fetch` spies, shared DB rows, test-order assumptions like an `afterEach` reset) — bun runs the whole suite in one process.
- E2E failures: pull the `playwright-report` artifact from the run; the traces and timings tell a timing race from a real regression. Fix the race (wait on the right condition), don't re-run and hope.

### The agent review
The `PR-Agent review` workflow (Qodo PR-Agent, self-hosted, on qwen4-max-preview through the Qwen Token Plan endpoint) reviews every pull request: a "PR Reviewer Guide" comment it keeps updated on each push with inline findings on the diff. It only comments — it never edits the branch.

How to interact with it:
- Read the guide comment and inline findings. Fix real findings by hand and push the fix in the same PR.
- Reply in each finding's thread saying what you changed, or why you won't change it; resolve the thread once addressed.
- Treat findings as advisory: verify each against the repo conventions and the code before changing anything. Never blindly apply its suggestions or one-click accept committable suggestions.

### Plain terms over jargon
Prefer the word the repo already uses for a concept over the textbook term (e.g. `--config ground-truth`, not `--config oracle`; the repo's word for a provider is "source" / `SourceName`). If a term needs a glossary entry to be understood, it probably needs renaming instead. Applies to identifiers, CLI flags, and prose in reports.

### Hexagonal architecture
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
