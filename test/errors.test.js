'use strict';
// Error helpers: httpError's shape, abort identification
// by name, and the failure record and its boundary
// translations.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  httpError,
  isHttpError,
  abortError,
  isAbortError,
  failureRecord,
  failureRecordOf,
} = require('../src/errors');

test('httpError carries code and message on a real Error', () => {
  const e = httpError(403, 'login required');
  assert.ok(e instanceof Error);
  assert.equal(e.code, 403);
  assert.equal(e.message, 'login required');
});

test('isHttpError is the outward shape: integer code in 400..599 and a string message', () => {
  // An internal error carries no outward status; neither do
  // abort errors or out-of-range/non-integer codes.
  for (const [e, expected] of [
    [httpError(403, 'x'), true], [httpError(400, 'x'), true],
    [httpError(599, 'x'), true], [new Error('session store down'), false],
    [abortError(), false], [httpError(399, 'x'), false],
    [httpError(200, 'x'), false], [httpError(600, 'x'), false],
    [httpError(403.5, 'x'), false],
    [Object.assign(new Error('x'), { code: '502' }), false],
  ]) assert.equal(isHttpError(e), expected, String(e.code ?? e.name));
  // A code without a string message is not the outward shape:
  // app.js answers it as internal instead of building a body
  // from a missing, numeric, BigInt or circular message.
  const circular = { code: 404 };
  circular.message = circular;
  for (const e of [{ code: 404 }, { code: 404, message: 42 }, { code: 404, message: 10n }, circular]) {
    assert.equal(isHttpError(e), false);
    assert.equal(failureRecordOf(e), null);
  }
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

test('failure records are created whole; the boundary translations state one form each', () => {
  const expectedRecord = (code, message, over = {}) => ({
    code, message, upstreamStatusCode: null, restricted: null,
    localResourceFailure: false, ...over,
  });
  assert.deepEqual(failureRecord(404, 'gone'), expectedRecord(404, 'gone'));
  // The player boundary: a thrown httpError states an upstream
  // status code or a local-resource failure, never a
  // restriction (route.js creates those records directly).
  assert.deepEqual(
    failureRecordOf(httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 })),
    expectedRecord(502, 'upstream HTTP 429', { upstreamStatusCode: 429 })
  );
  assert.deepEqual(
    failureRecordOf(
      httpError(502, 'upstream response too large', { localResourceFailure: true })
    ),
    expectedRecord(502, 'upstream response too large', { localResourceFailure: true })
  );
  assert.equal(failureRecordOf(new Error('session store down')), null);
  assert.equal(failureRecordOf(abortError()), null);
  // A session-resolution timeout states its 502 but gets no
  // record; an ordinary upstream timeout does.
  assert.equal(
    failureRecordOf(
      httpError(502, 'upstream timeout', { sessionResolutionTimeout: true })
    ),
    null
  );
  assert.deepEqual(
    failureRecordOf(httpError(502, 'upstream timeout')),
    failureRecord(502, 'upstream timeout')
  );
});
