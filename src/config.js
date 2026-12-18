'use strict';
// Central configuration. Environment variables are read here and nowhere else.

const { parseProxyUrl } = require('./agent');
const { isNumericText } = require('./numeric');
const { MAX_STREAM_URL_LIFETIME_SECONDS } = require('./url-lifetime');

// A set-but-invalid env var is an operator error: silently
// running with a different value than the one configured is
// worse than not starting at all. Unset and empty values take
// the default; values are read exactly as spelled.
const parsePort = (raw) => {
  if (!raw) return 8080;
  const port = isNumericText(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return port;
};

// The proxy URL is validated at startup: a malformed value must
// fail loudly here, not degrade silently into direct connections.
const httpsProxy = process.env.HTTPS_PROXY || null; // uppercase only; lowercase variants are ignored
if (httpsProxy) parseProxyUrl(httpsProxy);

// The configured cache TTL is clamped to the stream URL lifetime
// (url-lifetime.js); the default keeps a cached answer well
// inside it.
const CACHE_TTL_DEFAULT_MS = 7_200_000;
const CACHE_TTL_MAX_MS = MAX_STREAM_URL_LIFETIME_SECONDS * 1_000;

// An unsigned integer spelling only (numeric.js); 0 is invalid,
// not a way to disable the cache. An over-long value is clamped
// to the ceiling like any other value past it.
const parseCacheTtlMs = (raw) => {
  if (!raw) return CACHE_TTL_DEFAULT_MS;
  const v = isNumericText(raw) ? Number(raw) : NaN;
  if (Number.isNaN(v) || v < 1) {
    throw new Error('CACHE_TTL_MS must be a positive number of milliseconds');
  }
  return Math.min(v, CACHE_TTL_MAX_MS);
};

module.exports = {
  port: parsePort(process.env.PORT),
  cacheTtlMs: parseCacheTtlMs(process.env.CACHE_TTL_MS),
  cacheMaxEntries: 1_000,
  // Byte budgets beside the entry-count caps: unreachable at normal
  // entry sizes (tens of KB); they bound retained memory when
  // entries are far larger than normal.
  cacheMaxBytes: 192 * 1024 * 1024,
  bodyCacheMaxEntries: 1_024,
  bodyCacheMaxBytes: 64 * 1024 * 1024,
  // Per-fetch total deadline (headers and body); queue wait and
  // session resolution are outside it, bounded separately. The
  // value is design headroom: generous for a slow fetch, while
  // still bounding how long a hung primary can stall a response.
  upstreamTimeoutMs: 3_000,
  // Design trade-off: enough slots for the parallel primaries,
  // fallbacks and retries of several rounds at once, while
  // bounding the concurrent pressure put on the upstream.
  upstreamConcurrency: 12,
  // A failed fetch is not retried for the same video inside this
  // window, in principle. The session-refresh retry bypasses its
  // own entry, a landed background replacement or a later success
  // deletes it, and expiry or LRU eviction can end it early.
  failureCacheMs: 15_000,
  // Both primaries 404: the primaries and IOS failure records
  // last this long, whatever IOS answered, with expiries aligned
  // to the latest of the three (service.js). LRU eviction can
  // still drop a record before the window ends.
  goneCacheMs: 60_000,
  // Bot-wall resilience (session.js / service.js).
  // Rotating sessions; both slots can carry the same visitor id,
  // in which case a flag on that id poisons both.
  sessionPoolSize: 2,
  // Slots expire staggered (6h and 4.5h) so the pool does not
  // expire all at once. An expired session keeps being served
  // during background re-mint, and stays in use if that fails.
  sessionMaxAgeMs: 6 * 3_600_000,
  retryDelaysMs: [250, 750], // backoff between session-refresh retries (+ up to 100ms jitter)
  // After a refusal-dominated round, the refusal cooldown in
  // service.js pauses session-refresh retry amplification.
  refusalCooldownMs: 20_000,
  httpsProxy,
  apiKey: 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8', // public Innertube key
};
