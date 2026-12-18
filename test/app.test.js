'use strict';
// HTTP handler tests: routing, validation, headers, gzip and
// disconnect handling.

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { createHandler } = require('../src/app');
const { httpError } = require('../src/errors');
const { EventEmitter } = require('node:events');

const { sleep, waitFor, waitForImmediate, raceTimeout } = require('../test-helpers/common');
const { mockRes, bodyCacheFields, payloadService } = require('../test-helpers/app');

test('unknown path -> 404 JSON error', async () => {
  const handle = createHandler(payloadService);
  const res = mockRes();
  await handle({ method: 'GET', url: '/nope?id=ABCDEFGHIJK', headers: {} }, res);
  assert.equal(res.code, 404);
  assert.equal(JSON.parse(res.body.toString()).error, 'not found');
});

test('missing id -> 400, malformed id -> 400', async () => {
  const handle = createHandler(payloadService);
  const res1 = mockRes();
  await handle({ method: 'GET', url: '/api/stream', headers: {} }, res1);
  assert.equal(res1.code, 400);
  const res2 = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=short', headers: {} }, res2);
  assert.equal(res2.code, 400);
});

test('happy path -> 200 with X-Cache and content type', async () => {
  const handle = createHandler(payloadService);
  const res = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res);
  assert.equal(res.code, 200);
  assert.equal(res.headers['X-Cache'], 'MISS');
  assert.ok(res.headers['Content-Type'].includes('application/json'));
  assert.equal(JSON.parse(res.body.toString()).id, 'ABCDEFGHIJK');
});

test('large payload + Accept-Encoding: gzip -> gzipped body', async () => {
  const big = { data: 'x'.repeat(5_000) };
  const handle = createHandler({ getStreams: async () => ({ payload: big, cached: true, complete: false, bodyCacheUntil: null, roundSeq: 1 }) });
  for (const header of ['gzip', 'GZIP', 'GZip', 'br, GZIP;q=0.5', '*']) {
    const res = mockRes();
    await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': header } }, res);
    assert.equal(res.code, 200);
    assert.equal(res.headers['Content-Encoding'], 'gzip', `Accept-Encoding: ${header} (coding names are case-insensitive)`);
    assert.equal(res.headers['X-Cache'], 'HIT');
    assert.deepEqual(JSON.parse(zlib.gunzipSync(res.body).toString()), big);
  }
});

test('service errors propagate their status code', async () => {
  const handle = createHandler({
    getStreams: async () => {
      throw httpError(403, 'login required');
    },
  });
  const res = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res);
  assert.equal(res.code, 403);
  assert.equal(JSON.parse(res.body.toString()).error, 'login required');
  assert.equal(res.headers['X-Cache'], 'MISS');

  // A cached-flagged error reports HIT.
  const cachedErr = createHandler({
    getStreams: async () => {
      const e = httpError(404, 'gone');
      e.cached = true;
      throw e;
    },
  });
  const resCached = mockRes();
  await cachedErr({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, resCached);
  assert.equal(resCached.code, 404);
  assert.equal(resCached.headers['X-Cache'], 'HIT');
});

test('non-GET method -> 405', async () => {
  const handle = createHandler(payloadService);
  const res = mockRes();
  await handle({ method: 'POST', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res);
  assert.equal(res.code, 405);
  assert.equal(res.headers.Allow, 'GET');
});

test('gzip;q=0 is honored: identity body', async () => {
  const big = { data: 'x'.repeat(5_000) };
  const handle = createHandler({ getStreams: async () => ({ payload: big, cached: false, complete: false, bodyCacheUntil: null, roundSeq: 1 }) });
  const res = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'GZIP;Q=0' } }, res);
  assert.equal(res.code, 200);
  assert.equal(res.headers['Content-Encoding'], undefined);
  assert.equal(res.headers['Content-Length'], res.body.length);
});

test('complete payloads are body-cached; the service is not re-asked', async () => {
  let calls = 0;
  const handle = createHandler(
    {
      getStreams: async () => {
        calls++;
        return { payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) }, cached: false, complete: true, ...bodyCacheFields() };
      },
    }
  );
  const res1 = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res1);
  assert.equal(res1.headers['X-Cache'], 'MISS');
  const res2 = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } }, res2);
  assert.equal(calls, 1);
  assert.equal(res2.headers['X-Cache'], 'HIT');
  assert.equal(res2.headers['Content-Encoding'], 'gzip'); // stored copy carries both forms

  // A partial payload with no deadline/token (this mock) is not
  // stored, so the next request re-asks. With both, a partial body
  // is stored for at most the 15s failure window (tested below).
  let partialCalls = 0;
  const partial = createHandler(
    {
      getStreams: async () => {
        partialCalls++;
        return { payload: { id: 'ABCDEFGHIJK' }, cached: false, complete: false, bodyCacheUntil: null, roundSeq: ++nextMockRoundSeq };
      },
    }
  );
  await partial({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  await partial({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  assert.equal(partialCalls, 2);

  // The body cache is bounded: with room for one entry, caching a
  // second video evicts the first, which is then re-asked.
  const asked = [];
  const bounded = createHandler(
    {
      getStreams: async (id) => {
        asked.push(id);
        return { payload: { id }, cached: false, complete: true, ...bodyCacheFields() };
      },
    },
    { bodyCacheMaxEntries: 1 }
  );
  await bounded({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  await bounded({ method: 'GET', url: '/api/stream?id=LMNOPQRSTUV', headers: {} }, mockRes());
  const evicted = mockRes();
  await bounded({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, evicted);
  assert.deepEqual(asked, ['ABCDEFGHIJK', 'LMNOPQRSTUV', 'ABCDEFGHIJK']);
  assert.equal(evicted.headers['X-Cache'], 'MISS');

  // A complete payload assembled from cached sources IS stored,
  // until the absolute deadline the service reports, so aged URLs
  // never get a restarted clock.
  let cachedCalls = 0;
  const fromCache = createHandler(
    {
      getStreams: async () => {
        cachedCalls++;
        return { payload: { id: 'ABCDEFGHIJK' }, cached: true, complete: true, ...bodyCacheFields() };
      },
    }
  );
  const cachedFirst = mockRes();
  await fromCache({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, cachedFirst);
  assert.equal(cachedFirst.headers['X-Cache'], 'HIT');
  await fromCache({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  assert.equal(cachedCalls, 1, 'complete cached-source payload is body-cached');

  // A near deadline bounds the stored body: after it lapses the
  // service is asked again.
  let shortCalls = 0;
  const shortLived = createHandler(
    {
      getStreams: async () => {
        shortCalls++;
        return { payload: { id: 'ABCDEFGHIJK' }, cached: false, complete: true, ...bodyCacheFields(250) };
      },
    }
  );
  await shortLived({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  await shortLived({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  assert.equal(shortCalls, 1, 'stored body serves inside its deadline');
  await sleep(320);
  await shortLived({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  assert.equal(shortCalls, 2, 'stored body expires at the deadline the service fixed');

  // A deadline already reached: nothing is stored.
  let deadCalls = 0;
  const dead = createHandler(
    {
      getStreams: async () => {
        deadCalls++;
        return { payload: { id: 'ABCDEFGHIJK' }, cached: false, complete: true, ...bodyCacheFields(0) };
      },
    }
  );
  await dead({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  await dead({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  assert.equal(deadCalls, 2);
});

test('client disconnect aborts the signal handed to the service', async () => {
  let seenSignal = null;
  const handle = createHandler({
    getStreams: (id, { signal } = {}) => {
      seenSignal = signal;
      return new Promise((resolve, reject) => {
        if (!signal) return; // never settles: the assertion below fails instead of hanging
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const req = new EventEmitter();
  req.method = 'GET';
  req.url = '/api/stream?id=ABCDEFGHIJK';
  req.headers = {};
  req.socket = new EventEmitter();
  const res = new EventEmitter();
  res.writeHead = () => {};
  res.end = () => {};
  const pending = handle(req, res);
  pending.catch(() => {});
  await waitFor(() => seenSignal, 'the service to receive an AbortSignal');
  assert.ok(seenSignal instanceof AbortSignal, 'service receives an AbortSignal');
  assert.equal(seenSignal.aborted, false);
  req.emit('aborted');
  req.emit('close');
  req.socket.emit('close');
  res.emit('close');
  await waitFor(() => seenSignal.aborted, 'the disconnect to propagate to the upstream round');
  assert.equal(seenSignal.aborted, true, 'disconnect propagates to the upstream round');
  await raceTimeout(pending, 1_000, undefined);
});

test('gzip q-value with spaces is honored and internal errors are generic', async () => {
  const big = { getStreams: async () => ({ payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) }, cached: false, complete: false, bodyCacheUntil: null, roundSeq: 1 }) };
  const handle = createHandler(big);
  const res = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip; q = 0' } }, res);
  assert.equal(res.headers['Content-Encoding'], undefined);
  assert.equal(res.headers.Vary, 'Accept-Encoding');
  const broken = createHandler({ getStreams: async () => { throw new Error('secret internals'); } });
  const res2 = mockRes();
  await broken({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res2);
  assert.equal(res2.code, 500);
  assert.equal(JSON.parse(res2.body.toString()).error, 'internal error');
});

test('Accept-Encoding: duplicate tokens resolve to the last, malformed q is ignored', async () => {
  const big = { data: 'x'.repeat(5_000) };
  const handle = createHandler({ getStreams: async () => ({ payload: big, cached: false, complete: false, bodyCacheUntil: null, roundSeq: 1 }) });
  const cases = [
    ['gzip;q=0, gzip', true], // last duplicate wins
    ['gzip, gzip;q=0', false],
    ['*;q=0, *', true],
    ['*, *;q=0', false],
    ['gzip;q=abc', false], // malformed q: entry ignored, no star to fall back on
    ['gzip;q=2', false], // q above 1 is not a qvalue
    ['gzip;q=-0.5', false],
    ['gzip;q=0, gzip;q=abc', false], // invalid entry does not override the valid refusal
    ['gzip;q=abc, gzip', true],
    ['*;q=0, gzip;q=0.5', true], // explicit gzip beats the star refusal
    ['gzip;q=0.000', false],
    ['gzip;q=1.000', true],
    ['br, *;q=0', false],
  ];
  for (const [header, gzipped] of cases) {
    const res = mockRes();
    await handle(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': header } },
      res
    );
    assert.equal(
      res.headers['Content-Encoding'],
      gzipped ? 'gzip' : undefined,
      `Accept-Encoding: ${header}`
    );
  }
});

test('gzip threshold boundary: 1024 bytes compresses, 1023 does not', async () => {
  // {"data":"..."} adds 11 bytes around the filler.
  for (const [filler, gzipped] of [[1013, true], [1012, false]]) {
    const payload = { data: 'x'.repeat(filler) };
    assert.equal(Buffer.byteLength(JSON.stringify(payload)), filler + 11);
    const handle = createHandler({ getStreams: async () => ({ payload, cached: false, complete: false, bodyCacheUntil: null, roundSeq: 1 }) });
    const res = mockRes();
    await handle(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
      res
    );
    assert.equal(res.headers['Content-Encoding'], gzipped ? 'gzip' : undefined);
  }
});

test('a plain response does not wait for gzip; concurrent gzip shares one compression', async () => {
  // Same payload object for both subscribers, as a coalesced round
  // hands out. The plain caller must be answered without the gzip
  // work; the gzip caller still gets the compressed body.
  const payload = { id: 'ABCDEFGHIJK', data: 'x'.repeat(200_000) };
  const handle = createHandler({
    getStreams: async () => ({ payload, cached: false, complete: false, bodyCacheUntil: null, roundSeq: 1 }),
  });
  const plainRes = mockRes();
  const gzipRes = mockRes();
  const plainDone = handle(
    { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} },
    plainRes
  );
  const gzipDone = handle(
    { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
    gzipRes
  );
  await plainDone;
  assert.equal(plainRes.code, 200);
  assert.equal(plainRes.headers['Content-Encoding'], undefined);
  await gzipDone;
  assert.equal(gzipRes.headers['Content-Encoding'], 'gzip');
  assert.deepEqual(JSON.parse(zlib.gunzipSync(gzipRes.body).toString()), payload);
});

test('a gzipped form landing after a plain-first store joins the byte charge', async () => {
  // One coalesced round for both callers: the plain caller stores
  // the body charged for the plain form alone, and the gzip form
  // landing afterwards must join the charge — here past the whole
  // byte budget, so the entry is evicted. Both orders are covered
  // (compression started after the store, and already in flight at
  // it); stubbing zlib.gzip makes the landing moment the test's.
  const originalGzip = zlib.gzip;
  for (const gzipFirst of [false, true]) {
    const payload = { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) };
    const fields = bodyCacheFields();
    let calls = 0;
    let releaseSecond;
    const secondGate = new Promise((r) => (releaseSecond = r));
    let releaseGzip = null;
    zlib.gzip = (buf, options, cb) => {
      releaseGzip = () => originalGzip(buf, options, cb);
    };
    try {
      const handle = createHandler(
        {
          getStreams: async () => {
            calls++;
            // The second caller waits for release, fixing the
            // store/compression order; both start back to back, so
            // both pass the stored-body check before either stores.
            if (calls === 2) await secondGate;
            return { payload, cached: false, complete: true, ...fields };
          },
        },
        // Room for the plain form's charge, not for both forms.
        { bodyCacheMaxBytes: 100_000 }
      );
      const plainRes = mockRes();
      const gzipRes = mockRes();
      const plainReq = { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} };
      const gzipReq = {
        method: 'GET',
        url: '/api/stream?id=ABCDEFGHIJK',
        headers: { 'accept-encoding': 'gzip' },
      };
      const waitForGzipStart = async () => {
        await waitForImmediate(() => releaseGzip, 'the gzip to start and be held');
        assert.ok(releaseGzip, 'compression started');
      };
      const first = gzipFirst ? handle(gzipReq, gzipRes) : handle(plainReq, plainRes);
      const second = gzipFirst ? handle(plainReq, plainRes) : handle(gzipReq, gzipRes);
      if (gzipFirst) {
        await waitForGzipStart(); // compression in flight, held
        releaseSecond();
        await second; // plain caller stores ahead of the landing
      } else {
        await first; // plain caller stores; gzip caller still gated
        assert.equal(releaseGzip, null, 'no compression started before the store');
        releaseSecond();
        await waitForGzipStart(); // the gzip caller starts it now
      }
      releaseGzip();
      await Promise.all([first, second]);
      assert.equal(plainRes.code, 200);
      assert.equal(plainRes.headers['Content-Encoding'], undefined);
      assert.equal(gzipRes.code, 200);
      assert.equal(gzipRes.headers['Content-Encoding'], 'gzip');
      assert.deepEqual(JSON.parse(zlib.gunzipSync(gzipRes.body).toString()), payload);
      // The landed form joined the charge and evicted the entry.
      const thirdRes = mockRes();
      await handle(plainReq, thirdRes);
      assert.equal(calls, 3, `gzipFirst=${gzipFirst}: landed gzip charge evicted the entry`);
      assert.equal(thirdRes.headers['X-Cache'], 'MISS');
    } finally {
      zlib.gzip = originalGzip;
    }
  }
});

test('a failing error response does not escape as an unhandled rejection', async () => {
  const handle = createHandler({
    getStreams: async () => {
      throw httpError(403, 'login required');
    },
  });
  const res = mockRes();
  res.writeHead = () => {
    throw new Error('headers already sent');
  };
  // Resolves (with no answer written) instead of rejecting.
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res);
  assert.equal(res.code, null, 'no status was written');
  assert.equal(res.body, null, 'no body was written');
});

test('a failing error response destroys the connection instead of leaving it', async () => {
  const handle = createHandler({
    getStreams: async () => {
      throw httpError(403, 'login required');
    },
  });
  const res = mockRes();
  let destroyed = 0;
  res.writeHead = () => {
    throw new Error('headers already sent');
  };
  res.destroy = () => {
    destroyed++;
  };
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res);
  assert.equal(destroyed, 1, 'the half-sent error response destroys its connection');
  // A destroy that itself throws is swallowed the same way.
  const res2 = mockRes();
  res2.writeHead = () => {
    throw new Error('headers already sent');
  };
  res2.destroy = () => {
    throw new Error('already gone');
  };
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res2);
});

test('HTTP contract: methods, paths, query handling, headers, no CORS', async () => {
  const seenIds = [];
  const handle = createHandler({
    getStreams: async (id) => {
      seenIds.push(id);
      return { payload: { id, streams: { video: [], audio: [] } }, cached: false, complete: false, bodyCacheUntil: null, roundSeq: 1 };
    },
  });
  const call = async (method, url, headers = {}) => {
    const res = mockRes();
    await handle({ method, url, headers }, res);
    return res;
  };

  // HEAD and OPTIONS are 405 like any non-GET, with Allow: GET.
  for (const method of ['HEAD', 'OPTIONS', 'POST', 'PUT', 'DELETE']) {
    const res = await call(method, '/api/stream?id=ABCDEFGHIJK');
    assert.equal(res.code, 405, method);
    assert.equal(res.headers.Allow, 'GET', method);
  }
  // Trailing slash and other paths are 404, whatever the method:
  // path is judged before method, method before id.
  assert.equal((await call('GET', '/api/stream/?id=ABCDEFGHIJK')).code, 404);
  assert.equal((await call('POST', '/nope')).code, 404);
  assert.equal((await call('POST', '/api/stream')).code, 405); // method before missing id
  assert.equal((await call('GET', '/api/stream?id=')).code, 400);
  assert.equal((await call('GET', '/api/stream?id=ABCDEFGHIJ')).code, 400); // 10 chars
  assert.equal((await call('GET', '/api/stream?id=ABCDEFGHIJKL')).code, 400); // 12 chars

  // The query is exactly id=<11-character id>: extra parameters,
  // a repeated id and a percent-encoded id are all 400.
  for (const url of [
    '/api/stream?foo=bar&id=ABCDEFGHIJK&quality=720p',
    '/api/stream?id=ABCDEFGHIJK&quality=720p',
    '/api/stream?id=ABCDEFGHIJK&id=LMNOPQRSTUV',
    '/api/stream?id=%41BCDEFGHIJK',
    '/api/stream?id=ABCDEFGHIJK#frag',
  ]) {
    assert.equal((await call('GET', url)).code, 400, url);
  }
  assert.deepEqual(seenIds, [], 'no malformed query reached the service');

  // The full header set on success, and no CORS headers anywhere.
  const ok = await call('GET', '/api/stream?id=ABCDEFGHIJK');
  assert.equal(ok.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(ok.headers['Cache-Control'], 'no-store');
  assert.equal(ok.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(ok.headers.Vary, 'Accept-Encoding');
  assert.equal(ok.headers['X-Cache'], 'MISS');
  assert.match(ok.headers['X-Response-Time'], /^\d+\.\dms$/);
  assert.equal(ok.headers['Content-Length'], ok.body.length);
  assert.equal(ok.headers['Content-Encoding'], undefined);
  assert.equal(ok.headers.Allow, undefined);
  for (const name of Object.keys(ok.headers)) {
    assert.ok(!/^access-control-/i.test(name), `no CORS header: ${name}`);
  }
  const err = await call('GET', '/nope');
  assert.equal(err.headers['Cache-Control'], 'no-store');
  assert.equal(err.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(err.headers.Vary, 'Accept-Encoding');
  assert.equal(err.headers['Content-Length'], err.body.length);
  assert.deepEqual(Object.keys(JSON.parse(err.body.toString())), ['error']);
});

test('Accept-Encoding: a malformed q parameter invalidates the entry', async () => {
  const big = { data: 'x'.repeat(5_000) };
  const handle = createHandler({ getStreams: async () => ({ payload: big, cached: false, complete: false, bodyCacheUntil: null, roundSeq: 1 }) });
  const cases = [
    ['gzip;q', false], // bare q, no value: not an unweighted acceptance
    ['gzip;q=', false],
    ['gzip;q==0.5', false],
    ['gzip;q=0.5;q=0', false], // repeated q: ambiguous entry
    ['*;q', false],
    ['gzip;q, *', true], // invalid gzip entry ignored; the star decides
    ['gzip;foo=bar', true], // non-q parameters are ignored
    ['gzip;qq=0', true], // qq is not q
    ['gzip; q=0.5', true],
  ];
  for (const [header, gzipped] of cases) {
    const res = mockRes();
    await handle(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': header } },
      res
    );
    assert.equal(
      res.headers['Content-Encoding'],
      gzipped ? 'gzip' : undefined,
      `Accept-Encoding: ${header}`
    );
  }
});

test('gzip failure falls back to plain, and a stored body does not retry it per hit', async () => {
  let gzipCalls = 0;
  const original = zlib.gzip;
  zlib.gzip = (buf, opts, cb) => {
    gzipCalls++;
    process.nextTick(() => cb(new Error('gzip exploded')));
  };
  try {
    let calls = 0;
    const handle = createHandler(
      {
        getStreams: async () => {
          calls++;
          return { payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) }, cached: false, complete: true, ...bodyCacheFields() };
        },
      }
    );
    const first = mockRes();
    await handle(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
      first
    );
    assert.equal(first.code, 200);
    assert.equal(first.headers['Content-Encoding'], undefined, 'plain fallback, no encoding header');
    assert.equal(JSON.parse(first.body.toString()).id, 'ABCDEFGHIJK');
    const afterFirst = gzipCalls;
    // Stored-body hits serve plain without re-attempting the
    // compression that already failed for this body.
    for (let i = 0; i < 3; i++) {
      const hit = mockRes();
      await handle(
        { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
        hit
      );
      assert.equal(hit.headers['X-Cache'], 'HIT');
      assert.equal(hit.headers['Content-Encoding'], undefined);
    }
    assert.equal(calls, 1);
    assert.equal(gzipCalls, afterFirst, 'failed gzip is not retried per stored-body hit');
  } finally {
    zlib.gzip = original;
  }
});

test('concurrent stored-body hits share one lazy gzip', async () => {
  let gzipCalls = 0;
  const original = zlib.gzip;
  zlib.gzip = (buf, opts, cb) => {
    gzipCalls++;
    setTimeout(() => original(buf, opts, cb), 30);
  };
  try {
    const handle = createHandler(
      {
        getStreams: async () => ({
          payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) },
          cached: false,
          complete: true,
          ...bodyCacheFields(),
        }),
      }
    );
    // First request is plain: the stored body has no gzipped form yet.
    await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
    assert.equal(gzipCalls, 0);
    const hits = [mockRes(), mockRes(), mockRes()];
    await Promise.all(
      hits.map((res) =>
        handle(
          { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
          res
        )
      )
    );
    assert.equal(gzipCalls, 1, 'one compression for every concurrent hit');
    for (const res of hits) {
      assert.equal(res.headers['Content-Encoding'], 'gzip');
      assert.equal(res.headers['X-Cache'], 'HIT');
    }
  } finally {
    zlib.gzip = original;
  }
});
