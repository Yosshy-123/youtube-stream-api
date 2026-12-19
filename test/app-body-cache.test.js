'use strict';
// HTTP handler tests: the stored-body cache (complete and
// partial payloads, deadlines, eviction).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { httpError } = require('../src/errors');
const { createStreamService } = require('../src/service');
const { createTtlCache } = require('../src/cache');
const { sleep, listen, waitFor } = require('../test-helpers/common');
const {
  stubRes,
  serviceResult,
  stubService,
  bodyCacheFields,
  payloadService,
  bigPayloadService,
  makeHandler,
  callHandler,
} = require('../test-helpers/app');
const { refused, sessionOf, okBothData } = require('../test-helpers/service');

test('partial payloads are body-cached only inside their window and token', async () => {
  let calls = 0;
  let current = true;
  const service = stubService(
    async () => {
      calls++;
      return serviceResult({ ...bodyCacheFields(), partialToken: 7 });
    },
    (token) => current && token === 7
  );
  const handle = makeHandler(service);
  const first = stubRes();
  await callHandler(handle, { res: first });
  assert.equal(first.headers['X-Cache'], 'MISS');
  const second = stubRes();
  await callHandler(handle, { res: second });
  assert.equal(second.headers['X-Cache'], 'HIT');
  assert.equal(calls, 1, 'partial body serves inside its window');
  // A landed session replacement invalidates the token: the stored
  // partial body is dropped and the service is asked again.
  current = false;
  const third = stubRes();
  await callHandler(handle, { res: third });
  assert.equal(third.headers['X-Cache'], 'MISS');
  assert.equal(calls, 2);

  // The partial window itself bounds the stored body.
  let shortCalls = 0;
  const short = makeHandler(
    stubService(async () => {
      shortCalls++;
      return serviceResult({
        payload: { id: 'ABCDEFGHIJK' },
        ...bodyCacheFields(200),
        partialToken: 1,
      });
    })
  );
  await callHandler(short);
  await callHandler(short);
  assert.equal(shortCalls, 1);
  await sleep(260);
  await callHandler(short);
  assert.equal(shortCalls, 2, 'partial body expires with the failure window');
});

test('body-cache deadline is the service absolute moment: gzip time does not extend it', async () => {
  const original = zlib.gzip;
  zlib.gzip = (buf, opts, cb) => setTimeout(() => original(buf, opts, cb), 900);
  try {
    let calls = 0;
    const handle = makeHandler(
      stubService(async () => {
        calls++;
        return serviceResult({
          payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) },
          complete: true,
          ...bodyCacheFields(300),
        });
      })
    );
    const first = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(first.code, 200);
    // The plain body was stored before the gzip wait, but the
    // deadline 300ms out elapsed during the 900ms gzip, so it
    // is already expired and the next request asks again.
    const second = stubRes();
    await callHandler(handle, { res: second });
    assert.equal(calls, 2);
    assert.equal(second.headers['X-Cache'], 'MISS');
  } finally {
    zlib.gzip = original;
  }
});

test('a gzip landing after its body expired does not evict a live body', async () => {
  const original = zlib.gzip;
  zlib.gzip = (buf, opts, cb) => setTimeout(() => original(buf, opts, cb), 900);
  try {
    // Incompressible data, so the adopted gzip form charges
    // about as much as the plain form: the budget fits both
    // plain bodies, but not a third charge for the dead one.
    const data = Array.from({ length: 2_000 }, (_, i) =>
      String.fromCharCode(33 + ((i * 7919) % 90))).join('');
    const spans = { AAAAAAAAAAA: 300, CCCCCCCCCCC: 60_000 };
    const handle = makeHandler(
      stubService(async (id) => serviceResult({
        payload: { id, data },
        complete: true,
        ...bodyCacheFields(spans[id]),
      })),
      { bodyCacheMaxBytes: 5_000 }
    );
    const live = await callHandler(handle, { url: '/api/stream?id=CCCCCCCCCCC' });
    assert.equal(live.headers['X-Cache'], 'MISS');
    // Stored plain, then the gzip lands at 900ms, past the
    // 300ms deadline: adoption must drop the dead entry, not
    // charge it and evict the live oldest body.
    const dying = await callHandler(handle, {
      url: '/api/stream?id=AAAAAAAAAAA',
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(dying.code, 200);
    const liveAgain = await callHandler(handle, { url: '/api/stream?id=CCCCCCCCCCC' });
    assert.equal(liveAgain.headers['X-Cache'], 'HIT', 'the live body survived the dead adoption');
  } finally {
    zlib.gzip = original;
  }
});

test('real HTTP HEAD gets 405 headers and no body', async (t) => {
  const server = http.createServer(makeHandler(payloadService));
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

test('a failed lazy gzip answers plain and the next hit retries it', async () => {
  let calls = 0;
  let gzipCalls = 0;
  const handle = makeHandler({
    getStreams: async () => {
      calls++;
      return {
        payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) },
        cached: false,
        complete: true,
        bodyCacheUntilAt: Date.now() + 60_000,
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
    const first = stubRes();
    await callHandler(handle, { res: first });
    assert.equal(first.code, 200);
    // A gzip hit attempts the lazy compression, fails, and
    // answers the stored plain body as a HIT.
    const second = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(second.code, 200);
    assert.equal(second.headers['X-Cache'], 'HIT');
    assert.equal(second.headers['Content-Encoding'], undefined);
    assert.equal(gzipCalls, 1);
    // The failure is not recorded: the next hit retries.
    const third = stubRes();
    await handle(
      { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
      third
    );
    assert.equal(third.code, 200);
    assert.equal(third.headers['Content-Encoding'], undefined);
    assert.equal(gzipCalls, 2, 'compression is retried on the next hit');
    assert.equal(calls, 1, 'the stored body is still the one serving');
  } finally {
    zlib.gzip = originalGzip;
  }
  // With compression working again, a hit serves the gzipped form.
  const recovered = stubRes();
  await handle(
    { method: 'GET', url: '/api/stream?id=ABCDEFGHIJK', headers: { 'accept-encoding': 'gzip' } },
    recovered
  );
  assert.equal(recovered.code, 200);
  assert.equal(recovered.headers['X-Cache'], 'HIT');
  assert.equal(recovered.headers['Content-Encoding'], 'gzip');
});

test('integration: a complete set stays body-cached after the background replacement lands', async () => {
  // VISIONOS refuses (403) while IOS + ANDROID_VR answer whole: the set
  // is complete and its body is cached. The background session
  // replacement then lands and deletes the VISIONOS failure
  // entry — but a complete body is not dropped for that, so the
  // next request is a body-cache HIT and nothing is re-fetched.
  const fetches = [];
  let releaseReplacement;
  const replacementGate = new Promise((r) => (releaseReplacement = r));
  let replacementLanded = false;
  const service = createStreamService({
    fetchPlayer: async (id, client, resolveSession) => {
      await resolveSession(); // production player resolves at fetch start
      const name = client.context.clientName;
      fetches.push(name);
      if (name === 'VISIONOS') return refused();
      return okBothData(name);
    },
    cache: createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 192 * 1024 * 1024 }),
    session: {
      get: async () => sessionOf('v1'),
      refresh: async () => {
        await replacementGate; // lands only when released below
        replacementLanded = true;
        return sessionOf('v2');
      },
    },
    retryDelaysMs: [0, 0],
    refusalCooldownMs: 0,
    failureCacheMs: 15_000,
    goneCacheMs: 60_000,
  });
  const handle = makeHandler(service);
  const first = stubRes();
  await callHandler(handle, { res: first });
  assert.equal(first.code, 200);
  assert.equal(first.headers['X-Cache'], 'MISS');
  assert.deepEqual(fetches.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);
  // Let the background replacement land (deleting the VISIONOS
  // failure entry), then ask again.
  releaseReplacement();
  await waitFor(() => replacementLanded, 'the background replacement to land');
  assert.ok(replacementLanded, 'background replacement landed');
  await new Promise((r) => setImmediate(r)); // the deletion lands with the replacement
  const fetchesBefore = fetches.length;
  const second = stubRes();
  await callHandler(handle, { res: second });
  assert.equal(second.code, 200);
  assert.equal(second.headers['X-Cache'], 'HIT', 'complete body survives the replacement');
  assert.equal(fetches.length, fetchesBefore, 'no route was re-fetched');
  assert.equal(second.body.toString(), first.body.toString());
});

test('only the plain origin-form request target routes; other forms are 404', async () => {
  const handle = makeHandler(payloadService);
  const ok = stubRes();
  await callHandler(handle, { res: ok });
  assert.equal(ok.code, 200);
  assert.equal(JSON.parse(ok.body.toString()).id, 'ABCDEFGHIJK');
  // Absolute-form, asterisk-form, dot segments and a fragment
  // in the path are all unknown paths: 404, never routed.
  for (const url of [
    'http://localhost:8080/api/stream?id=ABCDEFGHIJK',
    'https://example.com/api/stream?id=ABCDEFGHIJK',
    'ftp://localhost:8080/api/stream?id=ABCDEFGHIJK',
    '*',
    '/x/../api/stream?id=ABCDEFGHIJK',
    '/./api/stream?id=ABCDEFGHIJK',
    '/api/./stream?id=ABCDEFGHIJK',
    '/api/stream#frag?id=ABCDEFGHIJK',
  ]) {
    const res = stubRes();
    await callHandler(handle, { url, res });
    assert.equal(res.code, 404, url);
  }
});

test('a large error body is gzipped like a large payload', async () => {
  const message = 'x'.repeat(5_000);
  const handle = makeHandler(
    stubService(async () => {
      throw httpError(502, message);
    })
  );
  const res = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(res.code, 502);
  assert.equal(res.headers['Content-Encoding'], 'gzip');
  assert.equal(JSON.parse(zlib.gunzipSync(res.body).toString()).error, message);
  // Without gzip acceptance the same error stays plain.
  const plain = stubRes();
  await callHandler(handle, { res: plain });
  assert.equal(plain.headers['Content-Encoding'], undefined);
  assert.equal(JSON.parse(plain.body.toString()).error, message);
});

test('a GET carrying an unread body closes the connection after the response', async () => {
  // The body is never consumed; left on a keep-alive socket its
  // bytes would be parsed as the next request. The response
  // therefore carries Connection: close and the socket is not
  // kept alive — on the success path and on errors alike. A
  // body is declared by any Transfer-Encoding header at all,
  // or by a Content-Length that reads as a positive number.
  const closing = [
    { 'content-length': '5' },
    { 'content-length': '005' },
    { 'content-length': ' 5' },
    { 'content-length': '5 ' },
    { 'content-length': '+5' },
    { 'content-length': '5.0' },
    { 'content-length': '0x5' },
    { 'content-length': ['5'] },
    { 'content-length': '9'.repeat(30) },
    { 'transfer-encoding': 'chunked' },
    { 'transfer-encoding': 'identity' },
    { 'transfer-encoding': '' },
  ];
  for (const headers of closing) {
    const res = await callHandler(makeHandler(payloadService), { headers });
    assert.equal(res.code, 200, JSON.stringify(headers));
    assert.equal(res.headers.Connection, 'close', JSON.stringify(headers));
    assert.equal(res.shouldKeepAlive, false, JSON.stringify(headers));
  }
  const notClosing = [
    {},
    { 'content-length': '0' },
    { 'content-length': '00' },
    { 'content-length': '' },
  ];
  for (const headers of notClosing) {
    const res = await callHandler(makeHandler(payloadService), { headers });
    assert.equal(res.code, 200, JSON.stringify(headers));
    assert.equal(res.headers.Connection, undefined, JSON.stringify(headers));
    assert.equal(res.shouldKeepAlive, true, JSON.stringify(headers));
  }
  const errRes = await callHandler(makeHandler(payloadService), {
    url: '/nope',
    headers: { 'content-length': '5' },
  });
  assert.equal(errRes.code, 404);
  assert.equal(errRes.headers.Connection, 'close');
  assert.equal(errRes.shouldKeepAlive, false);
});

test('body cache byte budget evicts oldest bodies under the count cap', async () => {
  let calls = 0;
  const service = stubService(async (id) => {
    calls++;
    return serviceResult({
      payload: { id, data: 'x'.repeat(2_000) },
      complete: true,
      ...bodyCacheFields(),
    });
  });
  // Each body charges its actual length (~2KB); the budget fits two, not three.
  const handle = makeHandler(service, { bodyCacheMaxBytes: 5_000 });
  const get = async (id) => {
    const res = stubRes();
    await callHandler(handle, { url: `/api/stream?id=${id}`, res });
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
  const service = stubService(async (id) => {
    calls++;
    return serviceResult({
      payload: { id, data: 'x'.repeat(10_000) },
      complete: true,
      ...bodyCacheFields(),
    });
  });
  const handle = makeHandler(service, { bodyCacheMaxBytes: 5_000 });
  for (let i = 0; i < 2; i++) {
    const res = stubRes();
    await callHandler(handle, { url: '/api/stream?id=AAAAAAAAAAA', res });
    assert.equal(res.code, 200);
    assert.equal(res.headers['X-Cache'], 'MISS');
  }
  assert.equal(calls, 2, 'the oversized body is never replayed from cache');
});

test('a long Accept-Encoding is parsed; an over-long query is 400', async () => {
  const handle = makeHandler(bigPayloadService({ cached: true }));
  const res = await callHandler(handle, {
    headers: { 'accept-encoding': `gzip, ${'*;q=0,'.repeat(100)}` },
  });
  assert.equal(res.code, 200);
  assert.equal(res.headers['Content-Encoding'], 'gzip', 'the explicit gzip token wins over the star refusal');
  const resLong = await callHandler(handle, {
    url: `/api/stream?id=ABCDEFGHIJK&x=${'y'.repeat(3_000)}`,
  });
  assert.equal(resLong.code, 400, 'the query is not the plain id form');
});

test('storing a body prunes expired bodies instead of evicting live ones', async () => {
  // The byte budget fits two bodies. C (long deadline) and A
  // (short) are stored; after A expires, storing B must prune
  // A -- if it merely evicted oldest-first for budget, C would
  // go instead and its next request would miss.
  const calls = new Map();
  const spans = { AAAAAAAAAAA: 30, BBBBBBBBBBB: 60_000, CCCCCCCCCCC: 60_000 };
  const handle = makeHandler(
    stubService(async (id) => {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      return serviceResult({
        payload: { id, data: 'x'.repeat(100) },
        complete: true,
        ...bodyCacheFields(spans[id]),
      });
    }),
    { bodyCacheMaxBytes: 300 }
  );
  const ask = (id) => callHandler(handle, { url: `/api/stream?id=${id}` });
  await ask('CCCCCCCCCCC');
  await ask('AAAAAAAAAAA');
  await sleep(60); // A's deadline passes; nobody asks for A
  await ask('BBBBBBBBBBB'); // the store prunes A
  const cAgain = await ask('CCCCCCCCCCC');
  assert.equal(cAgain.headers['X-Cache'], 'HIT', 'the live oldest body survived the prune');
  assert.equal(calls.get('CCCCCCCCCCC'), 1);
  const aAgain = await ask('AAAAAAAAAAA');
  assert.equal(aAgain.headers['X-Cache'], 'MISS', 'the expired body was pruned');
  assert.equal(calls.get('AAAAAAAAAAA'), 2);
});

test('a gzip recharge prunes expired bodies instead of evicting live ones', async () => {
  // The byte budget fits three plain bodies but not a fourth
  // charge for a gzipped form. A (live, oldest), B (short
  // deadline) and C (live) are stored plain; after B expires,
  // a gzip hit on C recharges the budget. The expired B must
  // be pruned for that charge -- evicting oldest-first without
  // pruning would drop the live A instead.
  const calls = new Map();
  const spans = { AAAAAAAAAAA: 60_000, BBBBBBBBBBB: 30, CCCCCCCCCCC: 60_000 };
  const handle = makeHandler(
    stubService(async (id) => {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      return serviceResult({
        payload: { id, data: 'x'.repeat(2_000) },
        complete: true,
        ...bodyCacheFields(spans[id]),
      });
    }),
    { bodyCacheMaxBytes: 6_100 }
  );
  const ask = (id, headers) => callHandler(handle, { url: `/api/stream?id=${id}`, headers });
  await ask('AAAAAAAAAAA');
  await ask('BBBBBBBBBBB');
  await ask('CCCCCCCCCCC');
  await sleep(60); // B's deadline passes; nobody asks for B
  const cGzip = await ask('CCCCCCCCCCC', { 'accept-encoding': 'gzip' });
  assert.equal(cGzip.headers['X-Cache'], 'HIT');
  assert.equal(cGzip.headers['Content-Encoding'], 'gzip');
  const aAgain = await ask('AAAAAAAAAAA');
  assert.equal(aAgain.headers['X-Cache'], 'HIT', 'the live oldest body survived the recharge');
  assert.equal(calls.get('AAAAAAAAAAA'), 1);
  const bAgain = await ask('BBBBBBBBBBB');
  assert.equal(bAgain.headers['X-Cache'], 'MISS', 'the expired body was pruned');
  assert.equal(calls.get('BBBBBBBBBBB'), 2);
});

test('a failed adopted gzip clears the stored promise so the next hit retries', async () => {
  // The first request accepts gzip, so compression starts before
  // the plain body is stored and the stored entry adopts that
  // promise. Its failure answers plain to the first caller and
  // must not poison the stored entry: the next hit compresses
  // again instead of awaiting the same failure forever.
  let calls = 0;
  const handle = makeHandler(
    stubService(async () => {
      calls++;
      return serviceResult({
        payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) },
        complete: true,
        ...bodyCacheFields(),
      });
    })
  );
  const originalGzip = zlib.gzip;
  let gzipCalls = 0;
  zlib.gzip = (buf, options, cb) => {
    gzipCalls++;
    if (gzipCalls === 1) cb(new Error('compression exploded'));
    else originalGzip(buf, options, cb);
  };
  try {
    const first = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(first.code, 200, 'the adopted compression failure answers plain');
    assert.equal(first.headers['Content-Encoding'], undefined);
    await new Promise((r) => setImmediate(r)); // the adoption clears its promise
    const second = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(second.code, 200);
    assert.equal(second.headers['X-Cache'], 'HIT', 'the stored plain body served the retry');
    assert.equal(second.headers['Content-Encoding'], 'gzip');
    assert.equal(gzipCalls, 2, 'compression was retried, not replayed');
    assert.equal(calls, 1, 'the service was asked once');
  } finally {
    zlib.gzip = originalGzip;
  }
});
