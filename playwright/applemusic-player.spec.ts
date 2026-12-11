import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures/applemusic-test";

// Apple Music full-track playback runs on MusicKit JS, which the test worker
// can't load for real (it needs Apple credentials and a subscription). The
// server side is genuinely configured — the applemusic-test fixture gives the
// worker a throwaway signing key, so release pages offer the MusicKit
// transport and the token endpoint mints real JWTs — while the browser SDK is
// stood in for by the stub below. That covers the whole app-side wiring:
// listen button → actor → musickit facade → end detection → queue advance.

const AM_URL = "https://music.apple.com/gb/album/harbour-line/1440846597";
const BANDCAMP_URL = "https://tapetracks.bandcamp.com/album/harbour-line";

test.beforeEach(async ({ request }) => {
  const reset = await request.post("/api/__test__/reset");
  expect(reset.ok()).toBe(true);
});

/**
 * A minimal MusicKit stand-in. `loadScript()` resolves immediately when
 * `window.MusicKit` already exists, so this init script keeps the real CDN
 * script out of the run. The stub exposes `__otbMusicKit` so a test can fire
 * the same public events the SDK does — notably `playbackStateDidChange` with
 * `ended` (5, every track finishes this way while the SDK plays the album on)
 * and `completed` (10, only once the queue has no next item).
 */
async function stubMusicKit(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const listeners: Record<string, Array<(event?: unknown) => void>> = {};
    const tracks = [
      { title: "First Light", artistName: "Tape Anchor", albumName: "Harbour Line" },
      { title: "Quay Side", artistName: "Tape Anchor", albumName: "Harbour Line" },
      { title: "Night Ferry", artistName: "Tape Anchor", albumName: "Harbour Line" },
    ];
    const fire = (name: string, event?: unknown): void => {
      for (const handler of listeners[name] ?? []) handler(event);
    };
    const instance = {
      isAuthorized: true,
      playbackState: 0,
      currentPlaybackTime: 0,
      currentPlaybackDuration: 0,
      nowPlayingItem: null as (typeof tracks)[number] | null,
      nowPlayingItemIndex: -1,
      queue: { items: [] as typeof tracks, position: -1 },
      addEventListener(name: string, handler: (event?: unknown) => void): void {
        (listeners[name] ??= []).push(handler);
      },
      authorize: async (): Promise<string> => "stub-user-token",
      unauthorize: async (): Promise<void> => {},
      setQueue: async (): Promise<void> => {
        instance.queue = { items: tracks, position: 0 };
        instance.nowPlayingItem = tracks[0];
        instance.nowPlayingItemIndex = 0;
        instance.currentPlaybackDuration = 180;
        fire("queueItemsDidChange");
        fire("nowPlayingItemDidChange");
      },
      play: async (): Promise<void> => setState(2),
      pause: async (): Promise<void> => setState(3),
      stop: async (): Promise<void> => setState(4),
      seekToTime: async (): Promise<void> => {},
      skipToNextItem: async (): Promise<void> => {},
      skipToPreviousItem: async (): Promise<void> => {},
      changeToMediaAtIndex: async (): Promise<void> => {},
    };
    const setState = (state: number): void => {
      const oldState = instance.playbackState;
      instance.playbackState = state;
      fire("playbackStateDidChange", { oldState, state, nowPlayingItem: instance.nowPlayingItem });
    };
    const w = window as unknown as Record<string, unknown>;
    w.MusicKit = {
      PlaybackStates: {
        none: 0,
        loading: 1,
        playing: 2,
        paused: 3,
        stopped: 4,
        ended: 5,
        seeking: 6,
        waiting: 8,
        stalled: 9,
        completed: 10,
      },
      getInstance: () => instance,
      configure: async () => instance,
    };
    w.__otbMusicKit = {
      setState,
      // The SDK's own controller moving the album on after a track ends; at
      // the end of the queue it reports `completed` instead.
      nextTrack(): void {
        if (instance.nowPlayingItemIndex < tracks.length - 1) {
          instance.nowPlayingItemIndex += 1;
          instance.nowPlayingItem = tracks[instance.nowPlayingItemIndex];
          instance.queue.position = instance.nowPlayingItemIndex;
          instance.currentPlaybackTime = 0;
          fire("nowPlayingItemDidChange");
          fire("queuePositionDidChange");
          setState(2);
        } else {
          setState(10);
        }
      },
    };
  });
}

/** Fire a public playbackStateDidChange, as the SDK does. */
async function fireState(page: Page, state: number): Promise<void> {
  await page.evaluate((s) => {
    (window as unknown as { __otbMusicKit: { setState(n: number): void } }).__otbMusicKit.setState(
      s,
    );
  }, state);
}

async function seedAppleMusicRelease(request: APIRequestContext) {
  const seeded = await request.post("/api/__test__/music-items", {
    data: {
      title: "Harbour Line",
      artistName: "Tape Anchor",
      links: [{ sourceName: "apple_music", url: AM_URL }],
    },
  });
  expect(seeded.ok()).toBe(true);
  const { id } = (await seeded.json()) as { id: number };
  return id;
}

/**
 * No on-view catalogue verdict may land mid-test (the worker fixture already
 * disables external lookups server-side; stub the endpoint too).
 */
async function stubResolutionLookup(page: Page, ...itemIds: number[]): Promise<void> {
  for (const itemId of itemIds) {
    await page.route(`**/api/release/resolution-lookup/${itemId}`, (route) =>
      route.fulfill({ json: { skipped: true } }),
    );
  }
}

async function startAppleMusicPlayback(page: Page, id: number): Promise<void> {
  await stubResolutionLookup(page, id);
  await page.goto(`/r/${id}`);
  await page.locator(".release-page__actions .release-page__listen-btn").click();
  await expect(page.locator("#apple-music-player")).toBeVisible();
  await expect(page.locator("#apple-music-tracklist")).toContainText("Night Ferry");
}

test("a track ending does not close the player while the album plays on", async ({
  page,
  request,
}) => {
  const id = await seedAppleMusicRelease(request);
  await stubMusicKit(page);
  await startAppleMusicPlayback(page, id);
  await expect(page.locator("#apple-music-play")).toHaveAttribute("aria-label", "Pause");

  // Track one ends naturally. MusicKit fires `ended` per track and its own
  // controller plays the album on — this used to be read as the whole release
  // finishing, advancing the (empty) queue and hiding the player window.
  await fireState(page, 5);
  await expect(page.locator("#apple-music-play")).toHaveAttribute("aria-label", "Play");
  await expect(page.locator("#now-playing-player")).toBeVisible();
  await expect(page.locator("#taskbar-np-btn")).toBeVisible();

  // The SDK moves to track two; playback continues in the same window.
  await page.evaluate(() => {
    (window as unknown as { __otbMusicKit: { nextTrack(): void } }).__otbMusicKit.nextTrack();
  });
  await expect(page.locator("#apple-music-play")).toHaveAttribute("aria-label", "Pause");
  await expect(page.locator(".am-player__track--current")).toContainText("Quay Side");
  await expect(page.locator("#now-playing-player")).toBeVisible();
});

test("the release finishing closes the player when nothing is queued", async ({
  page,
  request,
}) => {
  const id = await seedAppleMusicRelease(request);
  await stubMusicKit(page);
  await startAppleMusicPlayback(page, id);

  // `completed` is the SDK's no-next-item signal: the release really is over.
  await fireState(page, 10);
  await expect(page.locator("#now-playing-player")).toBeHidden();
  await expect(page.locator("#taskbar-np-btn")).toBeHidden();
});

test("the release finishing advances to the queued release", async ({ page, request }) => {
  const id = await seedAppleMusicRelease(request);
  const seeded = await request.post("/api/__test__/music-items", {
    data: {
      title: "Quayside Sessions",
      artistName: "Tape Anchor",
      links: [
        {
          sourceName: "bandcamp",
          url: BANDCAMP_URL,
          metadata: { album_id: "4213567", item_type: "album" },
        },
      ],
    },
  });
  expect(seeded.ok()).toBe(true);
  const nextId = ((await seeded.json()) as { id: number }).id;

  await stubMusicKit(page);
  await page.route("**bandcamp.com/EmbeddedPlayer/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: '<!doctype html><html><body style="margin:0"><div style="position:absolute;inset:0;background:#b7c9c2"></div></body></html>',
    }),
  );
  await stubResolutionLookup(page, id, nextId);

  // Enter from the to-listen view so the release page's nav links back to it
  // (all navigation client-side — a full load would reset the player actor).
  await page.goto("/?filter=to-listen");
  await page.locator(`a.music-card__link[href^="/r/${id}"]`).click();
  await page.locator(".release-page__actions .release-page__listen-btn").click();
  await expect(page.locator("#apple-music-player")).toBeVisible();

  // Queue the Bandcamp release via its page.
  await page.locator(".release-page__nav a").first().click();
  await expect(page.locator("#main")).toBeVisible();
  await page.locator(`a.music-card__link[href^="/r/${nextId}"]`).click();
  await page.locator(".release-page__actions .release-page__queue-btn").click();
  await expect(page.locator("#player-queue-count")).toHaveText("1");

  // The Apple Music release finishes; the queue head takes over the window.
  await fireState(page, 10);
  await expect(page.locator("#now-playing-player")).toBeVisible();
  await expect(page.locator("#apple-music-player")).toBeHidden();
  await expect(page.locator("#player-body iframe")).toBeVisible();
  await expect(page.locator("#player-title-text")).toContainText("Quayside Sessions");
});
