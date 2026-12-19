'use strict';
// Central configuration. Within the server, environment
// variables are read only here, and only PORT, CACHE_TTL_MS and
// HTTPS_PROXY; every other value below is a fixed constant.

const { isNumericText } = require('./numeric');

// A set-but-invalid env var fails startup rather than silently
// running with a different value. Unset/empty takes the
// default; values are read exactly as spelled.
const parsePort = (raw) => {
  if (!raw) return 8_080;
  const port = isNumericText(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return port;
};

// Validated when the agent is created at startup (agent.js): a
// malformed value fails there, not silently into direct
// connections. Only the uppercase name is read; where the
// environment itself folds case (Windows), a lowercase
// spelling sets that same variable before this code runs.
const httpsProxy = process.env.HTTPS_PROXY || null;

const CACHE_TTL_DEFAULT_MS = 7_200_000;

// Plain numeric spelling only (numeric.js); zero/negative is
// invalid, not a way to disable the cache. No ceiling here: an
// entry's retention is also bounded by the stream URLs' stated
// lifetime (service.js).
const parseCacheTtlMs = (raw) => {
  if (!raw) return CACHE_TTL_DEFAULT_MS;
  const v = isNumericText(raw) ? Number(raw) : NaN;
  if (!Number.isFinite(v) || v < 1) {
    throw new Error('CACHE_TTL_MS must be a positive number of milliseconds');
  }
  return v;
};

module.exports = {
  // Pinned at every header-parsing site (the inbound server in
  // server.js, the upstream requests in player.js/session.js),
  // so an operator's NODE_OPTIONS cannot silently move the
  // bound. The proxy CONNECT head is parsed by hand in agent.js
  // under its own cap, not this one.
  maxHeaderSizeBytes: 16_384,
  port: parsePort(process.env.PORT),
  cacheTtlMs: parseCacheTtlMs(process.env.CACHE_TTL_MS),
  cacheMaxEntries: 1_000,
  // Byte budgets beside the entry-count caps bound retained
  // memory when entries are far larger than normal. Entry caps
  // and budgets are design choices.
  cacheMaxBytes: 192 * 1_024 * 1_024,
  bodyCacheMaxEntries: 1_024,
  bodyCacheMaxBytes: 64 * 1_024 * 1_024,
  // Per-fetch total deadline (headers and body); queue wait and
  // session resolution are outside it. Design choice: headroom
  // for a slow fetch, bounding how long a hung one stalls.
  upstreamTimeoutMs: 3_000,
  // Design choice: slots for parallel primaries, fallbacks and
  // retries of several rounds, bounding upstream pressure.
  upstreamConcurrency: 12,
  // Failure window (design choice). Exceptions: the
  // session-refresh retry bypasses its own entry; a landed
  // background replacement or later success deletes it; expiry
  // or LRU eviction can end it early.
  failureCacheMs: 15_000,
  // Long failure window (design choice): restricted answers,
  // and — when both primaries answer 404 — the primaries' and
  // IOS's failure entries, expiries aligned to the latest of
  // them. IOS_PRODUCER's entry is excluded. Alignment can
  // extend an entry past this span from its own failure moment;
  // LRU eviction can still drop one early.
  goneCacheMs: 60_000,
  // Session pool (design choice). Both slots can carry the same
  // visitor id; a flag on that id then poisons both.
  sessionPoolSize: 2,
  // Slot ages are staggered from this span (session.js) so the
  // pool does not expire at once. An expired session keeps being
  // served during background re-mint, and if that fails.
  sessionMaxAgeMs: 6 * 3_600_000,
  // Backoff between session-refresh retries; service.js adds
  // jitter. Design choice.
  retryDelaysMs: [250, 750],
  // Refusal cooldown (service.js): pauses session-refresh retry
  // amplification after a refusal-dominated round. Design choice.
  refusalCooldownMs: 20_000,
  httpsProxy,
  // Public client key sent with player requests; not a secret
  // and not an operator credential.
  apiKey: 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8',
};
