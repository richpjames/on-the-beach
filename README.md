# On The Beach

A full-stack music tracker for collecting links and keeping tabs on listening status. The app is a SvelteKit application running under Bun, with a persistent server-side SQLite database; the REST API layer is built with Hono and mounted into SvelteKit.

## Features

- Add music links from Bandcamp, SoundCloud, Apple Music, Qobuz, Mixcloud, YouTube, and more
- Metadata auto-populated by scraping OG tags, JSON-LD, and oEmbed APIs
- Track listening status (To Listen, Listening, Listened, Revisit, Done)
- Rate releases and track purchase intent
- Organise items into named **Stacks** (collections) with hierarchical nesting to any depth
- Navigate nested stacks via breadcrumb trail and inline folder rows
- Multi-parent stack support (DAG — one list can live inside several others)
- Direct shareable URLs per stack (`/s/:id/:name`)
- Track physical media details (format, label, year, country, catalogue number)
- Scan release covers with AI vision (Mistral by default; any OpenAI-compatible or Anthropic endpoint)
- Upload and store cover artwork
- Ingest music links automatically via HTTP webhook
- Filter the list by status, stack, or source
- Full-text search
- "You may also like" suggestions — up to three releases to pick from (via Cover Art Archive) when marking items as listened

## Tech Stack

- **Runtime**: Bun
- **Framework**: SvelteKit (Svelte 5) with `@sveltejs/adapter-node`
- **API**: Hono (REST), mounted into SvelteKit under `/api/*` and `/feed/*`
- **Database**: SQLite via `bun:sqlite` + Drizzle ORM
- **State**: XState machines bridged into Svelte runes
- **AI**: Vercel AI SDK — Mistral by default, switchable to any OpenAI-compatible or Anthropic endpoint (cover scanning, link extraction)

## Getting Started

```bash
bun install
bun run dev
```

Open http://localhost:3000.

## Environment Variables

| Variable                  | Required | Default                      | Description                                                                                                                                                    |
| ------------------------- | -------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_PATH`           | No       | `on_the_beach.db`            | Path to the SQLite database file                                                                                                                               |
| `PORT`                    | No       | `3000`                       | HTTP server port                                                                                                                                               |
| `UPLOADS_DIR`             | No       | `uploads`                    | Directory for uploaded cover images                                                                                                                            |
| `BODY_SIZE_LIMIT`         | No       | `512K` (adapter-node)        | Max request body. The default is smaller than a shared record sleeve, so photo uploads 413 before the route runs — the Docker image sets `4M`.                 |
| `AI_API_KEY`              | No       | —                            | Enables AI cover scanning and unsupported music-link extraction. Falls back to `MISTRAL_API_KEY`.                                                              |
| `AI_PROVIDER`             | No       | `mistral`                    | Which AI service answers: `mistral`, `openai-compatible` (Qwen/DashScope, OpenRouter, …) or `anthropic`.                                                       |
| `AI_BASE_URL`             | No       | —                            | API prefix for `openai-compatible` (required there) and Anthropic gateways — everything before `/chat/completions` or `/messages`.                             |
| `AI_SCAN_MODEL`           | No       | `mistral-small-2506`         | Model for cover scanning. Falls back to `MISTRAL_SCAN_MODEL`; a legacy OCR-only Mistral model falls back to the default chat model (the OCR endpoint is gone). |
| `AI_LINK_MODEL`           | No       | `mistral-small-latest`       | Model for unsupported music-link extraction. Falls back to `MISTRAL_LINK_MODEL`.                                                                               |
| `LANGFUSE_PUBLIC_KEY`     | No       | —                            | Langfuse project public key. Enables AI trace export together with `LANGFUSE_SECRET_KEY`.                                                                      |
| `LANGFUSE_SECRET_KEY`     | No       | —                            | Langfuse project secret key. Required to enable AI trace export.                                                                                               |
| `LANGFUSE_BASE_URL`       | No       | `https://cloud.langfuse.com` | Langfuse instance URL (use the regional cloud URL or your self-hosted URL).                                                                                    |
| `INGEST_API_KEY`          | No       | —                            | Secret token for the HTTP email ingest webhook. Required to enable it.                                                                                         |
| `INGEST_ENABLED`          | No       | `true`                       | Set to `false` to disable the HTTP ingest endpoint without removing the key                                                                                    |
| `ORIGIN`                  | Prod     | —                            | Public origin of the deployment (e.g. `https://otb.example.com`). Used to derive request URLs, the CSRF origin check, and cookie security flags.               |
| `APPLE_MUSIC_TEAM_ID`     | No       | —                            | Apple Developer Team ID. Enables MusicKit full-track playback and catalogue search (all three `APPLE_MUSIC_*` vars required).                                  |
| `APPLE_MUSIC_KEY_ID`      | No       | —                            | MusicKit key identifier for the `.p8` auth key.                                                                                                                |
| `APPLE_MUSIC_PRIVATE_KEY` | No       | —                            | Contents of the MusicKit `AuthKey_XXXX.p8` (PKCS#8 PEM; `\n`-escaped newlines accepted).                                                                       |
| `APPLE_MUSIC_STOREFRONT`  | No       | `gb`                         | Two-letter storefront code used for Apple Music catalogue search.                                                                                              |
| `YOUTUBE_API_KEY`         | No       | —                            | YouTube Data API v3 key. Enables the YouTube fallback search for releases the active streaming service doesn't carry.                                          |

## Scripts

```bash
bun run dev             # Start SvelteKit dev server (Vite HMR) on port 3000
bun run build           # Build the app (client + server) into build/
bun run start           # Run the production build (bun build/index.js)
bun run typecheck       # svelte-check (type-checks .ts and .svelte)
bun run test:unit       # Unit tests (Bun test)
bun run test:e2e        # Smoke E2E tests (Playwright)
bun run test:visual     # Visual regression tests (Playwright screenshot comparison)
bun run test:visual:update  # Re-generate baseline screenshots after intentional UI changes
bun run db:generate     # Generate Drizzle migrations
bun run db:migrate      # Apply migrations
bun run db:studio       # Open Drizzle Studio
bun run db:seed         # Seed the database
bun run lint            # Lint with oxlint
bun run format          # Format with oxfmt
```

## Visual Regression Tests

Visual regression tests use Playwright's built-in screenshot comparison. No external service or token is required.

### Running locally

```bash
bun run test:visual
```

Playwright compares the captured screenshots against the baselines committed in `tests/visual/`. A diff report is written to `playwright-report/` and opened automatically after the run.

### Updating baselines after intentional UI changes

```bash
bun run test:visual:update
```

This overwrites the baseline PNGs. Review the diff, then commit the updated files.

> **Important:** baselines must be generated on Linux to match the CI environment. Running `test:visual:update` on macOS or Windows will produce slightly different pixel output and cause false failures in CI. Use a Linux machine, WSL2, or the dev container to regenerate baselines.

### Reviewing diffs in pull requests

The `Visual Regression` GitHub Actions workflow runs automatically on every PR against `main`. When it completes, a sticky comment is posted with a link to the Playwright HTML report published to GitHub Pages at:

```
https://<owner>.github.io/<repo>/visual-reports/<pr-number>/
```

The workflow uses `continue-on-error: true` so the report is always published even when screenshots differ, giving reviewers a chance to inspect the diff before deciding whether it is intentional.

## Email Ingest

Set `INGEST_API_KEY` to a secret token, then point your email provider's webhook at:

```
POST /api/ingest/email
Authorization: Bearer <INGEST_API_KEY>
```

Append `?provider=sendgrid` for SendGrid payloads.

## Data Storage

Data is stored in a SQLite file on the server. In production, mount a persistent volume at the path set by `DATABASE_PATH`. Cover image uploads are stored under `UPLOADS_DIR` and also require a persistent volume.

For container deployments, prefer an absolute uploads path (for example `UPLOADS_DIR=/app/uploads`) and mount that path as a persistent volume.

## Deployment

Coolify deployment runbook: `docs/deployment/coolify-alpha.md`

The app ships as a single Docker container (Dockerfile builds the SvelteKit app and starts it with `bun build/index.js`). Use `Dockerfile` build pack, port `3000`, and mount persistent volumes for the database and uploads directories.

## Querying Production From Local

`bun run db:prod -- "<sql>"` runs a **read-only** SQL query against the prod SQLite DB over SSH and returns JSON. Intended for ad-hoc inspection by humans or agents. Writes are refused at three layers (local policy check, SSH-side `sqlite3 -readonly`, plus the engine-level file mode).

**One-time setup:**

1. Add an SSH alias to `~/.ssh/config` for the Coolify host:

   ```
   Host prod-otb
     HostName <your-coolify-host>
     User <ssh-user>
     IdentityFile ~/.ssh/id_ed25519
   ```

   Verify with `ssh prod-otb echo ok`.

2. Create `.env.local` at the repo root (gitignored — bun auto-loads it):

   ```
   PROD_DB_HOST=prod-otb
   PROD_DB_PATH=/var/lib/docker/volumes/<coolify-volume-name>/_data/on_the_beach.db
   ```

   Find the exact volume path: `ssh prod-otb 'docker volume ls | grep on-the-beach'` then `ssh prod-otb 'docker volume inspect <name> --format {{.Mountpoint}}'`.

**Usage:**

```bash
bun run db:prod -- --schema                            # tables, row counts, DDL, status values
bun run db:prod -- "SELECT name FROM sqlite_master WHERE type='table'"
bun run db:prod -- "SELECT id, title FROM music_items ORDER BY created_at DESC LIMIT 10"
bun run db:prod -- --pull                              # local snapshot for repeated queries
bun run db:prod -- --help
```

`--schema` is the best starting point for exploration: it returns every table's DDL and row count, the indexes, the distinct values of status-like columns (`listen_status`, `origin`, alert statuses…), and a list of storage quirks. Notably: timestamps are integer **unix seconds** (`datetime(created_at, 'unixepoch')`), booleans are 0/1, `rating` is out of 100, and some columns hold JSON as text.

`--pull` takes a WAL-consistent snapshot (sqlite3 `.backup`), streams it to a local temp file **created 0600** (owner-only — it is a full copy of prod) and prints its path. The remote copy is created under `umask 077` and removed by a shell `trap`, so it is cleaned up even if the connection drops mid-stream. Query the copy directly with `sqlite3` or `bun:sqlite` — no SSH round-trip per query, and prod is untouched. Delete the local file when done.

Output is JSON on stdout. Errors and truncation warnings are single-line JSON on stderr. Query output is capped at 1 MB to avoid swamping agent context windows — truncation cuts at a row boundary (stdout stays valid JSON) and the warning reports returned/total rows. Use `LIMIT` and refined `WHERE` clauses.

## Repo Documentation

Short repo guides now live under `docs/areas/`.

- `docs/areas/server/` for entrypoints and route groups
- `docs/areas/frontend/` for the app shell, state machines, and retro UI rules
- `docs/areas/data/` for schema and persistence
- `docs/areas/integrations/` for ingest, scraping, scanning, and enrichment
- `docs/areas/quality/` for tests and eval tooling

## License

This project is licensed under PolyForm Noncommercial License 1.0.0.
See `LICENSE` for details.
