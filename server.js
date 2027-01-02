'use strict';
// YouTube Stream API — speed-first, zero dependencies.
// GET /api/stream?id=VIDEO_ID returns the fetched adaptive
// streams as one JSON document, grouped by kind (streams.js
// owns ordering; for audio, pick by track, not position alone).
//
// Route roles are in clients.js; when each route runs is
// service.js's rules.
//
// This file wires src/ together and owns the HTTP lifecycle
// (listen, timeouts, warmup, shutdown).

// Settings are environment variables only (docs/configuration.md);
// an argument would otherwise be silently ignored, leaving the
// operator believing a setting took effect that did not.
if (process.argv.length > 2) {
  console.error('usage: node server.js');
  process.exit(1);
}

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
// keepAlive < headers < request, so no receiving bound caps
// an earlier phase. A tracked response additionally settles
// within the settle bound below, queue wait and flush
// included, so a fully received request is not held without
// bound by the upstream queue or by a client that stops
// reading.
const KEEP_ALIVE_TIMEOUT_MS = 75_000;
// Advertised in Keep-Alive; the buffer
// is the extra idle time before the socket is actually
// closed. The per-socket request cap bounds how many
// pipelined requests one connection can turn into retained
// handler, coalescing and limiter state. Node's own cap
// counts HTTP/1.1 only, so handleRequest counts every
// request it handles toward the same cap. The buffer span
// and the cap are design choices; the cap is not a bound
// on inbound connections or on the server-wide wait queue.
const KEEP_ALIVE_TIMEOUT_BUFFER_MS = 1_000;
const MAX_REQUESTS_PER_SOCKET = 128;
const HEADERS_TIMEOUT_MS = 80_000;
const REQUEST_TIMEOUT_MS = 90_000;
// Inbound connections held at once, idle ones included;
// past it Node destroys the excess connection unanswered.
// Together with the per-socket request cap and the handler
// admission cap (app.js, held to each answer's flush), this
// bounds the sockets, records, retained request state and
// retained answer bodies a connection flood can hold.
// Design choice.
const MAX_CONNECTIONS = 512;
// A tracked response (handler, 417 or raw answer) that has
// not settled within this span of its arrival -- still
// queued upstream, still flushing to a client that stopped
// reading, or still deferred behind an earlier response --
// has its socket destroyed, aborting its handler wait
// through the response close. Design choice, stated at the
// receiving bound's span.
const RESPONSE_SETTLE_TIMEOUT_MS = 90_000;
// Receiving deadlines are checked at this interval, so a
// disconnection can lag by it; the shutdown grace bounds
// how long in-flight responses may finish after a signal.
// Design choices.
const CONNECTIONS_CHECKING_INTERVAL_MS = 5_000;
const SHUTDOWN_GRACE_MS = 10_000;

const agent = createAgent(
  config.httpsProxy,
  config.upstreamConcurrency,
  config.sessionPoolSize
);
const fetchPlayer = limitConcurrency(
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
const cache = createTtlCache({
  ttlMs: config.cacheTtlMs,
  maxEntries: config.cacheMaxEntries,
  maxCharge: config.cacheMaxCharge,
});
const session = createSessionProvider({
  poolSize: config.sessionPoolSize,
  maxAgeMs: config.sessionMaxAgeMs,
  fetchImpl: () => fetchSession(agent, config.maxHeaderSizeBytes),
});
const service = createStreamService({
  fetchPlayer,
  cache,
  session,
  retryDelaysMs: config.retryDelaysMs,
  foregroundRefreshWaitMs: config.upstreamTimeoutMs,
  refusalCooldownMs: config.refusalCooldownMs,
  failureCacheMs: config.failureCacheMs,
  longFailureCacheMs: config.longFailureCacheMs,
  failureCacheMaxEntries: config.failureCacheMaxEntries,
  failureCacheMaxCharge: config.failureCacheMaxCharge,
});

const handler = createHandler(service, {
  bodyCacheMaxEntries: config.bodyCacheMaxEntries,
  bodyCacheMaxCharge: config.bodyCacheMaxCharge,
});

// Connected sockets mapped to their in-flight response
// count (count), the count of requests passed to the
// handler on the socket (handled, for the per-socket
// request cap), the send closure of a raw socket answer
// deferred behind earlier responses on the same socket
// (deferredRawAnswer, null while none waits: an answer
// sent at once, already sent, or discarded leaves it
// null; rawJsonAnswer), and whether a response that
// closes the connection is already queued on it
// (closeQueued), for shutdown and for pipelining order.
// handled rises only where handleRequest passes a
// request to the handler, after the Expect judgment: a
// 417 answer, a request discarded behind a closing
// response, and a raw socket answer do not raise it.
// count is separate: each in-flight response counts
// individually, a deferred raw answer from its arrival;
// a socket is idle only at zero. The entry is removed
// when the socket closes, discarding an answer still
// deferred; a
// raw answer destroys its socket once flushed
// (rawJsonAnswer), so that removal does not wait on a
// client FIN that sits unread behind the pause.
// Once a closing response is queued, answers pipelined
// behind it are never sent, so those requests are
// discarded unhandled and uncounted
// (discardBehindClosing) and raw answers behind it are
// discarded at arrival (rawJsonAnswer); the flag never
// clears. A foreign-Expect follower Node routes to
// checkExpectation is discarded uncounted the same way
// (expectationFailed). The closing response's own count
// holds shutdown open until that response settles
// (trackInFlight), which
// is not the socket closing itself.
const sockets = new Map();
let shuttingDown = false;
const destroyIfIdle = (socket) => {
  if (sockets.get(socket)?.count === 0) socket.destroy();
};
function socketState(socket) {
  let state = sockets.get(socket);
  if (!state) {
    sockets.set(socket, state = { count: 0, handled: 0, deferredRawAnswer: null, closeQueued: false });
  }
  return state;
}
// Count one response until it settles: the response
// 'close' for handler and 417 answers, 'finish'/'close'
// whichever first for the raw socket answer. The count
// falls at that settle, not at the socket closing itself.
// A deferred raw answer discarded by the socket closing
// is never sent. Its release does run -- the socket's
// 'close' fires it -- but the connection's close listener,
// registered first, has already nulled the deferred
// answer and deleted the entry, so the release returns on
// the entry mismatch below and the count does not fall;
// there is no entry left to count down. When a
// release leaves only the deferred raw answer counted,
// every earlier response on the socket has settled and the
// deferred answer is due.
function trackInFlight(socket, emitter, event = 'close') {
  const state = socketState(socket);
  state.count++;
  // Unref'd: the socket itself holds the process while the
  // response is outstanding; this only bounds its holding.
  const settleTimer = setTimeout(
    () => socket.destroy(),
    RESPONSE_SETTLE_TIMEOUT_MS
  ).unref();
  let released = false;
  const release = () => {
    // A raw answer registers both 'finish' and 'close', so
    // release runs twice for it; the count falls once.
    if (released) return;
    released = true;
    clearTimeout(settleTimer);
    // The socket already closed and its entry is gone (or
    // replaced); there is nothing left to count down, send
    // a deferred answer on, or destroy.
    if (sockets.get(socket) !== state) return;
    state.count--;
    if (state.deferredRawAnswer !== null && state.count === 1) {
      const send = state.deferredRawAnswer;
      state.deferredRawAnswer = null;
      send();
    }
    if (shuttingDown && state.count === 0) {
      // Next tick, after an already-received pipelined request
      // has registered its own count.
      setImmediate(() => destroyIfIdle(socket));
    }
  };
  emitter.once(event, release);
  if (event !== 'close') emitter.once('close', release);
}
// A request pipelined behind a closing response already
// queued on the socket is never answered, so it is
// discarded here: the handler never runs, no upstream
// round is spent, and it is not counted -- the closing
// response's own count holds shutdown open until that
// response settles (trackInFlight), as for a raw answer
// discarded behind it (rawJsonAnswer). The response is ended at
// once so Node's pipeline queue releases it instead of
// holding every follower until the socket closes, which
// a follower flood behind a stalled closing response
// otherwise accumulates without bound and then spends
// seconds releasing. The one exception is a raw answer
// deferred behind earlier responses: ending this response
// would flush an empty 200 ahead of that answer, so it is
// left unended and closes with the socket. Reading is
// paused while a raw answer waits (rawJsonAnswer), so a
// follower behind it is not parsed in the first place;
// this covers one already in the parser when the answer
// was queued. Counting such a follower would also block
// the deferred answer, which is sent when the count falls
// to its own one (trackInFlight).
function discardBehindClosing(req, res) {
  if (socketState(req.socket).deferredRawAnswer === null) res.end();
}
function handleRequest(req, res) {
  const state = socketState(req.socket);
  if (state.closeQueued) {
    discardBehindClosing(req, res);
    return;
  }
  // Expect is judged here, the one place every handler-bound
  // request passes. Node routes a foreign Expect to
  // checkExpectation and a list, parameter or duplicate form
  // containing 100-continue to checkContinue, but an
  // HTTP/1.0 request with any Expect arrives as a plain
  // request, so judging only in those events would let the
  // HTTP/1.0 form spend an upstream round. Only the lone
  // 100-continue is met -- letter case aside, the parser
  // having trimmed surrounding whitespace -- by answering
  // directly with no 100; anything else gets the 417,
  // spending no upstream round. CONNECT and upgrade never
  // reach here and keep their own answers whatever the
  // Expect value.
  const expect = req.headers.expect;
  if (expect !== undefined && expect.toLowerCase() !== '100-continue') {
    expectationFailed(req, res);
    return;
  }
  // Node closes the connection after a checkContinue
  // response that sends no 100, but res.shouldKeepAlive
  // does not say so synchronously. Mark it here, before
  // the handler runs, so a pipelined follower is discarded
  // instead of spending an upstream round on an answer
  // that can never reach the wire. HTTP/1.0 keep-alive
  // is answered normally and is not marked.
  if (expect !== undefined && req.httpVersion === '1.1') {
    res.shouldKeepAlive = false;
  }
  state.handled++;
  if (state.handled === MAX_REQUESTS_PER_SOCKET) {
    res.shouldKeepAlive = false;
  }
  trackInFlight(req.socket, res);
  // The handler answers and settles once that answer has
  // flushed or the connection has closed (its admission
  // slot is held to then, app.js), destroys the connection
  // itself when even the error answer fails, or returns
  // unanswered on a disconnect, and does not reject, so no
  // rejection handler rides here.
  handler(req, res);
  // The handler judges a closing response synchronously on
  // entry (a declared body, app.js; a client-requested close
  // is already on the response), so the flag is set before
  // any request pipelined behind this one is handled.
  if (!res.shouldKeepAlive) state.closeQueued = true;
}
// The 431 boundary is pinned here in both its parts so
// NODE_OPTIONS cannot move it: maxHeaderSize (config.js) is
// the size bound, and maxHeadersCount 0 below removes
// Node's header-count bound, so the size bound is the only
// one. The bound counts the URL length plus each header's
// name and value lengths (a value from its first byte that
// is not a space or tab, trailing spaces and tabs
// included), not the wire total: the method, version and
// separators are not counted, and neither are leading
// spaces or tabs in a value or empty lines before the
// request, so many small headers -- or those uncounted
// bytes -- can put the wire total past the bound, with
// only headersTimeout bounding the uncounted bytes.
// Acceptance is a counted size below the bound; reaching
// it is the 431. The same counted bound, over the reason
// phrase instead of the URL, applies to upstream responses
// (player.js/session.js). Host is never judged here or in
// the handler, so requireHostHeader is off: a request
// without a Host header
// is judged like any other request (the handler, the 417
// answer, closeQueued) instead of getting Node's own empty
// 400. Inbound admission is bounded here and in app.js:
// connections by MAX_CONNECTIONS, handler executions and
// their retained answer bodies by app.js's admission cap
// (held to the flush), upstream execution by the
// concurrency limit, and receiving by the header bound, the
// per-socket request cap and the timeouts below. Per-caller
// rate admission for a public deployment still belongs to
// the reverse proxy in front (docs/deployment.md).
const server = http.createServer(
  { maxHeaderSize: config.maxHeaderSizeBytes, requireHostHeader: false },
  handleRequest
);
server.maxHeadersCount = 0;
server.maxRequestsPerSocket = MAX_REQUESTS_PER_SOCKET;
server.maxConnections = MAX_CONNECTIONS;
server.on('connection', (socket) => {
  const state = socketState(socket);
  // One error listener for the socket's whole life: a raw
  // answer (rawJsonAnswer) can detach the socket from the
  // parser, and one discarded behind a closing response
  // adds no listener of its own, so without this a client
  // that vanishes on such a socket would crash the process
  // with an unhandled socket error. Node's own socket error
  // handling for parser sockets runs alongside it.
  socket.on('error', () => {});
  socket.once('close', () => {
    // A raw answer still deferred behind an earlier response
    // is discarded with the socket it would have answered on.
    state.deferredRawAnswer = null;
    // Not pinned by a test: the map is internal, and the
    // only pins would be heap measurement or exposing it.
    sockets.delete(socket);
  });
  if (shuttingDown) socket.destroy();
});
// No request body is ever read, so a lone Expect:
// 100-continue gets the final response directly. Judgment
// order is the handler's (path, method, id); on this
// checkContinue (HTTP/1.1) path the connection closes
// after the response, with a declared body (app.js) and
// on a lone Expect alone alike. Node
// emits checkContinue not only for that lone value but also
// when 100-continue merely appears among other expectations
// or with parameters -- a list, a duplicate header (a
// repeated 100-continue included), 100-continue;foo=bar --
// so these requests go through handleRequest like any
// other, where the Expect value is judged (above).
server.on('checkContinue', handleRequest);
// Every other way a request can arrive, unless it is
// discarded behind a closing response, gets the same JSON
// answer shape as the handler's, spelled onto the raw socket
// (no Date is added for us here), and the connection closes:
// there is no tunnel, upgrade or parser state to hand over.
// These events fire as soon as the parser reads the request,
// even pipelined behind an earlier handler response still in
// flight on the same socket, so the answer is counted on
// arrival -- shutdown neither destroys the socket nor exits
// ahead of it -- and deferred until those earlier responses
// settle (trackInFlight), instead of ending the socket over
// them. Only the write is deferred: the answer text is
// built on arrival, so its X-Response-Time and Date are
// its generation time, as on the 417 path, and the
// pipelining wait is not counted as processing. If the
// socket closes first, the deferred answer is discarded
// with its entry; the socket's error listener rides from
// connection, so a client that vanishes while the answer
// waits cannot crash the process with an unhandled socket
// error. Reading is paused as soon as a raw answer is
// queued: bytes behind it -- the completion of a partial
// request that just timed out, followers, a client FIN --
// are not parsed or acted on before the answer is sent,
// so a follower cannot wedge or jump ahead of it and a
// half-closed client still receives the answers ahead of
// its FIN. Sending ends the socket and then destroys it
// once the answer has flushed. Ending alone would leave
// the socket and its entry in place after a normal client
// close wherever the client's FIN sits unread behind the
// pause: a plain clientError answer -- nothing unread
// behind it -- and any kind with unread bytes behind it,
// whose FIN is never reached. A plain CONNECT or upgrade
// answer does observe the FIN, so it does not need the
// destroy for that; the send is one shape for every kind
// all the same, and whatever arrived unread is discarded
// by that destroy. The cost is delivery: the flush is the
// kernel accepting the answer, not the client
// acknowledging or reading it, so destroying then can
// reset the connection and the answer can be lost unread
// even after the client kernel acknowledged it, when
// unread received data is what raises the reset; a client
// still sending can then get EPIPE and read zero bytes.
// The answer declares Connection: close, as the other
// closing paths do. The handler and
// 417 paths do not pause: Node resumes reading as their
// responses finish, so a pause there would not hold, and
// their followers are discarded as they arrive instead
// (discardBehindClosing, expectationFailed).
// A raw answer is itself a
// closing response, so once one is queued -- or any other
// closing response is -- a later raw answer on the socket
// can never be sent and is discarded at arrival, uncounted
// and with no listener added: queueing it would only
// accumulate answers and listeners behind a socket that
// is already closing, and discarding them when the first
// is sent would recurse once per queued answer. At most one raw
// answer is ever deferred on a socket. The discard itself
// is unpinned: no deterministic staging reaches a second
// raw answer behind a closing response (the parser stops
// at the first such form), so deleting the guard passes
// the suite; it stays because the flood shape it bounds
// is the one the handler path cannot pause.
function rawJsonAnswer(socket, code, message, errorCode, allowGet = false, omitBody = false) {
  // A call arriving on a socket that has already closed
  // must not recreate its entry: socketState would mint a
  // fresh one, trackInFlight would count this answer on
  // it, and no second close would ever remove it, so the
  // entry would stay for the life of the process. No
  // parser path has been observed to deliver such a call;
  // the guard is here because the cost of the shape, if
  // it ever arrives, is a permanent leak, and Node's own
  // clientError example likewise checks socket.writable
  // before writing. It guards arrival only: a deferred
  // answer whose socket dies while it waits is discarded
  // by the close listener, not re-judged at send time.
  if (!socket.writable) return;
  const state = socketState(socket);
  if (state.closeQueued) return;
  state.closeQueued = true;
  socket.pause();
  const startedAt = process.hrtime.bigint();
  const body = JSON.stringify({ error: message, code: errorCode });
  const headers = jsonResponseHeaders(startedAt, Buffer.byteLength(body), {
    cached: false,
    gzipped: false,
    closeConnection: true,
    allowGet,
  });
  const answer = [
    `HTTP/1.1 ${code} ${http.STATUS_CODES[code]}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    `Date: ${new Date().toUTCString()}`,
    '',
    // A HEAD upgrade answer carries the headers alone, with
    // the would-be body's Content-Length, as Node's own HEAD
    // handling does on the handler and 417 paths; the parser
    // failure answer below sends its body, the request there
    // not having been interpreted, so its method is unknown.
    omitBody ? '' : body,
  ].join('\r\n');
  trackInFlight(socket, socket, 'finish');
  const send = () => socket.end(answer, () => socket.destroy());
  // The count includes this answer, so anything past one is
  // an earlier response it must wait behind.
  if (state.count > 1) state.deferredRawAnswer = send;
  else send();
}
// CONNECT is 405 with Allow: GET, unless discarded behind
// a closing response: the method itself is not allowed here.
server.on('connect', (req, socket) => {
  rawJsonAnswer(socket, 405, 'method not allowed', 'method_not_allowed', true);
});
// An upgrade (WebSocket, h2c, ...) is not implemented and
// gets 501, unless discarded behind a closing response;
// the method may be GET, so this is not a 405. A HEAD
// upgrade answer omits the body (rawJsonAnswer).
server.on('upgrade', (req, socket) => {
  rawJsonAnswer(
    socket, 501, 'upgrade not supported', 'upgrade_not_supported',
    false, req.method === 'HEAD'
  );
});
// An Expect other than a lone 100-continue is not met,
// whether Node routed it to checkExpectation or
// handleRequest judged it (the HTTP/1.0 and checkContinue
// forms). The answer closes the connection: a body
// declared with it is never read, as on the handler path.
// Behind a closing response already queued, every form
// is discarded uncounted: the forms handleRequest judges
// are discarded there, and a checkExpectation follower
// is discarded below. Its 417 could never reach the
// wire, and answering it would queue one response per
// follower in Node's pipeline queue under a flood.
function expectationFailed(req, res) {
  const state = socketState(req.socket);
  if (state.closeQueued) {
    discardBehindClosing(req, res);
    return;
  }
  trackInFlight(req.socket, res);
  // The 417 closes the connection, so a request pipelined
  // behind it is never answered, even while this answer
  // still waits behind an earlier response on the socket:
  // an ordinary follower is discarded unhandled in
  // handleRequest, a CONNECT, upgrade or malformed
  // follower is discarded at arrival in rawJsonAnswer,
  // and a foreign-Expect follower is discarded above.
  state.closeQueued = true;
  res.shouldKeepAlive = false;
  const body = Buffer.from(JSON.stringify({ error: 'expectation failed', code: 'expectation_failed' }));
  res.writeHead(
    417,
    jsonResponseHeaders(process.hrtime.bigint(), body.length, {
      cached: false,
      gzipped: false,
      closeConnection: true,
      allowGet: false,
    })
  );
  res.end(body);
}
server.on('checkExpectation', expectationFailed);
// A request the parser cannot interpret never reaches the
// handler. The parser's own verdicts keep their status --
// 431 at the pinned header cap, 408 when receiving runs
// past requestTimeout (including while a handler wait is in
// flight on that socket) -- and everything else is a 400.
const CLIENT_ERROR_ANSWERS = {
  HPE_HEADER_OVERFLOW: [431, 'request header fields too large', 'headers_too_large'],
  ERR_HTTP_REQUEST_TIMEOUT: [408, 'request timeout', 'request_timeout'],
};
server.on('clientError', (err, socket) => {
  const [code, message, errorCode] =
    CLIENT_ERROR_ANSWERS[err.code] ?? [400, 'bad request', 'bad_request'];
  rawJsonAnswer(socket, code, message, errorCode);
});
server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
server.keepAliveTimeoutBuffer = KEEP_ALIVE_TIMEOUT_BUFFER_MS;
server.headersTimeout = HEADERS_TIMEOUT_MS;
server.requestTimeout = REQUEST_TIMEOUT_MS;
server.connectionsCheckingInterval = CONNECTIONS_CHECKING_INTERVAL_MS;
// A listen failure is a startup error: log and exit non-zero.
// Once listening, the handler is replaced: a later server
// error while the server is still listening is logged and
// serving continues, but an error that leaves it not
// listening, or a close nobody asked for, exits non-zero
// instead of leaving a process that holds its sockets and
// timers but serves nothing, which no supervisor restarts.
const onListenError = (err) => {
  console.error(`youtube-stream-api failed to listen on :${config.port}: ${err.message}`);
  process.exit(1);
};
server.once('error', onListenError);
server.on('close', () => {
  if (shuttingDown) return;
  console.error('youtube-stream-api server closed unexpectedly');
  process.exit(1);
});
server.listen(config.port, () => {
  server.removeListener('error', onListenError);
  server.on('error', (err) => {
    console.error(`youtube-stream-api server error: ${err.message}`);
    if (!server.listening && !shuttingDown) process.exit(1);
  });
  console.log(`youtube-stream-api listening on :${config.port}`);
  // Warm the session pool only after listening succeeds, so a
  // failed bind spends no session fetches. No player fetch is
  // spent on warmup.
  for (let i = 0; i < config.sessionPoolSize; i++) session.get();
});

// Shutdown: stop accepting, let in-flight responses finish,
// and destroy idle sockets. A socket that sent nothing, or
// never completed headers with no earlier response in
// flight, sits at count zero and is destroyed at once;
// incomplete headers behind an in-flight response sit at
// that response's count of one or more, so they are not
// destroyed by the first sweep and are discarded when the
// earlier response settles and the count reaches zero. A
// response settling during shutdown destroys its socket
// once its count reaches zero (trackInFlight, rechecked
// next tick), and a connection arriving during
// shutdown is destroyed on arrival, so no later sweep is
// needed. A raw answer pipelined on an existing socket
// during the grace period counts on arrival and is sent
// after the earlier responses it waits behind, so it holds
// shutdown open like any other in-flight response; one
// behind a closing response already queued is discarded at
// arrival, and that closing response holds shutdown open.
// After the grace period, or on a second signal, the
// remaining sockets are destroyed -- aborting their handler
// waits through the response close and discarding a
// deferred raw answer -- and the process exits non-zero:
// work was cut off, and a clean exit code would report a
// shutdown that did not finish.
let forcedShutdown = false;
function forceShutdown() {
  if (forcedShutdown) process.exit(1);
  forcedShutdown = true;
  console.error('youtube-stream-api shutdown did not finish; forcing exit');
  for (const socket of sockets.keys()) socket.destroy();
  // Next tick, after the destroys have delivered their close
  // events to the handler waits they abort.
  setImmediate(() => process.exit(1));
}
function shutdown() {
  if (shuttingDown) {
    forceShutdown();
    return;
  }
  shuttingDown = true;
  server.close(() => process.exit(forcedShutdown ? 1 : 0));
  for (const socket of sockets.keys()) destroyIfIdle(socket);
  // Unref'd: the listening server and any live sockets hold
  // the process; this only bounds the shutdown wait.
  setTimeout(forceShutdown, SHUTDOWN_GRACE_MS).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
