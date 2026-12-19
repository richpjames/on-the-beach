import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures/parallel-test";

/**
 * Seed a release directly through the API — no link, so nothing here depends on
 * an external service being reachable.
 */
async function seedRelease(
  request: APIRequestContext,
  title: string,
  artist: string,
): Promise<number> {
  const res = await request.post("/api/music-items", {
    data: { title, artist, itemType: "album" },
  });
  expect(res.ok()).toBe(true);
  return (await res.json()).id as number;
}

async function seedStack(
  request: APIRequestContext,
  name: string,
  itemId: number,
): Promise<number> {
  const res = await request.post("/api/stacks", { data: { name } });
  expect(res.ok()).toBe(true);
  const stackId = (await res.json()).id as number;
  const assign = await request.post(`/api/stacks/items/${itemId}`, {
    data: { stackIds: [stackId] },
  });
  expect(assign.ok()).toBe(true);
  return stackId;
}

/**
 * Record every set of cards the list paints from here on, so a test can say
 * not just where the list ended up but what it showed along the way. The
 * observer sits on body: it survives the release page taking the list's DOM
 * away and the list being rebuilt on the way back.
 */
async function recordCardPaints(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __cardPaints: number[][] };
    w.__cardPaints = [];
    let last = "";
    new MutationObserver(() => {
      const ids = [...document.querySelectorAll(".music-card[data-item-id]")]
        .map((el) => Number(el.getAttribute("data-item-id")))
        .sort((a, b) => a - b);
      const key = ids.join(",");
      if (key !== last) {
        w.__cardPaints.push(ids);
        last = key;
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
}

/**
 * Open the queue from a filtered list, visit a release, come back, and check
 * the way back: the listened view the server always sends must never reach the
 * screen — the first paint back is already the queue. The background refetch
 * is awaited so a late flash would be recorded too.
 */
async function expectBackRepaintsWithoutDefaultFlash(
  page: Page,
  request: APIRequestContext,
  back: "in-app" | "browser",
): Promise<void> {
  // One release in each view, so the two views can't be mistaken for each other.
  const listenedId = await seedRelease(request, "Already Heard", "Listened Artist");
  const mark = await request.patch(`/api/music-items/${listenedId}`, {
    data: { listenStatus: "listened" },
  });
  expect(mark.ok()).toBe(true);
  const queuedId = await seedRelease(request, "Still Queued", "Queued Artist");

  await page.goto("/?filter=to-listen");
  await expect(page.locator(".music-card")).toHaveCount(1);

  await page.locator(".music-card").first().locator("a.music-card__link").click();
  await expect(page).toHaveURL(new RegExp(`/r/${queuedId}\\?from=`));

  await recordCardPaints(page);
  const refetch = page.waitForResponse(
    (res) => res.url().includes("/api/music-items") && res.url().includes("listenStatus=to-listen"),
  );
  if (back === "in-app") await page.locator(".release-page__nav a").click();
  else await page.goBack();

  await expect(page).toHaveURL(/\/\?filter=to-listen$/);
  await expect(page.locator(`.music-card[data-item-id="${queuedId}"]`)).toBeVisible();
  // waitForResponse resolves at the headers; the app still has to download,
  // parse and render the body. Wait out the download, then a painted frame:
  // the parse and render are microtasks, flushed before this evaluate runs,
  // and the frame wait lands after the paint they trigger — so a flash caused
  // by the refetch itself is recorded too.
  await (await refetch).finished();
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))),
  );

  const paints = await page.evaluate(
    () => (window as unknown as { __cardPaints: number[][] }).__cardPaints,
  );
  const nonEmpty = paints.filter((ids) => ids.length > 0);
  for (const ids of nonEmpty) expect(ids).not.toContain(listenedId);
  expect(nonEmpty[0]).toEqual([queuedId]);
}

test.describe("List view state in the URL", () => {
  test.beforeEach(async ({ request }) => {
    await request.post("/api/__test__/reset");
  });

  test("back from a release returns to the stack it was opened from", async ({ page, request }) => {
    const itemId = await seedRelease(request, "Stack Release", "Stack Artist");
    const stackId = await seedStack(request, "Ambient", itemId);

    await page.goto(`/s/${stackId}/ambient`);
    await expect(page.locator(".music-card").first()).toBeVisible();

    await page.locator(".music-card").first().locator("a.music-card__link").click();
    await expect(page).toHaveURL(new RegExp(`/r/${itemId}\\?from=`));

    // The in-app back button lands back on the stack, not the home list.
    await page.locator(".release-page__nav a").click();
    await expect(page).toHaveURL(new RegExp(`/s/${stackId}/ambient$`));
    await expect(page.locator(".stack-tab.active", { hasText: "Ambient" })).toBeVisible();
  });

  test("browser back from a release returns to the stack it was opened from", async ({
    page,
    request,
  }) => {
    const itemId = await seedRelease(request, "Back Release", "Back Artist");
    const stackId = await seedStack(request, "Dub Techno", itemId);

    // Reach the stack the way the app does: shallow-pushed from the home list.
    await page.goto("/");
    await expect(page.locator(".stack-tab", { hasText: "Dub Techno" })).toBeVisible();
    await page.locator(".stack-tab", { hasText: "Dub Techno" }).click();
    await expect(page).toHaveURL(new RegExp(`/s/${stackId}/dub-techno$`));

    await page.locator(".music-card").first().locator("a.music-card__link").click();
    await expect(page).toHaveURL(new RegExp(`/r/${itemId}\\?from=`));

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/s/${stackId}/dub-techno$`));
    await expect(page.locator(".stack-tab.active", { hasText: "Dub Techno" })).toBeVisible();
  });

  test("filter and sort choices live in the URL and survive a release visit", async ({
    page,
    request,
  }) => {
    const itemId = await seedRelease(request, "Sorted Release", "Sorted Artist");

    await page.goto("/");
    await page.locator('.filter-btn[data-filter="all"]').click();
    await expect(page).toHaveURL(/\/\?filter=all$/);

    await page.locator("#browse-sort").selectOption("artist-name");
    await expect(page).toHaveURL(/filter=all/);
    await expect(page).toHaveURL(/sort=artist-name/);

    await page.locator(".music-card").first().locator("a.music-card__link").click();
    await expect(page).toHaveURL(new RegExp(`/r/${itemId}\\?from=`));

    await page.locator(".release-page__nav a").click();
    await expect(page).toHaveURL(/filter=all/);
    await expect(page).toHaveURL(/sort=artist-name/);
    await expect(page.locator('.filter-btn[data-filter="all"]')).toHaveClass(/active/);
    await expect(page.locator("#browse-sort")).toHaveValue("artist-name");
  });

  test("in-app back from a release repaints the filtered list without flashing the default", async ({
    page,
    request,
  }) => {
    await expectBackRepaintsWithoutDefaultFlash(page, request, "in-app");
  });

  test("browser back from a release repaints the filtered list without flashing the default", async ({
    page,
    request,
  }) => {
    await expectBackRepaintsWithoutDefaultFlash(page, request, "browser");
  });

  test("a list URL with browsing state renders that view on a cold load", async ({
    page,
    request,
  }) => {
    await seedRelease(request, "Queued Release", "Queued Artist");

    await page.goto("/?filter=to-listen");
    await expect(page.locator('.filter-btn[data-filter="to-listen"]')).toHaveClass(/active/);
    // The seeded release is to-listen, so the queue view shows it.
    await expect(page.locator(".music-card")).toHaveCount(1);
    await expect(page).toHaveURL(/\/\?filter=to-listen$/);
  });

  test("a search reaches the URL once the list shows its results", async ({ page, request }) => {
    await seedRelease(request, "Harbour Lights", "Search Artist");
    await seedRelease(request, "Distant Machinery", "Other Artist");

    // Seeded releases are queued, which only the "All" view shows.
    await page.goto("/?filter=all");
    await expect(page.locator(".music-card")).toHaveCount(2);

    await page.locator("#url-input").fill("harbour");

    // The address bar is written after the results are in, not as the request
    // goes out, so this is what says that write still happens.
    await expect(page.locator(".music-card")).toHaveCount(1);
    await expect(page).toHaveURL(/\/\?filter=all&q=harbour$/);

    await page.locator("#url-input").fill("");

    await expect(page.locator(".music-card")).toHaveCount(2);
    await expect(page).toHaveURL(/\/\?filter=all$/);
  });

  test("clicking a search result as soon as it appears still opens the release", async ({
    page,
    request,
  }) => {
    await seedRelease(request, "Harbour Lights", "Search Artist");
    await seedRelease(request, "Distant Machinery", "Other Artist");

    await page.goto("/?filter=all");
    await expect(page.locator(".music-card")).toHaveCount(2);

    await page.locator("#url-input").fill("harbour");

    // Click the result in the same turn it appears, while the address-bar
    // write for this search is still pending (it waits a frame plus a task).
    // This guards the fast-click flow: the click must open the release and
    // stay there, not be bounced back to the list by a late URL write.
    await page.evaluate(() => {
      return new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => {
          const link = document.querySelector<HTMLAnchorElement>(".music-card a.music-card__link");
          if (link) {
            observer.disconnect();
            link.click();
            resolve();
          }
        });
        observer.observe(document.getElementById("music-list")!, {
          childList: true,
          subtree: true,
        });
      });
    });

    await expect(page).toHaveURL(/\/r\/\d+/);
    await expect(page.locator(".release-page__nav a")).toBeVisible();
    // Let a painted frame pass so any leftover deferred write would have
    // fired, then check nothing bounced the page back to the list.
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))),
    );
    await expect(page).toHaveURL(/\/r\/\d+/);

    // Browser back must land on the search, not the unfiltered list. This is
    // the end-to-end guarantee; the flush on leave stamps the query onto the
    // list's history entry so it survives even when the deferred write is
    // dropped. (The race is also masked at runtime by the machine-to-URL
    // effect flushing synchronously on click, so this guards the behaviour
    // rather than isolating the flush.)
    await page.goBack();
    await expect(page).toHaveURL(/[?&]q=harbour/);
    await expect(page.locator(".music-card")).toHaveCount(1);
    await expect(page.locator(".music-card")).toContainText("Harbour Lights");
  });

  test("the home list defaults to the listened view", async ({ page, request }) => {
    await seedRelease(request, "Queued Release", "Queued Artist");

    await page.goto("/");
    await expect(page.locator('.filter-btn[data-filter="listened"]')).toHaveClass(/active/);
    // The seeded release is still to-listen, so the listened view is empty.
    await expect(page.locator(".music-card")).toHaveCount(0);
    // The default view needs no query string.
    await expect(page).toHaveURL(/\/$/);
  });

  test("a tampered back target falls back to the home list", async ({ page, request }) => {
    const itemId = await seedRelease(request, "Tampered Release", "Tampered Artist");

    await page.goto(`/r/${itemId}?from=https://example.com/`);
    await expect(page.locator(".release-page__nav a")).toHaveAttribute("href", "/");
  });
});
