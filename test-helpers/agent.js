'use strict';
// Shared harness for the agent and server tests: stub proxies
// that answer CONNECT however the test scripts it.

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const { EventEmitter } = require('node:events');
const { listen, raceTimeout, testConfig, trackSockets } = require('./common');
const { createAgent } = require('../src/agent');

// Bound as server.js binds it, with the fixed testConfig
// caps (common.js); the pool sizing itself is createAgent's.
// A test exercising the pooled bound states smaller caps
// here (0 and 0 give a cap of two); the bound counts
// pending and established connections, for requests and
// direct createConnection calls alike.
const makeAgent = (
  proxyUrl,
  upstreamConcurrency = testConfig.upstreamConcurrency,
  sessionPoolSize = testConfig.sessionPoolSize
) => createAgent(proxyUrl, upstreamConcurrency, sessionPoolSize);

// makeAgent owned by the test: destroyed when the test ends.
const makeAgentFor = (t, ...args) => {
  const agent = makeAgent(...args);
  t.after(() => agent.destroy());
  return agent;
};

async function rawProxy(t, respond) {
  const state = { connections: 0, requests: 0 };
  const server = net.createServer((socket) => {
    state.connections++;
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
  trackSockets(t, server);
  await listen(server);
  return { state, url: `http://127.0.0.1:${server.address().port}` };
}

// An HTTP stub proxy that refuses every CONNECT with a bare
// 502, so a boot warmup or session fetch pointed at it fails
// fast and never touches the real network. onConnect, when
// given, replaces the refusal (it answers the socket itself);
// state.connects counts every CONNECT either way.
async function refusingProxy(t, onConnect) {
  const state = { connects: 0 };
  const proxy = http.createServer();
  trackSockets(t, proxy);
  proxy.on('connect', (req, socket) => {
    state.connects++;
    if (onConnect) onConnect(req, socket);
    else socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await listen(proxy);
  return { proxy, state, url: `http://127.0.0.1:${proxy.address().port}` };
}

// One createConnection, bounded: a CONNECT that never settles
// resolves with a timeout error instead of hanging the test,
// and a socket arriving after the timeout is destroyed, not
// leaked into the agent. The callback count is recorded and
// asserted to be exactly one when the test ends, so a second
// callback landing before then -- or none, the harness
// timeout answering instead -- fails the test rather than
// being absorbed by the settled guard. The harness bound
// (30s, on the real timers, so a mocked clock cannot move
// it) sits well past the 10s timeout stated to the agent:
// the agent's own deadline is what a silent CONNECT is
// judged by, never a race between two same-length timers.
const connectOnce = (t, agent, host = 'www.youtube.com') => {
  let settled = false;
  let callbacks = 0;
  t.after(() =>
    assert.equal(callbacks, 1, 'createConnection called back exactly once')
  );
  return raceTimeout(
    new Promise((resolve) => {
      const options = { host, port: 443, timeout: 10_000 };
      agent.createConnection(options, (e, s) => {
        callbacks++;
        if (settled) {
          s?.destroy();
          return;
        }
        settled = true;
        resolve({ e, s });
      });
    }),
    30_000,
    () => {
      settled = true;
      return { e: new Error('connectOnce timed out'), s: undefined };
    }
  );
};

// One createConnection with the callback counted live
// (host/port default as in connectOnce):
// state reads the latest callback, done resolves with the
// first, and a later socket is destroyed, not leaked.
// No harness bound or settled guard (connectOnce): the
// agent's own deadline, abort and count are judged here.
const countedConnection = (agent, options = {}) => {
  const state = { callbacks: 0, e: undefined, s: undefined };
  const done = new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com', port: 443, ...options }, (e, s) => {
      state.callbacks++;
      state.e = e;
      state.s = s;
      if (state.callbacks > 1) s?.destroy();
      else resolve({ e, s });
    });
  });
  return { state, done };
};

// stubTlsConnect replaces tls.connect with a factory
// for one test; either way the real one is restored
// with the test, however often it is re-stubbed.
const realTlsConnect = tls.connect;
const restoreTlsConnectAfter = (t) =>
  t.after(() => { tls.connect = realTlsConnect; });
const stubTlsConnect = (t, factory) => {
  restoreTlsConnectAfter(t);
  tls.connect = factory;
};

// An agent whose CONNECT is answered by respond(socket) on a
// stub proxy -- the raw proxy when raw, else the refusing
// proxy's CONNECT handler -- and whose TLS handshake is
// stubbed: tls.connect captures its options into tls.options
// and answers secureConnect on the stub socket (tls.socket)
// next tick. stubTls(answer) re-stubs the handshake for a
// further phase on a fresh stub socket, answer(socket)
// scripting the emit instead of secureConnect. tls.connect
// is restored and the agent destroyed with the test.
async function makeTunneledAgent(t, respond, { raw = false } = {}) {
  restoreTlsConnectAfter(t);
  const { url } = raw
    ? await rawProxy(t, respond)
    : await refusingProxy(t, (req, socket) => respond(socket));
  const agent = makeAgentFor(t, url);
  const state = { options: null, socket: null };
  const stubTls = (answer) => {
    // A TLS socket stub: an emitter whose destroy() is counted.
    state.socket = new EventEmitter();
    state.socket.destroyCalls = 0;
    state.socket.destroy = () => state.socket.destroyCalls++;
    tls.connect = (options) => {
      state.options = options;
      const socket = state.socket;
      process.nextTick(() => (answer ? answer(socket) : socket.emit('secureConnect')));
      return socket;
    };
    return state.socket;
  };
  stubTls();
  return { agent, tls: state, stubTls };
}

module.exports = { makeAgent, makeAgentFor, rawProxy, refusingProxy, connectOnce, countedConnection, stubTlsConnect, makeTunneledAgent };
