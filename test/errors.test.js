'use strict';
// Error helpers: httpError's shape and abort identification
// by name.

const test = require('node:test');
const assert = require('node:assert/strict');
const { httpError, isHttpError, abortError, isAbortError } = require('../src/errors');

test('httpError carries code and message on a real Error', () => {
  const e = httpError(403, 'login required');
  assert.ok(e instanceof Error);
  assert.equal(e.code, 403);
  assert.equal(e.message, 'login required');
  assert.equal(e.headers, undefined, 'no headers unless stated');
  const withHeaders = httpError(405, 'method not allowed', { Allow: 'GET' });
  assert.deepEqual(withHeaders.headers, { Allow: 'GET' });
});

test('isHttpError is the outward-status shape: integer code in 400..599', () => {
  assert.equal(isHttpError(httpError(403, 'x')), true);
  assert.equal(isHttpError(httpError(599, 'x')), true);
  // An internal error carries no outward status; neither do
  // abort errors or out-of-range/non-integer codes.
  assert.equal(isHttpError(new Error('session store down')), false);
  assert.equal(isHttpError(abortError()), false);
  assert.equal(isHttpError(httpError(200, 'x')), false);
  assert.equal(isHttpError(httpError(600, 'x')), false);
  assert.equal(isHttpError(Object.assign(new Error('x'), { code: '502' })), false);
});

test('abort errors are identified by name alone', () => {
  const e = abortError();
  assert.ok(e instanceof Error);
  assert.equal(e.name, 'AbortError');
  assert.equal(isAbortError(e), true);
  // Any error bearing the name counts, ours or foreign; an
  // HTTP code never makes one.
  assert.equal(isAbortError(Object.assign(new Error('x'), { name: 'AbortError' })), true);
  assert.equal(isAbortError(httpError(499, 'client gone')), false);
});
