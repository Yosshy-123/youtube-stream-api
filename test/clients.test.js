'use strict';
// Client definitions pinned to their exact values: the five
// clients, their identities, versions, user agents and locale.

const test = require('node:test');
const assert = require('node:assert/strict');
const CLIENTS = require('../src/clients');

test('client definitions are pinned to their exact values', () => {
  // The client identities are load-bearing (coverage, tracks and
  // URL behavior differ per client), so every field is pinned:
  // changing a version, user agent, device or locale must be a
  // deliberate edit here, never a silent drift. The definition
  // order is pinned too (deepEqual alone would not see it):
  // main routes, usual fallback, HLS-missing fallback, final
  // fallback.
  assert.deepEqual(Object.keys(CLIENTS), [
    'visionos',
    'android_vr',
    'android',
    'ios',
    'ios_producer',
  ]);
  assert.deepEqual(CLIENTS, {
    visionos: {
      clientIdHeader: '101',
      context: {
        clientName: 'VISIONOS',
        clientVersion: '1.02',
        deviceMake: 'Apple',
        deviceModel: 'RealityDevice17,1',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
        osName: 'visionOS',
        osVersion: '26.5.23O471',
        hl: 'en',
        gl: 'US',
      },
    },
    android_vr: {
      clientIdHeader: '28',
      context: {
        clientName: 'ANDROID_VR',
        clientVersion: '1.65.10',
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3',
        androidSdkVersion: 32,
        userAgent: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
        osName: 'Android',
        osVersion: '12L',
        hl: 'en',
        gl: 'US',
      },
    },
    android: {
      clientIdHeader: '3',
      context: {
        clientName: 'ANDROID',
        clientVersion: '20.10.38',
        androidSdkVersion: 30,
        userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip',
        osName: 'Android',
        osVersion: '11',
        hl: 'en',
        gl: 'US',
      },
    },
    ios: {
      clientIdHeader: '5',
      context: {
        clientName: 'IOS',
        clientVersion: '21.02.3',
        deviceMake: 'Apple',
        deviceModel: 'iPhone16,2',
        userAgent: 'com.google.ios.youtube/21.02.3 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
        osName: 'iPhone',
        osVersion: '18.3.2.22D82',
        hl: 'en',
        gl: 'US',
      },
    },
    ios_producer: {
      clientIdHeader: '92',
      context: {
        clientName: 'IOS_PRODUCER',
        clientVersion: '0.147.945',
        deviceMake: 'Apple',
        deviceModel: 'iPhone16,2',
        userAgent: 'com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
        osName: 'iPhone',
        osVersion: '18.3.2.22D82',
        hl: 'en',
        gl: 'US',
      },
    },
  });
});

test('client definitions are frozen constants', () => {
  assert.equal(Object.isFrozen(CLIENTS), true);
  for (const client of Object.values(CLIENTS)) {
    assert.equal(Object.isFrozen(client), true);
    assert.equal(Object.isFrozen(client.context), true);
  }
});
