'use strict';
// Shared harness for the session tests.

const https = require('node:https');
const net = require('node:net');
const { flush, listen, realSleep, testConfig, trackSockets } = require('./common');
const { createSessionProvider, fetchSession } = require('../src/session');

// The shared header-size bound is injected here, as
// server.js injects it, not read by the module. Named
// apart from src/session.js's fetchSession, whose
// contract takes the bound as a second argument; the
// agent is the caller's to close over.
const boundFetchSession = (agent) => fetchSession(agent, testConfig.maxHeaderSizeBytes);

const stubFetch = () => {
  let n = 0;
  return async () => ({ visitorId: `s${++n}` });
};

// A provider with the harness defaults stated once: the
// production pool size, a 60s session age. A test states
// only what it varies; a fetch that needs an agent closes
// over it in its fetchImpl.
const makeProvider = (
  fetchImpl,
  { poolSize = testConfig.sessionPoolSize, maxAgeMs = 60_000 } = {}
) =>
  createSessionProvider({ poolSize, maxAgeMs, fetchImpl });

// A provider whose fetches answer the given visitor ids
// in order (null fails); the unconsumed tail rides back
// as queue, so a test can pin how many fetches ran. A fetch
// past the end answers a sentinel visitor id, so an
// over-fetch installs it instead of being absorbed as failure.
const queuedProvider = (ids, options) => {
  const queue = ids.map((id) => (id === null ? null : { visitorId: id }));
  const fetchImpl = async () => queue.length > 0 ? queue.shift() : { visitorId: 'queue-exhausted' };
  const provider = makeProvider(fetchImpl, options);
  return { provider, queue };
};

// A provider whose every fetch waits on a deferred the
// test resolves by index, in fetch order.
const deferredProvider = (options) => {
  const deferreds = [];
  const provider = makeProvider(
    () => new Promise((resolve) => deferreds.push(resolve)),
    options
  );
  return { provider, deferreds };
};

// Fill both slots of a 2-slot pool and hand back their sessions.
// The pool starts empty, so the first get() fills both slots in
// parallel; after a flush the second slot's own session is in
// place for the rotation to serve.
const fillBothSlots = async (provider) => {
  const first = await provider.get();
  await flush();
  const second = await provider.get();
  return [first, second];
};

// Fill both slots of a 2-slot deferred pool: the first
// get() fills both slots in parallel, so deferreds[0]
// and deferreds[1] are their fills. Hands back the two
// slots' sessions in rotation order, as fillBothSlots
// does for immediate fetches.
const fillBothDeferred = async (provider, deferreds, [id0, id1]) => {
  const first = provider.get();
  await flush();
  // A third slot fill would shift every later deferred
  // index, so the refreshes below would wait on fetches
  // nothing resolves and hang to the test timeout. Fail
  // here, where the pool size first shows, instead.
  if (deferreds.length !== 2) {
    throw new Error(`fillBothDeferred: expected 2 slot fills, got ${deferreds.length}`);
  }
  deferreds[0]({ visitorId: id0 });
  deferreds[1]({ visitorId: id1 });
  const slot0 = await first;
  await flush();
  return [slot0, await provider.get()];
};

// Fill the single slot of a 1-slot deferred pool and hand
// back its session, as fillBothDeferred does for two.
const fillOneDeferred = async (provider, deferreds, id) => {
  const first = provider.get();
  await flush();
  // A second slot fill would mean the pool is not the
  // 1-slot pool this helper states, and that fill would
  // sit unresolved ahead of every later deferred. Fail
  // here, where the pool size first shows, instead.
  if (deferreds.length !== 1) {
    throw new Error(`fillOneDeferred: expected 1 slot fill, got ${deferreds.length}`);
  }
  deferreds[0]({ visitorId: id });
  return first;
};

// The real homepage fetch against a local stub socket:
// the production fetchSession runs unmodified, with the
// agent's createConnection pointed at the stub.
// respond(socket, firstChunk) answers the homepage
// request however the test scripts it. Sockets, server
// and agent are torn down with the test. The provider
// form hands the pool itself back, for a test that
// drives its get() itself; homepageSession is the
// session (or null) that pool mints.
async function homepageProvider(t, respond, { keepAlive = false } = {}) {
  const server = net.createServer((socket) => {
    socket.once('data', (chunk) => respond(socket, chunk));
  });
  trackSockets(t, server);
  await listen(server);
  const agent = new https.Agent({ keepAlive });
  agent.createConnection = (options, cb) => {
    // The callback answers exactly once: a connect failure
    // reaches it as the error instead of being swallowed
    // into a request that waits for a socket that never
    // lands, and an error after the connect is the
    // socket's own, swallowed here as a stub socket's are.
    let answered = false;
    const socket = net.connect(server.address().port, '127.0.0.1', () => {
      if (answered) return;
      answered = true;
      cb(null, socket);
    });
    socket.on('error', (err) => {
      if (answered) return;
      answered = true;
      cb(err);
    });
  };
  t.after(() => agent.destroy());
  return makeProvider(() => boundFetchSession(agent), { poolSize: 1 });
}

const homepageSession = async (t, respond, options) =>
  (await homepageProvider(t, respond, options)).get();

// A plain 200 homepage with the given body, string or
// Buffer (and extra raw headers, each CRLF-terminated).
const homepageBody = (t, body, headers = '') =>
  homepageSession(t, (socket) => {
    const bytes = Buffer.from(body);
    socket.end(Buffer.concat([
      Buffer.from(`HTTP/1.1 200 OK\r\n${headers}Content-Length: ${bytes.length}\r\n\r\n`),
      bytes,
    ]));
  });

// A chunked 200 homepage delivering the parts in order, with a
// pause between them so fragmentation is real.
const homepageChunks = (t, parts) =>
  homepageSession(t, async (socket) => {
    socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
    for (let i = 0; i < parts.length; i++) {
      socket.write(`${Buffer.byteLength(parts[i]).toString(16)}\r\n${parts[i]}\r\n`);
      if (i + 1 < parts.length) {
        await realSleep(2);
      }
    }
    socket.end('0\r\n\r\n');
  });

module.exports = {
  boundFetchSession,
  stubFetch,
  makeProvider,
  queuedProvider,
  deferredProvider,
  fillBothSlots,
  fillBothDeferred,
  fillOneDeferred,
  homepageProvider,
  homepageSession,
  homepageBody,
  homepageChunks,
};
