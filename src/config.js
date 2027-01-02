'use strict';
// Wiring configuration: the values server.js injects
// into the modules it builds. server.js is the only
// production reader; no src/ module imports this file.
// Environment variables are read only here, and only
// PORT, CACHE_TTL_MS and HTTPS_PROXY (plus https_proxy,
// checked only to reject it below).
// Values server.js injects — the port, proxy and API-key
// wiring, shared bounds, every cache budget, and mechanism
// values tests substitute at smaller scales — live here; a
// value fixed inside one module's own mechanism lives with
// that module.
//
// A set-but-invalid env var fails startup rather than silently
// running with a different value. Unset/empty takes the
// default. Numeric values are digits only, as spelled: a
// sign, fraction, exponent or surrounding whitespace is a
// mistyped setting, not another spelling to read.
// One digits-only reading for both numeric variables; each
// caller states its default, range judgment and message.
const parseDigitsEnv = (raw, fallback, isValid, message) => {
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!isValid(value)) throw new Error(message);
  return value;
};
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

module.exports = {
  // One header-size bound for every header-parsing site
  // (design choice), injected by server.js into the
  // inbound server and the upstream requests
  // (player.js/session.js), so an operator's NODE_OPTIONS
  // cannot silently move it. The proxy CONNECT head is
  // parsed by hand in agent.js under its own cap, not
  // this one.
  maxHeaderSizeBytes: 16_384,
  port: parseDigitsEnv(
    process.env.PORT,
    8_080,
    (port) => port >= 1 && port <= 65_535,
    'PORT must be an integer between 1 and 65535'
  ),
  // Digits only, like PORT; zero is invalid, not a way to
  // disable the cache. No ceiling here: an entry's retention is
  // also bounded by the stream URLs' stated lifetime
  // (service.js).
  cacheTtlMs: parseDigitsEnv(
    process.env.CACHE_TTL_MS,
    7_200_000,
    (v) => Number.isFinite(v) && v >= 1,
    'CACHE_TTL_MS must be a positive integer number of milliseconds'
  ),
  // Entry-count caps and counted-size budgets for the
  // three caches below (design choices): a budget bounds
  // counted size (cache.js), not a measured heap.
  cacheMaxEntries: 1_000,
  cacheMaxCharge: 192 * 1_024 * 1_024,
  bodyCacheMaxEntries: 1_000,
  bodyCacheMaxCharge: 64 * 1_024 * 1_024,
  failureCacheMaxEntries: 1_000,
  failureCacheMaxCharge: 8 * 1_024 * 1_024,
  // Per-fetch total deadline (session resolution, headers and
  // body); queue wait is outside it. Design choice: headroom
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
  // background replacement deletes the exact entry its round
  // recorded, and a success fetched at/after an entry deletes
  // that route's entry; LRU eviction can end it early.
  failureCacheMs: 15_000,
  // Long failure window (design choice): restricted answers
  // (IOS_PRODUCER's included), and -- when both main routes
  // and ANDROID answer 404 (gone confirmed) -- those three
  // routes' 404 entries; IOS and IOS_PRODUCER entries are
  // excluded on those grounds. Same deletions/LRU can drop
  // one early.
  longFailureCacheMs: 60_000,
  // Session pool (design choice). Both slots can carry the same
  // visitor id; a flag on that id then poisons both.
  sessionPoolSize: 2,
  // Slot ages are staggered from this span (session.js) so the
  // pool does not expire at once (design choice). An expired
  // session keeps being served during background re-mint, and
  // if that fails.
  sessionMaxAgeMs: 6 * 3_600_000,
  // Backoff before each session-replacement retry attempt,
  // the first included. Design choice.
  retryDelaysMs: [250, 750],
  // Refusal cooldown (service.js): pauses session-replacement retry
  // amplification after a refusal-dominated round. Design choice.
  refusalCooldownMs: 20_000,
  httpsProxy,
  // Public client key sent with player requests; not a secret
  // and not an operator credential.
  apiKey: 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8',
};
