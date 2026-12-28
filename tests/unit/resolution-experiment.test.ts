import { describe, expect, test } from "bun:test";
import {
  buildResolutionExperimentData,
  createResolutionRunEvaluator,
  isLangfuseExperimentConfigured,
  resolutionExperimentRunName,
  resolutionItemEvaluator,
  resolutionRunEvaluator,
  runResolutionExperiment,
  type ResolutionExperimentOutput,
} from "../../eval/resolution/langfuse";
import type { EvalCase } from "../../eval/types";

const hitFixture: EvalCase = {
  id: "case-hit",
  image: "images/hit.jpeg",
  artist: "Artist One",
  title: "Title One",
  expected: {
    mb: { resolvable: true, releaseGroupIds: ["mb-group-1"], releaseIds: ["mb-release-1"] },
    discogs: { resolvable: true, masterIds: [101], releaseIds: [1001] },
  },
};

const missFixture: EvalCase = {
  id: "case-miss",
  image: "images/miss.jpeg",
  artist: "Artist Two",
  title: "Title Two",
  expected: {
    mb: { resolvable: true, releaseGroupIds: ["mb-group-2"], releaseIds: ["mb-release-2"] },
    discogs: { resolvable: false, releaseIds: [] },
  },
};

const hitOutput: ResolutionExperimentOutput = {
  returned: {
    musicbrainzReleaseGroupId: "mb-group-1",
    musicbrainzReleaseId: "mb-release-1",
    discogsMasterId: 101,
    discogsReleaseId: 1001,
  },
  status: "matched",
  errors: [],
};

const missOutput: ResolutionExperimentOutput = {
  returned: {
    musicbrainzReleaseGroupId: null,
    musicbrainzReleaseId: null,
    discogsMasterId: null,
    discogsReleaseId: null,
  },
  status: "partial",
  errors: [],
};

function fixtureInput(fixture: EvalCase) {
  return { fixtureId: fixture.id, artist: fixture.artist, title: fixture.title };
}

function experimentItem(fixture: EvalCase) {
  return {
    input: fixtureInput(fixture),
    expectedOutput: fixture.expected,
    metadata: {
      fixtureId: fixture.id,
      image: fixture.image,
      config: "ground-truth",
      strategy: "R4",
    },
  };
}

function itemResult(fixture: EvalCase, output: ResolutionExperimentOutput) {
  return {
    item: experimentItem(fixture),
    input: fixtureInput(fixture),
    expectedOutput: fixture.expected,
    output,
    evaluations: [],
  };
}

describe("langfuse experiment configuration", () => {
  test("requires both keys outside test", () => {
    expect(isLangfuseExperimentConfigured({})).toBe(false);
    expect(isLangfuseExperimentConfigured({ LANGFUSE_PUBLIC_KEY: "pk-lf-test" })).toBe(false);
    expect(isLangfuseExperimentConfigured({ LANGFUSE_SECRET_KEY: "sk-lf-test" })).toBe(false);
    expect(
      isLangfuseExperimentConfigured({
        LANGFUSE_PUBLIC_KEY: "pk-lf-test",
        LANGFUSE_SECRET_KEY: "sk-lf-test",
      }),
    ).toBe(true);
  });

  test("is disabled under NODE_ENV=test even when keys are present", () => {
    expect(
      isLangfuseExperimentConfigured({
        NODE_ENV: "test",
        LANGFUSE_PUBLIC_KEY: "pk-lf-test",
        LANGFUSE_SECRET_KEY: "sk-lf-test",
      }),
    ).toBe(false);
  });

  test("whitespace-only keys count as unset", () => {
    expect(
      isLangfuseExperimentConfigured({
        LANGFUSE_PUBLIC_KEY: "  ",
        LANGFUSE_SECRET_KEY: "sk-lf-test",
      }),
    ).toBe(false);
  });
});

describe("buildResolutionExperimentData", () => {
  test("carries fixture id, actual input, expected ids and provenance metadata", () => {
    const data = buildResolutionExperimentData({
      fixtures: [hitFixture, missFixture],
      inputs: new Map([
        [hitFixture.id, { artist: "Vision Artist", title: "Vision Title" }],
        [missFixture.id, { artist: "Artist Two", title: "Title Two" }],
      ]),
      config: "e2e",
      strategy: "R4",
    });

    expect(data).toHaveLength(2);
    expect(data[0]).toMatchObject({
      input: { fixtureId: "case-hit", artist: "Vision Artist", title: "Vision Title" },
      expectedOutput: hitFixture.expected,
      metadata: {
        fixtureId: "case-hit",
        image: "images/hit.jpeg",
        config: "e2e",
        strategy: "R4",
      },
    });
  });

  test("skips fixtures without an input", () => {
    const data = buildResolutionExperimentData({
      fixtures: [hitFixture, missFixture],
      inputs: new Map([[hitFixture.id, { artist: "Artist One", title: "Title One" }]]),
      config: "ground-truth",
      strategy: "R4",
    });
    expect(
      data.map((item) => (item.input as { fixtureId?: string } | undefined)?.fixtureId),
    ).toEqual(["case-hit"]);
  });
});

describe("resolution experiment evaluators", () => {
  test("item evaluator records asymmetric outcomes and masked false ids", async () => {
    const output: ResolutionExperimentOutput = {
      returned: {
        musicbrainzReleaseGroupId: "wrong-group",
        musicbrainzReleaseId: "wrong-release",
        discogsMasterId: 101,
        discogsReleaseId: 1001,
      },
      status: "matched",
      errors: [],
    };
    const evaluations = await resolutionItemEvaluator({
      input: fixtureInput(hitFixture),
      output,
      expectedOutput: hitFixture.expected,
      metadata: experimentItem(hitFixture).metadata,
    });
    const byName = new Map(
      (Array.isArray(evaluations) ? evaluations : [evaluations]).map((e) => [e.name, e.value]),
    );
    expect(byName.get("resolution_outcome_mb")).toBe("false-id");
    expect(byName.get("resolution_outcome_discogs")).toBe("hit");
    expect(byName.get("resolution_outcome_either")).toBe("hit");
    expect(byName.get("false_id_alongside_hit")).toBe(1);
  });

  test("run evaluator computes resolution and false-id rates from item outputs", async () => {
    const evaluations = await resolutionRunEvaluator({
      itemResults: [
        itemResult(hitFixture, hitOutput),
        itemResult(missFixture, missOutput),
      ] as never,
    });
    const byName = new Map(
      (Array.isArray(evaluations) ? evaluations : [evaluations]).map((e) => [e.name, e.value]),
    );
    expect(byName.get("resolution_rate_mb")).toBe(0.5);
    expect(byName.get("resolution_rate_discogs")).toBe(1);
    expect(byName.get("resolution_rate_either")).toBe(0.5);
    expect(byName.get("false_id_rate_mb")).toBe(0);
    expect(byName.get("false_id_rate_discogs")).toBe(0);
    expect(byName.get("false_id_rate_either")).toBe(0);
    expect(byName.get("false_id_alongside_hit_count")).toBe(0);
  });

  test("run evaluator keeps skipped items in the denominator as failures", async () => {
    const expectedData = buildResolutionExperimentData({
      fixtures: [hitFixture, missFixture],
      inputs: new Map([
        [hitFixture.id, { artist: hitFixture.artist, title: hitFixture.title }],
        [missFixture.id, { artist: missFixture.artist, title: missFixture.title }],
      ]),
      config: "ground-truth",
      strategy: "R4",
    });
    // Only the first item came back; the second task threw and the runner
    // dropped it. Its miss must still count in the run-level rate.
    const evaluations = await createResolutionRunEvaluator(expectedData)({
      itemResults: [itemResult(hitFixture, hitOutput)] as never,
    });
    const byName = new Map(
      (Array.isArray(evaluations) ? evaluations : [evaluations]).map((e) => [e.name, e.value]),
    );
    expect(byName.get("resolution_rate_either")).toBe(0.5);
  });
});

describe("runResolutionExperiment", () => {
  test("runs the resolver as one serial Langfuse experiment and maps results back", async () => {
    let captured: any;
    const fakeClient = {
      experiment: {
        async run(config: any) {
          captured = config;
          const itemResults = [];
          for (const item of config.data) {
            const output = await config.task(item);
            const evaluations = [];
            for (const evaluator of config.evaluators) {
              const result = await evaluator({
                input: item.input,
                expectedOutput: item.expectedOutput,
                output,
                metadata: item.metadata,
              });
              evaluations.push(...(Array.isArray(result) ? result : [result]));
            }
            itemResults.push({
              item,
              input: item.input,
              expectedOutput: item.expectedOutput,
              output,
              evaluations,
            });
          }
          const runEvaluations = [];
          for (const evaluator of config.runEvaluators) {
            const result = await evaluator({ itemResults });
            runEvaluations.push(...(Array.isArray(result) ? result : [result]));
          }
          return {
            experimentId: "exp-1",
            experimentUrl: "https://cloud.langfuse.com/project/p/experiments/exp-1",
            runName: config.runName,
            itemResults,
            runEvaluations,
            format: async () => "",
          };
        },
      },
    };

    const result = await runResolutionExperiment({
      client: fakeClient as never,
      fixtures: [hitFixture, missFixture],
      inputs: new Map([
        [hitFixture.id, { artist: hitFixture.artist, title: hitFixture.title }],
        [missFixture.id, { artist: missFixture.artist, title: missFixture.title }],
      ]),
      config: "ground-truth",
      vision: null,
      strategy: {
        id: "R4",
        name: "Both databases",
        rationale: "Candidate production behaviour.",
        options: {},
      },
      runAt: "2026-12-20T10:30:14.073Z",
      resolve: async (fixture) => (fixture.id === hitFixture.id ? hitOutput : missOutput),
    });

    expect(captured.maxConcurrency).toBe(1);
    expect(captured.name).toBe("Release resolution");
    expect(captured.runName).toBe("resolution-ground-truth-R4-2026-12-20T10-30-14-073Z");
    expect(captured.metadata).toMatchObject({
      strategy: "R4",
      strategyName: "Both databases",
      config: "ground-truth",
      caseCount: 2,
      runAt: "2026-12-20T10:30:14.073Z",
    });
    expect(captured.evaluators).toHaveLength(1);
    expect(captured.runEvaluators).toHaveLength(1);

    expect(result.experiment).toEqual({
      id: "exp-1",
      runName: "resolution-ground-truth-R4-2026-12-20T10-30-14-073Z",
      url: "https://cloud.langfuse.com/project/p/experiments/exp-1",
    });
    expect(result.failures).toBe(0);
    expect(result.cases.map((c) => c.id)).toEqual([hitFixture.id, missFixture.id]);
    expect(result.cases[0]).toMatchObject({ either: "hit", status: "matched" });
    expect(result.summary.either.resolutionRate).toBe(0.5);
  });

  test("records a thrown task as a failed case instead of dropping it", async () => {
    const fakeClient = {
      experiment: {
        async run(config: any) {
          const itemResults = [];
          for (const item of config.data) {
            const output = await config.task(item);
            itemResults.push({
              item,
              input: item.input,
              expectedOutput: item.expectedOutput,
              output,
              evaluations: [],
            });
          }
          return {
            experimentId: "exp-2",
            runName: config.runName,
            itemResults,
            runEvaluations: [],
            format: async () => "",
          };
        },
      },
    };

    const result = await runResolutionExperiment({
      client: fakeClient as never,
      fixtures: [hitFixture],
      inputs: new Map([[hitFixture.id, { artist: hitFixture.artist, title: hitFixture.title }]]),
      config: "ground-truth",
      vision: null,
      strategy: { id: "R4", name: "Both databases", rationale: "test", options: {} },
      runAt: "2026-12-20T10:30:14.073Z",
      resolve: async () => {
        throw new Error("boom");
      },
    });

    expect(result.failures).toBe(1);
    expect(result.cases).toHaveLength(1);
    expect(result.cases[0]).toMatchObject({
      id: hitFixture.id,
      status: "failed",
      errors: ["boom"],
    });
  });
});

describe("resolutionExperimentRunName", () => {
  test("includes config, vision model and strategy without unsafe characters", () => {
    expect(
      resolutionExperimentRunName({
        config: "e2e",
        vision: { file: "x.json", model: "qwen3-vl:235b/instruct", strategy: "A" },
        strategyId: "R4",
        runAt: "2026-10-03T17:05:09.155Z",
      }),
    ).toBe("resolution-e2e-qwen3-vl-235b-instruct-R4-2026-10-03T17-05-09-155Z");
  });
});
