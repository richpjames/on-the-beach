/**
 * Register the app-shell service worker (`public/sw.js`) once the page has
 * loaded. Only enabled inside the Capacitor native shell — the single-user
 * target this cache is for — so the open web and dev servers never serve
 * cached per-user HTML (and automated browsers, which set `navigator.webdriver`,
 * stay deterministic).
 */
export function registerServiceWorker(): void {
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  if (!import.meta.env.PROD) return;
  if (!("serviceWorker" in navigator)) return;
  if (navigator.webdriver) return;
  const capacitor = (window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  if (!capacitor?.isNativePlatform?.()) return;

  const register = (): void => {
    navigator.serviceWorker.register("/sw.js").catch((error: unknown) => {
      console.warn("[sw] registration failed:", error);
    });
  };

  // onMount runs after hydration, which on a cached page can be after the
  // window load event has already fired — a load listener added then would
  // never run.
  if (document.readyState === "complete") {
    register();
  } else {
    window.addEventListener("load", register, { once: true });
  }
}
