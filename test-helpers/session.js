'use strict';
// Shared harness for the session tests.

const https = require('node:https');
const net = require('node:net');
const { listen, sleep } = require('./common');
const { createSessionProvider, fetchSession: fetchHomepageSession } = require('../src/session');
const config = require('../src/config');

// Bound as server.js binds it: the shared header-size bound
// is injected, not read by the module.
const fetchSession = (agent) => fetchHomepageSession(agent, config.maxHeaderSizeBytes);

const stubFetch = () => {
  let n = 0;
  return async () => ({ visitorId: `s${++n}` });
};

// A provider with the harness defaults stated once: no agent
// (the stub fetch needs none), the production pool size, a
// 60s session age. A test states only what it varies.
const makeProvider = (
  fetchImpl,
  { agent = null, poolSize = config.sessionPoolSize, maxAgeMs = 60_000 } = {}
) =>
  createSessionProvider({ agent, poolSize, maxAgeMs, fetchImpl });

const flush = () => new Promise((r) => setImmediate(r));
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

// The real homepage fetch against a local stub socket: the
// production fetchSession runs unmodified,
// with the agent's createConnection pointed at the stub.
// respond(socket, firstChunk) answers the homepage request
// however the test scripts it; the session the pool mints (or
// null) is the result. Sockets, server and agent are torn down
// with the test.
async function homepageSession(t, respond, { keepAlive = false } = {}) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    socket.once('data', (chunk) => respond(socket, chunk));
  });
  await listen(server);
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  const agent = new https.Agent({ keepAlive });
  agent.createConnection = (options, cb) => {
    const socket = net.connect(server.address().port, '127.0.0.1', () => cb(null, socket));
    socket.on('error', () => {});
  };
  t.after(() => agent.destroy());
  return createSessionProvider({ agent, poolSize: 1, maxAgeMs: 60_000, fetchImpl: fetchSession }).get();
}

// A plain 200 homepage with the given body (and extra raw
// headers, each CRLF-terminated).
const homepageBody = (t, body, headers = '') =>
  homepageSession(t, (socket) => {
    socket.end(
      `HTTP/1.1 200 OK\r\n${headers}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    );
  });

// A chunked 200 homepage delivering the parts in order, with a
// pause between them so fragmentation is real.
const homepageChunks = (t, parts, delayMs = 2) =>
  homepageSession(t, async (socket) => {
    socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
    for (let i = 0; i < parts.length; i++) {
      socket.write(`${Buffer.byteLength(parts[i]).toString(16)}\r\n${parts[i]}\r\n`);
      if (i + 1 < parts.length) {
        await sleep(delayMs);
      }
    }
    socket.end('0\r\n\r\n');
  });

module.exports = {
  fetchSession,
  stubFetch,
  makeProvider,
  flush,
  fillBothSlots,
  homepageSession,
  homepageBody,
  homepageChunks,
};
