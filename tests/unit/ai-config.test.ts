import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  getAiApiKey,
  getAiBaseUrl,
  getAiModel,
  getAiProvider,
  isAiConfigured,
} from "../../adapters/ai/config";

const AI_ENV_NAMES = [
  "AI_PROVIDER",
  "AI_API_KEY",
  "AI_BASE_URL",
  "AI_SCAN_MODEL",
  "AI_LINK_MODEL",
  "MISTRAL_API_KEY",
  "MISTRAL_SCAN_MODEL",
  "MISTRAL_LINK_MODEL",
];

describe("ai config", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    for (const name of AI_ENV_NAMES) delete process.env[name];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    mock.restore();
  });

  test("defaults to mistral with the documented models", () => {
    expect(getAiProvider()).toBe("mistral");
    expect(getAiModel("scan")).toBe("mistral-small-2506");
    expect(getAiModel("link")).toBe("mistral-small-latest");
    expect(getAiBaseUrl()).toBeUndefined();
  });

  test("no key means unconfigured; either spelling configures it", () => {
    expect(isAiConfigured()).toBe(false);
    expect(getAiApiKey()).toBeUndefined();

    process.env.MISTRAL_API_KEY = "legacy-key";
    expect(isAiConfigured()).toBe(true);
    expect(getAiApiKey()).toBe("legacy-key");

    process.env.AI_API_KEY = "current-key";
    expect(getAiApiKey()).toBe("current-key");
  });

  test("each feature falls back to its MISTRAL_* model, then its default", () => {
    process.env.MISTRAL_SCAN_MODEL = "legacy-scan";
    process.env.MISTRAL_LINK_MODEL = "legacy-link";
    expect(getAiModel("scan")).toBe("legacy-scan");
    expect(getAiModel("link")).toBe("legacy-link");

    process.env.AI_SCAN_MODEL = "current-scan";
    process.env.AI_LINK_MODEL = "current-link";
    expect(getAiModel("scan")).toBe("current-scan");
    expect(getAiModel("link")).toBe("current-link");
  });

  test("whitespace-only values count as unset", () => {
    process.env.AI_API_KEY = "   ";
    process.env.MISTRAL_API_KEY = " legacy-key ";
    process.env.AI_SCAN_MODEL = "  ";
    expect(getAiApiKey()).toBe("legacy-key");
    expect(getAiModel("scan")).toBe("mistral-small-2506");
  });

  test("provider and base URL come from the environment", () => {
    process.env.AI_PROVIDER = "openai-compatible";
    process.env.AI_BASE_URL = "https://models.example.com/v1";
    expect(getAiProvider()).toBe("openai-compatible");
    expect(getAiBaseUrl()).toBe("https://models.example.com/v1");
  });

  test("rejects an unknown provider by name", () => {
    process.env.AI_PROVIDER = "not-a-provider";
    expect(() => getAiProvider()).toThrow('Unknown AI_PROVIDER "not-a-provider"');
  });

  test("a legacy OCR-only Mistral scan model falls back to the default chat model", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    process.env.MISTRAL_SCAN_MODEL = "mistral-ocr-latest";
    expect(getAiModel("scan")).toBe("mistral-small-2506");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(getAiModel("link")).toBe("mistral-small-latest");
  });

  test("an explicit AI_SCAN_MODEL is honoured even when it names an OCR model", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    process.env.AI_SCAN_MODEL = "mistral-ocr-2503";
    expect(getAiModel("scan")).toBe("mistral-ocr-2503");

    process.env.AI_PROVIDER = "openai-compatible";
    process.env.AI_SCAN_MODEL = "qwen-vl-ocr-latest";
    expect(getAiModel("scan")).toBe("qwen-vl-ocr-latest");
    expect(warn).not.toHaveBeenCalled();
  });

  test("the OCR fallback is Mistral knowledge: other providers keep their -ocr- models", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    process.env.AI_PROVIDER = "openai-compatible";
    process.env.MISTRAL_SCAN_MODEL = "qwen-vl-ocr-latest";
    expect(getAiModel("scan")).toBe("qwen-vl-ocr-latest");
    expect(warn).not.toHaveBeenCalled();
  });
});
