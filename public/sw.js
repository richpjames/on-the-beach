/* On The Beach — app-shell service worker.
 *
 * The Capacitor iOS/macOS shell is a WKWebView pointed at the live site, so
 * every cold launch is normally a full network page load. This worker caches
 * the last-seen HTML document ("shell") and the immutable JS/CSS/font assets,
 * so repeat launches paint immediately from the previous copy and refresh it
 * in the background for the next launch. API requests always go to the
 * network so the page's own data refresh after hydration stays fresh.
 *
 * WKWebView only runs service workers for App-Bound Domains, which the native
 * shell opts into (capacitor.config.ts + scripts/add-listen-shortcut.rb).
 */

const VERSION = "v1";
const SHELL_CACHE = `otb-shell-${VERSION}`;
const ASSET_CACHE = `otb-assets-${VERSION}`;

// Marker in the asset cache recording the last stale-shell reload. Guards
// against reload loops when a hashed asset 404s persistently.
const STALE_RELOAD_MARKER = new URL("/__otb_stale_reload_marker", self.location.origin).href;
const STALE_RELOAD_COOLDOWN_MS = 10_000;
// One cached HTML document per visited route; cap the total so browsing
// history can't grow the shell cache until quota errors disable caching.
const MAX_SHELL_ENTRIES = 20;

// Deliberately no skipWaiting(): activating a new worker while an old page is
// still open would delete the asset cache it loads lazy chunks from, and those
// old hashed chunks are gone from the server after a deploy. The new worker
// takes over once the app is closed, i.e. on the next cold launch.

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith("otb-") && !keep.has(key))
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

/** Cache a copy of a response, dropping Set-Cookie (the page gets its CSRF
 *  cookie from the live server on API calls and the first network load). */
async function putInCache(cacheName, request, response) {
  if (!response || response.status !== 200) return false;
  // Honour the server's cache directives: never persist a response it marked
  // private or no-store (the cache outlives the session).
  const cacheControl = (response.headers.get("cache-control") ?? "").toLowerCase();
  if (cacheControl.includes("no-store") || cacheControl.includes("private")) return false;
  const copy = response.clone();
  const headers = new Headers(copy.headers);
  headers.delete("set-cookie");
  // The body is already decoded and re-measured, so the origin's encoding/length
  // headers would make the WebView fail to decode or truncate the cached copy.
  headers.delete("content-encoding");
  headers.delete("content-length");
  const cache = await caches.open(cacheName);
  const makeEntry = () =>
    new Response(copy.body, {
      status: copy.status,
      statusText: copy.statusText,
      headers,
    });
  if (cacheName === SHELL_CACHE) {
    // Overwriting an existing key doesn't reliably move it to the end of
    // keys() order; delete first so shell pruning evicts the least recently
    // stored document. Keep the previous entry to restore if the write fails
    // (e.g. quota), so a failed write doesn't destroy the offline copy.
    const previous = await cache.match(request);
    await cache.delete(request);
    try {
      await cache.put(request, makeEntry());
    } catch (error) {
      if (previous) await cache.put(request, previous).catch(() => undefined);
      throw error;
    }
    const keys = await cache.keys();
    const homeHref = new URL("/", self.location.origin).href;
    let excess = keys.length - MAX_SHELL_ENTRIES;
    for (const key of keys) {
      if (excess <= 0) break;
      // Never evict the entry point: the offline page sends users there.
      if (key.url === homeHref) continue;
      await cache.delete(key);
      excess -= 1;
    }
  } else {
    await cache.put(request, makeEntry());
  }
  return true;
}

function isHtml(response) {
  return (response.headers.get("content-type") ?? "").includes("text/html");
}

// Uploads already carry immutable Cache-Control and are served by the browser
// HTTP cache, so the SW only holds build assets and fonts (bounded by pruning).
function isCacheableAsset(url) {
  return url.pathname.startsWith("/_app/immutable/") || url.pathname.startsWith("/fonts/");
}

const ASSET_PATH_PATTERN =
  /\/_app\/immutable\/[A-Za-z0-9/._-]+\.(?:js|css|woff2?|ttf|otf|png|jpe?g|gif|svg|webp|avif)|\/fonts\/[A-Za-z0-9/._-]+\.woff2/g;

/** Fetch and cache the assets a newly cached HTML document references, so that
 *  launching the new shell offline (after a deploy) doesn't miss its chunks.
 *  Returns true only when every referenced asset is present in the cache. */
async function warmShellAssets(html, linkHeader) {
  const paths = new Set();
  for (const match of `${html} ${linkHeader}`.matchAll(ASSET_PATH_PATTERN)) {
    paths.add(match[0]);
  }
  const results = await Promise.all(
    [...paths].map(async (path) => {
      const url = new URL(path, self.location.origin).href;
      try {
        if (await caches.match(url)) return true;
        const response = await fetch(url);
        if (!response.ok) return false;
        return await putInCache(ASSET_CACHE, url, response);
      } catch {
        return false;
      }
    }),
  );
  // No referenced assets means this isn't the app shell (a login, error or
  // maintenance page served with 200): never store it as the offline entry point.
  return paths.size > 0 && results.every(Boolean);
}

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>On The Beach — Offline</title>
<style>
  html { background: #008080; font-family: Tahoma, "MS Sans Serif", Arial, sans-serif; }
  body { margin: 24px auto; padding: 16px; max-width: 420px; background: #f6f6f6; color: #29339b; border: 2px solid; border-color: #ffffff #808080 #808080 #ffffff; }
  h1 { margin: 0 0 8px; font-size: 16px; }
  p { margin: 0 0 12px; font-size: 12px; }
  a { color: #006686; }
</style>
</head>
<body>
  <h1>On The Beach</h1>
  <p>This page isn't available offline yet. Open the home screen to see your last saved list.</p>
  <p><a href="/">Go to the home screen</a></p>
</body>
</html>`;

function offlineResponse() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

async function revalidateShell(request) {
  try {
    const response = await fetch(request);
    // Navigation requests use redirect: "manual", so any 3xx arrives as an
    // opaqueredirect. A redirect (canonical slug, trailing slash, login) is
    // not proof the session ended: just drop this route's cached entry —
    // wiping every shell or reloading here would destroy the offline cache.
    if (response.type === "opaqueredirect") {
      const cache = await caches.open(SHELL_CACHE);
      await cache.delete(request);
      return;
    }
    // An auth failure or a page that no longer exists means the cached
    // document is invalid: drop it rather than serving the previous account's
    // page (or a deleted release) on the next launch.
    const authLost = response.status === 401 || response.status === 403;
    if (authLost || response.status === 404 || response.status === 410) {
      const cache = await caches.open(SHELL_CACHE);
      if (authLost) {
        // Every cached shell may hold the ended session's data: drop them all
        // and reload the live page once (cooldown-guarded).
        const keys = await cache.keys();
        await Promise.all(keys.map((key) => cache.delete(key)));
        if (await claimReloadSlot()) await reloadWindows();
      } else {
        await cache.delete(request);
      }
      return;
    }
    if (response.ok && isHtml(response)) {
      const html = await response.clone().text();
      // Warm the new build's chunks before swapping the shell: if the worker
      // is killed mid-warm or an asset can't be fetched, keep the previous
      // shell rather than caching one whose assets are missing.
      const warmed = await warmShellAssets(html, response.headers.get("link") ?? "");
      if (warmed) {
        await putInCache(SHELL_CACHE, request, response);
      }
    }
  } catch {
    // Offline: keep serving the cached shell.
  }
}

async function handleNavigation(event) {
  const { request } = event;

  // waitUntil must be called while the fetch event is still being dispatched
  // (before the first await) or it throws InvalidStateError. Hold it open with
  // a deferred promise and settle it when the work below finishes.
  let release = () => {};
  event.waitUntil(
    new Promise((resolve) => {
      release = resolve;
    }),
  );

  // A Cache Storage failure (quota, disabled storage) must never stop the
  // network path: treat it as a cache miss and fall through to fetch.
  let cached;
  try {
    const cache = await caches.open(SHELL_CACHE);
    cached = await cache.match(request);
  } catch {
    cached = undefined;
  }

  if (cached) {
    // Serve the cached shell right away, refresh it for the next launch.
    void revalidateShell(request).finally(release);
    return cached;
  }

  let response;
  try {
    // Pass the navigation response through as-is. Navigation requests carry
    // redirect: "manual"; returning fetch's response directly lets the browser
    // follow a 3xx itself and land on the redirect's real URL. Forcing
    // redirect: "follow" here would serve the destination's HTML at the old
    // URL (a SvelteKit hydration mismatch). opaqueredirect is not ok, so it's
    // never cached below.
    response = await fetch(request);
  } catch {
    release();
    // Offline and this exact page was never cached: serve a small offline page
    // instead of reusing another route's cached HTML (whose hydration payload
    // wouldn't match this URL).
    return offlineResponse();
  }

  if (response.ok && isHtml(response)) {
    // Warm the build's chunks before storing the shell (as revalidation
    // does), streaming the document to the WebView meanwhile via a clone. A
    // shell cached without its assets can't boot on an offline launch.
    const copy = response.clone();
    void (async () => {
      const html = await copy.text();
      const warmed = await warmShellAssets(html, response.headers.get("link") ?? "");
      if (!warmed) return;
      await putInCache(
        SHELL_CACHE,
        request,
        new Response(html, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        }),
      );
    })()
      .catch(() => undefined)
      .finally(release);
  } else {
    release();
  }
  return response;
}

/** Cooldown-guarded permission slip for reloading windows; shared across the
 *  asset cache so a persistent failure can never reload-loop the app. */
async function claimReloadSlot() {
  const assets = await caches.open(ASSET_CACHE);
  const marker = await assets.match(STALE_RELOAD_MARKER);
  if (marker) {
    const lastReload = Number(await marker.text());
    if (Number.isFinite(lastReload) && Date.now() - lastReload < STALE_RELOAD_COOLDOWN_MS) {
      return false;
    }
  }
  await assets.put(STALE_RELOAD_MARKER, new Response(String(Date.now())));
  return true;
}

async function reloadWindows() {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  await Promise.all(clients.map((client) => client.navigate(client.url).catch(() => undefined)));
}

/** A hashed asset from a pre-deploy shell is gone after a deploy: clear the
 *  stale shell and reload its windows so they load the new build. Cooldown-
 *  guarded so a persistently missing asset can never loop the reloads. */
async function evictStaleShell() {
  const shell = await caches.open(SHELL_CACHE);
  const keys = await shell.keys();
  if (keys.length === 0) return;
  if (!(await claimReloadSlot())) return;

  await Promise.all(keys.map((key) => shell.delete(key)));
  // Drop the superseded build's hashed chunks so asset caches don't grow
  // across deploys; the reloaded page refetches the new build's assets.
  const assets = await caches.open(ASSET_CACHE);
  const assetKeys = await assets.keys();
  await Promise.all(
    assetKeys
      .filter((key) => new URL(key.url).pathname.startsWith("/_app/immutable/"))
      .map((key) => assets.delete(key)),
  );

  await reloadWindows();
}

async function cacheFirst(request, event) {
  // Keep the worker alive for the background cache write even after
  // respondWith resolves; waitUntil must be registered before any await.
  let release = () => {};
  event.waitUntil(
    new Promise((resolve) => {
      release = resolve;
    }),
  );

  const cached = await caches.match(request).catch(() => undefined);
  if (cached) {
    // Hashed build assets are immutable, but /fonts/ files aren't
    // content-hashed: serve the cached copy and revalidate in the background
    // (waitUntil keeps the worker alive for the refresh).
    if (new URL(request.url).pathname.startsWith("/fonts/")) {
      void fetch(request)
        .then((fresh) => (fresh.ok ? putInCache(ASSET_CACHE, request, fresh) : false))
        .catch(() => undefined)
        .finally(release);
    } else {
      release();
    }
    return cached;
  }

  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    release();
    throw error;
  }

  if (response.ok) {
    // Cache in the background and ignore cache-write failures (e.g. quota):
    // a storage problem must never break a good network response.
    void putInCache(ASSET_CACHE, request, response)
      .catch(() => undefined)
      .finally(release);
    return response;
  }

  // Only hashed build assets disappear legitimately (on deploy); a missing
  // upload or font must not evict the shell.
  if (
    (response.status === 404 || response.status === 410) &&
    new URL(request.url).pathname.startsWith("/_app/immutable/")
  ) {
    await evictStaleShell().catch(() => undefined);
  }
  release();
  return response;
}

/** Query-bearing navigations (e.g. the Listen action) are never served from
 *  the shell cache, but still get the offline page if the network fails. */
async function handleNetworkNavigation(event) {
  try {
    return await fetch(event.request);
  } catch {
    return offlineResponse();
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // API responses always hit the network.
  if (url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(url.search ? handleNetworkNavigation(event) : handleNavigation(event));
    return;
  }

  if (isCacheableAsset(url)) {
    event.respondWith(cacheFirst(request, event));
  }
});
