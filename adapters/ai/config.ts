/**
 * Which model answers the AI extraction calls, and where it lives.
 *
 * One provider serves both features — the cover scan and the unknown-link
 * extraction — and each feature names its own model. The `AI_*` variables are
 * the current spelling; the `MISTRAL_*` ones keep working as fallbacks so
 * existing deployments don't break.
 */

/** The two features that ask a model for a JSON answer. */
export type AiFeature = "scan" | "link";

export type AiProviderName = "mistral" | "openai-compatible" | "anthropic";

const DEFAULT_PROVIDER: AiProviderName = "mistral";
const DEFAULT_SCAN_MODEL = "mistral-small-2506";
const DEFAULT_LINK_MODEL = "mistral-small-latest";

/** The first non-empty environment value among the names, newest spelling first. */
function envValue(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

export function getAiApiKey(): string | undefined {
  return envValue("AI_API_KEY", "MISTRAL_API_KEY");
}

/** Whether an extraction key is configured — the check both features make before calling. */
export function isAiConfigured(): boolean {
  return getAiApiKey() !== undefined;
}

export function getAiProvider(): AiProviderName {
  const name = envValue("AI_PROVIDER") ?? DEFAULT_PROVIDER;
  if (name === "mistral" || name === "openai-compatible" || name === "anthropic") {
    return name;
  }
  throw new Error(`Unknown AI_PROVIDER "${name}" — use mistral, openai-compatible or anthropic`);
}

/**
 * The API prefix for providers that need one: everything up to the endpoint
 * the provider appends (`/chat/completions` or `/messages`).
 */
export function getAiBaseUrl(): string | undefined {
  return envValue("AI_BASE_URL");
}

export function getAiModel(feature: AiFeature): string {
  if (feature === "link") {
    return envValue("AI_LINK_MODEL", "MISTRAL_LINK_MODEL") ?? DEFAULT_LINK_MODEL;
  }

  // An explicit model choice is always honoured — other providers have
  // chat-callable models whose names contain "-ocr-" (qwen-vl-ocr, …).
  const explicit = envValue("AI_SCAN_MODEL");
  if (explicit) return explicit;

  const legacy = envValue("MISTRAL_SCAN_MODEL");
  // Only the legacy Mistral spelling could name an OCR-only model back when
  // the OCR endpoint existed. That endpoint is gone and an OCR-only id can't
  // answer a chat call, so normalise it to the default chat model rather
  // than fail every scan silently.
  if (legacy?.includes("-ocr-") && getAiProvider() === "mistral") {
    console.warn(`[ai] scan model "${legacy}" is OCR-only; using ${DEFAULT_SCAN_MODEL} instead`);
    return DEFAULT_SCAN_MODEL;
  }
  return legacy ?? DEFAULT_SCAN_MODEL;
}
