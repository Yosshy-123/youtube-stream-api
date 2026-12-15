'use strict';
// Client definition invariants the rest of the service relies on.

const test = require('node:test');
const assert = require('node:assert/strict');
const CLIENTS = require('../src/clients');

test('the four clients exist with distinct names and id headers', () => {
  assert.deepEqual(Object.keys(CLIENTS).sort(), ['ios', 'producer', 'visionos', 'vr']);
  const names = Object.values(CLIENTS).map((c) => c.context.clientName);
  assert.deepEqual(names.sort(), ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
  const headers = Object.values(CLIENTS).map((c) => c.clientIdHeader);
  assert.equal(new Set(headers).size, 4);
});

test('every client carries version, user agent and the shared locale', () => {
  for (const client of Object.values(CLIENTS)) {
    assert.ok(client.context.clientVersion);
    assert.ok(client.context.userAgent.length > 0);
    assert.equal(client.context.hl, 'en');
    assert.equal(client.context.gl, 'US');
  }
});
