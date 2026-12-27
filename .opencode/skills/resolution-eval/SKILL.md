---
name: resolution-eval
description: Run the stage-2 release resolution eval (eval/resolution) to compare resolver strategies or replay vision output.
---

# Release resolution eval

`eval/resolution/` scores the resolver: given `{artist, title}`, does it return the right MusicBrainz release-group / Discogs master, or abstain? It measures resolver/model behaviour, not code paths.

## Commands

Ask which config, strategies and limit the user wants if not specified, then run:

```bash
# Resolver ceiling from verified fixture artist/title
bun run eval:resolution -- --config ground-truth --strategy R4

# Replay a vision-eval result without re-spending vision API calls
bun run eval:resolution -- --config e2e --strategy R4 \
  --vision-results vision-eval/results/eval-results-<model>-<timestamp>.json \
  --vision-strategy A
```

- `--strategy R1,R2,…` — always pass an explicit list and exclude `R6` (omitting `--strategy` runs all strategies, including the broken `R6`). Also `--limit N`, `--config ground-truth|e2e` (default ground-truth), `--vision-results <path>` required for `e2e`, `--vision-strategy A` (default: first strategy in the file), `--no-cache`.
- Strategies are resolver configurations, not separate implementations: R1/R2 MusicBrainz, R3 Discogs, R4 both (production candidate), R5 strict abstention, R6 LLM adjudication.

## Rules and gotchas

- The harness zeroes the catalogue request-gap env vars (`OTB_MB_MIN_REQUEST_GAP_MS`, `OTB_DISCOGS_MIN_REQUEST_GAP_MS`) and paces itself: 1.5s MusicBrainz, 1.1s other hosts. Don't raise concurrency, remove pacing, or bypass the fetch wrapper.
- Successful responses are cached in `eval/resolution/results/search-cache.json` (gitignored); 503/429 are retried with backoff and never cached. Use `--no-cache` for a clean network run. A throttled request recorded as absence silently deflates the score.
- Scoring is work-level: `releaseGroupIds` for MusicBrainz, `masterIds` for Discogs, falling back to `releaseIds` when no master. `expected.<db>.resolvable: false` means correct abstention.
- Report the four outcomes separately: `hit`, `false-id`, `miss`, `correct-abstain`. Print resolution rate (`hit / resolvable`) and false-ID rate (`false-id / total`) per database and combined. Read per-database columns over "Either"; report `falseIdAlongsideHit` ("found, but poisoned") separately.
- If any request never completed, the run prints an incomplete-request warning — treat it as an invalid result, not a score.
- Never quote the vision eval's exact-string score as "the eval result" — the resolution eval is the product metric.
- Results land in `eval/resolution/results/resolution-<config>-<timestamp>.json` and **are committed** (small evidence); the search cache is not. E2E results stamp the replayed vision file/model/strategy under `vision`.
- Do not edit `eval/fixtures/manifest.json` to make a run score better.
- R6 does not run yet: `runStrategyR6` feeds single best candidates where the prompt expects five, and its record shape doesn't match `summarise` — it throws before writing a result. Don't present R6 output; fix candidate fetching/record shape first if asked. R6 additionally needs `MISTRAL_API_KEY`.
