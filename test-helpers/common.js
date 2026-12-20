'use strict';
// Shared test helpers. This directory sits outside test/ on
// purpose: node --test executes every .js file under test/, so a
// helper placed there would run as an (empty) test file itself.

const http = require('node:http');
// The one child-environment key list, shared with the release
// script's subprocesses (scripts/create-releases.js).
const { CHILD_ENV_KEYS } = require('../scripts/create-releases');

// The harness's own timers are the real ones, captured before
// any test mocks setTimeout: a poll or sleep below must still
// run while the code under test sees mocked timers.
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));

// Fixed copies of the production wiring values the harness
// needs, stated once here. Tests and helpers take these
// instead of requiring src/config, whose environment reading
// (PORT, CACHE_TTL_MS, HTTPS_PROXY) would otherwise let the
// ambient environment move or fail a test that only needs a
// bound; the tests that judge config itself state the
// environment explicitly (config.test.js, server-boot.test.js).
const testConfig = {
  maxHeaderSizeBytes: 16_384,
  cacheMaxEntries: 1_000,
  cacheMaxCharge: 192 * 1_024 * 1_024,
  bodyCacheMaxEntries: 1_000,
  bodyCacheMaxCharge: 64 * 1_024 * 1_024,
  failureCacheMaxEntries: 1_000,
  failureCacheMaxCharge: 8 * 1_024 * 1_024,
  upstreamConcurrency: 12,
  maxInFlightDecodedBytes: 32 * 1_024 * 1_024,
  failureCacheMs: 15_000,
  longFailureCacheMs: 60_000,
  sessionPoolSize: 2,
};

// Poll until the condition holds, instead of sleeping a fixed
// span and hoping it was long enough. The condition may be
// async (a poll that itself asks the thing under test); it is
// awaited each round. Contract: a condition that throws or
// rejects fails the wait at once with that error -- it is not
// retried -- so a polling condition must answer false, not
// throw, for the not-yet state it waits through. The deadline
// is judged between polls, after a false answer; a condition
// that itself hangs is bounded only by the per-test timeout.
// The deadline defaults to ten seconds; a wait whose own
// mechanism runs near that bound (a CONNECT deadline, say)
// states a longer one, inside the per-test timeout, so load
// alone cannot fail it first. `what` names the awaited state
// for the timeout message.
const waitFor = async (cond, what, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};

// Run fn with Date.now offset by the given span (a number, or
// a function returning the current offset), restoring the real
// clock afterwards even when fn throws.
const withDateOffset = async (offset, fn) => {
  const realNow = Date.now;
  Date.now = () => realNow() + (typeof offset === 'function' ? offset() : offset);
  try {
    return await fn();
  } finally {
    Date.now = realNow;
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
      timer = realSetTimeout(
        () => resolve(typeof timeoutValue === 'function' ? timeoutValue() : timeoutValue),
        ms
      );
    }),
  ]).finally(() => realClearTimeout(timer));
};

// Run fn with process.env entries set (or deleted, for an
// undefined value), restoring the saved entries afterwards
// even when fn throws.
const withEnv = async (overrides, fn) => {
  const saved = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

// Child processes get an explicitly listed environment, not the
// whole inherited one: only what a child needs to start (plus
// the locale git/gh messages are read in), and the overrides
// each spawn states. Nothing else (proxy variables,
// NODE_OPTIONS, ...) can leak in and move the behavior under test.
const childEnv = (overrides) => {
  const env = {};
  for (const key of CHILD_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...overrides };
};

// One HTTP request to a spawned server, bounded: a server that
// never answers fails the request at the timeout instead of
// hanging the test until the runner's own timeout.
const request = (port, method, urlPath) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath }, (res) => {
      // Decode as a stream, not chunk by chunk: a multi-byte
      // character split across chunks would garble if each
      // chunk were stringified on its own.
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () =>
        settle(resolve, { status: res.statusCode, headers: res.headers, body })
      );
      // A response cut mid-body rejects like a request error,
      // instead of hanging until the timeout below.
      res.on('error', (e) => settle(reject, e));
    });
    req.setTimeout(10_000, () => {
      req.destroy(new Error(`request ${method} ${urlPath} timed out`));
    });
    req.on('error', (e) => settle(reject, e));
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
// differently).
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
  testConfig,
  sleep,
  waitFor,
  withDateOffset,
  withEnv,
  raceTimeout,
  childEnv,
  request,
  listen,
  freePort,
};
