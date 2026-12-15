'use strict';
// Agent tests: keep-alive settings and the proxy CONNECT path against
// a local stub proxy.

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

  // Password-only auth (:pass@host) likewise sends the credentials.
  let seen3 = null;
  const proxy3 = http.createServer();
  proxy3.on('connect', (req, socket) => {
    seen3 = req.headers['proxy-authorization'];
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise((r) => proxy3.listen(0, '127.0.0.1', r));
  t.after(() => proxy3.close());
  const agent3 = createAgent(`http://:pass@127.0.0.1:${proxy3.address().port}`);
  await new Promise((resolve) => agent3.createConnection({ host: 'www.youtube.com' }, resolve));
  assert.equal(seen3, `Basic ${Buffer.from(':pass').toString('base64')}`);
  agent3.destroy();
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
      const deadline = Date.now() + 2_000;
      while (!sawConnect && Date.now() < deadline) await new Promise((r) => setImmediate(r));
      assert.equal(sawConnect, true, `${stage} stage: CONNECT reached the proxy`);
      mock.timers.tick(9_999);
      assert.equal(outcome, 'still-pending', `${stage} stage: no failure before 10s`);
      mock.timers.tick(1);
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
  // The TLS handshake itself is stubbed (a local self-signed server
  // would fail certificate validation for www.youtube.com, and the
  // agent takes no CA option); what is verified is the wiring:
  // CONNECT 200 -> tls.connect({ socket, servername }) ->
  // secureConnect/error -> the agent callback, exactly once.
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

  // Success path.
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
