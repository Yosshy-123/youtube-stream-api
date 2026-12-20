'use strict';
// Shared harness for the agent and server tests: stub proxies
// that answer CONNECT however the test scripts it.

const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { listen, realSetTimeout, realClearTimeout } = require('./common');

// Bound as server.js binds it: the socket pool is sized from
// the player concurrency cap and the session pool, with two
// spare, stated once here instead of at every call site. A
// test exercising the bound itself states its own size. The
// src/ modules load lazily, on first use: server-boot.test.js
// imports this helper before stating the environment the
// in-process boot's config must read, so importing the
// helper must load no src/ module.
const makeAgent = (proxyUrl, maxSockets) => {
  const { createAgent } = require('../src/agent');
  const config = require('../src/config');
  return createAgent(
    proxyUrl,
    maxSockets ?? config.upstreamConcurrency + config.sessionPoolSize + 2
  );
};

function rawProxy(t, respond) {
  const state = { connections: 0, requests: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    state.connections++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      while (buffer.includes('\r\n\r\n')) {
        buffer = buffer.slice(buffer.indexOf('\r\n\r\n') + 4);
        state.requests++;
        respond(socket, state.requests);
      }
    });
  });
  return listen(server).then(() => {
    t.after(() => {
      for (const s of sockets) s.destroy();
      server.close();
    });
    return { state, url: `http://127.0.0.1:${server.address().port}` };
  });
}

// An HTTP stub proxy that refuses every CONNECT with a bare
// 502, so a boot warmup or session fetch pointed at it fails
// fast and never touches the real network. onConnect, when
// given, replaces the refusal (it answers the socket itself);
// state.connects counts every CONNECT either way.
async function refusingProxy(t, onConnect) {
  const state = { connects: 0 };
  const sockets = new Set();
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    state.connects++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    if (onConnect) onConnect(req, socket, state);
    else socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await listen(proxy);
  t.after(() => {
    for (const s of sockets) s.destroy();
    proxy.close();
  });
  return { proxy, state, url: `http://127.0.0.1:${proxy.address().port}` };
}

// One createConnection, bounded: a CONNECT that never settles
// resolves with a timeout error instead of hanging the test,
// and a socket arriving after the timeout is destroyed, not
// leaked into the agent. The harness bound (30s, on the real
// timers, so a mocked clock cannot move it) sits well past
// the 10s timeout stated to the agent: the agent's own
// deadline is what a silent CONNECT is judged by, never a
// race between two same-length timers.
const connectOnce = (agent) =>
  new Promise((resolve) => {
    let settled = false;
    const timer = realSetTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ e: new Error('connectOnce timed out'), s: undefined });
    }, 30_000);
    agent.createConnection({ host: 'www.youtube.com', port: 443, timeout: 10_000 }, (e, s) => {
      if (settled) {
        s?.destroy();
        return;
      }
      settled = true;
      realClearTimeout(timer);
      resolve({ e, s });
    });
  });

// A TLS socket stub: an emitter whose destroy() is counted,
// for tests that replace tls.connect and script its answer.
const stubTlsSocket = () => {
  const socket = new EventEmitter();
  socket.destroyCalls = 0;
  socket.destroy = () => socket.destroyCalls++;
  return socket;
};

module.exports = { makeAgent, rawProxy, refusingProxy, connectOnce, stubTlsSocket };
