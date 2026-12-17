'use strict';
// Service tests: expired sources, IOS_PRODUCER-only cooldown evidence
// and recorded-failure hygiene.

const test = require('node:test');
const assert = require('node:assert/strict');
const { limitConcurrency } = require('../src/limit');
const { httpError } = require('../src/errors');
const { createTtlCache } = require('../src/cache');
const { createStreamService } = require('../src/service');
const { sleep, waitFor } = require('../test-helpers/common');
const {
  okData,
  okBothData,
  sessionOf,
  makeService,
} = require('../test-helpers/service');

test('gone alignment extends a hit entry that lapses while the fresh 404 is fetching', async () => {
  // Round 2's VISIONOS answer is a failure-cache hit whose
  // window lapses during ANDROID_VR's slow fresh 404. The alignment
  // must still extend it to the fresh entry's gone window: a
  // sweep ahead of the alignment would delete it and spend a
  // lone VISIONOS re-fetch on the next request.
  let visionosCalls = 0;
  let vrCalls = 0;
  let vrGone = false;
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'VISIONOS') {
        visionosCalls++;
        return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
      }
      if (name === 'ANDROID_VR') {
        vrCalls++;
        if (vrGone) {
          await sleep(60); // the hit entry lapses during this fetch
          return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
        }
      }
      return okData(name);
    },
    { failureCacheMs: 100, goneCacheMs: 5_000, cache: createTtlCache({ ttlMs: 50, maxEntries: 100 }) }
  );
  await svc.getStreams('ABCDEFGHIJK'); // VISIONOS 404 recorded for 100ms; ANDROID_VR + IOS answer
  assert.equal(visionosCalls, 1);
  await sleep(70); // source caches lapse; the failure hit is still live
  vrGone = true;
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 404);
  assert.equal(visionosCalls, 1, 'round 2 spent no VISIONOS fetch');
  assert.equal(vrCalls, 2);
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 404 && e.cached === true
  );
  assert.equal(visionosCalls, 1, 'aligned entry did not lapse into a lone re-fetch');
  assert.equal(vrCalls, 2, 'aligned pair answered from the failure cache');
});

test('a round queued in the limiter resolves its session at job start, not at queue time', async () => {
  // Round A occupies the single limiter slot; round B queues
  // behind it. While B waits, the session is replaced (the
  // provider now hands out v2). B must run on v2 — the session
  // current at its job start — not on the v1 current when it
  // queued, which would fail every queued round together on
  // one stale session.
  let current = 'v1';
  const session = {
    get: async () => sessionOf(current),
    refresh: async () => sessionOf(current),
  };
  const seen = [];
  let release;
  const gate = new Promise((r) => (release = r));
  let gated = false;
  const limitedPlayer = limitConcurrency(async (id, client, resolveSession) => {
    const sess = await resolveSession();
    seen.push([id, client.context.clientName, sess.visitorId]);
    if (!gated) {
      gated = true;
      await gate; // round A's first primary holds the slot
    }
    return okData(client.context.clientName);
  }, 1);
  // Same adapter shape as server.js: the limiter takes its
  // queue-drop signal and lane explicitly, in one options object.
  const fetchPlayer = (id, client, resolveSession, { signal, priority }) =>
    limitedPlayer([id, client, resolveSession, signal], { signal, priority });
  const svc = createStreamService({
    fetchPlayer,
    cache: createTtlCache({ ttlMs: 60_000, maxEntries: 100 }),
    session,
    retryDelaysMs: [0, 0],
    refusalCooldownMs: 0,
    failureCacheMs: 15_000,
    goneCacheMs: 60_000,
    bodyCacheTtlMs: 60_000,
  });
  const roundA = svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => seen.length === 1, 'round A first job to start');
  const roundB = svc.getStreams('LMNOPQRSTUV');
  await sleep(20); // B is queued behind A
  current = 'v2'; // the session is replaced while B waits
  release();
  await roundA;
  await roundB;
  const aSessions = seen.filter(([id]) => id === 'ABCDEFGHIJK').map(([, , v]) => v);
  const bSessions = seen.filter(([id]) => id === 'LMNOPQRSTUV').map(([, , v]) => v);
  assert.deepEqual(aSessions, ['v1', 'v1'], 'round A shares its one resolution');
  assert.deepEqual(bSessions, ['v2', 'v2'], 'round B resolved at job start, after the replacement');
});

test('a non-exempt fresh success clears the cooldown while the exempt round still runs', async () => {
  // Round A arms the cooldown provisionally and sits in its
  // backoff. Round B (not exempt) then succeeds with fresh
  // fetches: recovery is proven, so the window clears at once —
  // it does not wait for A's outcome or for exempt rounds to
  // finish in any particular order.
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      return sessionOf('v1'); // nowhere better to go
    },
  };
  let aPrimaries = 0;
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (id === 'LMNOPQRSTUV') return okData(name);
      if (id === 'ABCDEFGHIJK' && (name === 'VISIONOS' || name === 'ANDROID_VR')) aPrimaries++;
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    },
    { session, refusalCooldownMs: 60_000, retryDelaysMs: [300, 0] }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  const roundAOutcome = roundA.then(
    () => null,
    (e) => e
  );
  await waitFor(() => aPrimaries === 2, 'round A primaries to refuse and arm the cooldown');
  const other = await svc.getStreams('LMNOPQRSTUV'); // fresh success, non-exempt
  assert.equal(other.cached, false);
  // The window is already clear while A is still in its backoff:
  // a probe round spends session-refresh retries again.
  const refreshesBefore = refreshes;
  await assert.rejects(() => svc.getStreams('ZZZZZZZZZZZ'), (e) => e.code === 403);
  assert.ok(refreshes > refreshesBefore, 'cooldown cleared by the non-exempt fresh success');
  assert.equal((await roundAOutcome).code, 403, 'round A itself still fails');
});

test('a fresh success never shortens an explicit Retry-After floor', async () => {
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      return sessionOf('v2');
    },
  };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (id === 'LMNOPQRSTUV') return okData(name);
      if (id === 'ABCDEFGHIJK') {
        const err = httpError(502, 'upstream HTTP 429');
        err.upstreamStatusCode = 429;
        err.retryAfterMs = 120_000;
        throw err;
      }
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    },
    { session, refusalCooldownMs: 60_000, retryDelaysMs: [0, 0] }
  );
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 502);
  const other = await svc.getStreams('LMNOPQRSTUV'); // fresh success
  assert.equal(other.cached, false);
  // The refusal cooldown cleared, but the Retry-After floor
  // stands: the probe's retry loop is still suppressed.
  const refreshesBefore = refreshes;
  await assert.rejects(() => svc.getStreams('ZZZZZZZZZZZ'), (e) => e.code === 403);
  assert.equal(refreshes, refreshesBefore, 'no session-refresh retry inside the Retry-After window');
});

test('Retry-After holds the failure entry and suppresses the background replacement', async () => {
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      return sessionOf('v2');
    },
  };
  const fetches = { VISIONOS: 0, ANDROID_VR: 0, IOS: 0 };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      fetches[name]++;
      if (name === 'VISIONOS') {
        const err = httpError(502, 'upstream HTTP 429');
        err.upstreamStatusCode = 429;
        err.retryAfterMs = 60_000;
        throw err;
      }
      return okBothData(name);
    },
    // The plain failure window is 50ms; the Retry-After window
    // is a minute. Past 50ms the entry must still hold.
    { session, failureCacheMs: 50 }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.complete, true, 'IOS + ANDROID_VR complete the set');
  await sleep(20);
  assert.equal(refreshes, 0, 'no background replacement inside the Retry-After window');
  await sleep(80); // plain failure window lapses; Retry-After window stands
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(second.complete, true);
  assert.equal(fetches.VISIONOS, 1, 'VISIONOS is not re-asked inside its Retry-After window');
  assert.equal(refreshes, 0);
});

test('an unknown playability status runs the fallbacks and the retry, never the gone judgement', async () => {
  // Both primaries unknown, IOS answers: the payload exists.
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'IOS') return okData(name);
    return { playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason: 'new wall' } };
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.ok(called.includes('IOS'), 'IOS fallback ran for the unknown status');

  // The session-refresh retry also runs for an unknown status.
  const retrySvc = makeService(async (id, client, sess) => {
    if (sess?.visitorId !== 'v2') {
      return { playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason: 'new wall' } };
    }
    return okData(client.context.clientName);
  });
  const retried = await retrySvc.getStreams('ABCDEFGHIJK');
  assert.equal(retried.payload.streams.video[0].itag, 137);

  // A known unplayable status on both primaries is still the
  // gone judgement: no IOS, no IOS_PRODUCER, 404.
  const goneCalled = [];
  const goneSvc = makeService(async (id, client) => {
    goneCalled.push(client.context.clientName);
    return { playabilityStatus: { status: 'AGE_VERIFICATION_REQUIRED', reason: 'age' } };
  });
  await assert.rejects(() => goneSvc.getStreams('ABCDEFGHIJK'), (e) => e.code === 404);
  assert.deepEqual(goneCalled.sort(), ['ANDROID_VR', 'VISIONOS']);
});

test('unknown status mixed with 404: the outward status follows client priority', async () => {
  // An unknown status is a 502-class failure and a known
  // unplayable status is a 404; when both appear and no refusal
  // (LOGIN_REQUIRED / HTTP 403/429) outranks them, the first
  // failure in client-priority order (VISIONOS, IOS, ANDROID_VR,
  // IOS_PRODUCER) is the outward answer — so the same mix can
  // answer 404 or 502 depending on which route said what.
  const byClient = (map) => async (id, client) => ({
    playabilityStatus: { status: map[client.context.clientName], reason: client.context.clientName },
  });
  const goneFirst = makeService(byClient({
    VISIONOS: 'UNPLAYABLE', ANDROID_VR: 'SOME_FUTURE_STATUS',
    IOS: 'UNPLAYABLE', IOS_PRODUCER: 'SOME_FUTURE_STATUS',
  }));
  await assert.rejects(
    () => goneFirst.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 404 && e.message === 'VISIONOS',
    'VISIONOS 404 outranks the unknown statuses behind it'
  );
  const unknownFirst = makeService(byClient({
    VISIONOS: 'SOME_FUTURE_STATUS', ANDROID_VR: 'UNPLAYABLE',
    IOS: 'SOME_FUTURE_STATUS', IOS_PRODUCER: 'UNPLAYABLE',
  }));
  await assert.rejects(
    () => unknownFirst.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message === 'VISIONOS',
    'VISIONOS unknown status outranks the 404s behind it'
  );
});

test('a sub-second expiresInSeconds is an expired (failed) source', async () => {
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return okBothData(name, 0.5);
    return okBothData(name);
  });
  const { payload, complete } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(complete, true, 'IOS takes the expired source place');
  assert.equal(payload.expiresInSeconds, 21_540);
  const allTiny = makeService(async (id, client) => okBothData(client.context.clientName, 0.001));
  await assert.rejects(() => allTiny.getStreams('ABCDEFGHIJK'), (e) => e.code === 502);
});

test('the response cache keeps only the trimmed player response', async () => {
  const inner = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  const stored = [];
  const cache = {
    getEntry: (key) => inner.getEntry(key),
    set: (key, value, options) => {
      stored.push(value);
      return inner.set(key, value, options);
    },
    delete: (key) => inner.delete(key),
  };
  const svc = makeService(
    async (id, client) => {
      const data = okBothData(client.context.clientName);
      data.captions = { blob: 'x'.repeat(100_000) };
      data.videoDetails.shortDescription = 'y'.repeat(100_000);
      data.streamingData.adaptiveFormats[0].signatureCipher = 'z'.repeat(50_000);
      data.streamingData.adaptiveFormats[1].audioTrack.junk = 'w'.repeat(50_000);
      return data;
    },
    { cache }
  );
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(stored.length, 2);
  for (const value of stored) {
    assert.ok(!('captions' in value));
    assert.ok(!('shortDescription' in value.videoDetails));
    assert.ok(!('signatureCipher' in value.streamingData.adaptiveFormats[0]));
    // The audio track shaping reads survives trimming whole —
    // id, label and default flag — with only its junk dropped.
    assert.deepEqual(value.streamingData.adaptiveFormats[1].audioTrack, {
      id: 'en.4', displayName: 'English original', audioIsDefault: true,
    });
    assert.ok(JSON.stringify(value).length < 2_000, 'no unused bulk is retained');
  }
  const repeat = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(repeat.cached, true, 'the trimmed copy serves the repeat');
  assert.deepEqual(
    repeat.payload.streams.audio[0].track,
    { id: 'en.4', label: 'English original', isDefault: true },
    'the trimmed copy still shapes the audio track'
  );
});

test('tried fallbacks are held until a Retry-After window lapses', async () => {
  const fetches = { VISIONOS: 0, ANDROID_VR: 0, IOS: 0, IOS_PRODUCER: 0 };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      fetches[name]++;
      if (name === 'VISIONOS' || name === 'ANDROID_VR') {
        const err = httpError(502, 'upstream HTTP 429');
        err.upstreamStatusCode = 429;
        err.retryAfterMs = 5_000;
        throw err;
      }
      throw httpError(502, 'upstream HTTP 500');
    },
    // The plain failure window lapses long before the
    // Retry-After window does.
    { failureCacheMs: 50 }
  );
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 502);
  // The fallbacks' first attempts still ran inside the window.
  assert.deepEqual(fetches, { VISIONOS: 1, ANDROID_VR: 1, IOS: 1, IOS_PRODUCER: 1 });
  await sleep(90); // plain window lapsed; Retry-After window stands
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 502);
  assert.deepEqual(
    fetches,
    { VISIONOS: 1, ANDROID_VR: 1, IOS: 1, IOS_PRODUCER: 1 },
    'no fallback fetch is re-spent inside the Retry-After window'
  );
});

test('fetchedAt is stamped after session resolution, not before it', async () => {
  const session = {
    get: async () => {
      await sleep(60);
      return sessionOf('v1');
    },
    refresh: async () => sessionOf('v2'),
  };
  const svc = makeService(
    async (id, client) => okBothData(client.context.clientName),
    { session }
  );
  const startedAt = Date.now();
  const { bodyCacheUntil } = await svc.getStreams('ABCDEFGHIJK');
  // The body deadline ages from the fetch, which starts only
  // once the 60ms session resolution lands: it sits a full
  // body-cache span past that, not past the round's start.
  assert.ok(
    bodyCacheUntil > startedAt + 60_000 + 30,
    `bodyCacheUntil ${bodyCacheUntil} should age from after session resolution (start ${startedAt})`
  );
});

test('a landed background replacement does not delete a Retry-After-held fallback entry', async () => {
  const fetches = { VISIONOS: 0, ANDROID_VR: 0, IOS: 0, IOS_PRODUCER: 0 };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      fetches[name]++;
      if (name === 'ANDROID_VR') {
        const err = httpError(502, 'upstream HTTP 429');
        err.upstreamStatusCode = 429;
        err.retryAfterMs = 5_000;
        throw err;
      }
      if (name === 'IOS_PRODUCER') return okData(name);
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    },
    { failureCacheMs: 50 }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.payload.streams.video[0].itag, 299, 'IOS_PRODUCER payload answers');
  await sleep(90); // background replacement lands; plain windows lapse
  await svc.getStreams('ABCDEFGHIJK');
  // VISIONOS's entry was deleted by the landed replacement and
  // is re-asked; IOS, held to ANDROID_VR's Retry-After window, is not.
  assert.equal(fetches.VISIONOS, 2);
  assert.equal(fetches.IOS, 1, 'held fallback entry survives the replacement');
  assert.equal(fetches.ANDROID_VR, 1);
});

test('a source expired by payload time is dropped from the merge, with no replacement fetch', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  // VISIONOS answered two seconds ago stating a one-second URL
  // lifetime: dead by the time this round builds its payload.
  cache.set('visionos:ABCDEFGHIJK', okBothData('VISIONOS', 1), { at: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    called.push(client.context.clientName);
    return okBothData(client.context.clientName);
  }, { cache });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called, ['ANDROID_VR'], 'no replacement fetch inside the round');
  assert.deepEqual(
    result.payload.streams.video.map((v) => v.itag),
    [248],
    'only the live ANDROID_VR source is merged'
  );
  assert.equal(result.payload.expiresInSeconds, 21_540, 'expiry judged on live sources');
  assert.equal(result.complete, false, 'a dropped source cannot make the set complete');
  assert.equal(result.bodyCacheUntil, null, 'partial set with a dropped source is not body-cached');
  assert.equal(cache.getEntry('visionos:ABCDEFGHIJK'), undefined, 'dead cache entry deleted');
});

test('every answered source expired by payload time fails 502, and the next request re-fetches', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  cache.set('visionos:ABCDEFGHIJK', okBothData('VISIONOS', 1), { at: Date.now() - 2_000 });
  cache.set('android_vr:ABCDEFGHIJK', okBothData('ANDROID_VR', 1), { at: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    called.push(client.context.clientName);
    return okBothData(client.context.clientName);
  }, { cache });
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message.includes('already-expired')
  );
  assert.deepEqual(called, [], 'the expired round spends no upstream fetch');
  // The drop leaves no record: the next request fetches both
  // sources fresh, with no window to wait out.
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'VISIONOS']);
  assert.equal(result.complete, true);
});

test('a fresh short-lived source beside a slow primary expires out of the payload', async () => {
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return okBothData(name, 1);
    await sleep(1_050);
    return okBothData(name);
  });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(result.payload.streams.video.map((v) => v.itag), [248]);
  assert.equal(result.complete, false);
});

test('an expired source beside a refusal does not trigger the IOS fallback', async () => {
  // IOS fires when VISIONOS failed; here VISIONOS answered and
  // only expired by payload time, so the fallback condition is
  // unchanged and no extra upstream fetch is spent.
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  cache.set('visionos:ABCDEFGHIJK', okBothData('VISIONOS', 1), { at: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    called.push(client.context.clientName);
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  }, { cache });
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message.includes('already-expired')
  );
  assert.deepEqual(called, ['ANDROID_VR'], 'IOS was not fetched');
});

test('a dropped expired source beside a live one is re-fetched on the next request', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  cache.set('visionos:ABCDEFGHIJK', okBothData('VISIONOS', 1), { at: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    called.push(client.context.clientName);
    return okBothData(client.context.clientName);
  }, { cache });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called, ['ANDROID_VR']);
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [248]);
  assert.equal(first.complete, false);
  assert.equal(first.bodyCacheUntil, null);
  // The repeat request re-fetches the dropped source at once
  // and completes the set.
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called, ['ANDROID_VR', 'VISIONOS']);
  assert.equal(second.complete, true);
});

test('an expired IOS source is dropped without firing IOS_PRODUCER', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  cache.set('ios:ABCDEFGHIJK', okBothData('IOS', 1), { at: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okBothData(name);
  }, { cache, session: { get: async () => sessionOf('v1'), refresh: async () => sessionOf('v1') } });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'VISIONOS'], 'IOS answered from cache, then expired out');
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [248]);
});

test('an expired IOS_PRODUCER source fails 502 and is re-fetched on the next request', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  cache.set('ios_producer:ABCDEFGHIJK', okBothData('IOS_PRODUCER', 1), { at: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'IOS_PRODUCER') return okBothData(name);
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  }, { cache, session: { get: async () => sessionOf('v1'), refresh: async () => sessionOf('v1') } });
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message.includes('already-expired')
  );
  assert.ok(!called.includes('IOS_PRODUCER'), 'IOS_PRODUCER answered from cache, then expired out');
  // The repeat request reaches the IOS_PRODUCER again and its
  // fresh answer is served.
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(called.includes('IOS_PRODUCER'), 'IOS_PRODUCER re-fetched on the repeat request');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137]);
});

test('an expired ANDROID_VR beside a refused VISIONOS still serves the cached IOS set', async () => {
  // ANDROID_VR answered (then expired) and IOS took VISIONOS's place:
  // the cached IOS answer is served instead of a 502, with no
  // IOS_PRODUCER fetch.
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  cache.set('android_vr:ABCDEFGHIJK', okBothData('ANDROID_VR', 1), { at: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okBothData(name);
  }, { cache, session: { get: async () => sessionOf('v1'), refresh: async () => sessionOf('v1') } });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['IOS', 'VISIONOS']);
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [137]);
});

test('a IOS_PRODUCER-only payload does not clear the cooldown: the next video spends no retry loop', async () => {
  let refreshes = 0;
  const fetches = [];
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => sessionOf(`v${++refreshes + 1}`),
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    fetches.push(`${id}:${name}`);
    if (name === 'IOS_PRODUCER') return okData(name);
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  }, { session, refusalCooldownMs: 60_000 });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [299], 'IOS_PRODUCER alone answers');
  // Two foreground session replacements for the retry loop, one
  // background replacement for the partial refusal.
  assert.equal(refreshes, 3);
  fetches.length = 0;
  const second = await svc.getStreams('LMNOPQRSTUV');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [299]);
  // Each client once, no retry loop: the IOS_PRODUCER success did
  // not clear the window the refusals armed. Only the background
  // replacement is spent again.
  assert.deepEqual(fetches.sort(), [
    'LMNOPQRSTUV:ANDROID_VR',
    'LMNOPQRSTUV:IOS',
    'LMNOPQRSTUV:IOS_PRODUCER',
    'LMNOPQRSTUV:VISIONOS',
  ]);
  assert.equal(refreshes, 4, 'background replacement only, no foreground retry');
});

test('a IOS_PRODUCER-only payload arms the cooldown on its tally, provisional window or not', async () => {
  let refreshes = 0;
  let mode = 'seed';
  const fetches = [];
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      return sessionOf('v1'); // nowhere better to go; entries stand
    },
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    fetches.push(name);
    if (mode === 'seed') {
      if (name === 'ANDROID_VR') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return okData(name);
    }
    if (mode === 'main' && name === 'IOS_PRODUCER') return okData(name);
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  }, {
    session,
    refusalCooldownMs: 60_000,
    // The seeded VISIONOS success lapses quickly; the ANDROID_VR failure
    // record (15s) stands, so the main round has one primary
    // refusing fresh and one refusing from the failure cache:
    // no provisional window can arm there.
    cache: createTtlCache({ ttlMs: 50, maxEntries: 100 }),
  });
  await svc.getStreams('ABCDEFGHIJK'); // seed: VISIONOS ok, ANDROID_VR refused and recorded
  await sleep(80);
  mode = 'main';
  fetches.length = 0;
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(result.payload.streams.video.map((v) => v.itag), [299], 'IOS_PRODUCER alone answers');
  assert.deepEqual(fetches.sort(), ['IOS', 'IOS_PRODUCER', 'VISIONOS'], 'ANDROID_VR refused from cache');
  // Fresh attempts were VISIONOS, IOS and the IOS_PRODUCER; two of
  // the three refused, so the tally arms the cooldown even
  // though a payload was built.
  const refreshesAfterMain = refreshes;
  mode = 'probe';
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, refreshesAfterMain, 'cooldown suppresses the probe retry loop');
});

test('two refusals among four fresh attempts arm the cooldown', async () => {
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      return sessionOf('v1');
    },
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (id === 'ABCDEFGHIJK' && (name === 'VISIONOS' || name === 'IOS')) {
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    }
    if (id === 'ABCDEFGHIJK') return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  }, { session, refusalCooldownMs: 60_000 });
  // VISIONOS and IOS refuse; ANDROID_VR and the IOS_PRODUCER 404. Only one
  // primary refused, so no provisional window: the final tally
  // (2 of 4) is what arms.
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const refreshesAfterFirst = refreshes;
  assert.ok(refreshesAfterFirst > 0, 'the first round spent its retry');
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, refreshesAfterFirst, 'cooldown suppresses the probe retry loop');
});

test('a IOS_PRODUCER-only success does not make an earlier round stale evidence', async () => {
  let refreshes = 0;
  let releaseA;
  const gateA = new Promise((r) => (releaseA = r));
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      return sessionOf('v1');
    },
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (id === 'ABCDEFGHIJK') {
      if (name === 'VISIONOS' || name === 'ANDROID_VR') await gateA;
      if (name === 'VISIONOS' || name === 'IOS') {
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
    }
    if (id === 'LMNOPQRSTUV' && name === 'IOS_PRODUCER') return okData(name);
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  }, { session, refusalCooldownMs: 300 });
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await sleep(30); // A is in flight, its primaries gated
  const producerRound = await svc.getStreams('LMNOPQRSTUV');
  assert.deepEqual(producerRound.payload.streams.video.map((v) => v.itag), [299]);
  await sleep(400); // the window that round armed lapses
  releaseA();
  // A's tally (2 refusals of 4) predates no adaptive success:
  // the IOS_PRODUCER-only payload in between does not stale it.
  await assert.rejects(roundA, (e) => e.code === 403);
  const refreshesAfterA = refreshes;
  await assert.rejects(() => svc.getStreams('MNOPQRSTUVW'), (e) => e.code === 403);
  assert.equal(refreshes, refreshesAfterA, 'A armed the cooldown; the probe spends no retry');
});

test('recorded failure errors do not retain the session they used', async () => {
  const captured = [];
  const pot = { get: async () => 'TOKEN', refresh: async () => 'TOKEN2' };
  const svc = makeService(async () => {
    const err = httpError(403, 'refused');
    captured.push(err);
    throw err;
  }, { pot });
  const thrown = await svc.getStreams('ABCDEFGHIJK').then(
    () => null,
    (e) => e
  );
  assert.equal(thrown.code, 403);
  assert.equal(thrown.sessionUsed, undefined, 'the surfaced error carries no session');
  // Every error the round produced -- the final recorded ones
  // and the primary errors a retry replaced alike -- has its
  // session stripped (cookie and PO token ride on it), so the
  // failure cache retains none of them for an entry's window.
  assert.ok(captured.length > 4, 'the round retried, replacing the first primaries');
  for (const err of captured) {
    assert.equal(err.sessionUsed, undefined);
  }
  const fetchesAfterFirst = captured.length;
  const replayed = await svc.getStreams('ABCDEFGHIJK').then(
    () => null,
    (e) => e
  );
  assert.equal(replayed.code, 403);
  assert.equal(replayed.sessionUsed, undefined, 'a failure-cache hit carries no session');
  assert.equal(captured.length, fetchesAfterFirst, 'the repeat replays the failure cache');
});

test('stripping the recorded session keeps background replacement identity intact', async () => {
  let visionosOk = false;
  const fetches = [];
  const refreshFrom = [];
  let refusedError = null;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async (from) => {
      refreshFrom.push(from);
      return sessionOf('v2');
    },
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    fetches.push(name);
    if (name === 'VISIONOS' && !visionosOk) {
      refusedError = httpError(403, 'refused');
      throw refusedError;
    }
    return okData(name);
  }, { session });
  const first = await svc.getStreams('ABCDEFGHIJK'); // IOS + ANDROID_VR answer
  assert.equal(first.payload.streams.video[0].itag, 137);
  assert.equal(refusedError.sessionUsed, undefined, 'the recorded error was stripped');
  assert.equal(refreshFrom.length, 1, 'the background replacement was still asked');
  assert.equal(refreshFrom[0].visitorId, 'v1', 'grouped by the session actually used');
  assert.ok(refreshFrom[0].cookie, 'the replacement got the refused session');
  await sleep(30); // the landing deletes the exact recorded entry
  visionosOk = true;
  fetches.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, ['VISIONOS'], 'the landed replacement deleted the failure entry');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137, 248]);
});

test('partial-body generation records cap at 1000, least recently used first', async () => {
  const svc = makeService(async (id, client) => okData(client.context.clientName));
  const tokens = [];
  for (let i = 0; i < 1_000; i++) {
    const id = `V${String(i).padStart(10, '0')}`;
    const { partialToken } = await svc.getStreams(id); // video-only: a partial set
    assert.ok(partialToken, 'partial set carries a token');
    tokens.push(partialToken);
  }
  // Serving the first body touches its record, so the next
  // video's record evicts the second, not the first.
  assert.equal(svc.isPartialCacheCurrent(tokens[0]), true);
  const { partialToken: last } = await svc.getStreams('V0000001000');
  assert.equal(svc.isPartialCacheCurrent(tokens[1]), false, 'oldest untouched record evicted at the cap');
  assert.equal(svc.isPartialCacheCurrent(tokens[0]), true, 'touched record survived');
  assert.equal(svc.isPartialCacheCurrent(last), true);
});

test('a non-configurable sessionUsed does not fail the round when stripping', async () => {
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'IOS_PRODUCER') return okData(name);
    const err = httpError(403, 'refused');
    Object.defineProperty(err, 'sessionUsed', {
      value: null,
      writable: true,
      configurable: false,
    });
    throw err;
  });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(result.payload.streams.video.map((v) => v.itag), [299]);
});

test('a 503 Retry-After mixed into a refusal tally does not extend the cooldown floor', async () => {
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => sessionOf(`v${++refreshes + 1}`),
  };
  const svc = makeService(
    async (id, client, sess) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS') {
          const err = httpError(502, 'upstream HTTP 429');
          err.upstreamStatusCode = 429;
          err.retryAfterMs = 400;
          throw err;
        }
        if (name === 'ANDROID_VR') {
          // A 503 is not a refusal: its Retry-After holds only
          // this failure entry, however long it names.
          const err = httpError(502, 'upstream HTTP 503');
          err.upstreamStatusCode = 503;
          err.retryAfterMs = 3_600_000;
          throw err;
        }
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      if (sess?.visitorId === 'v1') {
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      return okBothData(name);
    },
    { session, refusalCooldownMs: 100, failureCacheMs: 10_000, goneCacheMs: 10_000 }
  );
  // Three of four fresh attempts refused, so the tally arms the
  // cooldown; its floor is the refused 429's 400ms, not the
  // 503's hour.
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  await sleep(550); // past the plain window and the refused floor
  const { payload } = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(payload.streams.video[0].itag, 137, 'the probe retry loop runs again');
  assert.equal(refreshes, 1);
});

test('clearing to the Retry-After floor keeps an exempt round floor-waiting retry', async () => {
  // Round A arms the plain window provisionally and is exempt;
  // its first retry is gated while round C extends a
  // Retry-After floor into the window and round B's fresh
  // success clears the plain window down to that floor. A's
  // next retry must wait the floor out, not lose its exemption
  // to the clearing.
  let releaseRetry;
  const gate = new Promise((r) => (releaseRetry = r));
  let aPrimaries = 0;
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => sessionOf(`v${++refreshes + 1}`),
  };
  const svc = makeService(
    async (id, client, sess) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS' || name === 'ANDROID_VR') {
          aPrimaries++;
          if (sess?.visitorId === 'v3') return okBothData(name);
          if (aPrimaries > 2) await gate; // the first retry, held
        }
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      if (id === 'LMNOPQRSTUV' && (name === 'VISIONOS' || name === 'ANDROID_VR')) {
        const err = httpError(502, 'upstream HTTP 429');
        err.upstreamStatusCode = 429;
        err.retryAfterMs = 700;
        throw err;
      }
      if (id === 'LMNOPQRSTUV') {
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      return okBothData(name); // round B: the fresh success
    },
    { session, refusalCooldownMs: 60_000, retryDelaysMs: [0, 800] }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await waitFor(() => aPrimaries === 4, 'round A first retry to be held');
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  await svc.getStreams('MNOPQRSTUVW'); // clears the plain window down to the floor
  releaseRetry();
  const { payload } = await roundA;
  assert.equal(payload.streams.video[0].itag, 137, 'the floor-waiting retry rescued round A');
  assert.equal(refreshes, 2, 'round A spent both of its session replacements');
});

test('an exemption does not carry into a window armed after a success cleared the old one', async () => {
  // Round A is exempt in the first window and held in its first
  // retry while a fresh success clears that window and round D
  // arms a new one. A must be blocked by the new window: its
  // exemption belonged to the cleared one.
  let releaseRetry;
  const gate = new Promise((r) => (releaseRetry = r));
  let aPrimaries = 0;
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => sessionOf(`v${++refreshes + 1}`),
  };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK' && (name === 'VISIONOS' || name === 'ANDROID_VR')) {
        aPrimaries++;
        if (aPrimaries > 2) await gate; // the first retry, held
      }
      if (id === 'LMNOPQRSTUV') return okBothData(name); // the clearing success
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    },
    { session, refusalCooldownMs: 60_000, retryDelaysMs: [0, 0] }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await waitFor(() => aPrimaries === 4, 'round A first retry to be held');
  await svc.getStreams('LMNOPQRSTUV'); // clears the first window
  await assert.rejects(() => svc.getStreams('MNOPQRSTUVW'), (e) => e.code === 403);
  releaseRetry();
  await assert.rejects(roundA, (e) => e.code === 403);
  assert.equal(aPrimaries, 4, 'no further retry under the new window');
});

test('a partial set that is not body-cached issues no token and spends no generation record', async () => {
  let mode = 'cached';
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (mode === 'cached') return okData(name); // video-only: a body-cached partial set
    if (name === 'ANDROID_VR') return okData(name);
    // A failed source with no failure entry cannot bound the
    // partial body, so the set is not body-cached.
    const err = httpError(502, 'session failed');
    err.fromSession = true;
    throw err;
  });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.complete, false);
  assert.ok(first.bodyCacheUntil !== null);
  assert.ok(first.partialToken, 'a body-cached partial set carries a token');
  mode = 'uncached';
  for (let i = 0; i < 1_000; i++) {
    const id = `V${String(i).padStart(10, '0')}`;
    const result = await svc.getStreams(id);
    assert.equal(result.bodyCacheUntil, null, id);
    assert.equal(result.partialToken, null, id);
  }
  // None of those rounds created a generation record, so the
  // first body's record was not evicted at the cap.
  assert.equal(svc.isPartialCacheCurrent(first.partialToken), true);
});

test('an already-expired body deadline normalizes to null and issues no partial token', async () => {
  // VISIONOS answers from a cache entry about to lapse; ANDROID_VR is
  // slow and then refuses, so by payload time the source bound
  // is already past even though the failure window is not.
  const cache = createTtlCache({ ttlMs: 1_000, maxEntries: 100 });
  cache.set('visionos:ABCDEFGHIJK', okBothData('VISIONOS'), { at: Date.now() - 900 });
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'ANDROID_VR') {
        await sleep(300);
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      return okBothData(name);
    },
    { cache }
  );
  const partial = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(partial.complete, false);
  assert.equal(partial.bodyCacheUntil, null, 'past deadline is not handed out');
  assert.equal(partial.partialToken, null, 'no token for a body that will not be stored');

  // The same normalization for a complete set whose source
  // bound lapsed during the round.
  const wholeCache = createTtlCache({ ttlMs: 1_000, maxEntries: 100 });
  wholeCache.set('visionos:ABCDEFGHIJK', okBothData('VISIONOS'), { at: Date.now() - 900 });
  const whole = makeService(
    async (id, client) => {
      await sleep(300);
      return okBothData(client.context.clientName);
    },
    { cache: wholeCache }
  );
  const complete = await whole.getStreams('ABCDEFGHIJK');
  assert.equal(complete.complete, true);
  assert.equal(complete.bodyCacheUntil, null);
  assert.equal(complete.partialToken, null);
});
