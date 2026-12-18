'use strict';
// Config env parsing and pinned production constants: a set but
// invalid PORT, CACHE_TTL_MS or proxy is a startup error; unset
// or empty values take the default.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { childEnv } = require('../test-helpers/common');

const configPath = path.join(__dirname, '..', 'src', 'config.js');

// The config variables are blanked on top of the shared
// explicitly-listed child environment, so only what the test
// states can move the values under test.
const configEnv = (overrides = {}) =>
  childEnv({ PORT: '', CACHE_TTL_MS: '', HTTPS_PROXY: '', ...overrides });

// Load src/config.js in a child (it reads the environment once,
// at require) and report the whole spawn result. The script
// prints one JSON line; loadConfig parses it and insists the
// load succeeded, raw callers judge the failure themselves.
const runConfig = (env, script = 'console.log(JSON.stringify(require(process.argv[1])))') =>
  spawnSync(process.execPath, ['-e', script, configPath], {
    env: configEnv(env),
    encoding: 'utf8',
    timeout: 10_000,
  });

const loadConfig = (env) => {
  const r = runConfig(env);
  assert.equal(r.status, 0, `config load failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
};

test('an invalid CACHE_TTL_MS or PORT is a startup error', () => {
  // Anything but an unsigned integer spelling is an operator
  // error, not a silent default or a way to disable the cache:
  // signs, fractions, exponents, surrounding whitespace and
  // JS-only spellings (NaN, Infinity, hex, digit separators)
  // included.
  for (const ttl of ['abc', '30m', '0', '-1', '+60000', '0.5', '1500.9', '6e4', '1e999', ' 60000', '60000 ', '   ', 'NaN', 'Infinity', '0x10', '1_000', '60000x', '060000']) {
    const r = runConfig({ CACHE_TTL_MS: ttl });
    assert.notEqual(r.status, 0, `CACHE_TTL_MS=${ttl} must fail at startup, not silently fall back`);
    assert.ok(r.stderr.includes('CACHE_TTL_MS'));
  }
  for (const port of ['xyz', '0', '-1', '+8080', '65536', '1.5', '8080x', ' 8080', '8080 ', '   ', '08080']) {
    const r = runConfig({ PORT: port });
    assert.notEqual(r.status, 0, `PORT=${port} must fail at startup, not silently fall back`);
    assert.ok(r.stderr.includes('PORT'));
  }
});

test('valid CACHE_TTL_MS / PORT are honored; CACHE_TTL_MS is clamped to the URL lifetime', () => {
  const c = loadConfig({ CACHE_TTL_MS: '60000', PORT: '18080' });
  assert.equal(c.cacheTtlMs, 60_000);
  assert.equal(c.port, 18080);
  // Stream URLs live at most 21540s; a TTL beyond that would only
  // replay dead URLs, so the value is clamped to that ceiling.
  const huge = loadConfig({ CACHE_TTL_MS: '999999999999' });
  assert.equal(huge.cacheTtlMs, 21_540_000);
  // An integer spelling too large for a double still clamps to
  // the same ceiling.
  assert.equal(loadConfig({ CACHE_TTL_MS: '9'.repeat(400) }).cacheTtlMs, 21_540_000);
});

test('HTTPS_PROXY is read from the uppercase variable only', () => {
  const c = loadConfig({ HTTPS_PROXY: 'http://proxy.example:3128', https_proxy: 'http://lower.example:3128' });
  assert.equal(c.httpsProxy, 'http://proxy.example:3128');
  const lowerOnly = loadConfig({ HTTPS_PROXY: '', https_proxy: 'http://lower.example:3128' });
  assert.equal(lowerOnly.httpsProxy, null);
  // Values are read exactly as spelled: surrounding whitespace
  // is not trimmed away.
  for (const proxy of [' http://proxy.example:3128', 'http://proxy.example:3128 ', '   ']) {
    const r = runConfig({ HTTPS_PROXY: proxy });
    assert.notEqual(r.status, 0, `HTTPS_PROXY=${JSON.stringify(proxy)} must fail at startup`);
    assert.ok(r.stderr.includes('HTTPS_PROXY'));
  }
});

test('production constants are pinned', () => {
  const c = loadConfig({});
  assert.equal(c.port, 8080);
  assert.equal(c.cacheTtlMs, 7_200_000); // 2 hours
  assert.equal(c.cacheMaxEntries, 1_000);
  assert.equal(c.cacheMaxBytes, 192 * 1024 * 1024);
  assert.equal(c.bodyCacheMaxEntries, 1_024);
  assert.equal(c.bodyCacheMaxBytes, 64 * 1024 * 1024);
  assert.equal(c.upstreamTimeoutMs, 3_000);
  assert.equal(c.upstreamConcurrency, 12);
  assert.equal(c.failureCacheMs, 15_000);
  assert.equal(c.goneCacheMs, 60_000);
  assert.equal(c.sessionPoolSize, 2);
  assert.equal(c.sessionMaxAgeMs, 6 * 3_600_000);
  assert.deepEqual(c.retryDelaysMs, [250, 750]);
  assert.equal(c.refusalCooldownMs, 20_000);
  assert.equal(c.httpsProxy, null);
});

test('apiKey is pinned to its exact value', () => {
  // The Innertube key is part of the contract, not a value to
  // drift silently. (The video id shape is pinned by the app
  // tests' invalid-id cases; it lives in src/app.js.)
  const values = JSON.parse(
    runConfig(
      {},
      'const c = require(process.argv[1]);' +
        'console.log(JSON.stringify({ apiKey: c.apiKey }))'
    ).stdout
  );
  assert.equal(values.apiKey, 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8');
});
