/**
 * Optional Langfuse tracing for the AI adapter.
 *
 * The app calls Vercel AI SDK (`ai`) directly; Langfuse's native AI SDK 7
 * integration turns each `generateText` call into a generation observation with
 * model, tokens and cost. Export is wired through OpenTelemetry by
 * `LangfuseSpanProcessor`, which reads `LANGFUSE_PUBLIC_KEY`,
 * `LANGFUSE_SECRET_KEY` and `LANGFUSE_BASE_URL` from the environment.
 *
 * Tracing is opt-in by configuration and never runs under `NODE_ENV=test`, so
 * a developer with keys in `.env` does not ship test traffic to Langfuse.
 */
import { getActiveSpanId, propagateAttributes, startActiveObservation } from "@langfuse/tracing";
import type { LangfuseSpanProcessor } from "@langfuse/otel";
import type { NodeSDK } from "@opentelemetry/sdk-node";

export interface AiTraceOptions<T> {
  /** Stable, active-verb observation name (e.g. `scan-release-cover`). */
  name: string;
  /** The meaningful input for this operation; kept small, no secrets. */
  input?: unknown;
  /** Trace-level dimensions (feature, provider, model); short values only. */
  metadata?: Record<string, string | number | boolean>;
  tags?: string[];
  /** Maps the function result to the output recorded on the observation. */
  getOutput?: (result: T) => unknown;
}

interface TelemetryState {
  init?: Promise<boolean>;
  sdk?: NodeSDK;
  processor?: LangfuseSpanProcessor;
  enabled?: boolean;
  shutdown?: boolean;
}

const globalState = globalThis as typeof globalThis & {
  __otbAiTelemetry?: TelemetryState;
};

function state(): TelemetryState {
  globalState.__otbAiTelemetry ??= {};
  return globalState.__otbAiTelemetry;
}

/** Tracing is enabled only when both Langfuse keys are present outside tests. */
export function isAiTracingConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV === "test") return false;
  return Boolean(env.LANGFUSE_PUBLIC_KEY?.trim() && env.LANGFUSE_SECRET_KEY?.trim());
}

function traceEnvironment(): string {
  const explicit = process.env.LANGFUSE_TRACING_ENVIRONMENT?.trim();
  if (explicit) return explicit;
  if (process.env.NODE_ENV === "production") return "production";
  if (process.env.NODE_ENV === "test") return "test";
  return "development";
}

async function startTelemetry(): Promise<boolean> {
  if (!isAiTracingConfigured()) return false;

  let sdk: NodeSDK | undefined;
  try {
    const [nodeSdk, otel, vercelAiSdk, ai] = await Promise.all([
      import("@opentelemetry/sdk-node"),
      import("@langfuse/otel"),
      import("@langfuse/vercel-ai-sdk"),
      import("ai"),
    ]);

    const processor = new otel.LangfuseSpanProcessor({ environment: traceEnvironment() });
    sdk = new nodeSdk.NodeSDK({ spanProcessors: [processor] });
    sdk.start();
    ai.registerTelemetry(new vercelAiSdk.LangfuseVercelAiSdkIntegration());

    const current = state();
    current.processor = processor;
    current.sdk = sdk;
    current.enabled = true;
    return true;
  } catch (error) {
    // Tracing is optional: a broken instrumentation setup must never fail the
    // feature it was recording. Disable it for the rest of the process.
    await sdk?.shutdown().catch(() => {});
    console.warn("[ai] Langfuse tracing unavailable; continuing without tracing:", error);
    const current = state();
    current.processor = undefined;
    current.sdk = undefined;
    current.enabled = false;
    return false;
  }
}

/** Starts the SDK on first use; resolves false when tracing is disabled or failed. */
export async function ensureAiTelemetry(): Promise<boolean> {
  const current = state();
  if (current.shutdown) return false;
  current.init ??= startTelemetry();
  return current.init;
}

/** Flushes buffered spans; short-lived scripts must await this before exiting. */
export async function flushAiTelemetry(): Promise<void> {
  await state().processor?.forceFlush();
}

/**
 * Flushes and stops the SDK, releasing its timer so a script can exit.
 * Shutdown is terminal for this process; later AI calls run untraced.
 */
export async function shutdownAiTelemetry(): Promise<void> {
  const current = state();
  current.shutdown = true;
  current.init = undefined;
  const sdk = current.sdk;
  current.sdk = undefined;
  current.processor = undefined;
  current.enabled = false;
  if (sdk) await sdk.shutdown();
}

/**
 * Runs an AI operation as a trace when nothing is active, or joins the
 * existing trace when a higher-level operation already opened one. No-ops to
 * a direct call when Langfuse is not configured, so the existing tests and
 * local setups without keys behave exactly as before.
 */
export async function withAiTrace<T>(options: AiTraceOptions<T>, fn: () => Promise<T>): Promise<T> {
  if (!(await ensureAiTelemetry())) return fn();

  // An enclosing operation (the scan pipeline, an unknown-link scrape) already
  // owns the trace; its model calls nest under it as generation observations.
  if (getActiveSpanId() !== undefined) return fn();

  return propagateAttributes(
    {
      traceName: options.name,
      ...(options.tags ? { tags: options.tags } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
    },
    () =>
      startActiveObservation(options.name, async (span) => {
        span.update({
          ...(options.input !== undefined ? { input: options.input } : {}),
          ...(options.metadata ? { metadata: options.metadata } : {}),
        });
        try {
          const result = await fn();
          span.update({ output: options.getOutput ? options.getOutput(result) : result });
          return result;
        } catch (error) {
          span.update({
            level: "ERROR",
            statusMessage: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      }),
  );
}
