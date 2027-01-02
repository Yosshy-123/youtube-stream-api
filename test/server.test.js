'use strict';
// Wiring test: server.js boots, listens on PORT, and routes through
// the real handler. Upstream is replaced by a stub proxy (refusing
// or stalling CONNECT), so the test needs no real network.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { makeHandler, stubService, serviceResult } = require('../test-helpers/app');
const {
  runSync, request, freePort, waitFor, listen, raceTimeout,
  realSleep, trackSockets, collectTail,
} = require('../test-helpers/common');
const { childEnv } = require('../scripts/child-env');
const { refusingProxy } = require('../test-helpers/agent');

// Windows has no SIGTERM delivery to child processes; kill()
// terminates the child outright, so graceful-shutdown behavior
// cannot be observed there.
const noSigterm = process.platform === 'win32' && 'no SIGTERM on Windows';
// Windows has no ulimit to lower a child's descriptor
// limit with, so the descriptor-leak pin below cannot
// run there.
const noFdLimit = process.platform === 'win32' && 'no ulimit on Windows';
const connectRequest = 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n';
// Every response collected below is capped at 16MiB (a
// design choice, common.js request's bound): past it the
// socket is destroyed and the exchange fails.
const MAX_RESPONSE_BYTES = 16 * 1_024 * 1_024;
const pastResponseCap = (bytes, socket, reject, timer) => {
  if (bytes <= MAX_RESPONSE_BYTES) return false;
  clearTimeout(timer);
  socket.destroy();
  reject(new Error('response exceeded the 16MiB limit'));
  return true;
};

// Spawn server.js on a free port, pointed at the stub proxy, and
// wait for its listening line. stdout and stderr are drained
// from the start through collectTail (so a chatty child cannot
// block on a full pipe, and a flooding one cannot grow this
// process without bound: only the last 64KiB of each is kept,
// with the full length stated) and ride along in the failure
// message when the child exits early or never starts: the
// reason is in that output, not in the exit code alone. The
// listening line and the failed-to-listen verdict are judged
// chunk by chunk as they arrive (collectTail's needle), not
// from the kept tail, which a flood could have pushed them
// out of.
//
// The free port is probed, not reserved (see freePort): another
// process can claim it before the child listens, which is the
// one early exit that is not the server's fault. That failure
// alone -- an early exit whose output says it failed to
// listen -- is retried on a fresh port, a bounded number of
// times; every other early exit, and a start that never
// completes, fails at once with both streams shown.
// firstPort states the first attempt's port instead of
// probing one, so a test can hold that port itself and
// watch the retry actually fire; later attempts always
// probe fresh. The collectors return with the child, so
// a caller can judge later output through the same drain.
async function spawnServer(t, proxyUrl, fdLimit, firstPort) {
  for (let attempt = 1; ; attempt++) {
    const port = attempt === 1 && firstPort !== undefined ? firstPort : await freePort();
    // With fdLimit, a shell lowers the child's descriptor
    // limit before exec'ing the server, so a leaked socket
    // per answer exhausts it observably; without, the
    // server is spawned directly.
    const serverPath = path.join(__dirname, '..', 'server.js');
    const [command, args] = fdLimit
      ? [
          '/bin/sh',
          ['-c', `ulimit -n ${fdLimit}; exec "$@"`, 'sh', process.execPath, serverPath],
        ]
      : [process.execPath, [serverPath]];
    const child = spawn(command, args, {
      env: childEnv({
        PORT: String(port),
        HTTPS_PROXY: proxyUrl,
        CACHE_TTL_MS: '',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => child.kill('SIGKILL'));
    const stdout = collectTail(child.stdout, 'listening');
    const stderr = collectTail(child.stderr, 'failed to listen');
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `server did not start in time; stdout: ${stdout.text()}; stderr: ${stderr.text()}`
              )
            ),
          10_000
        );
        const onData = () => {
          if (stdout.sawNeedle()) {
            clearTimeout(timer);
            child.stdout.removeListener('data', onData);
            child.removeListener('exit', onExit);
            resolve();
          }
        };
        const onExit = (code) => {
          clearTimeout(timer);
          const err = new Error(
            `server exited early: ${code}; stdout: ${stdout.text()}; stderr: ${stderr.text()}`
          );
          err.failedToListen = stderr.sawNeedle();
          reject(err);
        };
        child.stdout.on('data', onData);
        child.once('exit', onExit);
      });
      return { child, port, stdout, stderr };
    } catch (err) {
      if (!err.failedToListen || attempt >= 3) throw err;
      // The probed port was claimed in between: try a fresh one.
    }
  }
}

// Send raw bytes and collect one response. The exchange ends
// when the response is complete -- its Content-Length is
// satisfied or the server closed the socket -- not when a
// keep-alive socket happens to idle out. Every response this
// server generates carries a Content-Length. A timeout is
// reported as its own flag, never folded into a
// successful-looking result: callers assert it is false, so a
// hung connection fails as a timeout instead of passing on
// whatever partial bytes arrived. Past MAX_RESPONSE_BYTES
// the socket is destroyed and the exchange rejects instead.
// Completeness is judged incrementally: the head
// terminator is searched per chunk with three bytes
// carried over (it can split across chunks), the head
// concatenated once when it lands, then only the byte
// count compared -- not the whole response recopied
// per chunk, quadratic in its size.
const makeResponseCheck = () => {
  let needed = null, carry = Buffer.alloc(0), scanned = 0;
  return (chunk, chunks, bytes) => {
    if (needed !== null) return bytes >= needed;
    const joined = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const at = joined.indexOf('\r\n\r\n');
    if (at === -1) {
      carry = joined.subarray(-3);
      scanned = bytes;
      return false;
    }
    const headEnd = scanned - carry.length + at;
    const head = Buffer.concat(chunks).subarray(0, headEnd).toString('latin1');
    const length = /^content-length:\s*(\d+)\s*$/im.exec(head);
    needed = length === null ? Infinity : headEnd + 4 + Number(length[1]);
    return bytes >= needed;
  };
};

const rawExchange = (port, text) =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    const chunks = [];
    const complete = makeResponseCheck();
    let bytes = 0;
    let timedOut = false;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ data: Buffer.concat(chunks).toString('latin1'), timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      finish();
    }, 10_000);
    socket.on('data', (c) => {
      if (pastResponseCap(bytes += c.length, socket, reject, timer)) return;
      chunks.push(c);
      if (complete(c, chunks, bytes)) finish();
    });
    socket.on('error', () => {});
    socket.on('close', () => finish());
  });

// Open a raw socket whose whole exchange is collected until
// the server closes it, for pipelined requests whose answers
// must arrive in order on the one connection. A timeout is
// reported as its own flag, as in rawExchange, so a connection
// the server never closes fails as a timeout instead of
// passing on partial bytes; past MAX_RESPONSE_BYTES the
// socket is destroyed and done rejects, as in rawExchange.
// The bound starts at socket
// creation, so it must outlast everything a caller
// legitimately does inside it: a waitFor (10s by default)
// for the handler to reach upstream, then the exchange
// itself -- the longest stalled exchange here is three
// serial upstream waves at delayMs 1000 plus the retry
// delays, about 4s. 20s sits past that sum and inside the
// 60s per-test timeout, so load alone cannot destroy the
// socket mid-exchange. A caller whose legitimate wait is
// longer (the follower flood's write flush) passes its
// own bound past that wait, still inside the per-test
// timeout.
function openRawSocket(t, port, boundMs = 20_000) {
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  const chunks = [];
  let bytes = 0;
  let timedOut = false;
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      timedOut = true;
      socket.destroy();
    }, boundMs);
    socket.on('data', (c) => {
      if (!pastResponseCap(bytes += c.length, socket, reject, timer)) chunks.push(c);
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      resolve({ data: Buffer.concat(chunks).toString('latin1'), timedOut });
    });
  });
  // A caller may attach to done only after other waits;
  // an early overflow rejection must not read unhandled.
  done.catch(() => {});
  return { socket, done };
}

const exitOf = (child) =>
  new Promise((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal, at: Date.now() }))
  );

// The exit, bounded: a child that does not exit within
// the bound answers as a timeout instead of hanging the
// test, with at stamped when the bound fired.
const awaitExit = (exited) =>
  raceTimeout(exited, 8_000, () => ({ code: null, signal: 'timeout', at: Date.now() }));

// SIGTERM the child and pin a clean exit. On Windows
// there is no SIGTERM to send, so only the kill runs
// and the exit goes unpinned, as at the call sites this
// replaces.
const stopChild = async (child, message) => {
  const exited = exitOf(child);
  const started = Date.now();
  child.kill('SIGTERM');
  if (noSigterm) return { started };
  const exit = await awaitExit(exited);
  assert.equal(exit.code, 0, message);
  return { ...exit, started };
};

// Spawn server.js behind a stub proxy that answers CONNECTs at
// once during boot warmup, then stalls each one for state.delayMs,
// so an API request is genuinely in flight upstream until the
// stall ends. state.connects counts every CONNECT the proxy saw.
// A test may also set state.gate to a promise: CONNECT answers
// then wait for it to resolve (and still stall delayMs after),
// so the test, not elapsed time, decides when upstream answers.
async function spawnStallingServer(t) {
  const state = { connects: 0, answered: 0, closed: 0, delayMs: 0, gate: null };
  const { url } = await refusingProxy(t, (req, socket) => {
    state.connects++;
    socket.once('close', () => state.closed++);
    const answer = () =>
      setTimeout(() => {
        try {
          socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          state.answered++;
        } catch {
          // Client already gone; nothing to answer.
        }
      }, state.delayMs);
    if (state.gate) state.gate.then(answer);
    else answer();
  });
  const { child, port } = await spawnServer(t, url);
  // The proxy-side closes prove the child read both
  // refusals and tore the CONNECT sockets down (the agent
  // destroys the socket before calling back, src/agent.js).
  // The session pool's landing of those failures has no
  // wire signal, but nothing here waits on it: the landing
  // spawns no CONNECT, and a request arriving before it
  // lands joins the same fill, so a test raising delayMs,
  // holding the gate, or counting CONNECTs from here is
  // already counting from a known state.
  await waitFor(
    () => state.connects >= 2 && state.answered >= 2 && state.closed >= 2,
    'boot warmup spent, answered and tore down its two session CONNECTs'
  );
  return { child, port, state };
}

// Hold the stub proxy's CONNECT answers behind a gate the
// test releases (again at teardown, a no-op if released).
const holdProxyGate = (t, state) => {
  let releaseProxy;
  state.gate = new Promise((resolve) => { releaseProxy = resolve; });
  t.after(() => releaseProxy());
  return releaseProxy;
};

// Open a raw socket, send the leading request, and wait
// until its handler reaches upstream, so whatever the
// caller sends next is genuinely pipelined behind an
// in-flight handler. connectsBefore is the CONNECT count
// from before the leading request, for round accounting.
async function stageInFlight(t, port, state, first, label, boundMs) {
  const connectsBefore = state.connects;
  const { socket, done } = openRawSocket(t, port, boundMs);
  socket.write(first);
  await waitFor(() => state.connects > connectsBefore, label);
  return { socket, done, connectsBefore };
}

// One upstream round against the refusing stub proxy spends
// four player CONNECTs (the two parallel routes, then the
// two fallbacks), plus session fills when the round resolves
// its session after the session failure cooldown (30s from
// the refused warmup, or from a later refused fill) has
// expired: the pool has two slots and a round resolves its
// session once, so at most two extra CONNECTs, however long
// the test has been running. A second round spent in error
// (a follower handled instead of discarded) adds at least
// its own four player CONNECTs, landing at eight or more,
// so 4..6 still separates one round from two without
// assuming the test finishes inside the cooldown.
const assertOneRound = (delta, label) =>
  assert.ok(
    delta >= 4 && delta <= 6,
    `${label}: one upstream round (4 player CONNECTs, plus up to 2 session fills), got ${delta}`
  );

// Write 100,000 follower requests behind the stalled
// closing handler, each optionally carrying extraHeaders,
// and wait until the write's callback fires: that states
// the flood flushed from this socket's buffer into the
// kernel, not that the server application has read it.
// A fixed wait would assume that pace instead of
// observing the flush, and under load the closing
// answer would race a flood still in flight.
async function writeFollowerFlood(socket, extraHeaders = '') {
  let flood = '';
  for (let i = 0; i < 100_000; i++) {
    flood += `GET /api/stream?id=${String(i).padStart(11, '0')} HTTP/1.1\r\nHost: x\r\n${extraHeaders}\r\n`;
  }
  const flushed = await raceTimeout(
    new Promise((resolve) => socket.write(flood, () => resolve(true))),
    30_000,
    'flush-timeout'
  );
  assert.equal(flushed, true, 'the flood flushed to the server before the gate opened');
}

// A 502 handler answer followed by the raw answer, whose
// body ends the wire.
function assertAnswerPair(data, timedOut, name, status, body, order) {
  assert.equal(timedOut, false, `${name}: server closed after both answers, not timed out`);
  assert.deepEqual(data.match(/HTTP\/1\.1 \d+/g),
    ['HTTP/1.1 502', `HTTP/1.1 ${status}`], `${name}: ${order}`);
  assert.ok(data.endsWith(body), `${name}: raw answer body is last`);
}

// The closing answer is the only answer on the wire; a
// reset while it is in flight may truncate it, so a
// partial or missing copy is the same outcome, where a
// second answer of any status is not.
function assertClosingAnswerAlone({ data, timedOut }) {
  assert.equal(timedOut, false, 'server closed after the closing answer, not timed out');
  const statuses = data.match(/HTTP\/1\.1 \d+/g) ?? [];
  assert.ok(
    statuses.length <= 1 && statuses.every((status) => status === 'HTTP/1.1 502'),
    `closing answer alone, got ${JSON.stringify(statuses)}`
  );
}

test('rawExchange and openRawSocket destroy and fail past the 16MiB response cap', async (t) => {
  const flood = Buffer.alloc(MAX_RESPONSE_BYTES + 1, 'x');
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.end(flood);
  });
  trackSockets(t, server);
  await listen(server);
  const port = server.address().port;
  await assert.rejects(
    rawExchange(port, 'GET / HTTP/1.1\r\nHost: x\r\n\r\n'), /16MiB limit/);
  const { done } = openRawSocket(t, port);
  await assert.rejects(done, /16MiB limit/);
});

test('server.js boots and serves the handler', async (t) => {
  // The boot warmup fetches visitor sessions upstream; point it at
  // a stub proxy that refuses CONNECT so the test never touches
  // the real network.
  const { url } = await refusingProxy(t);
  const { port } = await spawnServer(t, url);

  const notFound = await request(port, 'GET', '/nope');
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers['x-cache'], 'MISS');
  assert.ok(Number.isFinite(Date.parse(notFound.headers.date)), 'handler answers carry a Date header');

  const missingId = await request(port, 'GET', '/api/stream');
  assert.equal(missingId.status, 400);
  assert.equal(missingId.headers['x-cache'], 'MISS');

  const wrongMethod = await request(port, 'POST', '/api/stream?id=ABCDEFGHIJK');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers['x-cache'], 'MISS');
});

test('server.js exits with status 1 when the port is already in use', async (t) => {
  const blocker = net.createServer();
  // Bind every interface like server.js does: a loopback-only
  // blocker does not conflict with an all-interfaces listen on
  // macOS and Windows.
  await new Promise((r) => blocker.listen(0, r));
  t.after(() => blocker.close());
  const { state, url } = await refusingProxy(t);
  const result = runSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    envOverrides: {
      PORT: String(blocker.address().port),
      HTTPS_PROXY: url,
      CACHE_TTL_MS: '',
    },
  });
  assert.equal(result.status, 1, 'listen failure must exit with status 1');
  assert.ok(`${result.stderr}${result.stdout}`.includes('failed to listen'));
  // Warmup runs only after a successful listen: a process that
  // never listened spends no upstream session fetch.
  assert.equal(state.connects, 0, 'no boot warmup CONNECT on listen failure');
});

test('spawnServer retries on a fresh port when the first port is claimed', async (t) => {
  // The retry path itself, not only its absence: the first
  // attempt's port is held here, so that child exits with
  // the failed-to-listen output and only the retry can
  // produce a serving server, on a different port. A
  // spawnServer that stopped retrying fails this test
  // instead of passing every boot that never collided.
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, r));
  t.after(() => blocker.close());
  const claimed = blocker.address().port;
  const { url } = await refusingProxy(t);
  const { port } = await spawnServer(t, url, undefined, claimed);
  assert.notEqual(port, claimed, 'the retry landed on a fresh port');
  const notFound = await request(port, 'GET', '/nope');
  assert.equal(notFound.status, 404, 'the retried server serves');
});

test('server.js refuses command-line arguments instead of ignoring them', () => {
  // Settings are environment variables only: an argument like
  // --port must fail at startup, not boot on the default port
  // with the operator believing the setting took effect.
  for (const args of [['--port', '1234'], ['--port']]) {
    const result = runSync(process.execPath, [
      path.join(__dirname, '..', 'server.js'),
      ...args,
    ]);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stderr, 'usage: node server.js\n');
    assert.equal(result.stdout, '');
  }
});

test('server.js shuts down cleanly on SIGTERM with an idle keep-alive connection', { skip: noSigterm }, async (t) => {
  const { url } = await refusingProxy(t);
  const { child, port } = await spawnServer(t, url);
  // Leave an idle keep-alive socket open: shutdown must drop it
  // instead of waiting out the keep-alive timeout.
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  await request(port, 'GET', '/nope', agent);
  const { signal, started } = await stopChild(child);
  assert.equal(signal, null, 'process exited on its own, not by a signal');
  assert.ok(Date.now() - started < 8_000, `shutdown was prompt: ${Date.now() - started}ms`);
});

test('server.js reuses an idle keep-alive socket for the next request', async (t) => {
  // Pooling is the point of keep-alive: a completed
  // response leaves its socket idle for reuse instead of
  // destroying it. Two sequential
  // requests through a one-socket agent therefore ride
  // the same socket object (and so the same local port);
  // destroying it after the first response would force a
  // fresh connection for the second.
  const { url } = await refusingProxy(t);
  const { port } = await spawnServer(t, url);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const get = () =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/nope', agent }, (res) => {
        // Captured now: res.socket detaches once the
        // response has ended and the socket returns to
        // the pool.
        const socket = res.socket;
        const localPort = socket.localPort;
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, socket, localPort }));
      });
      req.on('error', reject);
      req.end();
    });
  const first = await get();
  const second = await get();
  assert.equal(second.status, first.status);
  assert.equal(second.socket, first.socket, 'the second request reused the pooled socket');
  assert.equal(second.localPort, first.localPort);
});

test('server.js handles 128 pipelined requests on one socket, then discards excess', async (t) => {
  // The per-socket cap bounds retained handler and queue
  // state from one pipelining connection; excess requests
  // are discarded unanswered.
  const { url } = await refusingProxy(t);
  const { port } = await spawnServer(t, url);
  const first = openRawSocket(t, port);
  first.socket.write('GET /nope HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(200));
  const { data, timedOut } = await first.done;
  assert.equal(timedOut, false, 'the capped socket closed');
  assert.equal(
    data.split('HTTP/1.1 404').length - 1,
    128,
    'only the capped number of pipelined requests was handled'
  );
  assert.equal(
    data.split('HTTP/1.1 503').length - 1,
    0,
    'excess is discarded, not answered 503'
  );
  assert.ok(
    data.includes('Keep-Alive: timeout=75, max=128'),
    'the cap is advertised in Keep-Alive'
  );

  // Node's own cap counts HTTP/1.1 only, so the server
  // counts handled requests itself: HTTP/1.0 keep-alive
  // and mixed-version pipelines stop at the same cap,
  // with excess requests discarded unanswered.
  for (const [label, text] of [
    ['http/1.0', 'GET /nope HTTP/1.0\r\nHost: x\r\nConnection: keep-alive\r\n\r\n'.repeat(200)],
    ['mixed',
      'GET /nope HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(127) +
      'GET /nope HTTP/1.0\r\nHost: x\r\nConnection: keep-alive\r\n\r\n'.repeat(50)],
  ]) {
    const raw = openRawSocket(t, port);
    raw.socket.write(text);
    const result = await raw.done;
    assert.equal(result.timedOut, false, `${label}: the capped socket closed`);
    assert.equal(
      result.data.split('HTTP/1.1 404').length - 1,
      128,
      `${label}: only the capped number was handled`
    );
    assert.equal(
      result.data.split('HTTP/1.1 503').length - 1,
      0,
      `${label}: excess is discarded, not answered 503`
    );
  }
});

test('server.js shuts down cleanly on SIGTERM with incomplete headers', { skip: noSigterm }, async (t) => {
  const { url } = await refusingProxy(t);
  const { child, port } = await spawnServer(t, url);
  // A socket that never completed its headers sits at count
  // zero: shutdown must destroy it at once instead of
  // waiting out the headers timeout or the shutdown grace.
  const { socket } = openRawSocket(t, port);
  socket.write('GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\n');
  const socketClosed = new Promise((resolve) => socket.once('close', resolve));
  // Registration has no wire signal: if the connection
  // has not reached the server within this window,
  // SIGTERM lands first and the connection is destroyed
  // on arrival during shutdown instead, so the asserts
  // below pass without the idle-socket sweep this test
  // names ever running on it. The window is the staging,
  // not proof it registered.
  await realSleep(100);
  const { signal, started } = await stopChild(child);
  assert.equal(signal, null, 'process exited on its own, not by a signal');
  assert.ok(Date.now() - started < 8_000, `shutdown was prompt: ${Date.now() - started}ms`);
  await raceTimeout(socketClosed, 5_000, 'still-open').then((outcome) =>
    assert.notEqual(outcome, 'still-open', 'the incomplete-header socket was destroyed')
  );
});

test('server.js finishes an in-flight request on SIGTERM before exiting', { skip: noSigterm }, async (t) => {
  // The stub proxy gate holds every post-warmup CONNECT
  // answer until the test releases it, so the request is
  // in flight by construction when SIGTERM lands, however
  // long the test process itself was stalled before sending
  // it; shutdown must wait, then let the request complete
  // through its three serial upstream waves (500ms of stall
  // per CONNECT after the gate opens) and exit 0. The
  // request rides a keep-alive agent, so completing it
  // during shutdown leaves an idle socket for shutdown to
  // destroy: with a closing connection the socket
  // would close itself and the prompt clean exit below
  // would not pin that destroy.
  const { child, port, state } = await spawnStallingServer(t);
  assert.equal(state.connects, 2, 'boot warmup spent its two session CONNECTs');
  state.delayMs = 500;
  const releaseProxy = holdProxyGate(t, state);

  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  let respondedAt = 0;
  const response = new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/stream?id=ABCDEFGHIJK', agent },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('error', reject);
        res.on('data', (c) => {
          if (!pastResponseCap(bytes += c.length, req, reject)) chunks.push(c);
        });
        res.on('end', () => {
          respondedAt = Date.now();
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
  // Wait until the request is in flight upstream, then signal
  // while the gate still holds its answer: unresponded at
  // signal time is asserted, not inferred from timing.
  await waitFor(() => state.connects >= 3, 'the API request CONNECT to start');
  assert.equal(respondedAt, 0, 'no response before SIGTERM: the gate holds upstream');
  const exited = exitOf(child);
  child.kill('SIGTERM');
  await realSleep(200);
  assert.equal(child.exitCode, null, 'shutdown waits for the gated in-flight request');
  assert.equal(respondedAt, 0, 'still unresponded after SIGTERM, before the gate opens');
  releaseProxy();
  const { status, body } = await response;
  assert.equal(status, 502, 'the in-flight request completed with its upstream failure');
  assert.ok(body.includes('upstream request failed'));
  const { code, signal, at } = await awaitExit(exited);
  assert.equal(signal, null, 'process exited on its own, not by a signal');
  assert.equal(code, 0);
  assert.ok(at >= respondedAt, 'exit waited for the in-flight response');
  // Promptness is judged from the response, not from the
  // request start: how long the stalled waves took is not
  // the subject, and a clean exit that waited out the 10s
  // grace timer would still land seconds past this bound.
  assert.ok(
    at - respondedAt < 8_000,
    `exit followed the response promptly: ${at - respondedAt}ms`
  );
});

test('requestTimeout bounds receiving a request, not the handler wait after it arrived', async (t) => {
  // This in-process server scales both receiving timeouts
  // down to about a second; it does not pin server.js's
  // own timeout wiring. A complete GET whose stub service
  // sleeps 2.5s in the handler still answers 200, while a
  // request whose body never finishes arriving is cut with
  // 408 at the receiving bound.
  const service = stubService(async () => {
    await realSleep(2_500);
    // Incomplete with no deadline: nothing is stored, so the
    // partial-body request below reaches the handler path
    // instead of replaying a stored body.
    return serviceResult();
  });
  const server = http.createServer(makeHandler(service));
  server.keepAliveTimeout = 5_000;
  server.headersTimeout = 800;
  server.requestTimeout = 1_000;
  server.connectionsCheckingInterval = 50;
  await listen(server);
  trackSockets(t, server);
  const port = server.address().port;
  const raw = (text) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
      const chunks = [];
      const data = () => Buffer.concat(chunks).toString();
      // Bounded like rawExchange: a connection that never
      // closes fails this exchange as a timeout instead of
      // hanging until the runner's own per-test timeout. The
      // bound sits well past the 2.5s handler wait below.
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`raw exchange timed out; received: ${data().split('\r\n')[0]}`));
      }, 10_000);
      let bytes = 0;
      socket.on('data', (c) => {
        if (!pastResponseCap(bytes += c.length, socket, reject, timer)) chunks.push(c);
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        clearTimeout(timer);
        resolve({ statusLine: data().split('\r\n')[0], elapsedMs: Date.now() - started });
      });
    });

  const handlerWait = await raw(
    'GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'
  );
  assert.equal(handlerWait.statusLine, 'HTTP/1.1 200 OK', 'handler wait past requestTimeout still answers');
  // 2_400, not the handler's exact 2_500 sleep: a timer can
  // fire slightly early and Date.now truncates, so the
  // measured wait can read 2_499 for a full sleep.
  assert.ok(handlerWait.elapsedMs >= 2_400, `the wait really outlasted the timeout: ${handlerWait.elapsedMs}ms`);

  const partialBody = await raw(
    'GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\nConnection: close\r\n\r\n12345'
  );
  assert.equal(partialBody.statusLine, 'HTTP/1.1 408 Request Timeout', 'unfinished body is cut');
});

test('CONNECT, upgrade, Expect and unknown methods get their JSON answers', async (t) => {
  const { url } = await refusingProxy(t);
  const { child, port } = await spawnServer(t, url);

  // CONNECT is answered, not dropped: 405 with Allow: GET and the
  // usual JSON error body, then the connection closes.
  const connect = await rawExchange(
    port,
    connectRequest
  );
  assert.equal(connect.timedOut, false, 'CONNECT answer completed, not timed out');
  assert.ok(connect.data.startsWith('HTTP/1.1 405 '));
  for (const header of ['Allow: GET', 'X-Cache: MISS', 'Vary: Accept-Encoding', 'Content-Length: 58']) {
    assert.ok(connect.data.includes(`\r\n${header}\r\n`));
  }
  assert.ok(connect.data.endsWith('{"error":"method not allowed","code":"method_not_allowed"}'));

  // Expect: 100-continue gets no 100: the final response answers
  // directly, without the client sending the declared body.
  const expectPost = await rawExchange(
    port,
    'POST /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 3\r\n\r\n'
  );
  assert.equal(expectPost.timedOut, false, 'Expect POST answer completed, not timed out');
  assert.ok(expectPost.data.startsWith('HTTP/1.1 405 '));
  assert.ok(expectPost.data.includes('\r\nAllow: GET\r\n'));
  assert.ok(!expectPost.data.includes('100 Continue'), 'no 100 is sent for a body nobody reads');
  const expectGet = await rawExchange(
    port,
    'GET /api/stream HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 3\r\n\r\n'
  );
  assert.equal(expectGet.timedOut, false, 'Expect GET answer completed, not timed out');
  assert.ok(expectGet.data.startsWith('HTTP/1.1 400 '));
  assert.ok(!expectGet.data.includes('100 Continue'), 'no 100 on the GET path either');

  // A method name the HTTP parser does not recognize never
  // reaches the handler: the parser verdict is answered 400
  // in the same JSON shape, and the connection closes.
  const unknown = await rawExchange(
    port,
    'FOO /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\n\r\n'
  );
  assert.equal(unknown.timedOut, false, 'unknown-method answer completed, not timed out');
  assert.ok(unknown.data.startsWith('HTTP/1.1 400 '));
  assert.ok(unknown.data.includes('\r\nConnection: close\r\n'));
  assert.ok(unknown.data.endsWith('{"error":"bad request","code":"bad_request"}'));

  // An upgrade is answered, not dropped: 501 in the same JSON
  // shape (the method is GET, so no Allow), then close.
  const upgrade = await rawExchange(
    port,
    'GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n'
  );
  assert.equal(upgrade.timedOut, false, 'upgrade answer completed, not timed out');
  assert.ok(upgrade.data.startsWith('HTTP/1.1 501 '));
  assert.ok(!upgrade.data.includes('\r\nAllow:'));
  assert.ok(upgrade.data.endsWith('{"error":"upgrade not supported","code":"upgrade_not_supported"}'));

  // A HEAD upgrade answer carries the headers alone, with the
  // would-be body's Content-Length, as on the handler path.
  const headUpgrade = await rawExchange(
    port,
    'HEAD /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
  );
  assert.equal(headUpgrade.timedOut, false, 'HEAD upgrade answer completed, not timed out');
  assert.ok(headUpgrade.data.startsWith('HTTP/1.1 501 '));
  assert.ok(headUpgrade.data.includes('\r\nContent-Length: 64\r\n'));
  assert.ok(headUpgrade.data.endsWith('\r\n\r\n'), 'no body follows a HEAD upgrade answer');

  // A parser failure is the exception: the request was not
  // interpreted, so its method is unknown and the body is sent
  // before the connection closes, HEAD spelling included.
  const headMalformed = await rawExchange(
    port,
    'HEAD /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nBad Header: y\r\n\r\n'
  );
  assert.equal(headMalformed.timedOut, false, 'HEAD parser-failure answer completed');
  assert.ok(headMalformed.data.startsWith('HTTP/1.1 400 '));
  assert.ok(headMalformed.data.endsWith('{"error":"bad request","code":"bad_request"}'));

  await stopChild(child);
});

test('only a lone Expect: 100-continue reaches the handler; list, parameter and duplicate forms get 417', async (t) => {
  // Node emits checkContinue when 100-continue merely
  // appears among other expectations or with parameters,
  // but only the lone value is met: every other form gets
  // the 417 and spends no upstream round, exactly like a
  // foreign Expect. An HTTP/1.0 request reaches neither
  // checkContinue nor checkExpectation -- Node hands it to
  // the plain request path whatever its Expect -- so the
  // HTTP/1.0 forms below pin the same judgment there.
  // Distinct ids throughout, so no case replays another
  // case's cached failure.
  const { child, port, state } = await spawnStallingServer(t);
  let nextId = 1;
  const id = () => String(nextId++).padStart(11, '0');
  const rejected = [
    ['list, 100-continue first', 'Expect: 100-continue, banana\r\n'],
    ['list, 100-continue second', 'Expect: banana, 100-continue\r\n'],
    ['parameter', 'Expect: 100-continue;foo=bar\r\n'],
    ['repeated value in one header', 'Expect: 100-continue, 100-continue\r\n'],
    ['duplicate header', 'Expect: 100-continue\r\nExpect: 100-continue\r\n'],
    ['HTTP/1.0 foreign', 'Expect: banana\r\n', 'HTTP/1.0'],
    ['HTTP/1.0 list', 'Expect: 100-continue, banana\r\n', 'HTTP/1.0'],
  ];
  for (const [name, expectLines, version = 'HTTP/1.1'] of rejected) {
    const connectsBefore = state.connects;
    const answer = await rawExchange(
      port,
      `GET /api/stream?id=${id()} ${version}\r\nHost: x\r\n${expectLines}\r\n`
    );
    assert.equal(answer.timedOut, false, `${name}: 417 completed, not timed out`);
    assert.ok(answer.data.startsWith('HTTP/1.1 417 '), `${name}: 417, not the handler`);
    assert.ok(answer.data.includes('\r\nConnection: close\r\n'), `${name}: 417 closes`);
    assert.ok(answer.data.includes('\r\nX-Cache: MISS\r\n'), `${name}: 417 is a MISS`);
    assert.ok(!answer.data.includes('\r\nAllow:'), `${name}: 417 has no Allow`);
    assert.ok(
      answer.data.endsWith('{"error":"expectation failed","code":"expectation_failed"}'),
      `${name}: 417 body`
    );
    assert.equal(
      state.connects - connectsBefore,
      0,
      `${name}: no upstream round spent`
    );
  }

  // A follower pipelined behind the closing 417 is never
  // handled, as behind any closing response.
  const connectsBeforeFollower = state.connects;
  const { socket, done } = openRawSocket(t, port);
  socket.write(
    `GET /api/stream?id=${id()} HTTP/1.1\r\nHost: x\r\nExpect: 100-continue, banana\r\n\r\n` +
      `GET /api/stream?id=${id()} HTTP/1.1\r\nHost: x\r\n\r\n`
  );
  const follower = await done;
  assert.equal(follower.timedOut, false, 'follower case: server closed after the 417');
  assert.deepEqual(follower.data.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 417']);
  assert.ok(follower.data.endsWith('{"error":"expectation failed","code":"expectation_failed"}'));
  assert.equal(
    state.connects - connectsBeforeFollower,
    0,
    'follower case: neither request spent an upstream round'
  );

  // The same behind an HTTP/1.0 keep-alive 417: the closing
  // answer ends the connection the client asked to keep, and
  // the follower pipelined on it is discarded unhandled.
  const connectsBefore10Follower = state.connects;
  const ten = openRawSocket(t, port);
  ten.socket.write(
    `GET /api/stream?id=${id()} HTTP/1.0\r\nHost: x\r\nConnection: keep-alive\r\nExpect: banana\r\n\r\n` +
      `GET /api/stream?id=${id()} HTTP/1.0\r\nHost: x\r\nConnection: keep-alive\r\n\r\n`
  );
  const tenFollower = await ten.done;
  assert.equal(tenFollower.timedOut, false, 'HTTP/1.0 follower case: server closed after the 417');
  assert.deepEqual(tenFollower.data.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 417']);
  assert.ok(tenFollower.data.endsWith('{"error":"expectation failed","code":"expectation_failed"}'));
  assert.equal(
    state.connects - connectsBefore10Follower,
    0,
    'HTTP/1.0 follower case: neither request spent an upstream round'
  );

  // The lone value reaches the handler whatever its letter
  // case, and with the surrounding whitespace the parser
  // trims, on HTTP/1.0 as on HTTP/1.1, as does an HTTP/1.0
  // request with no Expect at all: each spends its upstream
  // round (refused by the stub proxy: 502) and no 100 is sent.
  const accepted = [
    ['lone', 'Expect: 100-continue\r\n'],
    ['upper case', 'Expect: 100-CONTINUE\r\n'],
    ['surrounding whitespace', 'Expect:   100-continue  \r\n'],
    ['HTTP/1.0 lone', 'Expect: 100-continue\r\n', 'HTTP/1.0'],
    ['HTTP/1.0 no Expect', '', 'HTTP/1.0'],
  ];
  for (const [name, expectLines, version = 'HTTP/1.1'] of accepted) {
    const connectsBefore = state.connects;
    const answer = await rawExchange(
      port,
      `GET /api/stream?id=${id()} ${version}\r\nHost: x\r\n${expectLines}Connection: close\r\n\r\n`
    );
    assert.equal(answer.timedOut, false, `${name}: answer completed, not timed out`);
    assert.ok(answer.data.startsWith('HTTP/1.1 502 '), `${name}: reached the handler`);
    assert.ok(!answer.data.includes('100 Continue'), `${name}: no 100 is sent`);
    assertOneRound(state.connects - connectsBefore, `${name}: the upstream round was spent`);
  }

  // An HTTP/1.0 keep-alive lone 100-continue does not close
  // the connection (the close is HTTP/1.1-only): the
  // pipelined follower is answered on the same connection.
  const kept = openRawSocket(t, port);
  kept.socket.write(
    `GET /api/stream?id=${id()} HTTP/1.0\r\nHost: x\r\nConnection: keep-alive\r\nExpect: 100-continue\r\n\r\n` +
      `GET /api/stream?id=${id()} HTTP/1.0\r\nHost: x\r\nConnection: close\r\n\r\n`
  );
  const keptAnswer = await kept.done;
  assert.equal(keptAnswer.timedOut, false, 'HTTP/1.0 keep-alive case: both answers arrived');
  assert.deepEqual(keptAnswer.data.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 502', 'HTTP/1.1 502']);

  // CONNECT and upgrade keep their own answers whatever the
  // Expect value: they never reach the Expect judgment.
  const connectsBeforePrecedence = state.connects;
  const connect = await rawExchange(
    port,
    'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nExpect: 100-continue, banana\r\n\r\n'
  );
  assert.ok(connect.data.startsWith('HTTP/1.1 405 '), 'CONNECT with a list Expect: 405');
  const upgrade = await rawExchange(
    port,
    'GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nExpect: banana\r\n\r\n'
  );
  assert.ok(upgrade.data.startsWith('HTTP/1.1 501 '), 'upgrade with a foreign Expect: 501');
  assert.equal(
    state.connects - connectsBeforePrecedence,
    0,
    'CONNECT and upgrade spent no upstream round'
  );

  await stopChild(child);
});

test('pipelined CONNECT, upgrade and malformed requests wait for the in-flight handler', async (t) => {
  // Each second request is sent while the first handler is
  // stalled upstream, so its raw socket answer must wait
  // behind the handler response instead of closing the
  // connection over it: both answers arrive, in order, then
  // the connection closes. Distinct ids, so no case replays
  // another case's cached failure instead of stalling.
  const { child, port, state } = await spawnStallingServer(t);
  state.delayMs = 250;
  const cases = [
    [
      'CONNECT',
      'AAAAAAAAAAA',
      connectRequest,
      '405',
      '{"error":"method not allowed","code":"method_not_allowed"}',
    ],
    [
      'upgrade',
      'BBBBBBBBBBB',
      'GET /api/stream?id=BBBBBBBBBBB HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n',
      '501',
      '{"error":"upgrade not supported","code":"upgrade_not_supported"}',
    ],
    [
      'malformed',
      'CCCCCCCCCCC',
      'FOO /api/stream?id=CCCCCCCCCCC HTTP/1.1\r\nHost: x\r\n\r\n',
      '400',
      '{"error":"bad request","code":"bad_request"}',
    ],
  ];
  for (const [name, id, second, status, body] of cases) {
    const { socket, done } = await stageInFlight(
      t, port, state,
      `GET /api/stream?id=${id} HTTP/1.1\r\nHost: x\r\n\r\n`,
      `the ${name} case handler to reach upstream`
    );
    socket.write(second);
    const { data, timedOut } = await done;
    assertAnswerPair(data, timedOut, name, status, body,
      'handler answer first, raw answer second');
    assert.ok(
      data.indexOf('upstream request failed') < data.indexOf(`HTTP/1.1 ${status}`),
      `${name}: the handler body precedes the raw answer`
    );
    const rawAnswer = data.slice(data.indexOf(`HTTP/1.1 ${status}`));
    assert.ok(rawAnswer.includes('\r\nConnection: close\r\n'), `${name}: raw answer closes`);
    if (name === 'CONNECT') assert.ok(rawAnswer.includes('\r\nAllow: GET\r\n'));
    if (name === 'upgrade') assert.ok(!rawAnswer.includes('\r\nAllow:'));
  }

  // A malformed request pipelined behind the gated
  // handler defers its 400 and pauses reading
  // (rawJsonAnswer), so a malformed flood behind it is
  // never parsed into further answers: only the first
  // 400 is sent -- it closes the connection -- and when
  // it reaches the client it is dated at its arrival,
  // not the flood's, over two seconds later, and no
  // listener warning is emitted. The flood
  // is paced writes, spaced to arrive separately and give
  // the parser-error path its chance to re-emit, then
  // unpaced writes of volume; pacing all of them would
  // take tens of seconds. There is no deferred
  // order left to pin: at most one raw answer is ever
  // deferred on a socket. (CONNECT or upgrade cannot
  // make this pair: the parser detaches at the first of
  // them and the other is never read as a request.)
  //
  // The flood sits unread behind the pause, so the destroy
  // after the flush resets the connection and can cut the
  // tail the client has not read yet (rawJsonAnswer states
  // that delivery cost): the 400 may arrive truncated, or
  // be lost whole when the reset lands before the client
  // reads it, and under load that loss is not a rare race
  // but the regular outcome on some platforms. Delivery
  // under an unread flood is therefore not asserted here.
  // What the flood must not do is observable either way:
  // the connection closes once the deferred answer is due
  // (an answer never sent leaves it open to the bound),
  // no second raw answer follows the handler answer, and
  // no listener warning is emitted. When the 400 does
  // arrive it must be the first deferred answer: its body
  // starts, nothing follows it -- the received tail is a
  // prefix of the body -- and its Date is its arrival.
  // Delivery and the arrival Date without a flood behind
  // the answer are pinned by the dated case below.
  // Drained through collectTail like spawnServer's own
  // stderr, and the warning judged chunk by chunk: the
  // flood must not grow this process, and a warning the
  // flood pushed out of the kept tail still counts.
  const floodStderr = collectTail(child.stderr, 'MaxListenersExceededWarning');
  {
    const releaseProxy = holdProxyGate(t, state);
    const both = await stageInFlight(
      t, port, state,
      'GET /api/stream?id=EEEEEEEEEEE HTTP/1.1\r\nHost: x\r\n\r\n',
      'the flooded-raw-answers case handler to reach upstream'
    );
    const firstMalformedAt = Date.now();
    both.socket.write('FOO /api/stream?id=FFFFFFFFFFF HTTP/1.1\r\nHost: x\r\n\r\n');
    await realSleep(2_100); // the first 400 is deferred; its Date second passes
    for (let i = 0; i < 30; i++) {
      both.socket.write('FOO /api/stream?id=GGGGGGGGGGG HTTP/1.1\r\nHost: x\r\n\r\n');
      await realSleep(2); // paced, so the writes arrive separately
    }
    for (let i = 0; i < 20_000; i++) {
      both.socket.write('FOO /api/stream?id=GGGGGGGGGGG HTTP/1.1\r\nHost: x\r\n\r\n');
    }
    await realSleep(100); // the flood bytes reach the server before the gate opens
    releaseProxy();
    const bothAnswers = await both.done;
    assert.equal(
      bothAnswers.timedOut,
      false,
      'flooded raw answers: server closed after both answers, not timed out'
    );
    const floodedStatuses = bothAnswers.data.match(/HTTP\/1\.1 \d+/g) ?? [];
    assert.ok(
      floodedStatuses.length <= 2 &&
        floodedStatuses.every(
          (status, i) => status === (i === 0 ? 'HTTP/1.1 502' : 'HTTP/1.1 400')
        ),
      'flooded raw answers: handler answer first, at most the first raw ' +
        `answer second, got ${JSON.stringify(floodedStatuses)}`
    );
    if (floodedStatuses.length === 2) {
      const rawAnswer = bothAnswers.data.slice(bothAnswers.data.indexOf('HTTP/1.1 400'));
      const rawBodyAt = rawAnswer.indexOf('{"error"');
      assert.ok(
        rawBodyAt !== -1 &&
          '{"error":"bad request","code":"bad_request"}'.startsWith(rawAnswer.slice(rawBodyAt)),
        'flooded raw answers: the raw body starts and nothing follows it'
      );
      const rawDate = /^date: (.+)$/im.exec(rawAnswer);
      assert.ok(rawDate, 'flooded raw answers: raw answer carries Date');
      assert.ok(
        Date.parse(rawDate[1]) <= firstMalformedAt + 1_000,
        `flooded raw answers: the first deferred answer is sent, dated at its arrival: ${rawDate[1]}`
      );
    }
  }
  await realSleep(100); // any listener warning reaches stderr
  floodStderr.stop();
  assert.ok(
    !floodStderr.sawNeedle(),
    `flooded raw answers: no listener warning under the flood: ${floodStderr.text()}`
  );
  assert.equal(child.exitCode, null, 'flooded raw answers: server did not crash');

  // The same deferred malformed answer with nothing unread
  // behind it is delivered whole, dated at its arrival:
  // the gate holds the handler for over two seconds after
  // the malformed request arrives, so an answer rebuilt at
  // send time carries a Date a second or more past the
  // arrival second the assert allows.
  {
    const releaseProxy = holdProxyGate(t, state);
    const dated = await stageInFlight(
      t, port, state,
      'GET /api/stream?id=JJJJJJJJJJJ HTTP/1.1\r\nHost: x\r\n\r\n',
      'the dated-raw-answer case handler to reach upstream'
    );
    const malformedAt = Date.now();
    dated.socket.write('FOO /api/stream?id=FFFFFFFFFFF HTTP/1.1\r\nHost: x\r\n\r\n');
    await realSleep(2_100); // the 400 is deferred; its Date second passes
    releaseProxy();
    const datedAnswers = await dated.done;
    assertAnswerPair(datedAnswers.data, datedAnswers.timedOut, 'dated raw answer',
      '400', '{"error":"bad request","code":"bad_request"}', 'handler answer first, raw answer second');
    const rawDate = /^date: (.+)$/im.exec(
      datedAnswers.data.slice(datedAnswers.data.indexOf('HTTP/1.1 400'))
    );
    assert.ok(rawDate, 'dated raw answer: raw answer carries Date');
    assert.ok(
      Date.parse(rawDate[1]) <= malformedAt + 1_000,
      `dated raw answer: dated at its arrival, not its send: ${rawDate[1]}`
    );
  }

  // A client that vanishes while its raw answer is deferred
  // discards that answer: the server neither crashes on the
  // dead socket nor wedges on its count, and keeps serving.
  const vanished = await stageInFlight(
    t, port, state,
    'GET /api/stream?id=DDDDDDDDDDD HTTP/1.1\r\nHost: x\r\n\r\n',
    'the vanished-client handler to reach upstream'
  );
  vanished.socket.write(connectRequest);
  // No wire signal marks the deferred answer's
  // registration (reading is paused and nothing is sent
  // until the handler answers): if the CONNECT is still
  // unparsed when the reset lands, it is discarded
  // unparsed and the asserts below pass without the
  // deferred-answer discard ever running.
  await realSleep(100);
  if (vanished.socket.resetAndDestroy) vanished.socket.resetAndDestroy();
  else vanished.socket.destroy();
  assert.equal((await vanished.done).timedOut, false, 'vanished client socket closed');
  const after = await request(port, 'GET', '/nope');
  assert.equal(after.status, 404, 'server keeps serving after the deferred answer is discarded');
  assert.equal(child.exitCode, null, 'server did not crash on the dead socket');

  await stopChild(child, 'shutdown after a discarded deferred answer is clean');
});

test('pipelined requests behind a closing response spend no upstream round', async (t) => {
  // A response that closes the connection (a declared body
  // the handler never reads, a 417, or a lone Expect on
  // HTTP/1.1) discards every answer
  // pipelined behind it, so those requests must not run the
  // handler at all: each case spends only the leading
  // round's CONNECTs (assertOneRound; all refused by the
  // stub proxy) and the wire carries only the answers up to
  // the closing one.
  // Distinct ids throughout, so no request replays another's
  // cached failure instead of reaching upstream.
  const { child, port, state } = await spawnStallingServer(t);
  state.delayMs = 250;
  let nextId = 1;
  const id = () => String(nextId++).padStart(11, '0');
  const get = () => `GET /api/stream?id=${id()} HTTP/1.1\r\nHost: x\r\n\r\n`;
  const closingGet = () =>
    `GET /api/stream?id=${id()} HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc`;
  const cases = [
    [
      'declared-body close, one follower',
      () => closingGet() + get(),
      ['HTTP/1.1 502'],
      '{"error":"upstream request failed","code":"upstream_error"}',
    ],
    [
      // The foreign Expect arrives through checkExpectation
      // while the declared-body handler is still stalled
      // upstream and closeQueued is already set; it is
      // discarded uncounted and never reaches the wire.
      'declared-body close, foreign-Expect follower',
      () =>
        closingGet() +
        `GET /api/stream?id=${id()} HTTP/1.1\r\nHost: x\r\nExpect: banana\r\n\r\n`,
      ['HTTP/1.1 502'],
      '{"error":"upstream request failed","code":"upstream_error"}',
    ],
    [
      '417 behind a stalled handler, one follower',
      () =>
        get() +
        `GET /api/stream?id=${id()} HTTP/1.1\r\nHost: x\r\nExpect: banana\r\n\r\n` +
        get(),
      ['HTTP/1.1 502', 'HTTP/1.1 417'],
      '{"error":"expectation failed","code":"expectation_failed"}',
    ],
    [
      // The closing 417 carries no Host header: it is judged
      // like any other request, so it still closes the
      // connection and the follower spends no round.
      '417 without a Host header behind a stalled handler, one follower',
      () =>
        get() +
        `GET /api/stream?id=${id()} HTTP/1.1\r\nExpect: banana\r\n\r\n` +
        get(),
      ['HTTP/1.1 502', 'HTTP/1.1 417'],
      '{"error":"expectation failed","code":"expectation_failed"}',
    ],
    [
      'lone Expect close, one follower',
      () =>
        `GET /api/stream?id=${id()} HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\n\r\n` +
        get(),
      ['HTTP/1.1 502'],
      '{"error":"upstream request failed","code":"upstream_error"}',
    ],
    [
      'declared-body close, five followers',
      () => closingGet() + get() + get() + get() + get() + get(),
      ['HTTP/1.1 502'],
      '{"error":"upstream request failed","code":"upstream_error"}',
    ],
  ];
  for (const [name, build, statuses, body] of cases) {
    const connectsBefore = state.connects;
    const { socket, done } = openRawSocket(t, port);
    socket.write(build());
    const { data, timedOut } = await done;
    assert.equal(timedOut, false, `${name}: server closed after the closing answer`);
    assert.deepEqual(data.match(/HTTP\/1\.1 \d+/g), statuses, `${name}: answer sequence`);
    assert.ok(data.endsWith(body), `${name}: closing answer body is last`);
    assertOneRound(state.connects - connectsBefore, `${name}: only the leading round reached upstream`);
  }

  // The same follower arriving during shutdown grace, behind
  // a closing response still in flight: it spends no round,
  // and the exit stays clean once the closing answer is
  // sent.
  const { socket, done, connectsBefore } = await stageInFlight(
    t, port, state, closingGet(), 'the closing handler to reach upstream'
  );
  const exited = exitOf(child);
  if (!noSigterm) child.kill('SIGTERM');
  socket.write(get());
  const { data, timedOut } = await done;
  assert.equal(timedOut, false, 'shutdown case: server closed after the closing answer');
  assert.deepEqual(data.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 502']);
  assert.ok(data.endsWith('{"error":"upstream request failed","code":"upstream_error"}'));
  assertOneRound(state.connects - connectsBefore, 'shutdown case: the follower spent no upstream round');
  if (noSigterm) child.kill('SIGTERM');
  else {
    const { code, signal } = await awaitExit(exited);
    assert.equal(signal, null, 'process exited on its own, not by a signal');
    assert.equal(code, 0, 'closing answer sent inside the grace period: clean exit');
  }
});

test('a follower flood behind a closing response leaves the next connection answering within 5s', async (t) => {
  // Followers behind a closing response are ended on
  // arrival (discardBehindClosing), so Node's pipeline
  // queue releases each instead of holding it until the
  // socket closes. What is asserted is only that, after
  // 100,000 such followers behind a stalled closing
  // handler, the next connection answers within the 5s
  // probe bound below.
  const { child, port, state } = await spawnStallingServer(t);
  const releaseProxy = holdProxyGate(t, state);
  const { socket, done, connectsBefore } = await stageInFlight(
    t, port, state, 'GET /api/stream?id=AAAAAAAAAAA HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc',
    'the closing handler to reach upstream', 45_000
  );
  await writeFollowerFlood(socket);
  releaseProxy();
  const { data, timedOut } = await done;
  assertClosingAnswerAlone({ data, timedOut });
  // The stalled handler may also reach its upstream
  // timeout while the flood is still flushing, so
  // either closing body is that answer.
  const closingBodies = [
    '{"error":"upstream request failed","code":"upstream_error"}',
    '{"error":"upstream timeout","code":"upstream_error"}',
  ];
  assert.ok(
    !data.includes('"error"') ||
      closingBodies.some((body) =>
        data.endsWith(body) ||
        body.startsWith(data.slice(data.indexOf('{"error"')))),
    `no answer body but the closing one, truncated or whole: ${JSON.stringify(data.slice(-200))}`
  );
  assertOneRound(state.connects - connectsBefore, 'the flood spent no upstream round');
  const probe = await raceTimeout(request(port, 'GET', '/nope'), 5_000, 'probe-timeout');
  assert.notEqual(
    probe,
    'probe-timeout',
    'the next connection answers within 5s after the flood'
  );
  assert.equal(probe.status, 404);

  await stopChild(child);
});

test('a foreign-Expect follower flood behind a closing response shuts down cleanly within 8s', async (t) => {
  // Foreign-Expect followers behind a closing response
  // already queued are discarded uncounted
  // (expectationFailed), so Node's pipeline queue does
  // not accumulate one 417 per follower: after the
  // follower flood below behind a stalled
  // closing handler, the closing answer is the only
  // answer on the wire, the flood spends no upstream
  // round, and shutdown begun while the closing handler
  // is still stalled exits cleanly within the 8s bound
  // judged below, counted from the shutdown signal
  // (the gate opens immediately after it).
  const { child, port, state } = await spawnStallingServer(t);
  const releaseProxy = holdProxyGate(t, state);
  const { socket, done, connectsBefore } = await stageInFlight(
    t, port, state, 'GET /api/stream?id=AAAAAAAAAAA HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc',
    'the closing handler to reach upstream', 45_000
  );
  await writeFollowerFlood(socket, 'Expect: banana\r\n');
  socket.pause();
  const exited = exitOf(child);
  const shutdownAt = Date.now();
  if (!noSigterm) child.kill('SIGTERM');
  releaseProxy();
  if (!noSigterm) {
    const { code, at } = await awaitExit(exited);
    assert.equal(code, 0, 'shutdown after the flood is clean, not forced');
    assert.ok(at - shutdownAt < 8_000,
      `shutdown after the flood was prompt: ${at - shutdownAt}ms`);
  }
  socket.resume();
  const { data, timedOut } = await done;
  assertClosingAnswerAlone({ data, timedOut });
  assertOneRound(state.connects - connectsBefore, 'the flood spent no upstream round');
  // On Windows kill() terminates the child outright, so
  // it runs only after the round and the closing answer
  // above have completed; killing at the gate instead
  // would cut the round at its parallel routes and leave
  // nothing to judge. Only the clean shutdown goes
  // unobserved there, as in the closing-response cases.
  if (noSigterm) child.kill('SIGTERM');
});

test('a raw answer behind a closing response is never sent', async (t) => {
  // A closing response ends the socket, so a raw answer
  // (CONNECT, malformed) pipelined behind it has nowhere
  // to go. Behind a synchronous closing answer (a
  // declared body on a 404) and behind a closing handler
  // still in flight alike, the wire carries the closing
  // answer alone, then closes, and the server keeps
  // serving. A client that vanishes after sending its
  // CONNECT behind a closing handler cannot crash the
  // process either: the socket's connection-time error
  // listener swallows the reset.
  const { child, port, state } = await spawnStallingServer(t);
  state.delayMs = 250;

  for (const [name, second] of [
    ['CONNECT', connectRequest],
    ['malformed', 'FOO /nope HTTP/1.1\r\nHost: x\r\n\r\n'],
  ]) {
    const { socket, done } = openRawSocket(t, port);
    // One write: the pipelined request is already buffered
    // behind the closing response, not sent after it.
    socket.write(
      'GET /nope HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc' + second
    );
    const { data, timedOut } = await done;
    assert.equal(timedOut, false, `${name}: server closed after the 404, not timed out`);
    assert.deepEqual(data.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 404'], `${name}: 404 alone`);
    assert.ok(data.includes('\r\nConnection: close\r\n'), `${name}: the 404 closes`);
    assert.ok(data.endsWith('{"error":"not found","code":"not_found"}'), `${name}: no raw answer follows`);
  }

  const { socket, done, connectsBefore } = await stageInFlight(
    t, port, state, 'GET /api/stream?id=AAAAAAAAAAA HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc', 'the closing handler to reach upstream'
  );
  socket.write(connectRequest);
  const { data, timedOut } = await done;
  assert.equal(
    timedOut,
    false,
    'behind closing handler: server closed after the 502, not timed out'
  );
  assert.deepEqual(
    data.match(/HTTP\/1\.1 \d+/g),
    ['HTTP/1.1 502'],
    'behind closing handler: 502 alone'
  );
  assert.ok(data.includes('\r\nConnection: close\r\n'), 'behind closing handler: the 502 closes');
  assert.ok(
    data.endsWith('{"error":"upstream request failed","code":"upstream_error"}'),
    'behind closing handler: no raw answer follows the 502'
  );
  assertOneRound(
    state.connects - connectsBefore,
    'behind closing handler: only the leading round reached upstream'
  );

  const vanished = await stageInFlight(
    t, port, state,
    'GET /api/stream?id=BBBBBBBBBBB HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc',
    'the vanished-client closing handler to reach upstream'
  );
  vanished.socket.write(connectRequest);
  // No wire signal marks the CONNECT's arrival (behind
  // the closing response it is discarded unanswered):
  // if it is still unparsed at the reset, the asserts
  // below pass without the discard-at-arrival path
  // ever running on it.
  await realSleep(100);
  if (vanished.socket.resetAndDestroy) vanished.socket.resetAndDestroy();
  else vanished.socket.destroy();
  assert.equal((await vanished.done).timedOut, false, 'vanished client socket closed');
  await realSleep(200); // a crash on the reset would land by now

  const after = await request(port, 'GET', '/nope');
  assert.equal(after.status, 404, 'server keeps serving after the unsent raw answers');
  assert.equal(child.exitCode, null, 'server did not crash on the ended sockets');

  await stopChild(child);
});

test('a half-closed client still receives a deferred raw answer ahead of its FIN', async (t) => {
  // The deferred raw forms are pinned here: a malformed
  // request pipelined behind a gated handler defers its
  // 400 and pauses reading (rawJsonAnswer), so the FIN
  // behind it is not acted on before the handler answer
  // and the 400 are sent: the half-closed client, still
  // reading, receives both, then the close, and shutdown
  // afterwards is clean. A CONNECT in the same position
  // answers the same way. A follower behind a closing
  // response is a different case: it is discarded
  // unanswered, FIN or not.
  const { child, port, state } = await spawnStallingServer(t);
  const cases = [
    [
      'malformed',
      'AAAAAAAAAAA',
      'FOO /nope HTTP/1.1\r\nHost: x\r\n\r\n',
      '400',
      '{"error":"bad request","code":"bad_request"}',
    ],
    [
      'CONNECT',
      'BBBBBBBBBBB',
      connectRequest,
      '405',
      '{"error":"method not allowed","code":"method_not_allowed"}',
    ],
  ];
  for (const [name, id, second, status, body] of cases) {
    const releaseProxy = holdProxyGate(t, state);
    const { socket, done } = await stageInFlight(
      t, port, state,
      `GET /api/stream?id=${id} HTTP/1.1\r\nHost: x\r\n\r\n`,
      `the ${name} case handler to reach upstream`
    );
    socket.write(second);
    socket.end(); // half-close: FIN behind the pipelined request, still reading
    // No wire signal marks the FIN's arrival: if the gate
    // opens before the server reads the pipelined request
    // and FIN, both answers are still delivered to the
    // half-closed client, so the asserts pass without
    // the FIN-behind-the-pause shape ever running.
    await realSleep(300);
    releaseProxy();
    const { data, timedOut } = await done;
    assertAnswerPair(data, timedOut, name, status, body,
      'both answers delivered to the half-closed client');
  }

  await stopChild(child, 'shutdown after the half-closed exchanges is clean');
});

test('a deferred raw answer carries its arrival time, not its send time', async (t) => {
  // The CONNECT answer waits behind a handler gated
  // upstream, but it is generated on arrival, like the
  // 417 answer: its X-Response-Time excludes
  // the wait and its Date is the arrival second, not the
  // second it is finally written. The gate is held for
  // 2.1s after the CONNECT is sent, so the answer is
  // written over two seconds after it arrived: a Date
  // generated at send time would fall past the arrival
  // window asserted below, second truncation included.
  const { child, port, state } = await spawnStallingServer(t);
  state.delayMs = 250;
  const releaseProxy = holdProxyGate(t, state);
  const { socket, done } = await stageInFlight(
    t, port, state,
    'GET /api/stream?id=AAAAAAAAAAA HTTP/1.1\r\nHost: x\r\n\r\n',
    'the handler to reach upstream'
  );
  const connectSentAt = Date.now();
  socket.write(connectRequest);
  await realSleep(2_100); // the deferred answer's arrival second passes
  releaseProxy();
  const { data, timedOut } = await done;
  assert.equal(timedOut, false, 'server closed after both answers, not timed out');
  assert.deepEqual(data.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 502', 'HTTP/1.1 405']);
  const rawAnswer = data.slice(data.indexOf('HTTP/1.1 405'));
  const responseTime = /^x-response-time: ([\d.]+)ms$/im.exec(rawAnswer);
  assert.ok(responseTime, 'raw answer carries X-Response-Time');
  assert.ok(
    Number(responseTime[1]) < 1_000,
    `X-Response-Time excludes the pipelining wait: ${responseTime[1]}ms`
  );
  const date = /^date: (.+)$/im.exec(rawAnswer);
  assert.ok(date, 'raw answer carries Date');
  assert.ok(
    Date.parse(date[1]) >= connectSentAt - 1_000 &&
      Date.parse(date[1]) <= connectSentAt + 1_000,
    `Date is the arrival second, not the send second: ${date[1]}`
  );

  await stopChild(child);
});

test('a pipelined CONNECT arriving during shutdown grace waits, then exits cleanly', { skip: noSigterm }, async (t) => {
  // SIGTERM lands with the handler stalled upstream; a
  // CONNECT pipelined behind it during the grace period
  // still gets its answer after the handler's, and the
  // exit is clean. The handler is in flight throughout,
  // so this does not by itself show the deferred answer's
  // count holding shutdown open.
  const { child, port, state } = await spawnStallingServer(t);
  state.delayMs = 1_000;
  const { socket, done } = await stageInFlight(
    t, port, state,
    'GET /api/stream?id=AAAAAAAAAAA HTTP/1.1\r\nHost: x\r\n\r\n',
    'the API request CONNECT to start'
  );
  const exited = exitOf(child);
  child.kill('SIGTERM');
  await realSleep(200);
  assert.equal(child.exitCode, null, 'grace period is running, handler unfinished');
  socket.write(connectRequest);
  await realSleep(200);
  assert.equal(
    child.exitCode,
    null,
    'the deferred CONNECT does not cut the handler off or end shutdown early'
  );
  const { data, timedOut } = await done;
  assert.equal(timedOut, false, 'server closed after both answers, not timed out');
  assert.deepEqual(data.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 502', 'HTTP/1.1 405']);
  assert.ok(data.endsWith('{"error":"method not allowed","code":"method_not_allowed"}'));
  const { code, signal } = await awaitExit(exited);
  assert.equal(signal, null, 'process exited on its own, not by a signal');
  assert.equal(code, 0, 'both answers sent inside the grace period: clean exit');
});

test('a client disconnecting with a declared body partly sent does not crash the server', async (t) => {
  // The handler never reads a declared body. A client that
  // vanishes with it partly sent, while its handler still
  // waits upstream, must not crash the process, and neither
  // must the same vanish on a follower discarded behind a
  // closing response (discardBehindClosing): no request
  // error listener stands on either path, so this pins the
  // disconnect disposition itself on every Node version the
  // suite runs. Each request is genuinely in flight -- its
  // CONNECT has started -- when the socket is destroyed.
  const { child, port, state } = await spawnStallingServer(t);
  state.delayMs = 1_000;
  const first = await stageInFlight(
    t, port, state,
    'GET /api/stream?id=AAAAAAAAAAA HTTP/1.1\r\nHost: x\r\n' +
      'Content-Length: 5\r\n\r\nab',
    'the declared-body request CONNECT to start'
  );
  if (first.socket.resetAndDestroy) first.socket.resetAndDestroy();
  else first.socket.destroy();
  assert.equal((await first.done).timedOut, false, 'the vanished client socket closed');
  // A fixed window lets the disconnect land before judging.
  await realSleep(300);
  assert.equal(child.exitCode, null, 'server did not crash on the aborted request');

  const second = await stageInFlight(
    t, port, state,
    'GET /api/stream?id=BBBBBBBBBBB HTTP/1.1\r\nHost: x\r\n' +
      'Content-Length: 3\r\n\r\nabc',
    'the closing handler CONNECT to start'
  );
  second.socket.write(
    'GET /api/stream?id=CCCCCCCCCCC HTTP/1.1\r\nHost: x\r\n' +
      'Content-Length: 5\r\n\r\nab'
  );
  // No wire signal marks the follower's discard; a fixed
  // window lets it arrive and be discarded before the reset.
  await realSleep(300);
  if (second.socket.resetAndDestroy) second.socket.resetAndDestroy();
  else second.socket.destroy();
  assert.equal((await second.done).timedOut, false, 'the follower socket closed');
  await realSleep(300);
  assert.equal(child.exitCode, null, 'server did not crash on the discarded follower');
  const after = await request(port, 'GET', '/nope');
  assert.equal(after.status, 404, 'server keeps serving after the disconnects');
  await stopChild(child, 'shutdown after a declared-body disconnect is clean');
});

test('a handler request pipelined behind a raw answer still shuts down cleanly', { skip: noSigterm }, async (t) => {
  // The raw CONNECT answer is a closing response: the
  // handler request pipelined behind it is never answered,
  // the connection closes after the raw answer, and
  // SIGTERM then exits cleanly at once instead of waiting
  // out the shutdown grace on a miscounted socket. The
  // raw answer's release runs on both its finish and its
  // close (server.js trackInFlight); counting it twice
  // must not leave the socket counted past its close.
  const { url } = await refusingProxy(t);
  const { child, port } = await spawnServer(t, url);
  const { socket, done } = openRawSocket(t, port);
  socket.write(
    connectRequest +
      'GET /api/stream?id=AAAAAAAAAAA HTTP/1.1\r\nHost: x\r\n\r\n'
  );
  const { data, timedOut } = await done;
  assert.equal(timedOut, false, 'server closed after the raw answer, not timed out');
  assert.deepEqual(data.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 405']);
  assert.ok(data.endsWith('{"error":"method not allowed","code":"method_not_allowed"}'));
  const { code, signal, at, started } = await stopChild(
    child, 'shutdown after a raw answer with a pipelined follower is clean'
  );
  assert.equal(signal, null, 'process exited on its own, not by a signal');
  assert.equal(code, 0);
  assert.ok(at - started < 4_000, `clean exit was prompt: ${at - started}ms`);
});

test('a second shutdown signal forces a deferred raw answer out non-zero', { skip: noSigterm }, async (t) => {
  // The first signal waits with the handler and the
  // deferred CONNECT both unfinished; the second destroys
  // the socket with both answers unsent and exits
  // non-zero, never reporting the cut-off work as a clean
  // shutdown.
  const { child, port, state } = await spawnStallingServer(t);
  state.delayMs = 5_000;
  const { socket, done } = await stageInFlight(
    t, port, state,
    'GET /api/stream?id=AAAAAAAAAAA HTTP/1.1\r\nHost: x\r\n\r\n',
    'the API request CONNECT to start'
  );
  socket.write(connectRequest);
  // No wire signal marks the deferred answer's
  // registration: if the CONNECT is still unparsed when
  // the signals land, the handler alone holds shutdown
  // open and the asserts below pass without the
  // deferred answer ever being counted.
  await realSleep(1_000);
  const exited = exitOf(child);
  child.kill('SIGTERM');
  await realSleep(200);
  assert.equal(child.exitCode, null, 'first signal waits for the in-flight and deferred answers');
  const secondAt = Date.now();
  child.kill('SIGINT');
  const { code, signal, at } = await awaitExit(exited);
  assert.equal(signal, null, 'exited on its own, not by a signal');
  assert.equal(code, 1, 'forced exit is non-zero, work was cut off');
  assert.ok(at - secondAt < 4_000, `second signal forced exit promptly: ${at - secondAt}ms`);
  const { data, timedOut } = await done;
  assert.equal(timedOut, false, 'the forced shutdown closed the socket');
  assert.equal(data, '', 'neither the handler nor the deferred raw answer was sent');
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
    await realSleep(200);
    assert.equal(child.exitCode, null, `${first} alone does not cut the request off`);
    const secondAt = Date.now();
    child.kill(second);
    const { code, signal, at } = await awaitExit(exited);
    assert.equal(signal, null, `${second} after ${first}: exited on its own`);
    assert.equal(code, 1, `${second} after ${first}: forced exit is non-zero, work was cut off`);
    assert.ok(at - secondAt < 4_000, `${second} after ${first} forced exit promptly: ${at - secondAt}ms`);
    assert.equal(await response, 'cut off', 'the unfinished request is cut by the forced exit');
  }
});

test('parser-level answers: 417 for a foreign Expect, 431 past the pinned header cap, no Host judged like any request', async (t) => {
  const { url } = await refusingProxy(t);
  const { port } = await spawnServer(t, url);

  // Host is never judged: a request without one reaches the
  // handler like any other, so a valid id spends its upstream
  // round (refused by the stub proxy: 502) and answers in the
  // usual JSON shape with the usual headers, and a foreign
  // Expect gets the usual 417. Neither gets an empty answer
  // with none of those headers.
  const noHost = await rawExchange(
    port,
    'GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nConnection: close\r\n\r\n'
  );
  assert.equal(noHost.timedOut, false, 'no-Host answer completed, not timed out');
  assert.ok(noHost.data.startsWith('HTTP/1.1 502 '), 'no-Host valid id reached the handler');
  for (const header of ['Content-Type: application/json; charset=utf-8', 'Cache-Control: no-store',
    'X-Content-Type-Options: nosniff', 'X-Cache: MISS']) {
    assert.ok(noHost.data.includes(`\r\n${header}\r\n`));
  }
  assert.ok(/\r\nX-Response-Time: [\d.]+ms\r\n/.test(noHost.data));
  assert.ok(noHost.data.endsWith('{"error":"upstream request failed","code":"upstream_error"}'));

  const noHostExpect = await rawExchange(
    port,
    'GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nExpect: banana\r\n\r\n'
  );
  assert.equal(noHostExpect.timedOut, false, 'no-Host 417 completed, not timed out');
  assert.ok(noHostExpect.data.startsWith('HTTP/1.1 417 '));
  assert.ok(noHostExpect.data.includes('\r\nConnection: close\r\n'));
  assert.ok(noHostExpect.data.includes('\r\nCache-Control: no-store\r\n'));
  assert.ok(noHostExpect.data.endsWith('{"error":"expectation failed","code":"expectation_failed"}'));

  // The header bound is size alone: three thousand small
  // headers inside the size cap reach the handler (404 for
  // the unknown path), not a 431 by count.
  const manyHeaders = await rawExchange(
    port,
    'GET /nope HTTP/1.1\r\nHost: x\r\n' + 'a:b\r\n'.repeat(3_000) + '\r\n'
  );
  assert.equal(manyHeaders.timedOut, false, 'many-headers answer completed, not timed out');
  assert.ok(
    manyHeaders.data.startsWith('HTTP/1.1 404 '),
    'three thousand small headers inside the size cap reach the handler'
  );
  assert.ok(manyHeaders.data.endsWith('{"error":"not found","code":"not_found"}'));

  const huge = await rawExchange(
    port,
    `GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nX-Pad: ${'a'.repeat(20_000)}\r\n\r\n`
  );
  assert.equal(huge.timedOut, false, '431 answer completed, not timed out');
  assert.ok(huge.data.startsWith('HTTP/1.1 431 '));
  assert.ok(huge.data.endsWith('{"error":"request header fields too large","code":"headers_too_large"}'));

  // The counted-size boundary itself: the URL and each
  // header's name and value count (30 bytes here besides
  // the pad), so a counted 16,383 reaches the handler and
  // a counted 16,384 is a 431.
  for (const [pad, status] of [[16_353, 'HTTP/1.1 404 '], [16_354, 'HTTP/1.1 431 ']]) {
    const boundary = await rawExchange(
      port,
      `GET /nope HTTP/1.1\r\nHost: x\r\nX-Pad: ${'a'.repeat(pad)}\r\nConnection: close\r\n\r\n`
    );
    assert.equal(boundary.timedOut, false, `counted ${30 + pad} answer completed`);
    assert.ok(boundary.data.startsWith(status),
      `counted ${30 + pad} answers ${status.trim()}`);
  }
});

test('sixty malformed and oversized-header clientError answers complete under a 64-descriptor limit', { skip: noFdLimit }, async (t) => {
  // The exchanges here are plain clientError answers
  // only: a small malformed request (400) and a
  // 20,000-byte header (431), alternating. A raw answer
  // pauses reading, and for a plain clientError answer
  // ending the socket alone never observes the client's
  // FIN, so the socket would stay open server-side after
  // a normal client close; the send destroys it once
  // flushed (rawJsonAnswer). In these exchanges that
  // destroy is not observable on the wire -- the client
  // sees the same FIN either way -- so the leak is
  // pinned by exhaustion instead, and only by this: under
  // a 64-descriptor limit, well above the child's idle
  // descriptors and well below idle plus 60, all sixty
  // answers, each closed normally by the client, must
  // arrive and the probe afterwards must still answer
  // 404. One leaked socket per answer exhausts the limit
  // partway through. The SIGTERM at the end only ends
  // the child; it is not part of the leak pin.
  const { url } = await refusingProxy(t);
  const { child, port } = await spawnServer(t, url, 64);
  const exchange = (text) =>
    new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
      const chunks = [];
      let bytes = 0;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        socket.destroy();
      }, 4_000);
      socket.on('data', (c) => {
        if (pastResponseCap(bytes += c.length, socket, reject, timer)) return;
        chunks.push(c);
        // Answer complete: close normally, with a FIN. The
        // cumulative last non-whitespace character is this
        // chunk's, where it has one.
        if (c.toString().trimEnd().endsWith('}')) socket.end();
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        clearTimeout(timer);
        resolve({ data: Buffer.concat(chunks).toString(), timedOut });
      });
    });
  for (let i = 0; i < 60; i++) {
    const oversized = i % 2 === 1;
    const { data, timedOut } = await exchange(
      oversized
        ? `GET /api/stream?id=ABCDEFGHIJK HTTP/1.1\r\nHost: x\r\nX-Pad: ${'a'.repeat(20_000)}\r\n\r\n`
        : 'FOO /nope HTTP/1.1\r\nHost: x\r\n\r\n'
    );
    assert.equal(timedOut, false, `answer ${i} completed, not timed out`);
    assert.ok(
      data.startsWith(oversized ? 'HTTP/1.1 431 ' : 'HTTP/1.1 400 '),
      `answer ${i} arrived: ${data.split('\r\n')[0]}`
    );
    assert.ok(
      data.endsWith(
        oversized
          ? '{"error":"request header fields too large","code":"headers_too_large"}'
          : '{"error":"bad request","code":"bad_request"}'
      ),
      `answer ${i} body complete`
    );
  }
  const probe = await request(port, 'GET', '/nope');
  assert.equal(probe.status, 404, 'server still answers after 60 clientError answers');
  assert.equal(child.exitCode, null, 'server did not crash');

  await stopChild(child, 'shutdown afterwards is clean');
});

test('handler admission past 128 executions answers 503 closing and discards its follower', async (t) => {
  // 128 pipelined requests for one video stand inside the
  // handler sharing one gated round, taking every admission
  // slot. The next connection's first request is turned
  // away 503 with the connection closing, and the request
  // pipelined behind it is discarded unanswered instead of
  // queueing retained state behind the stalled round.
  const { port, state } = await spawnStallingServer(t);
  const releaseGate = holdProxyGate(t, state);
  const first = openRawSocket(t, port);
  first.socket.write(
    'GET /api/stream?id=AAAAAAAAAAA HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(128)
  );
  // No wire signal marks the 128th execution's admission;
  // the window lets the parser hand every pipelined request
  // to the handler while the round stays gated.
  await realSleep(500);
  const second = openRawSocket(t, port);
  second.socket.write(
    'GET /api/stream?id=BBBBBBBBBBB HTTP/1.1\r\nHost: x\r\n\r\n' +
    'GET /api/stream?id=CCCCCCCCCCC HTTP/1.1\r\nHost: x\r\n\r\n'
  );
  const turnedAway = await second.done;
  assert.equal(turnedAway.timedOut, false, 'the turned-away connection closed');
  assert.deepEqual(turnedAway.data.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 503'],
    'one 503 answer; the follower behind it is discarded');
  assert.ok(turnedAway.data.includes('\r\nConnection: close\r\n'));
  assert.ok(turnedAway.data.endsWith('{"error":"server busy","code":"server_busy"}'));
  releaseGate();
  const admitted = await first.done;
  assert.equal(admitted.timedOut, false, 'the admitted socket closed at its cap');
  assert.equal(admitted.data.split('HTTP/1.1 502').length - 1, 128,
    'every admitted execution answered from the one round');
  assert.equal(admitted.data.split('HTTP/1.1 503').length - 1, 0);
});

test('inbound connections past 512 are destroyed unanswered', async (t) => {
  const { url } = await refusingProxy(t);
  const { port } = await spawnServer(t, url);
  const sockets = [];
  t.after(() => sockets.forEach((socket) => socket.destroy()));
  let closed = 0;
  for (let i = 0; i < 513; i++) {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.once('close', () => closed++);
    sockets.push(socket);
  }
  await waitFor(() => closed >= 1, 'the excess connection to be destroyed');
  // A connection inside the cap still answers.
  const survivor = sockets.find((socket) => !socket.destroyed);
  assert.ok(survivor, 'a connection inside the cap stands');
  const answered = new Promise((resolve, reject) => {
    const chunks = [];
    const complete = makeResponseCheck();
    let bytes = 0;
    survivor.on('data', (chunk) => {
      if (pastResponseCap(bytes += chunk.length, survivor, reject)) return;
      chunks.push(chunk);
      if (complete(chunk, chunks, bytes)) {
        resolve(Buffer.concat(chunks).toString('latin1'));
      }
    });
  });
  survivor.write('GET /nope HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  const data = await raceTimeout(answered, 10_000, 'no-answer');
  assert.ok(data.startsWith('HTTP/1.1 404'), `survivor answered: ${data.split('\r\n')[0]}`);
});
