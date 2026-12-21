'use strict';
// The in-process boot of server.js, alone in its file: config is
// read from the environment once, at first require, so the test
// must set PORT/proxy before anything here loads server.js (or
// src/app.js / src/config.js), and the boot's process signal
// handlers must not be shared with another test. Keep this file
// to this one test. The helpers it imports load src/agent.js
// and scripts/create-releases.js, neither of which reads the
// environment or loads src/config.js / src/app.js, so nothing
// here reads config before the test sets the environment.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { request, freePort, waitFor } = require('../test-helpers/common');
const { refusingProxy } = require('../test-helpers/agent');

test('server.js also boots in-process and logs its listening port', async (t) => {
  // Boot once in-process to verify the real boot: the listen
  // log, the server timeouts, and that a post-listen error is
  // logged without stopping serving. The test points the boot
  // warmup at a stub proxy that refuses CONNECT, so it fails
  // fast and never touches the real network; it also
  // owns the process.env/console/signal-listener changes below,
  // restored after -- including on failure, so a broken boot
  // cannot leak a listening server or handlers into the runner.
  const { proxy } = await refusingProxy(t);

  const envKeys = ['PORT', 'HTTPS_PROXY', 'CACHE_TTL_MS'];
  const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
  const savedSignalListeners = new Map(
    ['SIGTERM', 'SIGINT'].map((signal) => [signal, process.listeners(signal)])
  );
  const logs = [];
  const originalLog = console.log;
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  process.env.CACHE_TTL_MS = '';
  console.log = (...args) => logs.push(args.join(' '));
  let server = null;
  try {
    // The probed port is not reserved: if another process claims
    // it before the boot listens, server.js logs the failure and
    // calls process.exit(1), which would kill the test process
    // itself instead of failing this test. Swap exit out for the
    // boot wait only, record the attempt, and judge it below as
    // an ordinary assertion.
    let bootExitCode = null;
    const originalExit = process.exit;
    process.exit = (code = 0) => {
      bootExitCode = code;
    };
    try {
      require('../server.js');
      await waitFor(
        () =>
          bootExitCode !== null ||
          logs.some((l) => l.includes(`listening on :${port}`)),
        'the listening log line'
      );
    } finally {
      process.exit = originalExit;
    }
    assert.equal(
      bootExitCode,
      null,
      `boot must not exit (code ${bootExitCode}); logs: ${logs.join(' | ')}`
    );
    // server.js exports nothing; find its http.Server among the
    // active handles so the test can close it afterwards.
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
  } finally {
    console.log = originalLog;
    // Restore only the keys this test set, deleting ones that
    // were absent: replacing process.env wholesale would drop
    // anything the runner set in between and break identity
    // for code holding the original object.
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const [signal, before] of savedSignalListeners) {
      for (const listener of process.listeners(signal)) {
        if (!before.includes(listener)) process.removeListener(signal, listener);
      }
    }
    // Close the booted server even when an assertion above
    // failed before it was captured: any other HTTP server
    // among the handles is the boot's, listening or not yet.
    const booted =
      server ??
      process
        ._getActiveHandles()
        .find((h) => h instanceof http.Server && h !== proxy);
    if (booted) {
      booted.closeAllConnections?.();
      await new Promise((r) => booted.close(r));
    }
  }
});
