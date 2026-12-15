'use strict';
// Wiring test: server.js boots, listens on PORT, and routes through
// the real handler. Only paths that never reach upstream are probed,
// so the test needs no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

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

test('server.js boots and serves the handler', async (t) => {
  const port = 18765;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), HTTPS_PROXY: '', POT_PROVIDER_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start in time')), 10_000);
    child.stdout.on('data', (d) => {
      if (String(d).includes('listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early: ${code}`));
    });
  });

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
  process.env.PORT = '18767';
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  process.env.POT_PROVIDER_URL = '';
  console.log = (...args) => logs.push(args.join(' '));
  let server = null;
  try {
    require('../server.js');
    // server.js exports nothing; find its http.Server among the
    // active handles so the test can close it afterwards.
    const deadline = Date.now() + 3_000;
    while (!logs.some((l) => l.includes('listening on :18767')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(
      logs.some((l) => l.includes('youtube-stream-api listening on :18767')),
      `listen callback logged, got: ${logs.join(' | ')}`
    );
    server = process
      ._getActiveHandles()
      .find((h) => h instanceof http.Server && h !== proxy && h.listening);
    assert.ok(server, 'the in-process server is listening');
    const notFound = await request(18767, 'GET', '/nope');
    assert.equal(notFound.status, 404);
  } finally {
    console.log = originalLog;
    process.env = savedEnv;
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  }
});
