import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures/parallel-test";

// The inline notes editor on the release page. Notes are an ordered list of
// entries, drawn as one textarea each; "Add notes" on a release that has none
// must open with a box to type in, not just the row of action buttons.

test.beforeEach(async ({ request }) => {
  await request.post("/api/__test__/reset");
});

// The on-view lookups are other specs' business; keep them quiet so the only
// entries in the editor are the ones under test.
async function quietLookups(page: Page, id: number): Promise<void> {
  await page.route(`**/api/release/notes-lookup/${id}`, (route) =>
    route.fulfill({ json: { skipped: true } }),
  );
  await page.route(`**/api/release/resolution-lookup/${id}`, (route) =>
    route.fulfill({ json: { skipped: true } }),
  );
  await page.route(`**/api/release/secondary-link-lookup/${id}`, (route) =>
    route.fulfill({ json: {} }),
  );
}

async function seedRelease(
  request: APIRequestContext,
  data: { title: string; artistName: string },
): Promise<number> {
  const seeded = await request.post("/api/__test__/music-items", { data });
  expect(seeded.ok()).toBe(true);
  return ((await seeded.json()) as { id: number }).id;
}

test("Add notes on an un-noted release opens a text box that saves", async ({ page, request }) => {
  const id = await seedRelease(request, { title: "Harbour Line", artistName: "Tape Anchor" });
  await quietLookups(page, id);

  await page.goto(`/r/${id}`);
  await page.locator("#edit-notes-btn").click();

  // The editor draws one textarea per entry: with no entry seeded it showed
  // only the buttons and there was nowhere to type.
  const editor = page.locator(".release-page__notes-editor");
  await expect(editor).toHaveCount(1);
  await expect(editor).toBeVisible();

  await editor.fill("First press, gatefold sleeve.");
  await page.locator("#save-notes-btn").click();

  await expect(page.locator(".release-page__notes")).toHaveText("First press, gatefold sleeve.");
  await expect(page.locator("#edit-notes-btn")).toHaveText("Edit notes");
  await expect(page.locator(".release-page__notes-editor")).toHaveCount(0);
});

test("cancelling Add notes leaves no note behind", async ({ page, request }) => {
  const id = await seedRelease(request, { title: "Water Bearer", artistName: "Tape Anchor" });
  await quietLookups(page, id);

  await page.goto(`/r/${id}`);
  await page.locator("#edit-notes-btn").click();
  await expect(page.locator(".release-page__notes-editor")).toHaveCount(1);

  await page.locator("#cancel-notes-btn").click();
  await expect(page.locator(".release-page__notes-editor")).toHaveCount(0);
  await expect(page.locator(".release-page__notes")).toHaveCount(0);
  await expect(page.locator("#edit-notes-btn")).toHaveText("Add notes");
});

test("Edit notes shows the saved entries and Add note adds another box", async ({
  page,
  request,
}) => {
  const id = await seedRelease(request, { title: "Untrue", artistName: "Burial" });
  const saved = await request.patch(`/api/music-items/${id}`, {
    data: { noteEntries: [{ kind: "user", text: "Existing liner notes.", source: null }] },
  });
  expect(saved.ok()).toBe(true);
  await quietLookups(page, id);

  await page.goto(`/r/${id}`);
  await expect(page.locator(".release-page__notes")).toHaveText("Existing liner notes.");

  await page.locator("#edit-notes-btn").click();
  const editors = page.locator(".release-page__notes-editor");
  await expect(editors).toHaveCount(1);
  await expect(editors.first()).toHaveValue("Existing liner notes.");

  await page.locator("#add-note-btn").click();
  await expect(editors).toHaveCount(2);
  await editors.nth(1).fill("Second voice.");
  await page.locator("#save-notes-btn").click();

  await expect(page.locator(".release-page__notes")).toHaveCount(2);
  await expect(page.locator(".release-page__notes").nth(1)).toHaveText("Second voice.");
});
