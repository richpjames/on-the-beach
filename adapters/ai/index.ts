/**
 * The AI adapter: model-agnostic extraction over the Vercel AI SDK.
 *
 * `cover-scan` reads a release off a cover photo; `completeJsonPrompt` is the
 * shared seam the web adapter's link extraction calls too. Which provider and
 * model answer is environment config (`AI_PROVIDER`, `AI_API_KEY`,
 * `AI_BASE_URL`, `AI_SCAN_MODEL`, `AI_LINK_MODEL`) — see `config.ts`.
 */
export { extractReleaseInfo, extractReleaseInfoFromWebContext } from "./cover-scan";
export { completeJsonPrompt } from "./complete";
export { isAiConfigured } from "./config";
export { flushAiTelemetry, shutdownAiTelemetry } from "./telemetry";
