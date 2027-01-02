'use strict';
// The in-process boot of server.js, alone in its file: config is
// read from the environment once, at first require, so the test
// must set PORT/proxy before anything here loads server.js (or
// src/app.js / src/config.js), and the boot's process signal
// handlers must not be shared with another test. Keep this file
// to this one test. The helpers it imports load src/agent.js,
// and test-helpers/common.js loads src/config.js for
// testConfig with the names config reads saved and cleared,
// restoring the saved environment and any prior
// module-cache entry afterwards; neither helper loads
// src/app.js. So no config load here stays cached or
// consumes the environment the test sets for the boot.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const {
  request, freePort, waitFor, applyEnv, configEnvNames,
} = require('../test-helpers/common');
const { refusingProxy } = require('../test-helpers/agent');

test('server.js boots in-process: listening log, timeouts, post-listen error, unexpected close', async (t) => {
  // Boot once in-process to verify the real boot: the
  // listen log, the server timeouts, that a post-listen
  // error is logged without stopping serving, and that a
  // close nobody asked for exits non-zero instead of
  // leaving a zombie. The test points the boot warmup at
  // a stub proxy that refuses CONNECT, so it fails fast
  // and never touches the real network; it also owns the
  // process.env/console/signal-listener changes below,
  // restored after -- including on failure, so a broken
  // boot cannot leak a listening server or handlers into
  // the runner.
  const { proxy, state: proxyState, url } = await refusingProxy(t);

  // The operator variables this boot sets and restores:
  // every name config reads except https_proxy, which it
  // reads only to reject.
  const envKeys = configEnvNames.filter((name) => name !== 'https_proxy');
  const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
  const savedSignalListeners = new Map(
    ['SIGTERM', 'SIGINT'].map((signal) => [signal, process.listeners(signal)])
  );
  const logs = [];
  const originalLog = console.log;
  // The first attempt's port is claimed here, on every
  // interface as server.js binds, so that attempt fails to
  // listen and the retry below actually fires instead of
  // standing unexercised behind a boot that never collided:
  // only the retried attempt can produce the listening
  // server judged below, on a fresh port. A boot loop that
  // stopped retrying leaves bootExitCode set and fails.
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, r));
  t.after(() => blocker.close());
  const claimedPort = blocker.address().port;
  let port = claimedPort;
  for (const key of envKeys) delete process.env[key];
  process.env.HTTPS_PROXY = url;
  process.env.CACHE_TTL_MS = '';
  console.log = (...args) => logs.push(args.join(' '));
  let server = null;
  let bootClosed = false;
  try {
    // The first port is claimed above, and a probed retry port
    // is not reserved either: when the boot cannot listen on
    // it, server.js logs the failure and
    // calls process.exit(1), which would kill the test process
    // itself instead of failing this test. Swap exit out for the
    // boot wait only, record the attempt, and judge it below as
    // an ordinary assertion. That one failure — an exit whose
    // log says it failed to listen — is retried on a fresh port,
    // a bounded number of times, as spawnServer retries it for a
    // spawned boot; every other exit fails at once. A retry
    // re-requires server.js with only it and src/config.js
    // dropped from the module cache: config is the one module
    // that read the old port from the environment, and the other
    // src modules are factories the new wiring calls afresh, so
    // no state from the failed attempt is reused. The failed
    // attempt's signal handlers are removed and its server
    // handle closed while exit is still swapped out, so its
    // close handler cannot kill the runner afterwards.
    let bootExitCode = null;
    const bootErrors = [];
    for (let attempt = 1; ; attempt++) {
      process.env.PORT = String(port);
      bootExitCode = null;
      const listenersBefore = new Map(
        ['SIGTERM', 'SIGINT'].map((signal) => [signal, process.listeners(signal)])
      );
      const originalExit = process.exit;
      const originalError = console.error;
      process.exit = (code = 0) => {
        bootExitCode = code;
      };
      console.error = (...args) => bootErrors.push(args.join(' '));
      try {
        require('../server.js');
        await waitFor(
          () =>
            bootExitCode !== null ||
            logs.some((l) => l.includes(`listening on :${port}`)),
          'the listening log line'
        );
        if (bootExitCode === null) break;
        if (!bootErrors.some((l) => l.includes('failed to listen')) || attempt >= 3) {
          break;
        }
        for (const [signal, before] of listenersBefore) {
          for (const listener of process.listeners(signal)) {
            if (!before.includes(listener)) process.removeListener(signal, listener);
          }
        }
        for (const handle of process._getActiveHandles()) {
          if (handle instanceof http.Server && handle !== proxy) {
            handle.closeAllConnections();
            await new Promise((r) => handle.close(r));
          }
        }
        // Let the failed server's close handler land while exit
        // is still swapped out.
        await new Promise((r) => setImmediate(r));
        delete require.cache[require.resolve('../server.js')];
        delete require.cache[require.resolve('../src/config.js')];
        port = await freePort();
      } finally {
        process.exit = originalExit;
        console.error = originalError;
      }
    }
    assert.equal(
      bootExitCode,
      null,
      `boot must not exit (code ${bootExitCode}); logs: ${logs.join(' | ')}; ` +
        `errors: ${bootErrors.join(' | ')}`
    );
    assert.notEqual(port, claimedPort, 'the retry landed on a fresh port');
    assert.ok(
      bootErrors.some((l) => l.includes('failed to listen')),
      `the claimed first attempt failed to listen and was retried; errors: ${bootErrors.join(' | ')}`
    );
    // server.js exports nothing; find its http.Server among the
    // active handles so the test can close it afterwards.
    // Both session slots are warmed up once listening starts
    // (docs/architecture.md): the warmup fills reach the
    // refusing proxy once per slot, so two CONNECTs arrive.
    // (One get() fills every empty slot, so this pins that
    // warmup runs and both slots fill, not the loop count.)
    await waitFor(
      () => proxyState.connects >= 2,
      'both warmup session fetches to reach the proxy'
    );
    assert.equal(proxyState.connects, 2, 'one warmup fetch per session slot');
    assert.ok(
      logs.some((l) => l.includes(`youtube-stream-api listening on :${port}`)),
      `listen callback logged, got: ${logs.join(' | ')}`
    );
    server = process
      ._getActiveHandles()
      .find((h) => h instanceof http.Server && h !== proxy && h.listening);
    assert.ok(server, 'the in-process server is listening');
    assert.ok(
      ['::', '0.0.0.0'].includes(server.address().address),
      `listens on all interfaces, got ${server.address().address}`
    );
    for (const [key, value] of [
      ['connectionsCheckingInterval', 5_000], ['keepAliveTimeout', 75_000],
      ['keepAliveTimeoutBuffer', 1_000], ['headersTimeout', 80_000],
      ['requestTimeout', 90_000],
    ]) assert.equal(server[key], value, key);
    const notFound = await request(port, 'GET', '/nope');
    assert.equal(notFound.status, 404);
    // An error after listen is not a listen failure: it is logged
    // as a server error and the process keeps serving, instead
    // of exiting through the startup handler.
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      server.emit('error', new Error('boom\tafter-listen'));
    } finally {
      console.error = originalError;
    }
    assert.ok(
      errors.some((l) => l.includes('youtube-stream-api server error: boom\tafter-listen')),
      `post-listen error logged as a server error, got: ${errors.join(' | ')}`
    );
    assert.ok(!errors.some((l) => l.includes('failed to listen')), 'not reported as a listen failure');
    const stillServing = await request(port, 'GET', '/nope');
    assert.equal(stillServing.status, 404, 'still serving after the post-listen error');
    // A close nobody asked for is not a shutdown: it exits
    // non-zero. Swap exit out for the close, as for the boot,
    // and judge the attempt as an ordinary assertion.
    let closeExitCode = null;
    const closeErrors = [];
    const originalExitForClose = process.exit;
    const originalErrorForClose = console.error;
    process.exit = (code = 0) => {
      closeExitCode = code;
    };
    console.error = (...args) => closeErrors.push(args.join(' '));
    try {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    } finally {
      process.exit = originalExitForClose;
      console.error = originalErrorForClose;
    }
    assert.equal(closeExitCode, 1, 'unexpected close exits non-zero');
    assert.ok(
      closeErrors.some((l) => l.includes('server closed unexpectedly')),
      `unexpected close logged, got: ${closeErrors.join(' | ')}`
    );
    bootClosed = true; // closed above; the finally must not re-close it
  } finally {
    console.log = originalLog;
    // Restore only the keys this test set, deleting ones that
    // were absent: replacing process.env wholesale would drop
    // anything the runner set in between and break identity
    // for code holding the original object.
    applyEnv(savedEnv);
    for (const [signal, before] of savedSignalListeners) {
      for (const listener of process.listeners(signal)) {
        if (!before.includes(listener)) process.removeListener(signal, listener);
      }
    }
    // Close the booted server even when an assertion above
    // failed before it was captured: any other HTTP server
    // among the handles is the boot's, listening or not yet.
    const booted = bootClosed
      ? null
      : (server ??
        process
          ._getActiveHandles()
          .find((h) => h instanceof http.Server && h !== proxy));
    if (booted) {
      // Closing the boot's server here is the same unexpected
      // close judged above: keep its exit attempt from killing
      // the runner when an earlier assertion failed first.
      const originalExit = process.exit;
      process.exit = () => {};
      try {
        booted.closeAllConnections();
        await new Promise((r) => booted.close(r));
      } finally {
        process.exit = originalExit;
      }
    }
  }
});
