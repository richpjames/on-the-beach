# AGENTS.md

- When making visual changes always consider how they will look on smaller screens (mobiles/tablets etc).
- When work is finished, open a PR without being asked — see "Finishing work means opening a PR" under Working preferences.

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

### CI flakes: find and fix, never retry

Any CI flake is dealt with aggressively: reproduce it, find the root cause, fix it. Never add retries, sleeps or looser timeouts to mask one — `playwright.config.ts` sets `retries: 0` deliberately, and a test that only passes on the second attempt is a bug to fix.

- Order-dependent unit failures: the random-order pass prints its seed in the CI log; replay it with `bun test tests/unit --randomize --seed=<n>`. The usual cause is a file leaking state into its neighbours (env flags, `globalThis.fetch` spies, shared DB rows, test-order assumptions like an `afterEach` reset) — bun runs the whole suite in one process.
- E2E failures: pull the `playwright-report` artifact from the run; the traces and timings tell a timing race from a real regression. Fix the race (wait on the right condition), don't re-run and hope.

### The agent review

The `PR-Agent review` workflow (Qodo PR-Agent, self-hosted, on qwen4-max-preview through the Qwen Token Plan endpoint) reviews a pull request when it is opened/reopened or marked ready, and whenever a `/review` comment asks for it. It does not review on every push — the review is a checkpoint, not a hook. It only comments — it never edits the branch.

How to interact with it:

- Read the guide comment and inline findings. Fix real findings by hand in one batch: address every open finding before pushing, and fix the class of problem (sweep the same file/area for the same failure mode), not just the flagged line.
- Then push the batch and, once CI is green, ask for one review with a `/review` comment.
- Reply in each finding's thread saying what you changed, or why you won't change it; resolve the thread once addressed. Declined findings you explain this way are passed back to the reviewer as dismissed, so it won't raise them again.
- Treat findings as advisory: verify each against the repo conventions and the code before changing anything. Never blindly apply its suggestions or one-click accept committable suggestions.

### Hexagonal architecture

See `docs/architecture.md` for the layer layout, import boundaries, and where a new music source is wired in.

## Memory

`MEMORY.md` at the repo root holds durable facts learned across sessions (environment quirks, third-party gotchas, decisions learned the hard way). It is loaded into every session via `instructions` in `.opencode/opencode.json`.

- When the user says "remember ...", or you learn a durable project fact worth keeping, append a short dated bullet to `MEMORY.md` with the edit tool.
- Check for an existing entry first; update or remove stale entries rather than duplicating them.
- Standing instructions belong in `AGENTS.md`; learned notes belong in `MEMORY.md`.
- Never record secrets, tokens, or credentials in `MEMORY.md`.
