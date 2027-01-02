'use strict';
// HTTP handler tests: the stored-body cache (complete and
// partial payloads, deadlines, eviction), shared
// error-body and unstored-body forms, and the
// request-shape edges beside
// them (HEAD, origin-form targets, unread bodies, long
// headers).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { httpError } = require('../src/errors');
const { nowMs } = require('../src/clock');
const { flush, raceTimeout, listen, request, waitFor, withFixedNow, trackSockets, withConsoleError } = require('../test-helpers/common');
const {
  withGzip,
  withHeldGzip,
  withFailingFirstGzip,
  serviceResult,
  stubService,
  bodyCacheFields,
  payloadService,
  bigPayload,
  bigPayloadService,
  makeHandler,
  throwingHandler,
  countingHandler,
  callHandler,
  ask,
} = require('../test-helpers/app');
const { sessionOf, recordingService, okData, refused } = require('../test-helpers/service');

// Deterministic pseudo-random data: its gzipped form stays
// about as large as the plain form.
function incompressibleData() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let state = 123_456_789;
  return Array.from({ length: 2_000 }, () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) | 0;
    return alphabet[(state >>> 16) % alphabet.length];
  }).join('');
}

test('a body with a cache deadline is served from cache only inside its window', async () => {
  // On a frozen clock: the inside-window hit is judged at
  // the storing moment itself, so load cannot carry it
  // past the deadline before it runs; the clock is then
  // set past the deadline outright for the expiry probe.
  await withFixedNow(1_000_000, async (setNow) => {
    const { handle, counter } = countingHandler(() =>
      serviceResult({ ...bodyCacheFields() })
    );
    const first = await callHandler(handle);
    assert.equal(first.headers['X-Cache'], 'MISS');
    const second = await callHandler(handle);
    assert.equal(second.headers['X-Cache'], 'HIT');
    assert.equal(counter.calls, 1, 'partial body serves inside its window');
    // The partial window itself bounds the stored body.
    const { handle: short, counter: shortCounter } = countingHandler(() =>
      serviceResult({ payload: { id: 'ABCDEFGHIJK' }, ...bodyCacheFields(1000) })
    );
    await callHandler(short);
    await callHandler(short);
    assert.equal(shortCounter.calls, 1);
    setNow(1_001_300);
    await callHandler(short);
    assert.equal(shortCounter.calls, 2, 'partial body expires with the failure window');
  });
});

test('body-cache deadline is the service absolute moment: gzip time does not extend it', async () => {
  await withGzip(
    (originalGzip, buf, options, cb) =>
      setTimeout(() => originalGzip(buf, options, cb), 900),
    async () => {
      const { handle, counter } = countingHandler(() =>
        serviceResult({ payload: bigPayload(), ...bodyCacheFields(300) })
      );
      const first = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(first.code, 200);
      // The deadline bounds retention for later hits, not
      // this round's own answer: the fresh body is sent as
      // a MISS even though the gzip wait crossed it. (A hit
      // waiter crossing its deadline falls through instead;
      // the tests below pin that side.)
      assert.equal(first.headers['X-Cache'], 'MISS');
      assert.equal(
        JSON.parse(zlib.gunzipSync(first.body).toString()).id,
        'ABCDEFGHIJK'
      );
      // The plain body was stored before the gzip wait, but the
      // deadline 300ms out elapsed during the 900ms gzip, so it
      // is already expired and the next request asks again.
      const second = await callHandler(handle);
      assert.equal(counter.calls, 2);
      assert.equal(second.headers['X-Cache'], 'MISS');
    }
  );
});

test('a gzip landing after its body expired does not evict a live body', async () => {
  await withGzip(
    (originalGzip, buf, options, cb) =>
      setTimeout(() => originalGzip(buf, options, cb), 900),
    async () => {
      // Incompressible data, so the made gzip form charges
      // about as much as the plain form: the budget fits both
      // plain bodies, but not a third charge for the dead one.
      const data = incompressibleData();
      const spans = { AAAAAAAAAAA: 300, CCCCCCCCCCC: 60_000 };
      const handle = makeHandler(
        stubService(async (id) => serviceResult({
          payload: { id, data },
          ...bodyCacheFields(spans[id]),
        })),
        { bodyCacheMaxCharge: 5_000 }
      );
      const live = await ask(handle, 'CCCCCCCCCCC');
      assert.equal(live.headers['X-Cache'], 'MISS');
      // Stored plain, then the gzip lands at 900ms, past the
      // 300ms deadline: recharging must drop the dead entry,
      // not charge it and evict the live oldest body.
      const dying = await ask(handle, 'AAAAAAAAAAA', { 'accept-encoding': 'gzip' });
      assert.equal(dying.code, 200);
      const liveAgain = await ask(handle, 'CCCCCCCCCCC');
      assert.equal(liveAgain.headers['X-Cache'], 'HIT', 'the live body survived the dead recharge');
    }
  );
});

test('a hit whose body is replaced during its gzip wait answers from the standing newer body', async () => {
  // The waited-on body is evicted while its lazy gzip is
  // held, a fresh round then stores a newer body for the
  // same id, and the waited-on body's own deadline passes
  // before the held compression lands. The waiter must
  // still answer from that standing newer body as a HIT --
  // its gzipped form if one is already made, otherwise
  // plain, with no second compression -- not fall through
  // to the service beside it (a third round here would
  // 502): the passed deadline is the waited-on body's,
  // not the standing one's. A fixed clock the test moves
  // past that deadline pins the overlap without a sleep.
  const realNow = Date.now;
  await withFixedNow(realNow(), async (setNow) => {
    for (const newerGzipped of [false, true]) {
      setNow(realNow());
      const { handle, counter } = countingHandler(
        (id, total, n) => {
          if (id === 'AAAAAAAAAAA' && n > 2) throw httpError(502, 'no third round');
          return serviceResult({
            payload: {
              id,
              data: (id === 'AAAAAAAAAAA' ? String(n) : 'x').repeat(5_000),
            },
            // The waited-on body alone carries the short
            // deadline the clock is moved past below.
            ...(id === 'AAAAAAAAAAA' && n === 1
              ? bodyCacheFields(1_000)
              : bodyCacheFields()),
            roundSeq: total,
          });
        },
        { bodyCacheMaxEntries: 2 }
      );
      await withHeldGzip(1, async (held) => {
        assert.equal((await ask(handle, 'AAAAAAAAAAA')).headers['X-Cache'], 'MISS');
        const waiter = ask(handle, 'AAAAAAAAAAA', { 'accept-encoding': 'gzip' });
        await flush();
        assert.equal(held.calls, 1, 'the lazy gzip is held');
        // Two other bodies evict the waited-on one; asking
        // again then stores the newer body.
        await ask(handle, 'BBBBBBBBBBB');
        await ask(handle, 'CCCCCCCCCCC');
        const newer = await ask(handle, 'AAAAAAAAAAA',
          newerGzipped ? { 'accept-encoding': 'gzip' } : undefined
        );
        assert.equal(newer.headers['X-Cache'], 'MISS');
        assert.equal(JSON.parse(
          newerGzipped
            ? zlib.gunzipSync(newer.body).toString()
            : newer.body.toString()
        ).data[0], '2');
        setNow(Date.now() + 2_000); // past the waited-on deadline; the newer body stands
        held.releaseAll();
        const waited = await waiter;
        assert.equal(waited.code, 200, 'the standing newer body answers, not a third round');
        assert.equal(waited.headers['X-Cache'], 'HIT');
        assert.equal(counter.byId.get('AAAAAAAAAAA'), 2, 'no extra service call');
        if (newerGzipped) {
          assert.equal(waited.headers['Content-Encoding'], 'gzip');
          assert.equal(waited.body, newer.body, 'the already-made gzipped form serves');
          assert.equal(held.calls, 2, 'no second compression for the waiter');
        } else {
          assert.equal(waited.headers['Content-Encoding'], undefined,
            'no gzipped form made yet: plain, without waiting for one');
          assert.equal(JSON.parse(waited.body.toString()).data[0], '2');
          assert.equal(held.calls, 1, 'no second compression for the waiter');
        }
        const again = await ask(handle, 'AAAAAAAAAAA');
        assert.equal(again.headers['X-Cache'], 'HIT');
        assert.equal(JSON.parse(again.body.toString()).data[0], '2');
        assert.equal(counter.byId.get('AAAAAAAAAAA'), 2);
      });
    }
  });
});

test('a body-cache hit refreshes LRU order: the untouched body evicts first', async () => {
  const { handle } = countingHandler(
    (id) => serviceResult({ payload: { id }, ...bodyCacheFields() }),
    { bodyCacheMaxEntries: 2 }
  );
  assert.equal((await ask(handle, 'AAAAAAAAAAA')).headers['X-Cache'], 'MISS');
  assert.equal((await ask(handle, 'BBBBBBBBBBB')).headers['X-Cache'], 'MISS');
  assert.equal((await ask(handle, 'AAAAAAAAAAA')).headers['X-Cache'], 'HIT');
  assert.equal((await ask(handle, 'CCCCCCCCCCC')).headers['X-Cache'], 'MISS');
  assert.equal(
    (await ask(handle, 'AAAAAAAAAAA')).headers['X-Cache'],
    'HIT',
    'the hit body survived the eviction'
  );
  assert.equal(
    (await ask(handle, 'BBBBBBBBBBB')).headers['X-Cache'],
    'MISS',
    'the untouched body was evicted'
  );
});

test('a hit whose deadline passes during its gzip wait falls through to the service', async () => {
  // The plain body is stored, a gzip hit starts its lazy
  // compression, and the deadline passes while that
  // compression is held, with no newer body standing.
  // When it lands, the waiter must not answer with the
  // expired body (plain or gzipped): it falls through to
  // the service and answers the fresh round as a MISS. A
  // fixed clock the test moves past the deadline pins the
  // overlap without a sleep, as in the newer-body test
  // above: load cannot move the deadline before the
  // waiter's lookup.
  await withFixedNow(Date.now(), async (setNow) => {
    const { handle, counter } = countingHandler((id, total) =>
      serviceResult({
        payload: { id: 'ABCDEFGHIJK', data: String(total).repeat(5_000) },
        ...bodyCacheFields(total === 1 ? 1_000 : 60_000),
        roundSeq: total,
      })
    );
    await withHeldGzip(1, async (held) => {
      const first = await callHandler(handle);
      assert.equal(first.headers['X-Cache'], 'MISS');
      assert.equal(JSON.parse(first.body.toString()).data[0], '1');
      const waiter = callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      await flush();
      assert.equal(held.calls, 1, 'the lazy gzip is held');
      assert.equal(counter.calls, 1, 'the hit has not asked the service yet');
      setNow(Date.now() + 2_000); // the stored body's deadline passes while held
      held.releaseAll();
      const waited = await waiter;
      assert.equal(waited.code, 200);
      assert.equal(waited.headers['X-Cache'], 'MISS',
        'the expired body does not answer; the fresh round does');
      assert.equal(counter.calls, 2, 'the waiter fell through to the service');
      assert.equal(waited.headers['Content-Encoding'], 'gzip');
      assert.equal(JSON.parse(zlib.gunzipSync(waited.body).toString()).data[0], '2',
        'the fresh body answers, not the expired one');
      const again = await callHandler(handle);
      assert.equal(again.headers['X-Cache'], 'HIT');
      assert.equal(JSON.parse(again.body.toString()).data[0], '2');
      assert.equal(counter.calls, 2);
    });
  });
});

test('a hit at exactly its deadline after its gzip wait falls through to the service', async () => {
  // The equality moment of the wait-end re-check: the
  // stored body is live when the gzip hit looks it up, and
  // the clock stands at exactly its deadline when the held
  // compression lands. At the deadline the body is expired,
  // so the waiter falls through to the service instead of
  // answering the stored body as a HIT.
  const deadline = nowMs() + 60_000;
  const { handle, counter } = countingHandler((id, total) =>
    serviceResult({
      payload: { id: 'ABCDEFGHIJK', data: String(total).repeat(5_000) },
      bodyCacheUntilAt: total === 1 ? deadline : nowMs() + 60_000,
      roundSeq: total,
    })
  );
  await withFixedNow(deadline - 1_000, async (setNow) => {
    await withHeldGzip(1, async (held) => {
      const first = await callHandler(handle);
      assert.equal(first.headers['X-Cache'], 'MISS');
      setNow(deadline - 1); // live at the hit's lookup
      const waiter = callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      await flush();
      assert.equal(held.calls, 1, 'the lazy gzip is held');
      assert.equal(counter.calls, 1, 'the hit has not asked the service yet');
      setNow(deadline); // exactly the deadline when it lands
      held.releaseAll();
      const waited = await waiter;
      assert.equal(waited.code, 200);
      assert.equal(waited.headers['X-Cache'], 'MISS',
        'at the deadline the stored body does not answer; the fresh round does');
      assert.equal(counter.calls, 2, 'the waiter fell through to the service');
      assert.equal(
        JSON.parse(zlib.gunzipSync(waited.body).toString()).data[0],
        '2',
        'the fresh body answers, not the expired one'
      );
    });
  });
});

test('real HTTP HEAD gets 405 headers and no body', async (t) => {
  const server = http.createServer(makeHandler(payloadService()));
  trackSockets(t, server);
  await listen(server);
  const { status, headers, body } = await request(server.address().port, 'HEAD', '/api/stream?id=ABCDEFGHIJK');
  assert.equal(status, 405);
  assert.equal(headers.allow, 'GET');
  assert.equal(body, '', 'HEAD responses carry no body on the wire');
});

test('a failed lazy gzip answers plain and the next hit retries it', async () => {
  let gzipCalls = 0;
  const { handle, counter } = countingHandler((id, total) =>
    serviceResult({ payload: bigPayload(), ...bodyCacheFields(), roundSeq: total })
  );
  await withGzip(
    (originalGzip, buf, options, cb) => {
      gzipCalls++;
      cb(new Error('compression exploded'));
    },
    async () => {
      // First request plain: stored without compression.
      const first = await callHandler(handle);
      assert.equal(first.code, 200);
      // A gzip hit attempts the lazy compression, fails, and
      // answers the stored plain body as a HIT.
      const second = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(second.code, 200);
      assert.equal(second.headers['X-Cache'], 'HIT');
      assert.equal(second.headers['Content-Encoding'], undefined);
      assert.equal(gzipCalls, 1);
      // The failure is not recorded: the next hit retries.
      const third = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(third.code, 200);
      assert.equal(third.headers['Content-Encoding'], undefined);
      assert.equal(gzipCalls, 2, 'compression is retried on the next hit');
      assert.equal(counter.calls, 1, 'the stored body is still the one serving');
    }
  );
  // With compression working again, a hit serves the gzipped form.
  const recovered = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(recovered.code, 200);
  assert.equal(recovered.headers['X-Cache'], 'HIT');
  assert.equal(recovered.headers['Content-Encoding'], 'gzip');
});

test('integration: a complete set with a failed route stays body-cached until its deadline', async () => {
  // VISIONOS refuses (403) while ANDROID_VR, ANDROID and IOS
  // answer whole: the set is complete (ANDROID whole with
  // the IOS HLS manifest) and its body is cached until the
  // failure
  // window's end. The background session replacement landing
  // and deleting the VISIONOS failure entry does not drop
  // the body early; the deadline is the bound.
  const { promise: replacementGate, resolve: releaseReplacement } = Promise.withResolvers();
  let replacementLanded = false;
  const { svc: service, called: fetches } = recordingService(
    async (id, name) => {
      if (name === 'VISIONOS') return refused();
      const data = okData(name);
      // The IOS answer states the HLS manifest the complete
      // set needs; the other fallbacks state none.
      if (name === 'IOS') {
        data.streamingData.hlsManifestUrl =
          'https://x.googlevideo.com/hls.m3u8';
      }
      return data;
    },
    {
      session: {
        get: async () => sessionOf('v1'),
        refresh: async () => {
          await replacementGate; // lands only when released below
          replacementLanded = true;
          return sessionOf('v2');
        },
      },
    }
  );
  const handle = makeHandler(service);
  const first = await callHandler(handle);
  assert.equal(first.code, 200);
  assert.equal(first.headers['X-Cache'], 'MISS');
  assert.deepEqual(fetches.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);
  // Let the background replacement land (deleting the VISIONOS
  // failure entry), then ask again.
  releaseReplacement();
  await waitFor(() => replacementLanded, 'the background replacement to land');
  await flush(); // the deletion lands with the replacement
  const fetchesBefore = fetches.length;
  const second = await callHandler(handle);
  assert.equal(second.code, 200);
  assert.equal(second.headers['X-Cache'], 'HIT', 'body stands until its deadline');
  assert.equal(fetches.length, fetchesBefore, 'the round did not re-run');
  assert.equal(second.body.toString(), first.body.toString());
});

test('only the plain origin-form request target routes; other forms are 404', async () => {
  const handle = makeHandler(payloadService());
  const ok = await callHandler(handle);
  assert.equal(ok.code, 200);
  assert.equal(JSON.parse(ok.body.toString()).id, 'ABCDEFGHIJK');
  // Absolute-form, asterisk-form, dot segments and a fragment
  // in the path are all unknown paths: 404, never routed.
  for (const url of [
    'http://localhost:8080/api/stream?id=ABCDEFGHIJK',
    'https://rr.googlevideo.com/api/stream?id=ABCDEFGHIJK',
    'ftp://localhost:8080/api/stream?id=ABCDEFGHIJK',
    '*',
    '/x/../api/stream?id=ABCDEFGHIJK',
    '/./api/stream?id=ABCDEFGHIJK',
    '/api/./stream?id=ABCDEFGHIJK',
    '/api/stream#frag?id=ABCDEFGHIJK',
  ]) {
    const res = await callHandler(handle, { url });
    assert.equal(res.code, 404, url);
  }
});

test('a large error body is gzipped like a large payload', async () => {
  const message = 'x'.repeat(5_000);
  const handle = throwingHandler(() => httpError(502, message));
  const res = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(res.code, 502);
  assert.equal(res.headers['Retry-After'], undefined);
  assert.equal(res.headers['Content-Encoding'], 'gzip');
  assert.equal(JSON.parse(zlib.gunzipSync(res.body).toString()).error, message);
  // Without gzip acceptance the same error stays plain.
  const plain = await callHandler(handle);
  assert.equal(plain.headers['Content-Encoding'], undefined);
  assert.equal(JSON.parse(plain.body.toString()).error, message);
});

test('coalesced callers share one error body: serialized and gzipped once', async () => {
  // One round's subscribers all hold the one error object,
  // as they hold the one payload: the plain body is
  // serialized once and the gzipped form made once, so
  // fifty concurrent gzip callers all answer gzipped from
  // the one form -- waiting on it spends no admission slot
  // -- instead of four compressing and the rest answering
  // plain from fifty copies.
  const message = 'x'.repeat(5_000);
  const error = httpError(502, message, { cached: true });
  const handle = throwingHandler(() => error);
  const originalStringify = JSON.stringify;
  let serializations = 0;
  JSON.stringify = (value, ...rest) => {
    if (value?.error === message) serializations++;
    return originalStringify(value, ...rest);
  };
  try {
    await withHeldGzip(0, async (gzip) => {
      // Bounded: a sharing failure that never releases the
      // waiting callers fails here instead of hanging.
      const ress = await raceTimeout(Promise.all(
        Array.from({ length: 50 }, () =>
          callHandler(handle, { headers: { 'accept-encoding': 'gzip' } }))
      ), 10_000, () => { throw new Error('concurrent gzip callers still pending'); });
      for (const res of ress) {
        assert.equal(res.code, 502);
        assert.equal(res.headers['Content-Encoding'], 'gzip');
        assert.equal(res.headers['X-Cache'], 'HIT');
        assert.equal(res.body, ress[0].body, 'the one gzipped form serves every caller');
      }
      assert.equal(JSON.parse(zlib.gunzipSync(ress[0].body).toString()).error, message);
      // A plain caller shares the one plain body too, and
      // neither form is remade for a later caller while the
      // error lives.
      const plainA = await callHandler(handle);
      const plainB = await callHandler(handle);
      assert.equal(plainA.headers['Content-Encoding'], undefined);
      assert.equal(plainA.body, plainB.body, 'the one plain body serves every caller');
      assert.equal(JSON.parse(plainA.body.toString()).error, message);
      const again = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(again.body, ress[0].body);
      assert.equal(serializations, 1, 'the error body is serialized once');
      assert.equal(gzip.calls, 1, 'the error body is gzipped once');
    });
  } finally {
    JSON.stringify = originalStringify;
  }
});

test('distinct errors never share a body form', async () => {
  // Sharing is by identity alone: a different message
  // answers its own body, and the same message on a distinct
  // recordless error object is serialized and gzipped for
  // itself, never answered from the first error's forms. A
  // failure-cache replay instead carries its standing
  // record's identity (the integration test below).
  const messages = ['a'.repeat(5_000), 'b'.repeat(5_000), 'a'.repeat(5_000)];
  let next = 0;
  const handle = throwingHandler(() => httpError(502, messages[next++]));
  await withHeldGzip(0, async (gzip) => {
    const ress = [];
    for (let i = 0; i < messages.length; i++) {
      ress.push(await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } }));
    }
    for (let i = 0; i < messages.length; i++) {
      assert.equal(ress[i].code, 502);
      assert.equal(ress[i].headers['Content-Encoding'], 'gzip');
      assert.equal(JSON.parse(zlib.gunzipSync(ress[i].body).toString()).error, messages[i]);
    }
    assert.notEqual(ress[0].body, ress[2].body, 'same text, distinct error: no shared form');
    assert.equal(gzip.calls, 3, 'each distinct error compresses for itself');
  });
});

test('integration: a failure-cache replay shares the fresh failure body forms', async () => {
  // Both main routes answer an age restriction with a long
  // reason: the surfaced record stands in the failure
  // cache, and the repeat round replays it, surfacing a
  // fresh error over the same record. Its body forms are
  // the ones the fresh failure made -- serialized and
  // gzipped once -- while X-Cache is each round's own
  // judgment (MISS, then HIT).
  const message = 'x'.repeat(5_000);
  const { svc: service, called: fetches } = recordingService(
    async () => ({ playabilityStatus: { status: 'AGE_VERIFICATION_REQUIRED', reason: message } })
  );
  const handle = makeHandler(service);
  await withConsoleError([], async () => {
    await withHeldGzip(0, async (gzip) => {
      const first = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(first.code, 403);
      assert.equal(first.headers['X-Cache'], 'MISS');
      assert.equal(first.headers['Content-Encoding'], 'gzip');
      assert.equal(JSON.parse(zlib.gunzipSync(first.body).toString()).error, message);
      const fetchesAfterFirst = fetches.length;
      const replay = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(replay.code, 403);
      assert.equal(replay.headers['X-Cache'], 'HIT', 'the replay round is all cache');
      assert.equal(fetches.length, fetchesAfterFirst, 'the repeat replayed, not fetched');
      assert.equal(replay.body, first.body, 'the one gzipped form serves the replay');
      const plain = await callHandler(handle);
      assert.equal(plain.headers['Content-Encoding'], undefined);
      assert.equal(JSON.parse(plain.body.toString()).error, message);
      const plainReplay = await callHandler(handle);
      assert.equal(plainReplay.body, plain.body, 'the one plain form serves every replay');
      assert.equal(gzip.calls, 1, 'the error body is gzipped once across rounds');
    });
  });
});

test('a failed error gzip answers plain and a later caller retries it', async () => {
  // The failure is recorded nowhere, as on the stored-body
  // path: the caller in hand answers the shared plain body,
  // the next caller compresses again, and the landed form
  // is then the shared one.
  const message = 'x'.repeat(5_000);
  const error = httpError(502, message);
  const handle = throwingHandler(() => error);
  await withFailingFirstGzip(async (gzip) => {
    const first = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(first.code, 502);
    assert.equal(first.headers['Content-Encoding'], undefined, 'the failed compression answers plain');
    assert.equal(JSON.parse(first.body.toString()).error, message);
    const second = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(second.headers['Content-Encoding'], 'gzip');
    assert.equal(gzip.calls, 2, 'compression was retried, not replayed');
    const third = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(third.body, second.body);
    assert.equal(gzip.calls, 2, 'the landed form is shared');
  });
});

test('a GET carrying an unread body closes the connection after the response', async () => {
  // The body is never consumed; left on a keep-alive socket its
  // bytes would be parsed as the next request. The response
  // therefore carries Connection: close and the socket is not
  // kept alive — on the success path and on errors alike. A
  // body is declared by any Transfer-Encoding header at all,
  // or by a Content-Length that is not absent or all zeros.
  // Only the forms the HTTP parser passes to the handler
  // stand here: a signed, fractional, empty or otherwise
  // malformed Content-Length is a parser failure (400)
  // before the handler runs, and surrounding whitespace is
  // trimmed by the parser, so those spellings never arrive.
  // No spelling is read as a number.
  // [headers, closes the connection]
  for (const [headers, closes] of [
    [{ 'content-length': '5' }, true],
    [{ 'content-length': '005' }, true],
    [{ 'transfer-encoding': 'chunked' }, true],
    [{ 'transfer-encoding': 'identity' }, true],
    [{}, false],
    [{ 'content-length': '0' }, false],
    [{ 'content-length': '00' }, false],
  ]) {
    const res = await callHandler(makeHandler(payloadService()), { headers });
    assert.equal(res.code, 200, JSON.stringify(headers));
    assert.equal(res.headers.Connection, closes ? 'close' : undefined,
      JSON.stringify(headers));
    assert.equal(res.shouldKeepAlive, !closes, JSON.stringify(headers));
  }
  const errRes = await callHandler(makeHandler(payloadService()), {
    url: '/nope',
    headers: { 'content-length': '5' },
  });
  assert.equal(errRes.code, 404);
  assert.equal(errRes.headers.Connection, 'close');
  assert.equal(errRes.shouldKeepAlive, false);
});

test('body cache counted-size budget evicts oldest bodies under the count cap', async () => {
  // Each body charges entryCharge(id, [plain]) (~2.3K
  // counted units); the budget fits two, not three.
  const { handle, counter } = countingHandler(
    (id) => serviceResult({ payload: { id, data: 'x'.repeat(2_000) }, ...bodyCacheFields() }),
    { bodyCacheMaxCharge: 5_000 }
  );
  const get = async (id) => {
    const res = await ask(handle, id);
    assert.equal(res.code, 200);
    return res.headers['X-Cache'];
  };
  assert.equal(await get('AAAAAAAAAAA'), 'MISS');
  assert.equal(await get('BBBBBBBBBBB'), 'MISS');
  assert.equal(await get('CCCCCCCCCCC'), 'MISS'); // evicts A by counted size
  assert.equal(counter.calls, 3);
  assert.equal(await get('BBBBBBBBBBB'), 'HIT');
  assert.equal(await get('CCCCCCCCCCC'), 'HIT');
  assert.equal(await get('AAAAAAAAAAA'), 'MISS', 'the oldest body was evicted by the counted-size budget');
});

test('a gzip form over the whole counted-size budget drops the form, not other bodies, and is not retried', async () => {
  // The budget holds both plain bodies, and the target's
  // plain body alone, but not the target's plain plus
  // gzipped forms together (incompressible data, so the
  // gzipped form stays large). The lazy gzip
  // must drop its own form and keep the plain body —
  // enforcing the budget instead would evict the bystander
  // body and then the target itself.
  const data = incompressibleData();
  const { handle, counter } = countingHandler(
    (id) => serviceResult({
      payload: { id, data: id === 'BBBBBBBBBBB' ? 'x'.repeat(100) : data },
      ...bodyCacheFields(),
    }),
    { bodyCacheMaxCharge: 3_000 }
  );
  assert.equal((await ask(handle, 'BBBBBBBBBBB')).headers['X-Cache'], 'MISS');
  assert.equal((await ask(handle, 'AAAAAAAAAAA')).headers['X-Cache'], 'MISS');
  // The gzip hit serves the gzipped body in hand, but the
  // stored form is dropped for the budget.
  const gzipped = await ask(handle, 'AAAAAAAAAAA', { 'accept-encoding': 'gzip' });
  assert.equal(gzipped.headers['X-Cache'], 'HIT');
  assert.equal(gzipped.headers['Content-Encoding'], 'gzip');
  const bystander = await ask(handle, 'BBBBBBBBBBB');
  assert.equal(bystander.headers['X-Cache'], 'HIT', 'the bystander body was not evicted');
  const plain = await ask(handle, 'AAAAAAAAAAA');
  assert.equal(plain.headers['X-Cache'], 'HIT', 'the plain body was retained');
  assert.equal(counter.byId.get('AAAAAAAAAAA'), 1);
  assert.equal(counter.byId.get('BBBBBBBBBBB'), 1);
  // The entry remembers the gzipped form does not fit, so a
  // later gzip hit serves the plain body instead of
  // re-compressing only to drop the form again.
  const again = await ask(handle, 'AAAAAAAAAAA', { 'accept-encoding': 'gzip' });
  assert.equal(again.headers['X-Cache'], 'HIT');
  assert.equal(again.headers['Content-Encoding'], undefined, 'no recompression on a later gzip hit');
  assert.equal(JSON.parse(again.body.toString()).id, 'AAAAAAAAAAA');
  assert.equal(counter.byId.get('AAAAAAAAAAA'), 1);
  // Same when the compression is made by the fresh caller
  // rather than lazily on a hit: the first gzip caller gets
  // the gzipped body in hand, later gzip hits plain.
  const fresh = await ask(handle, 'CCCCCCCCCCC', { 'accept-encoding': 'gzip' });
  assert.equal(fresh.headers['X-Cache'], 'MISS');
  assert.equal(fresh.headers['Content-Encoding'], 'gzip');
  const freshAgain = await ask(handle, 'CCCCCCCCCCC', { 'accept-encoding': 'gzip' });
  assert.equal(freshAgain.headers['X-Cache'], 'HIT');
  assert.equal(freshAgain.headers['Content-Encoding'], undefined, 'fresh-made form is not re-compressed either');
  assert.equal(JSON.parse(freshAgain.body.toString()).id, 'CCCCCCCCCCC');
  assert.equal(counter.byId.get('CCCCCCCCCCC'), 1);
});

test('a body larger than the whole counted-size budget is served but not stored', async () => {
  const { handle, counter } = countingHandler(
    (id) => serviceResult({ payload: { id, data: 'x'.repeat(10_000) }, ...bodyCacheFields() }),
    { bodyCacheMaxCharge: 5_000 }
  );
  for (let i = 0; i < 2; i++) {
    const res = await ask(handle, 'AAAAAAAAAAA');
    assert.equal(res.code, 200);
    assert.equal(res.headers['X-Cache'], 'MISS');
  }
  assert.equal(counter.calls, 2, 'the oversized body is never replayed from cache');
});

test('a long Accept-Encoding and a long unknown query parameter are parsed', async () => {
  const handle = makeHandler(bigPayloadService({ cached: true }));
  const res = await callHandler(handle, {
    headers: { 'accept-encoding': `gzip, ${'*;q=0,'.repeat(100)}` },
  });
  assert.equal(res.code, 200);
  assert.equal(res.headers['Content-Encoding'], 'gzip', 'the explicit gzip token wins over the star refusal');
  const resLong = await callHandler(handle, {
    url: `/api/stream?id=ABCDEFGHIJK&x=${'y'.repeat(3_000)}`,
  });
  assert.equal(resLong.code, 200, 'unknown parameters are ignored');
});

test('storing a body sweeps expired bodies instead of evicting live ones', async () => {
  // The counted-size budget fits two bodies. C (long deadline) and A
  // (short) are stored; after A expires, storing B must sweep
  // A -- if it merely evicted oldest-first for budget, C would
  // go instead and its next request would miss. On a frozen
  // clock, set past A's deadline outright: in real time a
  // loaded machine could let the 30ms span lapse before A
  // was even stored, and the same assertions would pass
  // with no sweep exercised at all.
  await withFixedNow(1_000_000, async (setNow) => {
    const spans = { AAAAAAAAAAA: 30, BBBBBBBBBBB: 60_000, CCCCCCCCCCC: 60_000 };
    const { handle, counter } = countingHandler(
      (id) => serviceResult({
        payload: { id, data: 'x'.repeat(100) },
        ...bodyCacheFields(spans[id]),
      }),
      { bodyCacheMaxCharge: 800 }
    );
    await ask(handle, 'CCCCCCCCCCC');
    await ask(handle, 'AAAAAAAAAAA');
    setNow(1_000_060); // A's deadline passes; nobody asks for A
    await ask(handle, 'BBBBBBBBBBB'); // the store sweeps A
    const cAgain = await ask(handle, 'CCCCCCCCCCC');
    assert.equal(cAgain.headers['X-Cache'], 'HIT', 'the live oldest body survived the sweep');
    assert.equal(counter.byId.get('CCCCCCCCCCC'), 1);
    const aAgain = await ask(handle, 'AAAAAAAAAAA');
    assert.equal(aAgain.headers['X-Cache'], 'MISS', 'the expired body was swept');
    assert.equal(counter.byId.get('AAAAAAAAAAA'), 2);
  });
});

test('a gzip recharge sweeps expired bodies instead of evicting live ones', async () => {
  // The counted-size budget fits three plain bodies but not a fourth
  // charge for a gzipped form. A (live, oldest), B (short
  // deadline) and C (live) are stored plain; after B expires,
  // a gzip hit on C recharges the budget. The expired B must
  // be swept for that charge -- evicting oldest-first without
  // pruning would drop the live A instead. On a frozen
  // clock, as the store sweep above: the 30ms span cannot
  // lapse before B is stored, however loaded the machine.
  await withFixedNow(1_000_000, async (setNow) => {
    const spans = { AAAAAAAAAAA: 60_000, BBBBBBBBBBB: 30, CCCCCCCCCCC: 60_000 };
    const { handle, counter } = countingHandler(
      (id) => serviceResult({
        payload: { id, data: 'x'.repeat(2_000) },
        ...bodyCacheFields(spans[id]),
      }),
      { bodyCacheMaxCharge: 6_900 }
    );
    await ask(handle, 'AAAAAAAAAAA');
    await ask(handle, 'BBBBBBBBBBB');
    await ask(handle, 'CCCCCCCCCCC');
    setNow(1_000_060); // B's deadline passes; nobody asks for B
    const cGzip = await ask(handle, 'CCCCCCCCCCC', { 'accept-encoding': 'gzip' });
    assert.equal(cGzip.headers['X-Cache'], 'HIT');
    assert.equal(cGzip.headers['Content-Encoding'], 'gzip');
    const aAgain = await ask(handle, 'AAAAAAAAAAA');
    assert.equal(aAgain.headers['X-Cache'], 'HIT', 'the live oldest body survived the recharge');
    assert.equal(counter.byId.get('AAAAAAAAAAA'), 1);
    const bAgain = await ask(handle, 'BBBBBBBBBBB');
    assert.equal(bAgain.headers['X-Cache'], 'MISS', 'the expired body was swept');
    assert.equal(counter.byId.get('BBBBBBBBBBB'), 2);
  });
});

test('a failed fresh gzip clears the stored promise so the next hit retries', async () => {
  // The first request accepts gzip, so the stored entry's
  // gzipped form is made by the fresh caller. Its failure
  // answers plain to that caller and must not poison the
  // stored entry: the next hit compresses again instead of
  // awaiting the same failure forever.
  const { handle, counter } = countingHandler(() =>
    serviceResult({ payload: bigPayload(), ...bodyCacheFields() })
  );
  await withFailingFirstGzip(async (gzip) => {
    const first = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(first.code, 200, 'the fresh compression failure answers plain');
    assert.equal(first.headers['Content-Encoding'], undefined);
    const second = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(second.code, 200);
    assert.equal(second.headers['X-Cache'], 'HIT', 'the stored plain body served the retry');
    assert.equal(second.headers['Content-Encoding'], 'gzip');
    assert.equal(gzip.calls, 2, 'compression was retried, not replayed');
    assert.equal(counter.calls, 1, 'the service was asked once');
  });
});

test('a gzip recharge that evicts its own entry serves the form in hand and retains nothing', async () => {
  // The budget fits both plain bodies but not the oldest
  // body's plain plus gzipped forms beside the other plain
  // body. The oldest body's compression lands after the
  // second body is stored, so recharging for the landed
  // form evicts the oldest entry itself: its caller still
  // gets the gzipped body in hand, the bystander stays, and
  // the evicted body is asked again next time rather than
  // replayed from a form retained without its charge.
  const data = incompressibleData();
  const { handle, counter } = countingHandler(
    (id, total, perIdCount) => serviceResult({
      payload: { id, data },
      ...bodyCacheFields(),
      roundSeq: perIdCount,
    }),
    { bodyCacheMaxCharge: 5_000 }
  );
  await withHeldGzip(1, async (held) => {
    const first = ask(handle, 'AAAAAAAAAAA', { 'accept-encoding': 'gzip' });
    await flush();
    assert.equal(held.calls, 1, 'the plain body is stored; its compression is held');
    const bystander = await ask(handle, 'BBBBBBBBBBB');
    assert.equal(bystander.headers['X-Cache'], 'MISS');
    held.releaseAll();
    const landed = await first;
    assert.equal(landed.code, 200);
    assert.equal(landed.headers['Content-Encoding'], 'gzip', 'the form in hand is served');
  });
  const bystanderAgain = await ask(handle, 'BBBBBBBBBBB');
  assert.equal(bystanderAgain.headers['X-Cache'], 'HIT', 'the bystander body was retained');
  const evictedAgain = await ask(handle, 'AAAAAAAAAAA');
  assert.equal(evictedAgain.headers['X-Cache'], 'MISS', 'the self-evicted body is not replayed');
  assert.equal(counter.byId.get('AAAAAAAAAAA'), 2);
  assert.equal(counter.byId.get('BBBBBBBBBBB'), 1);
});

test('the standing body is the newer round, whichever round lands first', async () => {
  // Two rounds for one id in flight together, held in the
  // service: the round sequence, not the landing order,
  // decides which body stands. The older round landing
  // after the newer one is served to its own caller but
  // does not replace the standing body; the newer round
  // landing after the older one replaces it.
  for (const newerFirst of [true, false]) {
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    const { handle } = countingHandler(async (id, total) => {
      await gates[total - 1].promise;
      return serviceResult({
        payload: { id, data: String(total) },
        ...bodyCacheFields(),
        roundSeq: total,
      });
    });
    const rounds = [callHandler(handle), callHandler(handle)];
    await flush(); // both rounds are past the lookup, held in the service
    const landingOrder = newerFirst ? [1, 0] : [0, 1];
    for (const round of landingOrder) {
      gates[round].resolve();
      assert.equal((await rounds[round]).code, 200);
    }
    const hit = await callHandler(handle);
    assert.equal(hit.headers['X-Cache'], 'HIT');
    assert.equal(
      JSON.parse(hit.body.toString()).data,
      '2',
      newerFirst
        ? 'the late-landing older round did not replace the standing body'
        : 'the late-landing newer round replaced the standing body'
    );
  }
});

test('coalesced callers share one unstored body form: gzipped once', async () => {
  // A body that is not stored -- no deadline, or over the
  // whole budget -- rides on the entry its payload carries,
  // as an error body rides on its error, and a standing
  // stored body rides on its stored entry: eight concurrent
  // gzip callers sharing the body all answer gzipped from
  // the one form, instead of four compressing under
  // admission and the rest answering plain.
  const shapes = [
    {
      name: 'no deadline',
      result: () => serviceResult({ payload: bigPayload() }),
      bounds: {},
    },
    {
      name: 'over the whole budget',
      result: () => serviceResult({ payload: bigPayload(), ...bodyCacheFields() }),
      bounds: { bodyCacheMaxCharge: 1_000 },
    },
    {
      name: 'a standing stored body',
      result: () => serviceResult({
        payload: bigPayload(),
        ...bodyCacheFields(),
        roundSeq: 1,
      }),
      bounds: {},
      // prepare stores the standing body; the eight callers
      // hit it and the seq-1 result is never asked for.
      prepare: async (handle, setResult) => {
        setResult(serviceResult({
          payload: { id: 'ABCDEFGHIJK', data: 'y'.repeat(5_000) },
          ...bodyCacheFields(),
          roundSeq: 2,
        }));
        const stored = await callHandler(handle);
        assert.equal(stored.headers['X-Cache'], 'MISS');
      },
    },
  ];
  for (const shape of shapes) {
    let current = shape.result();
    const handle = makeHandler(stubService(async () => current), shape.bounds);
    if (shape.prepare) {
      await shape.prepare(handle, (result) => (current = result));
      current = shape.result();
    }
    await withHeldGzip(0, async (gzip) => {
      // Bounded: a sharing failure that never releases the
      // waiting callers fails here instead of hanging.
      const ress = await raceTimeout(Promise.all(
        Array.from({ length: 8 }, () =>
          callHandler(handle, { headers: { 'accept-encoding': 'gzip' } }))
      ), 10_000, () => { throw new Error('concurrent gzip callers still pending'); });
      for (const res of ress) {
        assert.equal(res.code, 200, shape.name);
        assert.equal(res.headers['Content-Encoding'], 'gzip', shape.name);
        assert.equal(res.body, ress[0].body, `${shape.name}: the one gzipped form serves every caller`);
      }
      assert.equal(JSON.parse(zlib.gunzipSync(ress[0].body).toString()).id, 'ABCDEFGHIJK');
      assert.equal(gzip.calls, 1, `${shape.name}: the unstored body is gzipped once`);
      const again = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(again.body, ress[0].body, `${shape.name}: a later caller shares the form`);
      const plain = await callHandler(handle);
      assert.equal(plain.headers['Content-Encoding'], undefined, shape.name);
      assert.equal(JSON.parse(plain.body.toString()).id, 'ABCDEFGHIJK');
      assert.equal(gzip.calls, 1, `${shape.name}: neither form is remade`);
    });
  }
});

test('an unstored body turned away by admission answers plain and a later caller retries', async () => {
  // The shared entry records no refusal, as on the error
  // path: while every admission slot is held by other
  // bodies' compressions, the payload's callers answer the
  // plain body; once a slot frees, a later caller sharing
  // the payload compresses and the landed form is shared.
  const target = serviceResult({ payload: bigPayload() });
  const { handle } = countingHandler((id, total) =>
    total <= 4 ? serviceResult({ payload: bigPayload() }) : target
  );
  const held = [];
  let hold = true;
  let gzipCalls = 0;
  await withGzip(
    (originalGzip, buf, options, cb) => {
      gzipCalls++;
      if (hold) held.push(() => originalGzip(buf, options, cb));
      else originalGzip(buf, options, cb);
    },
    async () => {
      const blockers = Array.from({ length: 4 }, () =>
        callHandler(handle, { headers: { 'accept-encoding': 'gzip' } }));
      await flush();
      assert.equal(held.length, 4, 'every admission slot is held');
      const turnedAway = await raceTimeout(Promise.all(
        Array.from({ length: 2 }, () =>
          callHandler(handle, { headers: { 'accept-encoding': 'gzip' } }))
      ), 10_000, () => { throw new Error('turned-away gzip callers still pending'); });
      for (const res of turnedAway) {
        assert.equal(res.code, 200);
        assert.equal(res.headers['Content-Encoding'], undefined, 'no slot: the plain body answers');
      }
      assert.equal(gzipCalls, 4, 'a turned-away caller starts no compression');
      hold = false;
      for (const release of held) release();
      await Promise.all(blockers);
      const retried = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(retried.headers['Content-Encoding'], 'gzip', 'a later caller retries');
      const again = await callHandler(handle, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(again.body, retried.body, 'the landed form is shared');
      assert.equal(gzipCalls, 5);
    }
  );
});

test('coalesced subscribers share one plain body and the first store stands', async () => {
  // Every subscriber holds the same plain body and round
  // sequence, so only the first store can stand; the rest
  // peek the standing entry and skip the attempt (app.js).
  // Judged by result alone: every subscriber is answered
  // the one plain body as a MISS, and the stored body
  // then answers as a HIT. Blind spot, stated plainly:
  // a repeated store attempt by a later subscriber would
  // change none of that -- at the same round sequence it
  // cannot replace the standing entry, and its only
  // effect would be sweeping expired entries again (they
  // are swept at the next actual insertion, as the sweep
  // test above covers) -- so this test cannot see that
  // redundant sweep work return. Pinning it would take
  // an internal proxy (clock reads per peek/attempt),
  // which moves with internal read counts that change no
  // behavior; the sweep cost is left unpinned.
  const result = serviceResult({
    payload: { id: 'ABCDEFGHIJK', data: 'x'.repeat(100) },
    ...bodyCacheFields(),
  });
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const handle = makeHandler(
    stubService(async () => {
      await gate;
      return result;
    })
  );
  const pending = Array.from({ length: 50 }, () => callHandler(handle));
  await flush(); // every subscriber is past the body-cache lookup, waiting on the round
  release();
  const ress = await Promise.all(pending);
  for (const res of ress) {
    assert.equal(res.code, 200);
    assert.equal(res.headers['X-Cache'], 'MISS');
    assert.equal(res.body, ress[0].body, 'the one plain body serves every subscriber');
  }
  const hit = await callHandler(handle);
  assert.equal(hit.headers['X-Cache'], 'HIT', 'the first store stands');
});
