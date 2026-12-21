'use strict';
// Config env parsing and production-constant relations: a set but
// invalid PORT, CACHE_TTL_MS or proxy is a startup error; unset
// or empty values take the default.

const test = require('node:test');
const assert = require('node:assert/strict');
const { withEnv, testConfig } = require('../test-helpers/common');

const configPath = require.resolve('../src/config');

// config reads the environment once, at require: state the
// variables, drop the cached module, and load it fresh in this
// process. Unstated variables are deleted, so only what the
// test states can move the values under test. The cache entry
// is dropped again afterwards, so no later load in this
// process inherits a test's environment.
const loadConfig = (env = {}) =>
  withEnv(
    {
      PORT: undefined,
      CACHE_TTL_MS: undefined,
      // Lowercase first: Windows environment names are
      // case-insensitive, so deleting https_proxy after
      // setting HTTPS_PROXY would delete the stated value.
      https_proxy: undefined,
      HTTPS_PROXY: undefined,
      ...env,
    },
    () => {
      delete require.cache[configPath];
      try {
        return require(configPath);
      } finally {
        delete require.cache[configPath];
      }
    }
  );

test('an invalid CACHE_TTL_MS or PORT is a startup error', async () => {
  // A non-numeric spelling, or a value that is not positive
  // and finite, is an operator error, not a silent default or
  // a way to disable the cache.
  const invalidTtls = [
    'abc', '30m', '0', '-1', '0.5', '1.5', '+60000', '6e4', '1e999',
    ' 60000', '60000 ', 'NaN', 'Infinity', '0x10', '1_000',
  ];
  for (const ttl of invalidTtls) {
    await assert.rejects(
      () => loadConfig({ CACHE_TTL_MS: ttl }),
      /CACHE_TTL_MS/,
      `CACHE_TTL_MS=${ttl} must fail at startup, not silently fall back`
    );
  }
  for (const port of ['xyz', '0', '-1', '+8080', '65536', '1.5', '8080.0', '8.08e3', '8080x', ' 8080', '8080 ']) {
    await assert.rejects(
      () => loadConfig({ PORT: port }),
      /PORT/,
      `PORT=${port} must fail at startup, not silently fall back`
    );
  }
});

test('valid CACHE_TTL_MS / PORT are honored, with no TTL ceiling', async () => {
  const c = await loadConfig({ CACHE_TTL_MS: '60000', PORT: '18080' });
  assert.equal(c.cacheTtlMs, 60_000);
  assert.equal(c.port, 18080);
  // Digits only; leading zeros are read as stated.
  assert.equal((await loadConfig({ CACHE_TTL_MS: '060000' })).cacheTtlMs, 60_000);
  assert.equal((await loadConfig({ PORT: '08080' })).port, 8080);
  // There is no ceiling: retention is bounded by the stream
  // URLs' stated lifetime in service.js, not by clamping here.
  assert.equal((await loadConfig({ CACHE_TTL_MS: '999999999999' })).cacheTtlMs, 999_999_999_999);
});

test('HTTPS_PROXY is read from the uppercase variable only', async () => {
  const c = await loadConfig({ HTTPS_PROXY: 'http://proxy.example:3128' });
  assert.equal(c.httpsProxy, 'http://proxy.example:3128');
  // Windows environment names are case-insensitive, so the
  // lowercase spelling is the same variable there and cannot
  // be stated separately; the lowercase-only startup error
  // only exists where the names are distinct.
  if (process.platform !== 'win32') {
    const both = await loadConfig({
      HTTPS_PROXY: 'http://proxy.example:3128',
      https_proxy: 'http://lower.example:3128',
    });
    assert.equal(both.httpsProxy, 'http://proxy.example:3128');
    await assert.rejects(
      () => loadConfig({ https_proxy: 'http://lower.example:3128' }),
      /https_proxy is set but HTTPS_PROXY is not/,
      'lowercase-only https_proxy must fail at startup, not silently connect directly'
    );
    await assert.rejects(
      () => loadConfig({ HTTPS_PROXY: '', https_proxy: 'http://lower.example:3128' }),
      /https_proxy is set but HTTPS_PROXY is not/,
      'an empty HTTPS_PROXY does not excuse a set https_proxy'
    );
    assert.equal((await loadConfig({ https_proxy: '' })).httpsProxy, null);
  }
  // The value is read exactly as spelled; judging it is the
  // agent's startup validation (agent tests), not config's.
  assert.equal(
    (await loadConfig({ HTTPS_PROXY: ' http://proxy.example:3128' })).httpsProxy,
    ' http://proxy.example:3128'
  );
});

test('production constants keep their relations', async () => {
  // The values themselves are design choices stated in the
  // documentation; what a casual edit must not break silently
  // is the relations between them -- a zero or negative bound
  // disabling a cache or a limit, budgets or windows swapped
  // between caches, a retry schedule that does not back off.
  const c = await loadConfig();
  const positive = [
    'maxHeaderSizeBytes', 'cacheTtlMs', 'cacheMaxEntries', 'cacheMaxCharge',
    'bodyCacheMaxEntries', 'bodyCacheMaxCharge', 'failureCacheMaxEntries',
    'failureCacheMaxCharge', 'upstreamTimeoutMs', 'upstreamConcurrency',
    'maxInFlightDecodedBytes', 'failureCacheMs', 'longFailureCacheMs',
    'sessionPoolSize', 'sessionMaxAgeMs', 'refusalCooldownMs',
  ];
  for (const name of positive) {
    assert.ok(
      Number.isFinite(c[name]) && c[name] > 0,
      `${name} must be a positive finite bound, not a disabled one`
    );
  }
  assert.ok(c.port >= 1 && c.port <= 65_535, 'default port is a valid port');
  assert.equal(c.httpsProxy, null, 'no proxy by default');
  assert.equal(typeof c.apiKey, 'string');
  assert.ok(c.apiKey.length > 0, 'the public client key is present');
  // Counted-size budgets are ordered by what each cache
  // retains: failure records smallest, then bodies, then
  // fetch results; the in-flight decoded-byte budget sits
  // between the failure and body budgets.
  assert.ok(c.failureCacheMaxCharge < c.maxInFlightDecodedBytes);
  assert.ok(c.maxInFlightDecodedBytes < c.bodyCacheMaxCharge);
  assert.ok(c.bodyCacheMaxCharge < c.cacheMaxCharge);
  // Windows: the long failure window outlasts the usual one,
  // the cooldown outlasts a failure window, and a session
  // outlasts the fetch-result cache it can mint results for.
  assert.ok(c.failureCacheMs < c.longFailureCacheMs);
  assert.ok(c.failureCacheMs < c.refusalCooldownMs);
  assert.ok(c.longFailureCacheMs < c.cacheTtlMs);
  assert.ok(c.cacheTtlMs < c.sessionMaxAgeMs);
  // Parallel main routes need at least two concurrency slots
  // and a pool that can rotate.
  assert.ok(c.upstreamConcurrency >= 2);
  assert.ok(c.sessionPoolSize >= 2);
  // Retries back off, each delay positive and shorter than a
  // single upstream fetch's deadline.
  assert.ok(Array.isArray(c.retryDelaysMs) && c.retryDelaysMs.length > 0);
  for (let i = 0; i < c.retryDelaysMs.length; i++) {
    assert.ok(c.retryDelaysMs[i] > 0 && c.retryDelaysMs[i] < c.upstreamTimeoutMs);
    if (i > 0) assert.ok(c.retryDelaysMs[i] > c.retryDelaysMs[i - 1]);
  }
  // testConfig states fixed copies of these wiring values so
  // the harness need not read the environment; the copies must
  // not drift from the production values they copy.
  for (const [name, value] of Object.entries(testConfig)) {
    assert.equal(value, c[name], `testConfig.${name} copies the production value`);
  }
});
