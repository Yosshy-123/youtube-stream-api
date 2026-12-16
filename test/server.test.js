'use strict';
// Wiring test: server.js boots, listens on PORT, and routes through
// the real handler. Only paths that never reach upstream are probed,
// so the test needs no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');

// Windows has no SIGTERM delivery to child processes; kill()
// terminates the child outright, so graceful-shutdown behavior
// cannot be observed there.
const noSigterm = process.platform === 'win32' && 'no SIGTERM on Windows';

const request = (port, method, urlPath) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });

// No fixed ports: a port another process (or a parallel test run)
// happens to hold must not fail these tests. Each boot takes a
// currently-free port from the OS instead.
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

// Spawn server.js on a free port, pointed at the stub proxy, and
// wait for its listening line. stderr is accumulated from the
// start (and drained, so a chatty child cannot block on a full
// pipe) and rides along in the failure message when the child
// exits early or never starts: the reason is in that output, not
// in the exit code alone.
async function spawnServer(t, proxy) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`,
      POT_PROVIDER_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`server did not start in time; stderr: ${stderr}`)),
      10_000
    );
    const onData = () => {
      if (stdout.includes('listening')) {
        clearTimeout(timer);
        child.stdout.removeListener('data', onData);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early: ${code}; stderr: ${stderr}`));
    });
  });
  return { child, port };
}

// Send raw bytes and collect everything until the server closes
// the socket (or a timeout destroys it, so a hung connection
// fails the assertions on the data instead of hanging the test).
const rawExchange = (port, text) =>
  new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    let data = '';
    const timer = setTimeout(() => socket.destroy(), 4_000);
    socket.on('data', (c) => (data += c));
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(data);
    });
  });

const waitFor = async (condition, label) => {
  const deadline = Date.now() + 3_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(condition(), label);
};

const exitOf = (child) =>
  new Promise((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal, at: Date.now() }))
  );

// Spawn server.js behind a stub proxy that answers CONNECTs at
// once during boot warmup, then stalls each one for state.delayMs,
// so an API request is genuinely in flight upstream until the
// stall ends. state.connects counts every CONNECT the proxy saw.
async function spawnStallingServer(t) {
  const state = { connects: 0, delayMs: 0 };
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    state.connects++;
    socket.on('error', () => {});
    setTimeout(() => {
      try {
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      } catch {
        // Client already gone; nothing to answer.
      }
    }, state.delayMs);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const { child, port } = await spawnServer(t, proxy);
  await waitFor(() => state.connects >= 2, 'boot warmup spent its two session CONNECTs');
  await new Promise((r) => setTimeout(r, 100));
  return { child, port, state };
}

test('server.js boots and serves the handler', async (t) => {
  // The boot warmup fetches visitor sessions upstream; point it at
  // a stub proxy that refuses CONNECT so the test never touches
  // the real network.
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const { port } = await spawnServer(t, proxy);

  const notFound = await request(port, 'GET', '/nope');
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers['x-cache'], 'MISS');

  const missingId = await request(port, 'GET', '/api/stream');
  assert.equal(missingId.status, 400);

  const wrongMethod = await request(port, 'POST', '/api/stream?id=ABCDEFGHIJK');
  assert.equal(wrongMethod.status, 405);
});

test('server.js also boots in-process and logs its listening port', async (t) => {
  // The spawn test above cannot contribute coverage for the listen
  // callback, so boot once in-process. The boot warmup is pointed
  // at a stub proxy that refuses CONNECT, so it fails fast and
  // never touches the real network.
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());

  const savedEnv = { ...process.env };
  const logs = [];
  const originalLog = console.log;
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  process.env.POT_PROVIDER_URL = '';
  console.log = (...args) => logs.push(args.join(' '));
  let server = null;
  try {
    require('../server.js');
    // server.js exports nothing; find its http.Server among the
    // active handles so the test can close it afterwards.
    const deadline = Date.now() + 3_000;
    while (!logs.some((l) => l.includes(`listening on :${port}`)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(
      logs.some((l) => l.includes(`youtube-stream-api listening on :${port}`)),
      `listen callback logged, got: ${logs.join(' | ')}`
    );
    server = process
      ._getActiveHandles()
      .find((h) => h instanceof http.Server && h !== proxy && h.listening);
    assert.ok(server, 'the in-process server is listening');
    assert.equal(server.connectionsCheckingInterval, 5_000);
    assert.equal(server.keepAliveTimeout, 75_000);
    assert.equal(server.headersTimeout, 80_000);
    assert.equal(server.requestTimeout, 90_000);
    const notFound = await request(port, 'GET', '/nope');
    assert.equal(notFound.status, 404);
    // An error after listen is not a listen failure: it is logged
    // as a server error and the process keeps serving, instead of
    // exiting through the startup handler.
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      server.emit('error', new Error('boom-after-listen'));
    } finally {
      console.error = originalError;
    }
    assert.ok(
      errors.some((l) => l.includes('youtube-stream-api server error: boom-after-listen')),
      `post-listen error logged as a server error, got: ${errors.join(' | ')}`
    );
    assert.ok(!errors.some((l) => l.includes('failed to listen')), 'not reported as a listen failure');
    const stillServing = await request(port, 'GET', '/nope');
    assert.equal(stillServing.status, 404, 'still serving after the post-listen error');
  } finally {
    console.log = originalLog;
    process.env = savedEnv;
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  }
});

test('server.js exits non-zero when the port is already in use', async (t) => {
  const { spawnSync } = require('child_process');
  const blocker = net.createServer();
  // Bind every interface like server.js does: a loopback-only
  // blocker does not conflict with an all-interfaces listen on
  // macOS and Windows.
  await new Promise((r) => blocker.listen(0, r));
  t.after(() => blocker.close());
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(blocker.address().port),
      HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`,
      POT_PROVIDER_URL: '',
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.notEqual(result.status, 0, 'listen failure must exit non-zero');
  assert.match(`${result.stderr}${result.stdout}`, /failed to listen/);
});

test('server.js shuts down cleanly on SIGTERM with an idle keep-alive connection', { skip: noSigterm }, async (t) => {
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const { child, port } = await spawnServer(t, proxy);
  // Leave an idle keep-alive socket open: shutdown must drop it
  // instead of waiting out the keep-alive timeout.
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/nope', agent }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.end();
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const started = Date.now();
  child.kill('SIGTERM');
  const { code, signal } = await Promise.race([
    exited,
    new Promise((r) => setTimeout(() => r({ code: null, signal: 'timeout' }), 8_000)),
  ]);
  assert.equal(signal, null, 'process exited on its own, not by a signal');
  assert.equal(code, 0);
  assert.ok(Date.now() - started < 5_000, `shutdown was prompt: ${Date.now() - started}ms`);
});

test('server.js finishes an in-flight request on SIGTERM before exiting', { skip: noSigterm }, async (t) => {
  // The stub proxy answers CONNECTs at once during boot warmup,
  // then stalls each one for 700ms, so the API request below is
  // genuinely in flight (waiting on upstream) when SIGTERM lands.
  // Shutdown must let that request complete and only then exit 0:
  // not cut it off, and not hang until the force-exit timer.
  let connects = 0;
  let delayMs = 0;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    connects++;
    socket.on('error', () => {});
    setTimeout(() => {
      try {
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      } catch {
        // Client already gone; nothing to answer.
      }
    }, delayMs);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const { child, port } = await spawnServer(t, proxy);
  // Let the boot warmup's CONNECTs land and settle, then stall
  // every later CONNECT.
  const warmupDeadline = Date.now() + 3_000;
  while (connects < 2 && Date.now() < warmupDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(connects, 2, 'boot warmup spent its two session CONNECTs');
  await new Promise((r) => setTimeout(r, 100));
  delayMs = 700;

  const started = Date.now();
  let respondedAt = 0;
  const response = new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/stream?id=ABCDEFGHIJK', agent: false },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          respondedAt = Date.now();
          resolve({ status: res.statusCode, body });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
  // Wait until the request is in flight upstream, then signal.
  const inflightDeadline = Date.now() + 3_000;
  while (connects < 3 && Date.now() < inflightDeadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(connects >= 3, 'the API request reached upstream before SIGTERM');
  const exited = new Promise((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal, at: Date.now() }))
  );
  child.kill('SIGTERM');
  const { status, body } = await response;
  assert.equal(status, 502, 'the in-flight request completed with its upstream failure');
  assert.match(body, /upstream request failed/);
  const { code, signal, at } = await Promise.race([
    exited,
    new Promise((r) => setTimeout(() => r({ code: null, signal: 'timeout', at: Date.now() }), 8_000)),
  ]);
  assert.equal(signal, null, 'process exited on its own, not by a signal');
  assert.equal(code, 0);
  assert.ok(at >= respondedAt, 'exit waited for the in-flight response');
  assert.ok(at - started < 8_000, `shutdown did not wait out the force timer: ${at - started}ms`);
});

test('requestTimeout bounds receiving a request, not the handler wait after it arrived', async (t) => {
  // The queue wait has no cap, so this distinction is load
  // bearing: with both receiving timeouts scaled down to about
  // a second, a complete GET whose handler waits well past
  // them (the upstream queue) still answers 200, while a
  // request whose body never finishes arriving is cut with
  // 408 at the receiving bound.
  const { createHandler } = require('../src/app');
  const service = {
    getStreams: async () => {
      await new Promise((r) => setTimeout(r, 2_500));
      return {
        payload: { id: 'ABCDEFGHIJK', streams: { video: [], audio: [] } },
        cached: false,
        complete: true,
      };
    },
  };
  const server = http.createServer(createHandler(service));
  server.keepAliveTimeout = 5_000;
  server.headersTimeout = 800;
  server.requestTimeout = 1_000;
  server.connectionsCheckingInterval = 50;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const port = server.address().port;
  const raw = (text) =>
    new Promise((resolve) => {
      const started = Date.now();
      const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
      let data = '';
      socket.on('data', (c) => (data += c));
      socket.on('error', () => {});
      socket.on('close', () =>
        resolve({ statusLine: data.split('\r\n')[0], elapsedMs: Date.now() - started })
      );
    });

  const queued = await raw(
    'GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'
  );
  assert.equal(queued.statusLine, 'HTTP/1.1 200 OK', 'handler wait past requestTimeout still answers');
  assert.ok(queued.elapsedMs >= 2_500, `the wait really outlasted the timeout: ${queued.elapsedMs}ms`);

  const partialBody = await raw(
    'GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\nConnection: close\r\n\r\n12345'
  );
  assert.equal(partialBody.statusLine, 'HTTP/1.1 408 Request Timeout', 'unfinished body is cut');
  assert.ok(partialBody.elapsedMs < 2_500, `cut at the receiving bound: ${partialBody.elapsedMs}ms`);
});

test('CONNECT is answered 405, Expect gets the final response, unknown methods get 400', async (t) => {
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const { child, port } = await spawnServer(t, proxy);

  // CONNECT is answered, not dropped: 405 with Allow: GET and the
  // usual JSON error body, then the connection closes.
  const connect = await rawExchange(
    port,
    'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n'
  );
  assert.match(connect, /^HTTP\/1\.1 405 /);
  assert.match(connect, /\r\nAllow: GET\r\n/);
  assert.match(connect, /\{"error":"method not allowed"\}$/);

  // Expect: 100-continue gets no 100: the final response answers
  // directly, without the client sending the declared body.
  const expectPost = await rawExchange(
    port,
    'POST /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 3\r\n\r\n'
  );
  assert.match(expectPost, /^HTTP\/1\.1 405 /);
  assert.match(expectPost, /\r\nAllow: GET\r\n/);
  assert.ok(!expectPost.includes('100 Continue'), 'no 100 is sent for a body nobody reads');
  const expectGet = await rawExchange(
    port,
    'GET /api/stream HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 3\r\n\r\n'
  );
  assert.match(expectGet, /^HTTP\/1\.1 400 /);
  assert.ok(!expectGet.includes('100 Continue'), 'no 100 on the GET path either');

  // A method name the HTTP parser does not recognize never
  // reaches the handler: the parser answers 400 and closes.
  const unknown = await rawExchange(
    port,
    'FOO /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\n\r\n'
  );
  assert.match(unknown, /^HTTP\/1\.1 400 /);

  const exited = exitOf(child);
  child.kill('SIGTERM');
  if (!noSigterm) assert.equal((await exited).code, 0);
});

test('SIGTERM finishes a keep-alive in-flight request, then exits without waiting', { skip: noSigterm }, async (t) => {
  const { child, port, state } = await spawnStallingServer(t);
  state.delayMs = 700;
  // A keep-alive agent: after the response the socket stays open
  // and idle in the pool, and shutdown closes it instead of
  // waiting out the force-exit timer.
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  let respondedAt = 0;
  const response = new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/stream?id=ABCDEFGHIJK', agent },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          respondedAt = Date.now();
          resolve({ status: res.statusCode, body });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
  await waitFor(() => state.connects >= 3, 'the API request reached upstream before SIGTERM');
  const exited = exitOf(child);
  child.kill('SIGTERM');
  const { status, body } = await response;
  assert.equal(status, 502, 'the in-flight request completed with its upstream failure');
  assert.match(body, /upstream request failed/);
  const { code, signal, at } = await Promise.race([
    exited,
    new Promise((r) => setTimeout(() => r({ code: null, signal: 'timeout', at: Date.now() }), 8_000)),
  ]);
  assert.equal(signal, null, 'process exited on its own, not by a signal');
  assert.equal(code, 0);
  assert.ok(at >= respondedAt, 'exit waited for the in-flight response');
  assert.ok(at - respondedAt < 3_000, `exit followed the response promptly: ${at - respondedAt}ms`);
});

test('SIGTERM exits promptly with sockets that never completed a request', { skip: noSigterm }, async (t) => {
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const { child, port } = await spawnServer(t, proxy);
  // One socket sends partial headers, one sends nothing: neither
  // holds a request in flight, so shutdown closes both at once
  // instead of waiting for a header timeout or the force timer.
  const partial = net.connect(port, '127.0.0.1', () =>
    partial.write('GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x')
  );
  const silent = net.connect(port, '127.0.0.1');
  partial.on('error', () => {});
  silent.on('error', () => {});
  t.after(() => {
    partial.destroy();
    silent.destroy();
  });
  await new Promise((r) => setTimeout(r, 100));
  const exited = exitOf(child);
  const started = Date.now();
  child.kill('SIGTERM');
  const { code, signal, at } = await Promise.race([
    exited,
    new Promise((r) => setTimeout(() => r({ code: null, signal: 'timeout', at: Date.now() }), 8_000)),
  ]);
  assert.equal(signal, null, 'process exited on its own, not by a signal');
  assert.equal(code, 0);
  assert.ok(at - started < 5_000, `shutdown was prompt: ${at - started}ms`);
});

test('SIGTERM lets both pipelined responses on one socket finish', { skip: noSigterm }, async (t) => {
  const { child, port, state } = await spawnStallingServer(t);
  state.delayMs = 700;
  // Two requests pipelined on one socket: the first waits on
  // upstream, the second is answered behind it. Shutdown closes
  // the socket only after both responses are out.
  const socket = net.connect(port, '127.0.0.1', () =>
    socket.write(
      'GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\n\r\n' +
        'GET /nope HTTP/1.1\r\nHost: x\r\n\r\n'
    )
  );
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  let data = '';
  socket.on('data', (c) => (data += c));
  const closed = new Promise((resolve) => socket.once('close', resolve));
  await waitFor(() => state.connects >= 3, 'the first pipelined request reached upstream');
  const exited = exitOf(child);
  const started = Date.now();
  child.kill('SIGTERM');
  await Promise.race([closed, new Promise((r) => setTimeout(r, 8_000))]);
  const { code, signal, at } = await Promise.race([
    exited,
    new Promise((r) => setTimeout(() => r({ code: null, signal: 'timeout', at: Date.now() }), 8_000)),
  ]);
  assert.equal((data.match(/HTTP\/1\.1 \d{3}/g) || []).length, 2, `both responses arrived: ${data}`);
  assert.match(data, /HTTP\/1\.1 502 /);
  assert.match(data, /HTTP\/1\.1 404 /);
  assert.equal(signal, null, 'process exited on its own, not by a signal');
  assert.equal(code, 0);
  assert.ok(at - started < 5_000, `shutdown was prompt: ${at - started}ms`);
});

test('a second shutdown signal forces immediate exit, same or different', { skip: noSigterm }, async (t) => {
  for (const [first, second] of [['SIGTERM', 'SIGTERM'], ['SIGTERM', 'SIGINT']]) {
    const { child, port, state } = await spawnStallingServer(t);
    state.delayMs = 5_000;
    const response = new Promise((resolve) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/stream?id=ABCDEFGHIJK', agent: false },
        (res) => {
          res.resume();
          res.on('end', () => resolve('answered'));
        }
      );
      req.on('error', () => resolve('cut off'));
      req.end();
    });
    await waitFor(() => state.connects >= 3, 'the API request reached upstream');
    const exited = exitOf(child);
    child.kill(first);
    // The grace period is running: the process is still alive
    // with its in-flight request unfinished.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(child.exitCode, null, `${first} alone does not cut the request off`);
    const secondAt = Date.now();
    child.kill(second);
    const { code, signal, at } = await Promise.race([
      exited,
      new Promise((r) => setTimeout(() => r({ code: null, signal: 'timeout', at: Date.now() }), 8_000)),
    ]);
    assert.equal(signal, null, `${second} after ${first}: exited on its own`);
    assert.equal(code, 0, `${second} after ${first}: same exit code as the force timer`);
    assert.ok(at - secondAt < 3_000, `${second} after ${first} forced exit promptly: ${at - secondAt}ms`);
    assert.equal(await response, 'cut off', 'the unfinished request is cut by the forced exit');
  }
});

test('parser-level answers: 417 for a foreign Expect, 431 past the pinned header cap', async (t) => {
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const { port } = await spawnServer(t, proxy);

  const expect = await rawExchange(
    port,
    'GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nExpect: banana\r\n\r\n'
  );
  assert.match(expect, /^HTTP\/1\.1 417 /);

  const huge = await rawExchange(
    port,
    `GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nX-Pad: ${'a'.repeat(20_000)}\r\n\r\n`
  );
  assert.match(huge, /^HTTP\/1\.1 431 /);
});
