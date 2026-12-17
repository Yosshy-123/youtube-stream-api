'use strict';
// The in-process boot of server.js, alone in its file: config is
// read from the environment once, at first require, so the test
// must set PORT/proxy before anything here loads server.js (or
// src/app.js / src/config.js), and the boot's process signal
// handlers must not be shared with another test. Keep this file
// to this one test, top-level requires to Node builtins.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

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

// A currently-free loopback port from the OS, never a fixed
// one. Closing the probe releases it, so this avoids ports
// already held but does not reserve the port for the boot.
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

test('server.js also boots in-process and logs its listening port', async (t) => {
  // The spawned boots in server.test.js cannot contribute coverage
  // for the listen callback, so boot once in-process. The test
  // points the boot warmup at a stub proxy that refuses CONNECT,
  // so it fails fast and never touches the real network; it also
  // owns the process.env/console changes below, restored after.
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
  process.env.CACHE_TTL_MS = '';
  console.log = (...args) => logs.push(args.join(' '));
  let server = null;
  try {
    require('../server.js');
    // server.js exports nothing; find its http.Server among the
    // active handles so the test can close it afterwards.
    const deadline = Date.now() + 10_000;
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
