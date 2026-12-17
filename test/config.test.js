'use strict';
// Config env parsing and pinned production constants: a set but
// invalid PORT, CACHE_TTL_MS, proxy or PO-provider URL is a
// startup error; unset or blank values take the default.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const path = require('path');
const { childEnv, freePort } = require('../test-helpers/common');

const configPath = path.join(__dirname, '..', 'src', 'config.js');

// The config variables are blanked on top of the shared
// explicitly-listed child environment, so only what the test
// states can move the values under test.
const configEnv = (overrides = {}) =>
  childEnv({ PORT: '', CACHE_TTL_MS: '', HTTPS_PROXY: '', POT_PROVIDER_URL: '', ...overrides });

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
  // Non-numeric, zero, negative and sub-1ms values are operator
  // errors, not a silent default or a way to disable the cache.
  // JS-only spellings (NaN, Infinity, hex, digit separators) and
  // a negative overflow are non-numeric here.
  for (const ttl of ['abc', '30m', '0', '-1', '0.5', '-0.5', 'NaN', 'Infinity', '0x10', '1_000', '60000x', '-1e999']) {
    const r = runConfig({ CACHE_TTL_MS: ttl });
    assert.notEqual(r.status, 0, `CACHE_TTL_MS=${ttl} must fail at startup, not silently fall back`);
    assert.ok(r.stderr.includes('CACHE_TTL_MS'));
  }
  for (const port of ['xyz', '0', '-1', '65536', '1.5', '8080x']) {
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
  assert.equal(loadConfig({ CACHE_TTL_MS: '1500.9' }).cacheTtlMs, 1_500);
  assert.equal(loadConfig({ CACHE_TTL_MS: '   ' }).cacheTtlMs, 7_200_000);
  // Overflow to Infinity is a huge number, not malformed: it
  // clamps to the same ceiling.
  assert.equal(loadConfig({ CACHE_TTL_MS: '1e999' }).cacheTtlMs, 21_540_000);
  assert.equal(loadConfig({ CACHE_TTL_MS: '1e309' }).cacheTtlMs, 21_540_000);
});

test('HTTPS_PROXY is read from the uppercase variable only', async () => {
  const c = loadConfig({ HTTPS_PROXY: 'http://proxy.example:3128', https_proxy: 'http://lower.example:3128' });
  assert.equal(c.httpsProxy, 'http://proxy.example:3128');
  const lowerOnly = loadConfig({ HTTPS_PROXY: '', https_proxy: 'http://lower.example:3128' });
  assert.equal(lowerOnly.httpsProxy, null);
  // A malformed POT_PROVIDER_URL is a startup error, never a
  // silently token-less service.
  // A currently-free ephemeral port, never a fixed one: the
  // startup error must be the POT_PROVIDER_URL, not a port some
  // other process already holds.
  const port = await freePort();
  for (const url of ['not a url', 'ftp://127.0.0.1:4416', 'http://']) {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: childEnv({ PORT: String(port), POT_PROVIDER_URL: url }),
      encoding: 'utf8',
      timeout: 3_000,
    });
    assert.notEqual(r.status, 0, `POT_PROVIDER_URL=${url} must fail at startup`);
    assert.match(`${r.stderr}${r.stdout}`, /POT_PROVIDER_URL|Invalid URL|pot/i);
  }
  const ok = loadConfig({ POT_PROVIDER_URL: 'http://127.0.0.1:4416' });
  assert.equal(ok.potProviderUrl, 'http://127.0.0.1:4416');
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
  assert.equal(c.potTimeoutMs, 15_000);
  assert.equal(c.potSoftTimeoutMs, 800);
  assert.equal(c.httpsProxy, null);
  assert.equal(c.potProviderUrl, null);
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
