'use strict';
// Central configuration. Environment variables are read here and nowhere else.

const { parseProxyUrl } = require('./agent');
const { parsePotProviderUrl } = require('./pot');

// A malformed numeric env var must fall back to the default, never
// become NaN (a NaN cache TTL would silently make entries immortal).
// A value that overflows to Infinity ("1e999") is a huge number,
// not a malformed one: it passes through as Infinity and the
// caller's ceiling clamps it, like any other over-large value.
const numEnv = (name, fallback) => {
  const raw = process.env[name];
  if (typeof raw !== 'string' || !/^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(raw)) return fallback;
  const n = Number(raw);
  return n > 0 ? n : fallback;
};

// PORT is the exception: a set-but-invalid value is an operator
// error, and silently listening on a different port than the one
// configured is worse than not starting at all.
const parsePort = (raw) => {
  if (raw === undefined || raw.trim() === '') return 8080;
  const text = raw.trim();
  const port = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return port;
};

// Stream URLs live about 21540s, so a longer cache TTL only serves
// dead URLs; the configured value is clamped to that ceiling. The
// default keeps a cached answer well inside that lifetime.
const CACHE_TTL_DEFAULT_MS = 7_200_000; // 2 hours
const CACHE_TTL_MAX_MS = 21_540_000;

// The proxy and PO-provider URLs are validated at startup: a
// malformed value must fail loudly here, not degrade silently into
// direct connections or token-less requests.
const httpsProxy = process.env.HTTPS_PROXY?.trim() || null; // uppercase only; lowercase variants are ignored
if (httpsProxy) parseProxyUrl(httpsProxy);
const potProviderUrl = process.env.POT_PROVIDER_URL?.trim() || null; // optional bgutil PO token provider, e.g. http://127.0.0.1:4416
if (potProviderUrl) parsePotProviderUrl(potProviderUrl);

module.exports = {
  port: parsePort(process.env.PORT),
  // Floored to whole ms; a value that floors below 1 (e.g. 0.5) is
  // invalid like 0, not a way to disable the cache.
  cacheTtlMs: (() => { const v = Math.floor(numEnv('CACHE_TTL_MS', CACHE_TTL_DEFAULT_MS)); return v >= 1 ? Math.min(v, CACHE_TTL_MAX_MS) : CACHE_TTL_DEFAULT_MS; })(),
  cacheMaxEntries: 1_000,
  // Byte budgets beside the entry-count caps: a normal entry is
  // tens of KB, so neither budget is reached in normal operation
  // (1,000 route entries and 256 bodies at normal sizes retain
  // well under half the total); they exist so entries far larger
  // than normal — thousands of formats, long URLs — cannot grow
  // retained memory without bound. Route and body budgets sum to
  // 256MiB.
  cacheMaxBytes: 192 * 1024 * 1024,
  bodyCacheMaxBytes: 64 * 1024 * 1024,
  upstreamTimeoutMs: 3_000, // per-fetch total deadline, headers and body: a hung primary must not stall the response when the other primary already answered (normal fetch ~200ms, observed tail ~800ms)
  upstreamConcurrency: 12, // measured knee for 20-video bursts (8 has a bad tail, 16 no better, 24 worse)
  negativeCacheMs: 15_000, // a failed client fetch is not retried for the same video inside this window
  goneCacheMs: 60_000, // both primaries 404: the video is gone, do not re-ask upstream inside this window
  // Bot-wall resilience (see session.js / service.js / pot.js):
  sessionPoolSize: 2, // rotating visitor sessions; one flagged session poisons only its own requests
  sessionMaxAgeMs: 6 * 3_600_000, // sessions are re-minted after 6h, like a browser's would age out
  retryDelaysMs: [250, 750], // backoff between session-refresh retries (+ up to 100ms jitter)
  refusalCooldownMs: 20_000, // after a request dominated by refusals, the refresh/retry amplification pauses this long (service.js layer 5)
  httpsProxy,
  potProviderUrl,
  potTimeoutMs: 15_000, // hard cap for one token fetch (a cold provider can take seconds)
  potSoftTimeoutMs: 800, // requests never wait longer than this for a token; it lands in cache for next time
  videoIdRe: /^[A-Za-z0-9_-]{11}$/,
  apiKey: 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8', // public Innertube key
};
