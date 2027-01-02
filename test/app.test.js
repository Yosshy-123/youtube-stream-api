'use strict';
// HTTP handler tests: routing, validation, headers, gzip,
// disconnect handling, and body-cache storage and stored-body
// hits (the rest of the stored-body cache is in
// app-body-cache.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { httpError } = require('../src/errors');
const { nowMs } = require('../src/clock');
const { waitFor, raceTimeout } = require('../test-helpers/common');
const {
  withGzip,
  withHeldGzip,
  stubRes,
  serviceResult,
  stubService,
  bodyCacheFields,
  bigPayload,
  bigPayloadService,
  makeHandler,
  throwingHandler,
  countingHandler,
  callHandler,
  ask,
} = require('../test-helpers/app');

test('large payload gzips for gzip, GZIP, GZip and the star', async () => {
  const handle = makeHandler(bigPayloadService({ cached: true }));
  for (const header of ['gzip', 'GZIP', 'GZip', '*']) {
    const res = await callHandler(handle, { headers: { 'accept-encoding': header } });
    assert.equal(res.code, 200);
    assert.equal(res.headers['Content-Encoding'], 'gzip', `Accept-Encoding: ${header} (coding names are case-insensitive)`);
    assert.equal(res.headers['X-Cache'], 'HIT');
    assert.equal(res.headers['Content-Length'], res.body.length);
    assert.deepEqual(JSON.parse(zlib.gunzipSync(res.body).toString()), bigPayload());
  }
});

test('gzip threshold: a plain body of exactly 1024 bytes gzips, 1023 does not', async () => {
  // The threshold is at/over 1,024 bytes (src/app.js), so
  // the exact boundary body compresses and the body one
  // byte under it answers plain.
  for (const [bytes, gzipped] of [[1_024, true], [1_023, false]]) {
    const payload = { id: 'ABCDEFGHIJK', data: '' };
    payload.data = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(payload)));
      const handle = makeHandler(
      stubService(async () => serviceResult({ payload }))
    );
    const res = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(res.code, 200);
    assert.equal(
      res.headers['Content-Encoding'],
      gzipped ? 'gzip' : undefined,
      `${bytes}-byte plain body`
    );
    const plain = gzipped ? zlib.gunzipSync(res.body) : res.body;
    assert.equal(plain.length, bytes);
    assert.deepEqual(JSON.parse(plain.toString()), payload);
  }
});

test('service errors propagate their status; an unshaped error is a generic 500', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (e) => logged.push(e));
  const handle = throwingHandler(() => httpError(403, 'login required'));
  const res = await callHandler(handle);
  assert.equal(res.code, 403);
  // No stated machine-readable code: the body carries the
  // upstream_error default beside the message.
  assert.deepEqual(JSON.parse(res.body.toString()),
    { error: 'login required', code: 'upstream_error' });
  assert.equal(res.headers['X-Cache'], 'MISS');
  assert.equal(res.headers['Retry-After'], undefined);

  // A cached-flagged error reports HIT.
  const cachedErr = throwingHandler(() => httpError(404, 'gone', { cached: true }));
  const resCached = await callHandler(cachedErr);
  assert.equal(resCached.code, 404);
  assert.equal(resCached.headers['X-Cache'], 'HIT');

  // A stated machine-readable code reaches the body as stated.
  const coded = throwingHandler(
    () => httpError(403, 'bot wall', { errorCode: 'bot_check' })
  );
  const resCoded = await callHandler(coded);
  assert.equal(resCoded.code, 403);
  assert.deepEqual(JSON.parse(resCoded.body.toString()),
    { error: 'bot wall', code: 'bot_check' });

  // An error without an HTTP code never leaks its message.
  const broken = throwingHandler(() => new Error('secret internals'));
  const resBroken = await callHandler(broken);
  assert.equal(resBroken.code, 500);
  assert.deepEqual(JSON.parse(resBroken.body.toString()),
    { error: 'internal error', code: 'internal_error' });

  // A thrown non-object has no code, so it is the same generic
  // 500 JSON answer, not a destroyed connection.
  for (const thrown of [null, undefined, 'boom']) {
    const handle = throwingHandler(() => thrown);
    const res = await callHandler(handle);
    assert.equal(res.code, 500, `throw ${String(thrown)}`);
    assert.equal(JSON.parse(res.body.toString()).error, 'internal error');
    assert.equal(res.headers['X-Cache'], 'MISS');
    assert.equal(res.destroyed, false);
  }

  // The same coalesced error answered twice is recorded once.
  const shared = new Error('coalesced');
  const sharedHandle = throwingHandler(() => shared);
  await callHandler(sharedHandle);
  await callHandler(sharedHandle);
  // Every distinct 500 above was recorded once; 403/404 logged nothing.
  assert.equal(logged.length, 5);
  assert.equal(logged[0].message, 'secret internals');
});

test('body-cache storage: complete stored, partial without deadline not, bounds and deadline honored', async () => {
  const { handle, counter } = countingHandler(() =>
    serviceResult({ payload: bigPayload(), ...bodyCacheFields() })
  );
  const res1 = await callHandler(handle);
  assert.equal(res1.headers['X-Cache'], 'MISS');
  const res2 = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(counter.calls, 1);
  assert.equal(res2.headers['X-Cache'], 'HIT');
  assert.equal(res2.headers['Content-Encoding'], 'gzip'); // stored copy carries both forms

  // A partial payload with no deadline is not stored, so
  // the next request re-asks. With a deadline, a partial body
  // is stored inside its window (app-body-cache.test.js).
  const { handle: partial, counter: partialCounter } = countingHandler(() =>
    serviceResult({ payload: { id: 'ABCDEFGHIJK' } })
  );
  await callHandler(partial);
  await callHandler(partial);
  assert.equal(partialCounter.calls, 2);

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
  const evicted = await callHandler(bounded);
  assert.deepEqual(asked, ['ABCDEFGHIJK', 'LMNOPQRSTUV', 'ABCDEFGHIJK']);
  assert.equal(evicted.headers['X-Cache'], 'MISS');

  // A complete payload assembled from cached sources IS stored,
  // until the absolute deadline the service reports, so aged URLs
  // never get a restarted clock.
  const { handle: fromCache, counter: cachedCounter } = countingHandler(() =>
    serviceResult({ payload: { id: 'ABCDEFGHIJK' }, cached: true, ...bodyCacheFields() })
  );
  const cachedFirst = await callHandler(fromCache);
  assert.equal(cachedFirst.headers['X-Cache'], 'HIT');
  await callHandler(fromCache);
  assert.equal(cachedCounter.calls, 1, 'complete cached-source payload is body-cached');

  // A deadline already reached: nothing is stored.
  const { handle: dead, counter: deadCounter } = countingHandler(() =>
    serviceResult({ payload: { id: 'ABCDEFGHIJK' }, cached: false, ...bodyCacheFields(0) })
  );
  await callHandler(dead);
  await callHandler(dead);
  assert.equal(deadCounter.calls, 2);
});

test('client disconnect aborts the signal handed to the service', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (e) => logged.push(e));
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
  let writeHeads = 0;
  res.writeHead = () => writeHeads++;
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
  // The handler call itself settles (the abort is answered, not
  // left hanging) well inside a second.
  const settled = await raceTimeout(
    pending.then(() => 'settled'),
    5_000,
    'pending'
  );
  assert.equal(settled, 'settled');
  assert.equal(writeHeads, 0, 'an aborted round sends no error response');
  assert.equal(logged.length, 0, 'a disconnect is not recorded as an internal error');

  // The close a real response emits after a normal end
  // (finish, then close -- stubRes's order) is not a
  // disconnect: the round's signal stands unaborted once
  // the answer has been sent.
  let answeredSignal = null;
  const answering = makeHandler(
    stubService((id, { signal } = {}) => {
      answeredSignal = signal;
      return serviceResult();
    })
  );
  const answered = await callHandler(answering);
  assert.equal(answered.code, 200);
  assert.equal(answeredSignal.aborted, false,
    'the close after a normal end does not abort the round');
});

test('a response already destroyed or ended is not written again', async () => {
  for (const flag of ['destroyed', 'writableEnded']) {
    const res = stubRes();
    res[flag] = true;
    await callHandler(makeHandler(bigPayloadService()), { res });
    assert.equal(res.code, null, flag);
    assert.equal(res.body, null, flag);
  }
  const written = stubRes();
  written.writeHead(200, {});
  written.end('x');
  assert.throws(() => written.writeHead(200, {}), /writeHead called twice/);
  assert.throws(() => written.end('y'), /end called twice/);
});

test('Accept-Encoding: explicit beats star, a refusal is never overwritten, q is a qvalue', async () => {
  const handle = makeHandler(bigPayloadService());
  const cases = [
    // A refusal stands however the entries are ordered: a
    // later bare gzip does not overwrite an explicit q=0.
    ['gzip;q=0, gzip', false],
    ['gzip, gzip;q=0', false],
    ['*;q=0, *', false],
    ['*, *;q=0', false], // a later star refusal decides, as for gzip
    ['GZIP;Q=0', false], // coding and parameter names are case-insensitive
    ['*;q=0, gzip;q=0.5', true], // explicit gzip beats the star refusal
    ['gzip;q=0, *', false], // ... and an explicit refusal beats the star
    ['gzip, *;q=0', true],
    // The weight is the RFC qvalue grammar, read exactly:
    // 0 to 1 with at most three decimals. Anything else
    // refuses that entry alone: a refused star does not
    // override an explicit gzip acceptance, and a malformed
    // entry for another coding is ignored.
    ['gzip;q=1', true],
    ['gzip;q=1.000', true],
    ['gzip;q=0.001', true],
    ['gzip;q=0.000', false],
    ['gzip;q=0.', false],
    ['gzip;q=2', false],
    ['gzip;q=1.001', false],
    ['gzip, *;q=2', true],
    ['*;q=2', false],
    ['br;q=2, gzip', true],
    ['gzip;q=.5', false],
    ['gzip;q=0.0001', false],
    ['gzip;q=-1', false],
    ['gzip;q=abc', false],
    ['gzip;q', false],
    ['gzip;q=', false],
    ['gzip; q=0', false], // whitespace before the parameter is read
    ['gzip; q = 0', false], // ... but not around the '=', so this entry is refused
    ['gzip; q = 1', false],
    // An entry carrying anything but the one q weight -- a
    // repeated q, another parameter, a quoted string -- is
    // refused rather than guessed at.
    ['gzip;q=0.5;q=0', false],
    ['gzip;q=0;q=0.5', false],
    ['gzip;foo=bar', false],
    ['gzip;foo="a,b";q=0', false],
    ['gzip;foo="a;b"', false],
    ['*;q=1, gzip;foo="x"', false], // a refused explicit entry still decides over the star
    ['br;foo="gzip"', false],
    ['br, *;q=0', false],
    ['br;q=0, *', true], // another coding's refusal does not decide the star
    ['identity;q=0', false], // identity is ignored; refusing it is not a 406
    ['identity;q=0, gzip', true],
    ['gzip, deflate, br', true], // the spelling real clients send
  ];
  for (const [header, gzipped] of cases) {
    const res = await callHandler(handle, { headers: { 'accept-encoding': header } });
    assert.equal(res.code, 200, `Accept-Encoding: ${header}`);
    assert.equal(
      res.headers['Content-Encoding'],
      gzipped ? 'gzip' : undefined,
      `Accept-Encoding: ${header}`
    );
  }
});

test('gzip admission: past the concurrent bound, callers answer plain at once and retry later', async () => {
  // Five stored bodies, none with a gzipped form yet. With
  // compression held open, four gzip hits occupy the
  // admission bound; the fifth answers plain immediately
  // instead of queueing behind them, and a later hit -- slot
  // free again -- compresses and serves gzip.
  const handle = makeHandler(
    stubService(async (id) =>
      serviceResult({
        payload: { id, data: 'x'.repeat(5_000) },
        ...bodyCacheFields(),
      })
    )
  );
  const ids = ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC', 'DDDDDDDDDDD', 'EEEEEEEEEEE'];
  for (const id of ids) await ask(handle, id);
  await withHeldGzip(4, async (held) => {
    const hits = ids.map((id, index) =>
      ask(handle, id, {
        // The turned-away hit declares a request body: its
        // plain answer must still close the connection.
        'accept-encoding': 'gzip',
        ...(index === 4 ? { 'content-length': '5' } : {}),
      })
    );
    // The turned-away hit settles plain while the admitted
    // compressions are still held open.
    const turnedAway = await raceTimeout(hits[4], 5_000, null);
    assert.equal(held.releases.length, 4, 'only the admitted compressions started');
    held.releaseAll();
    const admitted = await raceTimeout(Promise.all(hits.slice(0, 4)), 5_000, null);
    assert.ok(turnedAway, 'the fifth gzip hit did not queue behind the bound');
    assert.equal(turnedAway.headers['X-Cache'], 'HIT');
    assert.equal(turnedAway.headers['Content-Encoding'], undefined);
    assert.equal(
      turnedAway.headers.Connection,
      'close',
      'the declared request body closes the turned-away plain answer'
    );
    assert.ok(admitted, 'the admitted gzip hits settle once released');
    for (const res of admitted) {
      assert.equal(res.headers['Content-Encoding'], 'gzip');
    }
  });
  const retry = await ask(handle, ids[4], { 'accept-encoding': 'gzip' });
  assert.equal(retry.headers['Content-Encoding'], 'gzip', 'the turned-away body compresses on a later hit');
});

test('gzip admission: a turned-away hit at its deadline boundary answers plain, not a round', async () => {
  // Four held compressions occupy the admission bound and
  // the fifth stored body stands at its deadline boundary:
  // live at the hit's lookup, at the deadline on every
  // later clock read. A caller admission turns away never
  // waited for a gzipped form, so the wait-end re-check
  // does not apply to it -- it answers the stored plain
  // body at once as a HIT instead of falling through to a
  // round when the deadline passes in that instant.
  const target = 'EEEEEEEEEEE';
  const deadline = nowMs() + 60_000;
  const { handle, counter } = countingHandler((id) =>
    serviceResult({
      payload: { id, data: 'x'.repeat(5_000) },
      bodyCacheUntilAt: id === target ? deadline : nowMs() + 60_000,
    })
  );
  const ids = ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC', 'DDDDDDDDDDD', target];
  for (const id of ids) await ask(handle, id);
  await withHeldGzip(4, async (held) => {
    const blockers = ids.slice(0, 4).map((id) =>
      ask(handle, id, { 'accept-encoding': 'gzip' })
    );
    await waitFor(() => held.releases.length === 4, 'every admission slot is held');
    // The per-read clock is deliberate: the turned-away
    // path is synchronous, so no real wait can place the
    // deadline crossing between the hit lookup and a
    // later clock read. Only the clock placement is
    // pinned this way; the assertions below are the
    // behavior (HIT, plain, no round). The call is raced,
    // so an admission-bound failure fails at once instead
    // of hanging on a held compression.
    const realPerformanceNow = performance.now;
    let reads = 0;
    performance.now = () =>
      (++reads === 1 ? deadline - 1 : deadline) - performance.timeOrigin;
    let turnedAway;
    try {
      turnedAway = await raceTimeout(
        ask(handle, target, { 'accept-encoding': 'gzip' }),
        5_000,
        null
      );
    } finally {
      performance.now = realPerformanceNow;
    }
    held.releaseAll();
    const admitted = await raceTimeout(Promise.all(blockers), 5_000, null);
    assert.ok(turnedAway, 'the turned-away hit did not queue behind the bound');
    assert.equal(turnedAway.code, 200);
    assert.equal(turnedAway.headers['X-Cache'], 'HIT');
    assert.equal(turnedAway.headers['Content-Encoding'], undefined);
    assert.equal(JSON.parse(turnedAway.body.toString()).id, target);
    assert.equal(counter.byId.get(target), 1, 'no round for a caller that never waited');
    assert.ok(admitted, 'the admitted gzip hits settle once released');
    for (const res of admitted) {
      assert.equal(res.headers['Content-Encoding'], 'gzip');
    }
  });
});

test('gzip admission: a turned-away error answers plain at once and retries later', async () => {
  // Five distinct large errors. With compression held open,
  // four error callers occupy the admission bound; the fifth
  // answers its plain body immediately instead of queueing
  // behind them, and a later caller sharing that same error
  // -- slot free again -- compresses and serves gzip.
  const message = 'x'.repeat(5_000);
  const ids = ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC', 'DDDDDDDDDDD', 'EEEEEEEEEEE'];
  const errors = new Map(ids.map((id) => [id, httpError(502, message)]));
  const handle = makeHandler(
    stubService(async (id) => {
      throw errors.get(id);
    })
  );
  await withHeldGzip(4, async (held) => {
    const calls = ids.slice(0, 4).map((id) =>
      ask(handle, id, { 'accept-encoding': 'gzip' })
    );
    // Bounded, so an admission-bound failure is asserted
    // below at once instead of hanging here.
    await waitFor(
      () => held.releases.length === 4,
      'the admitted error compressions to start'
    ).catch(() => {});
    const turnedAway = await raceTimeout(
      ask(handle, ids[4], { 'accept-encoding': 'gzip' }),
      5_000,
      null
    );
    assert.equal(held.releases.length, 4, 'only the admitted compressions started');
    held.releaseAll();
    const admitted = await raceTimeout(Promise.all(calls), 5_000, null);
    assert.ok(turnedAway, 'the fifth error caller did not queue behind the bound');
    assert.equal(turnedAway.code, 502);
    assert.equal(turnedAway.headers['X-Cache'], 'MISS');
    assert.equal(turnedAway.headers['Content-Encoding'], undefined);
    assert.equal(JSON.parse(turnedAway.body.toString()).error, message);
    assert.ok(admitted, 'the admitted error compressions settle once released');
    for (const res of admitted) {
      assert.equal(res.code, 502);
      assert.equal(res.headers['Content-Encoding'], 'gzip');
    }
  });
  const retry = await ask(handle, ids[4], { 'accept-encoding': 'gzip' });
  assert.equal(retry.code, 502);
  assert.equal(retry.headers['Content-Encoding'], 'gzip', 'the turned-away error compresses on a later caller');
  assert.equal(JSON.parse(zlib.gunzipSync(retry.body).toString()).error, message);
});

test('a plain response does not wait for the gzip work beside it', async () => {
  // Same payload object for both subscribers, as a coalesced round
  // hands out. The plain caller must be answered without the gzip
  // work; the gzip caller still gets the compressed body.
  const payload = { id: 'ABCDEFGHIJK', data: 'x'.repeat(200_000) };
  const handle = makeHandler(
    stubService(async () => serviceResult({ payload, ...bodyCacheFields() }))
  );
  const plainRes = stubRes();
  const gzipRes = stubRes();
  // Hold the compression open: the plain answer must land
  // while it is still pending, not merely before it settles.
  let releaseGzip;
  await withGzip(
    (originalGzip, buf, options, cb) => {
      releaseGzip = () => originalGzip(buf, options, cb);
    },
    async () => {
      const gzipDone = callHandler(handle, {
        headers: { 'accept-encoding': 'gzip' },
        res: gzipRes,
      });
      // Raced: a plain answer that waited for the held
      // compression would hang here, as the release below
      // is only reached past it.
      await raceTimeout(
        callHandler(handle, { res: plainRes }),
        5_000,
        () => { throw new Error('plain answer still pending behind the held gzip'); }
      );
      assert.equal(plainRes.code, 200);
      assert.equal(plainRes.headers['Content-Encoding'], undefined);
      assert.equal(gzipRes.code, null, 'gzip answer still pending');
      releaseGzip();
      await raceTimeout(
        gzipDone,
        5_000,
        () => { throw new Error('gzip answer still pending after release'); }
      );
    }
  );
  assert.equal(gzipRes.headers['Content-Encoding'], 'gzip');
  assert.deepEqual(JSON.parse(zlib.gunzipSync(gzipRes.body).toString()), payload);
});

test('a failing error response destroys the connection instead of escaping', async () => {
  const handle = throwingHandler(() => httpError(403, 'login required'));
  const res = stubRes();
  res.writeHead = () => {
    throw new Error('headers already sent');
  };
  // Resolves instead of rejecting, and destroys the connection
  // rather than leaving a half-sent response to be reused.
  await callHandler(handle, { res });
  assert.equal(res.destroyCalls, 1);
  assert.equal(res.destroyed, true);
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
  const call = (method, url) => callHandler(handle, { method, url });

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
  const wrongMethod = await call('POST', '/api/stream'); // method before missing id
  assert.equal(wrongMethod.code, 405);
  assert.deepEqual(JSON.parse(wrongMethod.body.toString()),
    { error: 'method not allowed', code: 'method_not_allowed' });
  const missing = await call('GET', '/api/stream');
  assert.equal(missing.code, 400);
  assert.deepEqual(JSON.parse(missing.body.toString()),
    { error: 'usage: GET /api/stream?id=VIDEO_ID', code: 'invalid_video_id' });
  const malformed = await call('GET', '/api/stream?id=short');
  assert.equal(malformed.code, 400);
  assert.deepEqual(JSON.parse(malformed.body.toString()),
    { error: 'invalid video id', code: 'invalid_video_id' });
  assert.equal((await call('GET', '/api/stream?id=')).code, 400);
  assert.equal((await call('GET', '/api/stream?id')).code, 400); // no '=' at all
  assert.equal((await call('GET', '/api/stream?id=ABCDEFGHIJ')).code, 400); // 10 chars
  assert.equal((await call('GET', '/api/stream?id=ABCDEFGHIJKL')).code, 400); // 12 chars

  // Unknown parameters are ignored; a repeated id and a
  // percent-encoded id are 400.
  for (const [url, code] of [
    ['/api/stream?foo=bar&id=ABCDEFGHIJK&quality=720p', 200],
    ['/api/stream?id=ABCDEFGHIJK&quality=720p', 200],
    ['/api/stream?id=aqz-KE-bpKQ', 200],
    ['/api/stream?id=ABCDEFGHIJ_', 200],
    ['/api/stream?id=ABCDEFGHIJK&id=LMNOPQRSTUV', 400],
    ['/api/stream?id=%41BCDEFGHIJK', 400],
    ['/api/stream?id=ABCDEFGHIJK#frag', 400],
    ['/api/stream?id=ABCDEFGHIJ.', 400],
  ]) {
    assert.equal((await call('GET', url)).code, code, url);
  }
  assert.deepEqual(seenIds, ['ABCDEFGHIJK', 'ABCDEFGHIJK', 'aqz-KE-bpKQ', 'ABCDEFGHIJ_']);

  // The full header set on success, and no CORS headers anywhere.
  const ok = await call('GET', '/api/stream?id=ABCDEFGHIJK');
  assert.equal(JSON.parse((await call('GET', '/nope?id=ABCDEFGHIJK')).body.toString()).error, 'not found');
  assert.equal(JSON.parse(ok.body.toString()).id, 'ABCDEFGHIJK');
  const err = await call('GET', '/nope');
  const headerKeys = [
    'Cache-Control', 'Content-Length', 'Content-Type', 'Vary',
    'X-Cache', 'X-Content-Type-Options', 'X-Response-Time',
  ];
  for (const res of [ok, err]) {
    assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(res.headers.Vary, 'Accept-Encoding');
    assert.equal(res.headers['X-Cache'], 'MISS');
    assert.match(res.headers['X-Response-Time'], /^\d+\.\dms$/);
    assert.equal(res.headers['Content-Length'], res.body.length);
    assert.deepEqual(Object.keys(res.headers).sort(), headerKeys);
  }
  assert.deepEqual(JSON.parse(err.body.toString()),
    { error: 'not found', code: 'not_found' });

  // The conditional header forms stand exact the same
  // way: gzip adds Content-Encoding, a 405 adds Allow,
  // an unread request body adds Connection, and the
  // reachable combinations add exactly their two. A
  // header appearing only on one of those paths is
  // drift the plain form above cannot see.
  const headerKeysWith = (...extra) => [...headerKeys, ...extra].sort();
  const gzipped = await callHandler(makeHandler(bigPayloadService()), {
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(gzipped.headers['Content-Encoding'], 'gzip');
  assert.deepEqual(Object.keys(gzipped.headers).sort(),
    headerKeysWith('Content-Encoding'));
  const notAllowed = await call('POST', '/api/stream?id=ABCDEFGHIJK');
  assert.equal(notAllowed.code, 405);
  assert.deepEqual(Object.keys(notAllowed.headers).sort(),
    headerKeysWith('Allow'));
  const closing = await callHandler(handle, {
    headers: { 'content-length': '5' },
  });
  assert.equal(closing.headers.Connection, 'close');
  assert.deepEqual(Object.keys(closing.headers).sort(),
    headerKeysWith('Connection'));
  const gzippedClosing = await callHandler(makeHandler(bigPayloadService()), {
    headers: { 'accept-encoding': 'gzip', 'content-length': '5' },
  });
  assert.equal(gzippedClosing.headers['Content-Encoding'], 'gzip');
  assert.equal(gzippedClosing.headers.Connection, 'close');
  assert.deepEqual(Object.keys(gzippedClosing.headers).sort(),
    headerKeysWith('Connection', 'Content-Encoding'));
  const notAllowedClosing = await callHandler(handle, {
    method: 'POST',
    headers: { 'content-length': '5' },
  });
  assert.equal(notAllowedClosing.code, 405);
  assert.equal(notAllowedClosing.headers.Allow, 'GET');
  assert.equal(notAllowedClosing.headers.Connection, 'close');
  assert.deepEqual(Object.keys(notAllowedClosing.headers).sort(),
    headerKeysWith('Allow', 'Connection'));
});

test('X-Response-Time reports the elapsed processing time, not a constant', async () => {
  // The header is documented as server-side processing time
  // and used for monitoring, so its value must move with the
  // work: a service that takes ~80ms must not report ~0ms,
  // and the reported value cannot exceed the wall time the
  // call actually took (plus a small margin for clock
  // granularity), which kills a mis-scaled value at any
  // load. The bounds exist to kill a constant or mis-scaled
  // value, not to pin the clock.
  const handle = makeHandler(
    stubService(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return serviceResult({ payload: { id: 'ABCDEFGHIJK' } });
    })
  );
  const started = Date.now();
  const res = await callHandler(handle);
  const wall = Date.now() - started;
  assert.equal(res.code, 200);
  const reported = Number(/^([\d.]+)ms$/.exec(res.headers['X-Response-Time'])[1]);
  assert.ok(reported >= 60, `X-Response-Time ${reported}ms for an ~80ms service`);
  assert.ok(
    reported <= wall + 100,
    `X-Response-Time ${reported}ms for an ~80ms service (wall ${wall}ms)`
  );
});

test('gzip failure answers plain', async () => {
  let seenLevel;
  await withGzip(
    (originalGzip, buf, options, cb) => {
      seenLevel = options.level;
      process.nextTick(() => cb(new Error('gzip exploded')));
    },
    async () => {
      const handle = makeHandler(bigPayloadService());
      const res = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(res.code, 200);
      assert.equal(res.headers['Content-Encoding'], undefined);
      assert.equal(JSON.parse(res.body.toString()).id, 'ABCDEFGHIJK');
    }
  );
  assert.equal(seenLevel, 1, 'gzip level 1: speed over ratio');
});

test('concurrent stored-body hits share one lazy gzip', async () => {
  let gzipCalls = 0;
  await withGzip(
    (originalGzip, buf, options, cb) => {
      gzipCalls++;
      setTimeout(() => originalGzip(buf, options, cb), 300);
    },
    async () => {
      const handle = makeHandler(
        stubService(async () =>
          serviceResult({
            payload: bigPayload(),
            ...bodyCacheFields(),
          })
        )
      );
      // First request is plain: the stored body has no gzipped form yet.
      await callHandler(handle);
      assert.equal(gzipCalls, 0);
      const hits = [stubRes(), stubRes(), stubRes()];
      // Bounded: a sharing failure that never releases the
      // waiting hits fails here instead of hanging.
      await raceTimeout(
        Promise.all(
          hits.map((res) => callHandler(handle, { headers: { 'accept-encoding': 'gzip' }, res }))
        ),
        10_000,
        () => { throw new Error('concurrent gzip hits still pending'); }
      );
      assert.equal(gzipCalls, 1, 'one compression for every concurrent hit');
      for (const res of hits) {
        assert.equal(res.headers['Content-Encoding'], 'gzip');
        assert.equal(res.headers['X-Cache'], 'HIT');
      }
    }
  );
});

test('handler admission: past 128 concurrent executions, 503 closing, no service call', async () => {
  // Every admitted execution waits on the gate inside the
  // service, so all 128 slots stand taken when the next
  // request arrives: it is turned away at once, its
  // connection closes (a pipelined follower behind it is
  // discarded by server.js), and no round is spent on it.
  const gate = Promise.withResolvers();
  let calls = 0;
  const handle = makeHandler(stubService(async () => {
    calls++;
    await gate.promise;
    return serviceResult();
  }));
  const admitted = Array.from({ length: 128 }, () => {
    const res = stubRes();
    return { res, pending: callHandler(handle, { res }) };
  });
  assert.equal(calls, 128, 'every admitted execution reached the service');
  // Every wait in this test is raced: an answer whose
  // flush never settles the handler fails here in
  // seconds instead of hanging to the test timeout.
  const excess = await raceTimeout(
    callHandler(handle),
    5_000,
    () => { throw new Error('turned-away answer still pending'); }
  );
  assert.equal(excess.code, 503);
  assert.deepEqual(JSON.parse(excess.body.toString()),
    { error: 'server busy', code: 'server_busy' });
  assert.equal(excess.headers.Connection, 'close');
  assert.equal(excess.headers['X-Cache'], 'MISS');
  assert.equal(excess.shouldKeepAlive, false, 'the turned-away connection closes');
  assert.equal(calls, 128, 'the turned-away request spent no round');
  gate.resolve();
  await raceTimeout(
    Promise.all(admitted.map(({ pending }) => pending)),
    5_000,
    () => { throw new Error('admitted executions still pending'); }
  );
  assert.ok(admitted.every(({ res }) => res.code === 200), 'admitted executions answer');
  // Slots free as executions settle: the next request is
  // admitted and answered, not turned away.
  const after = await raceTimeout(
    callHandler(handle),
    5_000,
    () => { throw new Error('answer after the gate still pending'); }
  );
  assert.equal(after.code, 200);
  assert.equal(calls, 129);
});

test('handler admission is held to the answer flush, not the handoff', async () => {
  // 128 answers handed to their responses but not flushed
  // (end records without emitting 'finish', as a body queued
  // behind a client that stops reading stands): every slot
  // is still taken, so the next request is turned away
  // instead of minting a 129th retained body. One flush
  // frees exactly one slot; a connection closing under an
  // unflushed answer frees its slot the same way.
  let calls = 0;
  const handle = makeHandler(stubService(async () => {
    calls++;
    return serviceResult();
  }));
  const held = Array.from({ length: 128 }, () => {
    const res = stubRes();
    const end = res.end;
    res.end = (body) => { res.body = body; res.writableEnded = true; };
    return { res, end, pending: callHandler(handle, { res }) };
  });
  await waitFor(
    () => held.every(({ res }) => res.writableEnded),
    'every admitted answer handed to its response'
  );
  assert.equal(calls, 128);
  // Every wait in this test is raced: a flush or close
  // that never settles its handler fails here in seconds
  // instead of hanging to the test timeout.
  const excess = await raceTimeout(
    callHandler(handle),
    5_000,
    () => { throw new Error('turned-away answer still pending'); }
  );
  assert.equal(excess.code, 503, 'unflushed answers still hold every slot');
  assert.equal(calls, 128, 'the turned-away request spent no round');
  held[0].res.emit('finish');
  await raceTimeout(
    held[0].pending,
    5_000,
    () => { throw new Error('flushed answer still pending'); }
  );
  const admitted = await raceTimeout(
    callHandler(handle),
    5_000,
    () => { throw new Error('answer after one flush still pending'); }
  );
  assert.equal(admitted.code, 200, 'one flush frees one slot');
  assert.equal(calls, 129);
  held[1].res.emit('close');
  await raceTimeout(
    held[1].pending,
    5_000,
    () => { throw new Error('closed answer still pending'); }
  );
  const afterClose = await raceTimeout(
    callHandler(handle),
    5_000,
    () => { throw new Error('answer after one close still pending'); }
  );
  assert.equal(afterClose.code, 200, 'a close under an unflushed answer frees its slot');
  for (const { res } of held.slice(2)) res.emit('finish');
  await raceTimeout(
    Promise.all(held.slice(2).map(({ pending }) => pending)),
    5_000,
    () => { throw new Error('flushed answers still pending'); }
  );
});

test('disconnect during a gzip wait frees the handler at once', async () => {
  // Fresh, stored-hit and error answers alike: the shared
  // compression stays held open, the client disconnects,
  // and the handler settles without waiting for the landing
  // (its admission slot frees with it). The compression
  // itself runs on: released afterwards, its landed form
  // serves the next caller.
  const cases = [
    ['fresh', async () => {
      const handle = makeHandler(bigPayloadService({ ...bodyCacheFields() }));
      return { handle, later: () => ask(handle, 'ABCDEFGHIJK', { 'accept-encoding': 'gzip' }) };
    }],
    ['stored hit', async () => {
      const handle = makeHandler(bigPayloadService({ ...bodyCacheFields() }));
      await callHandler(handle); // stored plain, no gzipped form yet
      return { handle, later: () => ask(handle, 'ABCDEFGHIJK', { 'accept-encoding': 'gzip' }) };
    }],
    ['error', async () => {
      const handle = throwingHandler(() => httpError(502, 'x'.repeat(5_000)));
      return { handle, later: () => ask(handle, 'ABCDEFGHIJK', { 'accept-encoding': 'gzip' }) };
    }],
  ];
  for (const [label, setup] of cases) {
    const { handle, later } = await setup();
    await withHeldGzip(1, async (held) => {
      const res = stubRes();
      const pending = callHandler(handle, {
        headers: { 'accept-encoding': 'gzip' },
        res,
      });
      await waitFor(() => held.releases.length === 1, `${label}: compression held open`);
      res.emit('close');
      const settled = await raceTimeout(
        pending.then(() => 'settled'),
        5_000,
        'pending'
      );
      assert.equal(settled, 'settled', `${label}: handler settles at disconnect, gzip still held`);
      assert.equal(res.destroyCalls, 0, `${label}: a disconnect is not a failed answer`);
      held.releaseAll();
    });
    const next = await later();
    assert.equal(
      next.headers['Content-Encoding'],
      'gzip',
      `${label}: the landed form serves the next caller`
    );
  }
});
