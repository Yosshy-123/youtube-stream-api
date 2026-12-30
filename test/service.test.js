'use strict';
// Service orchestration tests with stubbed upstream + session provider:
// main-route/fallback routing, refusal handling and cache flags.

const test = require('node:test');
const assert = require('node:assert/strict');

const { httpError } = require('../src/errors');
const { nowMs } = require('../src/clock');
const { flush, realSleep, waitFor, raceTimeout, hangOnAbort, rejectsCode, rejectsCodeMessage, withFixedNow } = require('../test-helpers/common');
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
  countedThrottledBackgroundSession,
  throttledBackgroundSession,
  sessionOf,
  recordingService,
  makeService,
  makeRawService,
  makeCache,
} = require('../test-helpers/service');

test('all main routes OK -> merged payload, no refresh, no IOS fetch', async () => {
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(async (id, name) => okData(name), { session });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137, 248]); // VISIONOS + ANDROID_VR merged
  assert.deepEqual(refreshes, { foreground: 0, background: 0 });
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
    'the main routes start in that order');
});

test('LOGIN_REQUIRED with stale session -> refresh + retry succeeds', async () => {
  const seen = [];
  const svc = makeService(async (id, name, session) => {
    seen.push(session?.visitorId);
    if (session?.visitorId !== 'v2') {
      return refused();
    }
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.ok(seen.includes('v2'));
});

test('refusal survives the first refresh -> second refresh rescues', async () => {
  const svc = makeService(async (id, name, session) => {
    if (session?.visitorId !== 'v3') {
      return refused();
    }
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('VISIONOS refuses -> IOS takes its place in the merge, ANDROID_VR still rides along', async () => {
  const svc = makeService(visionosRefusedOthersOk);
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137); // IOS preferred over ANDROID_VR (248) on ties
  assert.ok(payload.streams.video.some((v) => v.itag === 248)); // ANDROID_VR merged in
});

test('ANDROID_VR-only audio (surround) is merged in next to VISIONOS audio', async () => {
  const audio = (itag, bitrate, url) => ({ itag, mimeType: 'audio/mp4; codecs="mp4a.40.2"', audioSampleRate: '48000', bitrate, url });
  const svc = makeService(async (id, name) => {
    if (name === 'VISIONOS') return okAnswer([audio(251, 140_000, 'https://x.example.com/vos-251')]);
    if (name === 'ANDROID_VR') return okAnswer([audio(251, 140_000, 'https://x.example.com/vr-251'), audio(258, 380_000, 'https://x.example.com/vr-258')]);
    return videoOnlyData(name); // group complement; audio merge is what is judged
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(
    payload.streams.audio.map((a) => [a.itag, a.url]),
    [
      [258, 'https://x.example.com/vr-258'],
      [251, 'https://x.example.com/vos-251'], // shared itag keeps the VISIONOS copy
    ]
  );
});

test('every client refuses -> 403', async () => {
  const svc = makeService(async () => (refused()));
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
});

test('VISIONOS 404 but ANDROID_VR answers -> video exists, IOS takes VISIONOS place', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return gone();
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);
  assert.equal(payload.streams.video[0].itag, 137); // IOS
});

test('HTTP-level 403 from the player endpoint -> session refresh + retry succeeds', async () => {
  const svc = makeService(async (id, name, session) => {
    if (session?.visitorId !== 'v2') {
      throw httpError(502, 'upstream HTTP 403', { upstreamStatusCode: 403 });
    }
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('persistent HTTP-level 403 -> outward answer stays 502', async () => {
  const svc = makeService(async () => {
    throw httpError(502, 'upstream HTTP 403', { upstreamStatusCode: 403 });
  });
  await rejectsCodeMessage(() => svc.getStreams('ABCDEFGHIJK'), 502, 'upstream HTTP 403');

  // Every route stating its own upstream-403 message: the
  // first in route priority order surfaces, not the last
  // attempted.
  const distinct = makeService(async (id, name) => {
    throw httpError(502, `upstream HTTP 403 from ${name}`, { upstreamStatusCode: 403 });
  });
  await rejectsCodeMessage(
    () => distinct.getStreams('ABCDEFGHIJK'), 502, 'upstream HTTP 403 from VISIONOS');
});

test('whole adaptive side refuses -> IOS_PRODUCER is the final fallback', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS' || name === 'IOS' || name === 'ANDROID_VR') {
      return refused();
    }
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [299]); // IOS_PRODUCER only
  assert.equal(payload.title, 'T');
  assert.ok(called.includes('IOS_PRODUCER'));
});

test('one adaptive source answers -> IOS_PRODUCER is never fetched', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS' || name === 'IOS') return refused();
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 248); // ANDROID_VR alone
  assert.ok(!called.includes('IOS_PRODUCER'));
});

test('a merged set missing a whole group is complemented by one extra fetch', async () => {
  // Both main routes video-only: IOS complements, producer does not run.
  const { svc: svc1, called: calls1 } = recordingService(async (id, name) => {
    return name === 'IOS' ? okData(name) : videoOnlyData(name);
  });
  const r1 = await svc1.getStreams('ABCDEFGHIJK');
  assert.ok(r1.payload.streams.audio.length > 0, 'IOS supplied the missing audio');
  assert.deepEqual(calls1.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);

  // Both main routes audio-only: IOS complements the
  // missing video, producer does not run.
  const { svc: svc1b, called: calls1b } = recordingService(async (id, name) =>
    name === 'IOS' ? okData(name) : okAnswer([audioFormat()])
  );
  const r1b = await svc1b.getStreams('ABCDEFGHIJK');
  assert.ok(r1b.payload.streams.video.length > 0, 'IOS supplied the missing video');
  assert.deepEqual(calls1b.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);

  // IOS complement still video-only: the producer follows in
  // the same round, exactly as when IOS ran as the
  // replacement (below) — the still-missing group decides,
  // not which role IOS ran in. Without this the missing
  // group would stay missing behind the success cache.
  const { svc: svc2, called: calls2 } = recordingService(async (id, name) => {
    if (name === 'ANDROID_VR') return refused();
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r2 = await svc2.getStreams('ABCDEFGHIJK');
  assert.ok(r2.payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.ok(calls2.includes('IOS_PRODUCER'));

  // Both main routes video-only and the IOS complement
  // video-only too: same producer follow-up.
  const { svc: svc2b, called: calls2b } = recordingService(async (id, name) => {
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r2b = await svc2b.getStreams('ABCDEFGHIJK');
  assert.ok(r2b.payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.deepEqual(calls2b.sort(), ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);

  // IOS already ran as the replacement and a group is still
  // missing: the producer is the one extra fetch.
  const { svc: svc3, called: calls3 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return refused();
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r3 = await svc3.getStreams('ABCDEFGHIJK');
  assert.ok(r3.payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.ok(calls3.includes('IOS_PRODUCER'));

  // A restriction stops complementing: the partial set returns.
  const { svc: svc4, called: calls4 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') {
      return ageRestricted();
    }
    return videoOnlyData(name);
  });
  const r4 = await svc4.getStreams('ABCDEFGHIJK');
  assert.equal(r4.payload.streams.audio.length, 0);
  assert.deepEqual(calls4.sort(), ['ANDROID_VR', 'VISIONOS']);

  // The same when IOS is the restricted route: it ran as
  // the replacement, the merged set still misses a group,
  // and the producer is not spent past the restriction.
  const { svc: svc5, called: calls5 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return refused();
    if (name === 'IOS') {
      return ageRestricted();
    }
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r5 = await svc5.getStreams('ABCDEFGHIJK');
  assert.equal(r5.payload.streams.audio.length, 0);
  assert.deepEqual(calls5.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);
});

test('IOS already ran and errored: the complement does not spend it again, the producer follows', async () => {
  // VISIONOS refuses and ANDROID_VR answers video-only, so
  // IOS runs as the replacement; it fails with an internal
  // error (no outward status, so no failure record), leaving
  // the merged set missing audio. IOS has run, so the
  // complement judgment must not spend it a second time: the
  // producer is the one extra fetch and supplies the audio.
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return refused();
    if (name === 'ANDROID_VR') return videoOnlyData(name);
    if (name === 'IOS') throw new Error('ios internal error');
    return okData(name); // IOS_PRODUCER
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.equal(called.filter((n) => n === 'IOS').length, 1, 'IOS fetched once');
  assert.equal(
    called.filter((n) => n === 'IOS_PRODUCER').length, 1,
    'the producer was reached'
  );
});

test('complement and producer each fetch once when their failure records nothing', async () => {
  // A no-record failure is absorbed by neither cache, so a
  // second attempt would spend upstream again invisibly to
  // includes-style asserts: count the fetches.
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'IOS') throw new Error('ios internal error');
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const realError = console.error;
  const logged = [];
  console.error = (e) => logged.push(e);
  try {
    const { payload } = await svc.getStreams('ABCDEFGHIJK');
    assert.ok(payload.streams.audio.length > 0, 'producer supplied the missing audio');
  } finally {
    console.error = realError;
  }
  assert.equal(called.filter((n) => n === 'IOS').length, 1, 'IOS complement fetched once');
  assert.equal(called.filter((n) => n === 'IOS_PRODUCER').length, 1, 'producer fetched once');
  // The internal error beside the payload surfaces nowhere in
  // the answer, so it is recorded exactly once.
  assert.equal(logged.length, 1);
  assert.equal(logged[0].message, 'ios internal error');

  // The same for a producer local-resource failure, which
  // records no failure entry either.
  const { svc: svc2, called: calls2 } = recordingService(async (id, name) => {
    if (name === 'IOS_PRODUCER') {
      throw httpError(502, 'decoded budget', { localResourceFailure: true });
    }
    return videoOnlyData(name);
  });
  const r2 = await svc2.getStreams('ABCDEFGHIJK');
  assert.equal(r2.payload.streams.audio.length, 0);
  assert.equal(calls2.filter((n) => n === 'IOS').length, 1, 'IOS complement fetched once');
  assert.equal(
    calls2.filter((n) => n === 'IOS_PRODUCER').length, 1,
    'producer fetched once past its local-resource failure'
  );
});

test('total failure records the internal error hidden behind the surfaced answer', async () => {
  // VISIONOS and IOS fail internally (no outward status)
  // and ANDROID_VR and IOS_PRODUCER answer a known 502, so
  // the 502 surfaces. The internal errors surface nowhere
  // in the answer, exactly as beside a usable sibling, and
  // are each recorded exactly once; the surfaced error
  // itself is left to app.js.
  const { svc } = recordingService(async (id, name) => {
    if (name === 'VISIONOS' || name === 'IOS') {
      throw new Error(`${name.toLowerCase()} internal error`);
    }
    throw httpError(502, 'upstream HTTP 500');
  });
  const realError = console.error;
  const logged = [];
  console.error = (e) => logged.push(e);
  try {
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 502);
  } finally {
    console.error = realError;
  }
  assert.deepEqual(
    logged.map((e) => e.message).sort(),
    ['ios internal error', 'visionos internal error']
  );
});

test('complementary main routes fill both groups: no complement fetch', async () => {
  // VISIONOS carries video alone and ANDROID_VR audio alone:
  // the merged set has both groups, so neither the IOS
  // complement nor the producer is spent. Judged per source
  // instead of merged, the last source's missing video would
  // fire the complement.
  // The mirror image (VISIONOS audio alone, ANDROID_VR video
  // alone) is judged the same.
  for (const audioSide of ['ANDROID_VR', 'VISIONOS']) {
    const { svc, called } = recordingService(async (id, name) =>
      name === audioSide ? okAnswer([audioFormat()]) : videoOnlyData(name)
    );
    const { payload } = await svc.getStreams('ABCDEFGHIJK');
    assert.ok(payload.streams.video.length > 0, audioSide);
    assert.ok(payload.streams.audio.length > 0, audioSide);
    assert.deepEqual(called.sort(), ['ANDROID_VR', 'VISIONOS'], audioSide);
  }
});

test('HTTP 429 is not retried and stops the fallback sends; a 403 beside it still retries', async () => {
  const httpStatus = (code) => {
    return httpError(502, `upstream HTTP ${code}`, { upstreamStatusCode: code });
  };
  // Both main routes 429: no session-replacement retry and
  // no immediate IOS/producer sends on the same session --
  // rate limiting is answered with fewer sends. The refused
  // session is still replaced in the background once the
  // round has failed, so a session-flagged 429 can recover.
  const { refreshes, session } = countedSession();
  const { svc, called: calls } = recordingService(
    async (id, name) => {
      throw httpStatus(429);
    },
    { session }
  );
  await rejectsCodeMessage(() => svc.getStreams('ABCDEFGHIJK'), 502, 'upstream HTTP 429');
  assert.deepEqual(calls.sort(), ['ANDROID_VR', 'VISIONOS']);
  assert.equal(refreshes.foreground, 0, '429 earns no session-replacement retry');
  assert.equal(refreshes.background, 1, 'the failed round still replaces the refused session in the background');
  // A repeat inside the failure window replays both 429s and
  // still spends no fallback send: the standing result
  // decides, not how it was observed.
  calls.length = 0;
  await rejectsCodeMessage(() => svc.getStreams('ABCDEFGHIJK'), 502, 'upstream HTTP 429');
  assert.deepEqual(calls, [], 'a replayed 429 stops the fallback sends too');

  // VISIONOS 403 (retryable) beside ANDROID_VR 429: only the
  // 403 main route is retried, on the replaced session.
  const { svc: svc2, called } = recordingService(async (id, name, sess) => {
    if (name === 'ANDROID_VR') throw httpStatus(429);
    if (sess?.visitorId !== 'v2') throw httpStatus(403);
    return okData(name);
  });
  const { payload } = await svc2.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.equal(called.filter((n) => n === 'VISIONOS').length, 2, 'the 403 main route was retried');
  assert.equal(called.filter((n) => n === 'ANDROID_VR').length, 1, 'the 429 main route was not retried');
  assert.equal(called.filter((n) => n === 'IOS').length, 0);

  // VISIONOS 429 beside an answering ANDROID_VR: the IOS
  // replacement is not spent either; the partial payload
  // stands until the 429 failure window lapses.
  const { svc: svc3, called: calls3 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') throw httpStatus(429);
    return okData(name);
  });
  const partial = await svc3.getStreams('ABCDEFGHIJK');
  assert.deepEqual(partial.payload.streams.video.map((v) => v.itag), [248]);
  assert.deepEqual(calls3.sort(), ['ANDROID_VR', 'VISIONOS']);

  // IOS itself answering 429 stops the producer behind it:
  // both main routes video-only, IOS complement 429, the
  // merged set still missing audio, no producer send.
  const { svc: svc4, called: calls4 } = recordingService(async (id, name) => {
    if (name === 'IOS') throw httpStatus(429);
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const videoOnly = await svc4.getStreams('ABCDEFGHIJK');
  assert.equal(videoOnly.payload.streams.audio.length, 0);
  assert.deepEqual(calls4.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);
});

test('a producer restriction or 429 standing from an earlier round stops the IOS send', async () => {
  // The producer runs last, so its standing failure entry
  // can outlast the adaptive plain failures recorded
  // before it: a restriction on its long window, a 429
  // recorded in a later round than the adaptive entries
  // beside it. In the offset round the adaptive routes
  // re-fetch and the IOS plain entry has lapsed, so only
  // the producer's standing answer can stop the IOS send;
  // the producer attempt itself replays its entry and
  // sends nothing. On a frozen clock, set into each
  // offset outright; the background replacement is
  // throttled, so no landing deletes the plain entries
  // early and moves the offset.
  const scenario = (producerAnswer) => {
    let answer = producerAnswer;
    const { svc, called } = recordingService(
      async (id, name) => {
        if (name === 'ANDROID_VR') return videoOnlyData(name);
        if (name === 'IOS_PRODUCER') return answer(name);
        return refused();
      },
      {
        session: throttledBackgroundSession(),
        failureCacheMs: 1_000,
        longFailureCacheMs: 10_000,
        cache: makeCache(300),
      }
    );
    return { svc, called, setProducerAnswer: (next) => { answer = next; } };
  };

  // Restriction: round 1 records it on the long window
  // beside plain adaptive failures; at +2s the plain
  // entries and the success cache have lapsed and the
  // restriction alone stands.
  await withFixedNow(1_000_000, async (setNow) => {
    const { svc, called } = scenario(() => ageRestricted());
    const first = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(called.sort(),
      ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
    assert.equal(first.payload.streams.audio.length, 0);
    setNow(1_002_000);
    called.length = 0;
    const second = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
      'the standing producer restriction stops the IOS send; the producer replays');
    assert.equal(second.payload.streams.audio.length, 0);
  });

  // 429: round 1's producer answers video-only, so no
  // producer entry stands yet. At +900ms the adaptive
  // plain entries still replay while the producer
  // re-fetches and records its 429; at +1.1s the adaptive
  // plain entries have lapsed and the producer 429 alone
  // stands.
  await withFixedNow(1_000_000, async (setNow) => {
    const { svc, called, setProducerAnswer } =
      scenario((name) => videoOnlyData(name));
    await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(called.sort(),
      ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
    setProducerAnswer(() => {
      throw httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 });
    });
    setNow(1_000_900);
    called.length = 0;
    await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(called, ['ANDROID_VR', 'IOS_PRODUCER'],
      'the producer records its 429 beside replayed adaptive entries');
    setNow(1_001_100);
    called.length = 0;
    const third = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
      'the standing producer 429 stops the IOS send; the producer replays');
    assert.equal(third.payload.streams.audio.length, 0);
  });
});

test('a known IOS/producer answer is read where the send gate stops the send', async () => {
  // The send gates (restriction, standing 429, local-resource
  // failure) stop sending, not reading: a candidate route's
  // fetch-result cache hit or failure replay is read exactly
  // as a main route's known answer beside the same outcomes
  // is. On a frozen clock, each offset round is set outright
  // past the plain failure window, so only the known answer
  // and the fresh gate outcome stand.
  const plain = () => ({ playabilityStatus: { status: 'SOMETHING_ELSE', reason: 'plain failure' } });
  const region = () => ({
    playabilityStatus: { status: 'UNPLAYABLE', reason: 'not available in your country' },
  });

  // Producer whole success cached, then VISIONOS 429 (or a
  // local-resource failure) beside a plain ANDROID_VR
  // failure: no IOS/producer send, and the cached producer
  // set answers instead of the 502 the gate outcome alone
  // would surface. The body is bounded by the fresh
  // failures' plain window, as beside an attempted producer
  // hit. A repeat inside those windows replays both main
  // failures beside the same hit: every answer from cache.
  for (const [label, visionosAnswer] of [
    ['429', () => { throw httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 }); }],
    ['local-resource', () => {
      throw httpError(502, 'upstream response too large', { localResourceFailure: true });
    }],
  ]) {
    await withFixedNow(1_000_000, async (setNow) => {
      let phase = 1;
      const { svc, called } = recordingService(
        async (id, name) => {
          if (phase === 1) return name === 'IOS_PRODUCER' ? okData(name) : plain();
          return name === 'VISIONOS' ? visionosAnswer() : plain();
        },
        {
          failureCacheMs: 1_000,
          longFailureCacheMs: 10_000,
          session: throttledBackgroundSession(),
        }
      );
      await svc.getStreams('ABCDEFGHIJK');
      setNow(1_002_000);
      phase = 2;
      called.length = 0;
      const second = await svc.getStreams('ABCDEFGHIJK');
      assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [299], label);
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'], `${label}: no fallback send`);
      assert.equal(second.cached, false, `${label}: fresh main failures are a MISS`);
      assert.equal(second.bodyCacheUntilAt, 1_003_000, `${label}: plain-window body bound`);
      if (label === '429') {
        called.length = 0;
        const third = await svc.getStreams('ABCDEFGHIJK');
        assert.deepEqual(third.payload.streams.video.map((v) => v.itag), [299], label);
        assert.deepEqual(called, [], 'repeat: no send at all');
        assert.equal(third.cached, true, 'repeat: every answer from cache is a HIT');
        assert.equal(third.bodyCacheUntilAt, 1_003_000, 'repeat: same body bound');
      }
    });
  }

  // IOS whole success cached, then a VISIONOS age
  // restriction beside the cached ANDROID_VR set: the IOS
  // set joins the merge (a complete set) instead of the
  // ANDROID_VR-only partial, with no IOS send. The body is
  // bounded by the restriction's long window.
  await withFixedNow(1_000_000, async (setNow) => {
    let phase = 1;
    const { svc, called } = recordingService(
      async (id, name) => {
        if (phase === 1) return name === 'VISIONOS' ? plain() : okData(name);
        return name === 'VISIONOS' ? ageRestricted() : okData(name);
      },
      { failureCacheMs: 1_000, longFailureCacheMs: 10_000 }
    );
    await svc.getStreams('ABCDEFGHIJK');
    setNow(1_002_000);
    phase = 2;
    called.length = 0;
    const second = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137, 248]);
    assert.deepEqual(called, ['VISIONOS'], 'no IOS send beside the restriction');
    assert.equal(second.bodyCacheUntilAt, 1_012_000, 'restriction long-window body bound');
  });

  // A known failure replay surfaces by the usual priority
  // where the send stops: a producer region restriction
  // standing on its long window beside a fresh VISIONOS 429
  // and a plain ANDROID_VR failure answers the region 404,
  // not the 429's 502, with no IOS/producer send.
  await withFixedNow(1_000_000, async (setNow) => {
    let phase = 1;
    const { svc, called } = recordingService(
      async (id, name) => {
        if (phase === 1) return name === 'IOS_PRODUCER' ? region() : plain();
        if (name === 'VISIONOS') {
          throw httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 });
        }
        return plain();
      },
      {
        failureCacheMs: 1_000,
        longFailureCacheMs: 10_000,
        session: throttledBackgroundSession(),
      }
    );
    await rejectsCodeMessage(
      () => svc.getStreams('ABCDEFGHIJK'), 404, 'not available in your country');
    setNow(1_002_000);
    phase = 2;
    called.length = 0;
    await rejectsCodeMessage(
      () => svc.getStreams('ABCDEFGHIJK'), 404, 'not available in your country');
    assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'], 'no fallback send');
  });

  // Confirmed gone stops the producer send, not the known
  // read: a standing producer region restriction surfaces
  // as itself beside both main routes and IOS 404, where
  // the same restriction standing on IOS already did; and a
  // cached producer success still serves beside the gone
  // round, as a main route's cached success would.
  for (const [label, producerAnswer] of [
    ['region', () => region()],
    ['success', (name) => okData(name)],
  ]) {
    await withFixedNow(1_000_000, async (setNow) => {
      let phase = 1;
      const { svc, called } = recordingService(
        async (id, name) => {
          if (phase === 1) {
            return name === 'IOS_PRODUCER' ? producerAnswer(name) : plain();
          }
          return gone();
        },
        {
          failureCacheMs: 1_000,
          longFailureCacheMs: 10_000,
          session: throttledBackgroundSession(),
        }
      );
      if (label === 'region') {
        await rejectsCodeMessage(
          () => svc.getStreams('ABCDEFGHIJK'), 404, 'not available in your country');
      } else {
        await svc.getStreams('ABCDEFGHIJK');
      }
      setNow(1_002_000);
      phase = 2;
      called.length = 0;
      if (label === 'region') {
        await rejectsCodeMessage(
          () => svc.getStreams('ABCDEFGHIJK'), 404, 'not available in your country');
      } else {
        const second = await svc.getStreams('ABCDEFGHIJK');
        assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [299], label);
      }
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'IOS'],
        `${label}: the both-404 IOS send rides, the producer does not send`);
    });
  }
});

test('an IOS restriction standing from an earlier round stops the retry', async () => {
  // IOS has not run when the retry is judged, so its standing
  // restriction is read by peek exactly as the producer's
  // is: both main routes refusing fresh in the offset round
  // spend no session replacement and no retry send, and the
  // IOS attempt after the loop replays the restriction,
  // which surfaces. On a frozen clock; the success cache is
  // short, so no cached set stands beside the restriction.
  await withFixedNow(1_000_000, async (setNow) => {
    let phase = 1;
    const { refreshes, session } = countedSession(
      (tally, old, options) => (options?.background ? null : `v${tally.foreground + 1}`)
    );
    const { svc, called } = recordingService(
      async (id, name) => {
        if (phase === 1) {
          if (name === 'IOS') return ageRestricted();
          if (name === 'VISIONOS') {
            return { playabilityStatus: { status: 'SOMETHING_ELSE', reason: 'plain failure' } };
          }
          return videoOnlyData(name);
        }
        return refused();
      },
      {
        failureCacheMs: 1_000,
        longFailureCacheMs: 60_000,
        cache: makeCache(300),
        session,
      }
    );
    const first = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [248]);
    setNow(1_002_000);
    phase = 2;
    called.length = 0;
    const foregroundBefore = refreshes.foreground;
    await rejectsCodeMessage(() => svc.getStreams('ABCDEFGHIJK'), 403, 'age');
    assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
      'main routes once each: no retry send under the standing IOS restriction');
    assert.equal(refreshes.foreground - foregroundBefore, 0,
      'no foreground session replacement');
  });
});

test('a foreground replacement that does not land in time does not hold the round', async () => {
  // Both main routes refuse; the foreground replacement
  // hangs past its wait bound. The round falls through to
  // IOS on the standing session instead of waiting out the
  // homepage fetch cap, and the background ask still runs.
  let foregroundRefreshes = 0;
  let backgroundRefreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: (old, options) => {
      if (options?.background) {
        backgroundRefreshes++;
        return Promise.resolve(old);
      }
      foregroundRefreshes++;
      return new Promise(() => {}); // never lands
    },
  };
  const { svc, called } = recordingService(
    async (id, name) => (name === 'IOS' ? okData(name) : refused()),
    { session, foregroundRefreshWaitMs: 20 }
  );
  const startedAt = Date.now();
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(Date.now() - startedAt < 2_000, 'the round did not wait out the replacement');
  assert.equal(payload.streams.video[0].itag, 137, 'IOS answered on the standing session');
  assert.equal(foregroundRefreshes, 1, 'one bounded foreground wait, no second');
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);
  await waitFor(() => backgroundRefreshes === 1, 'the background replacement ask');
});

test('disconnect during the foreground replacement wait unwinds without the wait bound', async () => {
  // Both main routes refuse and the foreground replacement
  // hangs. The departing subscriber rejects either way (the
  // coalescer races it), so the pin is finalization's
  // background ask: it runs only once the round itself has
  // unwound, which the disconnect must cut short instead of
  // leaving it to the five-second replacement wait bound.
  const foregroundStarted = Promise.withResolvers();
  let backgroundRefreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: (old, options) => {
      if (options?.background) {
        backgroundRefreshes++;
        return Promise.resolve(old);
      }
      foregroundStarted.resolve();
      return new Promise(() => {}); // never lands
    },
  };
  const { svc, called } = recordingService(
    async (id, name) => (name === 'IOS' ? okData(name) : refused()),
    { session, foregroundRefreshWaitMs: 5_000 }
  );
  const controller = new AbortController();
  const pending = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  pending.catch(() => {});
  await foregroundStarted.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await waitFor(
    () => backgroundRefreshes === 1,
    'background replacement after the disconnect unwound the round',
    1_000
  );
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
    'no fallback fetch after the disconnect');
});

test('a replacement landing after the foreground wait is adopted by unstarted fallbacks', async () => {
  // Both main routes refuse on v1 and the foreground
  // replacement outlasts its wait bound, so the round falls
  // through without waiting for it. The replacement then
  // lands while the IOS fetch is still unstarted (its
  // session not yet resolved, as a limiter-queued fetch
  // stands): IOS resolves the landed session, not the
  // refused standing one, and no extra fetch is spent.
  const lateLandingSession = (gate, counts) => ({
    get: async () => sessionOf('v1'),
    refresh: (old, options) => {
      if (options?.background) {
        counts.background++;
        return Promise.resolve(old);
      }
      counts.foreground++;
      return gate.promise;
    },
  });
  const refreshGate = Promise.withResolvers();
  const iosGate = Promise.withResolvers();
  const iosStarted = Promise.withResolvers();
  const counts = { foreground: 0, background: 0 };
  const seen = [];
  const svc = makeRawService(async (id, client, resolveSession) => {
    const name = client.context.clientName;
    if (name === 'IOS') {
      iosStarted.resolve();
      await iosGate.promise;
    }
    const sess = await resolveSession();
    seen.push([name, sess?.visitorId]);
    return name === 'IOS' && sess?.visitorId === 'v2' ? okData(name) : refused();
  }, { session: lateLandingSession(refreshGate, counts), foregroundRefreshWaitMs: 20 });
  const pending = svc.getStreams('ABCDEFGHIJK');
  await iosStarted.promise;
  refreshGate.resolve(sessionOf('v2'));
  await flush();
  iosGate.resolve();
  const { payload } = await pending;
  assert.equal(payload.streams.video[0].itag, 137, 'IOS answered on the landed session');
  assert.deepEqual(seen.filter(([name]) => name === 'IOS'), [['IOS', 'v2']]);
  assert.deepEqual(
    seen.filter(([name]) => name !== 'IOS').map(([, visitorId]) => visitorId),
    ['v1', 'v1'],
    'the main routes fetched on the standing session'
  );
  assert.equal(counts.foreground, 1, 'one foreground replacement, no second');
  await waitFor(() => counts.background === 1, 'the background replacement ask');

  // The same landing during a started IOS fetch: IOS itself
  // keeps the standing session it resolved, and the producer
  // behind it, still unstarted at the landing, adopts the
  // landed session instead of sending on the refused one.
  const refreshGate2 = Promise.withResolvers();
  const iosGate2 = Promise.withResolvers();
  const iosStarted2 = Promise.withResolvers();
  const counts2 = { foreground: 0, background: 0 };
  const seen2 = [];
  const { svc: svc2 } = recordingService(async (id, name, sess) => {
    seen2.push([name, sess?.visitorId]);
    if (name === 'IOS') {
      iosStarted2.resolve();
      await iosGate2.promise;
      return refused();
    }
    return name === 'IOS_PRODUCER' && sess?.visitorId === 'v2'
      ? okData(name)
      : refused();
  }, { session: lateLandingSession(refreshGate2, counts2), foregroundRefreshWaitMs: 20 });
  const pending2 = svc2.getStreams('ABCDEFGHIJK');
  await iosStarted2.promise;
  refreshGate2.resolve(sessionOf('v2'));
  await flush();
  iosGate2.resolve();
  const second = await pending2;
  assert.equal(second.payload.streams.video[0].itag, 299, 'the producer answered');
  assert.deepEqual(seen2.filter(([name]) => name === 'IOS'), [['IOS', 'v1']],
    'the started IOS fetch kept its resolved session');
  assert.deepEqual(
    seen2.filter(([name]) => name === 'IOS_PRODUCER'),
    [['IOS_PRODUCER', 'v2']],
    'the unstarted producer adopted the landed session'
  );
  assert.equal(counts2.foreground, 1, 'one foreground replacement, no second');
  await waitFor(() => counts2.background === 1, 'the background replacement ask');
});

test('one session resolution serves the whole round', async () => {
  // The provider would hand a different session to every
  // resolution; the round resolves once and every route,
  // the IOS replacement included, fetches on that session.
  let resolutions = 0;
  const session = {
    get: async () => sessionOf(`v${++resolutions}`),
    refresh: async (old) => old,
  };
  const seen = [];
  const { svc } = recordingService(
    async (id, name, sess) => {
      seen.push(sess?.visitorId);
      return name === 'VISIONOS' ? refused() : okData(name);
    },
    { session }
  );
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(resolutions, 1, 'resolved once for the round');
  assert.deepEqual(seen, ['v1', 'v1', 'v1'], 'main routes and IOS share the session');
});

test('VISIONOS 404 (gone) with ANDROID_VR refused -> IOS still gets its chance', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return gone();
    if (name === 'ANDROID_VR') return refused();
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(called.includes('IOS')); // only both-main-routes-404 proves the video is gone
  assert.equal(payload.streams.video[0].itag, 137); // IOS answered
  assert.ok(!called.includes('IOS_PRODUCER'));
});

test('total refusal arms the cooldown: the next request skips session-replacement retries', async () => {
  const { refreshes, session } = countedSession((counter) => `v${counter.foreground + 1}`);
  const { svc, called: fetches } = recordingService(async (id, name) => {
    return refused();
  }, { session, refusalCooldownMs: 60_000 });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const refreshesAfterFirst = refreshes.foreground;
  assert.ok(refreshesAfterFirst > 0); // the first request did retry on refreshed sessions
  fetches.length = 0;
  // A different video: the first video's failures are failure-cached
  // for 15s, so only a fresh video proves the cooldown itself (not
  // the failure cache) is what suppresses the retry loop.
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  assert.equal(refreshes.foreground, refreshesAfterFirst); // no further foreground session churn during the cooldown
  // ...but every client still gets its one attempt, so a recovered
  // egress is picked up on the very next request.
  assert.deepEqual(fetches.sort(), ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
});

test('cooldown does not block recovery: first attempts still run and can succeed', async () => {
  let refusing = true;
  const svc = makeService(async (id, name) => {
    if (refusing) return refused();
    return okData(name);
  }, { refusalCooldownMs: 60_000 });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  refusing = false;
  // A different video (the first is failure-cached): its first
  // attempts run during the cooldown and succeed at once.
  const { payload } = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('a partial refusal (payload still built) does not arm the cooldown', async () => {
  let allRefuse = false;
  const { refreshes, session } = countedSession(
    (tally) => `v${tally.foreground + tally.background + 8}`
  );
  const svc = makeService(async (id, name) => {
    if (allRefuse || name === 'VISIONOS') return refused();
    return okData(name); // ANDROID_VR and the IOS fallback answer: a payload is built
  }, { session, refusalCooldownMs: 60_000 });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.payload.streams.video[0].itag, 137); // IOS took VISIONOS's place immediately
  // The refused session is replaced in the background, never as a
  // retry the payload waits for. (The once-a-minute cap is the
  // session provider's per-slot throttle, tested in session.test.js;
  // this stub counts every ask.)
  await waitFor(() => refreshes.foreground + refreshes.background === 1, 'background session replacement');
  await svc.getStreams('LMNOPQRSTUV');
  await waitFor(() => refreshes.foreground + refreshes.background === 2, 'background replacement asked again');
  // No cooldown was armed: a later all-refuse round still spends
  // session-replacement retries.
  allRefuse = true;
  await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 403);
  assert.ok(refreshes.foreground + refreshes.background > 2, 'refresh retries still run after a partial refusal');
});

test('ANDROID_VR down, VISIONOS OK -> degraded payload, no error, no IOS fetch', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'ANDROID_VR') throw httpError(502, 'boom');
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137]); // VISIONOS alone
  assert.ok(!called.includes('IOS'));
});

test('concurrent requests for the same video share one upstream round', async () => {
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const { svc, called } = recordingService(async (id, name) => {
    await gate; // keep both rounds in flight until both have started
    return okData(name);
  });
  const pending = Promise.all([
    svc.getStreams('ABCDEFGHIJK'),
    svc.getStreams('ABCDEFGHIJK'),
    svc.getStreams('LMNOPQRSTUV'),
  ]);
  await waitFor(() => called.length >= 4, 'both upstream rounds to start');
  await realSleep(500); // a duplicate round, if one were fired, would show up here
  assert.equal(called.length, 4);
  release();
  const [a, b, c] = await pending;
  assert.equal(a.payload, b.payload); // same shared round, not two fetches
  assert.notEqual(a.payload, c.payload);
  // Coalesced subscribers share the round's body-cache deadline
  // and sequence exactly; the other video's round has its own.
  assert.equal(a.bodyCacheUntilAt, b.bodyCacheUntilAt);
  assert.equal(a.roundSeq, b.roundSeq);
  assert.notEqual(a.roundSeq, c.roundSeq);
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'ANDROID_VR', 'VISIONOS', 'VISIONOS']); // 2 videos x 2 main routes
});

test('VISIONOS 404 while the rest refuse -> cooldown arms and 403 surfaces', async () => {
  const { refreshes, session } = countedSession((counter) => `v${counter.foreground + 1}`);
  const svc = makeService(async (id, name) => {
    if (name === 'VISIONOS') return gone();
    return refused();
  }, { session, refusalCooldownMs: 60_000 });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const afterFirst = refreshes.foreground;
  // A different video, so no per-video failure-cache entry can
  // explain it: only the cooldown can be suppressing the
  // session-replacement retries here.
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  assert.equal(refreshes.foreground, afterFirst); // cooldown: no session-replacement retries
});

test('a lone refusal among other failures does not arm the cooldown', async () => {
  const { refreshes, session } = countedSession((counter) => `v${counter.foreground + 1}`);
  const svc = makeService(async (id, name) => {
    if (name === 'VISIONOS') return refused();
    return gone();
  }, { session, refusalCooldownMs: 60_000 });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const afterFirst = refreshes.foreground;
  assert.ok(afterFirst > 0);
  // A different video, so no per-video failure-cache entry can
  // explain the outcome: if a cooldown had armed, the retries
  // would be suppressed here too.
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  assert.ok(refreshes.foreground > afterFirst); // retries still happen: no cooldown
});

test('cached flag is HIT only when every needed fetch came from cache', async () => {
  const svc = makeService(async (id, name) => okData(name));
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.cached, false);
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(second.cached, true);
});

test('a failed fresh fetch makes the response a cache MISS even if the rest was cached', async () => {
  // VISIONOS is already in the response cache; ANDROID_VR has no entry, so
  // its failure is a fresh upstream fetch and the response is a
  // MISS despite the cached half.
  const cache = makeCache(60_000);
  cache.set('visionos:ABCDEFGHIJK', okData('VISIONOS'), { ttlMs: 60_000, storedAt: nowMs() });
  const svc = makeService(async (id, name) => {
    if (name === 'ANDROID_VR') throw httpError(502, 'boom');
    return okData(name);
  }, { cache });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.cached, false);
  // The repeat spends no upstream fetch at all (VISIONOS from the
  // response cache, ANDROID_VR's failure from the failure cache): a HIT.
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(second.cached, true);
});

test('ANDROID_VR refuses but VISIONOS answers -> payload at once, session replaced in the background', async () => {
  const { refreshes, session } = countedSession();
  const svc = makeService(async (id, name) => {
    if (name === 'ANDROID_VR') return refused();
    return okData(name);
  }, { session });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137]);
  await waitFor(() => refreshes.background === 1, 'background session replacement');
});

test('failed client fetches are failure-cached: repeats spend no upstream fetch', async () => {
  // Session replacement never lands (it hands the same session
  // back), so nothing deletes the failure entry early:
  // this test isolates the failure-cache window itself. The
  // replacement-lands case is covered separately below.
  const session = sessionStub({ refreshVisitorId: () => null });
  const { svc, called } = recordingService(
    visionosRefusedOthersOk,
    { session, failureCacheMs: 800, longFailureCacheMs: 60_000 }
  );
  await svc.getStreams('ABCDEFGHIJK');
  const afterFirst = called.length;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.length, afterFirst); // VISIONOS failure + IOS/ANDROID_VR successes all cached
  assert.equal(second.cached, true);
  assert.equal(second.payload.streams.video[0].itag, 137);
  // Once the failure window lapses, recovery is picked up: the
  // failed client is fetched again.
  await waitFor(async () => {
    await realSleep(20);
    await svc.getStreams('ABCDEFGHIJK');
    return called.length > afterFirst;
  }, 'the failed client to be refetched after the failure window');
  assert.ok(called.length > afterFirst, 'failed client refetched after the failure window');
});

test('partial refusal: background session replacement never blocks the payload', async () => {
  const refreshArgs = [];
  const session = {
    get: async () => sessionOf('v1'),
    refresh: (old) => {
      refreshArgs.push(old.visitorId);
      if (refreshArgs.length === 1) return new Promise(() => {}); // replacement hangs
      return Promise.resolve(sessionOf('v1')); // later, no landing: neither may surface
    },
  };
  const svc = makeService(visionosRefusedOthersOk, { session });
  const first = await raceTimeout(svc.getStreams('ABCDEFGHIJK'), 4000, 'still-pending');
  assert.notEqual(first, 'still-pending', 'payload is not held back for the background replacement');
  assert.equal(first.payload.streams.video[0].itag, 137);
  await waitFor(() => refreshArgs.length === 1, 'background replacement to start');
  assert.deepEqual(refreshArgs, ['v1']); // the refused session is the one replaced

  // A later partial refusal asks again (the per-slot once-a-minute
  // throttle lives in session.js); a replacement that does not
  // land must not surface on the response.
  const second = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(second.payload.streams.video[0].itag, 137);
  await waitFor(() => refreshArgs.length === 2, 'background replacement asked again');
  // Let that replacement land: it resolves at once, so its
  // landing is microtasks a flush drains; a failure surfacing
  // from it would fail this test, not a later one.
  await flush();
});

test('retry backoff sleeps happen in order before each session replacement', async () => {
  // Timed on the monotonic clock, as src/clock.js times
  // its own stamps: a wall-clock step mid-test could
  // shrink a measured backoff below its lower bound (or
  // stretch a reversed one past it), and neither says
  // anything about the sleep order judged here.
  const started = performance.now();
  const order = [];
  const refreshAts = [];
  let version = 1;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      order.push('refresh');
      refreshAts.push(performance.now() - started);
      return sessionOf(`v${++version}`);
    },
  };
  const svc = makeService(async (id, name, session) => {
    if (!order.includes('fetch')) order.push('fetch');
    if (session?.visitorId !== 'v3') return refused();
    return okData(name);
  }, { session, retryDelaysMs: [30, 300] });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  // No wall-clock upper bound on the first attempt: how soon it
  // runs is the scheduler's business. The lower bounds stay: a
  // backoff sleep cannot elapse early. Distinct delays pin the
  // order: reversed, the gap would be the 30ms sleep.
  assert.ok(
    order.indexOf('fetch') !== -1 && order.indexOf('fetch') < order.indexOf('refresh'),
    `first attempt precedes session replacement, order: ${order}`
  );
  assert.equal(refreshAts.length, 2, `two replacements, refreshed at ${refreshAts}ms`);
  assert.ok(refreshAts[0] >= 15, `first backoff precedes replacement, refreshed at ${refreshAts[0]}ms`);
  assert.ok(
    refreshAts[1] - refreshAts[0] >= 250,
    `second backoff is the longer delay, refreshed at ${refreshAts}ms`
  );
});

test('a session replacement resolving to null spends no retry fetch', async () => {
  // refresh() may resolve to null (session.js contract):
  // there is no replacement session to retry with, so the
  // retry loop stops instead of adopting the null and
  // spending another main-route wave session-less.
  let foregroundRefreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async (old, options) => {
      if (!options?.background) foregroundRefreshes++;
      return null;
    },
  };
  const { svc, called } = recordingService(async () => refused(), { session });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.equal(foregroundRefreshes, 1, 'the retry loop asked for one replacement');
  assert.equal(called.filter((n) => n === 'VISIONOS').length, 1, 'no VISIONOS retry fetch after the null replacement');
  assert.equal(called.filter((n) => n === 'ANDROID_VR').length, 1, 'no ANDROID_VR retry fetch after the null replacement');
});

test('AbortSignal: one coalesced subscriber leaving keeps the round, all leaving aborts upstream', async () => {
  const seen = []; // { id, signal }
  const gates = new Map();
  const gateFor = (id) => {
    if (!gates.has(id)) {
      const { promise, resolve: release } = Promise.withResolvers();
      gates.set(id, { promise, release });
    }
    return gates.get(id);
  };
  const svc = makeService(async (id, name, session, { signal }) => {
    seen.push({ id, signal });
    await Promise.race([
      gateFor(id).promise,
      new Promise((resolve, reject) => {
        if (!signal) return;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    ]);
    return okData(name);
  });
  const settle = (p) => p.then((v) => ({ value: v }), (e) => ({ error: e }));
  const isAbort = (e) => e && (e.name === 'AbortError' || /abort/i.test(e.message || ''));
  try {
    // Two subscribers, one leaves: only that subscriber rejects.
    const c1 = new AbortController();
    const c2 = new AbortController();
    const s1 = settle(svc.getStreams('ABCDEFGHIJK', { signal: c1.signal }));
    const s2 = settle(svc.getStreams('ABCDEFGHIJK', { signal: c2.signal }));
    await waitFor(() => seen.filter((x) => x.id === 'ABCDEFGHIJK').length === 2, 'upstream round to start');
    assert.ok(seen.every((x) => x.signal instanceof AbortSignal), 'fetchPlayer receives an AbortSignal');
    c1.abort();
    const left = await raceTimeout(s1, 4000, 'still-pending');
    assert.ok(isAbort(left.error), `departing subscriber rejects with AbortError, got ${JSON.stringify(left)}`);
    assert.ok(
      seen.filter((x) => x.id === 'ABCDEFGHIJK').every((x) => !x.signal.aborted),
      'upstream round survives while a subscriber remains'
    );
    gateFor('ABCDEFGHIJK').release();
    const stayed = await s2;
    assert.equal(stayed.value.payload.streams.video[0].itag, 137);

    // Both subscribers leave: the upstream round itself is aborted.
    const c3 = new AbortController();
    const c4 = new AbortController();
    const s3 = settle(svc.getStreams('LMNOPQRSTUV', { signal: c3.signal }));
    const s4 = settle(svc.getStreams('LMNOPQRSTUV', { signal: c4.signal }));
    await waitFor(() => seen.filter((x) => x.id === 'LMNOPQRSTUV').length === 2, 'second round to start');
    c3.abort();
    c4.abort();
    await waitFor(
      () => seen.filter((x) => x.id === 'LMNOPQRSTUV').every((x) => x.signal?.aborted),
      'upstream abort once every subscriber left'
    );
    assert.ok(isAbort((await s3).error));
    assert.ok(isAbort((await s4).error));

    // An already-aborted caller spends no upstream fetch at all.
    const before = seen.length;
    const dead = new AbortController();
    dead.abort();
    const outcome = await raceTimeout(
      settle(svc.getStreams('MNOPQRSTUVW', { signal: dead.signal })),
      4000,
      'still-pending'
    );
    assert.ok(isAbort(outcome.error));
    await realSleep(150);
    assert.equal(seen.length, before);
  } finally {
    for (const g of gates.values()) g.release();
  }
});

test('an OK response with zero formats is a failure: fallback runs, never response-cached, never "gone"', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (id === 'ABCDEFGHIJK' && name === 'VISIONOS') return okAnswer([]);
    if (id === 'LMNOPQRSTUV' && (name === 'VISIONOS' || name === 'ANDROID_VR')) return okAnswer([]);
    if (id === 'MNOPQRSTUVW') return okAnswer([]);
    return okData(name);
  }, { failureCacheMs: 60_000, longFailureCacheMs: 60_000 });

  // VISIONOS empty but ANDROID_VR answers: IOS takes VISIONOS's place.
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [137, 248]);
  assert.equal(called.filter((n) => n === 'IOS').length, 1);
  // The empty response was not response-cached as a success (IOS
  // ran above); the failure is failure-cached like any other, so a
  // repeat inside the window spends no upstream fetch at all.
  const snapshot = called.length;
  const repeat = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.length, snapshot);
  assert.equal(repeat.cached, true);
  assert.deepEqual(repeat.payload.streams.video.map((v) => v.itag), [137, 248]);

  // Both main routes empty is not a gone video: IOS still gets its
  // chance and the IOS_PRODUCER stays unspent.
  const second = await svc.getStreams('LMNOPQRSTUV');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137]);
  assert.equal(called.filter((n) => n === 'IOS_PRODUCER').length, 0);

  // Every source empty: the IOS_PRODUCER is tried and the request
  // fails with the empty-answer 502, not a gone-video 404.
  await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 502);
  assert.equal(called.filter((n) => n === 'IOS_PRODUCER').length, 1);
});

test('abort during the retry backoff stops the round; a session failure surfaces untouched', async () => {
  // Both main routes refuse, so the round enters the backoff sleep
  // before replacing the session. Disconnecting there must end
  // the round at once: no session replacement, no retry fetch.
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(async () => refused(), { session, retryDelaysMs: [5_000, 5_000] });
  const controller = new AbortController();
  const pending = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  pending.catch(() => {});
  await waitFor(() => called.length === 2, 'first refusal round');
  await realSleep(30); // the round is now inside the backoff sleep
  const abortedAt = Date.now();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(Date.now() - abortedAt < 4_000, 'the backoff sleep is cut short by the disconnect');
  await realSleep(150);
  assert.equal(refreshes.foreground, 0, 'no foreground session replacement after disconnect');
  assert.equal(refreshes.background, 1, 'the recorded refusals still earn one background replacement');
  assert.equal(called.length, 2, 'no retry fetch after disconnect');

  // A session provider failure is not dressed as an upstream
  // answer: the same error object surfaces.
  const failure = new Error('session store down');
  const broken = makeService(async () => refused(), {
    session: {
      get: async () => {
        throw failure;
      },
      refresh: async () => sessionOf('v2'),
    },
  });
  await assert.rejects(() => broken.getStreams('ABCDEFGHIJK'), (e) => e === failure);
});

test('disconnect during the retry fetch keeps the completed refusals', async () => {
  // Both main routes refuse fresh (provisional window armed),
  // the session is replaced, and the disconnect lands while
  // the retry fetches are in flight. Their abort outcomes
  // state no outward status, so they must not erase the
  // completed refusals: finalization still asks for the
  // background replacement, and the final tally keeps the
  // provisional window, so a probe round's retry is
  // suppressed inside it.
  // The background replacement lands nowhere, so the probe
  // below still runs on the retry session; it is told apart
  // by video id, not by session.
  const { refreshes, session } = countedThrottledBackgroundSession();
  const { svc, called } = recordingService(
    async (id, name, session, { signal }) => {
      if (id === 'ABCDEFGHIJK' && session?.visitorId === 'v2') {
        // The retry fetch hangs until disconnect, then rejects
        // as the real player fetch does on abort.
        await hangOnAbort(signal);
      }
      return refused();
    },
    { session, refusalCooldownMs: 60_000 }
  );
  const controller = new AbortController();
  const pending = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  pending.catch(() => {});
  await waitFor(() => called.length === 4, 'retry fetches to be in flight');
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  // The departing subscriber rejects before the round itself
  // finalizes; wait for finalization's background ask.
  await waitFor(
    () => refreshes.background === 1,
    'background replacement for the completed refusals',
    2_000
  );
  assert.equal(refreshes.foreground, 1, 'the retry spent its one foreground replacement');
  // Probe a different video (the first is tombstoned and
  // failure-cached): its refusals spend no retry inside the
  // kept provisional window.
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  assert.equal(refreshes.foreground, 1, 'provisional window kept: the probe retry is suppressed');
});

test('both main routes 404 but IOS answers whole -> payload, complete set (kids)', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'IOS') return okData(name);
    return gone();
  });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(result.payload.streams.video[0].itag, 137, 'IOS payload answers');
  assert.equal(called.filter((n) => n === 'IOS').length, 1);
  assert.ok(!called.includes('IOS_PRODUCER'));

  // Symmetric: ANDROID_VR whole while VISIONOS and IOS both 404.
  const vrOnly = makeService(async (id, name) => {
    if (name === 'ANDROID_VR') return okData(name);
    return gone();
  });
  const vrResult = await vrOnly.getStreams('ABCDEFGHIJK');
  assert.equal(vrResult.payload.streams.video[0].itag, 248);

  // And a whole VISIONOS beside an ANDROID_VR 404 needs no IOS.
  const vosOnly = makeService(async (id, name) => {
    if (name === 'VISIONOS') return okData(name);
    return gone();
  });
  const vosResult = await vosOnly.getStreams('ABCDEFGHIJK');
  assert.equal(vosResult.payload.streams.video[0].itag, 137);
});

test('both main routes and IOS 404 -> gone is failure-cached, IOS tried once, IOS_PRODUCER never', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    return gone();
  });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 404);
  assert.equal(called.filter((n) => n === 'IOS').length, 1, 'IOS tried exactly once');
  const afterFirst = called.length;
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), { code: 404, cached: true });
  assert.equal(called.length, afterFirst, 'repeat replays the gone failure cache');
  assert.ok(!called.includes('IOS_PRODUCER'));

  // Every attempted route 404 with its own message: the
  // first in route priority order surfaces, not the last
  // attempted.
  const distinct = makeService(async (id, name) => gone(`${name} gone`));
  await rejectsCodeMessage(() => distinct.getStreams('ABCDEFGHIJK'), 404, 'VISIONOS gone');
});

test('known playability statuses keep their dispositions', async () => {
  // ERROR and LIVE_STREAM_OFFLINE are known-unplayable like
  // UNPLAYABLE, not unknown (502): both main routes 404, so the
  // one IOS attempt is spent and IOS_PRODUCER is not.
  // CONTENT_CHECK_REQUIRED and AGE_VERIFICATION_REQUIRED are
  // age restrictions by status alone, no reason text needed:
  // 403 from the main routes, with no fallback. Neither kind
  // earns a session-replacement retry.
  for (const [status, code, calledNames] of [
    ['ERROR', 404, ['ANDROID_VR', 'IOS', 'VISIONOS']],
    ['LIVE_STREAM_OFFLINE', 404, ['ANDROID_VR', 'IOS', 'VISIONOS']],
    ['CONTENT_CHECK_REQUIRED', 403, ['ANDROID_VR', 'VISIONOS']],
    ['AGE_VERIFICATION_REQUIRED', 403, ['ANDROID_VR', 'VISIONOS']],
  ]) {
    const { refreshes, session } = countedSession();
    const { svc, called } = recordingService(
      async (id, name) => {
        return { playabilityStatus: { status } };
      },
      { session }
    );
    await rejectsCodeMessage(
      () => svc.getStreams('ABCDEFGHIJK'), code, `playability: ${status}`, status);
    assert.deepEqual(called.sort(), calledNames, status);
    assert.deepEqual(refreshes, { foreground: 0, background: 0 }, status);
  }
});

test('age-restricted answer -> 403 with no retry, fallback or cooldown', async () => {
  const called = [];
  const { refreshes, session } = countedSession(
    (tally) => `v${tally.foreground + tally.background + 1}`
  );
  const svc = makeService(
    async (id, name, session) => {
      called.push(`${id}:${name}`);
      if (id === 'ABCDEFGHIJK') {
        return refused('Sign in to confirm your age');
      }
      // A plain refusal on the next video: its retry loop must
      // still run, proving the age answer armed no cooldown.
      if (session?.visitorId === 'v1') {
        return refused();
      }
      return okData(name);
    },
    { session, refusalCooldownMs: 60_000 }
  );
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.deepEqual(
    called.sort(),
    ['ABCDEFGHIJK:ANDROID_VR', 'ABCDEFGHIJK:VISIONOS'],
    'no IOS or IOS_PRODUCER fallback for an age restriction'
  );
  assert.deepEqual(refreshes, { foreground: 0, background: 0 }, 'no session-replacement retry for an age restriction');
  const { payload } = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(payload.streams.video[0].itag, 137, 'retry loop still runs: no cooldown armed');
  assert.ok(refreshes.foreground + refreshes.background > 0);
});

test('a restricted answer mixed with a refusal earns no session-replacement retry', async () => {
  // One main route restricted, the other plainly refused: the
  // refusal alone would earn the retry loop, but replacing the
  // session cannot lift the restriction, so no foreground
  // refresh, no retry fetch and no fallback is spent on either
  // mixture. The refusal itself still earns the background
  // replacement a failed round gets.
  for (const [id, restricted, code] of [
    ['ABCDEFGHIJK', { status: 'AGE_VERIFICATION_REQUIRED', reason: 'age' }, 403],
    ['LMNOPQRSTUV', { status: 'UNPLAYABLE', reason: 'not available in your country' }, 404],
  ]) {
    const { refreshes, session } = countedSession();
    const { svc, called } = recordingService(
      async (videoId, name) => {
        return name === 'VISIONOS' ? { playabilityStatus: restricted } : refused();
      },
      { session }
    );
    // The restriction surfaces, not the refusal beside it.
    await rejectsCode(() => svc.getStreams(id), code);
    assert.deepEqual(called.sort(), ['ANDROID_VR', 'VISIONOS'], `${id}: main routes only, once each`);
    assert.equal(refreshes.foreground, 0, `${id}: no foreground session replacement for a mixed restriction`);
    assert.equal(refreshes.background, 1, `${id}: the refusal beside the restriction is replaced in the background`);
  }
});

test('region-restricted answer -> 404, IOS tried once as for any both-main-routes 404', async () => {
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(
    async (id, name) => {
      return gone('This video is not available in your country');
    },
    { session }
  );
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 404);
  // Both main routes answered 404, so the gone/kids rule spends
  // its one IOS attempt; IOS_PRODUCER and session-replacement
  // retries are not spent on a restricted answer.
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);
  assert.deepEqual(refreshes, { foreground: 0, background: 0 });
});

test('restriction wording classifies uniformly on any non-OK status', async () => {
  // Age and region wording have the same activation rule:
  // neither is gated on one status, and age is judged first
  // when both appear. The outward code then decides the
  // usual path (403: main routes only; 404: the one IOS try).
  for (const [playabilityStatus, code, calledNames] of [
    [{ status: 'UNPLAYABLE', reason: 'Sign in to confirm your age' }, 403, ['ANDROID_VR', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'not available in your region' }, 404, ['ANDROID_VR', 'IOS', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'age-restricted in your country' }, 403, ['ANDROID_VR', 'VISIONOS']],
    [{ status: 'LOGIN_REQUIRED', reason: 'not available in your country' }, 404, ['ANDROID_VR', 'IOS', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'inappropriate content' }, 403, ['ANDROID_VR', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'region-restricted' }, 404, ['ANDROID_VR', 'IOS', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'This video is unavailable', subreason: 'SIGN IN TO CONFIRM YOUR AGE' }, 403, ['ANDROID_VR', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'This video is unavailable', subreason: 'NOT AVAILABLE IN YOUR REGION' }, 404, ['ANDROID_VR', 'IOS', 'VISIONOS']],
  ]) {
    const { svc, called } = recordingService(async (id, name) => {
      return { playabilityStatus };
    });
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), code, JSON.stringify(playabilityStatus));
    assert.deepEqual(called.sort(), calledNames, JSON.stringify(playabilityStatus));
  }
  // A phrase split across reason and subreason is not a
  // stated phrase in either part: unknown, not restricted.
  const split = makeService(async () => ({
    playabilityStatus: { status: 'SOME_NEW_STATUS', reason: 'confirm your', subreason: 'age' },
  }));
  await assert.rejects(
    () => split.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message === 'confirm your age' && !e.restricted
  );
});

test('a restricted answer takes the gone failure window, and bounds a partial body by it', async () => {
  // Both main routes age-restricted: the repeat after the plain
  // failure window still replays the failure cache, because a
  // restriction is stable like gone.
  const { svc, called } = recordingService(async () => ageRestricted(), { failureCacheMs: 200, longFailureCacheMs: 5_000 });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const afterFirst = called.length;
  await realSleep(300); // past the plain window, inside the gone window
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), { code: 403, cached: true });
  assert.equal(called.length, afterFirst, 'no re-fetch inside the gone-length window');

  // Beside a live but incomplete source, the partial body's
  // deadline follows that same window instead of the plain
  // partial span: re-running the round sooner would only replay
  // the restriction.
  const partialSvc = makeService(
    async (id, name) => {
      if (name === 'VISIONOS') {
        return ageRestricted();
      }
      return videoOnlyData(name); // video-only: the set stays partial
    },
    { failureCacheMs: 200, longFailureCacheMs: 5_000 }
  );
  const partial = await partialSvc.getStreams('ABCDEFGHIJK');
  assert.ok(
    partial.bodyCacheUntilAt - nowMs() > 200 &&
      partial.bodyCacheUntilAt - nowMs() <= 5_000,
    `partial deadline follows the restricted window: ${partial.bodyCacheUntilAt - nowMs()}`
  );
});

test('an expired source beside refusals surfaces the refusal and arms the cooldown', async () => {
  // ANDROID_VR answered from cache but expired by payload time;
  // VISIONOS and IOS freshly refuse. The refusal surfaces by
  // the usual priority, and earns the background replacement
  // and the cooldown tally.
  const cache = makeCache(60_000);
  cache.set('android_vr:ABCDEFGHIJK', okData('ANDROID_VR', '1'), { storedAt: nowMs() - 2_000, ttlMs: 60_000 });
  const { refreshes, session } = countedSession();
  const called = [];
  const svc = makeService(
    async (id, name) => {
      called.push(`${id}:${name}`);
      return refused();
    },
    { cache, session, refusalCooldownMs: 60_000 }
  );
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.deepEqual(called.sort(), ['ABCDEFGHIJK:IOS', 'ABCDEFGHIJK:VISIONOS']);
  assert.deepEqual(refreshes, { foreground: 0, background: 1 }, 'one background replacement for the refused session');
  // The tally armed the cooldown: the next video's refusals
  // spend no foreground retry loop (each client once); the
  // payload-less round still earns its one background
  // replacement.
  called.length = 0;
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  assert.deepEqual(called.sort(), [
    'LMNOPQRSTUV:ANDROID_VR',
    'LMNOPQRSTUV:IOS',
    'LMNOPQRSTUV:IOS_PRODUCER',
    'LMNOPQRSTUV:VISIONOS',
  ]);
  assert.deepEqual(
    refreshes,
    { foreground: 0, background: 2 },
    'cooldown suppressed the retry loop; only the background replacement was spent'
  );
});

test('playability text is as stated; textless parts state nothing', async () => {
  const check = (playabilityStatus, code, message) =>
    rejectsCodeMessage(
      () => makeService(async () => ({ playabilityStatus })).getStreams('ABCDEFGHIJK'),
      code, message, JSON.stringify(playabilityStatus));
  // Reason and subreason are joined as stated; a part with no
  // text in it (empty or whitespace-only) contributes nothing,
  // so the message is never blank.
  await check({ status: 'LOGIN_REQUIRED', reason: '   ', subreason: '\t' },
    403, 'playability: LOGIN_REQUIRED');
  await check({ status: 'LOGIN_REQUIRED', reason: '  ', subreason: ' real sub ' },
    403, ' real sub ');
  // Empty reason and subreason state nothing: the status alone
  // is the message. A textless or non-string status is unknown.
  await check({ status: 'LOGIN_REQUIRED', reason: '', subreason: '' },
    403, 'playability: LOGIN_REQUIRED');
  await check({ status: '  ', reason: '  ' }, 502, 'playability: unknown');
  await check({ status: '', reason: '' }, 502, 'playability: unknown');
  await check({ status: 'UNPLAYABLE', reason: '  ' }, 404, 'playability: UNPLAYABLE');
  // Restriction text with surrounding spaces still restricts:
  // no retry round is spent on it (two main routes only), and
  // the message is kept as stated.
  const { svc: restricted, called } = recordingService(async () => refused(' Sign in to confirm your age '));
  await rejectsCodeMessage(
    () => restricted.getStreams('ABCDEFGHIJK'), 403, ' Sign in to confirm your age ');
  assert.equal(called.length, 2, 'a restriction earns no session-replacement retry');
});

test('a total refusal earns background replacement, and its landing deletes the entries', async () => {
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(async () => refused(), { session });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.equal(refreshes.foreground, 2, 'the retry loop spent its two replacements');
  assert.equal(refreshes.background, 1, 'the failed round asks for one background replacement');
  const afterFirst = called.length;
  await flush(); // the background landing deletes the entries
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.ok(called.length > afterFirst, 'repeat re-fetches instead of replaying the deleted entries');
});

test('no session resolved: the retry loop breaks before the dead backoff', async () => {
  let refreshes = 0;
  const session = {
    get: async () => null,
    refresh: async () => {
      refreshes++;
      return sessionOf('v2');
    },
  };
  const { svc, called } = recordingService(async () => refused(), { session, retryDelaysMs: [5_000, 5_000] });
  const startedAt = Date.now();
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.ok(Date.now() - startedAt < 4_000, 'no backoff sleep was spent with nothing to replace');
  assert.equal(refreshes, 0, 'no session replacement was asked for');
  assert.equal(called.length, 4, 'each client once, no retry fetch');
});

// One main route throws internally while its answer is
// judged (a null player answer, outside the fetch
// boundary) and the other refuses fresh; whichever lands
// second, the internal error is that route's no-status
// failure, exactly as one thrown inside the fetch: the
// sibling refusal still retries, IOS still answers, and
// finalization still sees the completed refusal, so it
// earns its background session replacement. The delayed
// route is the one named: delaying VISIONOS lets the
// sibling complete first, delaying ANDROID_VR lands the
// internal error first and the refusal second.
const internalErrorRound = async (delayed, label) => {
  const { refreshes, session } = countedSession();
  const svc = makeService(
    async (id, name) => {
      if (name === delayed) await realSleep(50);
      if (name === 'VISIONOS') return null;
      return name === 'ANDROID_VR' ? refused() : okData(name);
    },
    { session }
  );
  const realError = console.error;
  const logged = [];
  console.error = (e) => logged.push(e);
  let payload;
  try {
    ({ payload } = await svc.getStreams('ABCDEFGHIJK'));
  } finally {
    console.error = realError;
  }
  assert.equal(payload.streams.video[0].itag, 137, 'IOS answers past the internal error');
  assert.equal(refreshes.background, 1, label);
  assert.equal(logged.length, 1, 'the hidden internal error is recorded once');
  assert.ok(logged[0] instanceof TypeError);
};

for (const [name, delayed, label] of [
  ['an internal error on one main route does not hide its sibling outcome',
    'VISIONOS', 'the completed sibling refusal earns background replacement'],
  ['an internal error landing before its sibling does not hide the sibling outcome',
    'ANDROID_VR', 'the late-landing sibling refusal earns background replacement'],
]) {
  test(name, async () => { await internalErrorRound(delayed, label); });
}

test('an internal error beside an answering sibling is a partial result', async () => {
  // VISIONOS's answer throws when judged; ANDROID_VR
  // answers and IOS replaces VISIONOS, as for any other
  // route failure. Where in the attempt the error happened
  // does not turn the round into a 500.
  const { svc, called } = recordingService(async (id, name) =>
    name === 'VISIONOS' ? null : okData(name)
  );
  const realError = console.error;
  const logged = [];
  console.error = (e) => logged.push(e);
  let payload;
  try {
    ({ payload } = await svc.getStreams('ABCDEFGHIJK'));
  } finally {
    console.error = realError;
  }
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137, 248]);
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);
  assert.equal(logged.length, 1, 'the hidden internal error is recorded once');
});

test('every route throwing internally surfaces the first in route order', async () => {
  // Each route's answer throws internally with its own
  // error when judged, fallbacks included: no route is
  // skipped for an internal error, and with nothing else
  // standing the first no-status failure in route priority
  // order (VISIONOS) is the one thrown; the rest are
  // recorded as hidden.
  const internal = (message) =>
    Object.defineProperty({}, 'videoDetails', {
      get() {
        throw new Error(message);
      },
    });
  const { svc, called } = recordingService(async (id, name) =>
    internal(`${name} internal`)
  );
  const realError = console.error;
  const logged = [];
  console.error = (e) => logged.push(e);
  try {
    await assert.rejects(
      () => svc.getStreams('ABCDEFGHIJK'),
      (e) => e.message === 'VISIONOS internal' && e.code === undefined
    );
  } finally {
    console.error = realError;
  }
  assert.deepEqual(
    called.sort(),
    ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS'],
    'every route ran'
  );
  assert.deepEqual(
    logged.map((e) => e.message).sort(),
    ['ANDROID_VR internal', 'IOS internal', 'IOS_PRODUCER internal']
  );
});

test('an abort round records the internal error hidden beside it', async () => {
  // VISIONOS fails internally at once; ANDROID_VR hangs
  // until the disconnect aborts the round. The round
  // surfaces the abort alone, so the completed internal
  // failure beside it surfaces nowhere -- exactly as beside
  // a usable sibling, it is recorded once, not hidden by
  // the abort ending the round before assembly.
  const svc = makeService(async (id, name, session, options) => {
    if (name === 'VISIONOS') throw new Error('visionos internal error');
    return hangOnAbort(options.signal);
  });
  const realError = console.error;
  const logged = [];
  console.error = (e) => logged.push(e);
  try {
    const controller = new AbortController();
    const pending = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
    await flush();
    controller.abort();
    await assert.rejects(pending, (e) => e.name === 'AbortError');
    // The subscriber settles at the abort; the hidden error
    // is recorded at the round's abort behind it, before
    // the round unwinds.
    await waitFor(() => logged.length === 1, 'the hidden internal error to be recorded');
  } finally {
    console.error = realError;
  }
  assert.deepEqual(logged.map((e) => e.message), ['visionos internal error']);
});

test('an abort round records its hidden internal error before unwinding', async () => {
  // The sibling fetch ignores the abort and stays in flight,
  // so the round cannot unwind: the hidden internal error
  // must already be recorded at the abort, not only in the
  // finalization behind the unwinding, which a shutdown
  // racing the disconnect could cut off. Both orders: the
  // internal error completing before the abort, and one
  // completing after it beside the still-held sibling.
  const realError = console.error;
  const logged = [];
  console.error = (e) => logged.push(e);
  try {
    const siblingGate = Promise.withResolvers();
    const svc = makeService(async (id, name) => {
      if (name === 'VISIONOS') throw new Error('visionos internal error');
      await siblingGate.promise;
      return okData(name);
    });
    const controller = new AbortController();
    const pending = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
    const rejection = assert.rejects(pending, (e) => e.name === 'AbortError');
    await flush();
    controller.abort();
    await flush();
    assert.deepEqual(
      logged.map((e) => e.message),
      ['visionos internal error'],
      'recorded at the abort, sibling still in flight'
    );
    siblingGate.resolve();
    await rejection;
    assert.equal(logged.length, 1, 'recorded once, not again at finalization');

    const internalGate = Promise.withResolvers();
    const siblingGate2 = Promise.withResolvers();
    const svc2 = makeService(async (id, name) => {
      if (name === 'VISIONOS') {
        await internalGate.promise;
        throw new Error('visionos internal error');
      }
      await siblingGate2.promise;
      return okData(name);
    });
    const controller2 = new AbortController();
    const pending2 = svc2.getStreams('ABCDEFGHIJK', { signal: controller2.signal });
    const rejection2 = assert.rejects(pending2, (e) => e.name === 'AbortError');
    await flush();
    controller2.abort();
    await flush();
    assert.equal(logged.length, 1, 'nothing recorded before the internal error lands');
    internalGate.resolve();
    await flush();
    assert.equal(logged.length, 2, 'recorded as it completes after the abort');
    siblingGate2.resolve();
    await rejection2;
    assert.equal(logged.length, 2, 'recorded once, not again at finalization');
  } finally {
    console.error = realError;
  }
});

test('an assembly throw after finalization finalizes the round once', async () => {
  // VISIONOS answers video-only from cache, ANDROID_VR
  // refuses fresh, and IOS complements the missing audio.
  // Shaping then throws on the cached source's title. The
  // round was already finalized before shaping, so the
  // catch must not finalize it again: the fresh refusal
  // earns exactly one background replacement. The error
  // surfaces as itself -- no outward status is fabricated
  // -- carrying the mixed round's cached judgment (false:
  // fresh answers stand beside the cached source).
  const cache = makeCache(60_000);
  const assemblyError = new Error('assembly broke');
  const data = videoOnlyData('VISIONOS');
  Object.defineProperty(data.videoDetails, 'title', {
    enumerable: false,
    get() {
      throw assemblyError;
    },
  });
  cache.set('visionos:ABCDEFGHIJK', data, { storedAt: nowMs(), ttlMs: 60_000 });
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(
    async (id, name) => (name === 'ANDROID_VR' ? refused() : okData(name)),
    { cache, session }
  );
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e === assemblyError && e.cached === false && e.code === undefined
  );
  assert.deepEqual(called, ['ANDROID_VR', 'IOS']);
  assert.equal(refreshes.background, 1, 'the fresh refusal earns one background replacement');
});

test('an assembly throw over only cached sources carries cached: true', async () => {
  // Both main routes answer from cache, so no fresh fetch
  // stands beside the cached sources: shaping's throw on
  // the cached title carries the all-cached judgment
  // (true), unlike the mixed round above.
  const cache = makeCache(60_000);
  const assemblyError = new Error('assembly broke');
  const data = okData('VISIONOS');
  Object.defineProperty(data.videoDetails, 'title', {
    enumerable: false,
    get() {
      throw assemblyError;
    },
  });
  cache.set('visionos:ABCDEFGHIJK', data, { storedAt: nowMs(), ttlMs: 60_000 });
  cache.set('android_vr:ABCDEFGHIJK', okData('ANDROID_VR'), { storedAt: nowMs(), ttlMs: 60_000 });
  const { svc, called } = recordingService(async (id, name) => okData(name), { cache });
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e === assemblyError && e.cached === true && e.code === undefined
  );
  assert.deepEqual(called, []);
});
