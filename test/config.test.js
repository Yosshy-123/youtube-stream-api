'use strict';
// Config env parsing and production-constant relations: a set but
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
    // Digits only, but past the finite range: Number reads it
    // as Infinity, which is not a positive finite TTL.
    `1${'0'.repeat(400)}`,
  ];
  for (const [key, values, pattern] of [
    ['CACHE_TTL_MS', invalidTtls, /CACHE_TTL_MS must be a positive integer/],
    ['PORT', ['xyz', '0', '-1', '+8080', '65536', '1.5', '8080.0', '8.08e3', '8080x', ' 8080', '8080 '],
      /PORT must be an integer between 1 and 65535/],
  ]) {
    for (const value of values) {
      await assert.rejects(
        () => loadConfig({ [key]: value }),
        pattern,
        `${key}=${value} must fail at startup, not silently fall back`
      );
    }
  }
});

test('valid CACHE_TTL_MS / PORT are honored, with no TTL ceiling', async () => {
  const c = await loadConfig({ CACHE_TTL_MS: '60000', PORT: '18080' });
  assert.equal(c.cacheTtlMs, 60_000);
  assert.equal(c.port, 18080);
  // Digits only; leading zeros are read as stated. Both ends
  // of the port range are valid as stated. There is no TTL
  // ceiling: retention is bounded by the stream URLs' stated
  // lifetime in service.js, not by clamping here.
  for (const [env, field, expected] of [
    [{ CACHE_TTL_MS: '1' }, 'cacheTtlMs', 1],
    [{ CACHE_TTL_MS: '060000' }, 'cacheTtlMs', 60_000],
    [{ PORT: '08080' }, 'port', 8080], [{ PORT: '1' }, 'port', 1],
    [{ PORT: '65535' }, 'port', 65_535],
    [{ CACHE_TTL_MS: '999999999999' }, 'cacheTtlMs', 999_999_999_999],
    [{ PORT: '' }, 'port', 8080], [{ CACHE_TTL_MS: '' }, 'cacheTtlMs', 7_200_000],
  ]) assert.equal((await loadConfig(env))[field], expected, JSON.stringify(env));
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

test('documented production constants are pinned exactly', async () => {
  // The values themselves are design choices stated in the
  // documentation; the exact pins below keep a casual edit
  // from silently disabling a cache or a limit, or drifting
  // from the stated values.
  const c = await loadConfig();
  // The documented defaults are pinned: the configuration docs
  // and the README's examples state 8080 and 7200000, so a
  // changed default must change them in the same change.
  assert.equal(c.port, 8080, 'default port');
  assert.equal(c.cacheTtlMs, 7_200_000, 'default CACHE_TTL_MS');
  // The other documented values are pinned exactly too
  // (docs/api.md, docs/state-and-limits.md), on the same
  // reasoning: a changed value must change the docs in the
  // same change, not drift from them silently. Values the
  // docs do not state are not pinned here.
  const documented = {
    upstreamConcurrency: 12, upstreamTimeoutMs: 3_000,
    failureCacheMs: 15_000, longFailureCacheMs: 60_000,
    refusalCooldownMs: 20_000, sessionMaxAgeMs: 6 * 3_600_000,
    maxHeaderSizeBytes: 16_384, cacheMaxEntries: 1_000,
    bodyCacheMaxEntries: 1_000, failureCacheMaxEntries: 1_000,
    sessionPoolSize: 2,
    cacheMaxCharge: 192 * 1_024 * 1_024,
    bodyCacheMaxCharge: 64 * 1_024 * 1_024,
    failureCacheMaxCharge: 8 * 1_024 * 1_024,
    maxInFlightDecodedBytes: 32 * 1_024 * 1_024,
  };
  for (const [name, value] of Object.entries(documented)) {
    assert.equal(c[name], value, name);
  }
  assert.deepEqual(c.retryDelaysMs, [250, 750], 'retryDelaysMs');
  assert.equal(c.httpsProxy, null, 'no proxy by default');
  assert.equal(c.apiKey, 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8', 'the public client key, exact');
});
