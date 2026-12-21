import { describe, expect, test } from "bun:test";
import { isAiTracingConfigured } from "../../adapters/ai/telemetry";

describe("ai telemetry config", () => {
  test("requires both Langfuse keys", () => {
    expect(isAiTracingConfigured({} as NodeJS.ProcessEnv)).toBe(false);
    expect(
      isAiTracingConfigured({
        LANGFUSE_PUBLIC_KEY: "project-id",
      } as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      isAiTracingConfigured({
        LANGFUSE_SECRET_KEY: "sk-lf-test",
      } as NodeJS.ProcessEnv),
    ).toBe(false);
  });

  test("is disabled under NODE_ENV=test even when keys are present", () => {
    expect(
      isAiTracingConfigured({
        NODE_ENV: "test",
        LANGFUSE_PUBLIC_KEY: "project-id",
        LANGFUSE_SECRET_KEY: "sk-lf-test",
      } as NodeJS.ProcessEnv),
    ).toBe(false);
  });

  test("is enabled outside tests when both keys are non-empty", () => {
    expect(
      isAiTracingConfigured({
        LANGFUSE_PUBLIC_KEY: "project-id",
        LANGFUSE_SECRET_KEY: "sk-lf-test",
      } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      isAiTracingConfigured({
        NODE_ENV: "production",
        LANGFUSE_PUBLIC_KEY: "project-id",
        LANGFUSE_SECRET_KEY: "sk-lf-test",
      } as NodeJS.ProcessEnv),
    ).toBe(true);
  });

  test("whitespace-only keys count as unset", () => {
    expect(
      isAiTracingConfigured({
        LANGFUSE_PUBLIC_KEY: "   ",
        LANGFUSE_SECRET_KEY: "sk-lf-test",
      } as NodeJS.ProcessEnv),
    ).toBe(false);
  });
});
