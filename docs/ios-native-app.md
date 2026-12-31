# Native App & Share Extension (iOS + macOS)

This is the "real" share-sheet integration: a native app (a thin
[Capacitor](https://capacitorjs.com) shell around the hosted web app) plus a
native **Share Extension** so **On The Beach** appears in the share sheet as a
first-class destination — no Shortcut required. The same app and extension serve
both **iOS** and **macOS**: iOS is the primary target, and macOS support comes
for free by building the same targets with **Mac Catalyst** (see [Enable macOS
(Mac Catalyst)](#6-enable-macos-mac-catalyst) below).

> **Why native?** iOS Safari does not implement the Web Share _Target_ API, so a
> PWA can never register as a share destination on iOS. The only ways a web app
> can appear in the share sheet are (a) a user-installed Shortcut
> (`docs/ios-shortcut.md`) or (b) a native app that ships a Share Extension —
> this document. On macOS the share **menu** likewise only lists Share
> extensions vended by installed native apps, so the same native app — built for
> the Mac via Mac Catalyst — is what puts On The Beach in the Mac share menu.

## How it works

- The Capacitor shell (`ios/App/`, generated on a mac) is a `WKWebView` pointed
  at the production URL via `capacitor.config.ts` (`server.url`). It's just a
  wrapper so there's a real app to host the extension; there is no separate
  mobile web bundle to maintain. The same shell target also builds as a native
  Mac app under **Mac Catalyst**, which is what hosts the extension on macOS.
- The `ShareViewController.swift` and `Info.plist` are shared **byte-for-byte**
  across iOS and macOS — it's a custom `UIViewController` compose form (plus
  `UIAlertController`), all of which work under Mac Catalyst, so no Mac-specific
  Swift is needed.
- The Share Extension (`native/ShareExtension/`) is the part that matters. When the
  user shares a link, `ShareViewController.swift` shows a small compose form with an
  optional **note** field, a **List** row, and a **Rating** row of stars. The List row fetches your lists from
  `GET /api/ingest/stacks` and lets you pick an existing one or create a new one by
  name. On **Add** it `POST`s the URL — plus `notes` and `listName` when set — to
  `POST /api/ingest/link` with a `Bearer` token. The extension talks to the server
  directly, so a share works even when the app isn't running.
- **The page title rides along with the link.** iOS hands the share sheet
  "Page Title\nhttps://…", and the extension keeps the title line (from the text
  before the URL, or the item's `attributedContentText` when the link arrived as
  an attachment) and posts it as `pageTitle`. Marketplace pages — eBay,
  Wallapop — block server fetches, so this captured title is what the listing's
  item is created from; the URL itself is never sent as a title. Shares with no
  title line work exactly as before.
- The **Release date** switch is filled in for you where the page says what it is.
  On extracting the link the extension asks `GET /api/ingest/link-preview`, and when
  the answer names a release still to come — a Bandcamp pre-order page reads "releases
  14 March 2026" in its credits — the switch flips on with that day already in the
  picker, so sharing a pre-order schedules it for release day with nothing to type. A
  record already out arms nothing. It's best-effort: a failed or slow preview leaves the
  form exactly as it was, and if you've already set the switch yourself a late answer
  doesn't touch it.
- The **Rating** row is the web app's star control in miniature: tap a star to rate
  the release 1–5 on the spot, tap the lit star again to clear. An unrated (or
  cleared) share sends no `rating`, so it never clobbers a rating already stored —
  while a picked one lands on every item the share creates, duplicates included
  (re-sharing an already-saved item updates its stars), exactly like the lists and
  reminder. Whole stars only: finer half-star steps stay in the app.
- The list picker has a **search field pinned above the rows**, the native counterpart
  of the web app's `StackDropdown` (same "Search or add a list…" placeholder). Typing
  filters your lists case- and accent-insensitively; pressing Return files the item into
  the typed name — an existing list if one matches, a new one if not — so a big
  collection doesn't have to be scrolled. When the search matches nothing, the "New
  list…" row reads `New list “<what you typed>”` and creates it in one tap. The field sits
  between the title bar and the rows rather than scrolling with them, so it's reachable
  from anywhere in a long list. The picker tracks the stacks fetch's lifecycle
  (`loading` / `loaded` / `failed`) instead of rendering whatever snapshot
  happened to be fetched when it opened: opening it before the request lands
  shows "Loading lists…" and updates when the answer arrives, a failed fetch
  offers a Retry row, and "No lists yet" only appears when the server really
  returned an empty list.
- The list picker carries **its own Add button** in the top right, doing exactly what
  the compose form's does. Picking a list is usually the last decision, so this saves
  a trip back to the first screen just to post. Whichever Add you tap, the same note,
  lists, rating, and reminder are sent, and the in-flight spinner / error alert appear
  on the screen you're on.
- **Sharing a page with several releases** (e.g. a best-of-the-year blog post) works
  like the web app's link picker. Reading a long list means fetching the whole page,
  so the first `POST /api/ingest/link` can take a while: the form shows **"Reading
  the page…"** beside its spinner while it waits. (The sheet can't tell a roundup
  from any other page before the server answers, so the caption says "page" —
  "Reading the list…" would be wrong for an ordinary album share.) When the page
  names several releases the server answers `409 ambiguous_link` with the extracted
  candidates instead of adding anything, and the extension pushes a **release
  picker** (same Winamp-playlist styling as the list picker). Each release is a
  compact row in the article's own order — a best-of list reads 30 → 1 — showing the
  entry's cover art as a small thumbnail, its rank as the article prints it ("30."),
  then the title and artist. Covers are fetched a few rows at a time and shrunk to
  thumbnail size before they're decoded, so a long list never holds thirty full-size
  sleeves in the share sheet's small memory budget; a page that offers no art (or a
  cover that fails to load) shows a dim note glyph in a sunken navy well instead.
  Every row has a checkmark toggle, and a "Select all" row sits above them. A
  release already in your library is marked **"In your list"** and starts unchecked,
  but can still be picked — the server skips it and says so. "Select all" leaves
  those rows out, and turns into "Select none" once everything else is checked.
  The picker's Add button re-posts the same link with `selectedCandidateIds`, and the
  server creates one item per chosen release — all filed into the same lists, with
  the same note and reminder. The toast then reports both sides of a mixed pick:
  "Added 27 releases, 3 already in your list". Going back instead keeps everything
  typed so far and adds nothing.
- **Sharing images** works the same way. When the payload is photos rather than a
  link (e.g. record covers shared from Photos), the extension shows the same compose
  form — with an image preview above the note — and the same note, list, rating, and
  reminder controls. Each image is downscaled to a 1024px JPEG and re-encoded at
  progressively lower quality/size until the base64 payload fits the upload budget
  (mirroring the web add-form's `encodeImageFile`, so a detailed sleeve compresses
  further instead of being rejected with a 413) and `POST`ed as base64 to
  `POST /api/ingest/photo`, which saves the artwork, scans it for release metadata,
  and files the created item into the chosen lists / reminder just like a link. A
  link is preferred when the share carries both (a shared web page often includes a
  thumbnail image we don't want).
- **Several photos at once.** Multi-selecting sleeves in Photos and sharing them
  adds one item per photo, all with the same note, lists, rating, and reminder. The
  activation rule allows up to **10** images (`NSExtensionActivationSupportsImageWithMaxCount`
  in `native/ShareExtension/Info.plist`) — iOS hides the extension outright once a
  selection exceeds that, so the number is the real cap on a multi-select share. The
  compose form previews them as a swipeable filmstrip in the well with a "N photos"
  caption above it. `POST /api/ingest/photo` takes a single image (it saves, scans,
  and creates one item), so the extension posts them **one at a time**, showing a
  "2 of 5" caption beside the spinner, and the toast reads "Added 5 photos to Jazz".
  If one fails part-way the alert says how many made it ("Added 2 of 5 photos…") and
  the form keeps only the ones still outstanding, so tapping Add again retries just
  those instead of duplicating what's already saved. Photos that can't be decoded at
  all are dropped from the selection; the share is only reported unreadable when
  none of them survive.
- Posting is **synchronous**: the form stays on screen showing an "Adding…" spinner
  until the request finishes — with a caption beside it when the wait is a long one,
  "Reading the page…" while the server reads a shared link or "2 of 5" for a queue of
  photos. On success it flashes a brief checkmark toast built
  from the server's response — "Added", "Added to Jazz, Chill", or "Already saved"
  for a duplicate — then dismisses; on failure it presents a blocking error alert
  (a deliberate departure from Apple's `SLComposeServiceViewController`, which
  swooshes away on Post and leaves nowhere to report a failure). The networking
  lives in the container view controller, which outlives the form, so there's
  always a live controller to present the toast and alert on.

```
iOS share sheet ──► ShareExtension compose form ──┬─► POST /api/ingest/link  ──► item created
        (note + list picker)  GET /api/ingest/stacks┘   (a link)                  (filed into list)
                                                    └─► POST /api/ingest/photo ──► item created
                                                        (one per image)           (scanned + filed)
```

## Startup performance

Because the shell loads the live site over the network on every cold launch,
startup care is mostly about keeping that first render light:

- **Self-hosted fonts.** VT323 and Share Tech Mono (woff2 subsets in
  `public/fonts/`) are declared via `@font-face` in `src/styles/main.css` and
  the latin subset is preloaded from `src/app.html`, instead of a
  render-blocking third-party stylesheet. VT323's latin-ext and vietnamese
  subsets load on demand via `unicode-range`.
- **Capped SSR list.** `/` and `/s/:id/:name` render only the first
  `SSR_ITEM_LIMIT` (60) cards into the HTML. On every mount `APP_READY` bumps the
  list and stack versions so `MainPage` refetches the full list from
  `/api/music-items` after hydration — that keeps the document and hydration
  payload small regardless of library size and lets a cached shell catch up
  with changes made while the app was closed. If that refresh fails the list
  shows a notice with a Retry button — "showing the first 60 releases, couldn't
  load the rest" when the displayed items are the capped payload, otherwise
  "couldn't refresh the list".
- **Cached app shell.** `public/sw.js` caches the last-seen HTML and the
  immutable `/_app/immutable/` assets, serving the previous shell instantly and
  refreshing it in the background. It is only registered inside the Capacitor
  native shell (not the open web). WKWebView only runs service workers for
  App-Bound Domains, so `capacitor.config.ts` sets
  `ios.limitsNavigationsToAppBoundDomains: true` and
  `scripts/add-listen-shortcut.rb` writes `WKAppBoundDomains` (the host from
  `server.url` / `OTB_APP_URL`) into the App Info.plist. That restricts
  main-frame navigation to the app host, which is fine: Capacitor's
  `WebViewDelegationHandler` cancels top-level/new-window navigations outside
  `server.url` and opens them in the system browser (all outbound service links
  are `target="_blank"`), and the embedded player iframes are subframes, which
  App-Bound Domains don't restrict.
- **Card-sized artwork.** `domain/artwork.ts` rewrites known CDN artwork URLs
  (Apple Music, Bandcamp, YouTube, Wikimedia, SoundCloud) to 300px thumbnails
  at render time; the 1200px originals stay stored for the release page.
- **Splash screen.** `@capacitor/splash-screen` holds the launch screen
  (`launchShowDuration: 8000`, `launchAutoHide: true`, white background matching
  the generated splash) until the web app mounts and paints its first frame,
  then `src/ui/logic/native-shell.ts` calls `SplashScreen.hide()` — no black
  WebView gap while the page loads. The auto-hide timeout is the fallback for a
  page that never mounts (e.g. first launch offline), so the splash can't hang.

## What lives in the repo vs. what's generated

| Path                              | Source of truth | Committed? |
| --------------------------------- | --------------- | ---------- |
| `capacitor.config.ts`             | hand-authored   | yes        |
| `native/ShareExtension/*.swift`      | hand-authored   | yes        |
| `native/ShareExtension/Info.plist`   | hand-authored   | yes        |
| `native/ShareExtension/Secrets.xcconfig` | you create locally | no (gitignored) |
| `native/Widget/*.swift`, `Info.plist`, `OTBWidget.entitlements` | hand-authored | yes |
| `native/App/OTBLaunchActions.swift` | hand-authored | yes        |
| `native/AppIcon.appiconset/`      | generated from `assets/logo.png` | yes |
| `scripts/add-share-extension.rb`  | hand-authored   | yes        |
| `scripts/add-widget-extension.rb`  | hand-authored   | yes        |
| `scripts/add-listen-shortcut.rb`  | hand-authored   | yes        |
| `scripts/archive-ios.sh`          | hand-authored   | yes        |
| `assets/logo.png`                 | hand-authored (the one brand master) | yes |
| `scripts/generate-brand-assets.sh` | hand-authored  | yes        |
| `public/favicon*`, `public/*-chrome-*`, `apple-touch-icon.png` | generated from `assets/logo.png` | yes |
| `ios/App/` (Xcode project, Pods)  | `bun run cap:add` + the scripts | no (gitignored) |

The whole `ios/` directory is generated, not committed, so it's never stale
relative to the Capacitor version. Regenerate it any time by removing `ios/` and
running `bun run cap:add` followed by `ruby scripts/add-share-extension.rb`,
`ruby scripts/add-widget-extension.rb` and `ruby scripts/add-listen-shortcut.rb`
to re-inject the extension targets and the Listen shortcut.
Because the targets are scripted (not hand-clicked in Xcode), CI can reproduce
the whole build on every PR — see `.github/workflows/ios-build.yml`.

`add-share-extension.rb` also patches two host-app details that Capacitor gets
wrong for our case, so they survive every regenerate:

- **`CFBundleName = "On The Beach"`.** Capacitor sets it to `"App"`. The macOS
  "Login Items & Extensions ▸ Sharing" list titles each provider by its
  `CFBundleName` (not `CFBundleDisplayName`), so without this the app — and its
  Share Extension row — shows as a generic "App". It's also the Catalyst menu-bar
  title.
- **Extension version = the app's.** The extension's `CFBundleVersion` /
  `CFBundleShortVersionString` are mirrored from the App target, or an archive is
  rejected ("The CFBundleVersion of an app extension … must match…").

## Brand assets (icons + favicons from one source)

Every app icon and web favicon derives from a single master, **`assets/logo.png`**
(a transparent square — ideally ≥1024px). `scripts/generate-brand-assets.sh`
(`bun run brand:assets`) regenerates all of them:

- **Web favicons** in `public/` (`favicon.ico`, `-16`/`-32`, `apple-touch-icon`,
  `android-chrome-*`) — kept transparent.
- **iOS + Mac Catalyst app icon and splash** in the generated `ios/` tree, via
  `@capacitor/assets` (logo composited on white, since iOS icons must be opaque).

Two gotchas the script handles: `@capacitor/assets` rewrites the AppIcon
`Contents.json` and drops the Mac Catalyst `mac` idiom on every run (without it,
Catalyst shows a placeholder icon), so the script regenerates the `mac`
renditions and rewrites `Contents.json`. Requires ImageMagick (`magick`).

To rebrand: replace `assets/logo.png` and run `bun run brand:assets` (then
`bun run cap:sync` to copy the web assets into the app).

## Home-screen Widgets

Two small (square) **WidgetKit** tiles, both drawing the **app icon** — the
surfing capybara, the same `native/AppIcon.appiconset` master the Home Screen
uses — on the black playlist well:

- **On The Beach** — the icon. Tapping it opens the app. That's all it does on
  purpose: the app is about enjoying music, not about clearing a queue, so the
  widget is a shortcut and a bit of character rather than a number to drive down.
- **Listen** — the icon over a Windows 98 `LISTEN` button. Tapping it opens the
  app straight into song recognition, which is the one thing worth doing without
  unlocking into the app first: something is playing *now*.

They're the widget siblings of the Share Extension: hand-authored SwiftUI in
`native/Widget/OTBWidget.swift`, injected into the generated Xcode project by
`scripts/add-widget-extension.rb` (extension point
`com.apple.widgetkit-extension`), and compiled in CI by the same `ios-build.yml`
job that builds the app and Share Extension.

- **Data: none.** The widgets make no network requests and need no ingest key,
  session or App Group. Their timeline is a single entry with a `.never` refresh
  policy — there's nothing to reload.
- **The image.** `scripts/add-widget-extension.rb` bundles
  `native/AppIcon.appiconset/AppIcon-512@2x.png` (the app icon master) and
  `assets/logo.png` with the extension — referenced in place, so both stay single
  sources of truth — and the view loads the icon by filename, falling back to the
  logo and then to a text wordmark rather than showing an empty tile. The icon is
  loaded by URL, not `UIImage(named:)`: the `@2x` in the filename is a scale
  suffix that would send `UIImage` looking for an `AppIcon-512`.
- **Two tiles, not one button.** WidgetKit gives a `systemSmall` widget exactly
  one tap target (`widgetURL`); `Link` only splits mediums and larges. And iOS
  reserves a widget's own long-press menu (Edit Widget / Remove Widget) — apps
  cannot add to it. So "start Listen" is its own tile, and the long-press route
  to Listen lives on the app icon (next section).
- **Families.** Home Screen `systemSmall` only. The Lock Screen accessory
  families are rendered monochrome by the system, which reduces the icon to an
  unreadable silhouette.
- **Styling.** Like the Share Extension, the widgets can't reach the web app's
  stylesheet, so the Windows 98 / Winamp look (black playlist well, electric-blue
  accent, chrome-grey bevelled button, Courier/Verdana type) is mirrored in the
  file's `OTBTheme`.
- **Mac Catalyst + sandbox.** `SUPPORTS_MACCATALYST` is enabled and
  `native/Widget/OTBWidget.entitlements` declares the App Sandbox (macOS always
  sandboxes an app extension). Unlike the Share Extension it grants no
  `com.apple.security.network.client` — the widgets never make a request. It's
  wired via `CODE_SIGN_ENTITLEMENTS[sdk=macosx*]` so iOS device signing is
  untouched.

To add one to your home screen: long-press the home screen ▸ **+** ▸ search **On
The Beach** ▸ pick **On The Beach** (opens the app) or **Listen** (starts
recognising).

## Listen from the home screen

The **Listen** feature — record ~15s, name the release, file it — is reachable
without opening the app first, in two ways:

- **Long-press the app icon ▸ Listen.** A static Home Screen quick action
  (`UIApplicationShortcutItems`). This is where a long press can offer it: iOS
  gives apps no way to add entries to a *widget's* long-press menu.
- **The Listen widget.** Its tile opens `onthebeach://listen`.

Both land in `native/App/OTBLaunchActions.swift`, which is compiled into the App
target (not an extension) by `scripts/add-listen-shortcut.rb`. The shell is a
`WKWebView` pointed at the live site, so nothing native can press a button in the
page; instead the handler loads `<server.url>/?action=listen`, and the web app
reads that on mount (`src/ui/logic/launch-action.ts` →
`MainPage.svelte`) and starts the recogniser. The param is dropped from the
address bar by the list's URL sync, so a reload doesn't fire it twice.

- **Hooks, not edits.** The handler is an `extension AppDelegate` implementing
  `willFinishLaunchingWithOptions` (to observe Capacitor's `.capacitorOpenURL`
  notification before the launch URL arrives) and `performActionFor` (the quick
  action). Capacitor's generated `AppDelegate.swift` implements neither, so
  nothing has to be patched inside a file `cap add` rewrites. If a future
  Capacitor template adds them, this fails to compile — loudly, in CI — rather
  than silently doing nothing.
- **Cold launch.** A shortcut is delivered before the bridge view controller has
  loaded its web view, so the action is held and retried for ~5s, then dropped
  rather than firing at some unrelated later moment.
- **Purpose strings.** `scripts/add-listen-shortcut.rb` also writes
  `NSMicrophoneUsageDescription` and `NSCameraUsageDescription` into the app's
  Info.plist. Capacitor auto-grants the WebKit-level capture permission, but
  without the purpose string iOS terminates the app the first time the page asks
  for audio (Listen) or the camera is opened (the cover scan's "Take Photo") —
  so neither can work inside the native shell without them.
- **Mac Catalyst.** The quick-action hook is compiled out (`#if
  !targetEnvironment(macCatalyst)`) — a Mac has no Home Screen. The widget's deep
  link works there as it does on iOS.

## Prerequisites (mac only)

- macOS with **Xcode** and command line tools.
- **CocoaPods** (`sudo gem install cocoapods` or `brew install cocoapods`).
- An **Apple Developer account** for signing (a free personal team works for
  installing on your own device; a paid account is needed for TestFlight/App
  Store).
- `bun install` already run in the repo.

## One-time setup

### 1. Generate the Capacitor iOS project

```bash
bun install
bun run build        # produces build/client — cap sync needs webDir to exist
bun run cap:add      # cap add ios — creates ios/App/ (gitignored)
ruby scripts/add-share-extension.rb   # inject the Share Extension target (§2)
ruby scripts/add-widget-extension.rb  # inject the Widget target (after §2)
ruby scripts/add-listen-shortcut.rb   # Listen deep link + quick action (after §2)
bun run brand:assets # capybara app icon + splash into ios/ (needs ImageMagick)
bun run cap:open     # cap open ios — opens ios/App/App.xcworkspace in Xcode
```

> `scripts/add-share-extension.rb` needs the `xcodeproj` gem
> (`gem install xcodeproj`). CocoaPods depends on it, so it's already present on
> a machine set up to build this project — but usually under CocoaPods' own Ruby;
> installing it into the Ruby you'll run the script with is the reliable path.
> The same script runs in CI (`.github/workflows/ios-build.yml`).

> Use `bun run cap:add` / `bunx cap add ios`, **not** `npx cap add ios`. This
> project installs the Capacitor CLI with Bun, so `npx` can't find the `cap`
> binary — it tries to fetch an unrelated npm package named `cap` and fails with
> "could not determine executable to run".

> `cap sync` (and the sync `cap add` runs at the end) copies `webDir`
> (`build/client`) into the app, so that directory must exist first — otherwise
> you get `sync could not run--missing build/client directory`. Because
> `server.url` points the shell at the live site, the copied contents are never
> served, so `bun run build` output — or even a placeholder `build/client/`
> containing a single `index.html` — satisfies it.

> **Full Xcode is required, not just the Command Line Tools.** `cap sync` finishes
> with an `xcodebuild … clean` step; with only the CLT installed it fails with
> `tool 'xcodebuild' requires Xcode`. `pod install` itself works under the CLT, so
> if you only need the pods you can run `cd ios/App && pod install` directly and
> skip the failing clean step. Point `xcode-select` at real Xcode once installed:
> `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`.

### 2. Add the Share Extension target

`scripts/add-share-extension.rb` injects the `ShareExtension` app-extension
target into the generated `ios/App/App.xcodeproj` — the scripted equivalent of
adding it by hand in Xcode. Run it after `cap:add` (step 1 already does):

```bash
ruby scripts/add-share-extension.rb
```

It references `native/ShareExtension/ShareViewController.swift` and `Info.plist`
**in place** (git stays the source of truth — nothing is copied into `ios/`),
sets the target's Info.plist path and bundle id
(`es.ricojam.onthebeach.ShareExtension`), wires the `Secrets.xcconfig` base
configuration, and adds the "Embed App Extensions" phase so building the `App`
scheme also builds the extension. It's idempotent, so re-running it (e.g. after
regenerating `ios/`) is safe.

Notes on what the script encodes, in case you ever do it manually instead:

- The provided `Info.plist` has no `NSExtensionMainStoryboard` key (it uses
  `NSExtensionPrincipalClass`), so no storyboard is needed.
- The **iOS Deployment Target is 26.0** for the whole app. Capacitor generates
  the App target at 13.0; the script raises the App target, the project, and the
  extension to 26.0 so there's one floor across the app (this is a single-user
  app that runs the current iOS). It also comfortably clears the iOS 14 `UTType`
  API that `ShareViewController.swift` uses.
- **Mac Catalyst** is enabled on both the App and extension targets (the
  extension only reaches the macOS share menu if both build for Catalyst).

> This is what the CI check builds — a broken `ShareViewController.swift` or
> Capacitor/Info.plist change fails the PR instead of only surfacing here.

### 3. Wire up the ingest API key

```bash
cp native/ShareExtension/Secrets.example.xcconfig native/ShareExtension/Secrets.xcconfig
# edit Secrets.xcconfig, set OTB_INGEST_API_KEY to match the server's INGEST_API_KEY
```

The script in step 2 already wires this file as the **ShareExtension** target's
configuration file for both Debug and Release, so you don't need to touch Xcode's
Configurations pane. Just create `Secrets.xcconfig` **before** running the script
(if you add it afterwards, re-run the script). The key flows into the extension's
`Info.plist` through the `$(OTB_INGEST_API_KEY)` substitution and is read at
runtime by `ShareViewController`.

`OTBBaseURL` is already set to the production origin in `Info.plist`; change it
there if you deploy elsewhere.

### 4. Signing

Select each target (App and ShareExtension) ▸ **Signing & Capabilities** ▸ pick
your team. The extension's bundle id must be a child of the app's, e.g.
`es.ricojam.onthebeach` and `es.ricojam.onthebeach.ShareExtension` — Xcode
suggests this automatically.

### 5. Build & run

Plug in an iPhone (share-sheet testing is best on a device), select the **App**
scheme, and run. To use the extension: open Safari, tap **Share**, and pick
**On The Beach**. You should see the compose form — type a note if you like, tap
**List** to file it into a list (search for an existing one, or type a name and
press Return to create it), then tap **Add** — either the one on the compose form
or the one in the list picker's top right.

### 6. Enable macOS (Mac Catalyst)

Mac Catalyst runs the **same** `App` and `ShareExtension` targets as a native Mac
app, so the compose form and ingest logic are shared with iOS — there is no
separate macOS code to write or keep in sync.

`scripts/add-share-extension.rb` already enables Mac Catalyst
(`SUPPORTS_MACCATALYST`) on **both** the App and ShareExtension targets — the
extension only reaches the macOS share menu if both build for Catalyst. Xcode
derives the macOS deployment target from the iOS floor (26.0) automatically, so
there's nothing to toggle in the IDE. That leaves only:

1. **Signing & Capabilities** for each target: pick the same team you used for
   iOS. The extension's bundle id stays a child of the app's
   (`es.ricojam.onthebeach.ShareExtension`); a free personal team is fine for
   running locally on your own Mac.
2. Choose the **My Mac (Mac Catalyst)** run destination and **Run**. The shell
   opens as a Mac window showing the live site.

**Using it on macOS:** in Safari (or Finder, Notes, most apps) use the **Share**
button/menu and pick **On The Beach**. If it isn't listed, enable it under
**System Settings ▸ General ▸ Login Items & Extensions ▸ Sharing** (older macOS:
**System Settings ▸ Privacy & Security ▸ Extensions ▸ Sharing**) and tick **On
The Beach**. The compose form, note field, and List picker all work the same as
on iOS.

## TestFlight (internal testing)

`bun run ios:archive` archives the app (plus Share Extension and Widget — the
scheme builds all three) for distribution; `bun run ios:archive -- --upload`
pushes the archive to App Store Connect as a **TestFlight** build. The upload
uses the `release-testing` distribution method, which is TestFlight-only — the
build can never be submitted to the App Store, matching how this app is
distributed: to you, via **internal testing**, which needs no Beta App Review.

### One-time setup

1. **A paid Apple Developer Program membership** on the build team
   (`W2BS7F6CHM` — the one `scripts/lib/native-build-common.sh` signs with).
   Free personal teams — enough for `bun run ios` onto your own phone — cannot
   use TestFlight at all.
2. **Create the app in App Store Connect**: Apps ▸ **+** ▸ New App ▸ iOS ▸
   bundle id `es.ricojam.onthebeach`, a name, and a SKU. Don't register the
   extension bundle IDs by hand — `-allowProvisioningUpdates` on the archive
   creates the App IDs and App Store profiles for the app and both extensions.
3. **An Apple Distribution certificate** (only if the archive complains about
   signing): Xcode ▸ Settings ▸ Accounts ▸ your team ▸ Manage Certificates ▸
   **+** ▸ Apple Distribution.
4. **Xcode signed in** to that Apple ID (Settings ▸ Accounts). The
   distribution export mints the App Store provisioning profiles for the app
   and both extensions — and, first run only, the iOS Distribution
   certificate — through that session; without it the export fails with
   "No Accounts".

### Upload and install

```bash
bun run ios:archive -- --upload
```

The script archives, then exports a signed `.ipa` (the upload is separate:
Xcode 27 removed direct upload from `xcodebuild -exportArchive`, so the
`.ipa` goes up via `altool`). The version is stamped from the latest deploy
tag (`v1.0.N`, with `package.json` as the fallback for untagged checkouts) and
the build number from the git commit count (the generated project pins both
at 1.0/1, and Capacitor never copies the real version across). After ~10–15
minutes of App Store Connect processing the build appears under TestFlight.
Add yourself to the **Internal Testing** group (App Store Connect users with
access — the Account Holder already qualifies), accept the email invite once,
and install via the TestFlight app like any tester.

**Uploading** needs App Store Connect credentials of one of these shapes,
because Xcode's GUI session no longer covers CLI uploads:

```bash
# an app-specific password (appleid.apple.com ▸ Sign-In and Security ▸
# App-Specific Passwords):
OTB_APPLE_ID='you@example.com' OTB_APP_SPECIFIC_PASSWORD='xxxx-xxxx-xxxx-xxxx' \
  bun run ios:archive -- --upload

# or an App Store Connect API team key (Users and Access ▸ Integrations; the
# AuthKey_<KEY>.p8 goes in ./private_keys, ~/private_keys or ~/.appstoreconnect):
OTB_API_KEY='ABCDE12345' OTB_API_ISSUER='69a6de…' bun run ios:archive -- --upload
```

With neither set, the script stops after exporting and prints the `.ipa` path —
dragging it onto Apple's free **Transporter** Mac app and clicking Deliver is
the credential-free route.

**Re-uploading from the same commit:** TestFlight rejects a version+build pair
it already has, so pass a higher one — `OTB_BUILD_NUMBER=101 bun run
ios:archive -- --upload`. A new commit needs nothing: the count moves by
itself.

> Why upload from CI now? The archive is fully reproducible, and CI's manual
> signing keeps every credential narrow: the App Store Connect API key it
> holds can be revoked in one click and can't mint distribution certificates,
> and the imported signing material (the `.p12` and profiles) only ever signs
> this one app. See the next section for the automated route; the one command
> above still works on the build Mac.

### Automated uploads from CI

`.github/workflows/ios-testflight.yml` archives and uploads to TestFlight on
**every merge to `main` that changes the app** — the same path filter
`ios-build.yml` uses to decide when to compile (plus the archive script and the
workflow itself), so a web-only merge doesn't spend 10x-priced macOS minutes
producing a byte-identical shell. It runs the same `bun run ios:archive --
--upload`; the build number is the git commit count, so each merge is a fresh
version+build pair with no coordination.

Signing differs from the local run in two ways. **Archiving** uses an App
Store Connect API key passed to `xcodebuild` itself
(`-authenticationKeyPath/-ID/-IssuerID`) instead of the Xcode account session a
runner doesn't have — the key only needs the **App Manager** role for this.
**Exporting** is *manual* signing: the workflow imports a classic Apple
Distribution certificate and the three App Store profiles from secrets and
re-signs with those, so no credential in CI can reach cloud-managed
distribution certificates — which is exactly what would otherwise force the
API key to the Admin role. Locally, with the env vars unset, nothing changes —
the session route still works.

One-time setup (GitHub ▸ Settings ▸ Secrets and variables ▸ Actions):

1. Create an **App Store Connect API key** (Users and Access ▸ Integrations ▸
   Team Keys, **App Manager** role) and set:
   ```bash
   gh secret set OTB_API_KEY --body '<Key ID>'
   gh secret set OTB_API_ISSUER --body '<Issuer ID>'
   base64 -i AuthKey_<KeyID>.p8 | gh secret set OTB_API_KEY_P8_B64
   gh secret set OTB_INGEST_API_KEY --body '<the server's INGEST_API_KEY>'
   ```
   The ingest key is a secret because a CI-built TestFlight app must embed the
   *real* key or shares won't post — unlike the PR compile check, which
   deliberately uses a dummy.
2. Create a **classic distribution certificate** (the one Xcode's cloud signing
   uses keeps its private key at Apple, so it can't be exported): Xcode ▸
   Settings ▸ Accounts ▸ the team ▸ Manage Certificates ▸ **+ ▸ Apple
   Distribution**. Then Keychain Access ▸ login ▸ My Certificates ▸
   *Apple Distribution: …* ▸ Export as `.p12` with a passphrase, and:
   ```bash
   base64 -i AppleDistribution.p12 | gh secret set OTB_DISTRIBUTION_P12_B64
   gh secret set OTB_DISTRIBUTION_P12_PASSWORD --body '<the passphrase>'
   ```
3. Create an **App Store distribution profile per bundle ID** pinned to that
   certificate — Certificates, Identifiers & Profiles ▸ Profiles ▸ + ▸ App
   Store — for `es.ricojam.onthebeach`, `es.ricojam.onthebeach.ShareExtension`
   and `es.ricojam.onthebeach.OTBWidget`, download all three, and:
   ```bash
   zip -j profiles.zip *.mobileprovision
   base64 -i profiles.zip | gh secret set OTB_DIST_PROFILES_ZIP_B64
   ```

The certificate expires after a year: re-export (or recreate) it, refresh the
profiles against the new certificate, and update the three secrets. The lapse
fails late, not at import — `security import` accepts an expired certificate
happily — so the symptom is `xcodebuild -exportArchive` dying with a
codesigning error ("No signing certificate 'Apple Distribution' found" or
similar) once the expiry passes.

Re-running a successful run of the same commit is rejected by TestFlight (same
version+build pair); use the workflow's **Run workflow** button with a higher
build number instead. The workflow can also be dispatched by hand on any branch
to test the pipeline before it lands on `main`.

## Updating after web changes

There's nothing to rebuild for web-app changes — the shell loads the live site.
Rebuild/redeploy the app only when you change native code
(`native/ShareExtension/`), the Capacitor version, or `capacitor.config.ts` (run
`bun run cap:sync` after config changes).

## Security note

The ingest key is embedded in the app binary (same trade-off as the Shortcut,
which stores it in the Shortcut definition). That's acceptable for a personal /
single-user deployment. If you ever distribute the app more widely, move to a
per-device token or an OAuth-style flow instead of a shared static key, and
consider rotating `INGEST_API_KEY`.

## Troubleshooting

- **Extension doesn't appear in the share sheet** — make sure you shared a web
  URL, text, or an image (the activation rule in `Info.plist` targets web URLs,
  text, and images). Reboot the device once after first install; iOS caches
  extension registrations.
- **"Missing ingest API key in build config."** — `Secrets.xcconfig` isn't wired
  as the target's configuration file, or `OTB_INGEST_API_KEY` is empty.
- **401 Unauthorized** — the key in `Secrets.xcconfig` doesn't match the
  server's `INGEST_API_KEY`, or ingest is disabled (`INGEST_ENABLED=false`).
- **Add failed (4xx/5xx)** — the alert explains the known statuses in plain
  English (401 key mismatch, 413 too large, 503 ingest off, 5xx server error)
  and otherwise shows the API's JSON `error` field with the status code. Raw
  HTML error pages are never shown, so check the server logs for
  `POST /api/ingest/link` (a shared link) or `POST /api/ingest/photo` (a shared
  image) when the message is just a status.
- **"That photo was too big to send…"** — a 413. The extension compresses down a
  quality/size ladder before posting, so this means even the smallest encode
  exceeded the server's request body limit; share a smaller image, or raise
  `BODY_SIZE_LIMIT` in the server's environment.
- **"Couldn't read that photo…"** — the shared image couldn't be decoded or
  compressed at all, so there was nothing to post. The form says so with Add
  disabled rather than showing an empty preview. With several photos shared it
  only appears when *none* of them could be read.
- **"Added 2 of 5 photos…"** — a multi-photo share stopped part-way. The first
  two are saved; the rest are still on the form (with the note, lists, and
  reminder intact), so Add retries only those.
- **Extension missing when several photos are selected** — the selection is
  larger than `NSExtensionActivationSupportsImageWithMaxCount` (10). iOS drops
  the extension from the sheet rather than truncating; share fewer at a time, or
  raise the count in `native/ShareExtension/Info.plist` (each photo is its own
  upload + vision scan, so a big share is a long queue).
- **"ios platform already exists"** on `cap add` — a leftover `ios/` directory
  is present. It's fully generated and gitignored, so just `rm -rf ios` and run
  `bun run cap:add` again. (The hand-authored sources live in `native/`, not
  `ios/`, so removing `ios/` is always safe.)
- **(macOS) Extension not in the Mac share menu** — run the app once so macOS
  registers the extension, then enable it under **System Settings ▸ General ▸
  Login Items & Extensions ▸ Sharing**. If it still doesn't show, log out and
  back in (or `killall Finder`); macOS caches extension registrations like iOS
  does.
- **(macOS) Compose form looks or behaves oddly under Mac Catalyst** — the
  extension is a plain `UIViewController` (a `UINavigationController` hosting a note
  field and a List table), all standard UIKit that Mac Catalyst renders reliably.
  Still, treat macOS as "test on a real Mac" rather than guaranteed-identical to
  iOS. Because posting is synchronous, the form stays up until the request finishes
  and reports failures inline, so a wedged share hasn't silently posted — retry it.
  A fully native AppKit share extension would be marginally more Mac-idiomatic at
  the cost of a second, duplicated codebase; that trade-off wasn't worth it for a
  single-user deployment.
- **(macOS) Pods fail to build for Mac Catalyst** — set the **Pods** project's
  *Supported Destinations* (or its macOS deployment target) to include Mac
  Catalyst, then rebuild. Capacitor's WKWebView pod supports Catalyst; this only
  bites if a pod's own deployment settings exclude the Mac destination.
- **`Gem::FilePermissionError … /Library/Ruby/Gems/2.6.0` on `cap add`/`cap sync`**
  — before installing pods, Capacitor's `checkBundler` runs `bundle` and, if it
  returns a non-zero status (which the stock system Ruby's bundler does), tries
  `gem install bundler` into the read-only system gem dir and aborts. This is
  unrelated to Xcode and happens on a Mac with only the system Ruby. Fix it by
  giving Ruby a writable gem location — the simplest is a Homebrew Ruby
  (`brew install ruby` and put it ahead of `/usr/bin` on `PATH`) or a version
  manager (rbenv/rvm). CocoaPods installed via `brew install cocoapods` provides
  a working `pod`, so once the bundler check passes the actual install uses it
  (there is no `Gemfile` in this repo, so Capacitor calls plain `pod`, not
  `bundle exec pod`). As a one-off, you can also just run `cd ios/App && pod
  install` directly, which skips the bundler pre-flight entirely.
