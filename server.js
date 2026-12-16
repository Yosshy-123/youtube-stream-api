'use strict';
// YouTube Stream API — speed-first, zero dependencies.
//
//   GET /api/stream?id=VIDEO_ID -> one JSON document describing every
//   stream of the video, grouped by kind:
//     streams.video    - video-only tracks, usually 144p..2160p, best first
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
//   decode   - shared Content-Encoding decoding for upstream bodies
//   drain    - bounded draining of non-200 upstream error bodies
//   errors   - HTTP-status errors and client-disconnect aborts
//   hostname - well-formed DNS hostname validation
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
const cache = createTtlCache({ ttlMs: config.cacheTtlMs, maxEntries: config.cacheMaxEntries, maxBytes: config.cacheMaxBytes });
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
  bodyCacheTtlMs: config.cacheTtlMs,
});

// Boot warmup (fire-and-forget): establish the visitor session so
// the first real request skips the session fetch. No player fetch
// is spent on warmup — upstream requests are the scarce resource.
for (let i = 0; i < config.sessionPoolSize; i++) session.get().catch(() => {});

const handler = createHandler(service, { bodyCacheMaxBytes: config.bodyCacheMaxBytes });

// In-flight requests per socket, for shutdown: a socket is only
// idle when its count reaches zero. Pipelined requests on one
// socket are each counted, so the socket stays open until every
// response on it has finished.
const sockets = new Set();
const inFlight = new Map(); // socket -> in-flight request count
let shuttingDown = false;
const destroyIfIdle = (socket) => {
  if ((inFlight.get(socket) ?? 0) === 0) socket.destroy();
};
function handleRequest(req, res) {
  const socket = req.socket;
  if (socket) {
    inFlight.set(socket, (inFlight.get(socket) ?? 0) + 1);
    res.once('close', () => {
      const remaining = (inFlight.get(socket) ?? 1) - 1;
      if (remaining > 0) inFlight.set(socket, remaining);
      else inFlight.delete(socket);
      if (shuttingDown && remaining === 0) {
        // Recheck on the next tick: a pipelined request already
        // received on this socket registers its own count first,
        // and only a socket still idle then is closed.
        setImmediate(() => destroyIfIdle(socket));
      }
    });
  }
  handler(req, res);
}
// maxHeaderSize is pinned to the documented 16KiB: left to the
// runtime default, an operator's NODE_OPTIONS could silently
// move the 431 boundary the API document states.
const server = http.createServer({ maxHeaderSize: 16_384 }, handleRequest);
server.on('connection', (socket) => {
  sockets.add(socket);
  socket.once('close', () => {
    sockets.delete(socket);
    inFlight.delete(socket);
  });
  if (shuttingDown) socket.destroy();
});
// This API never reads a request body, so an Expect: 100-continue
// request is answered with its final response directly instead of
// a 100 that invites a body nobody reads. The handler judges the
// request as usual (405 for a non-GET, the payload for a GET) and
// closes the connection when a body was declared.
server.on('checkContinue', handleRequest);
// CONNECT names no endpoint here: it is answered 405 with
// Allow: GET, like any other non-GET method, and the connection
// closes — there is no tunnel to hand the socket to.
server.on('connect', (req, socket) => {
  const startedAt = process.hrtime.bigint();
  const body = JSON.stringify({ error: 'method not allowed' });
  socket.on('error', () => {});
  socket.end(
    [
      'HTTP/1.1 405 Method Not Allowed',
      'Content-Type: application/json; charset=utf-8',
      'Cache-Control: no-store',
      'X-Content-Type-Options: nosniff',
      'X-Cache: MISS',
      'Vary: Accept-Encoding',
      `X-Response-Time: ${(Number(process.hrtime.bigint() - startedAt) / 1e6).toFixed(1)}ms`,
      'Allow: GET',
      `Content-Length: ${Buffer.byteLength(body)}`,
      `Date: ${new Date().toUTCString()}`,
      'Connection: close',
      '',
      body,
    ].join('\r\n')
  );
});
// Ordered keepAlive < headers < request, so each bound is the
// one that actually applies to its phase: an idle reused socket
// is kept 75s, a fresh connection gets 80s to deliver its
// headers, and the whole request (headers plus any body) 90s.
// A requestTimeout below headersTimeout would silently cap the
// header wait at the smaller value. These bounds cover receiving
// the request only: once a request has arrived in full, neither
// timeout cuts the handler — a request waiting in the upstream
// concurrency queue (which has no wait cap) is not reaped by
// them, however long the queue takes.
server.keepAliveTimeout = 75_000; // let API clients reuse their connection across calls
server.headersTimeout = 80_000;
server.requestTimeout = 90_000;
// Check connection timeouts every few seconds instead of the 30s
// default, so a stalled connection is reaped near its deadline
// rather than up to half a minute past it.
server.connectionsCheckingInterval = 5_000;
// A listen failure (port already in use, permission denied) is a
// startup error: log it and exit non-zero instead of crashing on
// an unhandled 'error' event or, worse, running without a socket.
// Once listening, that handler is replaced: a later server error
// is not a listen failure and must neither be reported as one nor
// take a serving process down.
const onListenError = (err) => {
  console.error(`youtube-stream-api failed to listen on :${config.port}: ${err.message}`);
  process.exit(1);
};
server.once('error', onListenError);
server.listen(config.port, () => {
  server.removeListener('error', onListenError);
  server.on('error', (err) => console.error(`youtube-stream-api server error: ${err.message}`));
  console.log(`youtube-stream-api listening on :${config.port}`);
});

// Graceful shutdown: stop accepting, let in-flight responses
// finish, and close every socket with no request in flight —
// idle keep-alive sockets, sockets that sent nothing yet, and
// sockets whose headers never completed (closeIdleConnections
// alone leaves the last two). As each in-flight response
// finishes, its socket is closed the same way (see
// handleRequest), so the process exits as soon as the last
// response is done; the periodic sweep is a backstop for any
// socket that becomes idle without that transition. A response
// still unfinished after 10s is cut off by the force-exit timer.
// A second signal, of either kind, forces immediate exit with
// the same code the force-exit timer uses: repeating the signal
// is the operator saying not to wait out the grace period.
function shutdown() {
  if (shuttingDown) process.exit(0);
  shuttingDown = true;
  server.close(() => process.exit(0));
  server.closeIdleConnections?.();
  for (const socket of sockets) destroyIfIdle(socket);
  const sweep = setInterval(() => {
    server.closeIdleConnections?.();
    for (const socket of sockets) destroyIfIdle(socket);
  }, 100);
  sweep.unref();
  setTimeout(() => process.exit(0), 10_000).unref();
}
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, shutdown);
}
