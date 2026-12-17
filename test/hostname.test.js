'use strict';
// Well-formed hostname checks: only a real IPv6 literal may carry
// colons; IPv4 literals and DNS names keep their verdicts under
// the requireDot / allowUnderscore options.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isWellFormedHostname } = require('../src/hostname');

test('colon-bearing strings must be real IPv6 literals', () => {
  for (const host of ['::1', '[::1]', '2001:4860:4860::8888', '::ffff:127.0.0.1']) {
    assert.equal(isWellFormedHostname(host), true, host);
  }
  for (const host of ['a:b', ':::', '1:2:3', 'example.com:443', ':']) {
    assert.equal(isWellFormedHostname(host), false, host);
  }
});

test('IPv4 literals and DNS names keep their verdicts', () => {
  assert.equal(isWellFormedHostname('8.8.8.8'), true);
  assert.equal(isWellFormedHostname('999.1.1.1'), false);
  assert.equal(isWellFormedHostname('rr1.example.googlevideo.com', { requireDot: true }), true);
  assert.equal(isWellFormedHostname('localhost', { requireDot: true }), false);
  assert.equal(isWellFormedHostname('my_proxy', { allowUnderscore: true }), true);
  assert.equal(isWellFormedHostname('-bad.example'), false);
  assert.equal(isWellFormedHostname(''), false);
  assert.equal(isWellFormedHostname(null), false);
});

test('the 253-character limit excludes a single trailing dot', () => {
  // 63 + 1 + 63 + 1 + 63 + 1 + 61 = 253 characters without the dot.
  const at253 = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  assert.equal(at253.length, 253);
  assert.equal(isWellFormedHostname(at253), true);
  assert.equal(isWellFormedHostname(`${at253}.`), true, 'trailing dot is not counted');
  const at254 = `${at253}e`;
  assert.equal(at254.length, 254);
  assert.equal(isWellFormedHostname(at254), false);
  assert.equal(isWellFormedHostname(`${at254}.`), false, 'trailing dot does not rescue 254');
});
