'use strict';
// Well-formed proxy hostname checks: only a real IPv6
// literal may carry colons; IPv4 literals and DNS names
// keep their verdicts, a single label and underscores
// included.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isWellFormedProxyHostname, bareHost } = require('../src/hostname');

test('colon-bearing strings must be real IPv6 literals', () => {
  for (const host of ['::1', '[::1]', '2001:4860:4860::8888', '::ffff:127.0.0.1']) {
    assert.equal(isWellFormedProxyHostname(host), true, host);
  }
  for (const host of ['a:b', ':::', '1:2:3', 'example.com:443', ':']) {
    assert.equal(isWellFormedProxyHostname(host), false, host);
  }
});

test('IPv4 literals and DNS names keep their verdicts', () => {
  assert.equal(isWellFormedProxyHostname('8.8.8.8'), true);
  assert.equal(isWellFormedProxyHostname('999.1.1.1'), false);
  for (const host of [
    'rr1.example.googlevideo.com', 'localhost', 'my_proxy',
    '_proxy', 'proxy_',
  ]) assert.equal(isWellFormedProxyHostname(host), true, host);
  // A label may not start or end in a hyphen.
  assert.equal(isWellFormedProxyHostname('-bad.example'), false);
  assert.equal(isWellFormedProxyHostname('bad-.example'), false);
  assert.equal(isWellFormedProxyHostname(''), false);
  assert.equal(isWellFormedProxyHostname('example.com.'), true);
  assert.equal(isWellFormedProxyHostname('example.com..'), false);
  // bareHost strips the brackets of a parsed IPv6 hostname
  // and leaves a plain hostname unchanged.
  for (const [host, bare] of [
    ['[::1]', '::1'], ['example.com', 'example.com'],
  ]) assert.equal(bareHost(host), bare, host);
});

test('DNS name length limits: 253 total and 63 per label, boundaries included', () => {
  // Each label within its own limit, so only the total
  // decides: exactly 253 is accepted, 254 is not.
  const atTotal = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.');
  assert.equal(atTotal.length, 253);
  assert.equal(isWellFormedProxyHostname(atTotal), true, 'a 253-char name is accepted');
  const overTotal = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(62)].join('.');
  assert.equal(overTotal.length, 254);
  assert.equal(isWellFormedProxyHostname(overTotal), false, 'a 254-char name is refused');
  // Total well within its limit, so only the label decides:
  // exactly 63 is accepted, 64 is not, the underscore form
  // included.
  assert.equal(isWellFormedProxyHostname(`${'a'.repeat(63)}.example`), true, 'a 63-char label is accepted');
  assert.equal(isWellFormedProxyHostname(`${'a'.repeat(64)}.example`), false, 'a 64-char label is refused');
  assert.equal(isWellFormedProxyHostname(`${'a'.repeat(63)}_`), false, 'a 64-char underscore label is refused');
  // The one allowed trailing dot is stripped before the
  // total is judged: a 253-char name with it stands at the
  // boundary and is accepted, a 254-char name with it is
  // still over.
  assert.equal(isWellFormedProxyHostname(`${atTotal}.`), true, 'a 253-char name with a trailing dot is accepted');
  assert.equal(isWellFormedProxyHostname(`${overTotal}.`), false, 'a 254-char name with a trailing dot is refused');
});
