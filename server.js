'use strict';
// YouTube Stream API — speed-first, zero dependencies.
//
//   GET /api/stream?id=VIDEO_ID -> one JSON document describing every
//   stream of the video, grouped by kind:
//     streams.video    - video-only tracks, 144p..2160p, best first
//     streams.audio    - audio-only tracks, primary track first
//                        (surround entries carry track: null), then
//                        the other tracks, best first in each group;
//                        pick an audio entry by its track, not by
//                        position alone.
//
// This file only wires the modules in src/ together and starts listening:
//   config   - environment and constants
//   clients  - the Innertube client definitions (VISIONOS +
//              ANDROID_VR as adaptive co-primaries whose formats are
//              merged, IOS as VISIONOS's fallback, IOS_PRODUCER as
//              the final fallback)
//   agent    - keep-alive agent (+ proxy tunnel)
//   player   - the Innertube player request
//   session  - the visitor-session pool
//   pot      - the optional PO token provider
//   limit    - the upstream concurrency limiter
//   cache    - TTL cache for player responses
//   streams  - pure shaping of player responses into the API payload
//   service  - parallel fetch with merged adaptive primaries, session
//              refresh/retry with backoff, refusal cooldown,
//              payload assembly
//   app      - HTTP routing / validation / JSON responses

const http = require('http');
const config = require('./src/config');
const { createAgent } = require('./src/agent');
const { createPlayerClient } = require('./src/player');
const { createSessionProvider } = require('./src/session');
const { createPotProvider } = require('./src/pot');
const { limitConcurrency } = require('./src/limit');
const { createTtlCache } = require('./src/cache');
const { createStreamService } = require('./src/service');
const { createHandler } = require('./src/app');

const agent = createAgent(config.httpsProxy);
const fetchPlayer = limitConcurrency(
  createPlayerClient({
    agent,
    apiKey: config.apiKey,
    timeoutMs: config.upstreamTimeoutMs,
  }),
  config.upstreamConcurrency
);
const cache = createTtlCache({ ttlMs: config.cacheTtlMs, maxEntries: config.cacheMaxEntries });
const session = createSessionProvider({ agent, poolSize: config.sessionPoolSize, maxAgeMs: config.sessionMaxAgeMs });
const pot = createPotProvider({ url: config.potProviderUrl, timeoutMs: config.potTimeoutMs, softTimeoutMs: config.potSoftTimeoutMs });
const service = createStreamService({
  fetchPlayer,
  cache,
  session,
  pot,
  retryDelaysMs: config.retryDelaysMs,
  refusalCooldownMs: config.refusalCooldownMs,
  negativeCacheMs: config.negativeCacheMs,
  goneCacheMs: config.goneCacheMs,
});

// Boot warmup (fire-and-forget): establish the visitor session so
// the first real request skips the session fetch. No player fetch
// is spent on warmup — upstream requests are the scarce resource.
for (let i = 0; i < config.sessionPoolSize; i++) session.get().catch(() => {});

const server = http.createServer(createHandler(service, { bodyCacheTtlMs: config.cacheTtlMs }));
server.keepAliveTimeout = 75_000; // let API clients reuse their connection across calls
server.headersTimeout = 80_000;
server.requestTimeout = 60_000;
server.listen(config.port, () => console.log(`youtube-stream-api listening on :${config.port}`));

// Graceful shutdown: stop accepting, let in-flight responses finish,
// and drop idle keep-alive sockets so the process can exit.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
