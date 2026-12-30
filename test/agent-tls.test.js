'use strict';
// Agent tests: a 101 CONNECT answer, TCP_NODELAY on a
// fresh proxy socket, and socket discard after failed
// CONNECTs.

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { makeAgentFor, rawProxy, refusingProxy, connectOnce, countedConnection } = require('../test-helpers/agent');

test('a 101 CONNECT answer fails at once, not at the deadline', async (t) => {
  const { url } = await refusingProxy(t, (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: h2c\r\n\r\n');
    // then hold the socket open: treating 101 as an interim
    // answer would wait for a final head that never comes.
  });
  const agent = makeAgentFor(t, url);
  const started = Date.now();
  const err = (await countedConnection(agent, { timeout: 5_000 }).done).e;
  assert.ok(err.message.includes('malformed response'));
  assert.ok(Date.now() - started < 4_000, `failed promptly: ${Date.now() - started}ms`);
});

test('a fresh proxy socket gets TCP_NODELAY', async (t) => {
  // net.connect is stubbed so the socket the agent creates can
  // be inspected directly; the CONNECT is answered with a
  // non-2xx head, which destroys the socket.
  const created = [];
  t.mock.method(net, 'connect', () => {
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.noDelayCalls = [];
    socket.write = () => {};
    socket.setNoDelay = (value) => socket.noDelayCalls.push(value);
    socket.destroy = () => {
      socket.destroyed = true;
      socket.emit('close');
    };
    created.push(socket);
    return socket;
  });
  for (const options of [{}, { timeout: 10_000, noDelay: true }]) {
    const agent = makeAgentFor(t, 'http://127.0.0.1:8080');
    const outcome = countedConnection(agent, options).done;
    const socket = created[created.length - 1];
    socket.emit(
      'data',
      Buffer.from('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
    );
    assert.ok((await outcome).e.message.includes('proxy CONNECT failed: 502'));
    assert.deepEqual(socket.noDelayCalls, [true], 'setNoDelay calls');
    assert.equal(socket.destroyed, true, 'the non-2xx socket is destroyed');
  }
});

test('concurrent failed CONNECTs each discard their socket; the next batch opens fresh sockets', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  const agent = makeAgentFor(t, url);
  // Sixteen CONNECTs run at once up to the socket cap and
  // the seventeenth queues in the proxy wrapper until a
  // failure admits it; every failure destroys its own socket.
  const first = await Promise.all(Array.from({ length: 17 }, () => connectOnce(t, agent)));
  assert.ok(first.every(({ e }) => e.message.includes('proxy CONNECT failed: 502')));
  assert.equal(state.connections, 17);
  assert.equal(state.requests, 17);
  const second = await Promise.all(Array.from({ length: 17 }, () => connectOnce(t, agent)));
  assert.ok(second.every(({ e }) => e.message.includes('proxy CONNECT failed: 502')));
  assert.equal(state.requests, 34);
  assert.equal(state.connections, 34, 'no failed socket was reused');
});
