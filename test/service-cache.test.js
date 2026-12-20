'use strict';
// Service tests: failure cache, abort handling, completeness and
// the partial/body-cache windows.

const test = require('node:test');
const assert = require('node:assert/strict');

const { httpError } = require('../src/errors');
const { sleep, waitFor, withDateOffset } = require('../test-helpers/common');
const {
  okData,
  videoOnlyData,
  okBothData,
  refused,
  gone,
  sessionStub,
  sessionOf,
  makeService,
  makeCache,
} = require('../test-helpers/service');

test('failure-cache hits do not re-arm the refusal cooldown', async () => {
  let fetches = 0;
  // The background replacement is throttled (same session
  // back), so the total-failure round's entries stand for the
  // repeat to replay; the foreground retry replacement lands.
  const session = sessionStub({
    refreshVisitorId: (old, options) => (options?.background ? null : 'v2'),
  });
  const svc = makeService(async (id, client, session) => {
    fetches++;
    if (id === 'ABCDEFGHIJK') return refused();
    if (session?.visitorId === 'v1') return refused();
    return okData(client.context.clientName);
  }, { session, refusalCooldownMs: 200, failureCacheMs: 10_000, longFailureCacheMs: 10_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const afterFirst = fetches;
  await sleep(120);
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  assert.equal(fetches, afterFirst, 'second answer came from the failure cache');
  await sleep(120); // past the original cooldown, inside a re-armed one
  const { payload } = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(payload.streams.video[0].itag, 137, 'retry loop still runs for a new video');
});

test('complete requires each of the track source and ANDROID_VR to carry both groups', async () => {
  const audioOnly = () => ({
    playabilityStatus: { status: 'OK' },
    videoDetails: { title: 'T', lengthSeconds: '60' },
    streamingData: {
      expiresInSeconds: 3600,
      adaptiveFormats: [
        {
        itag: 251, mimeType: 'audio/webm; codecs="opus"', url: 'https://x.example.com/a', bitrate: 140_000, audioSampleRate: '48000',
        audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: true },
      },
      ],
    },
  });
  // Both sources whole: complete, fresh or cached.
  const whole = makeService(async (id, client) => okBothData(client.context.clientName));
  const beforeFirst = Date.now();
  const first = await whole.getStreams('ABCDEFGHIJK');
  const afterFirst = Date.now();
  assert.equal(first.complete, true);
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
  assert.equal(second.complete, true, 'a complete set from cached sources is still complete');
  assert.ok(second.bodyCacheUntilAt <= first.bodyCacheUntilAt, 'the deadline does not restart');
  assert.ok(second.roundSeq > first.roundSeq, 'each round carries its own sequence');

  // Video-only sources: both payload groups are not filled.
  const videoOnly = makeService(async (id, client) => videoOnlyData(client.context.clientName));
  assert.equal((await videoOnly.getStreams('ABCDEFGHIJK')).complete, false);

  // A video-only track source merged with a whole ANDROID_VR fills both
  // payload groups, but the set is partial and must not count as
  // complete (it must never be body-cached as the full set).
  const partialTrack = makeService(async (id, client) => {
    const name = client.context.clientName;
    return name === 'ANDROID_VR' ? okBothData(name) : videoOnlyData(name);
  });
  const partial = await partialTrack.getStreams('ABCDEFGHIJK');
  assert.ok(partial.payload.streams.video.length > 0 && partial.payload.streams.audio.length > 0);
  assert.equal(partial.complete, false, 'video-only track source is not complete');

  // Symmetrically, an audio-only ANDROID_VR next to a whole track source.
  const partialVr = makeService(async (id, client) => {
    const name = client.context.clientName;
    return name === 'ANDROID_VR' ? audioOnly() : okBothData(name);
  });
  assert.equal((await partialVr.getStreams('ABCDEFGHIJK')).complete, false);

  // VISIONOS down, IOS whole, ANDROID_VR whole: complete via the fallback.
  const viaIos = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return refused();
    return okBothData(name);
  });
  assert.equal((await viaIos.getStreams('ABCDEFGHIJK')).complete, true);
});

test('roundSeq is taken at round start, so a late-landing older round looks older', async () => {
  // The body cache stores only a strictly newer sequence: if
  // the sequence were taken at payload build, the slow older
  // round below would carry the higher sequence and could
  // overwrite a body a later round already stored.
  const svc = makeService(async (id, client) => {
    if (id === 'AAAAAAAAAAA') await sleep(50);
    return okBothData(client.context.clientName);
  });
  const slow = svc.getStreams('AAAAAAAAAAA');
  const fast = await svc.getStreams('BBBBBBBBBBB');
  const late = await slow;
  assert.ok(late.roundSeq < fast.roundSeq, 'the earlier-started round keeps the lower sequence');
});

test('failure-cache refusals do not spend a session-replacement retry', async () => {
  let refreshes = 0;
  let fetches = 0;
  // Background replacement throttled, so the refusal entry
  // stands for the repeat; foreground replacements land.
  const session = sessionStub({
    onRefresh: () => refreshes++,
    refreshVisitorId: (old, options) => (options?.background ? null : 'v2'),
  });
  const svc = makeService(async (id, client) => {
    fetches++;
    if (client.context.clientName === 'VISIONOS') {
      return refused();
    }
    return gone('no');
  }, { session, failureCacheMs: 10_000, longFailureCacheMs: 10_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'));
  const fetchesAfterFirst = fetches;
  const refreshesAfterFirst = refreshes;
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'));
  assert.equal(fetches, fetchesAfterFirst, 'repeat served from the failure cache');
  assert.equal(refreshes, refreshesAfterFirst, 'no session replacement for a cached refusal');
});

test('failures completed before a disconnect are still failure-cached', async () => {
  let fetches = 0;
  const names = [];
  const svc = makeService(async (id, client, session, { signal }) => {
    fetches++;
    const name = client.context.clientName;
    names.push(name);
    if (name === 'IOS') {
      // Hang until the client disconnects.
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' })), { once: true });
      });
    }
    if (name === 'VISIONOS') return refused();
    return okData(name);
  }, {
    // Background replacement throttled: the abort still asks
    // for it, but nothing lands to delete the recorded entry
    // this test is about.
    session: sessionStub({
      refreshVisitorId: (old, options) => (options?.background ? null : 'v2'),
    }),
    failureCacheMs: 10_000,
    longFailureCacheMs: 10_000,
  });
  const controller = new AbortController();
  const pending = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  await waitFor(() => fetches >= 3, 'IOS fetch to start');
  controller.abort();
  await assert.rejects(pending, (e) => e.name === 'AbortError');
  const fetchesAfterAbort = fetches;
  // VISIONOS's refusal was recorded despite the disconnect, so the
  // repeat spends no VISIONOS fetch (ANDROID_VR answers from cache; IOS is
  // attempted again because its own fetch never completed).
  const controller2 = new AbortController();
  const again = svc.getStreams('ABCDEFGHIJK', { signal: controller2.signal });
  await waitFor(() => fetches > fetchesAfterAbort, 'repeat round to start');
  assert.deepEqual(names.slice(fetchesAfterAbort), ['IOS'], 'only IOS is re-fetched');
  controller2.abort();
  await assert.rejects(again, (e) => e.name === 'AbortError');
});

test('session-replacement retry bypasses the failure cache its first attempt wrote', async () => {
  // Production failure-cache windows (harness defaults): both
  // main routes refuse on the first session, which failure-caches
  // both failures immediately. The retry on the fresh session must
  // fetch upstream again, not re-read those entries.
  const fetches = [];
  const svc = makeService(async (id, client, session) => {
    fetches.push(`${client.context.clientName}@${session?.visitorId}`);
    if (session?.visitorId !== 'v2') {
      return refused();
    }
    return okData(client.context.clientName);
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
  // Short response-cache TTL so the success entry lapses quickly;
  // the failure window is the production 15s. If the failure
  // entry survived the retry success, the repeat after the
  // response entry lapses would replay the refusal for 15s.
  let refusing = true;
  let fetches = 0;
  const svc = makeService(
    async (id, client, session) => {
      fetches++;
      if (refusing && session?.visitorId === 'v1') {
        return refused();
      }
      return okData(client.context.clientName);
    },
    { cache: makeCache(30) }
  );
  const first = await svc.getStreams('ABCDEFGHIJK'); // refused on v1, rescued on v2
  assert.equal(first.payload.streams.video[0].itag, 137);
  refusing = false;
  await sleep(60); // response entries lapse; a surviving failure entry would not
  const before = fetches;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(second.payload.streams.video[0].itag, 137);
  assert.ok(fetches > before, 'repeat fetched upstream instead of replaying the deleted failure');
  assert.equal(second.cached, false);
});

test('partial refusal: a landed background replacement deletes the failure entry', async () => {
  let visionosOk = false;
  let replacementLanded = false;
  const fetches = [];
  const session = sessionStub({ onRefresh: () => { replacementLanded = true; } });
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      fetches.push(name);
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
  await waitFor(() => replacementLanded, 'the background replacement to land');
  await new Promise((r) => setImmediate(r)); // the deletion lands with it
  visionosOk = true;
  fetches.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, ['VISIONOS'], 'only the refused client is re-fetched');
  assert.equal(second.cached, false);
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137, 248]);
});

test('partial refusal: a throttled background replacement deletes nothing', async () => {
  const fetches = [];
  let refreshAsked = false;
  // Throttled: the same session back.
  const session = sessionStub({
    onRefresh: () => { refreshAsked = true; },
    refreshVisitorId: () => null,
  });
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      fetches.push(name);
      if (name === 'VISIONOS') return refused();
      return okData(name);
    },
    { session }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => refreshAsked, 'the throttled background replacement to be asked');
  await new Promise((r) => setImmediate(r)); // its (non-)landing settles
  fetches.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, [], 'failure entry stands until its window lapses');
  assert.equal(second.cached, true);
});

test('fetch-result cache TTL is capped at the stated URL lifetime', async () => {
  let fetches = 0;
  const svc = makeService(async (id, client) => {
    fetches++;
    return okBothData(client.context.clientName, 1); // URLs live 1s
  });
  await svc.getStreams('ABCDEFGHIJK');
  const afterFirst = fetches;
  const repeat = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(fetches, afterFirst, 'inside the URL lifetime the cache serves');
  assert.equal(repeat.cached, true);
  assert.ok(repeat.bodyCacheUntilAt - Date.now() <= 1_000, 'body deadline is capped by the stated expiry');
  // Past the stated expiry (but far inside the 60s cache TTL) the
  // sources are re-fetched instead of replaying expired URLs.
  await withDateOffset(2_000, async () => {
    const third = await svc.getStreams('ABCDEFGHIJK');
    assert.ok(fetches > afterFirst, 'expired-URL entries are not served');
    assert.equal(third.cached, false);
  });
});

test('bodyCacheUntilAt is the earliest source bound, aged from fetch time', async () => {
  // A fetch-result cache longer than both stated
  // lifetimes, so the URL expiry is the binding bound here.
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      return okBothData(name, name === 'ANDROID_VR' ? 100 : 10_000);
    },
    { cache: makeCache(200_000) }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(first.bodyCacheUntilAt - Date.now() <= 100_000 && first.bodyCacheUntilAt - Date.now() > 90_000);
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

test('unknown playability status is a plain 502, reason as stated', async () => {
  const reason = 'x'.repeat(2_000);
  const svc = makeService(async () => ({
    playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason },
  }));
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message === reason
  );
  // No stated reason: the status itself names the failure,
  // however long it is.
  const status = 'S'.repeat(200);
  const svc2 = makeService(async () => ({ playabilityStatus: { status } }));
  await assert.rejects(
    () => svc2.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message === `playability: ${status}`
  );
});

test('an OK answer for a different video is a failed fetch; format count has no cap', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'VISIONOS') {
      const data = okBothData(name);
      data.videoDetails.videoId = 'ZZZZZZZZZZZ'; // not the requested video
      return data;
    }
    return okBothData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(called.includes('IOS'), 'IOS takes the mismatched source\u2019s place');
  assert.equal(payload.id, 'ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);

  // Identity before content: a non-OK answer naming a
  // different video is a different-video failure, not that
  // video's restriction driving this video's outcome.
  const restrictedWrong = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS' || name === 'ANDROID_VR') {
      return {
        playabilityStatus: {
          status: 'LOGIN_REQUIRED',
          reason: 'Sign in to confirm your age',
        },
        videoDetails: { videoId: 'ZZZZZZZZZZZ' },
      };
    }
    return okBothData(name);
  });
  const rescued = await restrictedWrong.getStreams('ABCDEFGHIJK');
  assert.equal(rescued.payload.id, 'ABCDEFGHIJK', 'IOS rescues a mismatched restriction');

  // Every source mismatched: a 502, never a payload for the wrong video.
  const allWrong = makeService(async (id, client) => {
    const data = okData(client.context.clientName);
    data.videoDetails.videoId = 'ZZZZZZZZZZZ';
    return data;
  });
  await assert.rejects(
    () => allWrong.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message.includes('different video')
  );

  // A source stating more than 2000 formats is merged as
  // stated: there is no format-count cap (the response byte
  // cap bounds a source), and nothing is truncated.
  const many = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') {
      return {
        playabilityStatus: { status: 'OK' },
        videoDetails: { title: 'T', lengthSeconds: '60' },
        streamingData: {
          expiresInSeconds: 3600,
          adaptiveFormats: Array.from({ length: 2_001 }, (_, i) => ({
            itag: i,
            mimeType: 'video/mp4',
            url: `https://x.example.com/${i}`,
            height: 1080,
          })),
        },
      };
    }
    return okBothData(name);
  });
  const merged = await many.getStreams('ABCDEFGHIJK');
  assert.equal(merged.payload.streams.video.length, 2_001, 'every stated format is merged');
  assert.ok(merged.payload.streams.video.some((v) => v.itag === 2_000));
});

test('a missing or malformed expiresInSeconds is a failed fetch; with a large stated lifetime succeeds', async () => {
  // One source stating no lifetime fails that route; IOS
  // replaces it and the payload carries the valid lifetime.
  const called = [];
  const oneMissing = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    const data = okBothData(name);
    if (name === 'VISIONOS') delete data.streamingData.expiresInSeconds;
    return data;
  });
  const merged = await oneMissing.getStreams('ABCDEFGHIJK');
  assert.ok(called.includes('IOS'), 'IOS takes the invalid-lifetime source\u2019s place');
  assert.equal(merged.payload.expiresInSeconds, 3_600);
  assert.equal(merged.complete, true);

  // Every source invalid -- missing, a malformed type, or an
  // overflowing numeric string -- is a 502, never a payload
  // with a null lifetime.
  for (const stated of [undefined, 'soon', {}, '1e999']) {
    const routes = [];
    const svc = makeService(async (id, client) => {
      routes.push(client.context.clientName);
      const data = okBothData(client.context.clientName);
      if (stated === undefined) delete data.streamingData.expiresInSeconds;
      else data.streamingData.expiresInSeconds = stated;
      return data;
    });
    await assert.rejects(
      () => svc.getStreams('ABCDEFGHIJK'),
      (e) => e.code === 502 && e.message.includes('invalid stream lifetime'),
      `stated lifetime ${JSON.stringify(stated)} must fail the fetch`
    );
    assert.deepEqual(
      routes.sort(),
      ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS'],
      'each route failed on the lifetime, fallbacks included'
    );
  }
  // A large stated lifetime is valid as stated.
  const longLived = makeService(async (id, client) =>
    okBothData(client.context.clientName, 999_999)
  );
  assert.equal((await longLived.getStreams('ABCDEFGHIJK')).payload.expiresInSeconds, 999_999);
});

test('gone judgment aligns a failure-cache hit with the fresh 404 expiry', async () => {
  let visionosCalls = 0;
  let vrGone = false;
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'VISIONOS') {
        visionosCalls++;
        return gone();
      }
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
  assert.equal(visionosCalls, 1);
  await sleep(400);
  // Round 2: VISIONOS is a failure-cache 404, ANDROID_VR and IOS
  // now 404 fresh: the video is gone, and the cached entry is
  // aligned to the fresh entries' gone window instead of
  // lapsing at 400ms.
  vrGone = true;
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 404);
  assert.equal(visionosCalls, 1, 'round 2 spent no VISIONOS fetch');
  await sleep(800); // past the original 1s window, inside the gone window
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 404 && e.cached === true
  );
  assert.equal(visionosCalls, 1, 'aligned entry did not lapse into a lone re-fetch');
});

test('gone alignment does not resurrect a hit entry deleted while live', async () => {
  // Round 1: VISIONOS 404, ANDROID_VR answers, IOS refuses.
  // The refusal earns a background session replacement, held
  // at the gate. Round 2: VISIONOS is a failure-cache 404,
  // ANDROID_VR 404s fresh, IOS is a failure-cache refusal —
  // the main routes are gone, so alignment runs. The held
  // replacement lands during round 2 and deletes the IOS
  // entry while it is still inside its window. An IOS refusal
  // is outside gone alignment's 404 scope, and the deletion
  // must not be undone by the round-end pass, or IOS stays
  // failure-cached instead of being re-asked.
  let vrGone = false;
  let iosOk = false;
  let releaseProducer;
  const producerGate = new Promise((r) => (releaseProducer = r));
  let releaseReplacement;
  const replacementGate = new Promise((r) => (releaseReplacement = r));
  const calls = [];
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      await replacementGate;
      return sessionOf('v2');
    },
  };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      calls.push(name);
      if (name === 'VISIONOS') return gone();
      if (name === 'ANDROID_VR') return vrGone ? gone() : okBothData(name);
      if (name === 'IOS') return iosOk ? okBothData(name) : refused();
      await producerGate; // IOS_PRODUCER, round 2 only
      return gone();
    },
    // A fetch-result cache shorter than the failure window, so
    // ANDROID_VR's round-1 success has lapsed by round 2. Its
    // span also bounds the partial body deadline, so it is
    // wide enough that a loaded round 1 still issues a token.
    { session, failureCacheMs: 10_000, longFailureCacheMs: 10_000, cache: makeCache(300) }
  );
  const partial = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(partial.complete, false);
  await sleep(400); // ANDROID_VR's cached success lapses
  vrGone = true;
  calls.length = 0;
  const round2 = svc.getStreams('ABCDEFGHIJK');
  // The producer starting proves the IOS hit already happened.
  await waitFor(() => calls.includes('IOS_PRODUCER'), 'the producer fetch to start');
  releaseReplacement();
  await waitFor(
    () => svc.isBodyCacheCurrent(partial.bodyToken) === false,
    'the background replacement to delete the IOS entry'
  );
  releaseProducer();
  await assert.rejects(round2, (e) => e.code === 403, 'the IOS refusal surfaces');
  // Round 3: the main routes replay their 404s, but IOS is
  // fetched fresh — its entry was deleted, not resurrected.
  iosOk = true;
  calls.length = 0;
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.deepEqual(calls, ['IOS'], 'only IOS is re-fetched');
});

test('gone alignment does not extend a standing entry for a client not attempted', async () => {
  // Round 1: VISIONOS and IOS 404, ANDROID_VR answers, so
  // both 404s take the plain failure window. By round 2 that
  // window has lapsed but nothing has swept the IOS entry.
  // Both main routes 404 fresh and the caller disconnects
  // before IOS is attempted: alignment extends only the
  // main routes it judged, and must not resurrect the expired
  // IOS entry into the gone window.
  let vrGone = false;
  let iosOk = false;
  let releaseMainRoutes;
  const mainRoutesGate = new Promise((r) => (releaseMainRoutes = r));
  const calls = [];
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      calls.push(name);
      if (vrGone && name !== 'IOS') await mainRoutesGate; // round-2 main routes
      if (name === 'ANDROID_VR') return vrGone ? gone() : okBothData(name);
      if (name === 'IOS') return iosOk ? okBothData(name) : gone();
      return gone();
    },
    // A fetch-result cache shorter than the failure window, so
    // ANDROID_VR's round-1 success has lapsed by round 2.
    { failureCacheMs: 300, longFailureCacheMs: 10_000, cache: makeCache(100) }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await sleep(400); // the failure window lapses; IOS is never swept
  vrGone = true;
  calls.length = 0;
  const controller = new AbortController();
  const round2 = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  await waitFor(() => calls.length >= 2, 'the round-2 main routes to start');
  controller.abort(); // disconnect before IOS is attempted
  releaseMainRoutes();
  await assert.rejects(round2, (e) => e.name === 'AbortError');
  assert.deepEqual(calls.sort(), ['ANDROID_VR', 'VISIONOS'], 'IOS was not attempted');
  // Round 3 (after the aborted round's tombstone): the
  // main routes replay their aligned 404s, but IOS is fetched
  // fresh — its expired entry was not resurrected.
  iosOk = true;
  calls.length = 0;
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.deepEqual(calls, ['IOS'], 'only IOS is re-fetched');
});

test('gone alignment re-creates a swept 404 hit entry', async () => {
  // Round 1: VISIONOS and IOS 404 beside a live ANDROID_VR, so
  // both take the plain failure window. Round 2 starts inside
  // that window (VISIONOS is a hit) but ANDROID_VR's fresh 404
  // lands after it, and its failure insert sweeps the expired
  // VISIONOS and IOS entries before IOS is attempted fresh.
  // Alignment re-creates the swept VISIONOS hit under the
  // aligned expiry; without that, the repeat would spend a
  // lone VISIONOS fetch while the other routes replay.
  let vrGone = false;
  let releaseVr;
  const vrGate = new Promise((r) => (releaseVr = r));
  const calls = [];
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      calls.push(name);
      if (name === 'ANDROID_VR' && vrGone) {
        await vrGate; // round-2 ANDROID_VR, held past the window
        return gone();
      }
      if (name === 'ANDROID_VR') return okBothData(name);
      return gone();
    },
    // Failure window 600ms; the fetch-result cache lapses
    // sooner, so ANDROID_VR is fetched fresh in round 2.
    { failureCacheMs: 600, longFailureCacheMs: 10_000, cache: makeCache(300) }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await sleep(350); // inside the failure window, past the cached success
  vrGone = true;
  calls.length = 0;
  const round2 = svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => calls.includes('ANDROID_VR'), 'the round-2 ANDROID_VR fetch to start');
  await sleep(350); // past the 600ms failure window
  releaseVr(); // its failure insert sweeps the expired hit entries
  await assert.rejects(round2, (e) => e.code === 404);
  assert.deepEqual(calls, ['ANDROID_VR', 'IOS'], 'VISIONOS replayed, IOS re-fetched after the sweep');
  calls.length = 0;
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 404 && e.cached === true
  );
  assert.deepEqual(calls, [], 'the re-created VISIONOS entry replays with the aligned routes');
});

test('gone alignment and the long window cover only the 404 adaptive routes', async () => {
  // Both main routes 404. What IOS answers decides its own
  // window: a refusal or a 502 keeps the plain failure window
  // and is re-asked once it lapses, while the main routes
  // replay inside the long aligned window. A restricted IOS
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
      () => ({ playabilityStatus: { status: 'AGE_VERIFICATION_REQUIRED', reason: 'age' } }),
      403,
      [],
    ],
  ]) {
    const calls = [];
    const svc = makeService(
      async (id, client) => {
        const name = client.context.clientName;
        calls.push(name);
        if (name === 'IOS') return iosAnswer();
        return gone();
      },
      {
        // Background replacement throttled, so a refusal entry
        // stands until its own window lapses.
        session: sessionStub({
          refreshVisitorId: (old, options) => (options?.background ? null : 'v2'),
        }),
        failureCacheMs: 250,
        longFailureCacheMs: 10_000,
      }
    );
    await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === code, label);
    await sleep(350); // past the plain window, inside the long one
    calls.length = 0;
    await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === code, label);
    assert.deepEqual(calls, repeatCalls, `${label}: only the plain-window routes are re-asked`);
  }
});

test('recording an unchanged failure entry does not churn LRU order', async () => {
  // Round A records ANDROID_VR, VISIONOS and IOS failures in
  // completion order. The round-end pass re-records the same
  // entries unchanged; if that moved them, their order would
  // become route order and the next video's entry would evict
  // VISIONOS instead of the oldest, ANDROID_VR.
  const calls = [];
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK') {
        calls.push(name);
        if (name === 'VISIONOS') {
          await sleep(50); // completes after ANDROID_VR
          return refused();
        }
        if (name === 'ANDROID_VR') return gone();
        if (name === 'IOS') return refused();
        return okBothData(name); // IOS_PRODUCER
      }
      if (name === 'VISIONOS') return refused();
      return okBothData(name);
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
  // attempt. Had the round-end pass churned the order, the
  // evicted entry would have been VISIONOS instead.
  assert.deepEqual(calls, ['ANDROID_VR', 'IOS'], 'ANDROID_VR was evicted first; VISIONOS replayed');
});

test('alignment moving untilAt re-inserts the entry as newest', async () => {
  // The aligned VISIONOS/IOS hit entries are the oldest in the
  // cache. Alignment extends them to the long target, which
  // re-inserts them as newest, so the next video's entry
  // evicts the unrelated entry between them instead.
  let vrGone = false;
  const calls = [];
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      calls.push(`${id}:${name}`);
      if (id === 'ABCDEFGHIJK') {
        if (name === 'ANDROID_VR') return vrGone ? gone() : okBothData(name);
        return gone();
      }
      if (name === 'VISIONOS') return refused();
      return okBothData(name);
    },
    {
      session: sessionStub({ refreshVisitorId: () => null }),
      failureCacheMs: 300,
      longFailureCacheMs: 10_000,
      failureCacheMaxEntries: 4,
      cache: makeCache(100),
    }
  );
  await svc.getStreams('ABCDEFGHIJK'); // VISIONOS + IOS 404 entries
  await svc.getStreams('LMNOPQRSTUV'); // an unrelated refusal entry between
  await sleep(150); // cached success lapses; failure entries stand
  vrGone = true;
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 404);
  await svc.getStreams('MNOPQRSTUVW'); // one more entry: evicts the oldest
  calls.length = 0;
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 404 && e.cached === true
  );
  assert.deepEqual(calls, [], 'the aligned entries survived eviction and replay');
});

test('a body token first read after a deletion bump is born stale', async () => {
  let releaseReplacement;
  const replacementGate = new Promise((r) => (releaseReplacement = r));
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      await replacementGate;
      return sessionOf('v2');
    },
  };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'ANDROID_VR') return refused();
      return okBothData(name);
    },
    { session }
  );
  const partial = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(partial.complete, false);
  // The token is not read yet (the body is not stored): the
  // background replacement lands and deletes the failure
  // entry first. Issuance now must not adopt the bumped
  // record and keep the stale partial body standing.
  releaseReplacement();
  await sleep(50);
  assert.equal(
    svc.isBodyCacheCurrent(partial.bodyToken),
    false,
    'token issued after the bump does not match'
  );
});

test('error priority: restriction, refusal, HTTP refusal, then 404 only when every route 404s', async () => {
  const httpRefusal = (status) => () => {
    const err = httpError(502, `upstream HTTP ${status}`);
    err.upstreamStatusCode = status;
    throw err;
  };
  const boom = () => {
    throw httpError(502, 'boom');
  };
  // Session refresh hands the same session back, so no retry loop
  // muddies which round's errors surface.
  const session = sessionStub({ refreshVisitorId: () => null });
  const run = (byClient) =>
    makeService(
      async (id, client) => byClient[client.context.clientName](),
      { session }
    ).getStreams('ABCDEFGHIJK');

  // LOGIN_REQUIRED anywhere beats every other failure.
  await assert.rejects(
    () => run({ VISIONOS: gone, ANDROID_VR: httpRefusal(403), IOS: gone, IOS_PRODUCER: refused }),
    (e) => e.code === 403
  );
  // Otherwise an HTTP-level refusal beats a 404 and a plain 502.
  await assert.rejects(
    () => run({ VISIONOS: gone, ANDROID_VR: boom, IOS: httpRefusal(429), IOS_PRODUCER: gone }),
    (e) => e.code === 502 && e.upstreamStatusCode === 429
  );
  // A 404/502 mix is a 502 whichever route said what: the
  // first route's answer does not decide it.
  await assert.rejects(
    () => run({ VISIONOS: boom, ANDROID_VR: gone, IOS: gone, IOS_PRODUCER: gone }),
    (e) => e.code === 502 && e.message === 'boom'
  );
  await assert.rejects(
    () => run({ VISIONOS: gone, ANDROID_VR: boom, IOS: boom, IOS_PRODUCER: boom }),
    (e) => e.code === 502 && e.message === 'boom'
  );
  // Every attempted route 404: the gone answer.
  await assert.rejects(
    () => run({ VISIONOS: gone, ANDROID_VR: gone, IOS: gone, IOS_PRODUCER: gone }),
    (e) => e.code === 404
  );
});

test('partial results carry a bounded body-cache window and token', async () => {
  let releaseReplacement;
  const replacementGate = new Promise((r) => (releaseReplacement = r));
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      await replacementGate; // the background replacement lands when released
      return sessionOf('v2');
    },
  };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'ANDROID_VR') return refused();
      return okBothData(name);
    },
    { session }
  );
  const partial = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(partial.complete, false);
  assert.ok(
    partial.bodyCacheUntilAt - Date.now() > 0 && partial.bodyCacheUntilAt - Date.now() <= 15_000,
    `partial deadline bounded by the failure cache: ${partial.bodyCacheUntilAt - Date.now()}`
  );
  assert.equal(svc.isBodyCacheCurrent(partial.bodyToken), true);
  // The background session replacement lands and deletes the
  // failure entry: the token stops matching, so a stored partial
  // body would be dropped instead of blocking completion.
  releaseReplacement();
  await waitFor(
    () => svc.isBodyCacheCurrent(partial.bodyToken) === false,
    'the background replacement to invalidate the token'
  );

  const whole = makeService(async (id, client) => okBothData(client.context.clientName));
  const complete = await whole.getStreams('ABCDEFGHIJK');
  assert.equal(complete.complete, true);
  assert.ok(complete.bodyCacheUntilAt > Date.now(), 'complete set carries a body deadline');
  assert.equal(complete.bodyToken, null, 'complete with nothing failed needs no token');

  // A complete set beside a failed route does carry one: the
  // held body rests on that failure entry, and the background
  // replacement deleting it stales the token.
  let releaseCompleteReplacement;
  const completeGate = new Promise((r) => (releaseCompleteReplacement = r));
  const completeSvc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'VISIONOS') return refused();
      return okBothData(name);
    },
    {
      session: {
        get: async () => sessionOf('v1'),
        refresh: async () => {
          await completeGate;
          return sessionOf('v2');
        },
      },
    }
  );
  const completeBesideFailure = await completeSvc.getStreams('ABCDEFGHIJK');
  assert.equal(completeBesideFailure.complete, true, 'IOS and ANDROID_VR whole');
  assert.equal(completeSvc.isBodyCacheCurrent(completeBesideFailure.bodyToken), true);
  releaseCompleteReplacement();
  await waitFor(
    () => completeSvc.isBodyCacheCurrent(completeBesideFailure.bodyToken) === false,
    'the background replacement to stale the complete body token'
  );

  // A deletion the round itself makes before building — the
  // retry success deleting its first attempt's entry — is
  // captured at build and does not stale the token issued
  // for that round's body.
  const retrySvc = makeService(async (id, client, session) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') {
      return session?.visitorId === 'v1' ? refused() : okBothData(name);
    }
    if (name === 'ANDROID_VR') return gone();
    return okBothData(name);
  });
  const retried = await retrySvc.getStreams('ABCDEFGHIJK');
  assert.equal(retried.complete, true, 'retried VISIONOS whole beside the ANDROID_VR 404');
  assert.equal(retrySvc.isBodyCacheCurrent(retried.bodyToken), true);
  assert.deepEqual(Object.keys(complete.payload), ['id', 'title', 'duration', 'expiresInSeconds', 'streams']);
});

test('a source stating non-positive expiresInSeconds is a failed fetch', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'VISIONOS') return okBothData(name, 0); // URLs already dead
    return okBothData(name);
  });
  const { payload, complete } = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(called.includes('IOS'), 'IOS takes the expired source\u2019s place');
  assert.equal(payload.expiresInSeconds, 3600);
  assert.equal(complete, true, 'complete via IOS + ANDROID_VR, never via the expired source');
  // The failure is failure-cached and the success response-cached:
  // a repeat spends no upstream fetch.
  const after = called.length;
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.length, after);

  // Every source expired (negative values included): 502, the
  // IOS_PRODUCER is tried, and repeats replay the failure cache.
  let fetches = 0;
  const allExpired = makeService(async (id, client) => {
    fetches++;
    return okBothData(client.context.clientName, -10);
  });
  await assert.rejects(() => allExpired.getStreams('ABCDEFGHIJK'), (e) => e.code === 502);
  const afterFail = fetches;
  assert.ok(afterFail >= 4, 'all four clients were tried');
  await assert.rejects(
    () => allExpired.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.cached === true
  );
  assert.equal(fetches, afterFail, 'repeat served from the failure cache');
});

test('partial set with no failed source still gets only a short body-cache window', async () => {
  // Both main routes answer video-only: no failure at all, but the
  // set is partial and must not be body-cached for the sources'
  // full remaining lifetime.
  const svc = makeService(async (id, client) => videoOnlyData(client.context.clientName), {
    failureCacheMs: 400,
  });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(result.complete, false);
  assert.ok(
    result.bodyCacheUntilAt - Date.now() > 0 && result.bodyCacheUntilAt - Date.now() <= 400,
    `partial deadline is the short span, not the sources' lifetime: ${result.bodyCacheUntilAt - Date.now()}`
  );
});

test('body token is per video: another video\u2019s deletion does not invalidate it', async () => {
  let releaseFirst;
  const firstGate = new Promise((r) => (releaseFirst = r));
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      if (refreshes === 1) {
        await firstGate;
        return sessionOf('v2');
      }
      return new Promise(() => {}); // second replacement never lands
    },
  };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'ANDROID_VR') return refused();
      return okBothData(name);
    },
    { session }
  );
  const a = await svc.getStreams('ABCDEFGHIJK');
  const b = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(svc.isBodyCacheCurrent(a.bodyToken), true);
  assert.equal(svc.isBodyCacheCurrent(b.bodyToken), true);
  releaseFirst(); // video A's background replacement lands
  await waitFor(
    () => svc.isBodyCacheCurrent(a.bodyToken) === false,
    'video A background replacement to land'
  );
  assert.equal(svc.isBodyCacheCurrent(a.bodyToken), false, 'A\u2019s token invalidated');
  assert.equal(svc.isBodyCacheCurrent(b.bodyToken), true, 'B\u2019s token untouched');
});

test('the failure cache and generation records evict oldest past their caps', async () => {
  // Failure entries: 334 gone videos record three entries each
  // (both main routes and IOS), past the 1,000-entry cap, so the
  // oldest video's main routes are evicted and re-fetched on its
  // repeat while a recent video still replays from the cache.
  const idOf = (n) => `V${String(n).padStart(10, '0')}`;
  const called = [];
  const svc = makeService(async (id, client) => {
    called.push(`${id}:${client.context.clientName}`);
    return gone();
  });
  for (let n = 0; n < 334; n++) {
    await assert.rejects(() => svc.getStreams(idOf(n)), (e) => e.code === 404);
  }
  called.length = 0;
  await assert.rejects(() => svc.getStreams(idOf(333)), (e) => e.code === 404 && e.cached === true);
  assert.deepEqual(called, [], 'the newest failures still replay');
  await assert.rejects(() => svc.getStreams(idOf(0)), (e) => e.code === 404);
  assert.ok(
    called.includes(`${idOf(0)}:VISIONOS`),
    'the oldest failure entry was evicted and re-fetched'
  );

  // Generation records: a body token per video, past the
  // 1,000-record cap, evicts the oldest video's record, so its
  // token stops being current while the newest still is.
  const partialSvc = makeService(async (id, client) => videoOnlyData(client.context.clientName));
  let firstToken;
  let lastToken;
  for (let n = 0; n < 1_001; n++) {
    const result = await partialSvc.getStreams(idOf(n));
    assert.equal(result.complete, false);
    if (n === 0) firstToken = result.bodyToken;
    lastToken = result.bodyToken;
  }
  assert.equal(partialSvc.isBodyCacheCurrent(firstToken), false, 'oldest record evicted');
  assert.equal(partialSvc.isBodyCacheCurrent(lastToken), true, 'newest record stands');
});

test('the failure cache is counted-size-budgeted: an oversized entry is dropped, overflow evicts oldest', async () => {
  // The replacement is throttled (same session back), so
  // nothing deletes failure entries early: the budget alone
  // decides what stays. Reasons are never truncated to fit.
  const session = sessionStub({ refreshVisitorId: () => null });
  const refusedWith = (reason) => ({
    playabilityStatus: { status: 'LOGIN_REQUIRED', reason },
  });

  // One reason past the whole 8MiB budget is not stored at
  // all, so it cannot flush every other entry either: the
  // repeat spends a fresh VISIONOS fetch.
  let visionosCalls = 0;
  const huge = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'VISIONOS') {
        visionosCalls++;
        return refusedWith('x'.repeat(9 * 1024 * 1024));
      }
      return okData(name);
    },
    { session }
  );
  await huge.getStreams('ABCDEFGHIJK');
  const repeat = await huge.getStreams('ABCDEFGHIJK');
  assert.equal(visionosCalls, 2, 'the oversized failure entry was not stored');
  assert.equal(repeat.cached, false);

  // Entries that each fit evict oldest-first once their total
  // crosses the budget: three ~3MiB reasons leave the newest
  // replaying and the oldest re-fetched.
  const counts = new Map();
  const cumulative = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      counts.set(`${id}:${name}`, (counts.get(`${id}:${name}`) ?? 0) + 1);
      if (name === 'VISIONOS') return refusedWith(id + 'x'.repeat(3 * 1024 * 1024));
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
  let visionosCalls = 0;
  const svc = makeService(async (id, client, session) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') {
      visionosCalls++;
      return refused(session.visitorId === 'v1' ? 'bot' : 'x'.repeat(9 * 1024 * 1024));
    }
    return session.visitorId === 'v1' ? refused() : okData(name);
  });
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(visionosCalls, 2, 'first attempt plus the session-replacement retry');
  const repeat = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(visionosCalls, 2, 'the standing failure entry still replays');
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
    async (id, client) => okData(client.context.clientName),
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

test('a complete set beside a failed source is body-cached only for the failure window', async () => {
  // Whole VISIONOS beside an ANDROID_VR 404 is complete, but
  // the 404 is believed only for its failure window: holding
  // the body for the sources' full span would suppress the
  // re-ask long past the moment the failure itself lapses.
  const vrGone = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      return name === 'ANDROID_VR' ? gone() : okBothData(name);
    },
    { failureCacheMs: 400 }
  );
  const a = await vrGone.getStreams('ABCDEFGHIJK');
  assert.equal(a.complete, true);
  assert.ok(
    a.bodyCacheUntilAt - Date.now() > 0 && a.bodyCacheUntilAt - Date.now() <= 400,
    `complete body bounded by the failure window: ${a.bodyCacheUntilAt - Date.now()}`
  );

  // Same beside a refusal: IOS whole replaces a refused
  // VISIONOS, ANDROID_VR whole — complete, same bound.
  const vosRefused = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      return name === 'VISIONOS' ? refused() : okBothData(name);
    },
    { failureCacheMs: 400, session: sessionStub({ refreshVisitorId: () => null }) }
  );
  const b = await vosRefused.getStreams('ABCDEFGHIJK');
  assert.equal(b.complete, true);
  assert.ok(
    b.bodyCacheUntilAt - Date.now() > 0 && b.bodyCacheUntilAt - Date.now() <= 400,
    `complete body bounded by the refusal window: ${b.bodyCacheUntilAt - Date.now()}`
  );
});

test('body token stales on eviction, sweep and success deletion of its failure entry', async () => {
  const throttledBackground = () =>
    sessionStub({
      refreshVisitorId: (old, options) => (options?.background ? null : 'v2'),
    });
  const visionosRefuses = async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return refused();
    return okBothData(name);
  };

  // Eviction: two newer videos' entries push the first out.
  const evicting = makeService(visionosRefuses, {
    session: throttledBackground(),
    failureCacheMaxEntries: 2,
  });
  const a = await evicting.getStreams('ABCDEFGHIJK');
  const b = await evicting.getStreams('LMNOPQRSTUV');
  assert.equal(evicting.isBodyCacheCurrent(a.bodyToken), true);
  assert.equal(evicting.isBodyCacheCurrent(b.bodyToken), true);
  await evicting.getStreams('MNOPQRSTUVW');
  assert.equal(evicting.isBodyCacheCurrent(a.bodyToken), false, 'evicted entry stales the token');
  assert.equal(evicting.isBodyCacheCurrent(b.bodyToken), true, 'standing entry keeps its token');

  // Sweep: the entry expires and the next insert sweeps it.
  const sweeping = makeService(visionosRefuses, {
    session: throttledBackground(),
    failureCacheMs: 200,
  });
  const swept = await sweeping.getStreams('ABCDEFGHIJK');
  assert.equal(sweeping.isBodyCacheCurrent(swept.bodyToken), true);
  await sleep(250);
  await sweeping.getStreams('LMNOPQRSTUV');
  assert.equal(sweeping.isBodyCacheCurrent(swept.bodyToken), false, 'swept entry stales the token');

  // Success deletion: a cached VISIONOS success beside the
  // standing failure entry deletes that entry on the repeat.
  const cache = makeCache(60_000);
  const succeeding = makeService(visionosRefuses, {
    session: throttledBackground(),
    cache,
  });
  const before = await succeeding.getStreams('ABCDEFGHIJK');
  assert.equal(succeeding.isBodyCacheCurrent(before.bodyToken), true);
  cache.set('visionos:ABCDEFGHIJK', okBothData('VISIONOS'), {
    ttlMs: 60_000,
    storedAt: Date.now(),
  });
  const after = await succeeding.getStreams('ABCDEFGHIJK');
  assert.equal(after.complete, true);
  assert.equal(after.bodyToken, null, 'nothing failed on the repeat');
  assert.equal(succeeding.isBodyCacheCurrent(before.bodyToken), false, 'success deletion stales the token');
});

test('gone alignment: an over-budget 404 does not slide the standing entries', async () => {
  // ANDROID_VR's reason is so long its failure entry is over the
  // whole budget and never stored, so it is re-fetched every
  // round. Its fresh untilAt must not align (extend) the stored
  // VISIONOS/IOS entries, or steady traffic would slide their
  // gone window forever.
  const counts = {};
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      counts[name] = (counts[name] || 0) + 1;
      return name === 'ANDROID_VR' ? gone('x'.repeat(5000)) : gone();
    },
    { failureCacheMs: 100, longFailureCacheMs: 1000, failureCacheMaxCharge: 1000 }
  );
  await assert.rejects(svc.getStreams('ABCDEFGHIJK'), { code: 404 });
  await sleep(300);
  await assert.rejects(svc.getStreams('ABCDEFGHIJK'), { code: 404 });
  await sleep(300);
  await assert.rejects(svc.getStreams('ABCDEFGHIJK'), { code: 404 });
  // Past the original long window from the first round: the
  // stored sides must be re-fetched, not still aligned forward.
  await sleep(600);
  await assert.rejects(svc.getStreams('ABCDEFGHIJK'), { code: 404 });
  assert.ok(counts.ANDROID_VR >= 4, 'over-budget side re-fetched every round');
  assert.ok(counts.VISIONOS >= 2, 'stored side not slid past its window');
});
