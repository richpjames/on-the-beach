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
 * Hide the native splash screen once the page has painted. The shell is
 * configured with `launchAutoHide: false` (capacitor.config.ts), so the
 * splash stays up over the initial network load instead of flashing a black
 * WKWebView. A no-op on the plain web.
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
