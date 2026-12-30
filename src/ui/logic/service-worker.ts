/**
 * Register the app-shell service worker (`public/sw.js`) once the page has
 * loaded. Skipped outside production builds and under automation
 * (`navigator.webdriver`, which Playwright sets) so tests stay deterministic
 * and a dev server never serves cached HTML.
 */
export function registerServiceWorker(): void {
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  if (!import.meta.env.PROD) return;
  if (!("serviceWorker" in navigator)) return;
  if (navigator.webdriver) return;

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
