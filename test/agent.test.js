'use strict';
// Agent tests: proxy URL parsing, CONNECT issuance and
// deadlines against stub proxies.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const tls = require('node:tls');
const { createAgent, parseProxyUrl } = require('../src/agent');
const { mock } = test;
const { sleep, listen, waitFor } = require('../test-helpers/common');
const config = require('../src/config');
const { makeAgent, rawProxy, refusingProxy, connectOnce, stubTlsSocket } = require('../test-helpers/agent');

test('no proxy -> plain keep-alive agent', () => {
  const agent = makeAgent(null);
  assert.equal(agent.keepAlive, true);
  // Sized as server.js sizes it: player concurrency plus the
  // session pool, with two spare (16 at production values).
  assert.equal(
    agent.maxSockets,
    config.upstreamConcurrency + config.sessionPoolSize + 2
  );
  // The injected size is the agent's bound, not a default
  // of its own.
  const small = createAgent(null, 3);
  assert.equal(small.maxSockets, 3);
  small.destroy();
  // Idle pooled sockets live 120s (timeout); keepAliveMsecs is
  // the TCP keep-alive probe delay, a separate 30s knob.
  assert.equal(agent.options.timeout, 120_000);
  assert.equal(agent.options.keepAliveMsecs, 30_000);
  assert.equal(agent.options.scheduling, 'lifo');
  agent.destroy();
});

test('proxy CONNECT is issued with auth; a non-200 answer fails the connection', async (t) => {
  let seen = null;
  const { proxy } = await refusingProxy(t, (req, socket) => {
    seen = { url: req.url, auth: req.headers['proxy-authorization'] };
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  const agent = makeAgent(`http://user:pass@127.0.0.1:${proxy.address().port}`);
  const err = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com', port: 443, timeout: 10_000 }, (e) => resolve(e));
  });
  assert.ok(err.message.includes('proxy CONNECT failed: 502'));
  assert.equal(seen.url, 'www.youtube.com:443');
  assert.equal(seen.auth, `Basic ${Buffer.from('user:pass').toString('base64')}`);
  agent.destroy();

  // Password-less auth (user@host) still sends Proxy-Authorization,
  // with the empty password after the colon.
  let seen2 = null;
  const { proxy: proxy2 } = await refusingProxy(t, (req, socket) => {
    seen2 = req.headers['proxy-authorization'];
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  const agent2 = makeAgent(`http://user@127.0.0.1:${proxy2.address().port}`);
  await new Promise((resolve) => agent2.createConnection({ host: 'www.youtube.com', port: 443, timeout: 10_000 }, resolve));
  assert.equal(seen2, `Basic ${Buffer.from('user:').toString('base64')}`);
  agent2.destroy();

  // A password with no username (:pass@host) is a malformed
  // authority and a construction error, not anonymous auth.
  assert.throws(() => makeAgent('http://:pass@127.0.0.1:3128'), /HTTPS_PROXY/);
  assert.throws(() => makeAgent('http://@127.0.0.1:3128'), /HTTPS_PROXY/);
});

test('a malformed proxy URL throws at construction, not per request', () => {
  assert.throws(() => makeAgent('not a url'));
  // Only plain-http proxies can take a CONNECT over a clear socket;
  // https/socks URLs are rejected instead of being silently misused.
  assert.throws(() => makeAgent('https://127.0.0.1:3128'), /http/i);
  assert.throws(() => makeAgent('socks5://127.0.0.1:1080'), /http/i);
  assert.throws(() => makeAgent('http://127.0.0.1:0'));
  // Malformed percent-encoding in the credentials is a construction
  // error too, not a per-request surprise.
  assert.throws(() => makeAgent('http://%E0%A4%A@127.0.0.1:3128'), /HTTPS_PROXY/);
  assert.throws(() => makeAgent('http://user:%E0%A4%A@127.0.0.1:3128'), /HTTPS_PROXY/);
});

test('a proxy URL without an explicit port throws at construction', () => {
  assert.throws(() => makeAgent('http://127.0.0.1'), /explicit port/);
  // An explicitly written :80 counts as explicit even though the URL
  // parser strips the default port from .port.
  const agent = makeAgent('http://127.0.0.1:80');
  agent.destroy();
  // Same for an IPv6 authority, whose colons must not be mistaken
  // for the port separator.
  const v6 = makeAgent('http://[::1]:80');
  v6.destroy();
  assert.throws(() => makeAgent('http://[::1]'), /explicit port|HTTPS_PROXY/);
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
    await listen(proxy);
    t.after(() => {
      for (const s of sockets) s.destroy();
      proxy.close();
    });
    const agent = makeAgent(`http://127.0.0.1:${proxy.address().port}`);
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let outcome = 'still-pending';
      agent.createConnection({ host: 'www.youtube.com', port: 443, timeout: 10_000 }, (e) => {
        outcome = e;
      });
      // Let the CONNECT reach the stub (real I/O; the harness
      // poll runs on real timers), then advance the mocked clock.
      await waitFor(() => sawConnect, 'the CONNECT to reach the proxy');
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
  // would fail validation for www.youtube.com. What is verified
  // is the wiring: CONNECT 200 ->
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
  await listen(proxy);
  t.after(() => {
    for (const s of proxySockets) s.destroy();
    proxy.close();
  });
  const agent = makeAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());

  let tlsOptions = null;
  const tlsStub = stubTlsSocket();
  tls.connect = (options) => {
    tlsOptions = options;
    process.nextTick(() => tlsStub.emit('secureConnect'));
    return tlsStub;
  };
  let callbacks = 0;
  const outcome = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com', port: 443, timeout: 10_000 }, (err, sock) => {
      callbacks++;
      resolve({ err, sock });
    });
  });
  assert.equal(outcome.err, null);
  assert.equal(outcome.sock, tlsStub);
  assert.equal(tlsOptions.servername, 'www.youtube.com');
  assert.ok(tlsOptions.socket, 'the CONNECT socket is handed to TLS');
  // A second secureConnect must not re-fire the callback.
  tlsStub.emit('secureConnect');
  assert.equal(callbacks, 1);

  // TLS failure path: the error reaches the callback and the
  // half-open TLS socket is torn down.
  const failingTls = stubTlsSocket();
  tls.connect = () => {
    process.nextTick(() => failingTls.emit('error', new Error('tls handshake failed')));
    return failingTls;
  };
  let failureCallbacks = 0;
  const failure = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com', port: 443, timeout: 10_000 }, (err) => {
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

test('a path, query or hash after the proxy authority is ignored', () => {
  for (const url of [
    'http://127.0.0.1:3128/foo?x=1#frag',
    'http://127.0.0.1:3128/?',
    'http://127.0.0.1:3128/#',
    'http://127.0.0.1:3128/../',
  ]) {
    assert.equal(parseProxyUrl(url).port, 3128, url);
  }
  // Missing slashes after the scheme read the same authority.
  assert.equal(parseProxyUrl('http:127.0.0.1:3128').port, 3128);
  assert.equal(parseProxyUrl('http:/127.0.0.1:3128').port, 3128);
});

test('the raw proxy authority is judged as written, not as the URL parser rewrites it', () => {
  // Each of these names a different destination as written
  // than as parsed -- a stripped tab, a backslash read as a
  // slash -- so it is refused.
  for (const url of [
    'http://127.0.0.1\t:3128', // control character the parser strips
    'http://us\ter:pass@127.0.0.1:3128',
    'http://127.0.0.1\\@evil.example:3128', // backslash in the authority
    'http://user:pa\\ss@127.0.0.1:3128',
    'http://127.0.0.1:65536', // out of range
    'http://127.0.0.1:abc', // not a port at all
    'http://127.0.0.1:', // empty port
  ]) {
    assert.throws(() => parseProxyUrl(url), /HTTPS_PROXY/, JSON.stringify(url));
  }
  // Percent-encoding in the credentials is the one place it
  // belongs: decoded, colon and @ included.
  const parsed = parseProxyUrl('http://user%40name:pa%40ss@127.0.0.1:3128');
  assert.equal(parsed.username, 'user@name');
  assert.equal(parsed.password, 'pa@ss');
  // A percent-encoded host decodes deterministically to the
  // hostname that is judged and connected to.
  assert.equal(parseProxyUrl('http://exa%6dple.com:3128').hostname, 'example.com');
  assert.equal(parseProxyUrl('http://%31%32%37.0.0.1:3128').hostname, '127.0.0.1');
  // A decoded control character in a credential travels
  // base64-encoded and is taken as stated.
  assert.equal(parseProxyUrl('http://user:pa%09ss@127.0.0.1:3128').password, 'pa\tss');
  // IPv4 spellings the parser normalizes are taken in their
  // normalized form, leading-zero octets included.
  assert.equal(parseProxyUrl('http://010.0.0.1:3128').hostname, '8.0.0.1');
  assert.equal(parseProxyUrl('http://127.000.0.1:3128').hostname, '127.0.0.1');
  assert.equal(parseProxyUrl('http://010.0.0.1.:3128').hostname, '8.0.0.1');
  assert.equal(parseProxyUrl('http://user:pass@010.0.0.1:3128').hostname, '8.0.0.1');
  assert.equal(parseProxyUrl('http://%30%31%30.0.0.1:3128').hostname, '8.0.0.1');
  assert.equal(parseProxyUrl('http://０１０.0.0.1:3128').hostname, '8.0.0.1');
  assert.equal(parseProxyUrl('http://010。0。0。1:3128').hostname, '8.0.0.1');
  assert.equal(parseProxyUrl('http://2130706433:3128').hostname, '127.0.0.1');
  assert.equal(parseProxyUrl('http://0x7f000001:3128').hostname, '127.0.0.1');
  assert.equal(parseProxyUrl('http://127.1:3128').hostname, '127.0.0.1');
  assert.equal(parseProxyUrl('http://0x7f.1:3128').hostname, '127.0.0.1');
  assert.equal(parseProxyUrl('http://0.0.0.0:3128').hostname, '0.0.0.0');
  assert.equal(parseProxyUrl('http://01.example.com:3128').hostname, '01.example.com');
  // A leading-zero port is read as the port it spells.
  assert.equal(parseProxyUrl('http://127.0.0.1:03128').port, 3128);
  assert.equal(parseProxyUrl('http://[::1]:03128').port, 3128);
});

test('a pending CONNECT honors the request timeout and abort signal', async (t) => {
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
  await listen(proxy);
  t.after(() => {
    for (const s of sockets) s.destroy();
    proxy.close();
  });
  const agent = makeAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());

  // A short per-request timeout caps the CONNECT deadline instead
  // of leaving the pending socket for the full 10s.
  const started = Date.now();
  const timeoutErr = await new Promise((resolve) => {
    agent.createConnection({ host: 'www.youtube.com', port: 443, timeout: 60 }, (e) => resolve(e));
  });
  assert.match(timeoutErr.message, /timeout/i);
  assert.ok(Date.now() - started < 2_000, 'CONNECT deadline followed the request timeout');

  // Aborting tears the pending CONNECT down at once, and the proxy
  // side sees its socket close.
  const controller = new AbortController();
  const aborted = new Promise((resolve) => {
    agent.createConnection(
      { host: 'www.youtube.com', port: 443, timeout: 10_000, proxyConnectSignal: controller.signal },
      (e) => resolve(e)
    );
  });
  // This CONNECT carries no request timeout, so its own deadline
  // is 10s: the wait states a longer one, or load alone decides
  // which of the two same-length timers fires first.
  await waitFor(() => connects >= 2, 'the next CONNECT to start', 30_000);
  assert.equal(connects, 2);
  controller.abort();
  const abortErr = await aborted;
  assert.equal(abortErr.name, 'AbortError');
  await waitFor(() => tornDown >= 2, 'both CONNECT sockets to be torn down');
  assert.equal(tornDown, 2, 'both pending CONNECT sockets are torn down');
});

test('a CONNECT stated without a finite timeout gets the full deadline, not an instant one', async (t) => {
  const { proxy } = await refusingProxy(t, () => {
    // Silence: the CONNECT is never answered, so only the
    // deadline (or the abort below) can settle it.
  });
  const agent = makeAgent(`http://127.0.0.1:${proxy.address().port}`);
  const controller = new AbortController();
  const outcomes = [undefined, Infinity].map((timeout) => {
    let settled = 'still-pending';
    const done = new Promise((resolve) => {
      agent.createConnection(
        { host: 'www.youtube.com', port: 443, timeout, proxyConnectSignal: controller.signal },
        (e) => {
          settled = e;
          resolve(e);
        }
      );
    });
    return { done, settled: () => settled };
  });
  await sleep(100);
  for (const outcome of outcomes) {
    assert.equal(outcome.settled(), 'still-pending', 'no instant timeout without a finite one');
  }
  controller.abort();
  for (const outcome of outcomes) {
    assert.equal((await outcome.done).name, 'AbortError');
  }
  agent.destroy();
});

test('a decoded username containing a colon is a construction error', () => {
  assert.throws(() => parseProxyUrl('http://a%3Ab@127.0.0.1:3128'), /HTTPS_PROXY/);
  assert.equal(parseProxyUrl('http://a%01b@127.0.0.1:3128').username, 'a\x01b');
  assert.equal(parseProxyUrl('http://a%7Fb:pass@127.0.0.1:3128').username, 'a\x7fb');
  // A colon inside the password is fine: it is the separator's job.
  assert.equal(parseProxyUrl('http://user:p%3Ass@127.0.0.1:3128').password, 'p:ss');
});

test('any 2xx CONNECT answer establishes the tunnel', async (t) => {
  const originalConnect = tls.connect;
  t.after(() => {
    tls.connect = originalConnect;
  });
  const { url } = await rawProxy(t, (socket) => {
    socket.write('HTTP/1.1 204 No Content\r\n\r\n');
  });
  const agent = makeAgent(url);
  t.after(() => agent.destroy());
  const tlsStub = stubTlsSocket();
  tls.connect = () => {
    process.nextTick(() => tlsStub.emit('secureConnect'));
    return tlsStub;
  };
  const { e, s } = await connectOnce(agent);
  assert.equal(e, null);
  assert.equal(s, tlsStub);
});

test('a CONNECT whose signal is already aborted is never sent', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  const agent = makeAgent(url);
  t.after(() => agent.destroy());
  const controller = new AbortController();
  controller.abort();
  const err = await new Promise((resolve) => {
    agent.createConnection(
      { host: 'www.youtube.com', port: 443, timeout: 10_000, proxyConnectSignal: controller.signal },
      (e) => resolve(e)
    );
  });
  assert.equal(err.name, 'AbortError');
  assert.equal(state.connections, 0, 'no socket was opened for the aborted CONNECT');
});
