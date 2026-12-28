import type {
  Evaluation,
  Evaluator,
  ExperimentItem,
  ExperimentItemResult,
  ExperimentParams,
  ExperimentResult,
  RunEvaluator,
} from "@langfuse/client";
import type { EvalCase } from "../types";
import {
  scoreCase,
  summarise,
  type CaseScore,
  type OutcomeTally,
  type ReturnedIds,
  type Summary,
} from "./score";

// ---------------------------------------------------------------------------
// Langfuse experiment mapping for the release resolution eval
//
// The local JSON report remains the source of truth; a run with Langfuse keys
// configured mirrors each strategy into a Langfuse experiment so runs can be
// compared in the UI. Local data is used instead of a hosted dataset because
// the two input configs (manifest ground truth and replayed vision output)
// share fixtures but feed the resolver different artist/title pairs. Each
// item still carries its fixture id in input and metadata, and the expected
// ids as expectedOutput, so a case can be traced back either way.
// ---------------------------------------------------------------------------

export const RESOLUTION_EXPERIMENT_NAME = "Release resolution";

export interface ResolutionExperimentInput {
  fixtureId: string;
  artist: string;
  title: string;
}

export interface ResolutionExperimentOutput {
  returned: ReturnedIds;
  status: string;
  errors: string[];
}

export type ResolutionExperimentExpected = NonNullable<EvalCase["expected"]>;

export interface ResolutionExperimentMetadata extends Record<string, unknown> {
  fixtureId: string;
  image: string;
  config: string;
  strategy: string;
}

export type ResolutionExperimentItem = ExperimentItem<
  ResolutionExperimentInput,
  ResolutionExperimentExpected,
  ResolutionExperimentMetadata
>;

export interface ResolutionCaseRecord extends CaseScore {
  input: { artist: string; title: string };
  returned: ReturnedIds;
  status: string;
  errors: string[];
}

export interface VisionProvenance {
  file: string;
  model: string | null;
  strategy: string;
}

export interface ResolutionExperimentClient {
  experiment: {
    run(
      config: ExperimentParams<
        ResolutionExperimentInput,
        ResolutionExperimentExpected,
        ResolutionExperimentMetadata
      >,
    ): Promise<
      ExperimentResult<
        ResolutionExperimentInput,
        ResolutionExperimentExpected,
        ResolutionExperimentMetadata
      >
    >;
  };
}

export interface ResolutionExperimentOptions {
  client: ResolutionExperimentClient;
  fixtures: EvalCase[];
  inputs: Map<string, { artist: string; title: string }>;
  config: string;
  vision: VisionProvenance | null;
  strategy: { id: string; name: string; rationale: string; options: unknown };
  runAt: string;
  resolve: (
    fixture: EvalCase,
    input: { artist: string; title: string },
  ) => Promise<ResolutionExperimentOutput>;
  onItemComplete?: (completed: number, total: number) => void;
}

export interface ResolutionExperimentResult {
  cases: ResolutionCaseRecord[];
  summary: Summary;
  failures: number;
  experiment: {
    id: string;
    runName: string;
    url?: string;
  };
}

/** Langfuse experiments use the same opt-in-by-config rule as AI tracing. */
export function isLangfuseExperimentConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV === "test") return false;
  return Boolean(env.LANGFUSE_PUBLIC_KEY?.trim() && env.LANGFUSE_SECRET_KEY?.trim());
}

export function buildResolutionExperimentData(params: {
  fixtures: EvalCase[];
  inputs: Map<string, { artist: string; title: string }>;
  config: string;
  strategy: string;
}): ResolutionExperimentItem[] {
  const data: ResolutionExperimentItem[] = [];
  for (const fixture of params.fixtures) {
    const input = params.inputs.get(fixture.id);
    if (!input) continue;
    data.push({
      input: {
        fixtureId: fixture.id,
        artist: input.artist,
        title: input.title,
      },
      ...(fixture.expected ? { expectedOutput: fixture.expected } : {}),
      metadata: {
        fixtureId: fixture.id,
        image: fixture.image,
        config: params.config,
        strategy: params.strategy,
      },
    });
  }
  return data;
}

const EMPTY_RETURNED_IDS: ReturnedIds = {
  musicbrainzReleaseGroupId: null,
  musicbrainzReleaseId: null,
  discogsMasterId: null,
  discogsReleaseId: null,
};

function outcomeComment(tally: OutcomeTally): string {
  return (
    `${tally.hit}/${tally.resolvable} resolvable hits; ` +
    `${tally["false-id"]} false-id; ${tally.miss} miss; ` +
    `${tally["correct-abstain"]} correct-abstain; ${tally.total} total`
  );
}

/**
 * Item-level categorical outcomes, plus the masked false-id flag. The
 * asymmetric outcomes stay separate rather than collapsing to one accuracy
 * number, matching the local report.
 */
export const resolutionItemEvaluator: Evaluator<
  ResolutionExperimentInput,
  ResolutionExperimentExpected,
  ResolutionExperimentMetadata
> = async ({ output, expectedOutput, metadata }) => {
  const fixtureId = metadata?.fixtureId ?? "unknown";
  const returned =
    (output as ResolutionExperimentOutput | undefined)?.returned ?? EMPTY_RETURNED_IDS;
  const score = scoreCase(
    { id: fixtureId, image: "", artist: "", title: "", expected: expectedOutput },
    returned,
  );
  return [
    {
      name: "resolution_outcome_mb",
      value: score.mb,
      dataType: "CATEGORICAL",
      metadata: { fixtureId },
    },
    {
      name: "resolution_outcome_discogs",
      value: score.discogs,
      dataType: "CATEGORICAL",
      metadata: { fixtureId },
    },
    {
      name: "resolution_outcome_either",
      value: score.either,
      dataType: "CATEGORICAL",
      metadata: { fixtureId },
    },
    {
      name: "false_id_alongside_hit",
      value: score.falseIdAlongsideHit ? 1 : 0,
      dataType: "NUMERIC",
      comment: score.falseIdAlongsideHit
        ? "A wrong id was returned on the other database while this side hit."
        : "No wrong id alongside a hit.",
    },
  ];
};

function tallyEvaluations(
  database: "mb" | "discogs" | "either",
  tally: OutcomeTally,
): Evaluation[] {
  const evaluations: Evaluation[] = [];
  const comment = outcomeComment(tally);
  if (Number.isFinite(tally.resolutionRate)) {
    evaluations.push({
      name: `resolution_rate_${database}`,
      value: tally.resolutionRate,
      dataType: "NUMERIC",
      comment,
    });
  }
  if (Number.isFinite(tally.falseIdRate)) {
    evaluations.push({
      name: `false_id_rate_${database}`,
      value: tally.falseIdRate,
      dataType: "NUMERIC",
      comment,
    });
  }
  return evaluations;
}

function summaryFromItemResults(
  itemResults: ExperimentItemResult<
    ResolutionExperimentInput,
    ResolutionExperimentExpected,
    ResolutionExperimentMetadata
  >[],
): Summary {
  const fixtures: EvalCase[] = [];
  const scores: CaseScore[] = [];
  for (const result of itemResults) {
    const metadata = result.item.metadata as ResolutionExperimentMetadata | undefined;
    const input = result.item.input as ResolutionExperimentInput | undefined;
    const fixtureId = metadata?.fixtureId ?? input?.fixtureId ?? "unknown";
    const expected = result.expectedOutput as ResolutionExperimentExpected | undefined;
    const fixture: EvalCase = {
      id: fixtureId,
      image: metadata?.image ?? "",
      artist: input?.artist ?? "",
      title: input?.title ?? "",
    };
    if (expected) fixture.expected = expected;
    fixtures.push(fixture);
    const output = result.output as ResolutionExperimentOutput | undefined;
    scores.push(scoreCase(fixture, output?.returned ?? EMPTY_RETURNED_IDS));
  }
  return summarise(fixtures, scores);
}

function completeItemResults(
  itemResults: ExperimentItemResult<
    ResolutionExperimentInput,
    ResolutionExperimentExpected,
    ResolutionExperimentMetadata
  >[],
  expectedData: ResolutionExperimentItem[],
): ExperimentItemResult<
  ResolutionExperimentInput,
  ResolutionExperimentExpected,
  ResolutionExperimentMetadata
>[] {
  if (expectedData.length === 0) return itemResults;
  const seen = new Set<string>();
  for (const result of itemResults) {
    const metadata = result.item.metadata as ResolutionExperimentMetadata | undefined;
    const input = result.item.input as ResolutionExperimentInput | undefined;
    const fixtureId = metadata?.fixtureId ?? input?.fixtureId;
    if (fixtureId) seen.add(fixtureId);
  }
  const completed = [...itemResults];
  for (const expected of expectedData) {
    const input = expected.input as ResolutionExperimentInput | undefined;
    const fixtureId = input?.fixtureId;
    if (!fixtureId || seen.has(fixtureId)) continue;
    // The runner drops an item whose task threw. Keep it in the denominator so
    // the run scores match the local report, which records those as failures.
    completed.push({
      item: expected,
      input: expected.input,
      expectedOutput: expected.expectedOutput,
      output: {
        returned: EMPTY_RETURNED_IDS,
        status: "failed",
        errors: ["experiment task returned no result"],
      } satisfies ResolutionExperimentOutput,
      evaluations: [],
    });
  }
  return completed;
}

export function createResolutionRunEvaluator(
  expectedData: ResolutionExperimentItem[] = [],
): RunEvaluator<
  ResolutionExperimentInput,
  ResolutionExperimentExpected,
  ResolutionExperimentMetadata
> {
  return async ({ itemResults }) => {
    const summary = summaryFromItemResults(completeItemResults(itemResults, expectedData));
    return [
      ...tallyEvaluations("mb", summary.mb),
      ...tallyEvaluations("discogs", summary.discogs),
      ...tallyEvaluations("either", summary.either),
      {
        name: "false_id_alongside_hit_count",
        value: summary.either.falseIdAlongsideHit,
        dataType: "NUMERIC",
        comment:
          `${summary.either.falseIdAlongsideHit} of the Either hits also returned a wrong id ` +
          "on the other database — found, but poisoned.",
      },
    ];
  };
}

export const resolutionRunEvaluator = createResolutionRunEvaluator();

export function resolutionExperimentRunName(params: {
  config: string;
  vision: VisionProvenance | null;
  strategyId: string;
  runAt: string;
}): string {
  const clean = (value: string) => value.replace(/[^a-zA-Z0-9_-]+/g, "-");
  const stamp = clean(params.runAt);
  const vision = params.vision?.model ? `-${clean(params.vision.model)}` : "";
  return `resolution-${clean(params.config)}${vision}-${clean(params.strategyId)}-${stamp}`;
}

function casesFromItemResults(params: {
  fixtures: EvalCase[];
  inputs: Map<string, { artist: string; title: string }>;
  itemResults: ExperimentItemResult<
    ResolutionExperimentInput,
    ResolutionExperimentExpected,
    ResolutionExperimentMetadata
  >[];
}): { cases: ResolutionCaseRecord[]; failures: number } {
  const fixtureById = new Map(params.fixtures.map((fixture) => [fixture.id, fixture]));
  const recordById = new Map<string, ResolutionCaseRecord>();
  let failures = 0;

  for (const result of params.itemResults) {
    const metadata = result.item.metadata as ResolutionExperimentMetadata | undefined;
    const input = result.item.input as ResolutionExperimentInput | undefined;
    const fixtureId = metadata?.fixtureId ?? input?.fixtureId;
    if (!fixtureId) continue;
    const fixture = fixtureById.get(fixtureId);
    if (!fixture) continue;

    const output = result.output as ResolutionExperimentOutput | undefined;
    const returned = output?.returned ?? EMPTY_RETURNED_IDS;
    const status = output?.status ?? "failed";
    const errors = output?.errors ?? [];
    if (status === "failed") failures += 1;
    const score = scoreCase(fixture, returned);
    const knownInput = params.inputs.get(fixtureId);
    recordById.set(fixtureId, {
      ...score,
      input: {
        artist: input?.artist ?? knownInput?.artist ?? "",
        title: input?.title ?? knownInput?.title ?? "",
      },
      returned,
      status,
      errors,
    });
  }

  const cases: ResolutionCaseRecord[] = [];
  for (const fixture of params.fixtures) {
    const record = recordById.get(fixture.id);
    if (record) {
      cases.push(record);
      continue;
    }
    // The experiment runner logs and skips a task that throws; keep that case
    // in the local report as a failure rather than silently shrinking the set.
    failures += 1;
    const score = scoreCase(fixture, EMPTY_RETURNED_IDS);
    cases.push({
      ...score,
      input: params.inputs.get(fixture.id) ?? { artist: "", title: "" },
      returned: EMPTY_RETURNED_IDS,
      status: "failed",
      errors: ["experiment task returned no result"],
    });
  }

  return { cases, failures };
}

export async function runResolutionExperiment(
  params: ResolutionExperimentOptions,
): Promise<ResolutionExperimentResult> {
  const runFixtures = params.fixtures.filter((fixture) => params.inputs.has(fixture.id));
  const data = buildResolutionExperimentData({
    fixtures: runFixtures,
    inputs: params.inputs,
    config: params.config,
    strategy: params.strategy.id,
  });
  const fixtureById = new Map(runFixtures.map((fixture) => [fixture.id, fixture]));
  const runName = resolutionExperimentRunName({
    config: params.config,
    vision: params.vision,
    strategyId: params.strategy.id,
    runAt: params.runAt,
  });
  let completed = 0;

  const result = await params.client.experiment.run({
    name: RESOLUTION_EXPERIMENT_NAME,
    runName,
    description: `${params.strategy.name}: ${params.strategy.rationale}`,
    metadata: {
      strategy: params.strategy.id,
      strategyName: params.strategy.name,
      rationale: params.strategy.rationale,
      options: params.strategy.options,
      config: params.config,
      vision: params.vision,
      caseCount: data.length,
      runAt: params.runAt,
    },
    data,
    task: async (item) => {
      const input = item.input as ResolutionExperimentInput;
      const fixture = fixtureById.get(input.fixtureId);
      if (!fixture) {
        return {
          returned: EMPTY_RETURNED_IDS,
          status: "failed",
          errors: [`unknown fixture: ${input.fixtureId}`],
        } satisfies ResolutionExperimentOutput;
      }
      let output: ResolutionExperimentOutput;
      try {
        output = await params.resolve(fixture, {
          artist: input.artist,
          title: input.title,
        });
      } catch (error) {
        output = {
          returned: EMPTY_RETURNED_IDS,
          status: "failed",
          errors: [error instanceof Error ? error.message : String(error)],
        };
      }
      completed += 1;
      params.onItemComplete?.(completed, runFixtures.length);
      return output;
    },
    evaluators: [resolutionItemEvaluator],
    runEvaluators: [createResolutionRunEvaluator(data)],
    // The resolver's request gate and cache are process-wide and serial.
    maxConcurrency: 1,
  });

  const { cases, failures } = casesFromItemResults({
    fixtures: runFixtures,
    inputs: params.inputs,
    itemResults: result.itemResults,
  });

  return {
    cases,
    // Match the local run's summarise(fixtures, records): only recorded cases
    // enter totals, so fixtures skipped for missing input stay excluded.
    summary: summarise(params.fixtures, cases),
    failures,
    experiment: {
      id: result.experimentId,
      runName: result.runName,
      ...(result.experimentUrl ? { url: result.experimentUrl } : {}),
    },
  };
}
