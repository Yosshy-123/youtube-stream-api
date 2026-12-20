'use strict';
// YouTube Stream API — speed-first, zero dependencies.
// GET /api/stream?id=VIDEO_ID returns the fetched adaptive
// streams as one JSON document, grouped by kind (streams.js
// owns ordering; for audio, pick by track, not position alone).
//
// Route roles are in clients.js; when each route runs is
// service.js's rules, stated there only.
//
// This file wires src/ together and owns the HTTP lifecycle
// (listen, timeouts, warmup, shutdown).

const http = require('node:http');
const https = require('node:https');
const config = require('./src/config');
const { createAgent } = require('./src/agent');
const { createPlayerClient } = require('./src/player');
const { createSessionProvider, fetchSession } = require('./src/session');
const { limitConcurrency } = require('./src/limit');
const { createTtlCache } = require('./src/cache');
const { createStreamService } = require('./src/service');
const { createHandler, jsonResponseHeaders } = require('./src/app');

// HTTP lifecycle bounds (design choices). Ordered
// keepAlive < headers < request, so no bound caps an earlier
// phase; receiving only, so a fully received request waiting
// in the upstream queue is never reaped by them.
const KEEP_ALIVE_TIMEOUT_MS = 75_000;
const HEADERS_TIMEOUT_MS = 80_000;
const REQUEST_TIMEOUT_MS = 90_000;
// Reap stalled connections near their deadline.
const CONNECTIONS_CHECKING_INTERVAL_MS = 5_000;
const SHUTDOWN_SWEEP_INTERVAL_MS = 100;
const SHUTDOWN_GRACE_MS = 10_000;

// Socket pool sized from the admitted player fetches plus
// the session pool, with two spare, so neither queues behind
// the other in normal operation (design choice).
const agent = createAgent(
  config.httpsProxy,
  config.upstreamConcurrency + config.sessionPoolSize + 2
);
const limitedPlayer = limitConcurrency(
  createPlayerClient({
    agent,
    apiKey: config.apiKey,
    timeoutMs: config.upstreamTimeoutMs,
    requestImpl: https.request,
    maxInFlightDecodedBytes: config.maxInFlightDecodedBytes,
    maxHeaderSizeBytes: config.maxHeaderSizeBytes,
  }),
  config.upstreamConcurrency
);
// One call shape across service.js, the limiter and the
// player client: the options object carries the queue-drop
// signal and the lane; the player reads the signal from it.
const fetchPlayer = (id, client, resolveSession, options) =>
  limitedPlayer([id, client, resolveSession, options], options);
const cache = createTtlCache({
  ttlMs: config.cacheTtlMs,
  maxEntries: config.cacheMaxEntries,
  maxCharge: config.cacheMaxCharge,
});
const session = createSessionProvider({
  agent,
  poolSize: config.sessionPoolSize,
  maxAgeMs: config.sessionMaxAgeMs,
  fetchImpl: (agent) => fetchSession(agent, config.maxHeaderSizeBytes),
});
const service = createStreamService({
  fetchPlayer,
  cache,
  session,
  retryDelaysMs: config.retryDelaysMs,
  refusalCooldownMs: config.refusalCooldownMs,
  failureCacheMs: config.failureCacheMs,
  longFailureCacheMs: config.longFailureCacheMs,
  failureCacheMaxEntries: config.failureCacheMaxEntries,
  failureCacheMaxCharge: config.failureCacheMaxCharge,
  generationMaxEntries: config.bodyCacheMaxEntries,
});

const handler = createHandler(service, {
  bodyCacheMaxEntries: config.bodyCacheMaxEntries,
  bodyCacheMaxCharge: config.bodyCacheMaxCharge,
});

// In-flight count per socket, for shutdown. Pipelined requests
// count individually; a socket is idle only at zero.
const sockets = new Set();
const inFlight = new Map();
let shuttingDown = false;
const destroyIfIdle = (socket) => {
  if ((inFlight.get(socket) ?? 0) === 0) socket.destroy();
};
// Count one response until its emitter settles ('close', or
// 'finish'/'close' first for the raw CONNECT answer).
function trackInFlight(socket, emitter, event = 'close') {
  inFlight.set(socket, (inFlight.get(socket) ?? 0) + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const remaining = (inFlight.get(socket) ?? 1) - 1;
    if (remaining > 0) inFlight.set(socket, remaining);
    else inFlight.delete(socket);
    if (shuttingDown && remaining === 0) {
      // Next tick, after an already-received pipelined request
      // has registered its own count.
      setImmediate(() => destroyIfIdle(socket));
    }
  };
  emitter.once(event, release);
  if (event !== 'close') emitter.once('close', release);
}
function handleRequest(req, res) {
  trackInFlight(req.socket, res);
  // Last resort for a rejection escaping the handler: destroy
  // this connection rather than risk an unhandled rejection.
  const destroyConnection = () => {
    res.destroy();
    req.socket.destroy();
  };
  handler(req, res).catch(destroyConnection);
}
// Pinned (config.js) so NODE_OPTIONS cannot move the 431
// boundary.
const server = http.createServer({ maxHeaderSize: config.maxHeaderSizeBytes }, handleRequest);
server.on('connection', (socket) => {
  sockets.add(socket);
  socket.once('close', () => {
    sockets.delete(socket);
    inFlight.delete(socket);
  });
  if (shuttingDown) socket.destroy();
});
// No request body is ever read, so Expect: 100-continue gets
// the final response directly. Judgment order is the
// handler's (path, method, id); a declared body closes the
// connection after the response (app.js).
server.on('checkContinue', handleRequest);
// CONNECT is the exception: always 405 with Allow: GET, and
// the connection closes — there is no tunnel to hand over.
server.on('connect', (req, socket) => {
  // Counted, so shutdown does not destroy the socket mid-flush.
  trackInFlight(socket, socket, 'finish');
  const startedAt = process.hrtime.bigint();
  const body = JSON.stringify({ error: 'method not allowed' });
  socket.on('error', () => {});
  // Same JSON headers as the handler's (app.js), spelled onto
  // the raw socket; no Date is added for us here.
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
server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
server.headersTimeout = HEADERS_TIMEOUT_MS;
server.requestTimeout = REQUEST_TIMEOUT_MS;
server.connectionsCheckingInterval = CONNECTIONS_CHECKING_INTERVAL_MS;
// A listen failure is a startup error: log and exit non-zero.
// Once listening, the handler is replaced — a later server
// error is not a listen failure and must not take a serving
// process down.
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
  // failed bind spends no session fetches. No player fetch is
  // spent on warmup.
  for (let i = 0; i < config.sessionPoolSize; i++) session.get();
});

// Shutdown: stop accepting, let in-flight responses finish,
// and destroy idle sockets — including ones that sent nothing
// or never completed headers, which closeIdleConnections alone
// leaves. A response finishing during shutdown destroys its
// socket once its count reaches zero (trackInFlight, rechecked
// next tick); the sweep backstops sockets that go idle without
// that transition. After the grace period, or on a second
// signal, exit immediately (code 0). Intervals are design
// choices.
function shutdown() {
  if (shuttingDown) process.exit(0);
  shuttingDown = true;
  server.close(() => process.exit(0));
  const sweepIdle = () => {
    server.closeIdleConnections();
    for (const socket of sockets) destroyIfIdle(socket);
  };
  sweepIdle();
  // Unref'd, like the force-exit timer: the listening server
  // and any live sockets hold the process; these only bound
  // the shutdown wait.
  const sweep = setInterval(sweepIdle, SHUTDOWN_SWEEP_INTERVAL_MS);
  sweep.unref();
  setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
}
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, shutdown);
}
