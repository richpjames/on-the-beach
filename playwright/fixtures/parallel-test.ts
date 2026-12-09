import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test as base, expect } from "@playwright/test";

const SERVER_BASE_PORT = parseConfiguredBasePort(process.env.PLAYWRIGHT_SERVER_BASE_PORT);
const SERVER_START_TIMEOUT_MS = 90_000;
const SERVER_START_MAX_ATTEMPTS = 5;

type WorkerFixtures = {
  workerBaseURL: string;
};

/**
 * The parallel-worker test, with optional server-env overrides. The defaults
 * blank the Apple Music credentials so every run sees the preview-iframe
 * player, like CI does; a spec that needs the MusicKit transport (see
 * applemusic-test.ts) passes its own credentials and gets its own workers —
 * the override never leaks into the default test's workers.
 */
export function testWithEnv(extraEnv: NodeJS.ProcessEnv = {}) {
  return base.extend<{}, WorkerFixtures>({
    workerBaseURL: [
      async ({ playwright }, use, workerInfo) => {
        void playwright;
        const workerTempDir = mkdtempSync(
          join(
            tmpdir(),
            `on-the-beach-playwright-${workerInfo.parallelIndex}-${workerInfo.workerIndex}-`,
          ),
        );
        const databasePath = join(workerTempDir, "worker.db");
        const env = {
          ...process.env,
          NODE_ENV: "test",
          DATABASE_PATH: databasePath,
          // Block server-side calls to external lookup APIs (iTunes etc.) so
          // tests never depend on third-party availability or timing.
          OTB_DISABLE_EXTERNAL_LOOKUPS: "1",
          // The wire-level share flow (/api/ingest/link) authenticates against
          // this key; a fixed test value lets specs exercise it end to end.
          INGEST_API_KEY: "test-ingest-key",
          // MusicKit being configured replaces the Apple Music preview iframe
          // with the SDK transport. Blank any credentials carried over from the
          // surrounding machine so every run sees the same player, like CI does.
          APPLE_MUSIC_TEAM_ID: "",
          APPLE_MUSIC_KEY_ID: "",
          APPLE_MUSIC_PRIVATE_KEY: "",
          ...extraEnv,
        };

        clearDatabaseFiles(databasePath);
        await runCommand(["adapters/db/seed.ts"], env);
        const preferredPort =
          SERVER_BASE_PORT === null ? null : SERVER_BASE_PORT + workerInfo.workerIndex;
        const { port, server } = await startWorkerServer(env, preferredPort);

        try {
          await use(`http://127.0.0.1:${port}`);
        } finally {
          await stopServer(server);
          clearDatabaseFiles(databasePath);
          rmSync(workerTempDir, { recursive: true, force: true });
        }
      },
      { scope: "worker", timeout: 120_000 },
    ],

    contextOptions: async ({ contextOptions, workerBaseURL }, use) => {
      await use({
        ...contextOptions,
        baseURL: workerBaseURL,
      });
    },

    request: async ({ playwright, workerBaseURL }, use) => {
      const request = await playwright.request.newContext({
        baseURL: workerBaseURL,
        // Direct API calls from tests have no browser Origin header; sending a
        // same-origin one satisfies the CSRF check (see server/csrf.ts).
        extraHTTPHeaders: {
          origin: workerBaseURL,
        },
      });
      await use(request);
      await request.dispose();
    },
  });
}

export const test = testWithEnv();

export { expect };

function parseConfiguredBasePort(value: string | undefined): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function clearDatabaseFiles(databasePath: string): void {
  for (const suffix of ["", "-shm", "-wal"]) {
    rmSync(`${databasePath}${suffix}`, { force: true });
  }
}

function collectLogs(server: ChildProcess): () => string {
  const chunks: string[] = [];
  server.stdout?.on("data", (chunk: Buffer | string) => chunks.push(chunk.toString()));
  server.stderr?.on("data", (chunk: Buffer | string) => chunks.push(chunk.toString()));
  return () => chunks.join("");
}

async function runCommand(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const child = spawn("bun", args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const logs = collectLogs(child);
  const [exitCode] = await once(child, "exit");

  if (exitCode !== 0) {
    throw new Error(`Command failed: bun ${args.join(" ")}\n${logs()}`);
  }
}

async function startWorkerServer(
  baseEnv: NodeJS.ProcessEnv,
  preferredPort: number | null,
): Promise<{ port: number; server: ChildProcess }> {
  const attemptedPorts = new Set<number>();
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < SERVER_START_MAX_ATTEMPTS; attempt += 1) {
    const port = await getNextWorkerPort(preferredPort, attemptedPorts);
    attemptedPorts.add(port);
    const env = {
      ...baseEnv,
      PORT: String(port),
      // adapter-node assumes https when ORIGIN is unset; the CSRF origin
      // check and cookie security flags need the real (http) origin.
      ORIGIN: `http://127.0.0.1:${port}`,
    };

    const server = spawn("bun", ["build/index.js"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const logs = collectLogs(server);

    try {
      await waitForServer(`http://127.0.0.1:${port}/api/music-items`, SERVER_START_TIMEOUT_MS);
      return { port, server };
    } catch (error) {
      const message = `Failed to start worker server on port ${port}: ${(error as Error).message}\n${logs()}`;
      await stopServer(server);
      lastError = new Error(message);

      if (!isRetryablePortFailure(message)) {
        throw lastError;
      }
    }
  }

  throw lastError ?? new Error("Failed to start worker server");
}

async function getNextWorkerPort(
  preferredPort: number | null,
  attemptedPorts: Set<number>,
): Promise<number> {
  if (preferredPort !== null && !attemptedPorts.has(preferredPort)) {
    return preferredPort;
  }

  for (;;) {
    const port = await getAvailablePort();
    if (!attemptedPorts.has(port)) {
      return port;
    }
  }
}

async function getAvailablePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.unref();

    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        probe.close();
        reject(new Error("Failed to determine available port"));
        return;
      }

      const { port } = address;
      probe.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(port);
      });
    });
  });
}

function isRetryablePortFailure(message: string): boolean {
  return (
    (message.includes("Is port") && message.includes("in use")) || message.includes("EADDRINUSE")
  );
}

async function waitForServer(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch {
      // Retry until timeout while the worker server boots.
    }

    await delay(250);
  }

  throw new Error(`Timed out waiting for ${url}`);
}

async function stopServer(server: ChildProcess): Promise<void> {
  if (server.exitCode !== null) {
    return;
  }

  server.kill("SIGTERM");

  let termTimerId: ReturnType<typeof setTimeout>;
  const termTimeout = new Promise<"timeout">((resolve) => {
    termTimerId = setTimeout(() => resolve("timeout"), 5_000);
  });
  const result = await Promise.race([once(server, "exit"), termTimeout]);
  clearTimeout(termTimerId!);

  if (result === "timeout" && server.exitCode === null) {
    server.kill("SIGKILL");

    let killTimerId: ReturnType<typeof setTimeout>;
    const killTimeout = new Promise<"timeout">((resolve) => {
      killTimerId = setTimeout(() => resolve("timeout"), 5_000);
    });
    await Promise.race([once(server, "exit"), killTimeout]);
    clearTimeout(killTimerId!);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
