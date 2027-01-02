'use strict';
// The shared harness's own contract: waitFor's polling
// rules, raceTimeout, its real-timer capture under mocked
// timers, withEnv, withConsoleError, withDateOffset and withFixedNow,
// assertChildExits, rejectsCode, hangOnAbort's already-aborted
// rejection, runSync's listed environment and
// bound, collectTail's kept tail and chunk judgment,
// testConfig's load under a hostile ambient
// environment, loadConfig's environment and cache
// restoration on success and on throw, sessionOf's spelling, sessionStub's
// currency, and okData's client-name refusal,
// makeService's cooldown default, countedConnection's
// live count, queuedProvider's exhaustion sentinel and
// request's error handling, judged directly so a helper change cannot
// silently weaken every test built on it.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const {
  waitFor,
  flush,
  raceTimeout,
  hangOnAbort,
  request,
  listen,
  trackSockets,
  withEnv,
  withConsoleError,
  withDateOffset,
  withFixedNow,
  runSync,
  collectTail,
  assertChildExits,
  rejectsCode,
  rejectsCodeMessage,
  rejectsCodeMessageIncludes,
  testConfig,
  loadConfig,
} = require('../test-helpers/common');
const {
  sessionOf, sessionStub, countedSession, okData, refused, makeService,
} = require('../test-helpers/service');
const { countedConnection } = require('../test-helpers/agent');
const { serviceResult, stubRes } = require('../test-helpers/app');
const { queuedProvider } = require('../test-helpers/session');

test('waitFor polls until the condition holds, sync or async', async () => {
  let polls = 0;
  await waitFor(() => ++polls >= 3, 'the third poll');
  assert.equal(polls, 3);
  let asyncPolls = 0;
  await waitFor(async () => ++asyncPolls >= 2, 'the second async poll');
  assert.equal(asyncPolls, 2);
});

test('stubRes closes once, however often destroy follows', () => {
  // A real response emits 'close' once: a second destroy,
  // or a destroy after end(), must not emit it again, or
  // a handler reading close as a disconnect would be
  // judged on an order no real response produces. Every
  // destroy call still counts.
  const destroyed = stubRes();
  let closes = 0;
  destroyed.on('close', () => closes++);
  destroyed.destroy();
  destroyed.destroy();
  assert.equal(closes, 1);
  assert.equal(destroyed.destroyCalls, 2);
  const ended = stubRes();
  const order = [];
  ended.on('finish', () => order.push('finish'));
  ended.on('close', () => order.push('close'));
  ended.end('body');
  ended.destroy();
  assert.deepEqual(order, ['finish', 'close']);
  assert.equal(ended.destroyCalls, 1);
});

test('serviceResult mints a new round sequence per call', () => {
  assert.ok(serviceResult().roundSeq < serviceResult().roundSeq);
  assert.equal(serviceResult({ roundSeq: 7 }).roundSeq, 7);
});

test('waitFor fails at once when the condition throws, and names the wait on timeout', async () => {
  // A throwing condition is a broken poll, not a not-yet: the
  // error surfaces immediately instead of being retried away.
  const failure = new Error('poll broke');
  let polls = 0;
  await assert.rejects(
    waitFor(() => {
      polls++;
      throw failure;
    }, 'never reached'),
    (e) => e === failure
  );
  assert.equal(polls, 1, 'no retrying a throwing condition');
  await assert.rejects(
    waitFor(() => false, 'the thing that never happens', 60),
    /timed out waiting for the thing that never happens/
  );
});

test('raceTimeout answers the fallback only when the promise is late', async () => {
  assert.equal(await raceTimeout(Promise.resolve('done'), 1_000, 'late'), 'done');
  // A promise that never settles is late by construction, so
  // the fallback does not depend on two timers racing.
  const never = new Promise(() => {});
  assert.equal(await raceTimeout(never, 30, 'late'), 'late');
  assert.equal(await raceTimeout(never, 30, () => 'made'), 'made');
});

test('hangOnAbort rejects at once on an already-aborted signal', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(hangOnAbort(controller.signal), { name: 'AbortError' });
});

test('request resolves a whole response and rejects on a cut one', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/flood') {
      res.on('error', () => {});
      res.end(Buffer.alloc(16 * 1_024 * 1_024 + 1, 'x'));
      return;
    }
    if (req.url === '/cut') {
      res.writeHead(200, { 'Content-Length': '100' });
      res.write('partial');
      res.socket.destroy();
      return;
    }
    res.end('whole');
  });
  trackSockets(t, server);
  await listen(server);
  const port = server.address().port;
  const ok = await request(port, 'GET', '/');
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'whole');
  // A response cut mid-body rejects with the socket reset, not the timeout.
  await rejectsCode(request(port, 'GET', '/cut'), 'ECONNRESET');
  // Past the 16MiB body cap the request fails.
  await assert.rejects(request(port, 'GET', '/flood'), /16MiB limit/);
});

test('raceTimeout rejects when the fallback callback throws', async () => {
  const failure = new Error('fallback broke');
  await assert.rejects(
    raceTimeout(new Promise(() => {}), 20, () => { throw failure; }),
    (e) => e === failure
  );
});

test('waitFor, flush and raceTimeout run on real timers under mocked timers', async (t) => {
  // The harness captured its clock and timers before any
  // test could mock them, so freezing Date.now and both
  // timer spellings at once must not stall its own waits.
  // Each wait is bounded by a real timer captured here,
  // before the mock, so a regression to a mocked spelling
  // fails at the bound instead of hanging the test. The
  // bound is five seconds, wide enough that load alone
  // cannot trip it (the waits themselves take tens of
  // milliseconds); the cost is only that a real regression
  // takes that long per stalled wait to report, since the
  // bound timer is cleared as soon as a wait settles.
  const realSetTimeout = setTimeout;
  const realClearTimeout = clearTimeout;
  const realNow = Date.now();
  const bounded = (promise) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((r) => { timer = realSetTimeout(() => r('still-pending'), 5_000); }),
    ]).finally(() => realClearTimeout(timer));
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate', 'Date'] });
  try {
    let stop = false;
    const waited = await bounded(
      waitFor(() => stop, 'the thing that never happens', 60)
        .then(() => 'resolved', () => 'timed-out')
    );
    stop = true; // end the poll loop even if the bound fired first
    assert.equal(waited, 'timed-out');
    // The deadline is also computed on the captured clock,
    // not only judged on it: with the mocked clock ticked
    // a minute ahead of the real one (it starts at the
    // epoch, so the tick spans the real now plus that
    // minute), a deadline computed from the mocked
    // spelling would sit a minute out and this wait would
    // outlast its bound instead of timing out at 60ms.
    // (The wait above pins the judging side: there the
    // mocked clock stands frozen, so a mocked judgment
    // would never reach a real deadline.)
    t.mock.timers.tick(realNow + 60_000);
    stop = false;
    const waitedAgain = await bounded(
      waitFor(() => stop, 'the thing that never happens', 60)
        .then(() => 'resolved', () => 'timed-out')
    );
    stop = true;
    assert.equal(waitedAgain, 'timed-out');
    assert.equal(await bounded(flush().then(() => 'flushed')), 'flushed');
    assert.equal(await bounded(raceTimeout(new Promise(() => {}), 30, 'late')), 'late');
  } finally {
    t.mock.timers.reset();
  }
});

test('flush is exactly one setImmediate round', async () => {
  // Judged from a timers-phase callback, where the order
  // is fixed: immediates scheduled there run in the same
  // iteration's check phase, a setTimeout(0) in the next
  // iteration's timers phase. The competing timeout is
  // scheduled first, so a flush spelled setTimeout(0)
  // would land behind it; an immediate scheduled before
  // flush lands ahead of it, so a flush of no rounds (a
  // bare microtask) would jump that queue; the second
  // immediate is scheduled after flush, so a flush of two
  // rounds would land behind that. One round lands
  // between the two immediates.
  const order = await new Promise((resolve) => {
    const seen = [];
    setTimeout(() => {
      setTimeout(() => {
        seen.push('timeout');
        resolve(seen);
      }, 0);
      setImmediate(() => seen.push('before'));
      flush().then(() => seen.push('flush'));
      setImmediate(() => seen.push('immediate'));
    }, 0);
  });
  assert.deepEqual(order, ['before', 'flush', 'immediate', 'timeout']);
});

test('raceTimeout clears its real timer under mocked timers, letting the process exit', () => {
  // Clearing through the mocked spelling would leave the
  // real timer armed: the race still answers at once, but
  // the process stays alive for the timer's whole span.
  // That residue is only observable from outside, so a
  // child races an already-settled promise against a span
  // far past the child run's ten-second bound and must
  // then exit on its own (assertChildExits).
  assertChildExits([
    "const { mock } = require('node:test');",
    "const { raceTimeout } = require('./test-helpers/common');",
    "mock.timers.enable({ apis: ['setTimeout', 'setImmediate', 'Date'] });",
    "raceTimeout(Promise.resolve('done'), 30_000, 'late')",
    '  .then((value) => console.log(value));',
  ].join('\n'), 'done');
});

test('assertChildExits refuses a wrong answer and a non-zero exit', () => {
  // Each child breaks one assertion alone -- wrong stdout
  // with a clean exit, right stdout with exit 3 -- so
  // dropping either assertion lets one through silently.
  assert.throws(() => assertChildExits("console.log('other')", 'expected'));
  assert.throws(() => assertChildExits("console.log('expected'); process.exit(3)", 'expected'));
});

test('rejectsCode refuses a wrong code and a resolution', async () => {
  await rejectsCode(async () => { throw { code: 403 }; }, 403);
  await assert.rejects(rejectsCode(async () => { throw { code: 404 }; }, 403));
  await assert.rejects(rejectsCode(async () => {}, 403));
  const boom = async () => { throw { code: 403, message: 'no entry' }; };
  await rejectsCodeMessage(boom, 403, 'no entry');
  await assert.rejects(rejectsCodeMessage(boom, 403, 'other'));
  await rejectsCodeMessageIncludes(boom, 403, 'entry');
  await assert.rejects(rejectsCodeMessageIncludes(boom, 404, 'entry'));
  await assert.rejects(rejectsCodeMessageIncludes(boom, 403, 'other'));
});

test('withEnv sets, deletes and restores, even on throw', async () => {
  process.env.HELPERS_TEST_KEPT = 'before';
  try {
    await withEnv({ HELPERS_TEST_KEPT: undefined, HELPERS_TEST_NEW: 'inside' }, async () => {
      assert.equal(process.env.HELPERS_TEST_KEPT, undefined);
      assert.equal(process.env.HELPERS_TEST_NEW, 'inside');
      throw new Error('inside broke');
    }).catch((err) => assert.equal(err.message, 'inside broke'));
    assert.equal(process.env.HELPERS_TEST_KEPT, 'before');
    assert.equal(process.env.HELPERS_TEST_NEW, undefined);
  } finally {
    delete process.env.HELPERS_TEST_KEPT;
  }
});

test('withConsoleError captures, answers, and restores even on throw', async () => {
  const realError = console.error;
  const logged = [];
  const answer = await withConsoleError(logged, async () => {
    console.error('captured');
    return 'done';
  });
  assert.equal(answer, 'done');
  assert.deepEqual(logged, ['captured']);
  assert.equal(console.error, realError, 'the real console.error is restored');
  await assert.rejects(
    withConsoleError(logged, async () => { throw new Error('inside broke'); }),
    /inside broke/
  );
  assert.equal(console.error, realError, 'restored even on throw');
});

test('withDateOffset offsets both clocks, answers, and restores even on throw', async () => {
  const before = Date.now();
  const realPerformanceNow = performance.now;
  const inside = await withDateOffset(3_600_000, async (setOffset) => {
    const first = Date.now();
    // performance.now reads the same offset wall time
    // (its timeOrigin added back), so the monotonic clock
    // src/clock.js reads moves with Date.now.
    assert.ok(
      Math.abs(performance.now() + performance.timeOrigin - Date.now()) < 1_000,
      'performance.now carries the offset too'
    );
    setOffset(7_200_000);
    assert.ok(Date.now() >= first + 3_600_000, 'the setter moves the offset');
    assert.ok(
      Math.abs(performance.now() + performance.timeOrigin - Date.now()) < 1_000,
      'the setter moves performance.now with Date.now'
    );
    return Date.now();
  });
  assert.ok(inside >= before + 7_200_000, 'the offset applies inside');
  assert.ok(Math.abs(Date.now() - before) < 60_000, 'the real clock is restored');
  assert.equal(performance.now, realPerformanceNow,
    'the real performance.now is restored');
  await assert.rejects(
    withDateOffset(3_600_000, async () => { throw new Error('inside broke'); }),
    /inside broke/
  );
  assert.ok(Math.abs(Date.now() - before) < 60_000, 'restored even on throw');
  assert.equal(performance.now, realPerformanceNow,
    'performance.now restored even on throw');
});

test('withFixedNow pins both clocks, moves by setNow, and restores even on throw', async () => {
  const before = Date.now();
  const realPerformanceNow = performance.now;
  await withFixedNow(1_000_000, async (setNow) => {
    assert.equal(Date.now(), 1_000_000);
    assert.equal(performance.now(), 1_000_000 - performance.timeOrigin,
      'performance.now is pinned to the same moment');
    setNow(1_001_000);
    assert.equal(Date.now(), 1_001_000);
    assert.equal(performance.now(), 1_001_000 - performance.timeOrigin,
      'setNow moves performance.now with Date.now');
  });
  assert.ok(Math.abs(Date.now() - before) < 60_000, 'the real clock is restored');
  assert.equal(performance.now, realPerformanceNow,
    'the real performance.now is restored');
  await assert.rejects(
    withFixedNow(1_000_000, async () => { throw new Error('inside broke'); }),
    /inside broke/
  );
  assert.ok(Math.abs(Date.now() - before) < 60_000, 'restored even on throw');
  assert.equal(performance.now, realPerformanceNow,
    'performance.now restored even on throw');
});

test('testConfig loads under a hostile ambient environment and restores it', () => {
  // An invalid PORT or CACHE_TTL_MS, and a lowercase-only
  // https_proxy, each fail src/config at load; the harness
  // load clears them, so a child carrying all three still
  // loads, answering the same values as this process's
  // testConfig, with its environment restored afterwards.
  // Pinning the values themselves is config.test.js's job;
  // the comparison here only shows the hostile environment
  // moved none of them. The lowercase-only spelling
  // cannot be stated where names fold case (Windows).
  const envOverrides = { PORT: 'invalid', CACHE_TTL_MS: 'invalid' };
  if (process.platform !== 'win32') {
    envOverrides.https_proxy = 'http://lower.example:3128';
    envOverrides.HTTPS_PROXY = undefined;
  }
  const script = [
    "const { testConfig } = require('./test-helpers/common');",
    'console.log(JSON.stringify({ testConfig, port: process.env.PORT,',
    '  cacheTtlMs: process.env.CACHE_TTL_MS,',
    '  httpsProxy: process.env.https_proxy ?? null }));',
  ].join('\n');
  const result = runSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    envOverrides,
  });
  assert.equal(result.status, 0, result.stderr);
  const loaded = JSON.parse(result.stdout);
  assert.deepEqual(loaded.testConfig, testConfig);
  assert.equal(loaded.port, 'invalid', 'ambient PORT restored after the load');
  assert.equal(loaded.cacheTtlMs, 'invalid', 'ambient CACHE_TTL_MS restored');
  assert.equal(loaded.httpsProxy, envOverrides.https_proxy ?? null);
});

test('loadConfig restores the environment and cache entry, throw included', () => {
  // The shared loader clears every name config reads and
  // applies the stated entries; whatever it cleared or
  // stated -- a name config does not read included -- and
  // any prior module-cache entry stand restored after,
  // on a startup error as on success.
  const configPath = require.resolve('../src/config');
  const savedPort = process.env.PORT;
  const savedExtra = process.env.HELPERS_TEST_EXTRA;
  const savedCache = require.cache[configPath];
  const sentinel = { exports: { sentinel: true } };
  process.env.PORT = '18081';
  process.env.HELPERS_TEST_EXTRA = 'before';
  require.cache[configPath] = sentinel;
  try {
    assert.throws(
      () => loadConfig({ PORT: 'bad', HELPERS_TEST_EXTRA: 'stated' }),
      /PORT must be an integer/);
    assert.equal(process.env.PORT, '18081', 'cleared name restored on throw');
    assert.equal(process.env.HELPERS_TEST_EXTRA, 'before',
      'stated name config does not read restored on throw');
    assert.equal(require.cache[configPath], sentinel,
      'prior cache entry restored on throw');
    const loaded = loadConfig({ PORT: '18082', HELPERS_TEST_EXTRA: 'stated' });
    assert.equal(loaded.port, 18082);
    assert.equal(process.env.PORT, '18081', 'cleared name restored on success');
    assert.equal(process.env.HELPERS_TEST_EXTRA, 'before',
      'stated name config does not read restored on success');
    assert.equal(require.cache[configPath], sentinel,
      'prior cache entry restored on success');
    // Absent before stays absent after, success and throw
    // alike: the fresh cache entry is dropped, not left.
    delete process.env.PORT;
    delete process.env.HELPERS_TEST_EXTRA;
    delete require.cache[configPath];
    loadConfig({ PORT: '18083', HELPERS_TEST_EXTRA: 'stated' });
    assert.equal(process.env.PORT, undefined, 'absent name absent after success');
    assert.equal(process.env.HELPERS_TEST_EXTRA, undefined,
      'absent stated name absent after success');
    assert.equal(require.cache[configPath], undefined,
      'no cache entry left after success');
    assert.throws(
      () => loadConfig({ PORT: 'bad', HELPERS_TEST_EXTRA: 'stated' }),
      /PORT must be an integer/);
    assert.equal(process.env.PORT, undefined, 'absent name absent after throw');
    assert.equal(process.env.HELPERS_TEST_EXTRA, undefined,
      'absent stated name absent after throw');
    assert.equal(require.cache[configPath], undefined,
      'no cache entry left after throw');
  } finally {
    if (savedPort === undefined) delete process.env.PORT;
    else process.env.PORT = savedPort;
    if (savedExtra === undefined) delete process.env.HELPERS_TEST_EXTRA;
    else process.env.HELPERS_TEST_EXTRA = savedExtra;
    if (savedCache === undefined) delete require.cache[configPath];
    else require.cache[configPath] = savedCache;
  }
});

test('runSync neither inherits the ambient environment nor runs unbounded', async () => {
  // A mark in the parent environment must not reach the
  // child (an inherited NODE_OPTIONS would silently move
  // the behavior under test), and a child that would run
  // for five seconds is cut at the stated bound instead.
  await withEnv({ HELPERS_TEST_MARK: 'leaked' }, async () => {
    const marked = runSync(process.execPath, [
      '-e', "console.log(process.env.HELPERS_TEST_MARK ?? 'absent')",
    ]);
    assert.equal(marked.stdout.trim(), 'absent', marked.stderr);
  });
  const hung = runSync(process.execPath, ['-e', 'setTimeout(() => {}, 5_000)'], {
    timeoutMs: 50,
  });
  assert.equal(hung.error?.code, 'ETIMEDOUT');
  // Output past spawnSync's 1MiB default bound stands: the
  // stated bound is the harness's own, so a verbose
  // diagnostic is read whole instead of the child being
  // killed for printing it.
  const verbose = runSync(process.execPath, [
    '-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024))",
  ]);
  assert.equal(verbose.status, 0, verbose.stderr);
  assert.equal(verbose.stdout.length, 2 * 1024 * 1024);
});

test('sessionStub get serves the current session after a refresh', async () => {
  const session = sessionStub();
  const first = await session.get();
  assert.deepEqual(first, { visitorId: 'v1', generation: 1 });
  const refreshed = await session.refresh(first);
  assert.deepEqual(refreshed, { visitorId: 'v2', generation: 2 });
  assert.deepEqual(await session.get(), refreshed, 'get must not keep serving v1');
  assert.equal(await session.refresh(first), refreshed,
    'refreshing an already-replaced session returns the replacement, minting nothing');
  const stuck = sessionStub({ refreshVisitorId: () => null });
  const before = await stuck.get();
  assert.equal(await stuck.refresh(before), before);
  assert.equal(await stuck.get(), before, 'a refresh that landed nowhere changes nothing');
  // A bogus refresh id fails at the stub, not downstream.
  const bogus = sessionStub({ refreshVisitorId: () => 'visitor-x' });
  await assert.rejects(bogus.refresh(await bogus.get()), /test visitor id must be/);
});

test('okData refuses a typo client name instead of answering as VISIONOS', () => {
  assert.throws(() => okData('VISONOS'), /unknown test client name/);
  assert.doesNotThrow(() => okData('VISIONOS'));
});

test('sessionOf refuses a suffixed id', () => {
  assert.throws(() => sessionOf('v1x'), /test visitor id must be/);
});

test('makeService defaults to no refusal cooldown', async () => {
  // No refusalCooldownMs stated: a second all-refused round
  // still runs its session-replacement retry loop, where a
  // 60s default would suppress it inside the window.
  const { refreshes, session } = countedSession();
  const svc = makeService(async () => refused(), { session });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const afterFirst = refreshes.foreground;
  assert.ok(afterFirst > 0, 'the first round retried');
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  assert.ok(refreshes.foreground > afterFirst, 'the second round retried too: no cooldown');
});

test('countedConnection counts live, resolves the first callback, destroys late sockets', async () => {
  let callback;
  const agent = {
    createConnection: (options, cb) => {
      assert.deepEqual(options, { host: 'www.youtube.com', port: 443 });
      callback = cb;
    },
  };
  const conn = countedConnection(agent);
  assert.equal(conn.state.callbacks, 0);
  const firstSocket = { destroy: () => assert.fail('first socket destroyed') };
  callback(null, firstSocket);
  assert.equal(conn.state.callbacks, 1);
  assert.deepEqual(await conn.done, { e: null, s: firstSocket });
  let lateDestroys = 0;
  const late = new Error('late');
  callback(late, { destroy: () => lateDestroys++ });
  assert.equal(conn.state.callbacks, 2);
  assert.equal(conn.state.e, late);
  assert.equal(lateDestroys, 1);
  assert.deepEqual(await conn.done, { e: null, s: firstSocket });
});

test('queuedProvider answers a sentinel past the end, not a failure', async () => {
  const { provider, queue } = queuedProvider([]);
  assert.equal((await provider.get()).visitorId, 'queue-exhausted');
  assert.equal(queue.length, 0);
});

test('collectTail keeps the last 64KiB, states the total, and judges its needle per chunk', async () => {
  const { PassThrough } = require('node:stream');
  const stream = new PassThrough();
  const collected = collectTail(stream, 'failed to listen');
  // Under the cap the text stands whole, with no total
  // stated, and the needle has not been seen.
  stream.write('HEADMARK');
  assert.equal(collected.text(), 'HEADMARK');
  assert.equal(collected.sawNeedle(), false);
  // A needle split across chunks still counts, and a
  // flood past the cap keeps only the tail -- the head
  // and the needle line itself fall off -- with the full
  // length stated after it.
  stream.write('failed to lis');
  stream.write('ten\n');
  assert.equal(collected.sawNeedle(), true);
  const flood = 'x'.repeat(70_000);
  stream.write(flood);
  stream.write('TAILMARK');
  const total = 'HEADMARK'.length + 'failed to listen\n'.length +
    flood.length + 'TAILMARK'.length;
  assert.equal(
    collected.text(),
    `${'x'.repeat(65_536 - 'TAILMARK'.length)}TAILMARK [${total} chars total]`
  );
  assert.ok(!collected.text().includes('HEADMARK'));
  // A cut splitting a surrogate pair drops the orphaned half.
  const pair = new PassThrough();
  const pairTail = collectTail(pair);
  pair.write('\u{1f600}' + 'x'.repeat(65_535));
  assert.equal(pairTail.text(), `${'x'.repeat(65_535)} [65537 chars total]`);
  pair.end();
  // stop() detaches the drain: later text is not kept.
  collected.stop();
  stream.write('AFTERSTOP');
  assert.ok(!collected.text().includes('AFTERSTOP'));
  stream.end();
});
