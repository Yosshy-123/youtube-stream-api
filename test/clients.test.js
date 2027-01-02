'use strict';
// Client definitions by name and order: the five routes,
// their client names, the shared locale, and frozenness.
// The exact versions, user agents and device details stand
// in src/clients.js alone -- a deliberate edit there is the
// change, reviewed against the real upstream
// (docs/development.md), not a second copy here.

const test = require('node:test');
const assert = require('node:assert/strict');
const CLIENTS = require('../src/clients');

test('client names stand in role order, in the shared locale', () => {
  // Definition order is the role order (main routes, usual
  // fallback, HLS-missing fallback, final fallback), and
  // each key names its client: route selection, merging and
  // restriction classification read these identities. The
  // locale is pinned with them: hl=en is load-bearing for
  // the English restriction wording route.js matches.
  assert.deepEqual(
    Object.entries(CLIENTS).map(([key, client]) => [
      key, client.context.clientName,
      client.context.hl, client.context.gl,
    ]),
    [
      ['visionos', 'VISIONOS', 'en', 'US'],
      ['android_vr', 'ANDROID_VR', 'en', 'US'],
      ['android', 'ANDROID', 'en', 'US'],
      ['ios', 'IOS', 'en', 'US'],
      ['ios_producer', 'IOS_PRODUCER', 'en', 'US'],
    ]);
});

test('client definitions are frozen constants', () => {
  assert.equal(Object.isFrozen(CLIENTS), true);
  for (const client of Object.values(CLIENTS)) {
    assert.equal(Object.isFrozen(client), true);
    assert.equal(Object.isFrozen(client.context), true);
  }
});
