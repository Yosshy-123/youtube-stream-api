'use strict';
// Config env parsing and pinned production constants: a malformed
// CACHE_TTL_MS falls back (never NaN), while an invalid PORT, proxy
// or PO-provider URL is a startup error.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const path = require('path');

const loadConfig = (env) =>
  JSON.parse(
    execFileSync(process.execPath, ['-e', 'console.log(JSON.stringify(require(process.argv[1])))', path.join(__dirname, '..', 'src', 'config.js')], {
      env: { ...process.env, PORT: '', CACHE_TTL_MS: '', HTTPS_PROXY: '', POT_PROVIDER_URL: '', ...env },
      encoding: 'utf8',
    })
  );

const loadConfigRaw = (env) =>
  spawnSync(
    process.execPath,
    ['-e', 'console.log(JSON.stringify(require(process.argv[1])))', path.join(__dirname, '..', 'src', 'config.js')],
    { env: { ...process.env, PORT: '', CACHE_TTL_MS: '', HTTPS_PROXY: '', POT_PROVIDER_URL: '', ...env }, encoding: 'utf8' }
  );

test('malformed CACHE_TTL_MS falls back; an invalid PORT is a startup error', () => {
  const c = loadConfig({ CACHE_TTL_MS: 'abc' });
  assert.equal(c.cacheTtlMs, 7_200_000); // never NaN: a NaN TTL would make entries immortal
  for (const port of ['xyz', '0', '-1', '65536', '1.5', '8080x']) {
    const r = loadConfigRaw({ PORT: port });
    assert.notEqual(r.status, 0, `PORT=${port} must fail at startup, not silently fall back`);
    assert.match(r.stderr, /PORT/);
  }
});

test('valid CACHE_TTL_MS / PORT are honored; CACHE_TTL_MS is clamped to a sane range', () => {
  const c = loadConfig({ CACHE_TTL_MS: '60000', PORT: '18080' });
  assert.equal(c.cacheTtlMs, 60_000);
  assert.equal(c.port, 18080);
  // Stream URLs live at most 21540s; a TTL beyond that would only
  // replay dead URLs, so the value is clamped to that ceiling.
  const huge = loadConfig({ CACHE_TTL_MS: '999999999999' });
  assert.equal(huge.cacheTtlMs, 21_540_000);
  // A sub-1ms fraction floors to 0 and is invalid like 0 itself:
  // it must not become a back-door way to disable the cache.
  assert.equal(loadConfig({ CACHE_TTL_MS: '0.5' }).cacheTtlMs, 7_200_000);
  assert.equal(loadConfig({ CACHE_TTL_MS: '1500.9' }).cacheTtlMs, 1_500);
});

test('HTTPS_PROXY is read from the uppercase variable only', () => {
  const c = loadConfig({ HTTPS_PROXY: 'http://proxy.example:3128', https_proxy: 'http://lower.example:3128' });
  assert.equal(c.httpsProxy, 'http://proxy.example:3128');
  const lowerOnly = loadConfig({ HTTPS_PROXY: '', https_proxy: 'http://lower.example:3128' });
  assert.equal(lowerOnly.httpsProxy, null);
  // A malformed POT_PROVIDER_URL is a startup error, never a
  // silently token-less service.
  for (const url of ['not a url', 'ftp://127.0.0.1:4416', 'http://']) {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: '18766', CACHE_TTL_MS: '', HTTPS_PROXY: '', POT_PROVIDER_URL: url },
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
  assert.equal(c.negativeCacheMs, 15_000);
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

test('CACHE_TTL_MS overflowing to Infinity clamps to the ceiling, not the default', () => {
  assert.equal(loadConfig({ CACHE_TTL_MS: '1e999' }).cacheTtlMs, 21_540_000);
  assert.equal(loadConfig({ CACHE_TTL_MS: '1e309' }).cacheTtlMs, 21_540_000);
  assert.equal(loadConfig({ CACHE_TTL_MS: '-1e999' }).cacheTtlMs, 7_200_000);
});

test('videoIdRe and apiKey are pinned to their exact values', () => {
  // These two do not survive JSON.stringify of the whole config
  // (a RegExp serializes to {}), so they are read out explicitly
  // and pinned: the id shape and the Innertube key are part of
  // the contract, not values to drift silently.
  const values = JSON.parse(
    execFileSync(
      process.execPath,
      [
        '-e',
        'const c = require(process.argv[1]);' +
          'console.log(JSON.stringify({ source: c.videoIdRe.source, flags: c.videoIdRe.flags, apiKey: c.apiKey }))',
        path.join(__dirname, '..', 'src', 'config.js'),
      ],
      {
        env: { ...process.env, PORT: '', CACHE_TTL_MS: '', HTTPS_PROXY: '', POT_PROVIDER_URL: '' },
        encoding: 'utf8',
      }
    )
  );
  assert.equal(values.source, "^[A-Za-z0-9_-]{11}$");
  assert.equal(values.flags, "");
  assert.equal(values.apiKey, "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8");
});
