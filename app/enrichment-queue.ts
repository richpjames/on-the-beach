// ---------------------------------------------------------------------------
// Paced queue for background enrichment
//
// Picking N releases off a roundup creates N items at once, and each item
// fires several fire-and-forget enrichments: a secondary-link lookup, notes
// enrichment, a suggestion prefetch and (via ingest) an Apple Music backfill.
// MusicBrainz already serialises its own outbound requests through a shared
// gate (adapters/musicbrainz/index.ts), but the catalogue searches (iTunes /
// Spotify / Qobuz), the YouTube fallback and the artwork/label page scrapes
// are not: a 30-item burst lands them all at once and risks throttling plus
// wasted duplicate work. This queue paces *when* that background work runs — a
// concurrency cap plus a little jitter between dispatches — without changing
// *whether* it runs. The callers keep their own skip rules (not least the
// `OTB_DISABLE_EXTERNAL_LOOKUPS` no-op); the queue only spaces the work that
// is already going to happen.
//
// The shape mirrors the MusicBrainz gate: a tail-chained promise spaces the
// dispatches, and a failure never wedges the queue — the job's rejection is
// still delivered to the caller that enqueued it, while the tail swallows it
// so the next job starts anyway.
//
// The queue is a factory so its pacing logic can be tested on a private
// instance. The app shares one default queue (below), but a unit test must not
// inherit the slots held by another file's fire-and-forget jobs: bun runs the
// whole suite in one process, and an enrichment still in flight from an earlier
// file would otherwise occupy a slot and skew the concurrency assertions.
// ---------------------------------------------------------------------------

export type EnrichmentJob<T = unknown> = () => Promise<T> | T;

const sleep = (ms: number): Promise<void> =>
  ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

/** A non-negative number from an env var, or `fallback` when unset/unparseable. */
function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** How many enrichment jobs may run at once. */
function maxConcurrent(): number {
  const cap = Math.floor(envNumber("OTB_ENRICHMENT_QUEUE_CONCURRENCY", 3));
  return cap >= 1 ? cap : 1;
}

/** The minimum gap between one dispatch and the next. */
function minGapMs(): number {
  return envNumber("OTB_ENRICHMENT_QUEUE_MIN_GAP_MS", 250);
}

/** The upper bound of the random jitter added on top of the gap. */
function maxJitterMs(): number {
  return envNumber("OTB_ENRICHMENT_QUEUE_MAX_JITTER_MS", 500);
}

// The gap plus a random jitter: a burst scatters over a few hundred
// milliseconds rather than stampeding. With both collapsed to zero (tests) the
// delay is a no-op, so the queue drains through microtasks with no timers left
// behind to leak into a neighbouring test file.
function dispatchDelayMs(): number {
  return minGapMs() + (maxJitterMs() > 0 ? Math.random() * maxJitterMs() : 0);
}

interface Waiter {
  job: () => unknown;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

export interface EnrichmentQueue {
  /**
   * Run `job` through the paced queue, resolving with its value when it
   * finishes and rejecting when it throws. The caller sees its own failure and
   * logs it exactly as before; the queue swallows the same failure internally
   * so it never wedges.
   */
  enqueue<T>(job: EnrichmentJob<T>): Promise<T>;
}

/** A fresh paced queue with its own slots, waiting line and dispatch tail. */
export function createEnrichmentQueue(): EnrichmentQueue {
  let activeCount = 0;
  const waiters: Waiter[] = [];

  // The tail the next dispatch chains on. It resolves once the previous
  // dispatch's *delay* has elapsed, so starts are spaced — it never waits on a
  // job's completion, which is what the concurrency cap is for.
  let dispatchTail: Promise<void> = Promise.resolve();

  function drain(): void {
    while (activeCount < maxConcurrent() && waiters.length > 0) {
      const waiter = waiters.shift()!;
      activeCount += 1;
      scheduleStart(waiter);
    }
  }

  function scheduleStart(waiter: Waiter): void {
    const delay = dispatchDelayMs();
    // Spaced from the previous dispatch's delay, not the previous job's
    // completion: a slow job must not hold the next slot back.
    const start = dispatchTail.then(() => sleep(delay));
    dispatchTail = start;

    start
      .then(() => waiter.job())
      .then(
        (value) => {
          activeCount -= 1;
          waiter.resolve(value);
          drain();
        },
        (err) => {
          // A rejected job still frees its slot and lets the next one run — the
          // queue's job is spacing, not retrying, and a wedged job must not hold
          // the gate shut for everyone behind it. The rejection still reaches the
          // caller through its own promise.
          activeCount -= 1;
          waiter.reject(err);
          drain();
        },
      );
  }

  function enqueue<T>(job: EnrichmentJob<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      waiters.push({
        job: job as () => unknown,
        resolve: resolve as (value: unknown) => void,
        reject: reject as (err: unknown) => void,
      });
      drain();
    });
  }

  return { enqueue };
}

// The one queue the app shares, so a burst of enrichments is paced across all
// callers rather than each caller pacing its own.
const defaultQueue = createEnrichmentQueue();

export const enqueueEnrichment = defaultQueue.enqueue;
