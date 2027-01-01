'use strict';
// Agent tests: proxy URL parsing, CONNECT issuance and
// deadlines against stub proxies.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { EventEmitter, getEventListeners } = require('node:events');
const { createAgent, parseProxyUrl } = require('../src/agent');
const { mock } = test;
const { realSleep, listen, waitFor, trackSockets, raceTimeout, assertChildExits, trackLiveTimers } = require('../test-helpers/common');
const { makeAgent, makeAgentFor, rawProxy, refusingProxy, connectOnce, countedConnection, stubTlsConnect, makeTunneledAgent } = require('../test-helpers/agent');
const tunnelEstablished = 'HTTP/1.1 200 Connection Established\r\n\r\n';

test('no proxy -> plain keep-alive agent', () => {
  const agent = makeAgent(null);
  assert.equal(agent.keepAlive, true);
  // Sized by createAgent from the stated caps: player
  // concurrency plus the session pool, with two spare
  // (12 + 2 + 2 at the fixed testConfig values).
  assert.equal(agent.maxSockets, 16);
  assert.equal(agent.maxFreeSockets, 16, 'free sockets stated at the cap');
  const small = createAgent(null, 1, 0);
  assert.equal(small.maxSockets, 3);
  small.destroy();
  // Idle pooled sockets live 120s (timeout); keepAliveMsecs is
  // the TCP keep-alive probe delay, a separate 30s knob.
  assert.equal(agent.options.timeout, 120_000);
  assert.equal(agent.options.keepAliveMsecs, 30_000);
  // Stated explicitly at Node's defaults (createAgent).
  assert.equal(agent.options.agentKeepAliveTimeoutBuffer, 1_000);
  assert.equal(agent.options.noDelay, true);
  assert.equal(agent.options.scheduling, 'lifo');
  agent.destroy();
});

test('proxy CONNECT is issued with auth; a 502 answer fails the connection', async (t) => {
  let seen = null;
  const { proxy } = await refusingProxy(t, (req, socket) => {
    seen = { url: req.url, auth: req.headers['proxy-authorization'] };
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  const agent = makeAgentFor(t, `http://user:pass@127.0.0.1:${proxy.address().port}`);
  const { e: err } = await connectOnce(t, agent);
  assert.ok(err.message.includes('proxy CONNECT failed: 502'));
  assert.equal(seen.url, 'www.youtube.com:443');
  assert.equal(seen.auth, `Basic ${Buffer.from('user:pass').toString('base64')}`);

  // Password-less auth (user@host) still sends Proxy-Authorization,
  // with the empty password after the colon.
  let seen2 = null;
  const { proxy: proxy2 } = await refusingProxy(t, (req, socket) => {
    seen2 = req.headers['proxy-authorization'];
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  const agent2 = makeAgentFor(t, `http://user@127.0.0.1:${proxy2.address().port}`);
  await connectOnce(t, agent2);
  assert.equal(seen2, `Basic ${Buffer.from('user:').toString('base64')}`);

  // A password with no username (:pass@host) is a malformed
  // authority and a construction error, not anonymous auth.
  assert.throws(() => makeAgent('http://:pass@127.0.0.1:3128'), /HTTPS_PROXY/);
  assert.throws(() => makeAgent('http://@127.0.0.1:3128'), /HTTPS_PROXY/);
});

test('a malformed proxy URL throws at construction, not per request', () => {
  // Only plain-http proxies can take a CONNECT over a clear socket;
  // https/socks are rejected, and a shorter scheme (ftp:) is refused
  // by the scheme guard alone -- taken as http it would send any
  // credentials as plain Basic auth. Hyphen-ended host labels and
  // malformed percent-encoding in credentials throw here too.
  for (const [url, pattern] of [
    ['not a url', /HTTPS_PROXY/],
    ['https://127.0.0.1:3128', /http/i],
    ['socks5://127.0.0.1:1080', /http/i],
    ['socks://127.0.0.1:1080', /http/i],
    ['ftp://127.0.0.1:1080', /http/i],
    ['http://127.0.0.1:0', /HTTPS_PROXY/],
    ['http://-bad-.com:8080', /HTTPS_PROXY/],
    ['http://%E0%A4%A@127.0.0.1:3128', /HTTPS_PROXY/],
    ['http://user:%E0%A4%A@127.0.0.1:3128', /HTTPS_PROXY/],
  ]) {
    assert.throws(() => makeAgent(url), pattern, url);
  }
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
  for (const [stage, timeout] of [['connect'], ['tls'], ['connect', 20_000]]) {
    const { state, url } = await refusingProxy(t, (req, socket) => {
      if (stage === 'tls') socket.write(tunnelEstablished);
      // then silence: no CONNECT answer, or no TLS ServerHello
    });
    const agent = makeAgent(url);
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      // No caller timeout stated in the first two cases:
      // the fixed 10s deadline itself is the bound. The
      // third states 20s, so only the min cap keeps the
      // deadline at 10s; a stated 10s caller timeout
      // would mask a longer constant through the min.
      const options = {};
      if (timeout !== undefined) options.timeout = timeout;
      const conn = countedConnection(agent, options);
      // Let the CONNECT reach the stub (real I/O; the harness
      // poll runs on real timers), then advance the mocked clock.
      await waitFor(() => state.connects >= 1, 'the CONNECT to reach the proxy');
      assert.equal(state.connects, 1, `${stage} stage: CONNECT reached the proxy`);
      // The mocked setTimeout clock counts only ticked time,
      // not the real time the CONNECT took to reach the
      // stub, so ticking to exactly 10_000 is the boundary
      // itself, not a race with that real time.
      mock.timers.tick(9_900);
      assert.equal(conn.state.callbacks, 0, `${stage} stage: no failure before 10s`);
      mock.timers.tick(100);
      assert.ok(conn.state.e instanceof Error, `${stage} stage: silent proxy must error at 10s, got ${conn.state.e}`);
      assert.match(conn.state.e.message, /timed?\s*out|timeout/i);
    } finally {
      mock.timers.reset();
      agent.destroy();
    }
  }
});

test('connectOnce\'s harness bound runs on the real timer under mocked timers', async (t) => {
  // The bound is captured before any test mocks setTimeout
  // (test-helpers/agent.js), so ticking the mocked clock
  // past the whole 30s bound must not fire it: a bound
  // armed on the mocked spelling would settle this
  // never-answering CONNECT as a harness timeout the
  // moment the tick lands. Judged directly on a stub
  // agent, so no agent deadline of its own can settle the
  // call first and mask which timer fired.
  let settle;
  const silent = { createConnection: (options, cb) => { settle = cb; } };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = connectOnce(t, silent);
  try {
    t.mock.timers.tick(30_000);
    assert.equal(
      await raceTimeout(pending, 50, 'still-pending'),
      'still-pending',
      'the mocked tick did not fire the harness bound'
    );
  } finally {
    settle(new Error('refused'));
    t.mock.timers.reset();
  }
  assert.equal((await pending).e.message, 'refused');
});

test('connectOnce clears its real harness bound under mocked timers, letting the process exit', () => {
  // Clearing through the mocked spelling would leave the
  // real 30s bound armed: the call still answers at once,
  // but the process stays alive for the bound's whole
  // span. That residue is only observable from outside, so
  // a child settles a connectOnce under mocked timers and
  // must then exit on its own (assertChildExits).
  assertChildExits([
    "const { mock } = require('node:test');",
    "const { connectOnce } = require('./test-helpers/agent');",
    "mock.timers.enable({ apis: ['setTimeout'] });",
    'const afters = [];',
    'connectOnce({ after: (fn) => afters.push(fn) },',
    '  { createConnection: (options, cb) => cb(new Error(\'refused\')) })',
    '  .then(({ e }) => { for (const fn of afters) fn(); console.log(e.message); });',
  ].join('\n'), 'refused');
});

test('CONNECT 200 hands the socket to TLS; success and TLS failure each settle exactly once', async (t) => {
  // The TLS handshake itself is stubbed: a local self-signed server
  // would fail validation for www.youtube.com. What is verified
  // is the wiring: CONNECT 200 -> tls.connect on that socket
  // -> secureConnect/error -> the agent callback, exactly
  // once.
  const { agent, tls, stubTls } = await makeTunneledAgent(t, (socket) => {
    socket.write(tunnelEstablished);
  });
  const tlsStub = tls.socket;
  const controller = new AbortController();
  const conn = countedConnection(agent, {
    timeout: 10_000, proxyConnectSignal: controller.signal,
  });
  const outcome = await conn.done;
  assert.equal(outcome.e, null);
  assert.equal(outcome.s, tlsStub);
  // Settled, the CONNECT stage's listeners are gone: the
  // abort listener off the caller's signal (a later abort
  // must not settle the established connection) and the
  // error listener off the TLS socket (a later TLS error
  // is the established socket's own, not a CONNECT failure
  // re-firing the callback).
  assert.equal(
    getEventListeners(controller.signal, 'abort').length, 0,
    'no abort listener stands on the signal after the CONNECT settles'
  );
  assert.equal(
    tlsStub.listenerCount('error'), 0,
    'no CONNECT error listener stands on the established TLS socket'
  );
  assert.equal(tls.options.servername, undefined, 'no servername is invented on the proxy path');
  assert.ok(tls.options.socket, 'the CONNECT socket is handed to TLS');
  // The stubbed TLS adds no listeners of its own, so any
  // standing here is the CONNECT stage's: a data listener
  // left on would read tunnel bytes as further CONNECT
  // heads, and an error/close/end listener left on would
  // settle the connection out from under the TLS stage.
  for (const event of ['data', 'error', 'close']) {
    assert.equal(
      tls.options.socket.listenerCount(event),
      0,
      `no CONNECT ${event} listener stands on the socket handed to TLS`
    );
  }
  // The one 'end' listener that may stand is Node's own
  // readable-end handler, added once the socket flowed;
  // the CONNECT stage's would be a second.
  assert.ok(
    tls.options.socket.listenerCount('end') <= 1,
    'no CONNECT end listener stands on the socket handed to TLS'
  );
  // A second secureConnect must not re-fire the callback.
  tlsStub.emit('secureConnect');
  assert.equal(conn.state.callbacks, 1);

  // TLS failure path: the error reaches the callback and the
  // half-open TLS socket is torn down.
  const failingTls = stubTls((socket) =>
    socket.emit('error', new Error('tls handshake failed'))
  );
  const failureConn = countedConnection(agent, { timeout: 10_000 });
  const failure = (await failureConn.done).e;
  assert.ok(failure.message.includes('tls handshake failed'));
  assert.equal(failingTls.destroyCalls, 1, 'the failed TLS socket is destroyed once');
  // A secureConnect racing in after the error must not re-fire
  // the callback; the late socket is destroyed instead.
  failingTls.emit('secureConnect');
  assert.equal(failureConn.state.callbacks, 1);
  assert.equal(failingTls.destroyCalls, 2, 'the late socket is destroyed once more');
});

test('settling a CONNECT clears its deadline timer', async (t) => {
  // The CONNECT deadline (up to 10s, unref'd) must not
  // outlive the connection attempt: left standing, each
  // settled attempt would retain its timer and closure
  // until the deadline, and fast CONNECT churn would
  // stack those retentions up.
  const { proxy } = await refusingProxy(t, (req, socket) => {
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  const agent = makeAgentFor(t, `http://127.0.0.1:${proxy.address().port}`);
  const { liveTimers, restore } = trackLiveTimers();
  try {
    const { e: err } = await connectOnce(t, agent);
    assert.ok(err.message.includes('proxy CONNECT failed: 502'));
    assert.equal(liveTimers.size, 0, 'settling cleared the CONNECT deadline timer');
  } finally {
    restore();
  }
});

test('the CONNECT deadline timer is unref\'d', async (t) => {
  // The connecting socket holds the process; the deadline
  // only bounds a wait something else keeps alive, so it
  // must not hold the process itself (agent.js). Judged
  // on the real handle -- a mocked handle's hasRef does
  // not follow unref -- while the CONNECT stalls.
  const { state, url } = await refusingProxy(t, () => {
    // Silence: the CONNECT stands until the abort below.
  });
  const agent = makeAgentFor(t, url);
  const { liveTimers, restore } = trackLiveTimers();
  try {
    const controller = new AbortController();
    const conn = countedConnection(agent, {
      timeout: 10_000, proxyConnectSignal: controller.signal,
    });
    await waitFor(() => state.connects >= 1, 'the CONNECT to reach the proxy');
    assert.equal(liveTimers.size, 1, 'the CONNECT deadline timer stands while connecting');
    assert.equal(
      [...liveTimers][0].hasRef(), false,
      'the CONNECT deadline timer does not hold the process'
    );
    controller.abort();
    assert.equal((await conn.done).e.name, 'AbortError');
    assert.equal(liveTimers.size, 0, 'settling cleared the CONNECT deadline timer');
  } finally {
    restore();
  }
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
  // The documented form only: the scheme spelling is exact.
  assert.throws(() => parseProxyUrl('http:127.0.0.1:3128'), /HTTPS_PROXY/);
  assert.throws(() => parseProxyUrl('HTTP://127.0.0.1:3128'), /HTTPS_PROXY/);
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
  // A decoded control character in a credential travels
  // base64-encoded and is taken as stated.
  assert.equal(parseProxyUrl('http://user:pa%09ss@127.0.0.1:3128').password, 'pa\tss');
  // A host the parser would rewrite names a different
  // destination as written than as connected to.
  for (const url of [
    'http://exa%6dple.com:3128',
    'http://010.0.0.1:3128',
    'http://2130706433:3128',
  ]) {
    assert.throws(() => parseProxyUrl(url), /HTTPS_PROXY/, url);
  }
  assert.equal(parseProxyUrl('http://0.0.0.0:3128').hostname, '0.0.0.0');
  assert.equal(parseProxyUrl('http://01.googlevideo.com:3128').hostname, '01.googlevideo.com');
  assert.equal(parseProxyUrl('http://example.com.:3128').hostname, 'example.com.');
  assert.equal(parseProxyUrl('http://EXAMPLE.COM:3128').hostname, 'example.com');
  // A single-label or underscore proxy host is a legitimate
  // local name, unlike a stream URL host.
  assert.equal(parseProxyUrl('http://proxy:8080').hostname, 'proxy');
  assert.equal(parseProxyUrl('http://my_proxy:8080').hostname, 'my_proxy');
  // A leading-zero port is read as the port it spells.
  assert.equal(parseProxyUrl('http://127.0.0.1:03128').port, 3128);
  assert.equal(parseProxyUrl('http://[::1]:03128').port, 3128);
});

test('a pending CONNECT honors the request timeout and abort signal', async (t) => {
  // The two phases take separate proxies and agents. The
  // first phase's short deadline can tear its CONNECT down
  // before the proxy reads it -- under load the timer can
  // run before the I/O -- and an unread CONNECT is never
  // counted, so a cumulative count on one shared proxy can
  // stay one short forever, however long the second phase
  // waits on it. Each phase therefore judges only its own
  // CONNECT.
  const { url } = await refusingProxy(t, () => {
    // Silence: the CONNECT is never answered, so only the
    // request timeout can settle it.
  });
  const agent = makeAgentFor(t, url);

  // A short per-request timeout caps the CONNECT deadline instead
  // of leaving the pending socket for the full 10s.
  const started = Date.now();
  const timeoutErr = (await countedConnection(agent, { timeout: 60 }).done).e;
  assert.match(timeoutErr.message, /timeout/i);
  assert.ok(Date.now() - started < 5_000, 'CONNECT deadline followed the request timeout');

  // Aborting tears the pending CONNECT down at once, and the proxy
  // side sees its socket close.
  let tornDown = 0;
  const { state, url: abortUrl } = await refusingProxy(t, (req, socket) => {
    socket.on('end', () => tornDown++);
    socket.resume(); // read, so a client teardown is observed
  });
  const abortAgent = makeAgentFor(t, abortUrl);
  const controller = new AbortController();
  const aborted = countedConnection(abortAgent, {
    timeout: 10_000, proxyConnectSignal: controller.signal,
  }).done;
  // This CONNECT states a 10s request timeout, the same
  // length as the agent's own CONNECT deadline: the wait
  // states a longer bound, so the harness bound is not
  // what decides whether the CONNECT started.
  await waitFor(() => state.connects >= 1, 'the CONNECT to start', 30_000);
  assert.equal(state.connects, 1);
  controller.abort();
  const abortErr = (await aborted).e;
  assert.equal(abortErr.name, 'AbortError');
  await waitFor(() => tornDown >= 1, 'the CONNECT socket to be torn down');
  assert.equal(tornDown, 1, 'the pending CONNECT socket is torn down');
});

test('a CONNECT stated without a finite timeout gets the full deadline, not an instant one', async (t) => {
  const { state, url } = await refusingProxy(t, () => {
    // Silence: the CONNECT is never answered, so only the
    // deadline (or the abort below) can settle it.
  });
  const agent = makeAgentFor(t, url);
  const controller = new AbortController();
  const outcomes = [undefined, Infinity, NaN].map((timeout) =>
    countedConnection(agent, {
      timeout, proxyConnectSignal: controller.signal,
    })
  );
  // Judged once every CONNECT has started, not after a
  // fixed sleep: an instant deadline would have settled
  // its call by then.
  await waitFor(
    () => state.connects >= 3 || outcomes.some((o) => o.state.callbacks > 0),
    'all three CONNECTs to start'
  );
  assert.equal(state.connects, 3);
  for (const outcome of outcomes) {
    assert.equal(outcome.state.callbacks, 0, 'no instant timeout without a finite one');
  }
  controller.abort();
  for (const outcome of outcomes) {
    assert.equal((await outcome.done).e.name, 'AbortError');
  }
});

test('a decoded username containing a colon is a construction error', () => {
  assert.throws(() => parseProxyUrl('http://a%3Ab@127.0.0.1:3128'), /HTTPS_PROXY/);
  assert.equal(parseProxyUrl('http://a%01b@127.0.0.1:3128').username, 'a\x01b');
  assert.equal(parseProxyUrl('http://a%7Fb:pass@127.0.0.1:3128').username, 'a\x7fb');
  // A colon inside the password is fine: it is the separator's job.
  assert.equal(parseProxyUrl('http://user:p%3Ass@127.0.0.1:3128').password, 'p:ss');
});

test('a 204 or 299 CONNECT answer establishes the tunnel', async (t) => {
  for (const status of [204, 299]) {
    const { agent, tls } = await makeTunneledAgent(
      t,
      (socket) => {
        socket.write(`HTTP/1.1 ${status} Tunnel\r\n\r\n`);
      },
      { raw: true }
    );
    const { e, s } = await connectOnce(t, agent);
    assert.equal(e, null, `status ${status}`);
    assert.equal(s, tls.socket, `status ${status}`);
  }
});

test('a CONNECT whose signal is already aborted is never sent', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  const agent = makeAgentFor(t, url);
  const controller = new AbortController();
  controller.abort();
  const err = (await countedConnection(agent, {
    timeout: 10_000, proxyConnectSignal: controller.signal,
  }).done).e;
  assert.equal(err.name, 'AbortError');
  assert.equal(state.connections, 0, 'no socket was opened for the aborted CONNECT');
});

test('a proxy that is not listening fails the https fetch with ECONNREFUSED', async (t) => {
  // The proxy is started only to take a port, then stopped, so
  // the CONNECT socket is refused before any byte is sent: the
  // socket error itself must settle the fetch as an ordinary
  // request error, not escape as an unhandled socket error or
  // leave the fetch pending until a deadline.
  const proxy = http.createServer();
  await listen(proxy);
  const { port } = proxy.address();
  await new Promise((resolve) => proxy.close(resolve));
  const agent = makeAgentFor(t, `http://127.0.0.1:${port}`);
  const err = await new Promise((resolve) => {
    const req = https.get({ host: 'www.youtube.com', port: 443, path: '/', agent }, (res) => {
      res.resume();
      resolve(null);
    });
    req.on('error', resolve);
  });
  assert.equal(err?.code, 'ECONNREFUSED');
});

test('proxy createConnection queues past the socket cap, counting pending and established', async (t) => {
  // Node counts a socket only once createConnection calls
  // back (at secureConnect here), so without the wrapper
  // queue every pending CONNECT below would start at once
  // and the cap would not bound the socket total. The proxy
  // holds each CONNECT until the test answers it; TLS is
  // stubbed with a distinct emitter per tunnel.
  const held = [];
  const { state, url } = await rawProxy(t, (socket) => held.push(socket));
  // Caps of 0 and 0 size the pool at two (createAgent).
  const agent = makeAgentFor(t, url, 0, 0);
  // Node's own queue must not take arrivals on this path;
  // the wrapper queue is the only one (createAgent).
  assert.equal(agent.maxSockets, Infinity);
  const established = [];
  stubTlsConnect(t, () => {
    const socket = new EventEmitter();
    socket.destroy = () => socket.emit('close');
    established.push(socket);
    process.nextTick(() => socket.emit('secureConnect'));
    return socket;
  });

  const first = connectOnce(t, agent);
  const second = connectOnce(t, agent);
  await waitFor(() => state.requests >= 2, 'the first two CONNECTs to start');
  const controller = new AbortController();
  // Counted, not through connectOnce: the count is judged
  // live below, so a second callback from an aborted entry
  // admission later started anyway fails at that point,
  // not only in connectOnce's end-of-test assert.
  const queuedAborted = countedConnection(agent, {
    timeout: 10_000, proxyConnectSignal: controller.signal,
  });
  const queued = connectOnce(t, agent);
  // An absence (no third CONNECT) only a fixed window can judge.
  await realSleep(200);
  assert.equal(state.requests, 2, 'pending attempts count toward the cap; the excess queues');

  controller.abort();
  assert.equal((await queuedAborted.done).e.name, 'AbortError', 'aborting removes the queued entry');
  await realSleep(200);
  assert.equal(state.requests, 2, 'the aborted entry started no CONNECT');

  // A pending failure admits the next queued entry.
  held[0].write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  assert.ok((await first).e.message.includes('proxy CONNECT failed: 502'));
  await waitFor(() => state.requests >= 3, 'the queued CONNECT to start after the failure');
  held[1].write(tunnelEstablished);
  held[2].write(tunnelEstablished);
  assert.equal((await second).e, null);
  assert.equal((await queued).e, null);
  assert.equal(established.length, 2);

  // Established sockets count too: a further attempt queues
  // until one of them closes.
  const last = connectOnce(t, agent);
  await realSleep(200);
  assert.equal(state.requests, 3, 'established sockets count toward the cap');
  established[0].destroy();
  await waitFor(() => state.requests >= 4, 'the queued CONNECT to start after the close');
  held[3].write(tunnelEstablished);
  assert.equal((await last).e, null);
  assert.equal(queuedAborted.state.callbacks, 1, 'the aborted queued entry was called back exactly once');
  for (const socket of established) socket.destroy();
});

// Whole-https-request setup through a stub proxy and stubbed
// TLS (makeTunneledAgent is the createConnection-level stub):
// onConnect holds or answers each CONNECT, onRequest is the
// upstream behind the TLS, get(path) issues one request.
const makeTunneledHttps = async (t, onConnect, onRequest, caps = [0, 0]) => {
  const { state, url } = await rawProxy(t, onConnect);
  const upstream = http.createServer(onRequest);
  trackSockets(t, upstream);
  await listen(upstream);
  const agent = makeAgentFor(t, url, ...caps);
  stubTlsConnect(t, () => {
    const socket = net.connect(upstream.address().port, '127.0.0.1', () =>
      socket.emit('secureConnect')
    );
    return socket;
  });
  const get = (path = '/', holdBody = null) =>
    new Promise((resolve, reject) => {
      const req = https.get({ host: 'www.youtube.com', port: 443, path, agent }, (res) => {
        if (holdBody) holdBody.then(() => res.resume());
        else res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
    });
  return { state, agent, get };
};

test('released proxy sockets are destroyed while requests queue, then pool warm and are reused once it drains', async (t) => {
  // Four https requests through a two-socket proxy agent:
  // two CONNECTs start, two queue in the wrapper. As each
  // first-wave socket is released it cannot be handed to a
  // queued request (already committed to a new connection),
  // so it is destroyed and its close admits the queued
  // CONNECT instead of leaving the queue waiting. Once the
  // queue drains, released sockets pool warm up to the cap
  // and the next request reuses one with no new CONNECT.
  // TLS is stubbed onto a plain stub HTTP server; the proxy
  // answers every CONNECT at once.
  const { state, agent, get } = await makeTunneledHttps(
    t,
    (socket) => socket.write(tunnelEstablished),
    (req, res) => setTimeout(() => res.end('ok'), 50)
  );

  assert.deepEqual(await Promise.all([get(), get(), get(), get()]), [200, 200, 200, 200]);
  assert.equal(state.requests, 4, 'each queued request connected exactly once');
  assert.equal(
    Object.values(agent.freeSockets).flat().length,
    2,
    'released sockets pool warm up to the cap, not destroyed'
  );
  assert.equal(await get(), 200);
  assert.equal(state.requests, 4, 'the warm socket is reused; no new CONNECT');
});

test('a burst of releases against one queued entry destroys one socket, not the warm pool', async (t) => {
  // Eight requests hold the whole eight-socket cap and a
  // ninth queues. All eight responses end in one tick, so
  // their sockets are released in a burst before the first
  // destroyed socket's close can admit the queued entry:
  // only that one socket is destroyed for the one queued
  // entry, the other seven pool warm, and the queued
  // entry's own socket joins them once it completes. A
  // release handler that destroys every socket freed while
  // the queue waits -- not counting the close already on
  // its way -- leaves one warm socket instead of eight.
  const held = [];
  const { state, agent, get } = await makeTunneledHttps(
    t,
    (socket) => socket.write(tunnelEstablished),
    (req, res) => {
      if (held.length < 8) held.push(res);
      else res.end('ok');
    },
    [6, 0] // caps of 6 and 0 size the pool at eight
  );
  const firstWave = Array.from({ length: 8 }, () => get());
  await waitFor(() => held.length >= 8, 'the first eight requests to reach upstream');
  const queued = get();
  // An absence (no ninth CONNECT) only a fixed window can judge.
  await realSleep(200);
  assert.equal(state.requests, 8, 'the ninth request queues at the cap');
  for (const res of held) res.end('ok'); // one tick: the release burst
  assert.deepEqual(
    await Promise.all([...firstWave, queued]),
    Array(9).fill(200),
    'the queued entry is admitted and completes'
  );
  assert.equal(state.requests, 9, 'exactly one CONNECT admitted the queued entry');
  assert.equal(
    Object.values(agent.freeSockets).flat().length,
    8,
    'seven burst releases pooled warm beside the queued entry\'s socket'
  );
  assert.deepEqual(
    await Promise.all(Array.from({ length: 8 }, () => get())),
    Array(8).fill(200)
  );
  assert.equal(state.requests, 9, 'the warm pool is reused; no new CONNECT');
});

test('a free landing after its socket closed takes no credit', async (t) => {
  // Two requests hold the cap, two queue. The first
  // response's body is consumed only after the upstream
  // socket is destroyed, so its close admits the third
  // request before its free lands, with the fourth still
  // queued: crediting that free would leave a credit no
  // close deletes, and the second release would pool
  // instead of destroying to admit the fourth.
  const held = new Map();
  const { state, agent, get } = await makeTunneledHttps(
    t,
    (socket) => socket.write(tunnelEstablished),
    (req, res) => held.set(req.url, { req, res })
  );
  let frees = 0;
  agent.on('free', () => frees++);
  let releaseBody;
  const first = get('/1', new Promise((r) => { releaseBody = r; }));
  const second = get('/2');
  await waitFor(() => held.size >= 2, 'the first two requests to reach upstream');
  const third = get('/3');
  const fourth = get('/4');
  await realSleep(200);
  assert.equal(state.requests, 2, 'the third and fourth queue at the cap');
  held.get('/1').res.end('ok');
  held.get('/1').req.socket.destroy();
  await waitFor(() => state.requests >= 3, 'the close to admit the third CONNECT');
  assert.equal(frees, 0, 'no free has landed yet');
  releaseBody();
  assert.equal(await first, 200);
  assert.equal(frees, 1, 'the first free lands after its close, fourth still queued');
  held.get('/2').res.end('ok');
  assert.equal(await second, 200);
  // Bounded well under the pool idle close: a leaked
  // credit would admit the fourth only at that close,
  // and an unbounded wait would pass anyway.
  await waitFor(() => state.requests >= 4, 'the fourth CONNECT to start', 2_000);
  await waitFor(() => held.size >= 4, 'the fourth request to reach upstream');
  held.get('/3').res.end('ok');
  held.get('/4').res.end('ok');
  assert.deepEqual(await Promise.all([third, fourth]), [200, 200]);
});

test('a later arrival does not overtake a queued proxy connection', async (t) => {
  // Two requests hold the whole two-socket cap established
  // and in flight; a third queues in the wrapper. Two more
  // arrive after that, when the established count alone is
  // at the cap: they must queue behind the third, not take
  // a released warm socket ahead of it. Each release here
  // finds more queued entries than destroyed sockets
  // awaiting their close, so it destroys the socket and
  // admits the queue head; upstream arrivals stay in
  // arrival order.
  // TLS is stubbed onto a plain stub HTTP server that holds
  // each response until the test ends it; the proxy holds
  // each CONNECT until the test answers it.
  const held = [];
  const arrivals = [];
  const responses = new Map();
  const { state, get } = await makeTunneledHttps(
    t,
    (socket) => held.push(socket),
    (req, res) => {
      arrivals.push(req.url);
      responses.set(req.url, res);
    }
  );
  const answerConnect = (index) =>
    held[index].write(tunnelEstablished);

  const first = get('/1');
  const second = get('/2');
  await waitFor(() => state.requests >= 2, 'the first two CONNECTs to start');
  answerConnect(0);
  answerConnect(1);
  await waitFor(() => arrivals.length >= 2, 'the first two requests to reach upstream');

  const third = get('/3');
  // An absence (no third CONNECT) only a fixed window can judge.
  await realSleep(200);
  assert.equal(state.requests, 2, 'the third request queues at the cap');
  const fourth = get('/4');
  const fifth = get('/5');
  await realSleep(200);
  assert.equal(state.requests, 2, 'later arrivals queue behind the third, not past it');

  // Releasing the first socket admits the third, not the
  // fourth or fifth: the next CONNECT is the third's, and
  // upstream sees /3 before /4 and /5.
  responses.get('/1').end('ok');
  assert.equal(await first, 200);
  // Promptly: the released socket is destroyed so its close
  // admits the queue at once, not pooled while the queue
  // waits for it to idle out.
  await waitFor(() => state.requests >= 3, 'the queued third CONNECT to start');
  answerConnect(2);
  await waitFor(() => arrivals.length >= 3, 'the third request to reach upstream');
  assert.deepEqual(arrivals, ['/1', '/2', '/3'], 'no later arrival overtook the queue head');

  responses.get('/2').end('ok');
  assert.equal(await second, 200);
  await waitFor(() => state.requests >= 4, 'the fourth CONNECT to start');
  answerConnect(3);
  await waitFor(() => arrivals.length >= 4, 'the fourth request to reach upstream');
  responses.get('/3').end('ok');
  assert.equal(await third, 200);
  await waitFor(() => state.requests >= 5, 'the fifth CONNECT to start');
  answerConnect(4);
  await waitFor(() => arrivals.length >= 5, 'the fifth request to reach upstream');
  assert.deepEqual(arrivals, ['/1', '/2', '/3', '/4', '/5']);
  responses.get('/4').end('ok');
  responses.get('/5').end('ok');
  assert.deepEqual(await Promise.all([fourth, fifth]), [200, 200]);
});

test('an already-aborted signal at the socket cap is refused at once, with no CONNECT', async (t) => {
  // The queue path's already-aborted branch: the counted
  // total is at the cap, so the call cannot start; queueing
  // an entry whose abort listener will never fire would
  // wait for an admission nobody wants.
  const held = [];
  const { state, url } = await rawProxy(t, (socket) => held.push(socket));
  const agent = makeAgentFor(t, url, 0, 0);
  const first = connectOnce(t, agent);
  const second = connectOnce(t, agent);
  await waitFor(() => state.requests >= 2, 'the first two CONNECTs to start');

  const controller = new AbortController();
  controller.abort();
  // Counted, not through connectOnce: the count is judged
  // live below, when a slot frees, not only at test end.
  const conn = countedConnection(agent, {
    timeout: 10_000, proxyConnectSignal: controller.signal,
  });
  const err = (await conn.done).e;
  assert.equal(err.name, 'AbortError', 'refused at once, not queued');
  await realSleep(200);
  assert.equal(state.requests, 2, 'no CONNECT was sent for the aborted call');

  // Freeing a slot admits nothing: the refused call left
  // no queued entry behind to start a CONNECT (and call
  // back a second time) once room opens.
  held[0].write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  assert.ok((await first).e.message.includes('proxy CONNECT failed: 502'));
  await realSleep(200);
  assert.equal(state.requests, 2, 'no CONNECT started for the aborted call when a slot freed');
  assert.equal(conn.state.callbacks, 1, 'the aborted call was called back exactly once');

  held[1].write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  assert.ok((await second).e.message.includes('proxy CONNECT failed: 502'));
});

test('aborting after admission calls back exactly once', async (t) => {
  // A queued entry admitted when a slot frees: admission
  // removes its queue abort listener, so aborting then
  // settles through the CONNECT alone -- one callback, not
  // the queue entry's and the CONNECT's both.
  const held = [];
  const { state, url } = await rawProxy(t, (socket) => held.push(socket));
  const agent = makeAgentFor(t, url, 0, 0);
  const first = connectOnce(t, agent);
  const second = connectOnce(t, agent);
  await waitFor(() => state.requests >= 2, 'the first two CONNECTs to start');
  const controller = new AbortController();
  const queued = countedConnection(agent, {
    timeout: 10_000, proxyConnectSignal: controller.signal,
  });
  held[0].write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  assert.ok((await first).e.message.includes('proxy CONNECT failed: 502'));
  await waitFor(() => state.requests >= 3, 'the queued CONNECT to be admitted');
  controller.abort();
  const err = (await queued.done).e;
  assert.equal(err.name, 'AbortError');
  await realSleep(200);
  assert.equal(queued.state.callbacks, 1, 'the admitted call was called back exactly once');
  held[1].write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  assert.ok((await second).e.message.includes('proxy CONNECT failed: 502'));
});
