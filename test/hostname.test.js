'use strict';
// Well-formed hostname checks: only a real IPv6 literal may carry
// colons; IPv4 literals and DNS names keep their verdicts under
// the requireDot / allowUnderscore options.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isWellFormedHostname, bareHost } = require('../src/hostname');

// The two option combinations production callers state:
// stream URLs require a dot and refuse underscores; the
// operator-configured proxy allows a single label and
// underscores. Each combination is spelled once.
const streamHost = (host) =>
  isWellFormedHostname(host, { requireDot: true, allowUnderscore: false });
const proxyHost = (host) =>
  isWellFormedHostname(host, { requireDot: false, allowUnderscore: true });

test('colon-bearing strings must be real IPv6 literals', () => {
  for (const host of ['::1', '[::1]', '2001:4860:4860::8888', '::ffff:127.0.0.1']) {
    assert.equal(streamHost(host), true, host);
  }
  for (const host of ['a:b', ':::', '1:2:3', 'example.com:443', ':']) {
    assert.equal(streamHost(host), false, host);
  }
});

test('IPv4 literals and DNS names keep their verdicts', () => {
  assert.equal(streamHost('8.8.8.8'), true);
  assert.equal(streamHost('999.1.1.1'), false);
  for (const [host, judge, expected] of [
    ['rr1.example.googlevideo.com', streamHost, true], ['localhost', streamHost, false],
    ['my_proxy', proxyHost, true], ['_proxy', proxyHost, true],
    ['proxy_', proxyHost, true],
  ]) assert.equal(judge(host), expected, host);
  assert.equal(streamHost('-bad.example'), false);
  // A label may not end in a hyphen under either
  // label shape, the underscore form included.
  assert.equal(streamHost('bad-.example'), false);
  assert.equal(proxyHost('bad-.example'), false);
  // The empty name is judged under the proxy combination,
  // where requireDot does not mask the empty label.
  assert.equal(proxyHost(''), false);
  assert.equal(streamHost('example.com.'), true);
  assert.equal(streamHost('example.com..'), false);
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
  assert.equal(streamHost(atTotal), true, 'a 253-char name is accepted');
  const overTotal = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(62)].join('.');
  assert.equal(overTotal.length, 254);
  assert.equal(streamHost(overTotal), false, 'a 254-char name is refused');
  // Total well within its limit, so only the label decides:
  // exactly 63 is accepted, 64 is not.
  assert.equal(streamHost(`${'a'.repeat(63)}.example`), true, 'a 63-char label is accepted');
  assert.equal(streamHost(`${'a'.repeat(64)}.example`), false, 'a 64-char label is refused');
  // The label limit applies to the underscore form too.
  assert.equal(proxyHost(`${'a'.repeat(63)}_`), false, 'a 64-char underscore label is refused');
});
