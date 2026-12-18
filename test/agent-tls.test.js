'use strict';
// Agent tests: CONNECT targets, pending-slot bounds and
// destroy behavior.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createAgent } = require('../src/agent');
const { EventEmitter } = require('node:events');
const net = require('node:net');

const { listen, waitFor } = require('../test-helpers/common');
const { rawProxy, refusingProxy, connectOnce } = require('../test-helpers/agent');

test('an invalid CONNECT target is refused before any socket opens', async (t) => {
  const { proxy, state } = await refusingProxy(t);
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());
  for (const options of [
    { host: 'www.youtube.com\r\nInjected: 1', port: 443, timeout: 10_000 },
    { host: 'www.youtube.com/path', port: 443, timeout: 10_000 },
    { host: 'user@www.youtube.com', port: 443, timeout: 10_000 },
    { host: '', port: 443, timeout: 10_000 },
    { host: 'www.youtube.com', port: 0, timeout: 10_000 },
    { host: 'www.youtube.com', port: 65_536, timeout: 10_000 },
    { host: 'www.youtube.com', port: 'https', timeout: 10_000 },
  ]) {
    const err = await new Promise((resolve) => {
      agent.createConnection(options, (e) => resolve(e));
    });
    assert.ok(err.message.includes('invalid target'), JSON.stringify(options));
  }
  assert.equal(state.connects, 0, 'no CONNECT reached the proxy');
});

test('destroy cancels queued and pending CONNECTs and refuses new ones', async (t) => {
  const proxySockets = new Set();
  let connects = 0;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    connects++;
    proxySockets.add(socket);
    socket.on('error', () => {});
  });
  await listen(proxy);
  t.after(() => {
    for (const sock of proxySockets) sock.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  // More than the pending cap (16), so some are queued behind
  // the stalled CONNECTs when destroy lands.
  const outcomes = [];
  for (let i = 0; i < 20; i++) {
    outcomes.push(
      new Promise((resolve) => {
        agent.createConnection({ host: 'www.youtube.com', port: 443, timeout: 10_000 }, (err) => resolve(err));
      })
    );
  }
  await waitFor(() => connects >= 16, 'the pending CONNECTs to reach the proxy');
  agent.destroy();
  const errors = await Promise.all(outcomes);
  assert.equal(errors.length, 20);
  for (const err of errors) {
    assert.ok(err.message.includes('agent destroyed'));
  }
  const after = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com', port: 443, timeout: 10_000 }, (e) => resolve(e));
  });
  assert.ok(after.message.includes('agent destroyed'));
});

test('dropped queued husks are compacted without losing live entries', async (t) => {
  // Abort churn behind a stalled pending CONNECT: thousands of
  // queued connections drop while no slot frees. Their husks
  // are compacted out of the queue in bulk, and the live
  // entries behind them keep their order and still start.
  const sockets = new Set();
  let connects = 0;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    connects++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.resume();
  });
  await listen(proxy);
  t.after(() => {
    for (const s of sockets) s.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  agent.maxSockets = 1;
  t.after(() => agent.destroy());

  const total = 2_200;
  const controllers = Array.from({ length: total }, () => new AbortController());
  const outcomes = controllers.map(
    (controller) =>
      new Promise((resolve) => {
        agent.createConnection(
          { host: 'www.youtube.com', port: 443, timeout: 10_000, proxyConnectSignal: controller.signal },
          (e) => resolve(e)
        );
      })
  );
  await waitFor(() => connects >= 1, 'the first CONNECT to be pending');
  assert.equal(connects, 1, 'only the first CONNECT is pending');
  // Drop every queued entry except the last two, crossing the
  // compaction threshold while the pending slot stays stalled.
  for (let i = 1; i < total - 2; i++) controllers[i].abort();
  await Promise.all(outcomes.slice(1, total - 2));
  assert.equal(connects, 1, 'no dropped husk started a CONNECT');
  // Freeing the slot starts the first surviving entry, then
  // the next: compaction lost neither and kept their order.
  controllers[0].abort();
  await waitFor(() => connects >= 2, 'the next CONNECT to start');
  assert.equal(connects, 2, 'first surviving queued connection started');
  controllers[total - 2].abort();
  await waitFor(() => connects >= 3, 'the following CONNECT to start');
  assert.equal(connects, 3, 'second surviving queued connection started');
  controllers[total - 1].abort();
  const errors = await Promise.all(outcomes);
  assert.ok(errors.every((e) => e.name === 'AbortError'));
});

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

test('synchronous connect callbacks do not recurse through pump', () => {
  // An invalid target settles synchronously inside pump(), and
  // each callback synchronously queues the next connection.
  // Without the re-entrancy guard the stack would grow with the
  // chain; with it, depth stays constant and every callback
  // still fires exactly once.
  const agent = createAgent('http://127.0.0.1:8080');
  const total = 5_000;
  let settled = 0;
  let depth = 0;
  let maxDepth = 0;
  const step = () => {
    agent.createConnection({ host: 'bad host!', port: 443 }, (err) => {
      depth++;
      maxDepth = Math.max(maxDepth, depth);
      assert.ok(err.message.includes('invalid target'));
      settled++;
      if (settled < total) step();
      depth--;
    });
  };
  step();
  assert.equal(settled, total);
  assert.ok(maxDepth <= 2, `callback depth stayed bounded, saw ${maxDepth}`);
  agent.destroy();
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

