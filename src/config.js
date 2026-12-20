'use strict';
// Wiring configuration: the values server.js injects into the
// modules it builds. server.js is the only production reader; no src/
// module imports this file. Environment variables are read
// only here, and only PORT, CACHE_TTL_MS and HTTPS_PROXY
// (plus https_proxy, checked only to reject it below).
// A constant used by one module's own mechanism, and needed
// by no other module, lives with that module; shared bounds
// and every cache budget live here.
//
// A set-but-invalid env var fails startup rather than silently
// running with a different value. Unset/empty takes the
// default. Numeric values are digits only, as spelled: a
// sign, fraction, exponent or surrounding whitespace is a
// mistyped setting, not another spelling to read.
const DIGITS_RE = /^\d+$/;
// One digits-only reading for both numeric variables; each
// caller states its default, range judgment and message.
const parseDigitsEnv = (raw, fallback, isValid, message) => {
  if (!raw) return fallback;
  const value = DIGITS_RE.test(raw) ? Number(raw) : NaN;
  if (!isValid(value)) throw new Error(message);
  return value;
};
const parsePort = (raw) =>
  parseDigitsEnv(
    raw,
    8_080,
    (port) => port >= 1 && port <= 65_535,
    'PORT must be an integer between 1 and 65535'
  );

// Validated when the agent is created at startup (agent.js): a
// malformed value fails there, not silently into direct
// connections. Only the uppercase name is read as the setting;
// a non-empty lowercase https_proxy with no uppercase value is
// a startup error, not a silent direct connection. Where the
// environment itself folds case (Windows), a lowercase
// spelling sets that same variable before this code runs, so
// that case cannot arise there.
const httpsProxy = process.env.HTTPS_PROXY || null;
if (!httpsProxy && process.env.https_proxy) {
  throw new Error(
    'https_proxy is set but HTTPS_PROXY is not; set HTTPS_PROXY (uppercase) instead'
  );
}

const CACHE_TTL_DEFAULT_MS = 7_200_000;

// Digits only, like PORT; zero is invalid, not a way to
// disable the cache. No ceiling here: an entry's retention is
// also bounded by the stream URLs' stated lifetime
// (service.js).
const parseCacheTtlMs = (raw) =>
  parseDigitsEnv(
    raw,
    CACHE_TTL_DEFAULT_MS,
    (v) => Number.isFinite(v) && v >= 1,
    'CACHE_TTL_MS must be a positive integer number of milliseconds'
  );

module.exports = {
  // One header-size bound for every header-parsing site,
  // injected by server.js into the inbound server and the
  // upstream requests (player.js/session.js), so an
  // operator's NODE_OPTIONS cannot silently move it. The
  // proxy CONNECT head is parsed by hand in agent.js under
  // its own cap, not this one.
  maxHeaderSizeBytes: 16_384,
  port: parsePort(process.env.PORT),
  cacheTtlMs: parseCacheTtlMs(process.env.CACHE_TTL_MS),
  cacheMaxEntries: 1_000,
  // Counted-size budgets beside the entry-count caps bound
  // retained memory when entries are far larger than normal.
  // The charge definition is cache.js's entryCharge: key
  // length plus estimateCharge(value). Entry caps and
  // budgets are design choices.
  cacheMaxCharge: 192 * 1_024 * 1_024,
  bodyCacheMaxEntries: 1_000,
  bodyCacheMaxCharge: 64 * 1_024 * 1_024,
  failureCacheMaxEntries: 1_000,
  failureCacheMaxCharge: 8 * 1_024 * 1_024,
  // Per-fetch total deadline (headers and body); queue wait and
  // session resolution are outside it. Design choice: headroom
  // for a slow fetch, bounding how long a hung one stalls.
  upstreamTimeoutMs: 3_000,
  // Design choice: slots for parallel main routes, fallbacks and
  // retries of several rounds, bounding upstream pressure.
  upstreamConcurrency: 12,
  // Budget for the decoded chunks all in-flight player fetches
  // retain together (player.js charges retained chunks only).
  // Actual bytes, unlike the counted cache charges above.
  // Design choice.
  maxInFlightDecodedBytes: 32 * 1_024 * 1_024,
  // Failure window (design choice). Exceptions: the
  // session-replacement retry bypasses its own entry; a landed
  // background replacement or later success deletes it; expiry
  // or LRU eviction can end it early.
  failureCacheMs: 15_000,
  // Long failure window (design choice): restricted answers,
  // and — when both main routes answer 404 — the main routes' and
  // IOS's failure entries, expiries aligned to the latest of
  // them. IOS_PRODUCER's entry is excluded. Alignment can
  // extend an entry past this span from its own failure moment;
  // LRU eviction can still drop one early.
  longFailureCacheMs: 60_000,
  // Session pool (design choice). Both slots can carry the same
  // visitor id; a flag on that id then poisons both.
  sessionPoolSize: 2,
  // Slot ages are staggered from this span (session.js) so the
  // pool does not expire at once. An expired session keeps being
  // served during background re-mint, and if that fails.
  sessionMaxAgeMs: 6 * 3_600_000,
  // Backoff between session-replacement retries; service.js adds
  // jitter. Design choice.
  retryDelaysMs: [250, 750],
  // Refusal cooldown (service.js): pauses session-replacement retry
  // amplification after a refusal-dominated round. Design choice.
  refusalCooldownMs: 20_000,
  httpsProxy,
  // Public client key sent with player requests; not a secret
  // and not an operator credential.
  apiKey: 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8',
};
