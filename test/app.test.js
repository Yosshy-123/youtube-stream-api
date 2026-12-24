'use strict';
// HTTP handler tests: routing, validation, headers, gzip and
// disconnect handling.

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { httpError } = require('../src/errors');
const { sleep, waitFor, raceTimeout } = require('../test-helpers/common');
const {
  stubRes,
  serviceResult,
  stubService,
  bodyCacheFields,
  bigPayload,
  bigPayloadService,
  makeHandler,
  callHandler,
} = require('../test-helpers/app');

test('large payload gzips for any case spelling of gzip and for the star', async () => {
  const handle = makeHandler(bigPayloadService({ cached: true }));
  for (const header of ['gzip', 'GZIP', 'GZip', '*']) {
    const res = stubRes();
    await callHandler(handle, { headers: { 'accept-encoding': header }, res });
    assert.equal(res.code, 200);
    assert.equal(res.headers['Content-Encoding'], 'gzip', `Accept-Encoding: ${header} (coding names are case-insensitive)`);
    assert.equal(res.headers['X-Cache'], 'HIT');
    assert.deepEqual(JSON.parse(zlib.gunzipSync(res.body).toString()), bigPayload());
  }
});

test('service errors propagate their status; an unshaped error is a generic 500', async () => {
  const handle = makeHandler(
    stubService(async () => {
      throw httpError(403, 'login required');
    })
  );
  const res = stubRes();
  await callHandler(handle, { res });
  assert.equal(res.code, 403);
  assert.equal(JSON.parse(res.body.toString()).error, 'login required');
  assert.equal(res.headers['X-Cache'], 'MISS');

  // A cached-flagged error reports HIT.
  const cachedErr = makeHandler(
    stubService(async () => {
      const e = httpError(404, 'gone');
      e.cached = true;
      throw e;
    })
  );
  const resCached = stubRes();
  await callHandler(cachedErr, { res: resCached });
  assert.equal(resCached.code, 404);
  assert.equal(resCached.headers['X-Cache'], 'HIT');

  // An error without an HTTP code never leaks its message.
  const broken = makeHandler(
    stubService(async () => {
      throw new Error('secret internals');
    })
  );
  const resBroken = await callHandler(broken);
  assert.equal(resBroken.code, 500);
  assert.equal(JSON.parse(resBroken.body.toString()).error, 'internal error');
});

test('body-cache storage: complete stored, partial without deadline not, bounds and deadline honored', async () => {
  let calls = 0;
  const handle = makeHandler(
    stubService(async () => {
      calls++;
      return serviceResult({
        payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) },
        ...bodyCacheFields(),
      });
    })
  );
  const res1 = stubRes();
  await callHandler(handle, { res: res1 });
  assert.equal(res1.headers['X-Cache'], 'MISS');
  const res2 = stubRes();
  await callHandler(handle, { headers: { 'accept-encoding': 'gzip' }, res: res2 });
  assert.equal(calls, 1);
  assert.equal(res2.headers['X-Cache'], 'HIT');
  assert.equal(res2.headers['Content-Encoding'], 'gzip'); // stored copy carries both forms

  // A partial payload with no deadline/token is not stored, so
  // the next request re-asks. With both, a partial body is
  // stored inside its window (app-body-cache.test.js).
  let partialCalls = 0;
  const partial = makeHandler(
    stubService(async () => {
      partialCalls++;
      return serviceResult({ payload: { id: 'ABCDEFGHIJK' } });
    })
  );
  await callHandler(partial);
  await callHandler(partial);
  assert.equal(partialCalls, 2);

  // The body cache is bounded: with room for one entry, caching a
  // second video evicts the first, which is then re-asked.
  const asked = [];
  const bounded = makeHandler(
    stubService(async (id) => {
      asked.push(id);
      return serviceResult({ payload: { id }, ...bodyCacheFields() });
    }),
    { bodyCacheMaxEntries: 1 }
  );
  await callHandler(bounded);
  await callHandler(bounded, { url: '/api/stream?id=LMNOPQRSTUV' });
  const evicted = stubRes();
  await callHandler(bounded, { res: evicted });
  assert.deepEqual(asked, ['ABCDEFGHIJK', 'LMNOPQRSTUV', 'ABCDEFGHIJK']);
  assert.equal(evicted.headers['X-Cache'], 'MISS');

  // A complete payload assembled from cached sources IS stored,
  // until the absolute deadline the service reports, so aged URLs
  // never get a restarted clock.
  let cachedCalls = 0;
  const fromCache = makeHandler(
    stubService(async () => {
      cachedCalls++;
      return serviceResult({ payload: { id: 'ABCDEFGHIJK' }, cached: true, ...bodyCacheFields() });
    })
  );
  const cachedFirst = stubRes();
  await callHandler(fromCache, { res: cachedFirst });
  assert.equal(cachedFirst.headers['X-Cache'], 'HIT');
  await callHandler(fromCache);
  assert.equal(cachedCalls, 1, 'complete cached-source payload is body-cached');

  // A near deadline bounds the stored body: after it lapses the
  // service is asked again.
  let shortCalls = 0;
  const shortLived = makeHandler(
    stubService(async () => {
      shortCalls++;
      return serviceResult({ payload: { id: 'ABCDEFGHIJK' }, cached: false, ...bodyCacheFields(1000) });
    })
  );
  await callHandler(shortLived);
  await callHandler(shortLived);
  assert.equal(shortCalls, 1, 'stored body serves inside its deadline');
  await sleep(1280);
  await callHandler(shortLived);
  assert.equal(shortCalls, 2, 'stored body expires at the deadline the service fixed');

  // A deadline already reached: nothing is stored.
  let deadCalls = 0;
  const dead = makeHandler(
    stubService(async () => {
      deadCalls++;
      return serviceResult({ payload: { id: 'ABCDEFGHIJK' }, cached: false, ...bodyCacheFields(0) });
    })
  );
  await callHandler(dead);
  await callHandler(dead);
  assert.equal(deadCalls, 2);
});

test('client disconnect aborts the signal handed to the service', async () => {
  let seenSignal = null;
  const handle = makeHandler(
    stubService((id, { signal } = {}) => {
      seenSignal = signal;
      return new Promise((resolve, reject) => {
        if (!signal) return; // never settles: the assertion below fails instead of hanging
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    })
  );
  const req = new EventEmitter();
  req.method = 'GET';
  req.url = '/api/stream?id=ABCDEFGHIJK';
  req.headers = {};
  const res = new EventEmitter();
  res.writeHead = () => {};
  res.end = () => {};
  const pending = handle(req, res);
  pending.catch(() => {});
  await waitFor(() => seenSignal, 'the service to receive an AbortSignal');
  assert.ok(seenSignal instanceof AbortSignal, 'service receives an AbortSignal');
  assert.equal(seenSignal.aborted, false);
  // The handler listens for the response closing before it
  // ended; that is the disconnect signal.
  res.emit('close');
  await waitFor(() => seenSignal.aborted, 'the disconnect to propagate to the upstream round');
  assert.equal(seenSignal.aborted, true, 'disconnect propagates to the upstream round');
  // The handler call itself settles (the abort is answered, not
  // left hanging) well inside a second.
  const settled = await raceTimeout(
    pending.then(() => 'settled'),
    5_000,
    'pending'
  );
  assert.equal(settled, 'settled');
});

test('Accept-Encoding: explicit beats star, last duplicate wins; a q outside the RFC qvalue form does not accept', async () => {
  const handle = makeHandler(bigPayloadService());
  const cases = [
    ['gzip;q=0, gzip', true], // last duplicate wins
    ['gzip, gzip;q=0', false],
    ['GZIP;Q=0', false], // coding and parameter names are case-insensitive
    ['gzip; q = 0', false], // spaces around the parameter are read
    ['*;q=0, gzip;q=0.5', true], // explicit gzip beats the star refusal
    ['gzip;q=0, *', false], // ... and an explicit refusal beats the star
    // A q outside the RFC qvalue form states no weight this
    // reader accepts: that entry does not accept.
    ['gzip;q=abc', false],
    ['gzip;q=0, gzip;q=abc', false],
    ['gzip, gzip;q=abc', false],
    ['gzip;q', false],
    ['gzip;q=', false],
    ['gzip;q=2', false], // outside the qvalue form
    ['gzip;q=1.001', false], // fraction after 1 must be zeros
    ['gzip;q=0.0001', false], // at most three fraction digits
    ['gzip;q=0.001', true],
    ['gzip;q=0.000', false],
    ['gzip;q=.5', false],
    ['gzip;q=-1', false],
    ['gzip;q=1.000', true],
    ['gzip;q=0.5;q=0', false], // repeated q: the last one decides
    ['gzip;q=0;q=abc', false],
    ['gzip;q=1.2.3', false],
    ['gzip;q=0x1', false], // hex is not a decimal weight
    ['gzip;q=1e-3', false], // exponent spelling likewise
    ['gzip;q=+0.5', false],
    ['gzip;q=1.', true], // the dot may carry no digits
    ['gzip;q=0.', false],
    ['gzip;q=0;q=.', false],
    ['gzip;foo=bar', true], // non-q parameters are ignored
    // A quoted string is not judged: commas/semicolons inside
    // it must not split entries, so the plain body is served
    // and an explicit q=0 there is never read as acceptance.
    ['gzip;foo="a,b";q=0', false],
    ['gzip;foo="a;b"', false],
    ['*;q=1, gzip;foo="x"', false],
    ['br, *;q=0', false],
  ];
  for (const [header, gzipped] of cases) {
    const res = await callHandler(handle, { headers: { 'accept-encoding': header } });
    assert.equal(
      res.headers['Content-Encoding'],
      gzipped ? 'gzip' : undefined,
      `Accept-Encoding: ${header}`
    );
  }
});

test('a plain response does not wait for the gzip work beside it', async () => {
  // Same payload object for both subscribers, as a coalesced round
  // hands out. The plain caller must be answered without the gzip
  // work; the gzip caller still gets the compressed body.
  const payload = { id: 'ABCDEFGHIJK', data: 'x'.repeat(200_000) };
  const handle = makeHandler(stubService(async () => serviceResult({ payload })));
  const plainRes = stubRes();
  const gzipRes = stubRes();
  // Hold the compression open: the plain answer must land
  // while it is still pending, not merely before it settles.
  const original = zlib.gzip;
  let releaseGzip;
  zlib.gzip = (buf, opts, cb) => {
    releaseGzip = () => original(buf, opts, cb);
  };
  try {
    const gzipDone = callHandler(handle, {
      headers: { 'accept-encoding': 'gzip' },
      res: gzipRes,
    });
    await callHandler(handle, { res: plainRes });
    assert.equal(plainRes.code, 200);
    assert.equal(plainRes.headers['Content-Encoding'], undefined);
    assert.equal(gzipRes.code, null, 'gzip answer still pending');
    releaseGzip();
    await gzipDone;
  } finally {
    zlib.gzip = original;
  }
  assert.equal(gzipRes.headers['Content-Encoding'], 'gzip');
  assert.deepEqual(JSON.parse(zlib.gunzipSync(gzipRes.body).toString()), payload);
});

test('a failing error response destroys the connection instead of escaping', async () => {
  const handle = makeHandler(
    stubService(async () => {
      throw httpError(403, 'login required');
    })
  );
  const res = stubRes();
  let destroyed = 0;
  res.writeHead = () => {
    throw new Error('headers already sent');
  };
  res.destroy = () => {
    destroyed++;
  };
  // Resolves instead of rejecting, and destroys the connection
  // rather than leaving a half-sent response to be reused.
  await callHandler(handle, { res });
  assert.equal(destroyed, 1);
  assert.equal(res.body, null, 'no body was written');
});

test('HTTP contract: methods, paths, query handling, headers, no CORS', async () => {
  const seenIds = [];
  const handle = makeHandler(
    stubService(async (id) => {
      seenIds.push(id);
      return serviceResult({ payload: { id, streams: { video: [], audio: [] } } });
    })
  );
  const call = (method, url, headers = {}) => callHandler(handle, { method, url, headers });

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
  assert.equal((await call('GET', '/api/stream')).code, 400); // missing id
  assert.equal((await call('GET', '/api/stream?id=short')).code, 400); // malformed id
  assert.equal((await call('GET', '/api/stream?id=')).code, 400);
  assert.equal((await call('GET', '/api/stream?id=ABCDEFGHIJ')).code, 400); // 10 chars
  assert.equal((await call('GET', '/api/stream?id=ABCDEFGHIJKL')).code, 400); // 12 chars

  // Unknown parameters are ignored; a repeated id and a
  // percent-encoded id are 400.
  for (const url of [
    '/api/stream?foo=bar&id=ABCDEFGHIJK&quality=720p',
    '/api/stream?id=ABCDEFGHIJK&quality=720p',
  ]) {
    assert.equal((await call('GET', url)).code, 200, url);
  }
  for (const url of [
    '/api/stream?id=ABCDEFGHIJK&id=LMNOPQRSTUV',
    '/api/stream?id=%41BCDEFGHIJK',
    '/api/stream?id=ABCDEFGHIJK#frag',
  ]) {
    assert.equal((await call('GET', url)).code, 400, url);
  }
  assert.deepEqual(seenIds, ['ABCDEFGHIJK', 'ABCDEFGHIJK']);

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
  assert.equal(JSON.parse((await call('GET', '/nope?id=ABCDEFGHIJK')).body.toString()).error, 'not found');
  assert.equal(JSON.parse(ok.body.toString()).id, 'ABCDEFGHIJK');
  const err = await call('GET', '/nope');
  assert.equal(err.headers['Cache-Control'], 'no-store');
  assert.equal(err.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(err.headers.Vary, 'Accept-Encoding');
  assert.equal(err.headers['Content-Length'], err.body.length);
  assert.deepEqual(Object.keys(JSON.parse(err.body.toString())), ['error']);
});

test('gzip failure answers plain', async () => {
  const original = zlib.gzip;
  zlib.gzip = (buf, opts, cb) => {
    process.nextTick(() => cb(new Error('gzip exploded')));
  };
  try {
    const handle = makeHandler(
      stubService(async () =>
        serviceResult({ payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) } })
      )
    );
    const res = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(res.code, 200);
    assert.equal(res.headers['Content-Encoding'], undefined);
    assert.equal(JSON.parse(res.body.toString()).id, 'ABCDEFGHIJK');
  } finally {
    zlib.gzip = original;
  }
});

test('concurrent stored-body hits share one lazy gzip', async () => {
  let gzipCalls = 0;
  const original = zlib.gzip;
  zlib.gzip = (buf, opts, cb) => {
    gzipCalls++;
    setTimeout(() => original(buf, opts, cb), 300);
  };
  try {
    const handle = makeHandler(
      stubService(async () =>
        serviceResult({
          payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) },
          ...bodyCacheFields(),
        })
      )
    );
    // First request is plain: the stored body has no gzipped form yet.
    await callHandler(handle);
    assert.equal(gzipCalls, 0);
    const hits = [stubRes(), stubRes(), stubRes()];
    await Promise.all(
      hits.map((res) => callHandler(handle, { headers: { 'accept-encoding': 'gzip' }, res }))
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
