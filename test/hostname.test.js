'use strict';
// Well-formed hostname checks: only a real IPv6 literal may carry
// colons; IPv4 literals and DNS names keep their verdicts under
// the requireDot / allowUnderscore options.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isWellFormedHostname, bareHost } = require('../src/hostname');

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
  // bareHost strips only the IPv6 brackets.
  assert.equal(bareHost('[::1]'), '::1');
  assert.equal(bareHost('example.com'), 'example.com');
});

