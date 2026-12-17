'use strict';
// HTTP handler tests: the stored-body cache (complete and
// partial payloads, deadlines, eviction).

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { createHandler } = require('../src/app');
const { httpError } = require('../src/errors');

const http = require('http');
const { createStreamService } = require('../src/service');
const { createTtlCache } = require('../src/cache');
const { sleep, listen, waitFor } = require('../test-helpers/common');
const { mockRes, bodyCacheFields, payloadService } = require('../test-helpers/app');

test('partial payloads are body-cached only inside their window and token', async () => {
  let calls = 0;
  let current = true;
  const service = {
    getStreams: async () => {
      calls++;
      return {
        payload: { id: 'ABCDEFGHIJK', streams: { video: [], audio: [] } },
        cached: false,
        complete: false,
        ...bodyCacheFields(),
        partialToken: 7,
      };
    },
    isPartialCacheCurrent: (token) => current && token === 7,
  };
  const handle = createHandler(service);
  const first = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, first);
  assert.equal(first.headers['X-Cache'], 'MISS');
  const second = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, second);
  assert.equal(second.headers['X-Cache'], 'HIT');
  assert.equal(calls, 1, 'partial body serves inside its window');
  // A landed session replacement invalidates the token: the stored
  // partial body is dropped and the service is asked again.
  current = false;
  const third = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, third);
  assert.equal(third.headers['X-Cache'], 'MISS');
  assert.equal(calls, 2);

  // The partial window itself bounds the stored body.
  let shortCalls = 0;
  const short = createHandler(
    {
      getStreams: async () => {
        shortCalls++;
        return {
          payload: { id: 'ABCDEFGHIJK' },
          cached: false,
          complete: false,
          ...bodyCacheFields(200),
          partialToken: 1,
        };
      },
      isPartialCacheCurrent: () => true,
    }
  );
  await short({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  await short({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  assert.equal(shortCalls, 1);
  await sleep(260);
  await short({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  assert.equal(shortCalls, 2, 'partial body expires with the failure window');
});

test('body-cache deadline is the service absolute moment: gzip time does not extend it', async () => {
  const original = zlib.gzip;
  zlib.gzip = (buf, opts, cb) => setTimeout(() => original(buf, opts, cb), 900);
  try {
    let calls = 0;
    const handle = createHandler(
      {
        getStreams: async () => {
          calls++;
          return {
            payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) },
            cached: false,
            complete: true,
            ...bodyCacheFields(300),
          };
        },
      }
    );
    const first = mockRes();
    await handle(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
      first
    );
    assert.equal(first.code, 200);
    // The plain body was stored before the gzip wait, but the
    // deadline 300ms out elapsed during the 900ms gzip, so it
    // is already expired and the next request asks again.
    const second = mockRes();
    await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, second);
    assert.equal(calls, 2);
    assert.equal(second.headers['X-Cache'], 'MISS');
  } finally {
    zlib.gzip = original;
  }
});

test('a stored-body hit re-checks expiry and partial token after waiting for gzip', async () => {
  const original = zlib.gzip;
  zlib.gzip = (buf, opts, cb) => setTimeout(() => original(buf, opts, cb), 900);
  try {
    // Expiry passes during the lazy gzip: fall through to service.
    let calls = 0;
    const expiring = createHandler(
      {
        getStreams: async () => {
          calls++;
          return {
            payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) },
            cached: false,
            complete: true,
            ...bodyCacheFields(300),
          };
        },
      }
    );
    await expiring({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
    const hit = mockRes();
    await expiring(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
      hit
    );
    assert.equal(calls, 2, 'expired during gzip: the service was asked again');
    assert.equal(hit.headers['X-Cache'], 'MISS');

    // Partial token invalidated during the lazy gzip: same.
    let partialCalls = 0;
    let current = true;
    const partial = createHandler(
      {
        getStreams: async () => {
          partialCalls++;
          return {
            payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) },
            cached: false,
            complete: false,
            ...bodyCacheFields(),
            partialToken: { id: 'ABCDEFGHIJK', generation: 1 },
          };
        },
        isPartialCacheCurrent: () => current,
      }
    );
    await partial({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
    setTimeout(() => {
      current = false; // a background replacement lands mid-gzip
    }, 200);
    const partialHit = mockRes();
    await partial(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
      partialHit
    );
    assert.equal(partialCalls, 2, 'token went stale during gzip: the service was asked again');
    assert.equal(partialHit.headers['X-Cache'], 'MISS');
  } finally {
    zlib.gzip = original;
  }
});

test('real HTTP HEAD gets 405 headers and no body', async (t) => {
  const server = http.createServer(createHandler(payloadService));
  await listen(server);
  t.after(() => server.close());
  const { status, headers, body } = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: server.address().port, method: 'HEAD', path: '/api/stream?id=ABCDEFGHIJK' },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 405);
  assert.equal(headers.allow, 'GET');
  assert.equal(body, '', 'HEAD responses carry no body on the wire');
});

test('body cache boundary: 1024 entries fit, the 1025th evicts the least recently used', async () => {
  const asked = [];
  const handle = createHandler(
    {
      getStreams: async (id) => {
        asked.push(id);
        return { payload: { id }, cached: false, complete: true, ...bodyCacheFields() };
      },
    },
    // Count cap in isolation: at the default 64MiB byte budget,
    // the minimum per-body charge binds first (checked below).
    { bodyCacheMaxBytes: 256 * 1024 * 1024 }
  );
  const idOf = (i) => String(i).padStart(11, '0');
  const call = async (i) => {
    const res = mockRes();
    await handle({ method: 'GET', url: `/api/stream?id=${idOf(i)}`, headers: {} }, res);
    return res;
  };
  for (let i = 0; i < 1024; i++) await call(i);
  assert.equal(asked.length, 1024);
  // All 1024 fit: the first is still served from the body cache
  // (and becomes most-recently-used by the hit).
  assert.equal((await call(0)).headers['X-Cache'], 'HIT');
  assert.equal(asked.length, 1024);
  // The 1025th body evicts the least recently used entry (id 1,
  // since id 0 was just touched), not id 0.
  await call(1024);
  assert.equal(asked.length, 1025);
  assert.equal((await call(0)).headers['X-Cache'], 'HIT', 'touched entry survived the 1025th store');
  assert.equal((await call(2)).headers['X-Cache'], 'HIT');
  assert.equal(asked.length, 1025);
  assert.equal((await call(1)).headers['X-Cache'], 'MISS', 'least recently used entry was evicted');
  assert.equal(asked.length, 1026);

  // At the defaults (1024 entries, 64MiB), a minimum-charge body
  // costs 65,536 + 128 bytes, so the byte budget binds at 1022
  // such bodies, before the count cap.
  const askedDefault = [];
  const handleDefault = createHandler({
    getStreams: async (id) => {
      askedDefault.push(id);
      return { payload: { id }, cached: false, complete: true, ...bodyCacheFields() };
    },
  });
  const callDefault = async (i) => {
    const res = mockRes();
    await handleDefault({ method: 'GET', url: `/api/stream?id=${idOf(i)}`, headers: {} }, res);
    return res;
  };
  for (let i = 0; i < 1022; i++) await callDefault(i);
  assert.equal((await callDefault(0)).headers['X-Cache'], 'HIT', '1022 minimum-charge bodies fit the byte budget');
  await callDefault(1022); // one more body crosses 64MiB: id 1, the LRU entry, goes
  assert.equal((await callDefault(0)).headers['X-Cache'], 'HIT');
  assert.equal((await callDefault(1)).headers['X-Cache'], 'MISS', 'byte budget evicted before the count cap');
});

test('pruneBodies actually deletes expired bodies before any live entry is evicted', async () => {
  const asked = [];
  const handle = createHandler(
    {
      getStreams: async (id) => {
        asked.push(id);
        return {
          payload: { id },
          cached: false,
          complete: true,
          // The first video's body lives only briefly; the rest long.
          ...bodyCacheFields(id === 'AAAAAAAAAAA' ? 400 : 60_000),
        };
      },
    },
    { bodyCacheMaxEntries: 3 }
  );
  const call = async (id) => {
    const res = mockRes();
    await handle({ method: 'GET', url: `/api/stream?id=${id}`, headers: {} }, res);
    return res;
  };
  await call('AAAAAAAAAAA'); // short-lived
  await call('BBBBBBBBBBB');
  await call('CCCCCCCCCCC');
  // Touch the short-lived body so it is the newest entry: if the
  // store below merely evicted the oldest, B would go instead.
  assert.equal((await call('AAAAAAAAAAA')).headers['X-Cache'], 'HIT');
  await sleep(700); // A's body expires
  await call('DDDDDDDDDDD'); // store: prune must delete expired A first
  assert.equal((await call('BBBBBBBBBBB')).headers['X-Cache'], 'HIT', 'oldest live body survived');
  assert.equal((await call('CCCCCCCCCCC')).headers['X-Cache'], 'HIT');
  assert.equal((await call('DDDDDDDDDDD')).headers['X-Cache'], 'HIT');
  assert.deepEqual(asked, ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC', 'DDDDDDDDDDD']);
});

test('a gzip-first request stores the plain body before gzip finishes', async () => {
  let calls = 0;
  const handle = createHandler({
    getStreams: async () => {
      calls++;
      return {
        payload: { id: 'ABCDEFGHIJK', version: calls, data: 'x'.repeat(5_000) },
        cached: false,
        complete: true,
        bodyCacheUntil: Date.now() + 60_000,
        roundSeq: calls,
      };
    },
  });
  // Hold the first payload's gzip: while it is still running, a
  // repeat request must already be a body-cache hit on the
  // stored plain body, not a second round for the same video.
  const originalGzip = zlib.gzip;
  let releaseGzip = null;
  zlib.gzip = (buf, options, cb) => {
    releaseGzip = () => originalGzip(buf, options, cb);
  };
  try {
    const firstRes = mockRes();
    const first = handle(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
      firstRes
    );
    await waitFor(() => releaseGzip, 'the gzip to start and be held');
    const secondRes = mockRes();
    await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, secondRes);
    assert.equal(secondRes.headers['X-Cache'], 'HIT');
    assert.equal(JSON.parse(secondRes.body.toString()).version, 1);
    assert.equal(calls, 1, 'no second round while the first gzip is held');
    releaseGzip();
    await first;
    assert.equal(JSON.parse(zlib.gunzipSync(firstRes.body).toString()).version, 1);
  } finally {
    zlib.gzip = originalGzip;
  }
});

test('an older round returning late never overwrites a newer stored body', async () => {
  let calls = 0;
  let releaseFirst = null;
  const firstGate = new Promise((r) => (releaseFirst = r));
  const handle = createHandler({
    getStreams: async () => {
      calls++;
      const version = calls;
      // The first round returns after the second has stored.
      if (version === 1) await firstGate;
      return {
        payload: { id: 'ABCDEFGHIJK', version, data: 'x'.repeat(5_000) },
        cached: false,
        complete: true,
        bodyCacheUntil: Date.now() + 60_000,
        roundSeq: version, // the round's sequence, fixed by the service
      };
    },
  });
  const firstRes = mockRes();
  const first = handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, firstRes);
  await waitFor(() => calls === 1, 'the first round to start');
  const secondRes = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, secondRes);
  assert.equal(JSON.parse(secondRes.body.toString()).version, 2);
  releaseFirst();
  await first;
  assert.equal(JSON.parse(firstRes.body.toString()).version, 1);
  // The stored body is still the newer one: the older round's
  // late store was refused by the sequence guard.
  const thirdRes = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, thirdRes);
  assert.equal(thirdRes.headers['X-Cache'], 'HIT');
  assert.equal(JSON.parse(thirdRes.body.toString()).version, 2, 'older store did not overwrite');
  assert.equal(calls, 2);
});

test('a failed gzip is recorded: later hits serve plain without retrying compression', async () => {
  let calls = 0;
  let gzipCalls = 0;
  const handle = createHandler({
    getStreams: async () => {
      calls++;
      return {
        payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) },
        cached: false,
        complete: true,
        bodyCacheUntil: Date.now() + 60_000,
        roundSeq: calls,
      };
    },
  });
  const originalGzip = zlib.gzip;
  zlib.gzip = (buf, options, cb) => {
    gzipCalls++;
    cb(new Error('compression exploded'));
  };
  try {
    // First request plain: stored without compression.
    const first = mockRes();
    await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, first);
    assert.equal(first.code, 200);
    // A gzip hit attempts the lazy compression once, fails,
    // and serves the plain body.
    const second = mockRes();
    await handle(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
      second
    );
    assert.equal(second.headers['X-Cache'], 'HIT');
    assert.equal(second.headers['Content-Encoding'], undefined);
    assert.equal(gzipCalls, 1);
    // Later gzip hits serve plain at once: the failure is
    // recorded on the entry, not retried per hit.
    const third = mockRes();
    await handle(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
      third
    );
    assert.equal(third.headers['X-Cache'], 'HIT');
    assert.equal(third.headers['Content-Encoding'], undefined);
    assert.equal(gzipCalls, 1, 'compression not retried after a recorded failure');
    assert.equal(calls, 1);
  } finally {
    zlib.gzip = originalGzip;
  }
});

test('the body deadline is stored as given: handover delay does not extend it', async () => {
  // The service fixed the deadline 150ms out, then the handover
  // itself took 220ms. Stored as given, the deadline has already
  // passed and nothing is kept; re-anchoring a span at receipt
  // would wrongly keep the body for another 150ms.
  let calls = 0;
  const handle = createHandler({
    getStreams: async () => {
      calls++;
      const fields = bodyCacheFields(150);
      await sleep(220);
      return { payload: { id: 'ABCDEFGHIJK' }, cached: false, complete: true, ...fields };
    },
  });
  const first = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, first);
  assert.equal(first.code, 200);
  const second = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, second);
  assert.equal(calls, 2, 'deadline passed during handover: the service was asked again');
  assert.equal(second.headers['X-Cache'], 'MISS');
});

test('integration: a complete set stays body-cached after the background replacement lands', async () => {
  // VISIONOS refuses (403) while IOS + ANDROID_VR answer whole: the set
  // is complete and its body is cached. The background session
  // replacement then lands and deletes the VISIONOS failure
  // entry — but a complete body is not dropped for that, so the
  // next request is a body-cache HIT and nothing is re-fetched.
  const bothGroups = (name) => ({
    playabilityStatus: { status: 'OK' },
    videoDetails: { title: 'T', lengthSeconds: '60' },
    streamingData: {
      expiresInSeconds: 21540,
      adaptiveFormats: [
        { itag: name === 'ANDROID_VR' ? 248 : 137, mimeType: 'video/mp4; codecs="avc1.64002a"', url: 'https://x.example.com/v', width: 1920, height: 1080, qualityLabel: '1080p' },
        { itag: 251, mimeType: 'audio/webm; codecs="opus"', url: 'https://x.example.com/a', bitrate: 140_000, audioSampleRate: '48000' },
      ],
    },
  });
  const fetches = [];
  let releaseReplacement;
  const replacementGate = new Promise((r) => (releaseReplacement = r));
  let replacementLanded = false;
  const service = createStreamService({
    fetchPlayer: async (id, client, resolveSession) => {
      await resolveSession(); // production player resolves at fetch start
      const name = client.context.clientName;
      fetches.push(name);
      if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return bothGroups(name);
    },
    cache: createTtlCache({ ttlMs: 60_000, maxEntries: 100 }),
    session: {
      get: async () => ({ visitorId: 'v1', cookie: 'VISITOR_INFO1_LIVE=v1' }),
      refresh: async () => {
        await replacementGate; // lands only when released below
        replacementLanded = true;
        return { visitorId: 'v2', cookie: 'VISITOR_INFO1_LIVE=v2' };
      },
    },
    retryDelaysMs: [0, 0],
    refusalCooldownMs: 0,
    failureCacheMs: 15_000,
    goneCacheMs: 60_000,
    bodyCacheTtlMs: 60_000,
  });
  const handle = createHandler(service);
  const first = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, first);
  assert.equal(first.code, 200);
  assert.equal(first.headers['X-Cache'], 'MISS');
  assert.deepEqual(fetches.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);
  // Let the background replacement land (deleting the VISIONOS
  // failure entry), then ask again.
  releaseReplacement();
  await waitFor(() => replacementLanded, 'the background replacement to land');
  assert.ok(replacementLanded, 'background replacement landed');
  await sleep(30); // deletion settles
  const fetchesBefore = fetches.length;
  const second = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, second);
  assert.equal(second.code, 200);
  assert.equal(second.headers['X-Cache'], 'HIT', 'complete body survives the replacement');
  assert.equal(fetches.length, fetchesBefore, 'no route was re-fetched');
  assert.equal(second.body.toString(), first.body.toString());
});

test('absolute-form request target routes by its pathname and query; asterisk-form is 404', async () => {
  const handle = createHandler(payloadService);
  for (const url of [
    'http://localhost:8080/api/stream?id=ABCDEFGHIJK',
    'https://example.com/api/stream?id=ABCDEFGHIJK&extra=1',
    'http://user:pass@proxy.example.com:3128/api/stream?id=ABCDEFGHIJK',
  ]) {
    const res = mockRes();
    await handle({ method: 'GET', url, headers: {} }, res);
    assert.equal(res.code, 200, url);
    assert.equal(JSON.parse(res.body.toString()).id, 'ABCDEFGHIJK');
  }
  // Absolute-form naming another path, a malformed absolute-form,
  // and asterisk-form are all unknown paths: 404, never routed.
  for (const url of [
    'http://localhost:8080/nope?id=ABCDEFGHIJK',
    'http://localhost:8080/api/stream/?id=ABCDEFGHIJK',
    'http://[::1/api/stream?id=ABCDEFGHIJK',
    '*',
  ]) {
    const res = mockRes();
    await handle({ method: 'GET', url, headers: {} }, res);
    assert.equal(res.code, 404, url);
  }
  // Only http/https name the endpoint in absolute form: another
  // scheme is an unknown path even when its path matches, while
  // the scheme's letter case does not matter.
  for (const url of [
    'ftp://localhost:8080/api/stream?id=ABCDEFGHIJK',
    'ws://localhost:8080/api/stream?id=ABCDEFGHIJK',
    'file:///api/stream?id=ABCDEFGHIJK',
  ]) {
    const res = mockRes();
    await handle({ method: 'GET', url, headers: {} }, res);
    assert.equal(res.code, 404, url);
  }
  const upper = mockRes();
  await handle({ method: 'GET', url: 'HTTP://localhost:8080/api/stream?id=ABCDEFGHIJK', headers: {} }, upper);
  assert.equal(upper.code, 200, 'scheme case is not significant');
  // A fragment is not part of a request target: both forms refuse
  // it the same way (404), wherever it sits, instead of the
  // absolute form dropping it and the origin form routing on it.
  for (const url of [
    '/api/stream?id=ABCDEFGHIJK#frag',
    '/api/stream#frag?id=ABCDEFGHIJK',
    'http://localhost:8080/api/stream?id=ABCDEFGHIJK#frag',
    'http://localhost:8080/api/stream#frag?id=ABCDEFGHIJK',
  ]) {
    const res = mockRes();
    await handle({ method: 'GET', url, headers: {} }, res);
    assert.equal(res.code, 404, url);
  }
  // A dot segment in the absolute form's raw path is an unknown
  // path, even though the URL parser would normalize it onto the
  // endpoint: every spelling, "%2e" included, answers 404 like
  // the same path in origin form.
  for (const url of [
    'http://localhost:8080/x/../api/stream?id=ABCDEFGHIJK',
    'http://localhost:8080/./api/stream?id=ABCDEFGHIJK',
    'http://localhost:8080/api/./stream?id=ABCDEFGHIJK',
    'http://localhost:8080/%2e%2e/api/stream?id=ABCDEFGHIJK',
    'http://localhost:8080/%2E/api/stream?id=ABCDEFGHIJK',
    'http://localhost:8080/api/%2e/stream?id=ABCDEFGHIJK',
    'http://localhost:8080/x/.%2e/api/stream?id=ABCDEFGHIJK',
    'http://localhost:8080/x/%2e./api/stream?id=ABCDEFGHIJK',
    'http://localhost:8080\\..\\api\\stream?id=ABCDEFGHIJK',
  ]) {
    const res = mockRes();
    await handle({ method: 'GET', url, headers: {} }, res);
    assert.equal(res.code, 404, url);
  }
  // Method is still judged after the path, absolute-form included.
  const res405 = mockRes();
  await handle({ method: 'POST', url: 'http://localhost:8080/api/stream?id=ABCDEFGHIJK', headers: {} }, res405);
  assert.equal(res405.code, 405);
  const res400 = mockRes();
  await handle({ method: 'GET', url: 'http://localhost:8080/api/stream?id=short', headers: {} }, res400);
  assert.equal(res400.code, 400);
});

test('a large error body is gzipped like a large payload', async () => {
  const message = 'x'.repeat(5_000);
  const handle = createHandler({
    getStreams: async () => {
      throw httpError(502, message);
    },
  });
  const res = mockRes();
  await handle(
    { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
    res
  );
  assert.equal(res.code, 502);
  assert.equal(res.headers['Content-Encoding'], 'gzip');
  assert.equal(JSON.parse(zlib.gunzipSync(res.body).toString()).error, message);
  // Without gzip acceptance the same error stays plain.
  const plain = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, plain);
  assert.equal(plain.headers['Content-Encoding'], undefined);
  assert.equal(JSON.parse(plain.body.toString()).error, message);
});

test('a GET carrying an unread body closes the connection after the response', async () => {
  // The body is never consumed; left on a keep-alive socket its
  // bytes would be parsed as the next request. The response
  // therefore carries Connection: close and the socket is not
  // kept alive — on the success path and on errors alike.
  const handle = createHandler(payloadService);
  for (const headers of [{ 'content-length': '5' }, { 'transfer-encoding': 'chunked' }]) {
    const res = mockRes();
    await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers }, res);
    assert.equal(res.code, 200);
    assert.equal(res.headers.Connection, 'close');
    assert.equal(res.shouldKeepAlive, false);
  }
  const errRes = mockRes();
  await handle(
    { method: 'GET', url: '/nope', headers: { 'content-length': '5' } },
    errRes
  );
  assert.equal(errRes.code, 404);
  assert.equal(errRes.headers.Connection, 'close');
  assert.equal(errRes.shouldKeepAlive, false);
  // A plain GET without a body keeps the connection reusable.
  const plain = mockRes();
  await handle(
    { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'content-length': '0' } },
    plain
  );
  assert.equal(plain.code, 200);
  assert.equal(plain.headers.Connection, undefined);
});

test('body cache byte budget evicts oldest bodies under the count cap', async () => {
  let calls = 0;
  const service = {
    getStreams: async (id) => {
      calls++;
      return {
        payload: { id, data: 'x'.repeat(2_000) },
        cached: false,
        complete: true,
        ...bodyCacheFields(),
      };
    },
  };
  // Each body charges a 64KiB slab; the budget fits two, not three.
  const handle = createHandler(service, { bodyCacheMaxBytes: 150_000 });
  const get = async (id) => {
    const res = mockRes();
    await handle({ method: 'GET', url: `/api/stream?id=${id}`, headers: {} }, res);
    assert.equal(res.code, 200);
    return res.headers['X-Cache'];
  };
  assert.equal(await get('AAAAAAAAAAA'), 'MISS');
  assert.equal(await get('BBBBBBBBBBB'), 'MISS');
  assert.equal(await get('CCCCCCCCCCC'), 'MISS'); // evicts A by bytes
  assert.equal(calls, 3);
  assert.equal(await get('BBBBBBBBBBB'), 'HIT');
  assert.equal(await get('CCCCCCCCCCC'), 'HIT');
  assert.equal(await get('AAAAAAAAAAA'), 'MISS', 'the oldest body was evicted by the byte budget');
});

test('a body larger than the whole byte budget is served but not stored', async () => {
  let calls = 0;
  const service = {
    getStreams: async (id) => {
      calls++;
      return {
        payload: { id, data: 'x'.repeat(10_000) },
        cached: false,
        complete: true,
        ...bodyCacheFields(),
      };
    },
  };
  const handle = createHandler(service, { bodyCacheMaxBytes: 5_000 });
  for (let i = 0; i < 2; i++) {
    const res = mockRes();
    await handle({ method: 'GET', url: '/api/stream?id=AAAAAAAAAAA', headers: {} }, res);
    assert.equal(res.code, 200);
    assert.equal(res.headers['X-Cache'], 'MISS');
  }
  assert.equal(calls, 2, 'the oversized body is never replayed from cache');
});

test('abnormally long Accept-Encoding and request target are not parsed', async () => {
  const big = { data: 'x'.repeat(5_000) };
  const handle = createHandler({ getStreams: async () => ({ payload: big, cached: true }) });
  const res = mockRes();
  await handle(
    {
      method: 'GET',
      url: '/api/stream?id=ABCDEFGHIJK',
      headers: { 'accept-encoding': `gzip, ${'*;q=0,'.repeat(100)}` },
    },
    res
  );
  assert.equal(res.code, 200);
  assert.equal(res.headers['Content-Encoding'], undefined, 'over-long header is not interpreted');
  const resLong = mockRes();
  await handle(
    { method: 'GET', url: `/api/stream?id=ABCDEFGHIJK&x=${'y'.repeat(3_000)}`, headers: {} },
    resLong
  );
  assert.equal(resLong.code, 404, 'over-long request target names no endpoint');
});
