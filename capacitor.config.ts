import type { CapacitorConfig } from "@capacitor/cli";

// Capacitor wraps the hosted On The Beach web app in a thin native iOS shell.
// The shell exists primarily to host a native Share Extension (see
// `native/ShareExtension/`) so the app appears in the iOS share sheet — something a
// pure web app / PWA cannot do, because iOS Safari does not implement the Web
// Share Target API.
//
// `server.url` points the shell's WKWebView at the live deployment, so the app
// itself is always the current production build with no separate mobile bundle
// to maintain. Override `OTB_APP_URL` at build time to target a staging origin.
//
// The same targets also build as a native Mac app via Mac Catalyst (enabled in
// Xcode, not here — see docs/ios-native-app.md), which is what puts On The Beach
// in the macOS share menu. There is no Catalyst-specific Capacitor config.
const config: CapacitorConfig = {
  appId: "es.ricojam.onthebeach",
  appName: "On The Beach",
  // webDir is unused when server.url is set, but Capacitor requires it to exist.
  webDir: "build/client",
  server: {
    url: process.env.OTB_APP_URL ?? "https://onthebeach.ricojam.es",
    cleartext: false,
  },
  ios: {
    // Match the app's dark retro chrome so the status bar area doesn't flash white.
    backgroundColor: "#000000",
    // WKWebView only allows service workers (the app-shell cache in
    // public/sw.js) when navigation is limited to App-Bound Domains. The
    // matching WKAppBoundDomains Info.plist key is written by
    // scripts/add-listen-shortcut.rb.
    limitsNavigationsToAppBoundDomains: true,
  },
  plugins: {
    // Hold the native splash screen while the live page loads over the
    // network; src/ui/logic/native-shell.ts calls SplashScreen.hide() once the
    // app has mounted and painted its first frame. Background matches the
    // splash artwork generated from assets/logo.png.
    //
    // launchShowDuration must be non-zero for the plugin to show the splash at
    // all (0 returns early), and launchAutoHide bounds it: if the live page
    // never mounts (first launch offline, server unreachable, failed chunk),
    // the splash still lifts instead of hanging forever. Eight seconds is long
    // enough for a slow cold load, short enough not to trap the user.
    SplashScreen: {
      launchAutoHide: true,
      launchShowDuration: 8000,
      backgroundColor: "#ffffff",
      showSpinner: false,
    },
  },
};

export default config;
