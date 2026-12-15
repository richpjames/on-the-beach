import { describe, test, expect } from "bun:test";
import { truncateRows, buildSchemaStatsQuery, SCHEMA_NOTES } from "../../scripts/db-prod";

// The agent-facing helpers behind `db:prod`: row-safe truncation keeps stdout
// valid JSON at the output cap, and the --schema stats query must degrade to
// omission (not a SQL error) when tables/columns drift.

describe("truncateRows", () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: i, title: `item ${i}` }));
  const json = JSON.stringify(rows);

  test("returns input unchanged when it already fits", () => {
    const r = truncateRows(json, 1_000_000);
    expect(r.warning).toBeUndefined();
    expect(JSON.parse(r.text)).toEqual(rows);
  });

  test("cuts at a row boundary and stays valid JSON", () => {
    const cap = 500; // a few dozen rows
    const r = truncateRows(json, cap);
    expect(Buffer.byteLength(r.text, "utf8")).toBeLessThanOrEqual(cap);
    const parsed = JSON.parse(r.text); // must not throw
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.length).toBeLessThan(rows.length);
    expect(parsed[0]).toEqual(rows[0]);
    expect(parsed[parsed.length - 1]).toEqual(rows[parsed.length - 1]);
    expect(r.warning?.returnedRows).toBe(parsed.length);
    expect(r.warning?.totalRows).toBe(rows.length);
  });

  test("keeps the largest prefix that fits", () => {
    const cap = 500;
    const r = truncateRows(json, cap);
    const kept = JSON.parse(r.text).length;
    const oneMore = JSON.stringify(rows.slice(0, kept + 1));
    expect(Buffer.byteLength(oneMore, "utf8")).toBeGreaterThan(cap);
  });

  test("returns [] with a hint when a single row exceeds the cap", () => {
    const big = JSON.stringify([{ blob: "x".repeat(2000) }]);
    const r = truncateRows(big, 100);
    expect(r.text).toBe("[]");
    expect(r.warning?.returnedRows).toBe(0);
    expect(r.warning?.totalRows).toBe(1);
    expect(r.warning?.hint).toMatch(/fewer columns/i);
  });

  test("falls back to a byte cut for non-JSON output", () => {
    const r = truncateRows("not json at all, just text ".repeat(10), 50);
    expect(r.text.length).toBe(50);
    expect(r.warning?.returnedRows).toBeNull();
    expect(r.warning?.hint).toMatch(/byte boundary/i);
  });

  test("cuts the fallback on a UTF-8 boundary, not UTF-16 units", () => {
    const multibyte = "é".repeat(200); // 2 bytes each, 1 UTF-16 unit each
    const r = truncateRows(multibyte, 100);
    expect(Buffer.byteLength(r.text, "utf8")).toBeLessThanOrEqual(100);
  });

  test("a partial 3-byte sequence cannot push the fallback over the cap", () => {
    const cjk = "中".repeat(200); // 3 bytes each; 100 bytes splits one
    const r = truncateRows(cjk, 100);
    expect(Buffer.byteLength(r.text, "utf8")).toBeLessThanOrEqual(100);
  });

  test("falls back for JSON that is not an array", () => {
    const r = truncateRows(JSON.stringify({ a: "x".repeat(200) }), 50);
    expect(r.warning?.returnedRows).toBeNull();
  });
});

describe("buildSchemaStatsQuery", () => {
  const tables = [
    {
      name: "music_items",
      ddl: "CREATE TABLE `music_items` (`id` integer, `listen_status` text, `origin` text)",
    },
    { name: "artists", ddl: 'CREATE TABLE "artists" ("id" integer, "follow_state" text)' },
    { name: "stacks", ddl: "CREATE TABLE `stacks` (`id` integer, `name` text)" },
  ];

  test("counts every table", () => {
    const sql = buildSchemaStatsQuery(tables);
    for (const t of tables) {
      expect(sql).toContain(`COUNT(*) AS TEXT) AS value FROM "${t.name}"`);
    }
    expect(sql).toContain("UNION ALL");
  });

  test("enumerates status columns present in the DDL (backtick, double-quote or bare)", () => {
    const sql = buildSchemaStatsQuery(tables);
    expect(sql).toContain("'music_items.listen_status'");
    expect(sql).toContain("'music_items.origin'");
    expect(sql).toContain("'artists.follow_state'");
    expect(sql).toContain('GROUP BY "listen_status"');
  });

  test("handles unquoted DDL identifiers", () => {
    const sql = buildSchemaStatsQuery([
      {
        name: "music_items",
        ddl: "CREATE TABLE music_items (\n  id integer,\n  listen_status text NOT NULL\n)",
      },
    ]);
    expect(sql).toContain("'music_items.listen_status'");
  });

  test("skips status columns whose table or column is absent", () => {
    const sql = buildSchemaStatsQuery(tables);
    // release_alerts table doesn't exist here; mbid_confidence isn't in the DDL
    expect(sql).not.toContain("release_alerts");
    expect(sql).not.toContain("mbid_confidence");
    // stacks has no status-like columns
    expect(sql).not.toContain("'stacks.");
  });

  test("escapes single quotes in identifiers", () => {
    const sql = buildSchemaStatsQuery([
      { name: "od'd", ddl: 'CREATE TABLE "od\'d" ("id" integer)' },
    ]);
    expect(sql).toContain("'od''d'");
  });

  test("caps each distinct arm so one chatty column cannot swamp the output", () => {
    const sql = buildSchemaStatsQuery(tables);
    const arms = [
      ...sql.matchAll(/FROM \(SELECT "[^"]+" AS value FROM "[^"]+" GROUP BY "[^"]+" LIMIT 20\)/g),
    ];
    expect(arms.length).toBeGreaterThan(0);
    // one arm per matched status column
    expect(arms.length).toBe((sql.match(/SELECT 'distinct'/g) ?? []).length);
  });

  test("empty database yields a harmless zero-row query", () => {
    const sql = buildSchemaStatsQuery([]);
    expect(sql).toContain("WHERE 0");
  });
});

describe("SCHEMA_NOTES", () => {
  test("documents the unix-seconds timestamp convention", () => {
    expect(SCHEMA_NOTES.join("\n")).toMatch(/unix seconds/i);
  });

  test("names the real item table", () => {
    expect(SCHEMA_NOTES.join("\n")).toContain("music_items");
  });
});
