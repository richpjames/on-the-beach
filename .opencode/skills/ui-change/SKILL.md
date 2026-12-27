---
name: ui-change
description: Change frontend UI, styles, Svelte components, or client-side flows while keeping the retro design system, state machines, and visual baselines intact.
---

# Changing the UI

## Design system

- Read `docs/design-system.md` and use the tokens in `src/styles/design-system.css`. Never hard-code a new colour when a token exists.
- Follow the five-colour system: `--sea`, `--foam`, `--signal`, `--sun`, `--deep`. **No green** — "Done" is neutral/dimmed.
- Only use the allowed text/background pairings in the design-system table; check contrast if adding a pairing. Never set cyan or amber text on foam.
- Retro chrome (Encarta / Windows 97 / Discworld): zero border radius, hard 1–3px offset shadows and bevels, square borders. No generic SaaS styling or soft shadows.
- `src/styles/main.css` legacy chrome is separate; only migrate a surface deliberately, mapping tokens per the design-system doc.
- Mirror the same Win98 / Winamp palette in native Swift UI (`OTBTheme`); widgets and the Share Extension cannot use the web stylesheet.

## State and structure

- Any flow needing more than one bit of state goes in an XState machine under `src/ui/state/` — explicit state names, named events, side effects in `invoke` / `entry` / `exit`. Never duplicate machine state into component `$state`.
- Bind actors with `useMachine` (`src/lib/use-machine.svelte.ts`); it renders the initial snapshot during SSR and starts the actor only on the client.
- Framework-free view-model helpers belong in `src/ui/logic/` (imports only `domain/` and itself).
- Client code in `src/lib/**` and `src/ui/**` must not import `server/`; go through `src/services/api-client.ts`.
- Components render from `snapshot.context` and persist through the existing API/machine patterns; drag reorder is the one deliberate sortablejs exception.

## Screens and baselines

- Always check smaller screens (mobile 390px / Pixel 7, tablet). Keep controls reachable and avoid horizontal overflow.
- After any visual change run `bun run test:visual` and inspect `playwright-report/`.
- Regenerate baselines only on **Linux** with `bun run test:visual:update`, review the diffs, and commit the PNGs in `tests/visual/ui.spec.ts-snapshots/`. Never update baselines on macOS/Windows — pixel differences fail CI.
- Don't remove the stable-render CSS in `tests/visual/ui.spec.ts` (hides version and "spotted" date).

## Verify

- Use `bun` (never node/npm): `bun run lint`, `bun run typecheck`, `bun run test:unit`.
- For an end-to-end look at a change, use the `verify` skill.
