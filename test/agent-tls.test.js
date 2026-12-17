'use strict';
// Agent tests: TLS handoff and session tickets, pool caps and
// destroy behavior.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createAgent } = require('../src/agent');
const { EventEmitter } = require('events');
const net = require('net');
const tls = require('tls');

const { sleep } = require('../test-helpers/common');
const { rawProxy, connectOnce } = require('../test-helpers/agent');

test('an invalid CONNECT target is refused before any socket opens', async (t) => {
  let connects = 0;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    connects++;
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());
  for (const options of [
    { host: 'www.youtube.com\r\nInjected: 1' },
    { host: 'www.youtube.com/path' },
    { host: 'user@www.youtube.com' },
    { host: '' },
    { host: 'www.youtube.com', port: 0 },
    { host: 'www.youtube.com', port: 65_536 },
    { host: 'www.youtube.com', port: 'https' },
  ]) {
    const err = await new Promise((resolve) => {
      agent.createConnection(options, (e) => resolve(e));
    });
    assert.ok(err.message.includes('invalid target'), JSON.stringify(options));
  }
  assert.equal(connects, 0, 'no CONNECT reached the proxy');
});

test('destroy cancels queued and pending CONNECTs and refuses new ones', async (t) => {
  const proxySockets = new Set();
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    proxySockets.add(socket);
    socket.on('error', () => {});
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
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
        agent.createConnection({ host: 'www.youtube.com' }, (err) => resolve(err));
      })
    );
  }
  await sleep(250); // let the pending CONNECTs reach the proxy
  agent.destroy();
  const errors = await Promise.all(outcomes);
  assert.equal(errors.length, 20);
  for (const err of errors) {
    assert.ok(err.message.includes('agent destroyed'));
  }
  const after = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com' }, (e) => resolve(e));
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
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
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
          { host: 'www.youtube.com', proxyConnectSignal: controller.signal },
          (e) => resolve(e)
        );
      })
  );
  const deadline = Date.now() + 10_000;
  while (connects < 1 && Date.now() < deadline) await sleep(5);
  assert.equal(connects, 1, 'only the first CONNECT is pending');
  // Drop every queued entry except the last two, crossing the
  // compaction threshold while the pending slot stays stalled.
  for (let i = 1; i < total - 2; i++) controllers[i].abort();
  await Promise.all(outcomes.slice(1, total - 2));
  assert.equal(connects, 1, 'no dropped husk started a CONNECT');
  // Freeing the slot starts the first surviving entry, then
  // the next: compaction lost neither and kept their order.
  controllers[0].abort();
  const startDeadline = Date.now() + 10_000;
  while (connects < 2 && Date.now() < startDeadline) await sleep(5);
  assert.equal(connects, 2, 'first surviving queued connection started');
  controllers[total - 2].abort();
  while (connects < 3 && Date.now() < startDeadline) await sleep(5);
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
    // then hold the socket open: a close-delimited read would
    // wait out the whole CONNECT deadline here.
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());
  const started = Date.now();
  const err = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com', timeout: 5_000 }, (e) => resolve(e));
  });
  assert.ok(err.message.includes('malformed response'));
  assert.ok(Date.now() - started < 2_000, `failed promptly: ${Date.now() - started}ms`);
});

test('Transfer-Encoding without chunked delimits the CONNECT error body by close', async (t) => {
  // Content-Length beside a non-chunked Transfer-Encoding must
  // be ignored: the body ends at the close, and the socket is
  // not pooled for reuse.
  let connects = 0;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    connects++;
    socket.on('error', () => {});
    socket.end(
      'HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: gzip\r\nContent-Length: 5\r\n\r\nhello world'
    );
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());
  for (let i = 0; i < 2; i++) {
    const err = await new Promise((resolve) => {
      agent.createConnection({ host: 'www.youtube.com' }, (e) => resolve(e));
    });
    assert.ok(err.message.includes('proxy CONNECT failed: 502'));
  }
  assert.equal(connects, 2, 'the close-delimited socket was not reused');
});

test('a TLS session ticket is offered on the next tunnelled connection', async (t) => {
  const originalConnect = tls.connect;
  t.after(() => {
    tls.connect = originalConnect;
  });
  const proxy = http.createServer();
  const proxySockets = new Set();
  proxy.on('connect', (req, socket) => {
    proxySockets.add(socket);
    socket.on('error', () => {});
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of proxySockets) s.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());

  const ticket = Buffer.from('session-ticket');
  const seenSessions = [];
  tls.connect = (options) => {
    seenSessions.push(options.session ?? null);
    const fake = new EventEmitter();
    fake.destroy = () => {};
    process.nextTick(() => {
      fake.emit('secureConnect');
      fake.emit('session', ticket);
    });
    return fake;
  };
  const connectOnce = () =>
    new Promise((resolve, reject) => {
      agent.createConnection({ host: 'www.youtube.com' }, (err, sock) =>
        err ? reject(err) : resolve(sock)
      );
    });
  await connectOnce();
  await new Promise((r) => setImmediate(r)); // let the ticket land
  await connectOnce();
  assert.deepEqual(seenSessions, [null, ticket]);
});

test('a TLS handshake failure drops the offered session ticket', async (t) => {
  const originalConnect = tls.connect;
  t.after(() => {
    tls.connect = originalConnect;
  });
  const proxy = http.createServer();
  const proxySockets = new Set();
  proxy.on('connect', (req, socket) => {
    proxySockets.add(socket);
    socket.on('error', () => {});
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of proxySockets) s.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());

  const ticket = Buffer.from('rejected-ticket');
  const seenSessions = [];
  let attempt = 0;
  tls.connect = (options) => {
    seenSessions.push(options.session ?? null);
    const fake = new EventEmitter();
    fake.destroy = () => {};
    attempt++;
    if (attempt === 2) {
      process.nextTick(() => fake.emit('error', new Error('handshake rejected')));
    } else {
      process.nextTick(() => {
        fake.emit('secureConnect');
        if (attempt === 1) fake.emit('session', ticket);
      });
    }
    return fake;
  };
  const connectOnce = () =>
    new Promise((resolve) => {
      agent.createConnection({ host: 'www.youtube.com' }, (err, sock) =>
        resolve({ err, sock })
      );
    });
  await connectOnce();
  await new Promise((r) => setImmediate(r));
  const failed = await connectOnce();
  assert.ok(failed.err.message.includes('handshake rejected'));
  await connectOnce();
  assert.deepEqual(seenSessions, [null, ticket, null]);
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
  // be inspected directly; the CONNECT is answered with a small
  // error body, which also pools the socket for agent.destroy()
  // to tear down.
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
      [{ host: 'www.youtube.com' }, [true]],
      [{ host: 'www.youtube.com', noDelay: true }, [true]],
      [{ host: 'www.youtube.com', noDelay: false }, []],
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
      agent.destroy();
      assert.equal(socket._poolDrop, undefined, 'detach removes the pool handler');
    }
  } finally {
    net.connect = originalConnect;
  }
});

test('the idle proxy socket pool caps at 16; the excess socket is destroyed', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  // More pending CONNECTs than the pool holds, so every failure
  // releases its socket while the pool is already full.
  agent.maxSockets = 32;
  const first = await Promise.all(Array.from({ length: 17 }, () => connectOnce(agent)));
  assert.ok(first.every(({ e }) => e.message.includes('proxy CONNECT failed: 502')));
  assert.equal(state.connections, 17);
  assert.equal(state.requests, 17);
  // Sixteen sockets were pooled and are reused; the seventeenth
  // was destroyed, so one fresh connection is needed again.
  const second = await Promise.all(Array.from({ length: 17 }, () => connectOnce(agent)));
  assert.ok(second.every(({ e }) => e.message.includes('proxy CONNECT failed: 502')));
  assert.equal(state.requests, 34);
  assert.equal(state.connections, 18, 'only the destroyed excess socket is replaced');
});

test('the TLS session cache caps at 16 entries, least recently stored first out', async (t) => {
  const originalConnect = tls.connect;
  t.after(() => {
    tls.connect = originalConnect;
  });
  const proxy = http.createServer();
  const proxySockets = new Set();
  proxy.on('connect', (req, socket) => {
    proxySockets.add(socket);
    socket.on('error', () => {});
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of proxySockets) s.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());

  const offered = new Map(); // host -> session offered on its latest connect
  tls.connect = (options) => {
    offered.set(options.host, options.session ?? null);
    const fake = new EventEmitter();
    fake.destroy = () => {};
    process.nextTick(() => {
      fake.emit('secureConnect');
      fake.emit('session', Buffer.from(`ticket-${options.host}`));
    });
    return fake;
  };
  const connectHost = (host) =>
    new Promise((resolve, reject) => {
      agent.createConnection({ host }, (err, sock) => (err ? reject(err) : resolve(sock)));
    });
  for (let i = 0; i < 17; i++) {
    await connectHost(`h${i}.example.com`);
    await new Promise((r) => setImmediate(r)); // let the ticket land
  }
  // The seventeenth ticket evicted the first host's.
  await connectHost('h16.example.com');
  assert.deepEqual(offered.get('h16.example.com'), Buffer.from('ticket-h16.example.com'));
  await connectHost('h1.example.com');
  assert.deepEqual(
    offered.get('h1.example.com'),
    Buffer.from('ticket-h1.example.com'),
    'the next-oldest ticket survived'
  );
  await connectHost('h0.example.com');
  assert.equal(offered.get('h0.example.com'), null, 'the oldest ticket was evicted at the cap');
});

test('the latest TLS session ticket is kept, and a dropped one does not revive', async (t) => {
  const originalConnect = tls.connect;
  t.after(() => {
    tls.connect = originalConnect;
  });
  const proxy = http.createServer();
  const proxySockets = new Set();
  proxy.on('connect', (req, socket) => {
    proxySockets.add(socket);
    socket.on('error', () => {});
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of proxySockets) s.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());

  const seenSessions = [];
  const fakes = [];
  tls.connect = (options) => {
    seenSessions.push(options.session ?? null);
    const fake = new EventEmitter();
    fake.destroy = () => {};
    fakes.push(fake);
    process.nextTick(() => fake.emit('secureConnect'));
    return fake;
  };
  const connectOnce = () =>
    new Promise((resolve, reject) => {
      agent.createConnection({ host: 'www.youtube.com' }, (err, sock) =>
        err ? reject(err) : resolve(sock)
      );
    });

  // Two tickets on one socket: the second is the one offered next.
  await connectOnce();
  fakes[0].emit('session', Buffer.from('ticket-a'));
  fakes[0].emit('session', Buffer.from('ticket-b'));
  await connectOnce();
  assert.deepEqual(seenSessions[1], Buffer.from('ticket-b'), 'latest ticket wins');

  // The offered ticket is dropped when its socket errors; a
  // late 'session' event on that socket must not revive it.
  fakes[1].emit('error', new Error('socket failed'));
  fakes[1].emit('session', Buffer.from('ticket-b'));
  await connectOnce();
  assert.equal(seenSessions[2], null, 'dropped ticket stays dropped');

  // A ticket stored before a plain close survives it (it is for
  // the next connection), but nothing arriving after the close
  // is stored.
  fakes[2].emit('session', Buffer.from('ticket-c'));
  fakes[2].emit('close');
  fakes[2].emit('session', Buffer.from('ticket-d'));
  await connectOnce();
  assert.deepEqual(seenSessions[3], Buffer.from('ticket-c'));
});
