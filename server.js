'use strict';
// YouTube Stream API — speed-first, zero dependencies.
//
//   GET /api/stream?id=VIDEO_ID -> one JSON document with the
//   adaptive streams that could be fetched, grouped by kind:
//     streams.video - video-only tracks, best first
//     streams.audio - audio-only tracks. The leading group mixes
//                     the default track with track: null entries
//                     (surround, or a single track / no track info
//                     from the source) by bitrate, best first;
//                     other tracks follow, grouped by track with
//                     groups ordered by their best bitrate.
//                     Pick by track, not by position alone.
//   Fetch routes: VISIONOS and ANDROID_VR are co-primaries whose
//   formats are merged; IOS takes over only when VISIONOS fails,
//   and IOS_PRODUCER runs only when every adaptive route fails.
//
// This file wires the src/ modules together and owns the HTTP
// server lifecycle (listen, timeouts, warmup, shutdown); the
// module map is in docs/architecture.md.

const http = require('node:http');
const config = require('./src/config');
const { createAgent } = require('./src/agent');
const { createPlayerClient } = require('./src/player');
const { createSessionProvider } = require('./src/session');
const { limitConcurrency } = require('./src/limit');
const { createTtlCache } = require('./src/cache');
const { createStreamService } = require('./src/service');
const { createHandler, jsonResponseHeaders } = require('./src/app');

const agent = createAgent(config.httpsProxy);
const limitedPlayer = limitConcurrency(
  createPlayerClient({
    agent,
    apiKey: config.apiKey,
    timeoutMs: config.upstreamTimeoutMs,
  }),
  config.upstreamConcurrency
);
// service.js hands the limiter its queue-drop signal and lane
// explicitly, in one options object; the player client itself
// takes the signal as a plain argument.
const fetchPlayer = (id, client, resolveSession, { signal, priority }) =>
  limitedPlayer([id, client, resolveSession, signal], { signal, priority });
const cache = createTtlCache({ ttlMs: config.cacheTtlMs, maxEntries: config.cacheMaxEntries, maxBytes: config.cacheMaxBytes });
const session = createSessionProvider({ agent, poolSize: config.sessionPoolSize, maxAgeMs: config.sessionMaxAgeMs });
const service = createStreamService({
  fetchPlayer,
  cache,
  session,
  retryDelaysMs: config.retryDelaysMs,
  refusalCooldownMs: config.refusalCooldownMs,
  failureCacheMs: config.failureCacheMs,
  goneCacheMs: config.goneCacheMs,
  bodyCacheTtlMs: config.cacheTtlMs,
});

const handler = createHandler(service, {
  bodyCacheMaxEntries: config.bodyCacheMaxEntries,
  bodyCacheMaxBytes: config.bodyCacheMaxBytes,
});

// In-flight requests per socket, for shutdown: pipelined
// requests are counted individually, and a socket is idle only
// when its count reaches zero.
const sockets = new Set();
const inFlight = new Map(); // socket -> in-flight request count
let shuttingDown = false;
const destroyIfIdle = (socket) => {
  if ((inFlight.get(socket) ?? 0) === 0) socket.destroy();
};
// Count one in-flight response on a socket until its emitter
// settles ('close' for a normal response; 'finish' or 'close',
// whichever first, for a CONNECT answer written to the socket
// itself). Shutdown destroys only sockets whose count is zero.
function trackInFlight(socket, emitter, event = 'close') {
  if (!socket) return;
  inFlight.set(socket, (inFlight.get(socket) ?? 0) + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const remaining = (inFlight.get(socket) ?? 1) - 1;
    if (remaining > 0) inFlight.set(socket, remaining);
    else inFlight.delete(socket);
    if (shuttingDown && remaining === 0) {
      // Recheck next tick, after any pipelined request already
      // received has registered its own count.
      setImmediate(() => destroyIfIdle(socket));
    }
  };
  emitter.once(event, release);
  if (event !== 'close') emitter.once('close', release);
}
function handleRequest(req, res) {
  trackInFlight(req.socket, res);
  // The handler answers its own failures; this is only the
  // last resort for a rejection escaping it, so one such
  // request destroys its connection instead of surfacing as
  // an unhandled rejection that can take the process down.
  const destroyConnection = () => {
    try {
      res.destroy();
    } catch {
      // Destroying a dead response is best-effort only.
    }
    req.socket?.destroy();
  };
  try {
    handler(req, res).catch(destroyConnection);
  } catch {
    destroyConnection();
  }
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
// This API never reads a request body, so Expect: 100-continue
// gets the final response directly, not a 100 inviting a body.
// The handler judges as usual, in order: unknown path 404, then
// non-GET 405, then a bad id 400. A declared body closes the
// connection after the response.
server.on('checkContinue', handleRequest);
// CONNECT is the exception to that order: always 405 with
// Allow: GET, whatever path it names, and the connection closes
// — there is no tunnel to hand the socket to.
server.on('connect', (req, socket) => {
  // Counted like any other response: a shutdown starting while
  // this answer is still flushing must not destroy the socket
  // under it as idle.
  trackInFlight(socket, socket, 'finish');
  const startedAt = process.hrtime.bigint();
  const body = JSON.stringify({ error: 'method not allowed' });
  socket.on('error', () => {});
  // The same headers the handler's JSON responses carry
  // (app.js), spelled onto the raw socket: there is no
  // ServerResponse here to writeHead on, and no Date header
  // is added for us.
  const headers = jsonResponseHeaders(startedAt, Buffer.byteLength(body), {
    closeConnection: true,
    extraHeaders: { Allow: 'GET' },
  });
  socket.end(
    [
      'HTTP/1.1 405 Method Not Allowed',
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      `Date: ${new Date().toUTCString()}`,
      '',
      body,
    ].join('\r\n')
  );
});
// Ordered keepAlive (75s idle reuse) < headers (80s) < request
// (90s, headers plus body), so no bound silently caps an earlier
// phase. They cover receiving only: a fully received request
// waiting in the uncapped upstream queue is never reaped by them.
server.keepAliveTimeout = 75_000;
server.headersTimeout = 80_000;
server.requestTimeout = 90_000;
// Reap stalled connections near their deadline, not up to the
// 30s default checking interval past it.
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
  // Warm the session pool only after listening succeeds, so a
  // process that fails to bind spends no upstream session
  // fetches (the scarce resource) on its way out. Fire-and-
  // forget, and no player fetch is spent on warmup.
  for (let i = 0; i < config.sessionPoolSize; i++) session.get().catch(() => {});
});

// Graceful shutdown: stop accepting, let in-flight responses
// finish, and destroy every idle socket — including ones that
// sent nothing or never completed headers, which
// closeIdleConnections alone leaves. Finished responses close
// their socket via handleRequest; the sweep backstops any socket
// that goes idle without that transition. After 10s, or on a
// second signal of either kind, exit immediately (code 0).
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
