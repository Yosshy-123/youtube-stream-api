'use strict';
// Shared test helpers. This directory sits outside test/ on
// purpose: node --test executes every .js file under test/, so a
// helper placed there would run as an (empty) test file itself.

const http = require('http');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Poll until the condition holds, instead of sleeping a fixed
// span and hoping it was long enough. The condition may be
// async (a poll that itself asks the thing under test); it is
// awaited each round.
const waitFor = async (cond, what) => {
  const deadline = Date.now() + 10_000;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};

// The same poll for tests running under mocked timers, where
// setTimeout never fires on its own: setImmediate is not
// mocked, so the poll still yields to real I/O.
const waitForImmediate = async (cond, what) => {
  const deadline = Date.now() + 10_000;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setImmediate(r));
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
    new Promise((resolve) => {
      timer = setTimeout(
        () => resolve(typeof timeoutValue === 'function' ? timeoutValue() : timeoutValue),
        ms
      );
    }),
  ]).finally(() => clearTimeout(timer));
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

// One HTTP request to a spawned server, bounded: a server that
// never answers fails the request at the timeout instead of
// hanging the test until the runner's own timeout.
const request = (port, method, urlPath) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.setTimeout(10_000, () => {
      req.destroy(new Error(`request ${method} ${urlPath} timed out`));
    });
    req.on('error', reject);
    req.end();
  });

// Listen on an ephemeral loopback port, the stub-server
// spelling every test here uses. A listen failure rejects
// instead of escaping as an unlistened error event.
const listen = (server) =>
  new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    try {
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve();
      });
    } catch (err) {
      server.removeListener('error', onError);
      reject(err);
    }
  });

// No fixed ports: each boot asks the OS for a currently-free
// port, which avoids collisions with ports other processes
// already hold. The probe binds with no host named, exactly
// as server.js listens (every interface): a loopback-only
// probe can report a port free that an all-interfaces listen
// then cannot take (macOS and Windows judge the two binds
// differently), which was a boot flake of exactly that shape.
// It is still not a reservation: the probe socket closes
// before the child listens, so another process could claim
// the port in between; spawnServer retries that one failure.
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

module.exports = {
  sleep,
  waitFor,
  waitForImmediate,
  raceTimeout,
  childEnv,
  request,
  listen,
  freePort,
};
