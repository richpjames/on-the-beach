import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createEnrichmentQueue, type EnrichmentQueue } from "../../app/enrichment-queue";

const CONCURRENCY = "OTB_ENRICHMENT_QUEUE_CONCURRENCY";
const MIN_GAP = "OTB_ENRICHMENT_QUEUE_MIN_GAP_MS";
const MAX_JITTER = "OTB_ENRICHMENT_QUEUE_MAX_JITTER_MS";

let before: Record<string, string | undefined>;

// A private queue per test. The app shares one queue, but bun runs the whole
// suite in a single process: a fire-and-forget enrichment still in flight from
// an earlier file holds a slot in the shared queue, which would otherwise skew
// these concurrency assertions (and a failed assertion here used to leave a
// gate un-released, wedging every later test in the file). A fresh instance is
// immune to both.
let queue: EnrichmentQueue;

beforeEach(() => {
  before = {
    [CONCURRENCY]: process.env[CONCURRENCY],
    [MIN_GAP]: process.env[MIN_GAP],
    [MAX_JITTER]: process.env[MAX_JITTER],
  };
  queue = createEnrichmentQueue();
});

afterEach(() => {
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  mock.restore();
});

function setQueue(opts: { concurrency?: number; gap?: number; jitter?: number }): void {
  if (opts.concurrency !== undefined) process.env[CONCURRENCY] = String(opts.concurrency);
  if (opts.gap !== undefined) process.env[MIN_GAP] = String(opts.gap);
  if (opts.jitter !== undefined) process.env[MAX_JITTER] = String(opts.jitter);
}

/** One macrotask turn: flushes the microtasks queued so far. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("enqueueEnrichment", () => {
  test("never runs more than the concurrency cap at once", async () => {
    setQueue({ concurrency: 2, gap: 0, jitter: 0 });

    let running = 0;
    let max = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const makeJob = () => async () => {
      running += 1;
      max = Math.max(max, running);
      await gate;
      running -= 1;
    };

    const done = Promise.all([1, 2, 3, 4].map(() => queue.enqueue(makeJob())));
    await tick();
    await tick();

    // Four jobs queued, cap is two: exactly two are in flight, no more.
    expect(running).toBe(2);
    expect(max).toBe(2);

    release();
    await done;
    expect(max).toBe(2);
    expect(running).toBe(0);
  });

  test("drains without any timer when gap and jitter are zero", async () => {
    setQueue({ concurrency: 3, gap: 0, jitter: 0 });

    const setTimeoutSpy = spyOn(globalThis, "setTimeout");
    let ran = false;

    await queue.enqueue(async () => {
      ran = true;
    });

    expect(ran).toBe(true);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  test("defers a dispatch when a gap is set", async () => {
    setQueue({ concurrency: 1, gap: 20, jitter: 0 });

    let ran = false;
    const done = queue.enqueue(async () => {
      ran = true;
    });

    // Flush microtasks: the job still must not have run — the gap's timer is
    // what gates it, not the promise chain.
    await Promise.resolve();
    await Promise.resolve();
    expect(ran).toBe(false);

    await done;
    expect(ran).toBe(true);
  });

  test("a rejected job frees its slot and doesn't wedge the queue", async () => {
    setQueue({ concurrency: 1, gap: 0, jitter: 0 });

    const order: string[] = [];
    const failing = queue.enqueue(async () => {
      order.push("fail");
      throw new Error("boom");
    });
    const passing = queue.enqueue(async () => {
      order.push("pass");
    });

    await expect(failing).rejects.toThrow("boom");
    await passing;
    expect(order).toEqual(["fail", "pass"]);
  });

  test("runs jobs in the order they were enqueued", async () => {
    setQueue({ concurrency: 1, gap: 0, jitter: 0 });

    const order: number[] = [];
    await Promise.all(
      [1, 2, 3].map((n) =>
        queue.enqueue(async () => {
          order.push(n);
        }),
      ),
    );
    expect(order).toEqual([1, 2, 3]);
  });

  test("resolves with the job's own value", async () => {
    setQueue({ concurrency: 1, gap: 0, jitter: 0 });
    await expect(queue.enqueue(() => "done")).resolves.toBe("done");
  });
});
