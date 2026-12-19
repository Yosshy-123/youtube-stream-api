'use strict';
// Service tests: expired sources, IOS_PRODUCER-only cooldown evidence
// and recorded-failure hygiene.

const test = require('node:test');
const assert = require('node:assert/strict');
const { limitConcurrency } = require('../src/limit');
const { httpError } = require('../src/errors');
const { createTtlCache } = require('../src/cache');
const { createStreamService } = require('../src/service');
const { waitFor } = require('../test-helpers/common');
const {
  okData,
  okBothData,
  refused,
  gone,
  sessionStub,
  recordingPlayer,
  sessionOf,
  makeService,
  withDefaultSignal,
} = require('../test-helpers/service');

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
    const session = await resolveSession();
    seen.push([id, client.context.clientName, session.visitorId]);
    if (!gated) {
      gated = true;
      await gate; // round A's first primary holds the slot
    }
    return okData(client.context.clientName);
  }, 1);
  // Same adapter shape as server.js: one options object
  // carries the queue-drop signal and the lane through.
  const fetchPlayer = (id, client, resolveSession, options) =>
    limitedPlayer([id, client, resolveSession, options], options);
  const svc = withDefaultSignal(createStreamService({
    fetchPlayer,
    cache: createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 192 * 1024 * 1024 }),
    session,
    retryDelaysMs: [0, 0],
    refusalCooldownMs: 0,
    failureCacheMs: 15_000,
    goneCacheMs: 60_000,
  }));
  const roundA = svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => seen.length === 1, 'round A first job to start');
  const roundB = svc.getStreams('LMNOPQRSTUV');
  await new Promise((r) => setImmediate(r)); // B is queued behind A
  current = 'v2'; // the session is replaced while B waits
  release();
  await roundA;
  await roundB;
  const aSessions = seen.filter(([id]) => id === 'ABCDEFGHIJK').map(([, , v]) => v);
  const bSessions = seen.filter(([id]) => id === 'LMNOPQRSTUV').map(([, , v]) => v);
  assert.deepEqual(aSessions, ['v1', 'v1'], 'round A shares its one resolution');
  assert.deepEqual(bSessions, ['v2', 'v2'], 'round B resolved at job start, after the replacement');
});

test('an unknown playability status runs the fallbacks, never the retry or the gone judgment', async () => {
  // Both primaries unknown, IOS answers: the payload exists,
  // and no session was replaced for the unknown statuses.
  let refreshes = 0;
  const session = sessionStub({ onRefresh: () => refreshes++ });
  const player = recordingPlayer(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'IOS') return okData(name);
    return { playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason: 'new wall' } };
  });
  const { payload } = await makeService(player.fetchPlayer, { session }).getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.ok(
    player.calls.some((c) => c.name === 'IOS'),
    'IOS fallback ran for the unknown status'
  );
  assert.equal(refreshes, 0, 'unknown status earns no session replacement');

  // Every route unknown: the producer still runs, the answer
  // is 502, and still no session replacement or retry.
  let refreshes2 = 0;
  const session2 = sessionStub({ onRefresh: () => refreshes2++ });
  const allUnknown = recordingPlayer(async () => ({
    playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason: 'new wall' },
  }));
  await assert.rejects(
    () => makeService(allUnknown.fetchPlayer, { session: session2 }).getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message === 'new wall'
  );
  assert.deepEqual(
    allUnknown.calls.map((c) => c.name).sort(),
    ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS'],
    'each route tried once, no retry'
  );
  assert.equal(refreshes2, 0);

  // An age-restricted status is not the gone judgment and not
  // a refusal either: 403, with no IOS or IOS_PRODUCER fallback.
  const ageCalled = [];
  const ageSvc = makeService(async (id, client) => {
    ageCalled.push(client.context.clientName);
    return { playabilityStatus: { status: 'AGE_VERIFICATION_REQUIRED', reason: 'age' } };
  });
  await assert.rejects(() => ageSvc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  assert.deepEqual(ageCalled.sort(), ['ANDROID_VR', 'VISIONOS']);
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
  assert.equal(payload.expiresInSeconds, 3_600);
  const allTiny = makeService(async (id, client) => okBothData(client.context.clientName, 0.001));
  await assert.rejects(() => allTiny.getStreams('ABCDEFGHIJK'), (e) => e.code === 502);
});

test('the response cache keeps only the cacheable player response', async () => {
  const inner = createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 192 * 1024 * 1024 });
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
    // The audio track shaping reads survives the cacheable copy whole —
    // id, label and default flag — with only its junk dropped.
    assert.deepEqual(value.streamingData.adaptiveFormats[1].audioTrack, {
      id: 'en.4', displayName: 'English original', audioIsDefault: true,
    });
    assert.ok(JSON.stringify(value).length < 2_000, 'no unused bulk is retained');
  }
  const repeat = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(repeat.cached, true, 'the cacheable copy serves the repeat');
  assert.deepEqual(
    repeat.payload.streams.audio[0].track,
    { id: 'en.4', label: 'English original', isDefault: true },
    'the cacheable copy still shapes the audio track'
  );
});

test('a source expired by payload time is dropped from the merge, with no replacement fetch', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 192 * 1024 * 1024 });
  // VISIONOS answered two seconds ago stating a one-second URL
  // lifetime: dead by the time this round builds its payload.
  cache.set('visionos:ABCDEFGHIJK', okBothData('VISIONOS', 1), { ttlMs: 60_000, storedAt: Date.now() - 2_000 });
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
  assert.equal(result.payload.expiresInSeconds, 3_600, 'expiry judged on live sources');
  assert.equal(result.complete, false, 'a dropped source cannot make the set complete');
  assert.equal(result.bodyCacheUntilAt, null, 'partial set with a dropped source is not body-cached');
  assert.equal(cache.getEntry('visionos:ABCDEFGHIJK'), undefined, 'dead cache entry deleted');
  // The drop leaves no record: the next request re-fetches
  // the dropped source at once and completes the set.
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called, ['ANDROID_VR', 'VISIONOS']);
  assert.equal(second.complete, true);
});

test('every answered source expired by payload time fails 502, and the next request re-fetches', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 192 * 1024 * 1024 });
  cache.set('visionos:ABCDEFGHIJK', okBothData('VISIONOS', 1), { ttlMs: 60_000, storedAt: Date.now() - 2_000 });
  cache.set('android_vr:ABCDEFGHIJK', okBothData('ANDROID_VR', 1), { ttlMs: 60_000, storedAt: Date.now() - 2_000 });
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

test('an expired IOS source is dropped without firing IOS_PRODUCER', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 192 * 1024 * 1024 });
  cache.set('ios:ABCDEFGHIJK', okBothData('IOS', 1), { ttlMs: 60_000, storedAt: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'VISIONOS') return refused();
    return okBothData(name);
  }, { cache, session: sessionStub({ refreshVisitorId: () => null }) });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'VISIONOS'], 'IOS answered from cache, then expired out');
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [248]);
});

test('an expired IOS_PRODUCER source fails 502 and is re-fetched on the next request', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 192 * 1024 * 1024 });
  cache.set('ios_producer:ABCDEFGHIJK', okBothData('IOS_PRODUCER', 1), { ttlMs: 60_000, storedAt: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'IOS_PRODUCER') return okBothData(name);
    return refused();
  }, { cache, session: sessionStub({ refreshVisitorId: () => null }) });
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

test('an IOS_PRODUCER-only payload does not clear the cooldown: the next video spends no retry loop', async () => {
  let refreshes = 0;
  const fetches = [];
  const session = sessionStub({
    onRefresh: () => refreshes++,
    refreshVisitorId: () => `v${refreshes + 1}`,
    });
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    fetches.push(`${id}:${name}`);
    if (name === 'IOS_PRODUCER') return okData(name);
    return refused();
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

test('two refusals among four fresh attempts arm the cooldown', async () => {
  let refreshes = 0;
  const session = sessionStub({
    onRefresh: () => refreshes++,
    refreshVisitorId: () => null,
  });
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (id === 'ABCDEFGHIJK' && (name === 'VISIONOS' || name === 'IOS')) {
      return refused();
    }
    if (id === 'ABCDEFGHIJK') return gone();
    return refused();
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

test('recorded failure errors do not retain the session they used', async () => {
  const captured = [];
  const svc = makeService(async () => {
    const err = httpError(403, 'refused');
    captured.push(err);
    throw err;
  });
  const thrown = await svc.getStreams('ABCDEFGHIJK').then(
    () => null,
    (e) => e
  );
  assert.equal(thrown.code, 403);
  assert.equal(thrown.sessionUsed, undefined, 'the surfaced error carries no session');
  // Every error the round produced -- the final recorded ones
  // and the primary errors a retry replaced alike -- has its
  // session stripped, so the failure cache retains none of
  // them for an entry's window.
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

