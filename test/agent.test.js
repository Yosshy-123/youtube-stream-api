'use strict';
// Agent tests: proxy URL parsing, keep-alive pooling, and the
// CONNECT path (deadlines, caps, TLS handoff) against stub proxies.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createAgent, parseProxyUrl } = require('../src/agent');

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
  assert.match(err.message, /proxy CONNECT failed: 502/);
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
  const { mock } = require('node:test');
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
  const tls = require('tls');
  const { EventEmitter } = require('events');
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
  assert.match(failure.message, /tls handshake failed/);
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
  while (connects < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(connects, 2);
  controller.abort();
  const abortErr = await aborted;
  assert.equal(abortErr.name, 'AbortError');
  const closeDeadline = Date.now() + 10_000;
  while (tornDown < 2 && Date.now() < closeDeadline) {
    await new Promise((r) => setTimeout(r, 5));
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
    await new Promise((r) => setTimeout(r, 5));
  }
  await new Promise((r) => setTimeout(r, 250)); // an excess CONNECT, if issued, would land here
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
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(connects, agent.maxSockets + 1, 'queued CONNECT starts when a slot frees');

  for (const c of controllers) c.abort();
  await Promise.all(outcomes);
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
  while (connects < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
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
  while (connects < 2 && Date.now() < secondDeadline) await new Promise((r) => setTimeout(r, 5));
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
  while (connects < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(connects, 1, 'only the first CONNECT is pending');
  // Drop the three middle queued entries, then free the slot: the
  // last entry must start, skipping the dropped husks.
  controllers[1].abort();
  controllers[2].abort();
  controllers[3].abort();
  controllers[0].abort();
  const startDeadline = Date.now() + 10_000;
  while (connects < 2 && Date.now() < startDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(connects, 2, 'the surviving queued connection started');
  controllers[4].abort();
  const errors = await Promise.all(outcomes);
  assert.ok(errors.every((e) => e.name === 'AbortError'));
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
function rawProxy(t, respond) {
  const net = require('net');
  const state = { connections: 0, requests: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    state.connections++;
    sockets.add(socket);
    socket.on('error', () => {});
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
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        for (const s of sockets) s.destroy();
        server.close();
      });
      resolve({ state, url: `http://127.0.0.1:${server.address().port}` });
    })
  );
}

const connectOnce = (agent) =>
  new Promise((resolve) => agent.createConnection({ host: 'www.youtube.com' }, (e, s) => resolve({ e, s })));

test('any 2xx CONNECT answer establishes the tunnel', async (t) => {
  const tls = require('tls');
  const { EventEmitter } = require('events');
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

test('CONNECT Connection header decides proxy socket reuse', async (t) => {
  for (const [response, connections] of [
    ['HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 5\r\n\r\nhello', 2],
    ['HTTP/1.0 502 Bad Gateway\r\nConnection: keep-alive\r\nContent-Length: 5\r\n\r\nhello', 1],
    ['HTTP/1.0 502 Bad Gateway\r\nProxy-Connection: keep-alive\r\nContent-Length: 5\r\n\r\nhello', 1],
  ]) {
    const { state, url } = await rawProxy(t, (socket) => socket.write(response));
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    await connectOnce(agent);
    await connectOnce(agent);
    assert.equal(state.connections, connections, response.split('\r\n')[0]);
    agent.destroy();
  }
});

test('a non-2xx CONNECT body past the cap destroys the proxy socket', async (t) => {
  const { state, url } = await rawProxy(t, (socket, n) => {
    if (n === 1) {
      socket.write(
        `HTTP/1.1 502 Bad Gateway\r\nContent-Length: ${70_000}\r\n\r\n${'x'.repeat(70_000)}`
      );
    } else {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello');
    }
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.match(first.e.message, /too large/);
  const second = await connectOnce(agent);
  assert.match(second.e.message, /proxy CONNECT failed: 502/);
  assert.equal(state.connections, 2, 'the over-cap socket was destroyed, not reused');
});

test('fragmented CONNECT head and chunked error body parse incrementally and reuse the socket', async (t) => {
  // The answer dribbles out a few bytes at a time, splitting the
  // status line, the header delimiter, a chunk-size line, chunk
  // data and a trailer: the parser must resume where it stopped
  // each time, not need the whole response in one chunk.
  const response =
    'HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\n' +
    '5;ext=x\r\nhello\r\n3\r\nbye\r\n0\r\nX-Trailer: y\r\n\r\n';
  const { state, url } = await rawProxy(t, async (socket) => {
    socket.setNoDelay(true);
    for (let i = 0; i < response.length; i += 2) {
      socket.write(response.slice(i, i + 2));
      await new Promise((r) => setImmediate(r));
    }
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.match(first.e.message, /proxy CONNECT failed: 502/);
  const second = await connectOnce(agent);
  assert.match(second.e.message, /proxy CONNECT failed: 502/);
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 1, 'fragmented chunked body still ends cleanly enough to reuse');
});

test('many small chunks in a fragmented chunked body resume without losing framing', async (t) => {
  const parts = ['HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\n'];
  for (let i = 0; i < 200; i++) parts.push(`64\r\n${'x'.repeat(100)}\r\n`);
  parts.push('0\r\n\r\n');
  const response = parts.join('');
  const { state, url } = await rawProxy(t, async (socket) => {
    socket.setNoDelay(true);
    for (let i = 0; i < response.length; i += 13) {
      socket.write(response.slice(i, i + 13));
      await new Promise((r) => setImmediate(r));
    }
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.match(first.e.message, /proxy CONNECT failed: 502/);
  const second = await connectOnce(agent);
  assert.match(second.e.message, /proxy CONNECT failed: 502/);
  assert.equal(state.connections, 1);
});

test('interim 1xx CONNECT answers are skipped before the final answer', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write(
      'HTTP/1.1 100 Continue\r\n\r\n' +
        'HTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\n' +
        'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello'
    );
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.match(first.e.message, /proxy CONNECT failed: 502/);
  const second = await connectOnce(agent);
  assert.match(second.e.message, /proxy CONNECT failed: 502/);
  assert.equal(state.connections, 1, 'socket reused after interim responses plus a final body');
});

test('a 304 CONNECT answer carries no body, whatever its headers claim', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write('HTTP/1.1 304 Not Modified\r\nContent-Length: 100\r\n\r\n');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.match(first.e.message, /proxy CONNECT failed: 304/);
  const second = await connectOnce(agent);
  assert.match(second.e.message, /proxy CONNECT failed: 304/);
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 1, 'no phantom 100-byte body was waited for; socket reused');
});

test('a close-delimited CONNECT error body completes when the proxy closes', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\nhello');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.match(first.e.message, /proxy CONNECT failed: 502/);
  const second = await connectOnce(agent);
  assert.match(second.e.message, /proxy CONNECT failed: 502/);
  assert.equal(state.connections, 2, 'a close-delimited socket is never reused');
});

test('a reused proxy socket that dies before any response byte is retried on a fresh socket', async (t) => {
  const net = require('net');
  const state = { connections: 0, requests: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    state.connections++;
    const connection = state.connections;
    sockets.add(socket);
    socket.on('error', () => {});
    let buffer = '';
    let requestsOnConnection = 0;
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      while (buffer.includes('\r\n\r\n')) {
        buffer = buffer.slice(buffer.indexOf('\r\n\r\n') + 4);
        state.requests++;
        requestsOnConnection++;
        if (connection === 1 && requestsOnConnection === 2) {
          // The pooled socket turns out to be dead: it dies after
          // the CONNECT is written but before a single response
          // byte, so the CONNECT was never answered.
          socket.destroy();
        } else {
          socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello');
        }
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  const agent = createAgent(`http://127.0.0.1:${server.address().port}`);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.match(first.e.message, /proxy CONNECT failed: 502/);
  const second = await connectOnce(agent);
  assert.match(second.e.message, /proxy CONNECT failed: 502/, 'the retry on a fresh socket answers');
  assert.equal(state.connections, 2, 'exactly one fresh socket for the retry');
  assert.equal(state.requests, 3, 'first CONNECT, dead reused CONNECT, retried CONNECT');
});

test('proxy URL raw path must be empty or a single slash, dot segments included', () => {
  assert.equal(parseProxyUrl('http://127.0.0.1:3128').port, 3128);
  assert.equal(parseProxyUrl('http://127.0.0.1:3128/').port, 3128);
  for (const url of [
    'http://127.0.0.1:3128/../',
    'http://127.0.0.1:3128/./',
    'http://127.0.0.1:3128/%2e%2e/',
    'http://127.0.0.1:3128/%2E./',
    'http://127.0.0.1:3128/foo/..',
    'http://127.0.0.1:3128//',
    'http://127.0.0.1:3128\\../',
    'http://127.0.0.1:3128\\',
  ]) {
    assert.throws(() => parseProxyUrl(url), /HTTPS_PROXY/, url);
  }
});

test('thirty reuses of one pooled proxy socket stack no pool listeners', async (t) => {
  // Each release arms error/close/timeout/readable pool listeners;
  // each acquire must remove every one of them. The timeout
  // listener is the easy one to leave behind (setTimeout registers
  // it), and a leaked one per cycle trips Node's max-listeners
  // warning well before thirty cycles.
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning);
  process.on('warning', onWarning);
  try {
    for (let i = 0; i < 30; i++) {
      const { e } = await connectOnce(agent);
      assert.match(e.message, /proxy CONNECT failed: 502/);
    }
  } finally {
    process.removeListener('warning', onWarning);
  }
  assert.equal(state.requests, 30);
  assert.equal(state.connections, 1, 'the same pooled socket served every CONNECT');
  assert.deepEqual(
    warnings.filter((w) => w.name === 'MaxListenersExceededWarning'),
    [],
    'no pool listener accumulated across reuse cycles'
  );
});

test('the CONNECT answer is capped cumulatively at 128KiB, interim heads and chunk framing included', async (t) => {
  const final = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
  const interim = (total) => {
    const head = 'HTTP/1.1 100 Continue\r\nX-Pad: ';
    const tail = '\r\n\r\n';
    return head + 'x'.repeat(total - head.length - tail.length) + tail;
  };
  const small = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
  const run = async (firstResponse) => {
    const { state, url } = await rawProxy(t, (socket, n) => {
      socket.write(n === 1 ? firstResponse : small);
    });
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    const first = await connectOnce(agent);
    const second = await connectOnce(agent);
    agent.destroy();
    return { state, first, second };
  };

  // Exactly at the cap, spread over three interim heads (each
  // inside the per-head cap) plus the final answer: accepted, and
  // the socket is reused.
  const exact =
    interim(45_000) + interim(45_000) + interim(131_072 - 90_000 - final.length) + final;
  assert.equal(exact.length, 131_072);
  const atCap = await run(exact);
  assert.match(atCap.first.e.message, /proxy CONNECT failed: 502/);
  assert.match(atCap.second.e.message, /proxy CONNECT failed: 502/);
  assert.equal(atCap.state.connections, 1, 'an answer exactly at the cap reuses its socket');

  // One byte past it: refused at once and the socket destroyed,
  // even though every individual head is inside its own cap.
  const over = await run(interim(45_001) + interim(45_000) + interim(131_072 - 90_000 - final.length) + final);
  assert.match(over.first.e.message, /proxy CONNECT response too large/);
  assert.match(over.second.e.message, /proxy CONNECT failed: 502/);
  assert.equal(over.state.connections, 2, 'the over-cap socket was destroyed, not reused');

  // Chunk extensions count too: two 40,000-byte extension lines
  // behind a 60,000-byte interim head cross the cumulative cap
  // mid-body, before any trailer arrives.
  const extensions =
    interim(60_000) +
    'HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\n' +
    `5;ext=${'x'.repeat(40_000)}\r\nhello\r\n` +
    `5;ext=${'x'.repeat(40_000)}\r\nhello\r\n` +
    '0\r\n\r\n';
  const extRun = await run(extensions);
  assert.match(extRun.first.e.message, /proxy CONNECT response too large/);
  assert.equal(extRun.state.connections, 2);

  // And trailers: a 22,000-byte trailer is inside the 64KiB
  // chunked-body cap on its own, but behind a 60,000-byte interim
  // head and a padded final head the cumulative total crosses it.
  const trailerHead = 'HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\nX-Pad: ';
  const trailer =
    interim(60_000) +
    trailerHead + 'x'.repeat(50_000) + '\r\n\r\n' +
    '5\r\nhello\r\n0\r\n' +
    `X-Trailer: ${'y'.repeat(22_000)}\r\n\r\n`;
  const trailerRun = await run(trailer);
  assert.match(trailerRun.first.e.message, /proxy CONNECT response too large/);
  assert.equal(trailerRun.state.connections, 2);
});

test('extra bytes on an idle pooled proxy socket destroy it instead of answering the next CONNECT', async (t) => {
  // Nothing may speak on the socket between CONNECTs. Junk sent
  // while the socket sits pooled must drop it, so the next
  // CONNECT runs on a fresh socket and gets its real answer —
  // never a parse of the junk as a response head.
  let serverSocket = null;
  const { state, url } = await rawProxy(t, (socket) => {
    serverSocket = socket;
    socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.match(first.e.message, /proxy CONNECT failed: 502/);
  assert.equal(state.connections, 1);
  serverSocket.write('junk-that-is-not-a-connect-answer');
  await new Promise((r) => setTimeout(r, 250)); // let the junk reach the pooled socket
  const second = await connectOnce(agent);
  assert.match(second.e.message, /proxy CONNECT failed: 502/, 'the fresh socket answers');
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 2, 'the polluted pooled socket was destroyed, not reused');
});

test('chunked CONNECT error body anomalies fail the connection and destroy the socket', async (t) => {
  const head = 'HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\n';
  const small = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
  // Each anomaly answers the first CONNECT; the second CONNECT is
  // answered cleanly, and must run on a fresh socket: a body the
  // parser could not frame to its end never returns its socket to
  // the pool.
  const run = async (firstResponse) => {
    const { state, url } = await rawProxy(t, (socket, n) => {
      if (n === 1 && firstResponse === null) {
        // Truncated chunk, then the proxy closes mid-body.
        socket.end(`${head}5\r\nhel`);
      } else {
        socket.write(n === 1 ? firstResponse : small);
      }
    });
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    const first = await connectOnce(agent);
    const second = await connectOnce(agent);
    agent.destroy();
    assert.match(second.e.message, /proxy CONNECT failed: 502/);
    assert.equal(state.connections, 2, 'the anomalous socket was destroyed, not reused');
    return first;
  };

  // A chunk size that is not hex at all.
  assert.match((await run(`${head}zz\r\nhello\r\n0\r\n\r\n`)).e.message, /malformed response/);
  // A chunk size with a sign or a fraction is not hex either.
  assert.match((await run(`${head}-5\r\nhello\r\n0\r\n\r\n`)).e.message, /malformed response/);
  assert.match((await run(`${head}5.0\r\nhello\r\n0\r\n\r\n`)).e.message, /malformed response/);
  // One stated chunk past the error-body cap, refused on the size
  // line alone without reading the body.
  assert.match((await run(`${head}10001\r\n`)).e.message, /error body too large/);
  // Chunks that are each in cap but sum past it.
  const manyChunks =
    head + `${'2710\r\n' + 'x'.repeat(10_000) + '\r\n'}`.repeat(7) + '0\r\n\r\n';
  assert.match((await run(manyChunks)).e.message, /error body too large/);
  // A chunk-size line (extension) that never terminates inside
  // the cap.
  assert.match(
    (await run(`${head}5;ext=${'x'.repeat(70_000)}`)).e.message,
    /error body too large/
  );
  // Trailers summing past the cap, each line small.
  const trailers = `${head}5\r\nhello\r\n0\r\n` +
    `X-Trailer: ${'y'.repeat(1_000)}\r\n`.repeat(70) + '\r\n';
  assert.match((await run(trailers)).e.message, /error body too large/);
  // Extra bytes after the final chunk: the body framed cleanly,
  // but the socket is polluted and must not be reused.
  assert.match((await run(`${head}5\r\nhello\r\n0\r\n\r\njunk`)).e.message, /proxy CONNECT failed: 502/);
  // The proxy closes in the middle of a chunk.
  assert.match((await run(null)).e.message, /socket closed/);

  // Uppercase hex sizes and extensions frame normally and reuse.
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write(`${head}A;ext=x\r\n0123456789\r\n0\r\n\r\n`);
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  assert.match((await connectOnce(agent)).e.message, /proxy CONNECT failed: 502/);
  assert.match((await connectOnce(agent)).e.message, /proxy CONNECT failed: 502/);
  assert.equal(state.connections, 1, 'a well-framed chunked body reuses its socket');
});

test('TLS options from the caller are forwarded to the tunnelled handshake', async (t) => {
  const tls = require('tls');
  const { EventEmitter } = require('events');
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
    for (const sock of proxySockets) sock.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());
  let tlsOptions = null;
  const fakeTls = new EventEmitter();
  fakeTls.destroy = () => {};
  tls.connect = (options) => {
    tlsOptions = options;
    process.nextTick(() => fakeTls.emit('secureConnect'));
    return fakeTls;
  };
  const ca = '-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----';
  const checkServerIdentity = () => undefined;
  const pskCallback = () => null;
  const outcome = await new Promise((resolve) => {
    agent.createConnection(
      {
        host: 'www.youtube.com',
        servername: 'pinned.example.com',
        ca,
        rejectUnauthorized: false,
        ALPNProtocols: ['http/1.1'],
        minVersion: 'TLSv1.2',
        checkServerIdentity,
        pskCallback,
        minDHSize: 2048,
        enableTrace: true,
        allowPartialTrustChain: true,
        certificateCompression: ['zlib'],
        privateKeyEngine: 'engine',
        privateKeyIdentifier: 'key-id',
        secureOptions: 0x1234,
        highWaterMark: 65_536,
        headers: { 'X-Not-Tls': '1' },
      },
      (err, sock) => resolve({ err, sock })
    );
  });
  assert.equal(outcome.err, null);
  assert.equal(tlsOptions.servername, 'pinned.example.com');
  assert.equal(tlsOptions.host, 'www.youtube.com', 'host rides along for identity checking');
  assert.equal(tlsOptions.ca, ca);
  assert.equal(tlsOptions.rejectUnauthorized, false);
  assert.deepEqual(tlsOptions.ALPNProtocols, ['http/1.1']);
  assert.equal(tlsOptions.minVersion, 'TLSv1.2');
  assert.equal(tlsOptions.checkServerIdentity, checkServerIdentity);
  assert.equal(tlsOptions.pskCallback, pskCallback);
  assert.equal(tlsOptions.minDHSize, 2048);
  assert.equal(tlsOptions.enableTrace, true);
  assert.equal(tlsOptions.allowPartialTrustChain, true);
  assert.deepEqual(tlsOptions.certificateCompression, ['zlib']);
  assert.equal(tlsOptions.privateKeyEngine, 'engine');
  assert.equal(tlsOptions.privateKeyIdentifier, 'key-id');
  assert.equal(tlsOptions.secureOptions, 0x1234);
  assert.equal(tlsOptions.highWaterMark, 65_536);
  assert.equal(tlsOptions.headers, undefined, 'non-TLS options are not forwarded');

  // An IP-literal target carries no SNI name, and the host
  // handed to TLS for identity checking is the bare address.
  const ipOutcome = await new Promise((resolve) => {
    agent.createConnection(
      { host: '[2606:4700:4700::1111]' },
      (err, sock) => resolve({ err, sock })
    );
  });
  assert.equal(ipOutcome.err, null);
  assert.equal(tlsOptions.host, '2606:4700:4700::1111');
  assert.equal(tlsOptions.servername, undefined, 'no SNI name for an IP literal');
});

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
    assert.match(err.message, /invalid target/, JSON.stringify(options));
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
  await new Promise((r) => setTimeout(r, 250)); // let the pending CONNECTs reach the proxy
  agent.destroy();
  const errors = await Promise.all(outcomes);
  assert.equal(errors.length, 20);
  for (const err of errors) {
    assert.match(err.message, /agent destroyed/);
  }
  const after = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com' }, (e) => resolve(e));
  });
  assert.match(after.message, /agent destroyed/);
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
  while (connects < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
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
  while (connects < 2 && Date.now() < startDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(connects, 2, 'first surviving queued connection started');
  controllers[total - 2].abort();
  while (connects < 3 && Date.now() < startDeadline) await new Promise((r) => setTimeout(r, 5));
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
  assert.match(err.message, /malformed response/);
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
    assert.match(err.message, /proxy CONNECT failed: 502/);
  }
  assert.equal(connects, 2, 'the close-delimited socket was not reused');
});

test('a TLS session ticket is offered on the next tunnelled connection', async (t) => {
  const tls = require('tls');
  const { EventEmitter } = require('events');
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
  const tls = require('tls');
  const { EventEmitter } = require('events');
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
  assert.match(failed.err.message, /handshake rejected/);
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
      assert.match(err.message, /invalid target/);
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
  const net = require('net');
  const { EventEmitter } = require('events');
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
      assert.match((await outcome).message, /proxy CONNECT failed: 502/);
      assert.deepEqual(
        socket.noDelayCalls,
        expected,
        `noDelay ${options.noDelay}: setNoDelay calls`
      );
      agent.destroy();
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
  assert.ok(first.every(({ e }) => /proxy CONNECT failed: 502/.test(e.message)));
  assert.equal(state.connections, 17);
  assert.equal(state.requests, 17);
  // Sixteen sockets were pooled and are reused; the seventeenth
  // was destroyed, so one fresh connection is needed again.
  const second = await Promise.all(Array.from({ length: 17 }, () => connectOnce(agent)));
  assert.ok(second.every(({ e }) => /proxy CONNECT failed: 502/.test(e.message)));
  assert.equal(state.requests, 34);
  assert.equal(state.connections, 18, 'only the destroyed excess socket is replaced');
});

test('the TLS session cache caps at 16 entries, least recently stored first out', async (t) => {
  const tls = require('tls');
  const { EventEmitter } = require('events');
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
