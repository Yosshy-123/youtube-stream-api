'use strict';
// Shared test helpers. This directory sits outside test/ on
// purpose: node --test executes every .js file under test/, so a
// helper placed there would run as an (empty) test file itself.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');
// Child processes get an explicitly listed environment, not
// the whole inherited one: the one builder, shared with the
// release script's subprocesses (scripts/child-env.js),
// copies only what a child needs to start (plus the locale
// git/gh messages are read in) and applies the overrides each
// spawn states. Nothing else (proxy variables, NODE_OPTIONS,
// ...) can leak in and move the behavior under test.
const { childEnv } = require('../scripts/child-env');

// The harness's own timers and clock are the real ones, captured
// before any test mocks them: a waitFor deadline, realSleep or
// flush below must still run while the code under test sees
// mocked timers or a mocked Date.now.
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const realSetImmediate = setImmediate;
const realDateNow = Date.now;
const realSleep = (ms) => new Promise((r) => realSetTimeout(r, ms));

// One setImmediate round: continuations already queued
// when it is called land before it resolves, and nothing
// scheduled for a later round is waited for. On the
// captured real setImmediate, so a test that mocks it
// cannot stall the flush it waits on.
const flush = () => new Promise((r) => realSetImmediate(r));

// The code lines of a source, full-line comments removed:
// a mention in one is not a read or wiring. Other comment
// and spelling forms are not tracked; the guards using
// this state that limit where they stand.
const codeOnly = (source) =>
  source.split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');

// Apply [key, value] entries to process.env, deleting a
// key whose value is undefined.
const applyEnv = (entries) => {
  for (const [key, value] of entries) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

// The environment names src/config.js reads, derived
// here once from its source in the process.env.NAME form
// used there, so every harness list that saves or clears
// the environment around a config load states this one
// list instead of restating the names. https_proxy is
// read only to reject it; it stands first, because where
// names fold case (Windows) it is HTTPS_PROXY itself.
// Any other process.env spelling there (a bracket read,
// say) would leak past this list, so it fails loud here
// instead of being read: full-line comments are removed
// first, as repo-config's codeOnly does, so a mention in
// one does not trip it.
const configEnvNames = (() => {
  const source = codeOnly(fs.readFileSync(
    path.join(__dirname, '..', 'src', 'config.js'), 'utf8'));
  const names = [];
  for (const match of source.matchAll(/\bprocess\.env\.([A-Za-z_]\w*)/g)) {
    names.push(match[1]);
  }
  const occurrences = [...source.matchAll(/\bprocess\.env\b/g)].length;
  if (occurrences !== names.length) {
    throw new Error(
      'src/config.js reads process.env outside the ' +
      'process.env.NAME form configEnvNames derives');
  }
  const unique = [...new Set(names)];
  return [
    ...unique.filter((name) => name === 'https_proxy'),
    ...unique.filter((name) => name !== 'https_proxy'),
  ];
})();

// Load src/config fresh under exactly the stated
// environment: every name config reads is cleared first
// (configEnvNames, https_proxy first for case-folding
// environments), then the stated entries are applied.
// Every name cleared or stated, and any prior
// module-cache entry, is restored afterwards, and the
// fresh entry dropped, so no later load inherits a
// test's environment.
const loadConfig = (env = {}) => {
  const configPath = require.resolve('../src/config');
  const savedEnv = [...new Set([...configEnvNames, ...Object.keys(env)])]
    .map((key) => [key, process.env[key]]);
  for (const [key] of savedEnv) delete process.env[key];
  applyEnv(Object.entries(env));
  const cachedModule = require.cache[configPath];
  delete require.cache[configPath];
  try {
    return require(configPath);
  } finally {
    delete require.cache[configPath];
    if (cachedModule) require.cache[configPath] = cachedModule;
    applyEnv(savedEnv);
  }
};

// The production wiring values the harness needs, taken
// from src/config itself so no copy can drift, loaded
// with the ambient environment cleared so it can neither
// move nor fail a test that only needs a bound.
const testConfig = (() => {
  const config = loadConfig();
  // Every config key except the proxy and API-key wiring:
  // derived from config's own keys, so a new wiring value
  // stands here without a second hand-written list.
  const { httpsProxy, apiKey, ...values } = config;
  return values;
})();

// Poll until the condition holds, instead of sleeping a fixed
// span and hoping it was long enough. The condition may be
// async (a poll that itself asks the thing under test); it is
// awaited each round. Contract: a condition that throws or
// rejects fails the wait at once with that error -- it is not
// retried -- so a polling condition must answer false, not
// throw, for the not-yet state it waits through. The deadline
// runs on the captured real clock, while the condition reads
// whatever Date.now the test installed. It is judged between
// polls, after a false answer; a condition that itself hangs
// is bounded only by the per-test timeout.
// The deadline defaults to ten seconds; a wait whose own
// mechanism runs near that bound (a CONNECT deadline, say)
// states a longer one, inside the per-test timeout, so load
// alone cannot fail it first. `what` names the awaited state
// for the timeout message.
const waitFor = async (cond, what, timeoutMs = 10_000) => {
  const deadline = realDateNow() + timeoutMs;
  while (!(await cond())) {
    if (realDateNow() > deadline) throw new Error(`timed out waiting for ${what}`);
    await realSleep(5);
  }
};

// Run fn with the clock offset by the given span, restoring
// the real clock afterwards even when fn throws. fn may
// move the offset between phases through the setter it is
// handed; real time still passes inside the run. Both
// readings move together: Date.now for the test's own
// assertions, and performance.now, which src/clock.js's
// internal monotonic clock reads, so the code under test
// sees the same offset time. The performance reading stays
// monotonic, offset from the real one, so a wall-clock step
// during the run does not jump the internal clock with it.
// Mocking Date.now alone is a wall-clock jump and moves no
// internal stamp.
const withDateOffset = async (offset, fn) => {
  const realNow = Date.now;
  const realPerformanceNow = performance.now;
  Date.now = () => realNow() + offset;
  performance.now = () => realPerformanceNow.call(performance) + offset;
  try {
    return await fn((value) => { offset = value; });
  } finally {
    Date.now = realNow;
    performance.now = realPerformanceNow;
  }
};

// Run fn on a clock the test sets outright (setNow), for
// shapes a date offset cannot pin: two stamps in one
// millisecond, an interval elapsed exactly. Both readings
// move together, as in withDateOffset above. The real
// clock is restored afterwards even when fn throws.
const withFixedNow = async (start, fn) => {
  const realNow = Date.now;
  const realPerformanceNow = performance.now;
  let now = start;
  Date.now = () => now;
  performance.now = () => now - performance.timeOrigin;
  try {
    return await fn((value) => { now = value; });
  } finally {
    Date.now = realNow;
    performance.now = realPerformanceNow;
  }
};

// Race a promise against a timeout, clearing the timer
// whichever side wins: an uncleared race timer keeps the test
// process alive for its whole span after the promise settled.
// The timeout value may be a function, called only if the
// timeout actually fires (a timestamped sentinel, say).
const raceTimeout = (promise, ms, timeoutValue) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = realSetTimeout(() => {
        // A throwing fallback rejects the race; letting it
        // escape the timer would hang the wait forever.
        try {
          resolve(typeof timeoutValue === 'function' ? timeoutValue() : timeoutValue);
        } catch (err) {
          reject(err);
        }
      }, ms);
    }),
  ]).finally(() => realClearTimeout(timer));
};

// Run fn with process.env entries set (or deleted, for an
// undefined value), restoring the saved entries afterwards
// even when fn throws.
const withEnv = async (overrides, fn) => {
  const saved = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
  applyEnv(Object.entries(overrides));
  try {
    return await fn();
  } finally {
    applyEnv(saved);
  }
};

// Run fn with console.error captured into logged (each
// call's first argument, as stated), restoring the
// real one afterwards even when fn throws. Answers
// fn's answer, so a test judges the captured lines
// inside the run or after it, through the array it
// stated.
const withConsoleError = async (logged, fn) => {
  const realError = console.error;
  console.error = (e) => logged.push(e);
  try {
    return await fn();
  } finally {
    console.error = realError;
  }
};

// One HTTP request to a spawned server. The time bound
// is a socket-inactivity timeout, not a total deadline:
// a server that keeps sending without finishing is not
// cut by it, while one that goes silent fails the
// request at the timeout instead of hanging the test
// until the runner's own timeout. The body is capped at
// 16MiB (a design choice, runSync's subprocess bound):
// past it the request is destroyed and fails.
const request = (port, method, urlPath, agent) =>
  // Resolving and rejecting are idempotent, so whichever
  // of the end, response-error and request-error paths
  // lands first settles the request and the rest change
  // nothing.
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, agent }, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on('data', (c) => {
        bytes += c.length;
        if (bytes > 16 * 1_024 * 1_024) {
          req.destroy(new Error(`response exceeded the 16MiB limit: ${method} ${urlPath}`));
          return;
        }
        chunks.push(c);
      });
      // Decoded whole, not chunk by chunk: a multi-byte
      // character split across chunks would garble if each
      // chunk were stringified on its own.
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      // A response cut mid-body rejects like a request error,
      // instead of hanging until the timeout below.
      res.on('error', reject);
    });
    req.setTimeout(10_000, () => {
      req.destroy(new Error(`request ${method} ${urlPath} timed out`));
    });
    req.on('error', reject);
    req.end();
  });

// Listen on an ephemeral loopback port, the stub-server
// spelling the tests use (server.test's port blocker
// binds every interface directly, as server.js does). A
// listen failure rejects instead of escaping as an
// unlistened error event.
const listen = (server) =>
  new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });

// No fixed ports: each boot asks the OS for a currently-free
// port, which avoids collisions with ports other processes
// already hold. The probe binds with no host named, exactly
// as server.js listens (every interface): a loopback-only
// probe can report a port free that an all-interfaces listen
// then cannot take (macOS and Windows judge the two binds
// differently).
// It is still not a reservation: the probe socket closes
// before the listener binds, so another process could claim
// the port in between; spawnServer and the in-process boot
// test retry that one failure on a fresh port.
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

// One synchronous child run, bounded and with a listed
// environment: env is childEnv(envOverrides) -- the listed
// keys plus the stated overrides, never the inherited
// environment whole -- so a hung or environment-sensitive
// run fails as itself. The time bound defaults to ten
// seconds; a run whose own work needs longer states it.
// The output bound is stated rather than left to
// spawnSync's 1MiB default, which a verbose failure
// diagnostic would cross and be killed for, masking the
// failure it was printing: 16MiB per stream, the release
// runner's own subprocess bound (a design choice).
const runSync = (command, args, { cwd, envOverrides, timeoutMs = 10_000 } = {}) =>
  spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: childEnv(envOverrides),
    timeout: timeoutMs,
    maxBuffer: 16 * 1_024 * 1_024,
  });

// Drain a child stream keeping only its last 64KiB of
// text (a design choice), with the full length stated
// after the kept tail once anything fell off, so the
// truncation is never silent: a child that floods its
// stdout or stderr cannot grow the test process without
// bound, and draining continues however much arrives,
// so the child never blocks on a full pipe either. The
// tail is where a failure's verdict sits. A needle, where
// stated, is judged chunk by chunk as the text arrives
// -- with the previous tail's end carried over, so a
// needle split across chunks still counts -- because
// the kept tail alone could have dropped the very line
// the judgment asks about. At most the kept tail carries
// over a chunk boundary, so a needle past 65,537 code
// units split across chunks can be missed: needles state
// a short verdict line, inside that bound. A cut splitting
// a surrogate pair drops the orphaned half. text()
// answers the kept tail for a failure message;
// sawNeedle() the chunk judgment; stop() detaches the
// drain where the caller bounded its watch to one phase,
// and presumes another drain stays attached or the stream
// is ending: with no drain left, a child writing past its
// pipe buffer blocks.
const collectTail = (stream, needle) => {
  stream.setEncoding('utf8');
  let tail = '';
  let total = 0;
  let needleSeen = false;
  const onData = (chunk) => {
    total += chunk.length;
    if (needle && !needleSeen) {
      needleSeen = (tail.slice(1 - needle.length) + chunk).includes(needle);
    }
    const combined = chunk.length >= 65_536 ? chunk : tail + chunk;
    tail = combined.slice(-65_536);
    if (
      tail.length < combined.length &&
      /^[\uDC00-\uDFFF]/.test(tail) &&
      /[\uD800-\uDBFF]/.test(combined[combined.length - tail.length - 1])
    ) {
      tail = tail.slice(1);
    }
  };
  stream.on('data', onData);
  return {
    text: () =>
      total > tail.length ? `${tail} [${total} chars total]` : tail,
    sawNeedle: () => needleSeen,
    stop: () => stream.removeListener('data', onData),
  };
};

// The code-only rejection judgment, stated once: the
// operation (thunk or promise, as the caller states it)
// rejects with exactly this error code.
const rejectsCode = (fn, code, message) =>
  assert.rejects(fn, { code }, message);

// The same judgment with the exact message, and with a
// message fragment, stated once each.
const rejectsCodeMessage = (fn, code, expected, message) =>
  assert.rejects(fn, { code, message: expected }, message);
const rejectsCodeMessageIncludes = (fn, code, fragment, message) =>
  assert.rejects(fn,
    (e) => e.code === code && e.message.includes(fragment), message);

// Run a child script (from the repository root, so its relative
// requires resolve as written) that must exit on its own,
// answering the stated stdout once trimmed: a leaked timer keeps it
// alive past runSync's bound, which kills it, so the status
// assertion reports the leak (at the cost of the full bound).
// The script states no process.exit -- that would mask it.
const assertChildExits = (script, expectedStdout) => {
  const result = runSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
  });
  assert.equal(result.status, 0,
    `child did not exit on its own (status ${result.status}, signal ${result.signal}): ${result.stderr}`);
  assert.equal(result.stdout.trim(), expectedStdout);
};

// A fresh temporary directory, removed with the test.
const tempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Track a stub server's sockets and tear both down with
// the test: every connection is held (its errors swallowed,
// as a stub socket's are) until it closes, and teardown
// destroys whatever is still open before closing the
// server, so a held-open stub cannot hang the test file.
// A CONNECT socket arrives through 'connection' like any
// other, so a proxy stub needs no tracking of its own.
const trackSockets = (t, server) => {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
};

// Hang until abort, rejecting with a foreign AbortError
// spelling -- not src's abortError, so a rename there
// cannot silently rename what these tests feed in. An
// already-aborted signal rejects at once, as a real fetch
// would, instead of hanging on a listener that never fires.
const hangOnAbort = (signal) =>
  new Promise((_, reject) => {
    const onAbort = () =>
      reject(Object.assign(new Error('client disconnected'), { name: 'AbortError' }));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });

// Count the live timers under a mocked clock: wrapping the
// mocked setTimeout/clearTimeout tracks each handle from
// arming to firing or clearing, so a test can judge a
// timer's ref/unref contract on the real handle.
// restore() unwraps.
const trackLiveTimers = () => {
  const liveTimers = new Set();
  const mockedSetTimeout = global.setTimeout;
  const mockedClearTimeout = global.clearTimeout;
  global.setTimeout = (callback, ms, ...args) => {
    const handle = mockedSetTimeout(
      (...firedArgs) => { liveTimers.delete(handle); callback(...firedArgs); },
      ms, ...args
    );
    liveTimers.add(handle);
    return handle;
  };
  global.clearTimeout = (handle) => { liveTimers.delete(handle); mockedClearTimeout(handle); };
  const restore = () => { global.setTimeout = mockedSetTimeout; global.clearTimeout = mockedClearTimeout; };
  return { liveTimers, restore };
};

// A stubbed HTTP response: a null body is held open until
// the test pushes or ends it. Its destroy(error) models an
// IncomingMessage's, not a plain Readable's: the error
// reaches an 'error' listener where one stands, and no
// listener is needed to keep the process alive where none
// does.
const stubHttpRes = (statusCode, body, headers = {}) => {
  const res = body === null ? new Readable({ read() {} })
    : Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(body)]);
  res.statusCode = statusCode;
  res.headers = headers;
  const destroy = res.destroy.bind(res);
  res.destroy = (error) => {
    if (res.destroyed) return res;
    destroy();
    if (error) {
      process.nextTick(() => {
        if (res.listenerCount('error')) res.emit('error', error);
      });
    }
    return res;
  };
  return res;
};

module.exports = {
  codeOnly,
  configEnvNames,
  loadConfig,
  testConfig,
  realSleep,
  flush,
  waitFor,
  withConsoleError,
  withDateOffset,
  withFixedNow,
  withEnv,
  applyEnv,
  raceTimeout,
  runSync,
  collectTail,
  assertChildExits,
  rejectsCode,
  rejectsCodeMessage,
  rejectsCodeMessageIncludes,
  tempDir,
  trackSockets,
  request,
  listen,
  freePort,
  hangOnAbort,
  trackLiveTimers,
  stubHttpRes,
};
