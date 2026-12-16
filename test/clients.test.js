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

test('client definitions are pinned to their exact values', () => {
  // The client identities are load-bearing (coverage, tracks and
  // URL behaviour differ per client), so every field is pinned:
  // changing a version, user agent, device or locale must be a
  // deliberate edit here, never a silent drift.
  assert.deepEqual(CLIENTS, {
    "visionos": {
      "clientIdHeader": "101",
      "context": {
        "clientName": "VISIONOS",
        "clientVersion": "1.02",
        "deviceMake": "Apple",
        "deviceModel": "RealityDevice17,1",
        "userAgent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
        "osName": "visionOS",
        "osVersion": "26.5.23O471",
        "hl": "en",
        "gl": "US"
      }
    },
    "ios": {
      "clientIdHeader": "5",
      "context": {
        "clientName": "IOS",
        "clientVersion": "21.02.3",
        "deviceMake": "Apple",
        "deviceModel": "iPhone16,2",
        "userAgent": "com.google.ios.youtube/21.02.3 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        "osName": "iPhone",
        "osVersion": "18.3.2.22D82",
        "hl": "en",
        "gl": "US"
      }
    },
    "producer": {
      "clientIdHeader": "92",
      "context": {
        "clientName": "IOS_PRODUCER",
        "clientVersion": "0.147.945",
        "deviceMake": "Apple",
        "deviceModel": "iPhone16,2",
        "userAgent": "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        "osName": "iPhone",
        "osVersion": "18.3.2.22D82",
        "hl": "en",
        "gl": "US"
      }
    },
    "vr": {
      "clientIdHeader": "28",
      "context": {
        "clientName": "ANDROID_VR",
        "clientVersion": "1.65.10",
        "deviceMake": "Oculus",
        "deviceModel": "Quest 3",
        "androidSdkVersion": 32,
        "userAgent": "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
        "osName": "Android",
        "osVersion": "12L",
        "hl": "en",
        "gl": "US"
      }
    }
  });
});
