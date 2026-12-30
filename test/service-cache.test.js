'use strict';
// Service tests: failure cache, abort handling, completeness,
// the partial/body-cache windows, and failed fetches from an
// unknown playability status, a wrong-video answer, or a
// missing, malformed or non-positive expiresInSeconds.

const test = require('node:test');
const assert = require('node:assert/strict');

const { EventEmitter } = require('node:events');
const { httpError, failureRecord } = require('../src/errors');
const { createPlayerClient } = require('../src/player');
const { createRouteFetcher } = require('../src/route');
const { createTtlCache } = require('../src/cache');
const { nowMs } = require('../src/clock');
const { flush, realSleep, raceTimeout, testConfig, waitFor, withDateOffset, withFixedNow, hangOnAbort, stubHttpRes, rejectsCode, rejectsCodeMessage, rejectsCodeMessageIncludes } = require('../test-helpers/common');
const { makeProvider } = require('../test-helpers/session');
const {
  okAnswer,
  audioFormat,
  okData,
  videoOnlyData,
  refused,
  gone,
  ageRestricted,
  visionosRefusedOthersOk,
  sessionStub,
  countedSession,
  throttledBackgroundSession,
  countedThrottledBackgroundSession,
  countedEvictedBackgroundSession,
  sessionOf,
  recordingService,
  makeService,
  makeRawService,
  makeCache,
} = require('../test-helpers/service');

// A route fetcher over a fresh success/failure cache pair,
// answering each fetch with answer(clientName) and counting
// fetches; fetchRoute states the one video and route the
// route-level tests below use, bypassing the failure cache
// only when told to. The session resolution and signal are
// stated only by the abort test; the rest resolve no session
// on a live signal.
const makeRouteHarness = (answer, {
  ensureSession = async () => null,
  signal = new AbortController().signal,
} = {}) => {
  let fetches = 0;
  const route = createRouteFetcher({
    fetchPlayer: async (id, client, resolveSession) => {
      fetches++;
      await resolveSession();
      return answer(client.context.clientName);
    },
    cache: makeCache(60_000),
    failures: createTtlCache({
      maxEntries: 100,
      maxCharge: testConfig.failureCacheMaxCharge,
    }),
  });
  const fetchRoute = (bypassFailureCache = false) =>
    route.fetchRoute('ABCDEFGHIJK', 'visionos', ensureSession, {
      signal,
      bypassFailureCache,
      priorityLane: false,
    });
  return { route, fetchRoute, fetches: () => fetches };
};

test('abort during session resolution ends the route wait', async () => {
  // Route-level: the shared session resolution hangs, and
  // the disconnect must end this route's wait for it at
  // once, as a no-status abort outcome. The resolution
  // itself is not cancelled; it is released after the
  // judgment so the abandoned wait settles either way.
  const gate = Promise.withResolvers();
  const controller = new AbortController();
  let resolutions = 0;
  const { fetchRoute, fetches } = makeRouteHarness((name) => okData(name), {
    ensureSession: () => {
      resolutions++;
      return gate.promise;
    },
    signal: controller.signal,
  });
  const pending = fetchRoute();
  await waitFor(() => resolutions === 1, 'session resolution to start');
  controller.abort();
  try {
    const outcome = await raceTimeout(pending, 1_000, 'still-pending');
    assert.notEqual(outcome, 'still-pending',
      'the route wait ended on the abort, not on the resolution');
    assert.equal(outcome.ok, false);
    assert.equal(outcome.record, null, 'an abort states no outward status');
    assert.equal(outcome.error.name, 'AbortError');
    assert.equal(fetches(), 1, 'the one route fetch was the aborted wait');
  } finally {
    gate.resolve(sessionOf('v1'));
  }
});

test('failure-cache hits do not re-arm the refusal cooldown', async () => {
  // The background replacement is throttled (same session
  // back), so the total-failure round's entries stand for the
  // repeat to replay; the foreground retry replacements land,
  // leaving generation 3 standing. The new video answers
  // only on generation 4, that session's replacement (named
  // by generation: the stub re-mints the same visitor id),
  // so it succeeds only if the retry loop runs.
  const session = throttledBackgroundSession();
  const { svc, called } = recordingService(async (id, name, session) => {
    if (id === 'ABCDEFGHIJK') return refused();
    if (session?.generation !== 4) return refused();
    return okData(name);
  }, { session, refusalCooldownMs: 1_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const afterFirst = called.length;
  await realSleep(1_100); // past the original cooldown: the replay must not re-arm it
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.equal(called.length, afterFirst, 'second answer came from the failure cache');
  await realSleep(600); // past the original cooldown, inside a re-armed one
  const { payload } = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(payload.streams.video[0].itag, 137, 'retry loop still runs for a new video');
});

test('a failure insert does not land over a standing success', async () => {
  // Route-level: a success is standing in the fetch-result
  // cache, then a failure from the same moment is inserted
  // (a late-landing older round reporting after the success
  // stored). At an equal moment the success is the newer
  // answer, so no failure entry may stand: with the success
  // dropped, the next fetch goes upstream again instead of
  // replaying the failure.
  const { route, fetchRoute, fetches } = makeRouteHarness((name) => okData(name));
  const success = await fetchRoute();
  assert.equal(success.ok, true);
  route.insertFailure(
    'visionos',
    'ABCDEFGHIJK',
    { record: failureRecord(403, 'bot'), failedAt: success.fetchedAt },
    success.fetchedAt + 10_000
  );
  route.deleteSource('visionos', 'ABCDEFGHIJK', success.data);
  const again = await fetchRoute();
  assert.equal(again.ok, true, 'no failure entry replayed over the dropped success');
  assert.equal(fetches(), 2, 'the repeat fetched upstream instead of replaying a failure');
});

test('a stored success deletes the older failure: it does not resurface when the success goes', async () => {
  // Route-level: a refusal is failure-recorded, then a retry
  // (bypassing the failure cache) succeeds and stores. That
  // store deletes the older failure entry, so when the
  // success later expires or is evicted -- dropped here --
  // the next fetch goes upstream instead of replaying the
  // stale refusal.
  let mode = 'refuse';
  const { route, fetchRoute, fetches } = makeRouteHarness(
    (name) => (mode === 'refuse' ? refused() : okData(name))
  );
  const failure = await fetchRoute();
  assert.equal(failure.ok, false);
  route.insertFailure('visionos', 'ABCDEFGHIJK', failure, failure.failedAt + 10_000);
  mode = 'ok';
  const success = await fetchRoute(true);
  assert.equal(success.ok, true);
  route.deleteSource('visionos', 'ABCDEFGHIJK', success.data);
  const again = await fetchRoute();
  assert.equal(again.ok, true, 'the older failure did not resurface');
  assert.equal(fetches(), 3, 'the repeat fetched upstream instead of replaying the failure');
});

test('a failure newer than the standing success survives it and replays once it goes', async () => {
  // Route-level, the mirror of the equal-moment case above:
  // a success is standing, then a failure from after its
  // fetch moment is inserted (a newer round reporting while
  // the older success still stands). Reading the success
  // must not delete that newer failure: with the success
  // dropped, the next fetch replays the failure instead of
  // going upstream again.
  const { route, fetchRoute, fetches } = makeRouteHarness((name) => okData(name));
  const success = await fetchRoute();
  assert.equal(success.ok, true);
  route.insertFailure(
    'visionos',
    'ABCDEFGHIJK',
    { record: failureRecord(403, 'bot'), failedAt: success.fetchedAt + 1 },
    success.fetchedAt + 10_000
  );
  const hit = await fetchRoute();
  assert.equal(hit.ok, true, 'the standing success still answers');
  assert.equal(hit.cached, true);
  route.deleteSource('visionos', 'ABCDEFGHIJK', success.data);
  const again = await fetchRoute();
  assert.equal(again.ok, false, 'the newer failure replayed once the success went');
  assert.equal(again.fromFailureCache, true);
  assert.equal(again.record.code, 403);
  assert.equal(fetches(), 1, 'the repeat replayed the failure instead of fetching upstream');
});

test('the body window requires each of the track source and ANDROID_VR to carry both groups', async () => {
  // Both sources whole: complete, fresh or cached.
  const whole = makeService(async (id, name) => okData(name));
  const beforeFirst = nowMs();
  const first = await whole.getStreams('ABCDEFGHIJK');
  const afterFirst = nowMs();
  // The 60s harness fetch-result cache bounds the body deadline, not
  // the stated 3600s URL lifetime. It ages from the fetch start
  // (between the two timestamps), so the upper bound is judged
  // from afterFirst.
  assert.ok(
    first.bodyCacheUntilAt - afterFirst <= 60_000 && first.bodyCacheUntilAt - beforeFirst > 55_000,
    `body deadline bounded by the fetch-result cache: ${first.bodyCacheUntilAt - beforeFirst}`
  );
  const second = await whole.getStreams('ABCDEFGHIJK');
  assert.equal(second.cached, true);
  assert.ok(second.bodyCacheUntilAt !== null && second.bodyCacheUntilAt <= first.bodyCacheUntilAt, 'the deadline does not restart');
  assert.ok(second.roundSeq > first.roundSeq, 'each round carries its own sequence');

  // Video-only sources: both payload groups are not filled,
  // so the body window is the plain failure span.
  const videoOnly = makeService(async (id, name) => videoOnlyData(name));
  const videoOnlyResult = await videoOnly.getStreams('ABCDEFGHIJK');
  assert.ok(videoOnlyResult.bodyCacheUntilAt - nowMs() > 0 && videoOnlyResult.bodyCacheUntilAt - nowMs() <= testConfig.failureCacheMs);

  // A video-only track source merged with a whole ANDROID_VR fills both
  // payload groups, but the set is partial and must not count as
  // complete (it must never be body-cached as the full set).
  const partialTrack = makeService(async (id, name) => {
    return name === 'ANDROID_VR' ? okData(name) : videoOnlyData(name);
  });
  const partial = await partialTrack.getStreams('ABCDEFGHIJK');
  assert.ok(partial.payload.streams.video.length > 0 && partial.payload.streams.audio.length > 0);
  assert.ok(partial.bodyCacheUntilAt - nowMs() > 0 && partial.bodyCacheUntilAt - nowMs() <= testConfig.failureCacheMs, 'partial set gets only the short window');

  // Symmetrically, an audio-only ANDROID_VR next to a whole track source.
  const partialVr = makeService(async (id, name) => {
    return name === 'ANDROID_VR' ? okAnswer([audioFormat()]) : okData(name);
  });
  const partialVrResult = await partialVr.getStreams('ABCDEFGHIJK');
  assert.ok(partialVrResult.bodyCacheUntilAt - nowMs() > 0 && partialVrResult.bodyCacheUntilAt - nowMs() <= testConfig.failureCacheMs);

  // VISIONOS down, IOS whole, ANDROID_VR whole: complete via the fallback.
  const viaIos = makeService(visionosRefusedOthersOk);
  const viaIosResult = await viaIos.getStreams('ABCDEFGHIJK');
  assert.ok(viaIosResult.payload.streams.video.length > 0);
  assert.ok(viaIosResult.payload.streams.audio.length > 0);
  // Complete beside the failed VISIONOS: bounded by that
  // failure window, not by the sources' full span.
  assert.ok(viaIosResult.bodyCacheUntilAt - nowMs() > 0 && viaIosResult.bodyCacheUntilAt - nowMs() <= testConfig.failureCacheMs);
  assert.deepEqual(
    Object.keys(viaIosResult).sort(),
    ['bodyCacheUntilAt', 'cached', 'payload', 'roundSeq'],
    'the result carries no test-only fields'
  );
});

test('roundSeq is taken at round start, so a late-landing older round looks older', async () => {
  // The body cache stores only a strictly newer sequence: if
  // the sequence were taken at payload build, the slow older
  // round below would carry the higher sequence and could
  // overwrite a body a later round already stored.
  const svc = makeService(async (id, name) => {
    if (id === 'AAAAAAAAAAA') await realSleep(50);
    return okData(name);
  });
  const slow = svc.getStreams('AAAAAAAAAAA');
  const fast = await svc.getStreams('BBBBBBBBBBB');
  const late = await slow;
  assert.ok(late.roundSeq < fast.roundSeq, 'the earlier-started round keeps the lower sequence');
});

test('failure-cache refusals do not spend a session-replacement retry', async () => {
  // Background replacement throttled, so the refusal entry
  // stands for the repeat; foreground replacements land.
  const { refreshes, session } = countedThrottledBackgroundSession();
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') {
      return refused();
    }
    return gone('no');
  }, { session, failureCacheMs: 10_000, longFailureCacheMs: 10_000 });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const fetchesAfterFirst = called.length;
  const refreshesAfterFirst = { ...refreshes };
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.equal(called.length, fetchesAfterFirst, 'repeat served from the failure cache');
  assert.deepEqual(refreshes, refreshesAfterFirst, 'no session replacement for a cached refusal');
});

test('cache-only and known-only rounds resolve no session', async () => {
  // Session resolution is lazy: a round answered wholly
  // from the fetch-result cache, wholly from the failure
  // cache, or with its fallback candidates read known-only
  // spends no provider get() at all. Each first round
  // resolves once, shared by its routes; the repeat must
  // not move the count.
  const countedGetSession = () => {
    let gets = 0;
    const base = sessionStub();
    return {
      gets: () => gets,
      session: {
        get: async () => {
          gets++;
          return base.get();
        },
        refresh: (old, options) => base.refresh(old, options),
      },
    };
  };

  const completeCount = countedGetSession();
  const complete = recordingService(async (id, name) => okData(name), {
    session: completeCount.session,
  });
  await complete.svc.getStreams('ABCDEFGHIJK');
  assert.equal(completeCount.gets(), 1, 'the fetching round resolved once');
  const completeRepeat = await complete.svc.getStreams('ABCDEFGHIJK');
  assert.equal(completeRepeat.cached, true, 'the repeat is a complete cache hit');
  assert.deepEqual(complete.called, ['VISIONOS', 'ANDROID_VR'],
    'the repeat spent no upstream fetch');
  assert.equal(completeCount.gets(), 1,
    'a complete cache hit resolves no session');

  const failureCount = countedGetSession();
  const failure = recordingService(async () => gone(), {
    session: failureCount.session,
  });
  await rejectsCode(() => failure.svc.getStreams('ABCDEFGHIJK'), 404);
  assert.equal(failureCount.gets(), 1, 'the fetching round resolved once');
  await assert.rejects(
    () => failure.svc.getStreams('ABCDEFGHIJK'),
    { code: 404, cached: true },
    'the repeat replays the failure cache'
  );
  assert.deepEqual(failure.called, ['VISIONOS', 'ANDROID_VR', 'IOS'],
    'the repeat spent no upstream fetch');
  assert.equal(failureCount.gets(), 1,
    'a failure replay resolves no session');

  // VISIONOS is age-restricted and ANDROID_VR answers
  // video-only, so the merged set is missing audio and both
  // completion candidates (IOS, then the producer) are read
  // known-only under the restriction: no known answer
  // stands for either, so neither sends. The repeat's main
  // routes are the failure replay and cache hit pinned
  // above; the known-only attempts are its only other route
  // attempts, and they must not resolve a session either.
  const knownOnlyCount = countedGetSession();
  const knownOnly = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return ageRestricted();
    if (name === 'ANDROID_VR') return videoOnlyData(name);
    return okData(name);
  }, { session: knownOnlyCount.session });
  const first = await knownOnly.svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [248]);
  assert.deepEqual(first.payload.streams.audio, [],
    'the known-only candidates sent nothing to fill the group');
  assert.equal(knownOnlyCount.gets(), 1, 'the fetching round resolved once');
  const repeat = await knownOnly.svc.getStreams('ABCDEFGHIJK');
  assert.equal(repeat.cached, true, 'the repeat is answered from known answers');
  assert.deepEqual(knownOnly.called, ['VISIONOS', 'ANDROID_VR'],
    'the repeat spent no upstream fetch');
  assert.equal(knownOnlyCount.gets(), 1,
    'known-only attempts resolve no session');
});

test('failures completed before a disconnect are still failure-cached', async () => {
  const { svc, called: names } = recordingService(async (id, name, session, { signal }) => {
    if (name === 'IOS') {
      // Hang until the client disconnects.
      await hangOnAbort(signal);
    }
    if (name === 'VISIONOS') return refused();
    return okData(name);
  }, {
    // Background replacement throttled: the abort still asks
    // for it, but nothing lands to delete the recorded entry
    // this test is about.
    session: throttledBackgroundSession(),
    failureCacheMs: 10_000,
    longFailureCacheMs: 10_000,
  });
  const controller = new AbortController();
  const pending = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  await waitFor(() => names.length >= 3, 'IOS fetch to start');
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const afterAbort = names.length;
  // VISIONOS's refusal was recorded despite the disconnect, so the
  // repeat spends no VISIONOS fetch (ANDROID_VR answers from cache; IOS is
  // attempted again because its own fetch never completed).
  const controller2 = new AbortController();
  const again = svc.getStreams('ABCDEFGHIJK', { signal: controller2.signal });
  await waitFor(() => names.length > afterAbort, 'repeat round to start');
  assert.deepEqual(names.slice(afterAbort), ['IOS'], 'only IOS is re-fetched');
  controller2.abort();
  await assert.rejects(again, { name: 'AbortError' });
});

test('session-replacement retry bypasses the failure cache its first attempt wrote', async () => {
  // With the harness failure-cache windows, both main
  // routes refuse on the first session, which failure-caches
  // both failures immediately. The retry on the fresh session must
  // fetch upstream again, not re-read those entries.
  const fetches = [];
  const svc = makeService(async (id, name, session) => {
    fetches.push(`${name}@${session?.visitorId}`);
    if (session?.visitorId !== 'v2') {
      return refused();
    }
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.deepEqual(
    fetches.sort(),
    ['ANDROID_VR@v1', 'ANDROID_VR@v2', 'VISIONOS@v1', 'VISIONOS@v2'],
    'each main route fetched once per session, never served its own failure-cache entry'
  );
});

test('a retry success deletes the failure entry, not just shadows it', async () => {
  // Short response-cache TTL so the success entry lapses
  // quickly, inside the failure window. If the failure
  // entry survived the retry success, the repeat after the
  // response entry lapses would replay the refusal.
  let refusing = true;
  const { svc, called } = recordingService(
    async (id, name, session) => {
      if (refusing && session?.visitorId === 'v1') {
        return refused();
      }
      return okData(name);
    },
    { cache: makeCache(30) }
  );
  const first = await svc.getStreams('ABCDEFGHIJK'); // refused on v1, rescued on v2
  assert.equal(first.payload.streams.video[0].itag, 137);
  refusing = false;
  await realSleep(60); // response entries lapse; a surviving failure entry would not
  const before = called.length;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(second.payload.streams.video[0].itag, 137);
  assert.ok(called.length > before, 'repeat fetched upstream instead of replaying the deleted failure');
  assert.equal(second.cached, false);
});

test('partial refusal: a landed background replacement deletes the failure entry', async () => {
  let visionosOk = false;
  const { refreshes, session } = countedSession();
  const { svc, called: fetches } = recordingService(
    async (id, name) => {
      if (name === 'VISIONOS' && !visionosOk) {
        return refused();
      }
      return okData(name);
    },
    { session }
  );
  const first = await svc.getStreams('ABCDEFGHIJK'); // IOS + ANDROID_VR answer, VISIONOS refused
  assert.equal(first.payload.streams.video[0].itag, 137);
  // The background replacement lands asynchronously; once it
  // has, VISIONOS must be re-fetched on the next request
  // despite the 15s failure window.
  await waitFor(() => refreshes.background === 1, 'the background replacement to land');
  await flush(); // the deletion lands with it
  visionosOk = true;
  fetches.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, ['VISIONOS'], 'only the refused client is re-fetched');
  assert.equal(second.cached, false);
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137, 248]);
});

test('partial refusal: a replacement landed before finalization still deletes the failure entry', async () => {
  // The real session provider: another round's replacement
  // lands while this round is still fetching, so by the time
  // the round finalizes and asks for background replacement
  // the refused session is already gone from the pool. The
  // recorded replacement must answer that ask -- no homepage
  // fetch, no throttle -- and delete the exact failure entry,
  // exactly as joining the landing would have; otherwise the
  // entry's survival would depend on which side of
  // finalization the landing fell.
  let homepageFetches = 0;
  const session = makeProvider(
    async () => ({ visitorId: `s${++homepageFetches}` }),
    { poolSize: 1 }
  );
  let visionosOk = false;
  let replacedMidRound = false;
  const { svc, called: fetches } = recordingService(
    async (id, name, usedSession) => {
      if (name === 'VISIONOS' && !visionosOk) {
        if (!replacedMidRound) {
          replacedMidRound = true;
          await session.refresh(usedSession); // the other round's landing
        }
        return refused();
      }
      return okData(name);
    },
    { session }
  );
  const first = await svc.getStreams('ABCDEFGHIJK'); // IOS + ANDROID_VR answer, VISIONOS refused
  assert.equal(first.payload.streams.video[0].itag, 137);
  await flush(); // the background ask settles and deletes
  assert.equal(homepageFetches, 2, 'the background ask fetched no homepage');
  visionosOk = true;
  fetches.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, ['VISIONOS'], 'only the refused client is re-fetched');
  assert.equal(second.cached, false);
  assert.equal(homepageFetches, 2, 'no homepage fetch for the re-fetch either');
});

test('partial refusal: a throttled background replacement deletes nothing', async () => {
  // Throttled: the same session back.
  const { refreshes, session } = countedSession(() => null);
  const { svc, called: fetches } = recordingService(
    visionosRefusedOthersOk,
    { session }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => refreshes.background === 1, 'the throttled background replacement to be asked');
  await flush(); // its (non-)landing settles
  fetches.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, [], 'failure entry stands until its window lapses');
  assert.equal(second.cached, true);
});

test('partial refusal: a background replacement answering null deletes nothing', async () => {
  // The real provider answers null when the refused
  // session was already replaced and its replacement has
  // been evicted from the replacement history: no landing
  // is known for this refusal, so the failure entry
  // stands for its window, as with a throttled ask.
  const { refreshes, session } = countedEvictedBackgroundSession();
  const { svc, called: fetches } = recordingService(
    visionosRefusedOthersOk,
    { session }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => refreshes.background === 1, 'the evicted background replacement to be asked');
  await flush(); // its null answer settles
  fetches.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, [], 'failure entry stands until its window lapses');
  assert.equal(second.cached, true);
});

test('partial refusal: another round\'s landing deletes only its own failure entry', async () => {
  // Round A records a VISIONOS refusal on v1 and its
  // background replacement lands nowhere. Round B, another
  // video on the same session, records the same refusal
  // and its background replacement lands v2. The landing
  // deletes B's exact entry; A's entry stands for its
  // window -- no registry of refusals by session is kept
  // to invalidate across rounds, and the failure window
  // is the bound on re-asking A.
  let backgroundAsks = 0;
  const session = sessionStub({
    refreshVisitorId: (old, options) =>
      options?.background && ++backgroundAsks === 1 ? null : 'v2',
  });
  const { svc, called: fetches } = recordingService(
    visionosRefusedOthersOk,
    { session }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => backgroundAsks === 1, 'round A background ask');
  await flush();
  await svc.getStreams('LMNOPQRSTUV');
  await waitFor(() => backgroundAsks === 2, 'round B background ask');
  await flush(); // the landing deletes B's entry
  fetches.length = 0;
  const repeatA = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, [], 'round A entry stands despite the landing');
  assert.equal(repeatA.cached, true);
  fetches.length = 0;
  await svc.getStreams('LMNOPQRSTUV');
  assert.deepEqual(fetches, ['VISIONOS'], 'round B entry was deleted by its landing');
});

test('partial refusal: a background replacement chain that throws is logged, not fatal', async () => {
  // Nobody awaits the background chain, so a throw in it
  // must surface only as a log line: the failure entry
  // stands and the next request answers normally, instead
  // of an unhandled rejection ending the process.
  const session = sessionStub({
    refreshVisitorId: (old, options) => {
      if (options?.background) throw new Error('background replacement failed');
      return 'v2';
    },
  });
  const { svc, called: fetches } = recordingService(
    visionosRefusedOthersOk,
    { session }
  );
  const realError = console.error;
  const logged = [];
  console.error = (e) => logged.push(e);
  try {
    const first = await svc.getStreams('ABCDEFGHIJK');
    assert.equal(first.payload.streams.video[0].itag, 137);
    await waitFor(() => logged.length === 1, 'the background throw to be logged');
  } finally {
    console.error = realError;
  }
  assert.equal(logged[0].message, 'background replacement failed');
  fetches.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, [], 'failure entry stands until its window lapses');
  assert.equal(second.cached, true);
});

test('background replacement groups refusals by generation, not visitor id', async () => {
  // The real provider, one slot, every homepage fetch
  // minting the same visitor id at a new generation. A
  // background replacement before the round stamps the
  // slot's throttle. In the round, VISIONOS is refused
  // with HTTP 429 on the standing generation and is not
  // retried, so its entry keeps that generation;
  // ANDROID_VR's refusal is retried after a foreground
  // replacement minting the same visitor id at the next
  // generation and refuses again there; the standing 429
  // stops IOS and the producer. Background replacement
  // then asks per generation: the 429 generation's
  // recorded replacement is the refused generation
  // itself, but a 429 entry is never deleted by a landing,
  // and the refused generation's own ask is throttled, so
  // every entry stands. Grouping by visitor id instead
  // would ask only for the first generation and delete the
  // refused generation's entry on its landing, though
  // nothing replaced it.
  let homepageFetches = 0;
  const session = makeProvider(
    async () => {
      homepageFetches++;
      return { visitorId: 'same' };
    },
    { poolSize: 1 }
  );
  const initial = await session.get();
  await session.refresh(initial, { background: true }); // stamps the throttle
  let visionosOk = false;
  const { svc, called: fetches } = recordingService(
    async (id, name) => {
      if (name === 'VISIONOS') {
        if (!visionosOk) {
          throw httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 });
        }
        return okData(name);
      }
      return refused();
    },
    { session, retryDelaysMs: [0] }
  );
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  await flush(); // the background asks settle and delete
  assert.equal(homepageFetches, 3, 'no background homepage fetch was spent');
  visionosOk = true;
  fetches.length = 0;
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.deepEqual(
    fetches,
    [],
    'the 429 entry and the refused generation\'s entry all stand'
  );
});

test('fetch-result cache TTL is capped at the stated URL lifetime', async () => {
  const { svc, called } = recordingService(async (id, name) => okData(name, '1')); // URLs live 1s
  await svc.getStreams('ABCDEFGHIJK');
  const afterFirst = called.length;
  const repeat = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.length, afterFirst, 'inside the URL lifetime the cache serves');
  assert.equal(repeat.cached, true);
  assert.ok(repeat.bodyCacheUntilAt - nowMs() <= 1_000, 'body deadline is capped by the stated expiry');
  // Past the stated expiry (but far inside the 60s cache TTL) the
  // sources are re-fetched instead of replaying expired URLs.
  await withDateOffset(2_000, async () => {
    const third = await svc.getStreams('ABCDEFGHIJK');
    assert.ok(called.length > afterFirst, 'expired-URL entries are not served');
    assert.equal(third.cached, false);
  });
});

test('bodyCacheUntilAt is the earliest source bound, aged from fetch time', async () => {
  // A fetch-result cache longer than both stated
  // lifetimes, so the URL expiry is the binding bound here.
  const svc = makeService(
    async (id, name) => {
      return okData(name, name === 'ANDROID_VR' ? '100' : '10000');
    },
    { cache: makeCache(200_000) }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(first.bodyCacheUntilAt - nowMs() <= 100_000 && first.bodyCacheUntilAt - nowMs() > 90_000);
  assert.equal(first.payload.expiresInSeconds, 100, 'payload expiry is the minimum across sources');
  // Five seconds later (clock-shifted), the cached sources report
  // the very same absolute deadline: it ages with the URLs and
  // does not restart when a body is assembled from cache.
  await withDateOffset(5_000, async () => {
    const second = await svc.getStreams('ABCDEFGHIJK');
    assert.equal(second.cached, true);
    assert.equal(
      second.bodyCacheUntilAt,
      first.bodyCacheUntilAt,
      'absolute deadline is identical five seconds later, not re-anchored'
    );
  });
});

test('bodyCacheUntilAt is the earliest failure bound when plain and long windows mix', async () => {
  // VISIONOS 404s (plain window), ANDROID_VR answers whole,
  // and IOS, replacing VISIONOS, answers age-restricted
  // (long window): the body deadline is the plain bound
  // exactly, not the later long bound. On a frozen clock
  // both failures land at the same moment, so the bounds
  // differ only by their windows.
  await withFixedNow(1_000_000, async () => {
    const svc = makeService(async (id, name) => {
      if (name === 'VISIONOS') return gone();
      if (name === 'IOS') {
        return ageRestricted();
      }
      return okData(name);
    }, { failureCacheMs: 1_000, longFailureCacheMs: 10_000 });
    const result = await svc.getStreams('ABCDEFGHIJK');
    assert.equal(
      result.bodyCacheUntilAt,
      nowMs() + 1_000,
      'the earliest (plain) bound, not the long one'
    );
  });
});

test('a gone round bounds the body by the producer 404 plain window', async () => {
  // Both main routes 404 and IOS answers video-only, so the
  // producer runs for completion and 404s too. The adaptive
  // 404s take the long window; the producer is not adaptive,
  // so its 404 keeps the plain window and bounds the body.
  await withFixedNow(1_000_000, async () => {
    const svc = makeService(async (id, name) =>
      name === 'IOS' ? videoOnlyData(name) : gone(),
    { failureCacheMs: 250, longFailureCacheMs: 10_000 });
    const result = await svc.getStreams('ABCDEFGHIJK');
    assert.equal(result.bodyCacheUntilAt, nowMs() + 250);
  });
});

test('a gone round bounds the body by a non-404 adaptive failure plain window', async () => {
  // Round 1: both main routes 404 beside an IOS success.
  // Round 2 replays the main 404s (gone, so their long
  // window runs from round 1) while IOS fails fresh with a
  // plain 502 and the producer answers whole. The
  // gone long window covers adaptive 404s only: the IOS
  // failure keeps the plain window from its own failure
  // moment and bounds the body, well past the main routes'
  // plain window from round 1. On a frozen clock, as the
  // two tests above: round 2 is set past the main routes'
  // plain window and the IOS success cache outright, so
  // the bound is the fresh plain window exactly, with no
  // real-time margin for load to eat.
  await withFixedNow(1_000_000, async (setNow) => {
    let iosRefuses = false;
    const svc = makeService(async (id, name) => {
      if (name === 'IOS') return iosRefuses ? { playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason: 'x' } } : okData(name);
      if (name === 'IOS_PRODUCER') return okData(name);
      return gone();
    }, { failureCacheMs: 250, longFailureCacheMs: 10_000, cache: makeCache(300) });
    await svc.getStreams('ABCDEFGHIJK');
    setNow(1_000_400);
    iosRefuses = true;
    const result = await svc.getStreams('ABCDEFGHIJK');
    assert.equal(
      result.bodyCacheUntilAt,
      nowMs() + 250,
      'body bounded by the fresh failure plain window exactly'
    );
  });
});

test('unknown playability status is a plain 502, reason as stated', async () => {
  const reason = 'x'.repeat(2_000);
  const svc = makeService(async () => ({
    playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason },
  }));
  await rejectsCodeMessage(() => svc.getStreams('ABCDEFGHIJK'), 502, reason);
  // No stated reason: the status itself names the failure,
  // however long it is.
  const status = 'S'.repeat(200);
  const svc2 = makeService(async () => ({ playabilityStatus: { status } }));
  await rejectsCodeMessage(() => svc2.getStreams('ABCDEFGHIJK'), 502, `playability: ${status}`);
});

test('an OK answer for a different video is a failed fetch; format count has no cap', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') {
      const data = okData(name);
      data.videoDetails.videoId = 'ZZZZZZZZZZZ'; // not the requested video
      return data;
    }
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS'], 'IOS takes the mismatched source\u2019s place');
  assert.equal(payload.id, 'ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);

  // Identity before content: a non-OK answer naming a
  // different video is a different-video failure, not that
  // video's restriction driving this video's outcome.
  const restrictedWrong = makeService(async (id, name) => {
    if (name === 'VISIONOS' || name === 'ANDROID_VR') {
      return {
        ...refused('Sign in to confirm your age'),
        videoDetails: { videoId: 'ZZZZZZZZZZZ' },
      };
    }
    return okData(name);
  });
  const rescued = await restrictedWrong.getStreams('ABCDEFGHIJK');
  assert.equal(rescued.payload.id, 'ABCDEFGHIJK', 'IOS rescues a mismatched restriction');

  // An empty stated id names no video: missing, not a mismatch.
  const emptyId = makeService(async (id, name) => {
    const data = okData(name);
    data.videoDetails.videoId = '';
    return data;
  });
  assert.equal((await emptyId.getStreams('ABCDEFGHIJK')).payload.id, 'ABCDEFGHIJK');

  // Every source mismatched: a 502, never a payload for the wrong video.
  const allWrong = makeService(async (id, name) => {
    const data = okData(name);
    data.videoDetails.videoId = 'ZZZZZZZZZZZ';
    return data;
  });
  await rejectsCodeMessageIncludes(() => allWrong.getStreams('ABCDEFGHIJK'), 502, 'different video');

  // A source stating more than 2000 formats is merged as
  // stated: there is no format-count cap (the response byte
  // cap bounds a source), and nothing is truncated.
  const many = makeService(async (id, name) => {
    if (name === 'VISIONOS') {
      return okAnswer(Array.from({ length: 2_001 }, (_, i) => ({
        itag: i,
        mimeType: 'video/mp4',
        url: `https://x.example.com/${i}`,
        height: 1080,
      })));
    }
    return okData(name);
  });
  const merged = await many.getStreams('ABCDEFGHIJK');
  assert.equal(merged.payload.streams.video.length, 2_001, 'every stated format is merged');
  assert.ok(merged.payload.streams.video.some((v) => v.itag === 2_000));
});

test('a missing or malformed expiresInSeconds is a failed fetch; with a large stated lifetime succeeds', async () => {
  // One source stating no lifetime fails that route; IOS
  // replaces it and the payload carries the valid lifetime.
  const { svc: oneMissing, called } = recordingService(async (id, name) => {
    const data = okData(name);
    if (name === 'VISIONOS') delete data.streamingData.expiresInSeconds;
    return data;
  });
  const merged = await oneMissing.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS'], 'IOS takes the invalid-lifetime source\u2019s place');
  assert.equal(merged.payload.expiresInSeconds, 3_600);

  // Every source invalid -- missing, a malformed type, or an
  // overflowing numeric string -- is a 502, never a payload
  // with a null lifetime.
  for (const stated of [undefined, 'soon', {}, '1e999']) {
    const { svc, called: routes } = recordingService(async (id, name) => {
      const data = okData(name);
      if (stated === undefined) delete data.streamingData.expiresInSeconds;
      else data.streamingData.expiresInSeconds = stated;
      return data;
    });
    await rejectsCodeMessageIncludes(
      () => svc.getStreams('ABCDEFGHIJK'),
      502, 'invalid stream lifetime', `stated lifetime ${JSON.stringify(stated)} must fail the fetch`);
    assert.deepEqual(
      routes.sort(),
      ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS'],
      'each route failed on the lifetime, fallbacks included'
    );
  }
  // Both faults at once -- no usable streams and an
  // invalid lifetime -- surface as the streams fault:
  // that judgment stands first.
  const bothBad = makeService(async () => okAnswer([], 'soon'));
  await rejectsCodeMessage(
    () => bothBad.getStreams('ABCDEFGHIJK'), 502, 'upstream returned no usable streams');
  // An OK answer with no streamingData at all is the same
  // no-usable-streams failure, not a throw.
  const noStreamingData = makeService(async () => ({
    playabilityStatus: { status: 'OK' },
  }));
  await rejectsCodeMessage(
    () => noStreamingData.getStreams('ABCDEFGHIJK'), 502, 'upstream returned no usable streams');
  // A large stated lifetime is valid as stated.
  const longLived = makeService(async (id, name) =>
    okData(name, '999999')
  );
  assert.equal((await longLived.getStreams('ABCDEFGHIJK')).payload.expiresInSeconds, 999_999);
});

test('a gone round extends a failure-cache hit to the long window', async () => {
  let vrGone = false;
  const { svc, called } = recordingService(
    async (id, name) => {
      if (name === 'VISIONOS') return gone();
      if (vrGone && name !== 'VISIONOS') {
        // ANDROID_VR and IOS both 404 fresh in round 2: with the
        // main routes gone, IOS is tried once and confirms it.
        return gone();
      }
      return okData(name);
    },
    // A fetch-result cache shorter than the failure window, so ANDROID_VR's
    // round-1 success has lapsed by round 2 and ANDROID_VR is fetched fresh.
    { failureCacheMs: 1_000, longFailureCacheMs: 5_000, cache: makeCache(300) }
  );
  // Round 1: VISIONOS 404s (1s window), ANDROID_VR+IOS answer.
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.filter((n) => n === 'VISIONOS').length, 1);
  await realSleep(400);
  // Round 2: VISIONOS is a failure-cache 404, ANDROID_VR and IOS
  // now 404 fresh: the video is gone. Every adaptive 404 takes
  // the long window from its own failure moment, replayed or
  // fresh: the window follows the result.
  vrGone = true;
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 404);
  assert.equal(called.filter((n) => n === 'VISIONOS').length, 1, 'round 2 spent no VISIONOS fetch');
  await realSleep(800); // past the original 1s window, inside the fresh routes' long window
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 404);
  assert.equal(called.filter((n) => n === 'VISIONOS').length, 1, 'the hit took the long window and was not re-fetched');
});

test('a replayed gone-window 404 keeps its window through a non-gone round', async () => {
  // ANDROID_VR 404s first; 1600ms later VISIONOS and IOS 404
  // fresh beside its replay, so the gone round puts every
  // adaptive 404 on the long window from its own failure
  // moment: ANDROID_VR's entry lapses 3000ms after its
  // failure, VISIONOS's 4600ms after the round start. At
  // 3200ms ANDROID_VR answers fresh beside the replayed
  // VISIONOS/IOS 404s -- not a gone round, and the replay
  // must not restate those entries on the plain window
  // (expiry 3600ms). At 3800ms they still replay. The
  // windows are scaled so each staging sleep keeps a
  // 400ms margin inside the window it must land in.
  let phase = 0;
  const { svc, called } = recordingService(
    async (id, name) => {
      if (phase === 0) return name === 'ANDROID_VR' ? gone() : okData(name);
      if (phase === 1) return gone();
      return name === 'ANDROID_VR' ? okData(name) : gone();
    },
    { failureCacheMs: 2_000, longFailureCacheMs: 3_000, cache: makeCache(300) }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await realSleep(1600);
  phase = 1;
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 404);
  const visionosCalls = () => called.filter((n) => n === 'VISIONOS').length;
  assert.equal(visionosCalls(), 2);
  await realSleep(1600);
  phase = 2;
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(visionosCalls(), 2, 'the non-gone round replayed the 404');
  await realSleep(600);
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(
    visionosCalls(),
    2,
    'the replayed entry kept the long window and was not re-fetched'
  );
});

test('a gone round does not resurrect a hit entry deleted while live', async () => {
  // Round 1: VISIONOS 404, ANDROID_VR answers, IOS refuses.
  // The refusal earns a background session replacement, held
  // at the gate. Round 2: VISIONOS is a failure-cache 404,
  // ANDROID_VR 404s fresh, IOS is a failure-cache refusal —
  // the main routes are gone. The held replacement lands
  // during round 2 and deletes the IOS entry while it is
  // still inside its window. The deletion must not be undone
  // by the round-end pass, or IOS stays
  // failure-cached instead of being re-asked.
  let vrGone = false;
  let iosOk = false;
  const { promise: producerGate, resolve: releaseProducer } = Promise.withResolvers();
  const { promise: replacementGate, resolve: releaseReplacement } = Promise.withResolvers();
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      await replacementGate;
      return sessionOf('v2');
    },
  };
  const { svc, called: calls } = recordingService(
    async (id, name) => {
      if (name === 'VISIONOS') return gone();
      if (name === 'ANDROID_VR') return vrGone ? gone() : okData(name);
      if (name === 'IOS') return iosOk ? okData(name) : refused();
      await producerGate; // IOS_PRODUCER, round 2 only
      return gone();
    },
    // A fetch-result cache shorter than the failure window, so
    // ANDROID_VR's round-1 success has lapsed by round 2. Its
    // span also bounds the partial body deadline.
    { session, failureCacheMs: 10_000, longFailureCacheMs: 10_000, cache: makeCache(300) }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await realSleep(400); // ANDROID_VR's cached success lapses
  vrGone = true;
  calls.length = 0;
  const round2 = svc.getStreams('ABCDEFGHIJK');
  // The producer starting proves the IOS hit already happened.
  await waitFor(() => calls.includes('IOS_PRODUCER'), 'the producer fetch to start');
  releaseReplacement();
  await realSleep(250); // the background replacement deletes the IOS entry
  releaseProducer();
  await rejectsCode(round2, 403, 'the IOS refusal surfaces');
  // Round 3: the main routes replay their 404s, but IOS is
  // fetched fresh — its entry was deleted, not resurrected.
  iosOk = true;
  calls.length = 0;
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.deepEqual(calls, ['IOS'], 'only IOS is re-fetched');
});

test('a gone round does not extend a standing entry for a client not attempted', async () => {
  // Round 1: VISIONOS and IOS 404, ANDROID_VR answers, so
  // both 404s take the plain failure window. By round 2 that
  // window has lapsed but nothing has swept the IOS entry.
  // Both main routes 404 fresh and the caller disconnects
  // before IOS is attempted: the round must not resurrect
  // the expired IOS entry into the gone window.
  let vrGone = false;
  let iosOk = false;
  const { promise: mainRoutesGate, resolve: releaseMainRoutes } = Promise.withResolvers();
  const { svc, called: calls } = recordingService(
    async (id, name) => {
      if (vrGone && name !== 'IOS') await mainRoutesGate; // round-2 main routes
      if (name === 'ANDROID_VR') return vrGone ? gone() : okData(name);
      if (name === 'IOS') return iosOk ? okData(name) : gone();
      return gone();
    },
    // A fetch-result cache shorter than the failure window, so
    // ANDROID_VR's round-1 success has lapsed by round 2.
    { failureCacheMs: 300, longFailureCacheMs: 10_000, cache: makeCache(100) }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await realSleep(400); // the failure window lapses; IOS is never swept
  vrGone = true;
  calls.length = 0;
  const controller = new AbortController();
  const round2 = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  await waitFor(() => calls.length >= 2, 'the round-2 main routes to start');
  controller.abort(); // disconnect before IOS is attempted
  releaseMainRoutes();
  await assert.rejects(round2, { name: 'AbortError' });
  assert.deepEqual(calls.sort(), ['ANDROID_VR', 'VISIONOS'], 'IOS was not attempted');
  // Round 3 (after the aborted round's tombstone): the
  // main routes replay their long-window 404s, but IOS is fetched
  // fresh — its expired entry was not resurrected.
  iosOk = true;
  calls.length = 0;
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.deepEqual(calls, ['IOS'], 'only IOS is re-fetched');
});

test('a swept 404 hit entry is re-created on the gone long window', async () => {
  await withFixedNow(1_000_000, async (setNow) => {
    // Round 1: VISIONOS and IOS 404 beside a live ANDROID_VR, so
    // both take the plain failure window. Round 2 starts inside
    // that window (VISIONOS is a hit) but ANDROID_VR's fresh 404
    // lands after it, and its failure insert sweeps the expired
    // VISIONOS and IOS entries before IOS is attempted fresh.
    // The gone window follows the round's result, not the
    // sweep: the replayed VISIONOS 404 is restated on the long
    // window from its failure moment, so the repeat replays
    // every route and spends no fetch.
    let vrGone = false;
    const { promise: vrGate, resolve: releaseVr } = Promise.withResolvers();
    const { svc, called: calls } = recordingService(
      async (id, name) => {
        if (name === 'ANDROID_VR' && vrGone) {
          await vrGate; // round-2 ANDROID_VR, held past the window
          return gone();
        }
        if (name === 'ANDROID_VR') return okData(name);
        return gone();
      },
      // Failure window 4800ms; the fetch-result cache lapses
      // sooner, so ANDROID_VR is fetched fresh in round 2.
      { failureCacheMs: 4800, longFailureCacheMs: 20_000, cache: makeCache(2400) }
    );
    await svc.getStreams('ABCDEFGHIJK');
    setNow(1_002_800); // inside the failure window, past the cached success
    vrGone = true;
    calls.length = 0;
    const round2 = svc.getStreams('ABCDEFGHIJK');
    await waitFor(() => calls.includes('ANDROID_VR'), 'the round-2 ANDROID_VR fetch to start');
    setNow(1_005_600); // past the 4800ms failure window
    releaseVr(); // its failure insert sweeps the expired hit entries
    await rejectsCode(round2, 404);
    assert.deepEqual(calls, ['ANDROID_VR', 'IOS'], 'VISIONOS replayed, IOS re-fetched after the sweep');
    calls.length = 0;
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 404);
    assert.deepEqual(calls, [], 'the swept entry was restated; every route replays');
  });
});

test('on gone grounds the long window covers only the 404 adaptive routes; a restricted answer keeps it', async () => {
  // Both main routes 404. What IOS answers decides its own
  // window: a refusal or a 502 keeps the plain failure window
  // and is re-asked once it lapses, while the main routes
  // replay inside the long window. A restricted IOS
  // answer keeps the long window as restrictions do.
  for (const [label, iosAnswer, code, repeatCalls] of [
    ['refusal', () => refused(), 403, ['IOS', 'IOS_PRODUCER']],
    [
      'unknown status',
      () => ({ playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason: 'new wall' } }),
      502,
      ['IOS', 'IOS_PRODUCER'],
    ],
    [
      'age restriction',
      () => (ageRestricted()),
      403,
      [],
    ],
  ]) {
    const { svc, called: calls } = recordingService(
      async (id, name) => {
        if (name === 'IOS') return iosAnswer();
        return gone();
      },
      {
        // Background replacement throttled, so a refusal entry
        // stands until its own window lapses.
        session: throttledBackgroundSession(),
        failureCacheMs: 250,
        longFailureCacheMs: 10_000,
      }
    );
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), code, label);
    await realSleep(350); // past the plain window, inside the long one
    calls.length = 0;
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), code, label);
    assert.deepEqual(calls, repeatCalls, `${label}: only the plain-window routes are re-asked`);
  }
});

test('failure entries keep completion order in the LRU', async () => {
  // Round A records ANDROID_VR, VISIONOS and IOS failures in
  // completion order, once each as they complete. If round
  // end recorded them again in route order, the next video's
  // entry would evict VISIONOS instead of the oldest,
  // ANDROID_VR.
  const { svc, called: calls } = recordingService(
    async (id, name) => {
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS') {
          await realSleep(500); // completes after ANDROID_VR
          return refused();
        }
        if (name === 'ANDROID_VR') return gone();
        if (name === 'IOS') return refused();
        return okData(name); // IOS_PRODUCER
      }
      if (name === 'VISIONOS') return refused();
      return okData(name);
    },
    {
      session: sessionStub({ refreshVisitorId: () => null }),
      failureCacheMaxEntries: 3,
    }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await svc.getStreams('LMNOPQRSTUV'); // one more entry: evicts the oldest
  calls.length = 0;
  await svc.getStreams('ABCDEFGHIJK');
  // VISIONOS replays (its hit touches it newest), ANDROID_VR
  // is re-fetched, and that insert evicts IOS before its own
  // attempt. Had round end churned the order, the
  // evicted entry would have been VISIONOS instead.
  assert.deepEqual(calls, ['ANDROID_VR', 'IOS'], 'ANDROID_VR was evicted first; VISIONOS replayed');
});

test('failure-cache hits touch LRU order; a gone round puts them on the long window', async () => {
  // VISIONOS/IOS hit entries are touched newest by the gone
  // round, so the next video's entry evicts the unrelated
  // entry between them instead. As adaptive 404s in a gone
  // round they take the long window from their failure
  // moment, so they outlast the plain window.
  let vrGone = false;
  const calls = [];
  const svc = makeService(
    async (id, name) => {
      calls.push(`${id}:${name}`);
      if (id === 'ABCDEFGHIJK') {
        if (name === 'ANDROID_VR') return vrGone ? gone() : okData(name);
        return gone();
      }
      if (name === 'VISIONOS') return refused();
      return okData(name);
    },
    {
      session: sessionStub({ refreshVisitorId: () => null }),
      failureCacheMs: 1200,
      longFailureCacheMs: 10_000,
      failureCacheMaxEntries: 4,
      cache: makeCache(400),
    }
  );
  await svc.getStreams('ABCDEFGHIJK'); // VISIONOS + IOS 404 entries
  await svc.getStreams('LMNOPQRSTUV'); // an unrelated refusal entry between
  await realSleep(600); // cached success lapses; failure entries stand
  vrGone = true;
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 404);
  await svc.getStreams('MNOPQRSTUVW'); // one more entry: evicts the oldest
  calls.length = 0;
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), { code: 404, cached: true });
  assert.deepEqual(calls, [], 'the touched hit entries survived eviction and replay');
  await realSleep(1000); // past their original plain window
  calls.length = 0;
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 404);
  assert.deepEqual(calls, [], 'the gone round put the hits on the long window');
});

test('error priority: refusal, HTTP refusal, then 404 only when every route 404s', async () => {
  const httpRefusal = (status) => () => {
    throw httpError(502, `upstream HTTP ${status}`, { upstreamStatusCode: status });
  };
  const boom = () => {
    throw httpError(502, 'boom');
  };
  // Session refresh hands the same session back, so no retry loop
  // muddies which round's errors surface.
  const session = sessionStub({ refreshVisitorId: () => null });
  const run = (byClient) =>
    makeService(
      async (id, name) => byClient[name](),
      { session }
    ).getStreams('ABCDEFGHIJK');

  // LOGIN_REQUIRED anywhere beats every other failure.
  await rejectsCode(() => run({ VISIONOS: gone, ANDROID_VR: httpRefusal(403), IOS: gone, IOS_PRODUCER: refused }), 403);
  // Otherwise an HTTP-level refusal beats a 404 and a plain
  // 502 -- the plain 502 first in route order, so only the
  // HTTP-refusal priority, not the order, surfaces it.
  await rejectsCodeMessage(
    () => run({ VISIONOS: boom, ANDROID_VR: gone, IOS: httpRefusal(429), IOS_PRODUCER: gone }),
    502, 'upstream HTTP 429');
  // The same for an HTTP-level 403 beside a plain 502.
  await rejectsCodeMessage(
    () => run({ VISIONOS: boom, ANDROID_VR: gone, IOS: httpRefusal(403), IOS_PRODUCER: gone }),
    502, 'upstream HTTP 403');
  // A 404/502 mix is a 502 whichever route said what: the
  // first route's answer does not decide it.
  await rejectsCodeMessage(
    () => run({ VISIONOS: boom, ANDROID_VR: gone, IOS: gone, IOS_PRODUCER: gone }), 502, 'boom');
  await rejectsCodeMessage(
    () => run({ VISIONOS: gone, ANDROID_VR: boom, IOS: boom, IOS_PRODUCER: boom }), 502, 'boom');
  // A no-status failure beside 404s is not gone: it surfaces
  // over the 404s, while losing to a plain 502 record.
  const noStatus = () => {
    throw httpError(502, 'upstream timeout', { sessionResolutionTimeout: true });
  };
  await rejectsCodeMessage(
    () => run({ VISIONOS: noStatus, ANDROID_VR: gone, IOS: gone, IOS_PRODUCER: gone }),
    502, 'upstream timeout');
  await rejectsCodeMessage(
    () => run({ VISIONOS: noStatus, ANDROID_VR: boom, IOS: gone, IOS_PRODUCER: gone }),
    502, 'boom');
  // Age before region across routes, as within one answer:
  // a region 404 first in route order must not hide the age
  // restriction IOS confirmed.
  const region = () => ({
    playabilityStatus: { status: 'UNPLAYABLE', reason: 'not available in your country' },
  });
  await rejectsCodeMessage(
    () => run({ VISIONOS: region, ANDROID_VR: gone, IOS: ageRestricted, IOS_PRODUCER: gone }),
    403, 'age');
  // Every attempted route 404: the gone answer.
  await rejectsCode(() => run({ VISIONOS: gone, ANDROID_VR: gone, IOS: gone, IOS_PRODUCER: gone }), 404);
  // Both main routes refused, but refresh hands the same
  // generation back: the retry loop stops there instead of
  // re-asking the refused routes on the session that just
  // refused them. Each route is fetched exactly once.
  const { svc: sameSessionSvc, called: sameSessionCalls } = recordingService(
    async () => refused(),
    { session }
  );
  await rejectsCode(() => sameSessionSvc.getStreams('ABCDEFGHIJK'), 403);
  assert.deepEqual(
    sameSessionCalls,
    ['VISIONOS', 'ANDROID_VR', 'IOS', 'IOS_PRODUCER'],
    'a same-generation refresh ends the retry loop without re-fetching'
  );
});

test('partial and complete-beside-failure results carry a bounded body-cache window', async () => {
  const svc = makeService(async (id, name) => {
    if (name === 'ANDROID_VR') return refused();
    return okData(name);
  }, { session: sessionStub({ refreshVisitorId: () => null }) });
  const partial = await svc.getStreams('ABCDEFGHIJK');
  // A partial set beside a fresh refusal whose background
  // replacement may delete its failure entry is not
  // body-cached: holding it would answer past the landing.
  assert.equal(partial.bodyCacheUntilAt, null);

  const whole = makeService(async (id, name) => okData(name));
  const complete = await whole.getStreams('ABCDEFGHIJK');
  assert.ok(complete.bodyCacheUntilAt > nowMs(), 'complete set carries a body deadline');

  // A complete set beside a failed route is bounded by that
  // failure window all the same.
  const completeSvc = makeService(
    visionosRefusedOthersOk,
    { session: sessionStub({ refreshVisitorId: () => null }) }
  );
  const completeBesideFailure = await completeSvc.getStreams('ABCDEFGHIJK');
  assert.ok(
    completeBesideFailure.bodyCacheUntilAt - nowMs() > 0 &&
      completeBesideFailure.bodyCacheUntilAt - nowMs() <= testConfig.failureCacheMs
  );

  const retrySvc = makeService(async (id, name, session) => {
    if (name === 'VISIONOS') {
      return session?.visitorId === 'v1' ? refused() : okData(name);
    }
    if (name === 'ANDROID_VR') return gone();
    return okData(name);
  });
  const retried = await retrySvc.getStreams('ABCDEFGHIJK');
  assert.ok(retried.bodyCacheUntilAt > nowMs());
});

test('a source stating non-positive expiresInSeconds is a failed fetch', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return okData(name, '0'); // URLs already dead
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS'], 'IOS takes the expired source\u2019s place');
  assert.equal(payload.expiresInSeconds, 3600);
  // The failure is failure-cached and the success response-cached:
  // a repeat spends no upstream fetch.
  const after = called.length;
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.length, after);

  // Every source expired (negative values included): 502, the
  // IOS_PRODUCER is tried, and repeats replay the failure cache.
  const { svc: allExpired, called: fetches } = recordingService(async (id, name) => okData(name, '-10'));
  await rejectsCode(() => allExpired.getStreams('ABCDEFGHIJK'), 502);
  const afterFail = fetches.length;
  assert.equal(afterFail, 4, 'all four clients were tried once each');
  await assert.rejects(() => allExpired.getStreams('ABCDEFGHIJK'), { code: 502, cached: true });
  assert.equal(fetches.length, afterFail, 'repeat served from the failure cache');
});

test('partial set with no failed source still gets only a short body-cache window', async () => {
  // Both main routes answer video-only: no failure at all, but the
  // set is partial and must not be body-cached for the sources'
  // full remaining lifetime.
  const svc = makeService(async (id, name) => videoOnlyData(name), {
    failureCacheMs: 1200,
  });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(
    result.bodyCacheUntilAt - nowMs() > 0 && result.bodyCacheUntilAt - nowMs() <= 1200,
    `partial deadline is the short span, not the sources' lifetime: ${result.bodyCacheUntilAt - nowMs()}`
  );
});

test('the failure cache evicts oldest past its cap', async () => {
  // Failure entries: 334 gone videos record three entries each
  // (both main routes and IOS), past the 1,000-entry cap, so the
  // oldest video's main routes are evicted and re-fetched on its
  // repeat while a recent video still replays from the cache.
  const idOf = (n) => `V${String(n).padStart(10, '0')}`;
  const called = [];
  const svc = makeService(async (id, name) => {
    called.push(`${id}:${name}`);
    return gone();
  });
  for (let n = 0; n < 334; n++) {
    await rejectsCode(() => svc.getStreams(idOf(n)), 404);
  }
  called.length = 0;
  await assert.rejects(() => svc.getStreams(idOf(333)), { code: 404, cached: true });
  assert.deepEqual(called, [], 'the newest failures still replay');
  await rejectsCode(() => svc.getStreams(idOf(0)), 404);
  assert.ok(
    called.includes(`${idOf(0)}:VISIONOS`),
    'the oldest failure entry was evicted and re-fetched'
  );

});

test('the failure cache is counted-size-budgeted: an oversized entry is dropped, overflow evicts oldest', async () => {
  // The replacement is throttled (same session back), so
  // nothing deletes failure entries early: the budget alone
  // decides what stays. Reasons are never truncated to fit.
  const session = sessionStub({ refreshVisitorId: () => null });
  // One reason past the whole 8MiB budget is not stored at
  // all, so it cannot flush every other entry either: the
  // repeat spends a fresh VISIONOS fetch.
  const { svc: huge, called } = recordingService(
    async (id, name) => {
      if (name === 'VISIONOS') return refused('x'.repeat(9 * 1024 * 1024));
      return okData(name);
    },
    { session }
  );
  await huge.getStreams('ABCDEFGHIJK');
  const repeat = await huge.getStreams('ABCDEFGHIJK');
  assert.equal(called.filter((n) => n === 'VISIONOS').length, 2, 'the oversized failure entry was not stored');
  assert.equal(repeat.cached, false);

  // Entries that each fit evict oldest-first once their total
  // crosses the budget: three ~3MiB reasons leave the newest
  // replaying and the oldest re-fetched.
  const counts = new Map();
  const cumulative = makeService(
    async (id, name) => {
      counts.set(`${id}:${name}`, (counts.get(`${id}:${name}`) ?? 0) + 1);
      if (name === 'VISIONOS') return refused(id + 'x'.repeat(3 * 1024 * 1024));
      return okData(name);
    },
    { session }
  );
  for (const id of ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC']) {
    await cumulative.getStreams(id);
  }
  await cumulative.getStreams('CCCCCCCCCCC');
  assert.equal(counts.get('CCCCCCCCCCC:VISIONOS'), 1, 'the newest failure still replays');
  await cumulative.getStreams('AAAAAAAAAAA');
  assert.equal(counts.get('AAAAAAAAAAA:VISIONOS'), 2, 'the oldest failure was evicted');
});

test('an over-budget failure entry leaves the standing entry for its key', async () => {
  // The retry's huge refusal is not stored, but it must not
  // delete the first attempt's stored entry either: the repeat
  // replays that entry instead of spending a third fetch.
  const { svc, called } = recordingService(async (id, name, session) => {
    if (name === 'VISIONOS') {
      return refused(session.visitorId === 'v1' ? 'bot' : 'x'.repeat(9 * 1024 * 1024));
    }
    return session.visitorId === 'v1' ? refused() : okData(name);
  });
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.filter((n) => n === 'VISIONOS').length, 2, 'first attempt plus the session-replacement retry');
  const repeat = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.filter((n) => n === 'VISIONOS').length, 2, 'the standing failure entry still replays');
  assert.equal(repeat.cached, true);
});

test('an internal error is not failure-cached: the repeat tries again', async () => {
  // A session-provider failure carries no outward status. It
  // surfaces as itself, and recording it would replay an
  // internal fault for the whole failure window instead of
  // letting the next request recover.
  let getCalls = 0;
  let down = true;
  const session = {
    get: async () => {
      getCalls++;
      if (down) throw new Error('session store down');
      return sessionOf('v1');
    },
    refresh: async () => sessionOf('v2'),
  };
  const svc = makeService(
    async (id, name) => okData(name),
    { session }
  );
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.message === 'session store down' && e.code === undefined
  );
  const afterFirst = getCalls;
  down = false;
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(getCalls > afterFirst, 'the repeat resolved a session afresh');
  assert.equal(payload.streams.video[0].itag, 137, 'and recovered at once');
});

test('an upstream connection failure is recorded for the failure window', async () => {
  // A fetch that never reached upstream (the player
  // client's request-failed 502) is a failed route fetch
  // like any other: recorded per route, so a repeat inside
  // the window spends no further connection attempts on a
  // dead egress. Which failures never reached upstream is
  // not distinguished -- proxy, TLS and reset errors state
  // no uniform shape to judge by -- and recovery is picked
  // up by other videos at once and this one at the window.
  const { svc, called } = recordingService(async () => {
    throw httpError(502, 'upstream request failed');
  });
  await rejectsCodeMessage(
    () => svc.getStreams('ABCDEFGHIJK'), 502, 'upstream request failed');
  assert.deepEqual(
    called.sort(),
    ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS'],
    'each route once'
  );
  called.length = 0;
  await rejectsCodeMessage(
    () => svc.getStreams('ABCDEFGHIJK'), 502, 'upstream request failed');
  assert.deepEqual(called, [], 'the repeat replays every route, spending nothing');
});

test('a complete set beside a failed source is body-cached only for the failure window', async () => {
  // Whole VISIONOS beside an ANDROID_VR 404 is complete, but
  // the 404 is believed only for its failure window: holding
  // the body for the sources' full span would suppress the
  // re-ask long past the moment the failure itself lapses.
  const vrGone = makeService(
    async (id, name) => {
      return name === 'ANDROID_VR' ? gone() : okData(name);
    },
    { failureCacheMs: 1200 }
  );
  const a = await vrGone.getStreams('ABCDEFGHIJK');
  assert.ok(
    a.bodyCacheUntilAt - nowMs() > 0 && a.bodyCacheUntilAt - nowMs() <= 1200,
    `complete body bounded by the failure window: ${a.bodyCacheUntilAt - nowMs()}`
  );

  // Same beside a refusal: IOS whole replaces a refused
  // VISIONOS, ANDROID_VR whole — complete, same bound.
  const vosRefused = makeService(visionosRefusedOthersOk, {
    failureCacheMs: 1200,
    session: sessionStub({ refreshVisitorId: () => null }),
  });
  const b = await vosRefused.getStreams('ABCDEFGHIJK');
  assert.ok(
    b.bodyCacheUntilAt - nowMs() > 0 && b.bodyCacheUntilAt - nowMs() <= 1200,
    `complete body bounded by the refusal window: ${b.bodyCacheUntilAt - nowMs()}`
  );

  // A failure with no record beside live sources has no
  // window to bound by: no body cache at all, so the next
  // request re-asks at once instead of holding a partial
  // set for the sources' full span.
  const vosError = makeService(
    async (id, name) => {
      if (name === 'VISIONOS') throw new Error('internal boom');
      return okData(name);
    },
    { failureCacheMs: 1200 }
  );
  const c = await vosError.getStreams('ABCDEFGHIJK');
  assert.equal(c.bodyCacheUntilAt, null, 'record-less failure: no body cache');
});

test('failure entries leave on eviction, sweep and success deletion', async () => {
  const calls = [];
  const visionosRefuses = async (id, name) => {
    calls.push(`${id}:${name}`);
    if (name === 'VISIONOS') return refused();
    return okData(name);
  };

  // Eviction: two newer videos' entries push the first out,
  // so its repeat re-fetches VISIONOS while the second replays.
  const evicting = makeService(visionosRefuses, {
    session: throttledBackgroundSession(),
    failureCacheMaxEntries: 2,
  });
  await evicting.getStreams('ABCDEFGHIJK');
  await evicting.getStreams('LMNOPQRSTUV');
  await evicting.getStreams('MNOPQRSTUVW');
  calls.length = 0;
  await evicting.getStreams('LMNOPQRSTUV');
  assert.ok(!calls.includes('LMNOPQRSTUV:VISIONOS'), 'standing entry replays');
  await evicting.getStreams('ABCDEFGHIJK');
  assert.ok(calls.includes('ABCDEFGHIJK:VISIONOS'), 'evicted entry is re-fetched');

  // Sweep: an expired entry is swept at the next insert,
  // before bounds evict -- proved by what survives. The
  // oldest entry is a live restriction (long window), the
  // next a refusal that lapses, and the budget holds two
  // entries: inserting a third sweeps the lapsed one, so
  // the live oldest entry is not evicted to make room.
  // (The restriction charges 410 counted units -- key, its
  // message and its kind -- and each refusal 279: key and
  // message. The budget holds the restriction plus one
  // refusal.)
  const sweeping = makeService(
    async (id, name) => {
      calls.push(`${id}:${name}`);
      if (name !== 'VISIONOS') return okData(name);
      if (id === 'LMNOPQRSTUV') {
        return ageRestricted();
      }
      return refused();
    },
    {
      session: throttledBackgroundSession(),
      failureCacheMs: 200,
      longFailureCacheMs: 10_000,
      failureCacheMaxCharge: 689,
    }
  );
  await sweeping.getStreams('LMNOPQRSTUV'); // live oldest entry
  await sweeping.getStreams('MNOPQRSTUVW'); // lapses after 200ms
  await realSleep(250);
  await sweeping.getStreams('QRSTUVWXYZA'); // insert sweeps the lapsed entry
  calls.length = 0;
  await sweeping.getStreams('LMNOPQRSTUV');
  assert.ok(
    !calls.includes('LMNOPQRSTUV:VISIONOS'),
    'the sweep freed the room; the live oldest entry stands'
  );

  // Success deletion: a cached VISIONOS success beside the
  // standing failure entry deletes that entry on the repeat.
  // The success is short-lived: once it lapses, VISIONOS is
  // asked afresh instead of replaying the failure entry,
  // whose own window (the 15s default) still stands.
  const cache = makeCache(60_000);
  const succeeding = makeService(visionosRefuses, {
    session: throttledBackgroundSession(),
    cache,
  });
  await succeeding.getStreams('ABCDEFGHIJK');
  cache.set('visionos:ABCDEFGHIJK', okData('VISIONOS'), {
    ttlMs: 200,
    storedAt: nowMs(),
  });
  const after = await succeeding.getStreams('ABCDEFGHIJK');
  assert.ok(after.bodyCacheUntilAt > nowMs(), 'nothing failed on the repeat');
  await realSleep(250); // the cached success lapses
  calls.length = 0;
  await succeeding.getStreams('ABCDEFGHIJK');
  assert.ok(
    calls.includes('ABCDEFGHIJK:VISIONOS'),
    'the failure entry was deleted, not just shadowed: VISIONOS re-fetched'
  );
});

test('a restricted failure entry charges its restriction kind', async () => {
  // The VISIONOS entry retains its message and its kind,
  // both 'age': key (20) plus the array, message and kind
  // nodes (128 each, plus 3 per string) charges 410 counted
  // units, as in the sweep case above. A budget of 409
  // therefore does not store it and the repeat re-fetches;
  // charged without the kind it would fit (279) and replay.
  const { svc, called } = recordingService(
    async (id, name) => {
      if (name === 'VISIONOS') {
        return ageRestricted();
      }
      return okData(name);
    },
    { failureCacheMaxCharge: 409 }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(
    called.filter((name) => name === 'VISIONOS').length,
    2,
    'the restricted entry over the budget is re-fetched, not replayed'
  );
});

test('an over-budget 404 does not slide the standing entries', async () => {
  // ANDROID_VR's reason is so long its failure entry is over the
  // whole budget and never stored, so it is re-fetched every
  // round. Steady traffic must not slide the stored
  // VISIONOS/IOS entries' gone window forever.
  const { svc, called } = recordingService(
    async (id, name) => (name === 'ANDROID_VR' ? gone('x'.repeat(5000)) : gone()),
    { failureCacheMs: 200, longFailureCacheMs: 2000, failureCacheMaxCharge: 1000 }
  );
  await rejectsCode(svc.getStreams('ABCDEFGHIJK'), 404);
  await realSleep(600);
  await rejectsCode(svc.getStreams('ABCDEFGHIJK'), 404);
  await realSleep(600);
  await rejectsCode(svc.getStreams('ABCDEFGHIJK'), 404);
  // Past the original long window from the first round: the
  // stored sides must be re-fetched, not slid forward.
  await realSleep(1200);
  await rejectsCode(svc.getStreams('ABCDEFGHIJK'), 404);
  assert.equal(called.filter((n) => n === 'ANDROID_VR').length, 4, 'over-budget side re-fetched every round');
  assert.equal(called.filter((n) => n === 'VISIONOS').length, 2, 'stored side not slid past its window');
});

test('a failure expired by round end is not recorded again over live entries', async () => {
  await withFixedNow(1_000_000, async (setNow) => {
    // Video X's VISIONOS failure is recorded at once, then
    // evicted by video Y's four failure entries while X's round
    // is still running. By X's round end its failure window has
    // lapsed: round end must not record it again and evict a
    // live Y entry.
    const counts = {};
    const { promise: vrGate, resolve: releaseVr } = Promise.withResolvers();
    const session = sessionStub({ refreshVisitorId: () => null });
    const svc = makeService(
      async (id, name) => {
        const key = `${id}:${name}`;
        counts[key] = (counts[key] || 0) + 1;
        if (id === 'LMNOPQRSTUV') return refused(); // Y: every route refuses
        if (name === 'VISIONOS') return refused(); // X
        if (name === 'ANDROID_VR') await vrGate; // held to 4000ms below
        return okData(name);
      },
      { session, failureCacheMs: 3400, longFailureCacheMs: 3400, failureCacheMaxEntries: 4 }
    );
    const roundX = svc.getStreams('ABCDEFGHIJK');
    setNow(1_001_600); // Y records inside X's failure window (3400ms)
    await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
    const countYFetches = () => Object.entries(counts)
      .filter(([key]) => key.startsWith('LMNOPQRSTUV:'))
      .reduce((sum, [, n]) => sum + n, 0);
    const before = countYFetches();
    setNow(1_004_000); // X's failure window (3400ms) has lapsed
    releaseVr();
    await roundX;
    await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
    assert.equal(countYFetches(), before,
      'Y answers from its live failure entries; none was evicted by the expired record');
  });
});

test('a local-resource failure is not recorded and spends no additional fetch', async () => {
  const { svc, called: calls } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') {
      throw httpError(502, 'upstream response too large', { localResourceFailure: true });
    }
    return okData(name);
  });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.payload.streams.video[0].itag, 248, 'ANDROID_VR alone answers');
  assert.deepEqual(calls.sort(), ['ANDROID_VR', 'VISIONOS'], 'no IOS replacement fetch');
  assert.ok(
    first.bodyCacheUntilAt - nowMs() > 0 &&
      first.bodyCacheUntilAt - nowMs() <= testConfig.failureCacheMs,
    'the body is bounded by the plain window, so a repeat spends no fallback fetch'
  );
  calls.length = 0;
  await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(calls, ['VISIONOS'], 'the route is re-fetched, not replayed');

  // Both main routes fail, one locally: no retry, IOS or
  // producer fetch is spent on top of the local failure.
  const { svc: both, called: bothCalls } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') {
      throw httpError(502, 'upstream response too large', { localResourceFailure: true });
    }
    return refused();
  });
  await rejectsCode(() => both.getStreams('ABCDEFGHIJK'), 403);
  assert.deepEqual(bothCalls.sort(), ['ANDROID_VR', 'VISIONOS']);

  // IOS itself fails locally beside a missing group: the
  // producer complement is not spent either.
  const { svc: complement, called: complementCalls } = recordingService(async (id, name) => {
    if (name === 'IOS') {
      throw httpError(502, 'upstream response too large', { localResourceFailure: true });
    }
    return videoOnlyData(name);
  });
  const partial = await complement.getStreams('ABCDEFGHIJK');
  assert.ok(partial.payload.streams.video.length > 0);
  assert.ok(!complementCalls.includes('IOS_PRODUCER'), 'no producer after a local failure');
});

test('a retry ending in a local-resource failure does not leave the old refusal standing', async () => {
  // Both main routes refuse on v1; the session replacement
  // lands and the retry fails locally, recording nothing.
  // The landed replacement ends the refused session's
  // failure window, so the next round fetches the main
  // routes again instead of replaying the v1 refusal while
  // only the fallbacks go upstream.
  let retrying = true;
  const { svc, called } = recordingService(async (id, name, session) => {
    if (session?.visitorId === 'v1') return refused();
    if (retrying) {
      throw httpError(502, 'upstream response too large', { localResourceFailure: true });
    }
    return okData(name);
  });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 502);
  retrying = false;
  called.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(second.payload.streams.video[0].itag, 137);
  assert.ok(
    called.includes('VISIONOS') && called.includes('ANDROID_VR'),
    `main routes fetched again, not replayed: ${called}`
  );
});

test('the body deadline follows the round outcome, not the standing failure entry', async () => {
  // The refusal entry is over the whole failure-cache budget
  // and never stored; the same round result must carry the
  // same body deadline as when the entry stands.
  const svc = makeService(visionosRefusedOthersOk, {
    failureCacheMs: 1200,
    failureCacheMaxCharge: 1,
    session: sessionStub({ refreshVisitorId: () => null }),
  });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(
    result.bodyCacheUntilAt !== null &&
      result.bodyCacheUntilAt - nowMs() > 0 &&
      result.bodyCacheUntilAt - nowMs() <= 1200,
    `body deadline is the failure window: ${result.bodyCacheUntilAt - nowMs()}`
  );
});

test('a session-resolution timeout is not failure-cached: after landing, the repeat goes upstream', async () => {
  // Real player client + real service: the session gate stays
  // shut past every route's deadline, so no player request is
  // spent and the round surfaces the 502 timeout itself.
  // Recording it would replay that 502 for the failure window
  // after the session lands, with no upstream fetch.
  let upstream = 0;
  const fetchPlayer = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 100,
    maxInFlightDecodedBytes: testConfig.maxInFlightDecodedBytes,
    maxHeaderSizeBytes: testConfig.maxHeaderSizeBytes,
    requestImpl: (options, cb) => {
      upstream++;
      const req = new EventEmitter();
      req.destroy = (e) => req.emit('error', e);
      req.end = () => {
        cb(stubHttpRes(200, JSON.stringify(okData('VISIONOS'))));
      };
      return req;
    },
  });
  const { promise: sessionGate, resolve: landSession } =
    Promise.withResolvers();
  const svc = makeRawService(fetchPlayer, {
    session: {
      get: () => sessionGate,
      refresh: async (old) => old,
    },
    failureCacheMs: 10_000,
    longFailureCacheMs: 10_000,
  });
  const signal = new AbortController().signal;
  await rejectsCodeMessage(() => svc.getStreams('ABCDEFGHIJK', { signal }), 502, 'upstream timeout');
  assert.equal(upstream, 0, 'no player request was spent');
  landSession(sessionOf('v1'));
  const result = await svc.getStreams('ABCDEFGHIJK', { signal });
  assert.equal(upstream, 2, 'the repeat fetched both main routes upstream');
  assert.equal(result.cached, false);
  assert.ok(result.payload.streams.video.length > 0);
});

test('a partial set re-fetches only its non-whole sources past its bound', async () => {
  // No failure at all: VISIONOS answers video-only and
  // ANDROID_VR whole, so the set is partial. Kept in the
  // fetch-result cache to the fetch TTL, the video-only
  // source would reproduce the same partial set at every
  // body bound; dropped at assembly, every re-ask the body
  // cache does not absorb would re-fetch it at once. It is
  // kept only to the partial bound instead: a re-ask inside
  // the bound fetches nothing, and past it only VISIONOS
  // re-fetches, the whole ANDROID_VR answer standing as a
  // fetch-cache hit. A complete set re-fetches nothing.
  const { svc, called: fetches } = recordingService(
    async (id, name) => (name === 'ANDROID_VR' ? okData(name) : videoOnlyData(name)),
    { failureCacheMs: 200, longFailureCacheMs: 200 }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(first.payload.streams.video.length > 0 && first.payload.streams.audio.length > 0);
  fetches.length = 0;
  await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, [], 'inside the bound, the non-whole source is a fetch-cache hit');
  await realSleep(250);
  await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, ['VISIONOS'], 'past the bound, only the non-whole source is re-fetched');

  const whole = recordingService(async (id, name) => okData(name));
  await whole.svc.getStreams('ABCDEFGHIJK');
  whole.called.length = 0;
  await whole.svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(whole.called, [], 'a complete set re-fetches nothing');
});
