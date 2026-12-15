#!/usr/bin/env bun
/**
 * Read-only prod DB inspection wrapper, for use by agents and humans.
 *
 * Usage:
 *   bun run db:prod -- "SELECT id, title FROM music_items LIMIT 5"
 *   bun run db:prod -- --schema   # tables, row counts, DDL, status values
 *   bun run db:prod -- --pull     # local snapshot for fast repeated queries
 *   bun run db:prod -- --help
 *
 * Contract (see --help for the full version):
 *   exit 0  -> stdout: JSON (array of rows for a query; object for --schema/--pull)
 *   exit 2  -> stderr: {"error":"rejected", reason, sql}    (pre-flight refused)
 *   exit 3  -> stderr: {"error":"sqlite",   reason}         (remote sqlite3 errored)
 *   exit 4  -> stderr: {"error":"ssh",      reason}         (transport failure)
 *
 * Env vars (put these in .env.local, gitignored):
 *   PROD_DB_HOST  - ssh host alias (see ~/.ssh/config), e.g. "prod-otb"
 *   PROD_DB_PATH  - absolute path to the DB file on the VPS
 *
 * Safety chain:
 *   1. isQueryAllowed() rejects non-SELECT-shape SQL locally
 *   2. ssh runs `sqlite3 -readonly` so even a bypass cannot write
 *   3. Output capped at MAX_BYTES to avoid dumping huge tables into the agent's
 *      context (truncation cuts at a row boundary so stdout stays valid JSON)
 *
 * --pull takes a WAL-consistent snapshot with sqlite3's `.backup` (never a raw
 * file copy, which could tear across the WAL), streams it to a local 0600 temp
 * file, and a remote EXIT trap deletes the snapshot copy even if the
 * connection dies mid-stream. Query the local file freely — prod is untouched.
 */

import { closeSync, openSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_BYTES = 1_000_000; // 1 MB output cap
const TIMEOUT_MS = 30_000;
const PULL_TIMEOUT_MS = 120_000; // a whole-DB backup can outlast a single query

// ────────────────────────────────────────────────────────────────────────────
// Policy: which SQL shapes are forwarded to prod and which are refused.
// The tests in tests/unit/db-prod-policy.test.ts define the exact contract.
//
// Design notes:
//   - First-keyword allowlist, not a substring blocklist.
//   - A single trailing semicolon is fine; an embedded one means multi-statement.
//   - Case-insensitive: sqlite keywords aren't case-sensitive.
//   - Reason strings are short and self-explanatory — an agent reads them.
//
// Return shape is fixed; the tests and the runtime both depend on
// `{ ok: true } | { ok: false; reason: string }`.
// ────────────────────────────────────────────────────────────────────────────
const ALLOWED_FIRST_KEYWORDS = new Set(["select", "with", "explain", "pragma"]);

export function isQueryAllowed(sql: string): { ok: true } | { ok: false; reason: string } {
  const trimmed = sql.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty query" };
  }

  // A single trailing semicolon is fine; an embedded one means multi-statement.
  const body = trimmed.replace(/\s*;\s*$/, "");
  if (body.includes(";")) {
    return {
      ok: false,
      reason: "multiple statements not allowed (embedded ';' found)",
    };
  }

  const firstKeyword = body.split(/\s+/, 1)[0].toLowerCase();
  if (!ALLOWED_FIRST_KEYWORDS.has(firstKeyword)) {
    return {
      ok: false,
      reason: `only SELECT/WITH/EXPLAIN/PRAGMA allowed; got '${firstKeyword}'`,
    };
  }

  return { ok: true };
}

// ────────────────────────────────────────────────────────────────────────────
// Row-safe truncation
// ────────────────────────────────────────────────────────────────────────────

export interface TruncationWarning {
  warning: "truncated";
  limit: string;
  actual: string;
  returnedRows: number | null;
  totalRows: number | null;
  hint: string;
}

/**
 * UTF-8-safe slice: cut to at most maxBytes. A trailing partial sequence
 * decodes to U+FFFD, which is itself 3 bytes, so re-check after decoding.
 */
function byteCut(jsonText: string, maxBytes: number): string {
  let out = Buffer.from(jsonText, "utf8").subarray(0, maxBytes).toString("utf8");
  while (Buffer.byteLength(out, "utf8") > maxBytes) out = out.slice(0, -1);
  return out;
}

/**
 * Cut an over-cap sqlite3 -json result at a row boundary so stdout stays
 * valid JSON. Binary-searches the largest row prefix that fits under maxBytes.
 * If even one row is too big, returns "[]" and says so in the warning.
 */
export function truncateRows(
  jsonText: string,
  maxBytes: number,
): { text: string; warning?: TruncationWarning } {
  const actual = `${Buffer.byteLength(jsonText, "utf8")} bytes`;
  const limit = `${maxBytes} bytes`;

  let rows: unknown[];
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (!Array.isArray(parsed)) throw new Error("not an array");
    rows = parsed;
  } catch {
    // Not a JSON array (shouldn't happen with -json); fall back to a raw cut,
    // on a UTF-8 byte boundary — string slicing counts UTF-16 units.
    return {
      text: byteCut(jsonText, maxBytes),
      warning: {
        warning: "truncated",
        limit,
        actual,
        returnedRows: null,
        totalRows: null,
        hint: "output was not a JSON array; cut at a byte boundary",
      },
    };
  }

  const totalRows = rows.length;
  const fits = (n: number): boolean =>
    Buffer.byteLength(JSON.stringify(rows.slice(0, n)), "utf8") <= maxBytes;

  // Largest prefix that fits (0 always fits: "[]").
  let lo = 0;
  let hi = totalRows;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }

  const text = JSON.stringify(rows.slice(0, lo));
  if (lo === totalRows) return { text };
  return {
    text,
    warning: {
      warning: "truncated",
      limit,
      actual,
      returnedRows: lo,
      totalRows,
      hint:
        lo === 0
          ? "a single row exceeds the cap — select fewer columns"
          : "add LIMIT or refine WHERE",
    },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// --schema: tables, row counts, DDL and the values of status-like columns
// ────────────────────────────────────────────────────────────────────────────

/** Low-cardinality columns worth enumerating so an agent knows what to filter on. */
const STATUS_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["music_items", "item_type"],
  ["music_items", "listen_status"],
  ["music_items", "purchase_intent"],
  ["music_items", "origin"],
  ["music_items", "resolution_status"],
  ["artists", "follow_state"],
  ["artists", "mbid_confidence"],
  ["item_suggestions", "status"],
  ["release_alerts", "status"],
  ["release_alerts", "reason"],
];

export const SCHEMA_NOTES = [
  "Timestamps (*_at) are integer unix seconds — use datetime(created_at, 'unixepoch') for readable dates.",
  "Booleans are stored as 0/1 integers.",
  "music_items.rating is out of 100 (decimals allowed); NULL means unrated.",
  "JSON is stored as text: music_item_order.item_ids, artist_releases.secondary_types, music_links.metadata.",
  "The item table is music_items (not items); join artists via music_items.artist_id.",
  "Queries are read-only: SELECT / WITH / EXPLAIN / PRAGMA only.",
  "distinctValues is capped at 20 values per column; treat 20 as 'high cardinality, not exhaustive'.",
];

/** Distinct values enumerated per status column in --schema; beyond this the set is truncated. */
const DISTINCT_LIMIT = 20;

/**
 * One UNION ALL statement returning per-table row counts plus the distinct
 * values of every STATUS_COLUMNS entry whose table and column actually exist
 * (checked against the live DDL, so schema drift degrades to omission, not an
 * error). Each distinct arm is capped at DISTINCT_LIMIT rows so an unexpected
 * high-cardinality column can't swamp the output cap.
 * Rows are { kind: 'count' | 'distinct', name, value }.
 */
export function buildSchemaStatsQuery(tables: Array<{ name: string; ddl: string }>): string {
  const sqlLiteral = (s: string): string => s.replace(/'/g, "''");
  const parts: string[] = [];

  for (const t of tables) {
    parts.push(
      `SELECT 'count' AS kind, '${sqlLiteral(t.name)}' AS name, CAST(COUNT(*) AS TEXT) AS value FROM "${t.name}"`,
    );
  }

  for (const [table, column] of STATUS_COLUMNS) {
    const t = tables.find((x) => x.name === table);
    if (!t) continue;
    // Column definition: start of a line or after '(' / ',', optional
    // backtick/double-quote (drizzle uses backticks), then whitespace.
    if (!new RegExp(`(?:^|[(,])\\s*[\`"]?${column}[\`"]?\\s`, "m").test(t.ddl)) continue;
    // SQLite can't parenthesise a compound arm to attach a LIMIT, so the cap
    // lives in a subquery — the LIMIT binds to this column, not the union.
    parts.push(
      `SELECT 'distinct', '${sqlLiteral(`${table}.${column}`)}', value FROM (SELECT "${column}" AS value FROM "${table}" GROUP BY "${column}" LIMIT ${DISTINCT_LIMIT})`,
    );
  }

  if (parts.length === 0) return "SELECT NULL AS kind, NULL AS name, NULL AS value WHERE 0";
  return parts.join(" UNION ALL ");
}

// ────────────────────────────────────────────────────────────────────────────
// Runtime
// ────────────────────────────────────────────────────────────────────────────

const HELP = `\
db:prod — inspect the production SQLite DB over SSH (read-only).

USAGE
  bun run db:prod -- "<sql>"      run one read-only query, JSON rows out
  bun run db:prod -- --schema     tables, row counts, DDL, status values (≤20/column)
  bun run db:prod -- --pull       copy a consistent snapshot locally, print its path
  bun run db:prod -- --help

ALLOWED STATEMENTS
  SELECT, WITH, EXPLAIN, PRAGMA (introspection only)

REJECTED
  Anything that writes; multi-statement input; ATTACH; empty input.

ENV
  PROD_DB_HOST  ssh host alias (~/.ssh/config), required
  PROD_DB_PATH  absolute path to the prod DB file, required

OUTPUT
  stdout  JSON array of rows (query) or JSON object (--schema / --pull)
  stderr  single-line JSON error or truncation warning

QUIRKS
  - Timestamps (*_at) are integer unix seconds: datetime(created_at, 'unixepoch')
  - Booleans are 0/1; music_items.rating is 0-100 (NULL = unrated)
  - JSON lives in text columns: music_item_order.item_ids,
    artist_releases.secondary_types, music_links.metadata
  - The item table is music_items (not items); join artists via artist_id

TIP
  Exploring? Run --schema first, then --pull once and query the local snapshot
  with sqlite3 or bun:sqlite — no SSH round-trip per query.

EXIT CODES
  0  ok
  2  rejected by local policy
  3  remote sqlite3 error
  4  ssh / transport error
`;

function emitError(code: 2 | 3 | 4, payload: Record<string, unknown>): never {
  process.stderr.write(JSON.stringify(payload) + "\n");
  process.exit(code);
}

/** Single-quote a string for the remote shell: ' -> '\'' */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function requireEnv(): { host: string; path: string } {
  const host = process.env.PROD_DB_HOST;
  const path = process.env.PROD_DB_PATH;
  if (!host || !path) {
    emitError(4, {
      error: "ssh",
      reason: "PROD_DB_HOST and PROD_DB_PATH must be set (try .env.local)",
    });
  }
  return { host, path };
}

async function runRemote(
  host: string,
  remoteCmd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["ssh", "-o", "BatchMode=yes", host, remoteCmd], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timeout);
  return { stdout, stderr, exitCode };
}

function emitRemoteError(stderr: string, exitCode: number): never {
  // ssh exits with the remote command's exit code if it ran, else its own.
  // sqlite3 errors land on remote stderr; ssh transport errors on local stderr.
  const looksLikeSqliteError = stderr.includes("Error:") || stderr.includes("Parse error");
  if (looksLikeSqliteError) {
    emitError(3, { error: "sqlite", reason: stderr.trim() });
  }
  emitError(4, { error: "ssh", reason: stderr.trim() || `ssh exited ${exitCode}` });
}

function remoteSqlCmd(path: string, sql: string): string {
  // The SQL is passed as a single quoted argv element to avoid the remote
  // shell re-parsing it.
  return `sqlite3 -readonly -json ${shellQuote(path)} ${shellQuote(sql)}`;
}

async function schemaCommand(): Promise<never> {
  const { host, path } = requireEnv();

  // Round-trip 1: the live DDL for every table and index.
  const masterSql =
    "SELECT type, name, tbl_name, sql FROM sqlite_master " +
    "WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY tbl_name, type DESC";
  const master = await runRemote(host, remoteSqlCmd(path, masterSql), TIMEOUT_MS);
  if (master.exitCode !== 0) emitRemoteError(master.stderr, master.exitCode);
  const objects: Array<{ type: string; name: string; tbl_name: string; sql: string }> =
    master.stdout.length === 0 ? [] : JSON.parse(master.stdout);

  const tables = objects
    .filter((o) => o.type === "table")
    .map((o) => ({ name: o.name, ddl: o.sql }));
  const indexes = objects
    .filter((o) => o.type === "index")
    .map((o) => ({ name: o.name, table: o.tbl_name, ddl: o.sql }));

  // Round-trip 2: row counts + distinct status values in one statement.
  const stats = await runRemote(
    host,
    remoteSqlCmd(path, buildSchemaStatsQuery(tables)),
    TIMEOUT_MS,
  );
  if (stats.exitCode !== 0) emitRemoteError(stats.stderr, stats.exitCode);
  const statsRows: Array<{ kind: string; name: string; value: unknown }> =
    stats.stdout.length === 0 ? [] : JSON.parse(stats.stdout);

  const rowCounts = new Map<string, number>();
  const distinctValues: Record<string, unknown[]> = {};
  for (const r of statsRows) {
    if (r.kind === "count") rowCounts.set(r.name, Number(r.value));
    else (distinctValues[r.name] ??= []).push(r.value);
  }

  const out = {
    tables: tables.map((t) => ({ name: t.name, rows: rowCounts.get(t.name) ?? null, ddl: t.ddl })),
    indexes,
    distinctValues,
    notes: SCHEMA_NOTES,
  };
  let text = JSON.stringify(out, null, 2);
  if (Buffer.byteLength(text, "utf8") > MAX_BYTES) {
    text = JSON.stringify(out);
    process.stderr.write(
      JSON.stringify({ warning: "schema exceeded the pretty-print cap; emitted compact" }) + "\n",
    );
  }
  process.stdout.write(text + "\n");
  process.exit(0);
}

async function pullCommand(): Promise<never> {
  const { host, path } = requireEnv();

  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // Safe alphabet only, so the remote .backup argument needs no inner quoting.
  const remoteTmp = `/tmp/otb-db-prod-${id}.db`;
  const localPath = join(tmpdir(), `otb-prod-snapshot-${id}.db`);

  // Exclusive 0600 creation: the snapshot is a full copy of prod, so it must
  // never be readable by other users on the machine, and a planted symlink or
  // pre-created file at the guessable path must fail the run, not be written.
  try {
    closeSync(openSync(localPath, "wx", 0o600));
  } catch (e) {
    emitError(4, { error: "ssh", reason: `cannot create local snapshot: ${(e as Error).message}` });
  }

  // umask 077 so sqlite3's remote copy is owner-only too; the EXIT trap
  // removes it even when the connection dies (ssh SIGKILL, user interrupt),
  // which the plain trailing rm could not guarantee. The backup/cat chain's
  // exit status still propagates.
  const remoteCmd =
    `umask 077; trap 'rm -f ${shellQuote(remoteTmp)}' EXIT; ` +
    `sqlite3 -readonly ${shellQuote(path)} ".backup ${remoteTmp}" && cat ${shellQuote(remoteTmp)}`;

  const proc = Bun.spawn(["ssh", "-o", "BatchMode=yes", host, remoteCmd], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => proc.kill("SIGKILL"), PULL_TIMEOUT_MS);
  const [stderrText, bytesWritten, exitCode] = await Promise.all([
    new Response(proc.stderr).text(),
    Bun.write(localPath, proc.stdout),
    proc.exited,
  ]);
  clearTimeout(timeout);

  if (exitCode !== 0) {
    await unlink(localPath).catch(() => {});
    emitRemoteError(stderrText, exitCode);
  }

  const header = await Bun.file(localPath).slice(0, 16).text();
  if (header !== "SQLite format 3\u0000") {
    await unlink(localPath).catch(() => {});
    emitError(3, { error: "sqlite", reason: "snapshot is not a SQLite file (backup failed?)" });
  }

  process.stdout.write(
    JSON.stringify({
      path: localPath,
      bytes: bytesWritten,
      hint: "Local snapshot of prod — query it freely with sqlite3 or bun:sqlite; changes stay local. Delete when done.",
    }) + "\n",
  );
  process.exit(0);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(HELP);
    process.exit(0);
  }

  if (args[0] === "--schema") await schemaCommand();
  if (args[0] === "--pull") await pullCommand();
  if (args[0].startsWith("-")) {
    emitError(2, {
      error: "rejected",
      reason: `unknown flag '${args[0]}' — try --help`,
      sql: args.join(" "),
    });
  }

  const sql = args.join(" ").trim();

  const verdict = isQueryAllowed(sql);
  if (!verdict.ok) {
    emitError(2, { error: "rejected", reason: verdict.reason, sql });
  }

  const { host, path } = requireEnv();
  const { stdout, stderr, exitCode } = await runRemote(host, remoteSqlCmd(path, sql), TIMEOUT_MS);
  if (exitCode !== 0) emitRemoteError(stderr, exitCode);

  const bytes = Buffer.byteLength(stdout, "utf8");
  if (bytes > MAX_BYTES) {
    const { text, warning } = truncateRows(stdout, MAX_BYTES);
    if (warning) process.stderr.write(JSON.stringify(warning) + "\n");
    process.stdout.write(text + "\n");
    process.exit(0);
  }

  // sqlite3 -json outputs nothing for zero-row results; normalise to "[]".
  process.stdout.write(stdout.length === 0 ? "[]" : stdout);
  process.exit(0);
}

// Only run main() when invoked directly (not when imported by tests)
if (import.meta.main) {
  await main();
}
