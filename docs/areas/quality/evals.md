# Evaluation Harnesses

Two harnesses measure the cover-scan pipeline, one per stage:

```
photo ──[vision-eval/]──> {artist, title} ──[eval/resolution/]──> MusicBrainz + Discogs ids | abstain
```

They share one fixture set. Both measure model and provider behaviour, not code paths, so they sit beside the unit tests rather than inside them. Neither runs in CI — they cost API calls and are slow, and are read by a human deciding on a change.

## Shared fixtures

- `eval/fixtures/manifest.json` holds 99 cases; images live in `eval/fixtures/images/`.
- `artist` and `title` are ground truth **as the sleeve reads**, not as the databases normalise them. The divergence is deliberate: five fixtures name an artist Discogs disambiguates differently, and reconciling the two is the resolver's job, not the fixture's.
- `expected.mb` and `expected.discogs` hold verified identifiers, stamped from exploratory lookups and checked against the sleeve photographs.
- `expected.<db>.resolvable: false` means the record is verifiably **absent** from that database, and returning nothing is then the correct answer. Two fixtures are absent from both.
- Scoring keys are work-level: `releaseGroupIds` for MusicBrainz, `masterIds` for Discogs, falling back to `releaseIds` when there is no master. Discogs returns no master for 17 of the 97 identified fixtures, so the fallback is load-bearing — a null check on the group alone silently discards a fifth of the set.
- Coverage of the set: MusicBrainz holds 55, Discogs holds 97, and Discogs is a strict superset. A MusicBrainz-only resolver therefore has a hard ceiling of ~55% however good its query cascade is.
- `eval/seed-from-db.ts`, `eval/merge-reviewed.ts` and `eval/reverse-image-search.ts` are how fixtures and candidate corrections were produced. They are not part of either scored run.

## Vision eval — stage 1

`vision-eval/` scores `{artist, title}` extraction against the sleeve text.

- `vision-eval/index.ts` is the runner, `api.ts` the provider clients, `strategies.ts` the prompts, `score.ts` the comparison.
- **Strategies A–E:** A baseline, B OCR-first, C structured JSON, D chain of thought, E OCR + JSON combined. Prose strategies are parsed back out of a mandated `Artist: … | Title: …` line; JSON strategies out of the object.
- **Scoring** is normalised exact string equality: 2 points for artist and title, 1 for one of them, 0 for neither. Case, punctuation and spacing are ignored; spelling is not.
- **Providers:** `mistral` (default), `qwen` / `qwen-cn` (DashScope), `openrouter`, `zai`, or any other OpenAI-compatible endpoint via `--base-url`. Mistral reads `MISTRAL_API_KEY`; every other provider reads `EVAL_API_KEY`.
- The `zai` preset speaks the **Anthropic** protocol, not OpenAI's: the coding-plan entitlement only applies on Z.AI's Anthropic gateway, and the OpenAI-compatible endpoint answers the same key with "insufficient balance". Thinking is disabled per call, or each of the ~100 photos pays for a chain-of-thought preamble. `api.ts` also notes that the three providers disagree about the image payload shape (Mistral takes a bare `imageUrl`, OpenAI nests `image_url: { url }`, Anthropic wants a base64 source block) and that the wrong shape returns a 422 naming the _content_ field.
- **Results** are written to `vision-eval/results/eval-results-<model>-<timestamp>.json`, timestamped so repeat runs accumulate. The older summary files without a timestamp predate that.

### Guardrails

Each of these covers a failure that previously produced a confident wrong number:

- **Pre-flight.** One real call before the loop. A retired model or bad key used to fail identically on all cases and still print a plausible score table.
- **Error-rate warning.** A throttled run scores failed cases as 0, which is indistinguishable from a bad model: Mistral Large 3 scored 36 out of 202 points while throttled and 83 on a clean re-run of the same fixture set. Re-run with a longer `--delay` before comparing.
- **Pin date-coded model ids, never `-latest`.** Retired snapshots are silently redirected: `mistral-small-2506` now serves `mistral-small-latest`, which caused a 21-point regression that went unnoticed because it returns 200 rather than an error. `pixtral-large-latest` and `pixtral-12b` are retired outright and return HTTP 400 — that retirement is why this directory is no longer called `pixtral-eval`.

### Measured (strategy A)

| Model                         | Fixtures | Exact | Partial | None | Points  |
| ----------------------------- | -------- | ----- | ------- | ---- | ------- |
| `glm-5.3-flash`               | 99       | 52    | 34      | 13   | 138/198 |
| `qwen3-vl-235b-a22b-instruct` | 99       | 52    | 28      | 19   | 132/198 |
| `mistral-medium-2604`         | 101      | 46    | 29      | 26   | 121/202 |
| `mistral-large-2512`          | 101      | 28    | 27      | 46   | 83/202  |
| `ministral-14b-2512`          | 101      | 27    | 29      | 45   | 83/202  |
| `mistral-small-2506`          | 101      | 26    | 24      | 51   | 76/202  |

The two 99-fixture runs are the current set; the others predate the ground-truth correction pass, which shrank the manifest from 101 cases to 99, so treat them as close but not strictly like-for-like.

GLM and Qwen tie on exact matches. They differ in what they get wrong: Qwen has 19 hard misses to GLM's 13, but its errors skew towards unhelpful-but-harmless readings instead of confident wrong ones. That distinction decides the end-to-end result below.

### Running it

There is no `package.json` script; invoke the runner directly:

```
MISTRAL_API_KEY=… bun run vision-eval/index.ts --strategy A --model mistral-medium-2604
EVAL_API_KEY=…   bun run vision-eval/index.ts --provider qwen --model qwen3-vl-235b-a22b-instruct
```

Flags: `--strategy A,B` (default all), `--limit N`, `--model`, `--provider`, `--base-url`, `--delay MS` (default 500).

## Resolution eval — stage 2

`eval/resolution/` scores the resolver: given `{artist, title}`, does it return the right MusicBrainz release-group / Discogs master, or abstain?

- `run.ts` is the harness, `strategies.ts` the configurations, `score.ts` the outcomes, `r6.ts` + `r6-prompt.md` the LLM adjudication strategy.
- **A strategy is a resolver configuration, not a second implementation.** R1 MusicBrainz quoted only, R2 MusicBrainz cascade, R3 Discogs cascade, R4 both databases (candidate production behaviour), R5 both with strict abstention, R6 LLM adjudication of five candidates per provider. Running them side by side attributes the score to a decision — which database, how loose the cascade, how high the abstention bar — rather than to a monolith.
- **Two input configs.** `--config ground-truth` feeds the manifest's verified artist/title, which removes vision error and shows the resolver's ceiling. `--config e2e --vision-results <path>` replays a model's output from a `vision-eval/results/*.json` file, so a resolver change is measurable **without re-spending vision API calls**. The gap between the two is the loss attributable to vision.
- Every e2e result file records the vision file, model and strategy it replayed (`vision` in the JSON). Without that stamp, three September runs had to be re-attributed afterwards by diffing their inputs against every candidate file.
- **Four outcomes, deliberately asymmetric:** `hit`, `false-id`, `miss`, `correct-abstain`. A false id is written into `music_items` and poisons artwork, artist-watch baselines and release alerts downstream; a miss leaves a row that can be retried; abstaining on a record the database does not hold is correct. Blending these into one accuracy number hides the only trade-off that matters, so the report prints resolution rate (`hit / resolvable`) and false-ID rate (`false-id / total`) separately, per database and combined.
- **The combined row is a coverage outcome, not a verdict.** A hit anywhere is a hit, and it takes priority: a wrong MusicBrainz id alongside a correct Discogs one scores `hit` on "Either", not `false-id`. Read the per-database columns when judging a resolver, and "Either" only when asking whether the record was found at all.
- **A masked false id is still reported.** Those cases are counted separately as `falseIdAlongsideHit` and the report prints them under the table as "found, but poisoned": the record was identified, and a wrong id was written next to the right one. The Either hit count does not subtract them, so read the two together.
- **Langfuse experiments.** When both `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are set outside tests, each non-R6 strategy run is also recorded as a Langfuse experiment named `Release resolution`, with run name `resolution-<config>[-<vision-model>]-<strategy>-<timestamp>`. The local JSON report stays the canonical output and gains an `experiment` field (`id`, `runName`, `url`). Experiments use local data rather than a hosted dataset so `ground-truth` and each replayed vision model keep their own actual resolver inputs; each item carries its fixture id in input/metadata and the verified ids as `expectedOutput`. Item scores are categorical `resolution_outcome_{mb,discogs,either}` plus numeric `false_id_alongside_hit`; run scores are numeric `resolution_rate_<db>` and `false_id_rate_<db>` plus `false_id_alongside_hit_count`. Runs stay `maxConcurrency: 1` because the provider request gate and cache are process-wide. `--no-langfuse` disables the mirror; `--langfuse` requires the keys and fails fast if they are missing.
- **Request pacing and caching.** Strategies overlap heavily (R1, R2 and R4 issue the same quoted MusicBrainz query), so responses are cached in `eval/resolution/results/search-cache.json` (gitignored) and only the requests that reach the network are paced. Minimum gap is 1.5s for MusicBrainz and 1.1s for Discogs: MusicBrainz documents ~1 req/s, but 1.1s measured out at a 503 on roughly a third of a 99-fixture run. 503 and 429 are retried with backoff rather than surfaced, because a throttled request recorded as an absence is the exact error that put three wrong entries in the manifest — and here it would silently deflate the resolution rate. Only successes are cached; a 503 is a fact about the moment, not about the catalogue. `--no-cache` bypasses all of it. Pacing and caching apply only to MusicBrainz and Discogs; Langfuse and Mistral calls pass through untouched so experiment traces and scores are not paced or replayed from cache.
- A run in which any request never completed prints `⚠ n fixture(s) had a request that did not complete`. That is not a resolver result — the rates above it are computed over an incomplete set.

### Measured

Ground truth in, resolver only (99 fixtures, R4):

|             | Resolvable | Hit | False ID | Miss | Correct abstain | Resolution rate | False-ID rate | False ID alongside a hit |
| ----------- | ---------- | --- | -------- | ---- | --------------- | --------------- | ------------- | ------------------------ |
| MusicBrainz | 55         | 51  | 5        | 1    | 42              | 92.7%           | 5.1%          | —                        |
| Discogs     | 97         | 96  | 1        | 0    | 2               | 99.0%           | 1.0%          | —                        |
| Either      | 97         | 96  | 1        | 0    | 2               | 99.0%           | 1.0%          | 4                        |

The resolver is not the bottleneck: given clean input it identifies 96 of 97 resolvable records, and the MusicBrainz column shows why a single-database resolver loses — 42 of its 99 outcomes are correct abstentions. Four of the MusicBrainz false ids are masked by a Discogs hit in the Either column; `caetano-veloso-caetano-veloso` is the only fixture wrong on both sides.

End to end, replaying each model's strategy-A output through R4:

| Vision model                  | Hit | Miss | False ID | Resolution rate | False-ID rate | False ID alongside a hit |
| ----------------------------- | --- | ---- | -------- | --------------- | ------------- | ------------------------ |
| `glm-5.3-flash`               | 73  | 15   | 9        | 75.3%           | 9.1%          | 4                        |
| `qwen3-vl-235b-a22b-instruct` | 72  | 20   | 5        | 74.2%           | 5.1%          | 3                        |
| `mistral-medium-2604`         | 60  | 28   | 9        | 61.9%           | 9.1%          | 3                        |
| `mistral-large-2512`          | 46  | 34   | 17       | 47.4%           | 17.2%         | 1                        |
| `ministral-14b-2512`          | 44  | 43   | 10       | 45.4%           | 10.1%         | 2                        |

**Qwen is the preferred model despite scoring one hit lower.** For a collection app the two error types are not equally costly — a miss leaves an item unresolved and retryable, a false ID poisons it — so 5 false ids against GLM's 9 outweighs a single hit. Counting the masked ones makes the gap wider still: GLM writes a wrong id in 13 cases to Qwen's 8.

R6 (LLM adjudication) does not run yet. `runStrategyR6` calls `resolveDiscogs` / `resolveMusicBrainz`, which return the single best candidate per provider with a confidence, but the prompt in `r6-prompt.md` is written for five candidates each — there is nothing to adjudicate between. It also builds its records in a shape `summarise` does not accept, so a run throws before writing a result. Fixing it means exporting the variant builders so the harness can fetch the candidate lists directly.

### Running it

```
bun run eval:resolution -- --config ground-truth --strategy R4
bun run eval:resolution -- --config e2e --strategy R4 \
  --vision-results vision-eval/results/eval-results-glm-5.3-flash-2026-10-03T16-55-57-247Z.json \
  --vision-strategy A
```

Results land in `eval/resolution/results/resolution-<config>-<timestamp>.json` and are committed, as the vision runs are: they are small and are the evidence a resolver decision rests on. `--strategy` and `--limit` behave as in the vision harness; `--no-cache` is resolution-only, since the vision harness makes one call per case and caches nothing. R6 additionally needs `MISTRAL_API_KEY`.

## Legacy batch harness

`eval/submit.ts`, `status.ts`, `results.ts` and `html-report.ts` are the original Mistral batch-job flow (`bun run eval:submit` / `eval:status` / `eval:results`), producing HTML reports in `eval/results/`. Batch submission only works for Mistral models, so `vision-eval/` replaced it for model comparison and `eval/resolution/` replaced it for the number that matters. It is still the only path that renders a side-by-side HTML report.

## Known gaps

- Strategies B–E have not been run against GLM or Qwen; the multi-strategy comparison in the repo is from the retired Pixtral era. Only A is currently measured.
- The vision harness's exact-string score is a stage-1 diagnostic, not a product metric — it penalises `Cesária Évora` for being spelled correctly, which is precisely why the resolution eval exists. Quoting a vision score as "the eval result" overstates its reach.
- Two fixtures are absent from both databases and score as correct abstentions; they cannot be made to resolve.
