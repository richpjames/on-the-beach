/** Minimal shape of the Capacitor bridge global the native shell injects. */
interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
}

function isNativeShell(): boolean {
  if (typeof window === "undefined") return false;
  const capacitor = (window as { Capacitor?: CapacitorGlobal }).Capacitor;
  return Boolean(capacitor?.isNativePlatform?.());
}

/**
 * Hide the native splash screen once the page has painted. The shell shows
 * the splash over the initial network load (capacitor.config.ts:
 * `launchShowDuration: 8000` with a bounded auto-hide fallback) instead of
 * flashing a black WKWebView; this hides it as soon as the app has mounted.
 * A no-op on the plain web.
 */
export async function hideNativeSplash(): Promise<void> {
  if (!isNativeShell()) return;
  try {
    const { SplashScreen } = await import("@capacitor/splash-screen");
    await SplashScreen.hide();
  } catch (error) {
    console.warn("[native] failed to hide splash screen:", error);
  }
}
