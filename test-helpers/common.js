'use strict';
// Shared test helpers. This directory sits outside test/ on
// purpose: node --test executes every .js file under test/, so a
// helper placed there would run as an (empty) test file itself.

const http = require('http');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Poll until the condition holds, instead of sleeping a fixed
// span and hoping it was long enough.
const waitFor = async (cond, what) => {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};

// Child processes get an explicitly listed environment, not the
// whole inherited one: only what Node needs to start, plus the
// overrides each spawn states. Nothing else (proxy variables,
// NODE_OPTIONS, ...) can leak in and move the behavior under test.
const childEnv = (overrides) => {
  const env = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'windir']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...overrides };
};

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

// No fixed ports: each boot asks the OS for a currently-free
// loopback port, which avoids collisions with ports other
// processes already hold. It is not a reservation: the probe
// socket closes before the child listens (and the child binds
// every interface), so another process could still claim the
// port in between.
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

module.exports = { sleep, waitFor, childEnv, request, freePort };
