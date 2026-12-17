'use strict';
// httpError shape: a real Error carrying code and message.

const test = require('node:test');
const assert = require('node:assert/strict');
const { httpError } = require('../src/errors');

test('httpError carries code and message on a real Error', () => {
  const e = httpError(403, 'login required');
  assert.ok(e instanceof Error);
  assert.equal(e.code, 403);
  assert.equal(e.message, 'login required');
});
