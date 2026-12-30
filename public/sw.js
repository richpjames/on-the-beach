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

self.addEventListener("install", () => {
  // Activate the new worker immediately instead of waiting for existing tabs.
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => !keep.has(key)).map((key) => caches.delete(key)));
      await self.clients.claim();
    })(),
  );
});

/** Cache a copy of a response, dropping Set-Cookie (the page gets its CSRF
 *  cookie from the live server on API calls and the first network load). */
async function putInCache(cacheName, request, response) {
  if (!response || response.status !== 200) return;
  const copy = response.clone();
  const headers = new Headers(copy.headers);
  headers.delete("set-cookie");
  const cache = await caches.open(cacheName);
  await cache.put(
    request,
    new Response(copy.body, {
      status: copy.status,
      statusText: copy.statusText,
      headers,
    }),
  );
}

function isHtml(response) {
  return (response.headers.get("content-type") ?? "").includes("text/html");
}

function isCacheableAsset(url) {
  return (
    url.pathname.startsWith("/_app/immutable/") ||
    url.pathname.startsWith("/fonts/") ||
    url.pathname.startsWith("/uploads/")
  );
}

async function revalidateShell(request) {
  try {
    const response = await fetch(request);
    if (response.ok && isHtml(response)) {
      await putInCache(SHELL_CACHE, request, response);
    }
  } catch {
    // Offline: keep serving the cached shell.
  }
}

async function handleNavigation(event) {
  const { request } = event;
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request);

  if (cached) {
    // Serve the cached shell right away, refresh it in the background.
    event.waitUntil(revalidateShell(request));
    return cached;
  }

  try {
    const response = await fetch(request);
    if (response.ok && isHtml(response)) {
      await putInCache(SHELL_CACHE, request, response);
    }
    return response;
  } catch {
    // Offline and this exact page was never cached — fall back to the home
    // shell so the app still opens to something useful.
    const fallback = await cache.match("/");
    if (fallback) return fallback;
    return new Response("Offline", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  if (response.ok) {
    await putInCache(ASSET_CACHE, request, response);
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // API responses and query-bearing navigations (deep links, the Listen
  // action) always hit the network.
  if (url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    if (url.search) return;
    event.respondWith(handleNavigation(event));
    return;
  }

  if (isCacheableAsset(url)) {
    event.respondWith(cacheFirst(request));
  }
});
