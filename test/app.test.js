'use strict';
// HTTP handler tests: routing, validation, headers, gzip.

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
        return { payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) }, cached: false, complete: true };
      },
    },
    { bodyCacheTtlMs: 60_000 }
  );
  const res1 = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, res1);
  assert.equal(res1.headers['X-Cache'], 'MISS');
  const res2 = mockRes();
  await handle({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } }, res2);
  assert.equal(calls, 1);
  assert.equal(res2.headers['X-Cache'], 'HIT');
  assert.equal(res2.headers['Content-Encoding'], 'gzip'); // stored copy carries both forms

  // Partial payloads are never body-cached: the next request must be
  // free to complete them.
  let partialCalls = 0;
  const partial = createHandler(
    {
      getStreams: async () => {
        partialCalls++;
        return { payload: { id: 'ABCDEFGHIJK' }, cached: false, complete: false };
      },
    },
    { bodyCacheTtlMs: 60_000 }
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
        return { payload: { id }, cached: false, complete: true };
      },
    },
    { bodyCacheTtlMs: 60_000, bodyCacheMaxEntries: 1 }
  );
  await bounded({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  await bounded({ method: 'GET', url: '/api/stream?id=LMNOPQRSTUV', headers: {} }, mockRes());
  const evicted = mockRes();
  await bounded({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, evicted);
  assert.deepEqual(asked, ['ABCDEFGHIJK', 'LMNOPQRSTUV', 'ABCDEFGHIJK']);
  assert.equal(evicted.headers['X-Cache'], 'MISS');

  // A complete payload assembled from cached sources is not stored:
  // its URLs are already aged, and storing would restart the body
  // TTL on them.
  let cachedCalls = 0;
  const fromCache = createHandler(
    {
      getStreams: async () => {
        cachedCalls++;
        return { payload: { id: 'ABCDEFGHIJK' }, cached: true, complete: true };
      },
    },
    { bodyCacheTtlMs: 60_000 }
  );
  await fromCache({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  await fromCache({ method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: {} }, mockRes());
  assert.equal(cachedCalls, 2);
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
  const deadline = Date.now() + 2_000;
  while (!seenSignal && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(seenSignal instanceof AbortSignal, 'service receives an AbortSignal');
  assert.equal(seenSignal.aborted, false);
  req.emit('aborted');
  req.emit('close');
  req.socket.emit('close');
  res.emit('close');
  const abortDeadline = Date.now() + 2_000;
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
