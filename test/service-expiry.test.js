'use strict';
// Service tests: session resolution for a queued round,
// unknown playability statuses, expiresInSeconds and
// expired sources, the response cache's keep rule, and
// cooldown evidence (producer-only success and the
// full-format refusal tally).

const test = require('node:test');
const assert = require('node:assert/strict');
const { limitConcurrency } = require('../src/limit');
const { nowMs } = require('../src/clock');
const { flush, waitFor, testConfig, withFixedNow, rejectsCode, rejectsCodeMessage } = require('../test-helpers/common');
const {
  okData,
  videoOnlyData,
  withHls,
  refused,
  gone,
  ageRestricted,
  visionosRefusedOthersOk,
  sessionStub,
  countedSession,
  sessionOf,
  recordingService,
  makeService,
  makeRawService,
  makeCache,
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
  const { promise: gate, resolve: release } = Promise.withResolvers();
  let gated = false;
  const fetchPlayer = limitConcurrency(async (id, client, resolveSession) => {
    const session = await resolveSession();
    seen.push([id, client.context.clientName, session.visitorId]);
    if (!gated) {
      gated = true;
      await gate; // round A's first main route holds the slot
    }
    return okData(client.context.clientName);
  }, 1);
  const svc = makeRawService(fetchPlayer, { session });
  const roundA = svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => seen.length === 1, 'round A first job to start');
  const roundB = svc.getStreams('LMNOPQRSTUV');
  await flush(); // B is queued behind A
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
  // Both main routes unknown, ANDROID answers: the payload
  // exists, and no session was replaced for the unknown
  // statuses. IOS then runs for the missing HLS and also
  // answers unknown, beside the ANDROID payload.
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'ANDROID') return okData(name);
    return { playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason: 'new wall' } };
  }, { session });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 300, 'ANDROID leads the merge');
  assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS'],
    'ANDROID fallback ran for the unknown status, then IOS for the missing HLS');
  assert.deepEqual(
    refreshes,
    { foreground: 0, background: 0 },
    'unknown status earns no session replacement'
  );

  // Every attempted route unknown: the producer still runs
  // (IOS is not a candidate, no source having answered ok),
  // the answer is 502, and still no session replacement or
  // retry.
  const { refreshes: refreshes2, session: session2 } = countedSession();
  const { svc: allUnknown, called: allUnknownCalled } = recordingService(async () => ({
    playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason: 'new wall' },
  }), { session: session2 });
  await rejectsCodeMessage(() => allUnknown.getStreams('ABCDEFGHIJK'), 502, 'new wall');
  assert.deepEqual(
    allUnknownCalled.sort(),
    ['ANDROID', 'ANDROID_VR', 'IOS_PRODUCER', 'VISIONOS'],
    'main routes, ANDROID and the producer tried once each, no retry'
  );
  assert.deepEqual(refreshes2, { foreground: 0, background: 0 });

});

test('a response with no playabilityStatus at all is an unknown-status 502', async () => {
  // No status stated is the unknown judgment, not a crash
  // and not a refusal: every attempted route is tried once,
  // the producer included (IOS is not a candidate, no
  // source having answered ok), no session is replaced,
  // and the outward answer names the status as unknown.
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(async () => ({}), { session });
  await rejectsCodeMessage(() => svc.getStreams('ABCDEFGHIJK'), 502, 'playability: unknown');
  assert.deepEqual(
    called.sort(),
    ['ANDROID', 'ANDROID_VR', 'IOS_PRODUCER', 'VISIONOS'],
    'main routes, ANDROID and the producer tried once each, no retry'
  );
  assert.deepEqual(
    refreshes,
    { foreground: 0, background: 0 },
    'no status earns no session replacement'
  );
});

test('unknown status mixed with 404: the outward status is 502 either way round', async () => {
  // An unknown status is a 502-class failure and a known
  // unplayable status is a 404; when both appear and no refusal
  // (LOGIN_REQUIRED / HTTP 403/429) outranks them, the mix is
  // a 502 — 404 is reserved for gone confirmed or every
  // attempted route answering 404, so which route said what
  // does not flip the outward status. IOS is not a
  // candidate in either mix, no source having answered ok.
  const byClient = (map) => async (id, name) => ({
    playabilityStatus: { status: map[name], reason: name },
  });
  const goneFirst = makeService(byClient({
    VISIONOS: 'UNPLAYABLE', ANDROID_VR: 'SOME_FUTURE_STATUS',
    ANDROID: 'UNPLAYABLE', IOS_PRODUCER: 'SOME_FUTURE_STATUS',
  }));
  await rejectsCodeMessage(
    () => goneFirst.getStreams('ABCDEFGHIJK'),
    502, 'ANDROID_VR', 'the unknown statuses make the mix a 502 despite the 404s ahead of them');
  const unknownFirst = makeService(byClient({
    VISIONOS: 'SOME_FUTURE_STATUS', ANDROID_VR: 'UNPLAYABLE',
    ANDROID: 'SOME_FUTURE_STATUS', IOS_PRODUCER: 'UNPLAYABLE',
  }));
  await rejectsCodeMessage(
    () => unknownFirst.getStreams('ABCDEFGHIJK'),
    502, 'VISIONOS', 'the same mix the other way round is the same 502');
});

test('a numeric expiresInSeconds is invalid; a non-positive integer string is expired', async () => {
  const svc = makeService(async (id, name) => okData(name, 0.5));
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 502);
  const allDead = makeService(async (id, name) => okData(name, '0'));
  await rejectsCode(() => allDead.getStreams('ABCDEFGHIJK'), 502);
});

test('the response cache keeps only the cacheable player response', async () => {
  const inner = makeCache(60_000);
  const stored = [];
  const cache = {
    getEntry: (key) => inner.getEntry(key),
    set: (key, value, options) => {
      stored.push(value);
      return inner.set(key, value, options);
    },
    deleteIf: (key, value) => inner.deleteIf(key, value),
    peekEntry: (key) => inner.peekEntry(key),
  };
  const svc = makeService(
    async (id, name) => {
      const data = okData(name);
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
  const cache = makeCache(60_000);
  // VISIONOS answered two seconds ago stating a one-second URL
  // lifetime: dead by the time this round builds its payload.
  cache.set('visionos:ABCDEFGHIJK', okData('VISIONOS', '1'), { ttlMs: 60_000, storedAt: nowMs() - 2_000 });
  const { svc, called } = recordingService(async (id, name) => {
    return okData(name);
  }, { cache });
  const result = await svc.getStreams('ABCDEFGHIJK');
  // The expired VISIONOS answer stated HLS, so no fallback
  // was a candidate before the drop, and the drop itself
  // retriggers none: the payload's HLS is null beside the
  // live ANDROID_VR source.
  assert.deepEqual(called, ['ANDROID_VR'], 'no replacement fetch inside the round');
  assert.equal(result.payload.hlsManifestUrl, null);
  assert.deepEqual(
    result.payload.streams.video.map((v) => v.itag),
    [248],
    'only the live ANDROID_VR source is merged'
  );
  assert.equal(result.payload.expiresInSeconds, 3_600, 'expiry judged on live sources');
  assert.ok(
    result.bodyCacheUntilAt > nowMs() &&
      result.bodyCacheUntilAt <= nowMs() + testConfig.failureCacheMs,
    'a dropped source bounds the body by the plain failure window'
  );
  assert.equal(cache.getEntry('visionos:ABCDEFGHIJK'), undefined, 'dead cache entry deleted');
  // The drop leaves no record: the next request re-fetches
  // the dropped source at once and completes the set.
  await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called, ['ANDROID_VR', 'VISIONOS']);
});

test('every answered source expired by payload time fails 502, and the next request re-fetches', async () => {
  const cache = makeCache(60_000);
  cache.set('visionos:ABCDEFGHIJK', okData('VISIONOS', '1'), { ttlMs: 60_000, storedAt: nowMs() - 2_000 });
  cache.set('android_vr:ABCDEFGHIJK', okData('ANDROID_VR', '1'), { ttlMs: 60_000, storedAt: nowMs() - 2_000 });
  const { svc, called } = recordingService(async (id, name) => {
    return okData(name);
  }, { cache });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.cached === true && e.message.includes('already-expired'));
  assert.deepEqual(called, [], 'the expired round spends no upstream fetch');
  // The drop leaves no record: the next request fetches both
  // sources fresh, with no window to wait out.
  await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'VISIONOS']);
});

test('expiry equality: a source expiring at payload time drops; a body deadline at now is none', async () => {
  // The exact moments, on a fixed clock the test advances
  // by hand between the judgments.
  await withFixedNow(1_000_000, async (setNow) => {
    // VISIONOS fetched a second ago stating a one-second URL
    // lifetime: its bound is exactly payload time.
    const cache = makeCache(60_000);
    cache.set('visionos:ABCDEFGHIJK', okData('VISIONOS', '1'), { ttlMs: 60_000, storedAt: nowMs() - 1_000 });
    const svc = makeService(async (id, name) => okData(name), { cache });
    const result = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(
      result.payload.streams.video.map((v) => v.itag),
      [248],
      'expiring at payload time: dropped from the merge'
    );
    assert.equal(cache.getEntry('visionos:ABCDEFGHIJK'), undefined, 'dead cache entry deleted');

    // VISIONOS refuses at 2_000_000 and its one-second
    // failure window bounds the body; the clock stands at
    // that bound when the round judges it, ANDROID_VR and
    // ANDROID answering whole and IOS stating HLS meanwhile
    // (complete beside the refusal, so the bound is the
    // failure window and not the partial no-deadline rule).
    setNow(2_000_000);
    const { promise: visionosRefused, resolve: markRefused } = Promise.withResolvers();
    const bounded = makeService(async (id, name) => {
      if (name === 'VISIONOS') {
        markRefused();
        return refused();
      }
      if (name === 'ANDROID_VR') {
        await visionosRefused;
        await flush(); // the refusal is recorded at 2_000_000
        setNow(2_001_000);
      }
      if (name === 'IOS') return withHls(okData(name));
      return okData(name);
    }, { failureCacheMs: 1_000 });
    const boundedResult = await bounded.getStreams('ABCDEFGHIJK');
    assert.equal(
      boundedResult.bodyCacheUntilAt,
      null,
      'a body deadline at now issues no body-cache token'
    );

    // The source side of the same judgment: VISIONOS is
    // fetched under a one-second cache span (its URL lifetime
    // is an hour), and ANDROID_VR advances the clock to
    // exactly that cache deadline before answering, so the
    // earliest source bound stands at payload time.
    setNow(3_000_000);
    const sourceBounded = makeService(async (id, name) => {
      if (name === 'ANDROID_VR') setNow(3_001_000);
      return okData(name);
    }, { cache: makeCache(1_000) });
    const sourceResult = await sourceBounded.getStreams('ABCDEFGHIJK');
    assert.equal(
      sourceResult.bodyCacheUntilAt,
      null,
      'a source bound at now issues no body-cache token'
    );
  });
});

test('fetchedAt is stamped at session resolution, not before it or after the fetch', async () => {
  // Session resolution takes 10s of fixed-clock time and
  // the VISIONOS fetch 2s more; its stated lifetime is 5s.
  // The body bound must be resolution-complete + 5s:
  // stamping before resolution would expire the source
  // during the fetch, stamping after it would overstate
  // the URL lifetime by the fetch time.
  await withFixedNow(1_000_000, async (setNow) => {
    let resolved = false;
    const session = {
      get: async () => {
        if (!resolved) {
          resolved = true;
          setNow(1_010_000);
        }
        return sessionOf('v1');
      },
      refresh: async () => sessionOf('v1'),
    };
    const svc = makeService(async (id, name) => {
      if (name === 'VISIONOS') {
        setNow(1_012_000);
        return okData(name, '5');
      }
      return okData(name);
    }, { session });
    const result = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(
      result.payload.streams.video.map((v) => v.itag).sort((a, b) => a - b),
      [137, 248],
      'the VISIONOS source is still live at payload time'
    );
    assert.equal(
      result.bodyCacheUntilAt,
      1_015_000,
      'the bound counts from session resolution, not queue time or fetch end'
    );
  });
});

test('an expired IOS source is dropped without firing IOS_PRODUCER', async () => {
  const cache = makeCache(60_000);
  cache.set('ios:ABCDEFGHIJK', okData('IOS', '1'), { ttlMs: 60_000, storedAt: nowMs() - 2_000 });
  const { svc, called } = recordingService(visionosRefusedOthersOk, { cache, session: sessionStub({ refreshVisitorId: () => null }) });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS'],
    'ANDROID answered fresh, IOS from cache, then expired out');
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [300, 248],
    'ANDROID and ANDROID_VR remain; the drop retriggers no producer');
});

test('an expired IOS_PRODUCER source beside refusals surfaces the refusal', async () => {
  const cache = makeCache(60_000);
  cache.set('ios_producer:ABCDEFGHIJK', okData('IOS_PRODUCER', '1'), { ttlMs: 60_000, storedAt: nowMs() - 2_000 });
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'IOS_PRODUCER') return okData(name);
    return refused();
  }, { cache, session: sessionStub({ refreshVisitorId: () => null }) });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.ok(!called.includes('IOS_PRODUCER'), 'IOS_PRODUCER answered from cache, then expired out');
  // The repeat request reaches the IOS_PRODUCER again and its
  // fresh answer is served.
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(called.includes('IOS_PRODUCER'), 'IOS_PRODUCER re-fetched on the repeat request');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [299]);
});

test('a dropped expired source bounds a partial body by the plain window beside a long-window restriction', async () => {
  // VISIONOS answers age-restricted, so its failure bound
  // is the long window and the fallback sends stop;
  // ANDROID_VR answers video-only and the producer
  // complement reads a known answer under the gate: an
  // expired cache copy, dropped at assembly. The partial
  // body's deadline is the dropped source's plain window,
  // not the restriction's long one.
  const cache = makeCache(60_000);
  cache.set('ios_producer:ABCDEFGHIJK', okData('IOS_PRODUCER', '1'), {
    ttlMs: 60_000,
    storedAt: nowMs() - 2_000,
  });
  const { svc, called } = recordingService(
    async (id, name) => {
      if (name === 'VISIONOS') return ageRestricted();
      if (name === 'ANDROID_VR') return videoOnlyData(name);
      return okData(name);
    },
    { cache }
  );
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
    'the restriction stops the fallback sends; the producer answered from cache, then expired out');
  assert.deepEqual(result.payload.streams.video.map((v) => v.itag), [248]);
  assert.equal(result.payload.streams.audio.length, 0, 'the body is the partial ANDROID_VR set');
  assert.ok(
    result.bodyCacheUntilAt > nowMs() &&
      result.bodyCacheUntilAt <= nowMs() + testConfig.failureCacheMs,
    `the dropped source bounds the body by the plain window: ${result.bodyCacheUntilAt - nowMs()}ms`
  );
});

test('an IOS_PRODUCER-only payload does not clear the cooldown: the next video spends no retry loop', async () => {
  const fetches = [];
  const { refreshes, session } = countedSession(
    (tally) => `v${tally.foreground + tally.background + 1}`
  );
  const svc = makeService(async (id, name) => {
    fetches.push(`${id}:${name}`);
    if (name === 'IOS_PRODUCER') return okData(name);
    return refused();
  }, { session, refusalCooldownMs: 60_000 });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [299], 'IOS_PRODUCER alone answers');
  // Two foreground session replacements for the retry loop, one
  // background replacement for the partial refusal.
  assert.deepEqual(refreshes, { foreground: 2, background: 1 });
  fetches.length = 0;
  const second = await svc.getStreams('LMNOPQRSTUV');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [299]);
  // Each attempted client once (IOS is not a candidate, no
  // source having answered ok), no retry loop: the producer
  // success did not clear the window the full-format
  // refusals armed. Only the background replacement is
  // spent again.
  assert.deepEqual(fetches.sort(), [
    'LMNOPQRSTUV:ANDROID',
    'LMNOPQRSTUV:ANDROID_VR',
    'LMNOPQRSTUV:IOS_PRODUCER',
    'LMNOPQRSTUV:VISIONOS',
  ]);
  assert.deepEqual(
    refreshes,
    { foreground: 2, background: 2 },
    'background replacement only, no foreground retry'
  );
});

test('two refusals among four fresh attempts arm the cooldown', async () => {
  const { refreshes, session } = countedSession(() => null);
  const svc = makeService(async (id, name) => {
    if (id === 'ABCDEFGHIJK' && (name === 'VISIONOS' || name === 'ANDROID')) {
      return refused();
    }
    if (id === 'ABCDEFGHIJK') return gone();
    return refused();
  }, { session, refusalCooldownMs: 60_000 });
  // VISIONOS and ANDROID refuse; ANDROID_VR and the producer
  // 404 (IOS is not a candidate, no source having answered
  // ok). Only one main route refused, so no provisional
  // window: the final tally of two fresh full-format
  // refusals is what arms.
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const refreshesAfterFirst = refreshes.foreground;
  assert.ok(refreshesAfterFirst > 0, 'the first round spent its retry');
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  assert.equal(refreshes.foreground, refreshesAfterFirst, 'cooldown suppresses the probe retry loop');
});
