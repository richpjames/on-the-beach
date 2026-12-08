import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures/parallel-test";

// The captured Pitchfork list, served from a local HTTP server so the flow
// never depends on the live web. The host is an IP literal, so the created
// link carries a null source — the roundup mechanics are what's under test.
const FIXTURE_HTML = readFileSync(
  new URL("../tests/fixtures/pitchfork-best-electronic-2026.html", import.meta.url),
  "utf8",
);

const CARMEN_PROSE =
  "Since her 2013 debut album, an unusually atmospheric stab at indie rock, Carmen Villain has tilted her ear toward sounds lurking in the shadows. The Oslo musician’s pursuit of the ethereal has taken her through the outskirts of dream pop, trip-hop, ambient, and even experimental techno. But this year’s Memoria feels like the first time all of her instincts and interests have converged. The album is the fullest expression of her musical vision yet, where new-age flutes meet hollowed-out dub, and beatless soundscaping crystallizes into fractal rhythms. For all the ground it covers, the whole thing is held together by its abiding sense of mystery, beckoning you ever deeper into its recesses.";

const INGEST_HEADERS = { Authorization: "Bearer test-ingest-key" };

let fixtureServer: Server;
let fixtureUrl: string;
/** Requests the fixture server answered — the scrape cache must keep this at 1. */
let hits = 0;

test.beforeAll(async () => {
  fixtureServer = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(FIXTURE_HTML);
  });
  await new Promise<void>((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
  const address = fixtureServer.address();
  if (!address || typeof address === "string") throw new Error("No fixture server port");
  fixtureUrl = `http://127.0.0.1:${address.port}/story/the-30-best-electronic-albums-of-2026/`;
});

test.afterAll(async () => {
  // The app's fetch pool keeps keep-alive sockets to the fixture open; destroy
  // them so close() always completes and worker teardown never stalls.
  fixtureServer.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    fixtureServer.close((error) => (error ? reject(error) : resolve())),
  );
});

test.beforeEach(async ({ request }) => {
  await request.post("/api/__test__/reset");
  hits = 0;
});

test("wire-level share flow: 409 → select → create, then a premarked re-share", async ({
  request,
}) => {
  // First share: the list names thirty releases, so the answer is the picker.
  const first = await request.post("/api/ingest/link", {
    headers: INGEST_HEADERS,
    data: { url: fixtureUrl, notes: "Shared by a friend" },
  });
  expect(first.status()).toBe(409);
  const payload = await first.json();
  expect(payload.kind).toBe("ambiguous_link");
  expect(payload.candidates).toHaveLength(30);
  expect(payload.candidates.map((c: { rank?: number }) => c.rank)).toEqual(
    Array.from({ length: 30 }, (_, i) => 30 - i),
  );
  for (const candidate of payload.candidates) {
    expect(candidate.artworkUrl).toBeTruthy();
    expect(candidate.inLibrary).toBe(false);
  }
  expect(hits).toBe(1);

  // The selection re-posts: two items, the listing URL primary, store links
  // secondary, and the notes composed prose → user note → provenance line.
  const carmen = payload.candidates.find((c: { artist?: string }) => c.artist === "Carmen Villain");
  const fourTet = payload.candidates.find((c: { artist?: string }) => c.artist === "Four Tet");
  const second = await request.post("/api/ingest/link", {
    headers: INGEST_HEADERS,
    data: {
      url: fixtureUrl,
      notes: "Shared by a friend",
      selectedCandidateIds: [carmen.candidateId, fourTet.candidateId],
    },
  });
  expect(second.status()).toBe(200);
  const created = await second.json();
  expect(created.items_created).toBe(2);
  // The cached scrape served the re-post — the page was fetched exactly once.
  expect(hits).toBe(1);

  const itemResponse = await request.get(`/api/music-items/${created.items[0].id}`);
  expect(itemResponse.ok()).toBeTruthy();
  const item = await itemResponse.json();
  expect(item.title).toBe("Memoria");
  expect(item.artist_name).toBe("Carmen Villain");
  expect(item.year).toBe(2026);
  expect(item.genre).toBe("electronic");
  expect(item.label).toBe("Smalltown Supersound");
  expect(item.notes).toBe(
    `${CARMEN_PROSE}\n\nShared by a friend\n\nFrom The 30 Best Electronic Albums of 2026 (${fixtureUrl})`,
  );
  const primary = item.links.filter((link: { is_primary: boolean }) => link.is_primary);
  expect(primary).toHaveLength(1);
  expect(primary[0].url).toBe(fixtureUrl);
  const secondaryUrls = item.links
    .filter((link: { is_primary: boolean }) => !link.is_primary)
    .map((link: { url: string }) => link.url);
  expect(secondaryUrls).toHaveLength(6);
  expect(secondaryUrls).toContain("https://carmenvillain.bandcamp.com/album/memoria");
  expect(secondaryUrls).toContain("https://music.apple.com/us/album/memoria/6783470771");

  // Re-sharing the same list: the added entries come back premarked, the
  // rest unmarked, and the cache still holds — no second fetch.
  const third = await request.post("/api/ingest/link", {
    headers: INGEST_HEADERS,
    data: { url: fixtureUrl },
  });
  expect(third.status()).toBe(409);
  const again = await third.json();
  const byArtist = new Map(again.candidates.map((c: { artist?: string }) => [c.artist, c]));
  expect(byArtist.get("Carmen Villain").inLibrary).toBe(true);
  expect(byArtist.get("Four Tet").inLibrary).toBe(true);
  expect(byArtist.get("Boards of Canada").inLibrary).toBe(false);
  expect(hits).toBe(1);
});

test("web picker: paste the list, pick an entry, it lands in the list", async ({ page }) => {
  await page.goto("/?filter=to-listen");
  page.on("dialog", async (dialog) => {
    await dialog.accept();
  });

  await page.getByPlaceholder("search or paste a link").fill(fixtureUrl);
  await page.getByRole("button", { name: "Add" }).click();

  const dialog = page.locator("#link-picker-modal .link-picker__dialog");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  const rows = page.locator("#link-picker-list .link-picker__candidate");
  await expect(rows).toHaveCount(30);

  const carmenRow = rows.filter({ hasText: "Carmen Villain" });
  await carmenRow.click();
  await expect(carmenRow).toHaveAttribute("aria-pressed", "true");
  await page.locator("#link-picker-submit").click();

  await expect(page.locator(".music-card", { hasText: "Memoria" }).first()).toBeVisible({
    timeout: 15_000,
  });
});
