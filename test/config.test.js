'use strict';
// Config env parsing and pinned production constants: a set but
// invalid PORT, CACHE_TTL_MS or proxy is a startup error; unset
// or empty values take the default.

const test = require('node:test');
const assert = require('node:assert/strict');
const { withEnv } = require('../test-helpers/common');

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
    'abc', '30m', '0', '-1', '0.5', '1e999',
    ' 60000', '60000 ', 'NaN', 'Infinity', '0x10', '1_000',
  ];
  for (const ttl of invalidTtls) {
    await assert.rejects(
      () => loadConfig({ CACHE_TTL_MS: ttl }),
      /CACHE_TTL_MS/,
      `CACHE_TTL_MS=${ttl} must fail at startup, not silently fall back`
    );
  }
  for (const port of ['xyz', '0', '-1', '65536', '1.5', '8080x', ' 8080', '8080 ']) {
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
  // Plain numeric spellings are read as stated: sign, exponent
  // and leading zeros included, and a fractional value is kept
  // as stated.
  assert.equal((await loadConfig({ CACHE_TTL_MS: '+6e4' })).cacheTtlMs, 60_000);
  assert.equal((await loadConfig({ CACHE_TTL_MS: '1500.9' })).cacheTtlMs, 1500.9);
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
  // be stated separately; the ignored-lowercase half of the
  // contract only exists where the names are distinct.
  if (process.platform !== 'win32') {
    const both = await loadConfig({
      HTTPS_PROXY: 'http://proxy.example:3128',
      https_proxy: 'http://lower.example:3128',
    });
    assert.equal(both.httpsProxy, 'http://proxy.example:3128');
    const lowerOnly = await loadConfig({ https_proxy: 'http://lower.example:3128' });
    assert.equal(lowerOnly.httpsProxy, null);
  }
  // The value is read exactly as spelled; judging it is the
  // agent's startup validation (agent tests), not config's.
  assert.equal(
    (await loadConfig({ HTTPS_PROXY: ' http://proxy.example:3128' })).httpsProxy,
    ' http://proxy.example:3128'
  );
});

test('every production constant is pinned', async () => {
  const c = await loadConfig();
  assert.deepEqual(
    { ...c, apiKey: undefined },
    {
      maxHeaderSizeBytes: 16_384,
      port: 8080,
      cacheTtlMs: 7_200_000, // 2 hours
      cacheMaxEntries: 1_000,
      cacheMaxBytes: 192 * 1024 * 1024,
      bodyCacheMaxEntries: 1_024,
      bodyCacheMaxBytes: 64 * 1024 * 1024,
      upstreamTimeoutMs: 3_000,
      upstreamConcurrency: 12,
      failureCacheMs: 15_000,
      goneCacheMs: 60_000,
      sessionPoolSize: 2,
      sessionMaxAgeMs: 6 * 3_600_000,
      retryDelaysMs: [250, 750],
      refusalCooldownMs: 20_000,
      httpsProxy: null,
      apiKey: undefined,
    }
  );
  // The Innertube key is part of the contract, not a value to
  // drift silently.
  assert.equal(c.apiKey, 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8');
});
