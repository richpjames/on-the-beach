/**
 * The provider registry: environment config in, a Vercel AI SDK language
 * model out. Adding a provider is a case here plus its `@ai-sdk/*` package —
 * the features that call `completeJsonPrompt` never name one.
 */
import { createAnthropic } from "@ai-sdk/anthropic";
import { createMistral } from "@ai-sdk/mistral";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { getAiApiKey, getAiBaseUrl, getAiModel, getAiProvider, type AiFeature } from "./config";

export function resolveAiModel(feature: AiFeature): LanguageModel {
  const apiKey = getAiApiKey();
  const baseURL = getAiBaseUrl();
  const modelId = getAiModel(feature);

  switch (getAiProvider()) {
    case "mistral":
      return createMistral({ apiKey, ...(baseURL ? { baseURL } : {}) }).languageModel(modelId);
    case "openai-compatible": {
      if (!baseURL) {
        throw new Error("AI_BASE_URL is required when AI_PROVIDER is openai-compatible");
      }
      return createOpenAICompatible({
        name: "openai-compatible",
        baseURL,
        apiKey,
      }).chatModel(modelId);
    }
    case "anthropic":
      return createAnthropic({ apiKey, ...(baseURL ? { baseURL } : {}) }).languageModel(modelId);
  }
}
