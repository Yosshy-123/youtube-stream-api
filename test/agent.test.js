'use strict';
// Agent tests: proxy URL parsing, CONNECT issuance, deadlines
// and the pending-connection queue against stub proxies.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createAgent, parseProxyUrl } = require('../src/agent');
const { EventEmitter } = require('events');
const net = require('net');
const tls = require('tls');
const { mock } = require('node:test');
const { sleep } = require('../test-helpers/common');
const { rawProxy, connectOnce } = require('../test-helpers/agent');

test('no proxy -> plain keep-alive agent', () => {
  const agent = createAgent(null);
  assert.equal(agent.keepAlive, true);
  assert.equal(agent.maxSockets, 16);
  agent.destroy();
});

test('proxy CONNECT is issued with auth; a non-200 answer fails the connection', async (t) => {
  let seen = null;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    seen = { url: req.url, auth: req.headers['proxy-authorization'] };
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const agent = createAgent(`http://user:pass@127.0.0.1:${proxy.address().port}`);
  const err = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com' }, (e) => resolve(e));
  });
  assert.ok(err.message.includes('proxy CONNECT failed: 502'));
  assert.equal(seen.url, 'www.youtube.com:443');
  assert.equal(seen.auth, `Basic ${Buffer.from('user:pass').toString('base64')}`);
  agent.destroy();

  // Password-less auth (user@host) still sends Proxy-Authorization,
  // with the empty password after the colon.
  let seen2 = null;
  const proxy2 = http.createServer();
  proxy2.on('connect', (req, socket) => {
    seen2 = req.headers['proxy-authorization'];
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise((r) => proxy2.listen(0, '127.0.0.1', r));
  t.after(() => proxy2.close());
  const agent2 = createAgent(`http://user@127.0.0.1:${proxy2.address().port}`);
  await new Promise((resolve) => agent2.createConnection({ host: 'www.youtube.com' }, resolve));
  assert.equal(seen2, `Basic ${Buffer.from('user:').toString('base64')}`);
  agent2.destroy();

  // A password with no username (:pass@host) is a malformed
  // authority and a construction error, not anonymous auth.
  assert.throws(() => createAgent('http://:pass@127.0.0.1:3128'), /HTTPS_PROXY/);
  assert.throws(() => createAgent('http://@127.0.0.1:3128'), /HTTPS_PROXY/);
});

test('a malformed proxy URL throws at construction, not per request', () => {
  assert.throws(() => createAgent('not a url'));
  // Only plain-http proxies can take a CONNECT over a clear socket;
  // https/socks URLs are rejected instead of being silently misused.
  assert.throws(() => createAgent('https://127.0.0.1:3128'), /http/i);
  assert.throws(() => createAgent('socks5://127.0.0.1:1080'), /http/i);
  assert.throws(() => createAgent('http://127.0.0.1:0'));
  // Malformed percent-encoding in the credentials is a construction
  // error too, not a per-request surprise.
  assert.throws(() => createAgent('http://%E0%A4%A@127.0.0.1:3128'), /HTTPS_PROXY/);
  assert.throws(() => createAgent('http://user:%E0%A4%A@127.0.0.1:3128'), /HTTPS_PROXY/);
});

test('a proxy URL without an explicit port throws at construction', () => {
  assert.throws(() => createAgent('http://127.0.0.1'), /explicit port/);
  // An explicitly written :80 counts as explicit even though the URL
  // parser strips the default port from .port.
  const agent = createAgent('http://127.0.0.1:80');
  agent.destroy();
  // Same for an IPv6 authority, whose colons must not be mistaken
  // for the port separator.
  const v6 = createAgent('http://[::1]:80');
  v6.destroy();
  assert.throws(() => createAgent('http://[::1]'), /explicit port|HTTPS_PROXY/);
});

test('a silent proxy (CONNECT or TLS stage) fails the connection at the 10s deadline', async (t) => {
  // The deadline is a fixed 10s with no injection point, so the
  // clock is mocked and ticked to just before / at the deadline.
  for (const stage of ['connect', 'tls']) {
    const sockets = new Set();
    let sawConnect = false;
    const proxy = http.createServer();
    proxy.on('connect', (req, socket) => {
      sawConnect = true;
      sockets.add(socket);
      socket.on('error', () => {});
      if (stage === 'tls') socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      // then silence: no CONNECT answer, or no TLS ServerHello
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    t.after(() => {
      for (const s of sockets) s.destroy();
      proxy.close();
    });
    const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let outcome = 'still-pending';
      agent.createConnection({ host: 'www.youtube.com' }, (e) => {
        outcome = e;
      });
      // Let the CONNECT reach the stub (real I/O; setImmediate is
      // not mocked), then advance the mocked clock.
      const deadline = Date.now() + 10_000;
      while (!sawConnect && Date.now() < deadline) await new Promise((r) => setImmediate(r));
      assert.equal(sawConnect, true, `${stage} stage: CONNECT reached the proxy`);
      // Margin on both sides of the deadline: ticking to
      // 9_999/10_000 exactly races the real time the CONNECT
      // took to reach the stub, which the mocked clock may
      // already have counted.
      mock.timers.tick(9_900);
      assert.equal(outcome, 'still-pending', `${stage} stage: no failure before 10s`);
      mock.timers.tick(200);
      assert.ok(outcome instanceof Error, `${stage} stage: silent proxy must error at 10s, got ${outcome}`);
      assert.match(outcome.message, /timed?\s*out|timeout/i);
    } finally {
      mock.timers.reset();
      agent.destroy();
      for (const s of sockets) s.destroy();
      proxy.close();
    }
  }
});

test('CONNECT 200 hands the socket to TLS; success and TLS failure each settle exactly once', async (t) => {
  // The TLS handshake itself is stubbed: a local self-signed server
  // would fail validation for www.youtube.com, and no CA is passed
  // here (caller TLS options, ca included, are forwarded when set).
  // What is verified is the wiring: CONNECT 200 ->
  // tls.connect({ socket, servername }) -> secureConnect/error ->
  // the agent callback, exactly once.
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

  let tlsOptions = null;
  const fakeTls = new EventEmitter();
  fakeTls.destroyCalls = 0;
  fakeTls.destroy = () => fakeTls.destroyCalls++;
  tls.connect = (options) => {
    tlsOptions = options;
    process.nextTick(() => fakeTls.emit('secureConnect'));
    return fakeTls;
  };
  let callbacks = 0;
  const outcome = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com' }, (err, sock) => {
      callbacks++;
      resolve({ err, sock });
    });
  });
  assert.equal(outcome.err, null);
  assert.equal(outcome.sock, fakeTls);
  assert.equal(tlsOptions.servername, 'www.youtube.com');
  assert.ok(tlsOptions.socket, 'the CONNECT socket is handed to TLS');
  // A second secureConnect must not re-fire the callback.
  fakeTls.emit('secureConnect');
  assert.equal(callbacks, 1);

  // TLS failure path: the error reaches the callback and the
  // half-open TLS socket is torn down.
  const failingTls = new EventEmitter();
  failingTls.destroyCalls = 0;
  failingTls.destroy = () => failingTls.destroyCalls++;
  tls.connect = () => {
    process.nextTick(() => failingTls.emit('error', new Error('tls handshake failed')));
    return failingTls;
  };
  let failureCallbacks = 0;
  const failure = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com' }, (err) => {
      failureCallbacks++;
      resolve(err);
    });
  });
  assert.ok(failure.message.includes('tls handshake failed'));
  assert.ok(failingTls.destroyCalls >= 1);
  // A secureConnect racing in after the error must not re-fire
  // the callback; the late socket is destroyed instead.
  const destroysBefore = failingTls.destroyCalls;
  failingTls.emit('secureConnect');
  assert.equal(failureCallbacks, 1);
  assert.ok(failingTls.destroyCalls > destroysBefore);
});

test('IPv6 proxy literal parses to a bare hostname', () => {
  assert.equal(parseProxyUrl('http://[::1]:8080/').hostname, '::1');
});

test('empty query/hash and control characters in the proxy URL are construction errors', () => {
  for (const url of [
    'http://127.0.0.1:3128/?',
    'http://127.0.0.1:3128/#',
    'http://127.0.0.1:3128/?#',
    'http://127.0.0.1:3128?x=1',
    'http://127.0.0.1\t:3128', // the URL parser would strip the tab silently
    'http://127.0.0.1:3128/\x01',
    'http:127.0.0.1:3128', // scheme without its slashes
    'http:/127.0.0.1:3128',
  ]) {
    assert.throws(() => parseProxyUrl(url), /HTTPS_PROXY/, url);
  }
});

test('a pending CONNECT honours the request timeout and abort signal', async (t) => {
  const sockets = new Set();
  let connects = 0;
  let tornDown = 0;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    connects++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('end', () => tornDown++);
    socket.resume(); // read, so a client teardown is observed
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());

  // A short per-request timeout caps the CONNECT deadline instead
  // of leaving the pending socket for the full 10s.
  const started = Date.now();
  const timeoutErr = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com', timeout: 60 }, (e) => resolve(e));
  });
  assert.match(timeoutErr.message, /timeout/i);
  assert.ok(Date.now() - started < 2_000, 'CONNECT deadline followed the request timeout');

  // Aborting tears the pending CONNECT down at once, and the proxy
  // side sees its socket close.
  const controller = new AbortController();
  const aborted = new Promise((resolve) => {
    agent.createConnection(
      { host: 'www.youtube.com', proxyConnectSignal: controller.signal },
      (e) => resolve(e)
    );
  });
  const deadline = Date.now() + 10_000;
  while (connects < 2 && Date.now() < deadline) await sleep(5);
  assert.equal(connects, 2);
  controller.abort();
  const abortErr = await aborted;
  assert.equal(abortErr.name, 'AbortError');
  const closeDeadline = Date.now() + 10_000;
  while (tornDown < 2 && Date.now() < closeDeadline) {
    await sleep(5);
  }
  assert.equal(tornDown, 2, 'both pending CONNECT sockets are torn down');
});

test('pending CONNECTs are bounded by the agent socket limit; queued ones honour abort', async (t) => {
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
  t.after(() => agent.destroy());

  const controllers = [];
  const outcomes = [];
  for (let i = 0; i < agent.maxSockets + 2; i++) {
    const controller = new AbortController();
    controllers.push(controller);
    outcomes.push(
      new Promise((resolve) => {
        agent.createConnection(
          { host: 'www.youtube.com', proxyConnectSignal: controller.signal },
          (e) => resolve(e)
        );
      })
    );
  }
  const connectDeadline = Date.now() + 10_000;
  while (connects < agent.maxSockets && Date.now() < connectDeadline) {
    await sleep(5);
  }
  await sleep(250); // an excess CONNECT, if issued, would land here
  assert.equal(connects, agent.maxSockets, 'no more pending CONNECTs than the socket limit');

  // Aborting a queued connection drops it without a CONNECT ever
  // being issued for it.
  controllers[agent.maxSockets].abort();
  const queuedErr = await outcomes[agent.maxSockets];
  assert.equal(queuedErr.name, 'AbortError');
  assert.equal(connects, agent.maxSockets);

  // Freeing one pending slot lets the last queued connection start.
  controllers[0].abort();
  assert.equal((await outcomes[0]).name, 'AbortError');
  const deadline = Date.now() + 10_000;
  while (connects < agent.maxSockets + 1 && Date.now() < deadline) {
    await sleep(5);
  }
  assert.equal(connects, agent.maxSockets + 1, 'queued CONNECT starts when a slot frees');

  for (const c of controllers) c.abort();
  await Promise.all(outcomes);
  assert.equal(connects, agent.maxSockets + 1, 'no excess CONNECT arrived late either');
});

test('a throwing connection callback does not leak its pending slot', async (t) => {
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
  agent.maxSockets = 1; // one pending slot: a leak would wedge everything after it
  t.after(() => agent.destroy());

  const first = new AbortController();
  agent.createConnection(
    { host: 'www.youtube.com', proxyConnectSignal: first.signal },
    () => {
      throw new Error('agent callback exploded');
    }
  );
  const deadline = Date.now() + 10_000;
  while (connects < 1 && Date.now() < deadline) await sleep(5);
  assert.equal(connects, 1);
  first.abort(); // the callback throws; the pending slot must still free

  const second = new AbortController();
  const secondOutcome = new Promise((resolve) => {
    agent.createConnection(
      { host: 'www.youtube.com', proxyConnectSignal: second.signal },
      (e) => resolve(e)
    );
  });
  const secondDeadline = Date.now() + 10_000;
  while (connects < 2 && Date.now() < secondDeadline) await sleep(5);
  assert.equal(connects, 2, 'the next connection started: no pending slot leaked');
  second.abort();
  assert.equal((await secondOutcome).name, 'AbortError');
});

test('dropped queued connections do not block the queue behind them', async (t) => {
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

  const controllers = Array.from({ length: 5 }, () => new AbortController());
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
  // Drop the three middle queued entries, then free the slot: the
  // last entry must start, skipping the dropped husks.
  controllers[1].abort();
  controllers[2].abort();
  controllers[3].abort();
  controllers[0].abort();
  const startDeadline = Date.now() + 10_000;
  while (connects < 2 && Date.now() < startDeadline) await sleep(5);
  assert.equal(connects, 2, 'the surviving queued connection started');
  controllers[4].abort();
  const errors = await Promise.all(outcomes);
  assert.ok(errors.every((e) => e.name === 'AbortError'));
});

test('a queued connection whose deadline passes before selection never sends its CONNECT', async (t) => {
  const sockets = new Set();
  let connects = 0;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    connects++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.resume(); // silence: the first CONNECT stays pending
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  agent.maxSockets = 1; // one pending slot: the second connection queues
  t.after(() => agent.destroy());

  // The queued deadline is read from performance.now(), while the
  // drop timer is a real setTimeout. Jumping the clock past the
  // deadline without letting the timer fire reproduces the race
  // the selection check exists for: the slot frees after the
  // deadline, before the timer has answered the queued entry.
  const realNow = performance.now.bind(performance);
  let offset = 0;
  performance.now = () => realNow() + offset;
  try {
    const first = new AbortController();
    const firstOutcome = new Promise((resolve) => {
      agent.createConnection(
        { host: 'www.youtube.com', proxyConnectSignal: first.signal },
        (e) => resolve(e)
      );
    });
    const deadline = Date.now() + 10_000;
    while (connects < 1 && Date.now() < deadline) {
      await sleep(5);
    }
    assert.equal(connects, 1, 'only the first CONNECT is pending');
    const queuedOutcome = new Promise((resolve) => {
      agent.createConnection({ host: 'www.youtube.com' }, (e) => resolve(e));
    });
    offset = 11_000; // past the queued entry's 10s deadline; its timer has not fired
    first.abort(); // frees the slot: selection must answer the timeout, not start
    assert.equal((await firstOutcome).name, 'AbortError');
    const queuedErr = await queuedOutcome;
    assert.match(queuedErr.message, /proxy CONNECT timeout/);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assert.equal(connects, 1, 'no CONNECT was sent for the expired queued entry');

    // The queue is not wedged by the expired entry: the next
    // connection starts normally once the clock is sane again.
    offset = 0;
    const third = new AbortController();
    const thirdOutcome = new Promise((resolve) => {
      agent.createConnection(
        { host: 'www.youtube.com', proxyConnectSignal: third.signal },
        (e) => resolve(e)
      );
    });
    const thirdDeadline = Date.now() + 10_000;
    while (connects < 2 && Date.now() < thirdDeadline) {
      await sleep(5);
    }
    assert.equal(connects, 2, 'the next connection started after the expired entry');
    third.abort();
    assert.equal((await thirdOutcome).name, 'AbortError');
  } finally {
    performance.now = realNow;
  }
});

test('a decoded username containing a colon or control character is a construction error', () => {
  assert.throws(() => parseProxyUrl('http://a%3Ab@127.0.0.1:3128'), /HTTPS_PROXY/);
  assert.throws(() => parseProxyUrl('http://a%01b@127.0.0.1:3128'), /HTTPS_PROXY/);
  assert.throws(() => parseProxyUrl('http://a%7Fb:pass@127.0.0.1:3128'), /HTTPS_PROXY/);
  // A colon inside the password is fine: it is the separator's job.
  assert.equal(parseProxyUrl('http://user:p%3Ass@127.0.0.1:3128').password, 'p:ss');
});

test('an already-aborted createConnection swallows a throwing callback', async (t) => {
  const proxy = http.createServer();
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());
  const controller = new AbortController();
  controller.abort();
  assert.doesNotThrow(() =>
    agent.createConnection(
      { host: 'www.youtube.com', proxyConnectSignal: controller.signal },
      () => {
        throw new Error('agent callback exploded');
      }
    )
  );
});

// A raw stub proxy that answers each CONNECT with a scripted raw
// response and keeps the socket open, counting connections and
// requests so socket reuse is observable.
test('any 2xx CONNECT answer establishes the tunnel', async (t) => {
  const originalConnect = tls.connect;
  t.after(() => {
    tls.connect = originalConnect;
  });
  const { url } = await rawProxy(t, (socket) => {
    socket.write('HTTP/1.1 204 No Content\r\n\r\n');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const fakeTls = new EventEmitter();
  fakeTls.destroy = () => {};
  tls.connect = () => {
    process.nextTick(() => fakeTls.emit('secureConnect'));
    return fakeTls;
  };
  const { e, s } = await connectOnce(agent);
  assert.equal(e, null);
  assert.equal(s, fakeTls);
});

test('a non-2xx CONNECT with a small body reuses the proxy socket', async (t) => {
  for (const response of [
    'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello',
    'HTTP/1.1 407 Proxy Authentication Required\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n',
  ]) {
    const { state, url } = await rawProxy(t, (socket) => socket.write(response));
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    const first = await connectOnce(agent);
    assert.match(first.e.message, /proxy CONNECT failed: (502|407)/);
    const second = await connectOnce(agent);
    assert.match(second.e.message, /proxy CONNECT failed: (502|407)/);
    assert.equal(state.requests, 2);
    assert.equal(state.connections, 1, `socket reused after: ${response.split('\r\n')[0]}`);
    agent.destroy();
  }
});
