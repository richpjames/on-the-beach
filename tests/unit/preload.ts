// Preloaded before any unit test module (see bunfig.toml). The drizzle db
// module binds to DATABASE_PATH at first import, and test files that set the
// env var themselves do so too late when another test file has already
// imported the db module. Without this, unit tests fall back to the real
// `on_the_beach.db` in the repo root and leave rows behind, breaking later
// runs (UNIQUE constraints) and polluting dev data.
import { join } from "node:path";
import { tmpdir } from "node:os";
import { beforeEach } from "bun:test";
import { clearScrapeCache } from "../../app/scrape-cache";

// The scrape cache is process-wide, and several files scrape the same fixture
// URL with different mocked answers — one file's cached scrape would otherwise
// be served to the next file's test. Every test starts with an empty cache;
// the 409→re-post pair a cache test exercises happens inside one test.
beforeEach(() => {
  clearScrapeCache();
});

if (!process.env.DATABASE_PATH) {
  process.env.DATABASE_PATH = join(
    tmpdir(),
    `on-the-beach-unit-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
  );
}

// server/musicbrainz.ts paces every outbound request through a shared gate so
// the two background sweeps together stay inside MusicBrainz's ~1 req/s. Unit
// tests mock `fetch`, so the pacing buys nothing and costs a second per call.
if (process.env.OTB_MB_MIN_REQUEST_GAP_MS === undefined) {
  process.env.OTB_MB_MIN_REQUEST_GAP_MS = "0";
}

// server/discogs.ts has the same gate for Discogs' 60 req/min, and the same
// reasoning applies. Note the default gap is non-zero whenever a token is
// present, and `.env` is loaded automatically — so without this a developer
// with DISCOGS_PAT set sees a slow suite and one without does not.
if (process.env.OTB_DISCOGS_MIN_REQUEST_GAP_MS === undefined) {
  process.env.OTB_DISCOGS_MIN_REQUEST_GAP_MS = "0";
}

// Both provider gates retry 503/429 with a backoff ladder ([2s, 5s, 12s] in
// production — the ladder the eval measured). Tests mock fetch, so a retry
// costs nothing to serve and the ladder would only burn wall-clock.
if (process.env.OTB_PROVIDER_RETRY_BACKOFF_MS === undefined) {
  process.env.OTB_PROVIDER_RETRY_BACKOFF_MS = "0,0,0";
}

// The background-enrichment queue spaces dispatches with a gap plus jitter.
// Tests that fire a dispatcher (e.g. scheduleAppleMusicBackfill, which has no
// OTB_DISABLE_EXTERNAL_LOOKUPS guard) would otherwise leave a pending timer
// behind for the next test file in the same process. Collapse both to zero so
// the queue drains through microtasks only.
if (process.env.OTB_ENRICHMENT_QUEUE_MIN_GAP_MS === undefined) {
  process.env.OTB_ENRICHMENT_QUEUE_MIN_GAP_MS = "0";
}
if (process.env.OTB_ENRICHMENT_QUEUE_MAX_JITTER_MS === undefined) {
  process.env.OTB_ENRICHMENT_QUEUE_MAX_JITTER_MS = "0";
}
