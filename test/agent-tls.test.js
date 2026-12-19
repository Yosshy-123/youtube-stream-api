'use strict';
// Agent tests: CONNECT targets and TLS handoff.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { createAgent } = require('../src/agent');
const { listen } = require('../test-helpers/common');
const { rawProxy, connectOnce } = require('../test-helpers/agent');

test('a 101 CONNECT answer fails at once, not at the deadline', async (t) => {
  const proxy = http.createServer();
  const sockets = new Set();
  proxy.on('connect', (req, socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: h2c\r\n\r\n');
    // then hold the socket open: treating 101 as an interim
    // answer would wait for a final head that never comes.
  });
  await listen(proxy);
  t.after(() => {
    for (const s of sockets) s.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());
  const started = Date.now();
  const err = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com', port: 443, timeout: 5_000 }, (e) => resolve(e));
  });
  assert.ok(err.message.includes('malformed response'));
  assert.ok(Date.now() - started < 2_000, `failed promptly: ${Date.now() - started}ms`);
});

test('a fresh proxy socket gets TCP_NODELAY unless noDelay: false was spelled', async () => {
  // net.connect is stubbed so the socket the agent creates can
  // be inspected directly; the CONNECT is answered with a
  // non-2xx head, which destroys the socket.
  const originalConnect = net.connect;
  const created = [];
  net.connect = () => {
    const socket = new EventEmitter();
    socket.writable = true;
    socket.readableLength = 0;
    socket.destroyed = false;
    socket.noDelayCalls = [];
    socket.write = () => {};
    socket.resume = () => {};
    socket.pause = () => {};
    socket.unref = () => {};
    socket.ref = () => {};
    socket.setTimeout = () => {};
    socket.setNoDelay = (value) => socket.noDelayCalls.push(value);
    socket.destroy = () => {
      socket.destroyed = true;
      socket.emit('close');
    };
    created.push(socket);
    return socket;
  };
  try {
    for (const [options, expected] of [
      [{ host: 'www.youtube.com', port: 443 }, [true]],
      [{ host: 'www.youtube.com', port: 443, timeout: 10_000, noDelay: true }, [true]],
      [{ host: 'www.youtube.com', port: 443, timeout: 10_000, noDelay: false }, []],
    ]) {
      const agent = createAgent('http://127.0.0.1:8080');
      const outcome = new Promise((resolve) => {
        agent.createConnection(options, (err) => resolve(err));
      });
      const socket = created[created.length - 1];
      socket.emit(
        'data',
        Buffer.from('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
      );
      assert.ok((await outcome).message.includes('proxy CONNECT failed: 502'));
      assert.deepEqual(
        socket.noDelayCalls,
        expected,
        `noDelay ${options.noDelay}: setNoDelay calls`
      );
      assert.equal(socket.destroyed, true, 'the non-2xx socket is destroyed');
      agent.destroy();
    }
  } finally {
    net.connect = originalConnect;
  }
});

test('concurrent failed CONNECTs each discard their socket; the next batch opens fresh sockets', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  // The pending cap is raised so all seventeen CONNECTs run at
  // once; every failure destroys its own socket.
  agent.maxSockets = 32;
  const first = await Promise.all(Array.from({ length: 17 }, () => connectOnce(agent)));
  assert.ok(first.every(({ e }) => e.message.includes('proxy CONNECT failed: 502')));
  assert.equal(state.connections, 17);
  assert.equal(state.requests, 17);
  const second = await Promise.all(Array.from({ length: 17 }, () => connectOnce(agent)));
  assert.ok(second.every(({ e }) => e.message.includes('proxy CONNECT failed: 502')));
  assert.equal(state.requests, 34);
  assert.equal(state.connections, 34, 'no failed socket was reused');
});

