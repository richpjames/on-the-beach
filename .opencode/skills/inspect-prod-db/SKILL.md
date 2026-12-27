---
name: inspect-prod-db
description: Inspect the production SQLite database read-only with bun run db:prod — schema discovery, single queries, and local snapshots.
---

# Inspecting the production database

Read-only access over SSH via `bun run db:prod`. Setup lives in README, "Querying Production From Local" (`.env.local` + SSH alias). If setup is missing, report that and point to the README — never read or echo secrets and env values.

## Rules

- Start with `bun run db:prod -- --schema`: tables, row counts, DDL, distinct status values, and storage quirks. Re-run it instead of assuming the schema.
- Single query: `bun run db:prod -- "<sql>"`. JSON rows go to stdout; errors and truncation warnings are single-line JSON on stderr.
- Only `SELECT`, `WITH`, `EXPLAIN`, or `PRAGMA` are forwarded, one statement only (a single trailing `;` is fine). Writes are refused by local policy, `sqlite3 -readonly`, and file mode — never try to bypass them or look for another write path.
- The item table is `music_items`, **not** `items`.
- Storage facts from `--schema` (confirm before relying on them): timestamps are integer **unix seconds** (`datetime(col, 'unixepoch')`), booleans are 0/1, `rating` is out of 100, and some columns hold JSON as text.
- Query output is capped at 1 MB and truncates at a row boundary. Always use `LIMIT` and narrow `WHERE` clauses; if you see a truncation warning, refine the query rather than requesting everything.
- For a session of many queries run `bun run db:prod -- --pull`: it takes a WAL-consistent snapshot to a local 0600 temp file and prints the path. Query it with `sqlite3` or `bun:sqlite` — no SSH per query. Delete the local snapshot when done; never commit it or copy it around.
- Keep prod query output out of commits, PR bodies, and logs; it is real user data.
