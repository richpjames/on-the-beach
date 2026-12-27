---
name: native-ios
description: Change the native iOS/macOS Capacitor shell, Share Extension, widgets, shortcuts, or brand assets — editing hand-authored sources rather than the generated Xcode project.
---

# Native iOS / macOS changes

## Source of truth

- **`ios/` is generated and gitignored.** Never edit `ios/App/` expecting it to persist.
- Hand-authored native code lives in `native/`: `native/ShareExtension/`, `native/Widget/`, `native/App/OTBLaunchActions.swift`, `native/AppIcon.appiconset/`.
- Xcode project wiring lives in `capacitor.config.ts` and the Ruby injection scripts: `scripts/add-share-extension.rb`, `scripts/add-widget-extension.rb`, `scripts/add-listen-shortcut.rb`. Change those scripts, not Xcode by hand.
- Build/regeneration helpers are in `scripts/lib/native-build-common.sh`, `scripts/build-ios.sh`, `scripts/build-mac.sh`, `scripts/archive-ios.sh`.

## Regenerate and build

- Regenerate from scratch: remove `ios/`, run `bun run cap:add`, then `ruby scripts/add-share-extension.rb`, `ruby scripts/add-widget-extension.rb`, `ruby scripts/add-listen-shortcut.rb` (or use the native build scripts, which call `native_regenerate`).
- `.github/workflows/ios-build.yml` compiles app + extensions on macOS from scratch for PRs touching `native/**`, `capacitor.config.ts`, `scripts/add-*.rb`, the workflow, `package.json`, or `bun.lock`. That job is the real check — don't claim native edits are verified from Linux alone.
- `bun run ios` builds and installs on a connected iPhone; `bun run mac` builds the Mac Catalyst app. Use `bun`, not node/npm.

## Rules and gotchas

- `native/ShareExtension/Secrets.xcconfig` is local-only and gitignored; commit only `Secrets.example.xcconfig`. Never commit keys, `.p8` files, or `private_keys/`.
- Share Extension and Info.plist are shared **byte-for-byte** between iOS and macOS (Mac Catalyst). Keep Swift compatible with both; don't add Mac-only APIs.
- `add-share-extension.rb` patches `CFBundleName = "On The Beach"` and mirrors the extension version from the App target — don't remove those patches.
- Widgets have no network, no ingest key, no App Group, and single-entry `.never` timelines. `systemSmall` has one tap target (the Listen tile is separate); they cannot use the web stylesheet, so mirror the Win98/Winamp palette in `OTBTheme`.
- The Share Extension and widgets mirror the retro palette too; follow the design-system rules in `ui-change`.
- Brand icons: edit only `assets/logo.png`, then run `bun run brand:assets`. Generated `native/AppIcon.appiconset/*.png` and `public/*` are tracked. The script restores the Mac Catalyst `mac` idiom that `@capacitor/assets` drops; `bun run cap:sync` copies web assets.
- Share Extension talks directly to the server: `POST /api/ingest/link` / `/api/ingest/photo` with a Bearer token, carries the captured `pageTitle`, and handles `409 ambiguous_link` by re-posting with `selectedCandidateIds`. Keep that contract in step with `server/routes/ingest.ts`.
