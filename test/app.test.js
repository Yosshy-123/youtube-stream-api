'use strict';
// HTTP handler tests: routing, validation, headers, gzip, and
// the stored-body cache (complete and partial payloads).

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { createHandler } = require('../src/app');
const { httpError } = require('../src/errors');

function mockRes() {
  return {
    code: null,
    headers: null,
    body: null,
    writeHead(code, headers) {
      this.code = code;
      this.headers = headers;
    },
    end(body) {
      this.body = body;
    },
  };
}

// Complete-payload mocks mint the service's absolute body-cache
// deadline and round sequence; partial mocks add a partialToken
// of their own (or a null deadline, which stores nothing).
let nextMockRoundSeq = 0;
const bodyCacheFields = (spanMs = 60_000) => ({
  bodyCacheUntil: Date.now() + spanMs,
  roundSeq: ++nextMockRoundSeq,
});

const okService = {
  getStreams: async () => ({ payload: { id: 'ABCDEFGHIJK', streams: { video: [], audio: [] } }, cached: false }),
};

test('unknown path -> 404 JSON error', async () => {
  const handle = createHandler(okService);
  const res = mockRes();
  await handle({ method: 'GET', url: '/nope?id=ABCDEFGHIJK', headers: {} }, res);
  assert.equal(res.code, 404);
  assert.equal(JSON.parse(res.body.toString()).error, 'not found');
});

test('missing id -> 400, malformed id -> 400', async () => {
  const handle = createHandler(okService);
  const res1 = mockRes();
  await handle({ method: 'GET', url: '/api/stream', headers: {} }, res1);
  assert.equal(res1.code, 400);
  const res2 = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=short', headers: {} }, res2);
  assert.equal(res2.code, 400);
});

test('happy path -> 200 with X-Cache and content type', async () => {
  const handle = createHandler(okService);
  const res = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res);
  assert.equal(res.code, 200);
  assert.equal(res.headers['X-Cache'], 'MISS');
  assert.match(res.headers['Content-Type'], /application\/json/);
  assert.equal(JSON.parse(res.body.toString()).id, 'ABCDEFGHIJK');
});

test('large payload + Accept-Encoding: gzip -> gzipped body', async () => {
  const big = { data: 'x'.repeat(5_000) };
  const handle = createHandler({ getStreams: async () => ({ payload: big, cached: true }) });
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
  const handle = createHandler(okService);
  const res = mockRes();
  await handle({ method: 'POST', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res);
  assert.equal(res.code, 405);
  assert.equal(res.headers.Allow, 'GET');
});

test('gzip;q=0 is honored: identity body', async () => {
  const big = { data: 'x'.repeat(5_000) };
  const handle = createHandler({ getStreams: async () => ({ payload: big, cached: false }) });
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
  await new Promise((r) => setTimeout(r, 320));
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
  const { EventEmitter } = require('events');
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
  const deadline = Date.now() + 10_000;
  while (!seenSignal && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(seenSignal instanceof AbortSignal, 'service receives an AbortSignal');
  assert.equal(seenSignal.aborted, false);
  req.emit('aborted');
  req.emit('close');
  req.socket.emit('close');
  res.emit('close');
  const abortDeadline = Date.now() + 10_000;
  while (!seenSignal.aborted && Date.now() < abortDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(seenSignal.aborted, true, 'disconnect propagates to the upstream round');
  await Promise.race([pending, new Promise((r) => setTimeout(r, 1_000))]);
});

test('gzip q-value with spaces is honored and internal errors are generic', async () => {
  const big = { getStreams: async () => ({ payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) }, cached: false, complete: false }) };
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
  const handle = createHandler({ getStreams: async () => ({ payload: big, cached: false }) });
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
    const handle = createHandler({ getStreams: async () => ({ payload, cached: false }) });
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
    getStreams: async () => ({ payload, cached: false, complete: false }),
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
        const deadline = Date.now() + 10_000;
        while (!releaseGzip && Date.now() < deadline) {
          await new Promise((r) => setImmediate(r));
        }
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
      return { payload: { id, streams: { video: [], audio: [] } }, cached: false, complete: false };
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

  // Extra query parameters are ignored; a repeated id keeps the first.
  const extra = await call('GET', '/api/stream?foo=bar&id=ABCDEFGHIJK&quality=720p');
  assert.equal(extra.code, 200);
  const dup = await call('GET', '/api/stream?id=ABCDEFGHIJK&id=LMNOPQRSTUV');
  assert.equal(dup.code, 200);
  assert.deepEqual(seenIds, ['ABCDEFGHIJK', 'ABCDEFGHIJK'], 'first id wins, extras ignored');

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
  const handle = createHandler({ getStreams: async () => ({ payload: big, cached: false }) });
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
  await new Promise((r) => setTimeout(r, 260));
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
    // The deadline 300ms out elapsed during the 900ms gzip:
    // nothing was stored, so the next request asks again.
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
  const http = require('http');
  const server = http.createServer(createHandler(okService));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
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
  await new Promise((r) => setTimeout(r, 700)); // A's body expires
  await call('DDDDDDDDDDD'); // store: prune must delete expired A first
  assert.equal((await call('BBBBBBBBBBB')).headers['X-Cache'], 'HIT', 'oldest live body survived');
  assert.equal((await call('CCCCCCCCCCC')).headers['X-Cache'], 'HIT');
  assert.equal((await call('DDDDDDDDDDD')).headers['X-Cache'], 'HIT');
  assert.deepEqual(asked, ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC', 'DDDDDDDDDDD']);
});

test('an older payload finishing serialization late never overwrites a newer stored body', async () => {
  let calls = 0;
  const handle = createHandler(
    {
      getStreams: async () => {
        calls++;
        return {
          payload: { id: 'ABCDEFGHIJK', version: calls, data: 'x'.repeat(5_000) },
          cached: false,
          complete: true,
          bodyCacheUntil: Date.now() + 60_000,
          roundSeq: calls, // the round's sequence, fixed by the service
        };
      },
    }
  );
  // Hold the first payload's gzip so its store lands after the
  // second payload's, even though it was handed over first.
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
    const deadline = Date.now() + 10_000;
    while (!releaseGzip && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    assert.ok(releaseGzip, 'first payload is held in gzip');
    // A newer payload for the same video stores first (plain: no gzip wait).
    const secondRes = mockRes();
    await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, secondRes);
    assert.equal(JSON.parse(secondRes.body.toString()).version, 2);
    releaseGzip();
    await first;
    assert.equal(JSON.parse(zlib.gunzipSync(firstRes.body).toString()).version, 1);
  } finally {
    zlib.gzip = originalGzip;
  }
  // The stored body is still the newer one.
  const thirdRes = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, thirdRes);
  assert.equal(thirdRes.headers['X-Cache'], 'HIT');
  assert.equal(JSON.parse(thirdRes.body.toString()).version, 2, 'older store did not overwrite');
  assert.equal(calls, 2);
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
      await new Promise((r) => setTimeout(r, 220));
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
  // VISIONOS refuses (403) while IOS + VR answer whole: the set
  // is complete and its body is cached. The background session
  // replacement then lands and deletes the VISIONOS failure
  // entry — but a complete body is not dropped for that, so the
  // next request is a body-cache HIT and nothing is re-fetched.
  const { createStreamService } = require('../src/service');
  const { createTtlCache } = require('../src/cache');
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
    negativeCacheMs: 15_000,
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
  const deadline = Date.now() + 10_000;
  while (!replacementLanded && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(replacementLanded, 'background replacement landed');
  await new Promise((r) => setTimeout(r, 30)); // deletion settles
  const fetchesBefore = fetches.length;
  const second = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, second);
  assert.equal(second.code, 200);
  assert.equal(second.headers['X-Cache'], 'HIT', 'complete body survives the replacement');
  assert.equal(fetches.length, fetchesBefore, 'no route was re-fetched');
  assert.equal(second.body.toString(), first.body.toString());
});

test('absolute-form request target routes by its pathname and query; asterisk-form is 404', async () => {
  const handle = createHandler(okService);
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
  const handle = createHandler(okService);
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
