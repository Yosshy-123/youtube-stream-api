'use strict';
// Service orchestration tests with stubbed upstream + session provider:
// main-route/fallback routing, refusal handling and cache flags.

const test = require('node:test');
const assert = require('node:assert/strict');

const { httpError } = require('../src/errors');
const { nowMs } = require('../src/clock');
const { flush, realSleep, waitFor, raceTimeout, hangOnAbort, rejectsCode, rejectsCodeMessage, withFixedNow, withConsoleError } = require('../test-helpers/common');
const {
  okAnswer,
  audioFormat,
  okData,
  videoOnlyData,
  withHls,
  withoutHls,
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

test('all main routes OK -> merged payload, no refresh, no fallback fetch', async () => {
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(async (id, name) => okData(name), { session });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137, 248]); // VISIONOS + ANDROID_VR merged
  assert.equal(payload.hlsManifestUrl, 'https://x.googlevideo.com/hls.m3u8'); // VISIONOS states it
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

test('VISIONOS refuses -> ANDROID takes its place, then IOS for the missing HLS', async () => {
  const { svc, called } = recordingService(visionosRefusedOthersOk);
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  // ANDROID is the usual fallback; its whole set beside
  // ANDROID_VR still states no usable HLS, so IOS follows
  // as the HLS-missing fallback. Merge order is VISIONOS,
  // ANDROID, ANDROID_VR, IOS, IOS_PRODUCER.
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID', 'IOS']);
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [300, 248, 137]);
  // IOS states no manifest either in this answer shape:
  // the missing HLS alone does not spend the producer.
  assert.equal(payload.hlsManifestUrl, null);
});

test('ANDROID_VR-only audio (surround) is merged in next to VISIONOS audio', async () => {
  const audio = (itag, bitrate, url) => ({ itag, mimeType: 'audio/mp4; codecs="mp4a.40.2"', audioSampleRate: '48000', bitrate, url });
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return okAnswer([audio(251, 140_000, 'https://x.googlevideo.com/vos-251')]);
    if (name === 'ANDROID_VR') return okAnswer([audio(251, 140_000, 'https://x.googlevideo.com/vr-251'), audio(258, 380_000, 'https://x.googlevideo.com/vr-258')]);
    return videoOnlyData(name); // ANDROID/IOS group complement; audio merge is what is judged
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID', 'IOS']);
  assert.deepEqual(
    payload.streams.audio.map((a) => [a.itag, a.url]),
    [
      [258, 'https://x.googlevideo.com/vr-258'],
      [251, 'https://x.googlevideo.com/vos-251'], // shared itag keeps the VISIONOS copy
    ]
  );
});

test('every client refuses -> 403', async () => {
  const svc = makeService(async () => (refused()));
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
});

test('VISIONOS 404 but ANDROID_VR answers -> video exists, ANDROID takes VISIONOS place, IOS follows for HLS', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return gone();
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [300, 248, 137]);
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

test('no non-final source answers -> IOS_PRODUCER is the final fallback, IOS is not spent', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'IOS_PRODUCER') return okData(name);
    return refused();
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [299]); // IOS_PRODUCER only
  assert.equal(payload.title, 'T');
  assert.equal(payload.hlsManifestUrl, 'https://x.googlevideo.com/hls.m3u8');
  // IOS needs an ok main/ANDROID source whose HLS is
  // missing; with none ok it is not a candidate at all.
  // The main routes retry their refusals first.
  assert.deepEqual([...new Set(called)].sort(),
    ['ANDROID', 'ANDROID_VR', 'IOS_PRODUCER', 'VISIONOS']);
  assert.equal(called.filter((n) => n === 'ANDROID').length, 1);
  assert.equal(called.filter((n) => n === 'IOS_PRODUCER').length, 1);
});

test('a whole non-final set answers -> IOS_PRODUCER is never fetched, even when IOS fails', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS' || name === 'IOS') return refused();
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  // ANDROID_VR and ANDROID answer whole; IOS runs only
  // for the missing HLS and refuses, which still does
  // not spend the producer.
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [300, 248]);
  assert.equal(payload.hlsManifestUrl, null);
  assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);
});

test('live without a usable HLS manifest -> ANDROID first, then IOS if still missing', async () => {
  const liveData = (name, hlsManifestUrl) => {
    const data = hlsManifestUrl
      ? withHls(okData(name), hlsManifestUrl)
      : withoutHls(okData(name));
    data.videoDetails.isLive = true;
    return data;
  };

  // Both main routes answer live with no HLS manifest:
  // ANDROID supplies it, and no other fallback runs.
  const { svc, called } = recordingService(async (id, name) =>
    name === 'ANDROID'
      ? liveData(name, 'https://x.googlevideo.com/android.m3u8')
      : liveData(name));
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.isLive, true);
  assert.equal(payload.hlsManifestUrl, 'https://x.googlevideo.com/android.m3u8');
  assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);

  // ANDROID answers live but still states no usable
  // manifest: IOS is the remaining HLS chance, live or not.
  const { svc: svc1b, called: calls1b } = recordingService(async (id, name) =>
    name === 'IOS'
      ? liveData(name, 'https://x.googlevideo.com/ios.m3u8')
      : liveData(name));
  const r1b = await svc1b.getStreams('ABCDEFGHIJK');
  assert.equal(r1b.payload.hlsManifestUrl, 'https://x.googlevideo.com/ios.m3u8');
  assert.deepEqual(calls1b.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);

  // A usable manifest from a main route: no fallback is spent.
  const { svc: svc2, called: calls2 } = recordingService(async (id, name) =>
    liveData(name, name === 'VISIONOS' ? 'https://x.googlevideo.com/visionos.m3u8' : null));
  const r2 = await svc2.getStreams('ABCDEFGHIJK');
  assert.equal(r2.payload.hlsManifestUrl, 'https://x.googlevideo.com/visionos.m3u8');
  assert.deepEqual(calls2.sort(), ['ANDROID_VR', 'VISIONOS']);

  // Not live, VISIONOS ok and whole but stating no
  // manifest: ANDROID is not spent for HLS alone (it is
  // not the non-live HLS source); IOS is.
  const { svc: svc3, called: calls3 } = recordingService(async (id, name) =>
    name === 'IOS'
      ? withHls(okData(name), 'https://x.googlevideo.com/ios.m3u8')
      : withoutHls(okData(name)));
  const r3 = await svc3.getStreams('ABCDEFGHIJK');
  assert.equal(r3.payload.isLive, false);
  assert.equal(r3.payload.hlsManifestUrl, 'https://x.googlevideo.com/ios.m3u8');
  assert.deepEqual(calls3.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);

  // Both main routes fail and ANDROID answers live with
  // the manifest: IOS is not spent behind it.
  const { svc: svc4, called: calls4 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS' || name === 'ANDROID_VR') return refused();
    return name === 'ANDROID'
      ? liveData(name, 'https://x.googlevideo.com/android.m3u8')
      : liveData(name);
  });
  const r4 = await svc4.getStreams('ABCDEFGHIJK');
  assert.equal(r4.payload.hlsManifestUrl, 'https://x.googlevideo.com/android.m3u8');
  assert.ok(calls4.includes('ANDROID'));
  assert.ok(!calls4.includes('IOS'));
  assert.ok(!calls4.includes('IOS_PRODUCER'));

  // VISIONOS fails live while ANDROID_VR states the
  // manifest: ANDROID still runs as VISIONOS's
  // replacement, and IOS does not run behind a stated
  // manifest even though ANDROID states none.
  const { svc: svc5, called: calls5 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return refused();
    return liveData(name,
      name === 'ANDROID_VR' ? 'https://x.googlevideo.com/vr.m3u8' : null);
  });
  const r5 = await svc5.getStreams('ABCDEFGHIJK');
  assert.equal(r5.payload.hlsManifestUrl, 'https://x.googlevideo.com/vr.m3u8');
  assert.deepEqual(calls5.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);

  // Only one main route states the broadcast is live,
  // and neither states a manifest: ANDROID is the
  // candidate whichever main route stated it.
  for (const liveRoute of ['VISIONOS', 'ANDROID_VR']) {
    const { svc: svc6, called: calls6 } = recordingService(async (id, name) => {
      if (name === 'ANDROID') {
        return liveData(name, 'https://x.googlevideo.com/android.m3u8');
      }
      return name === liveRoute ? liveData(name) : withoutHls(okData(name));
    });
    const r6 = await svc6.getStreams('ABCDEFGHIJK');
    assert.equal(r6.payload.isLive, true, liveRoute);
    assert.equal(r6.payload.hlsManifestUrl, 'https://x.googlevideo.com/android.m3u8', liveRoute);
    assert.deepEqual(calls6.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS'], liveRoute);
  }

  // Both main routes live, the manifest stated by
  // ANDROID_VR alone: no fallback is spent.
  const { svc: svc7, called: calls7 } = recordingService(async (id, name) =>
    liveData(name,
      name === 'ANDROID_VR' ? 'https://x.googlevideo.com/vr.m3u8' : null));
  const r7 = await svc7.getStreams('ABCDEFGHIJK');
  assert.equal(r7.payload.isLive, true);
  assert.equal(r7.payload.hlsManifestUrl, 'https://x.googlevideo.com/vr.m3u8');
  assert.deepEqual(calls7.sort(), ['ANDROID_VR', 'VISIONOS']);

  // Both main routes live stating only an unusable
  // manifest (not a googlevideo URL): that states no
  // usable HLS, so ANDROID is spent the same way.
  const { svc: svc7b, called: calls7b } = recordingService(async (id, name) =>
    name === 'ANDROID'
      ? liveData(name, 'https://x.googlevideo.com/android.m3u8')
      : liveData(name, 'https://evil.example.com/index.m3u8'));
  const r7b = await svc7b.getStreams('ABCDEFGHIJK');
  assert.equal(r7b.payload.isLive, true);
  assert.equal(r7b.payload.hlsManifestUrl, 'https://x.googlevideo.com/android.m3u8');
  assert.deepEqual(calls7b.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);

  // A non-boolean isLive states no live broadcast: the
  // ANDROID live condition does not fire, IOS runs for
  // the missing manifest alone, and the payload's isLive
  // is false.
  for (const stated of ['true', 1]) {
    const { svc: svc8, called: calls8 } = recordingService(async (id, name) => {
      const data = name === 'IOS'
        ? withHls(okData(name), 'https://x.googlevideo.com/ios.m3u8')
        : withoutHls(okData(name));
      if (name === 'VISIONOS') data.videoDetails.isLive = stated;
      return data;
    });
    const r8 = await svc8.getStreams('ABCDEFGHIJK');
    assert.equal(r8.payload.isLive, false, String(stated));
    assert.deepEqual(calls8.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS'], String(stated));
  }
});

test('a merged set missing a whole group is complemented by ANDROID, then IOS and the producer in order', async () => {
  // Both main routes video-only: ANDROID complements,
  // and stating the manifest keeps IOS unspent.
  const { svc: svc1, called: calls1 } = recordingService(async (id, name) =>
    name === 'ANDROID' ? withHls(okData(name)) : videoOnlyData(name));
  const r1 = await svc1.getStreams('ABCDEFGHIJK');
  assert.ok(r1.payload.streams.audio.length > 0, 'ANDROID supplied the missing audio');
  assert.deepEqual(calls1.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);

  // Both main routes audio-only: ANDROID complements the
  // missing video the same way.
  const { svc: svc1b, called: calls1b } = recordingService(async (id, name) =>
    name === 'ANDROID' ? withHls(okData(name)) : okAnswer([audioFormat()]));
  const r1b = await svc1b.getStreams('ABCDEFGHIJK');
  assert.ok(r1b.payload.streams.video.length > 0, 'ANDROID supplied the missing video');
  assert.deepEqual(calls1b.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);

  // The ANDROID complement answers whole but states no
  // manifest: IOS follows for HLS alone, and the
  // producer does not run behind a whole union.
  const { svc: svc1c, called: calls1c } = recordingService(async (id, name) =>
    name === 'ANDROID' || name === 'IOS' ? okData(name) : videoOnlyData(name));
  const r1c = await svc1c.getStreams('ABCDEFGHIJK');
  assert.ok(r1c.payload.streams.audio.length > 0);
  assert.deepEqual(calls1c.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);

  // ANDROID and IOS both still video-only: the producer
  // follows in the same round. The still-missing group
  // decides, not which role either fallback ran in.
  // Without this the missing group would stay missing
  // behind the success cache.
  const { svc: svc2, called: calls2 } = recordingService(async (id, name) => {
    if (name === 'ANDROID_VR') return refused();
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r2 = await svc2.getStreams('ABCDEFGHIJK');
  assert.ok(r2.payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.deepEqual(calls2.sort(),
    ['ANDROID', 'ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
  // Merge order ends with the producer.
  assert.deepEqual(r2.payload.streams.video.map((v) => v.itag), [137, 300, 299]);

  // Both main routes video-only and both fallbacks
  // video-only too: same producer follow-up.
  const { svc: svc2b, called: calls2b } = recordingService(async (id, name) =>
    name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name));
  const r2b = await svc2b.getStreams('ABCDEFGHIJK');
  assert.ok(r2b.payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.deepEqual(calls2b.sort(),
    ['ANDROID', 'ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
  assert.deepEqual(r2b.payload.streams.video.map((v) => v.itag), [137, 300, 248, 299]);

  // VISIONOS refused and every fallback still misses a
  // group: the producer is the last extra fetch.
  const { svc: svc3, called: calls3 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return refused();
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r3 = await svc3.getStreams('ABCDEFGHIJK');
  assert.ok(r3.payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.deepEqual(calls3.sort(),
    ['ANDROID', 'ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);

  // A restriction stops every additional send: the
  // partial set returns, and no fallback's known answer
  // stands to be read.
  const { svc: svc4, called: calls4 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return ageRestricted();
    return videoOnlyData(name);
  });
  const r4 = await svc4.getStreams('ABCDEFGHIJK');
  assert.equal(r4.payload.streams.audio.length, 0);
  assert.deepEqual(calls4.sort(), ['ANDROID_VR', 'VISIONOS']);

  // The same when ANDROID is the restricted route: IOS
  // and the producer are not spent past it.
  const { svc: svc5, called: calls5 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return refused();
    if (name === 'ANDROID') return ageRestricted();
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r5 = await svc5.getStreams('ABCDEFGHIJK');
  assert.equal(r5.payload.streams.audio.length, 0);
  assert.deepEqual(calls5.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);

  // And when IOS is the restricted route, behind an
  // ANDROID complement that still misses a group.
  const { svc: svc6, called: calls6 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return refused();
    if (name === 'IOS') return ageRestricted();
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r6 = await svc6.getStreams('ABCDEFGHIJK');
  assert.equal(r6.payload.streams.audio.length, 0);
  assert.deepEqual(calls6.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);
});

test('IOS errors as the HLS fallback: the producer follows for the still-missing group, no route spent twice', async () => {
  // VISIONOS refuses and ANDROID_VR and ANDROID answer
  // video-only with no manifest, so IOS runs; it fails
  // with an internal error (no outward status, so no
  // failure record), leaving the merged set missing
  // audio. Each fallback judgment runs once in order:
  // the producer is the next fetch and supplies the audio.
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return refused();
    if (name === 'IOS') throw new Error('ios internal error');
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const logged = [];
  const { payload } = await withConsoleError(
    logged, () => svc.getStreams('ABCDEFGHIJK'));
  assert.ok(payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID', 'IOS', 'IOS_PRODUCER']);
  assert.equal(logged.filter((e) => e instanceof Error).length, 1,
    'the hidden internal error is recorded once');
});

test('each fallback fetches once when its failure records nothing', async () => {
  // A no-record failure is absorbed by neither cache, so a
  // second attempt would spend upstream again invisibly to
  // includes-style asserts: count the fetches.
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'IOS') throw new Error('ios internal error');
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const logged = [];
  await withConsoleError(logged, async () => {
    const { payload } = await svc.getStreams('ABCDEFGHIJK');
    assert.ok(payload.streams.audio.length > 0, 'producer supplied the missing audio');
  });
  assert.equal(called.filter((n) => n === 'ANDROID').length, 1, 'ANDROID complement fetched once');
  assert.equal(called.filter((n) => n === 'IOS').length, 1, 'IOS fetched once');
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
  assert.equal(calls2.filter((n) => n === 'ANDROID').length, 1, 'ANDROID complement fetched once');
  assert.equal(calls2.filter((n) => n === 'IOS').length, 1, 'IOS fetched once');
  assert.equal(
    calls2.filter((n) => n === 'IOS_PRODUCER').length, 1,
    'producer fetched once past its local-resource failure'
  );
});

test('total failure records the internal error hidden behind the surfaced answer', async () => {
  // VISIONOS and ANDROID fail internally (no outward
  // status) and ANDROID_VR and IOS_PRODUCER answer a
  // known 502, so the 502 surfaces. IOS is not a
  // candidate with no ok source. The internal errors
  // surface nowhere in the answer, exactly as beside a
  // usable sibling, and are each recorded exactly once;
  // the surfaced error itself is left to app.js.
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS' || name === 'ANDROID') {
      throw new Error(`${name.toLowerCase()} internal error`);
    }
    throw httpError(502, 'upstream HTTP 500');
  });
  const logged = [];
  await withConsoleError(
    logged, () => rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 502));
  assert.deepEqual(called.sort(),
    ['ANDROID', 'ANDROID_VR', 'IOS_PRODUCER', 'VISIONOS']);
  assert.deepEqual(
    logged.map((e) => e.message).sort(),
    ['android internal error', 'visionos internal error']
  );
});

test('complementary main routes fill both groups: ANDROID runs for the missing whole track source', async () => {
  // VISIONOS carries video alone and ANDROID_VR audio
  // alone: the merged set has both groups, but neither
  // main route answered whole, so no whole track or
  // surround source stands and ANDROID -- whole, it is
  // both -- is spent. The mirror image (VISIONOS audio
  // alone, ANDROID_VR video alone) is judged the same.
  // ANDROID answering video-only still leaves both
  // whole sources missing; with a manifest stated and
  // ANDROID_VR not whole, IOS whole alone could not
  // complete the set and is not spent.
  for (const audioSide of ['ANDROID_VR', 'VISIONOS']) {
    const { svc, called } = recordingService(async (id, name) => {
      const data = name === audioSide
        ? okAnswer([audioFormat()])
        : videoOnlyData(name);
      if (name === 'VISIONOS') {
        data.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/hls.m3u8';
      }
      return data;
    });
    const { payload } = await svc.getStreams('ABCDEFGHIJK');
    assert.ok(payload.streams.video.length > 0, audioSide);
    assert.ok(payload.streams.audio.length > 0, audioSide);
    assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS'], audioSide);
  }

  // The same complementary set stating no manifest:
  // ANDROID runs first, IOS then runs for the missing
  // HLS.
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'IOS') {
      const data = okData(name);
      data.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/ios.m3u8';
      return data;
    }
    return name === 'ANDROID_VR' ? okAnswer([audioFormat()]) : videoOnlyData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.hlsManifestUrl, 'https://x.googlevideo.com/ios.m3u8');
  assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);
});

test('completeness needs a whole track source, a whole surround source and a usable HLS', async () => {
  // Judged by the body bound on a frozen clock: a
  // complete set beside fresh refusals keeps the plain
  // failure-window bound, a partial set beside a fresh
  // refusal is not body-cached at all (the background
  // replacement landing could improve it), and a partial
  // set with nothing failed gets only the plain window.
  const scenario = async (handler) => {
    let result;
    let called;
    await withFixedNow(1_000_000, async () => {
      ({ svc: result, called } = recordingService(handler, {
        failureCacheMs: 1_000,
        longFailureCacheMs: 10_000,
      }));
      result = await result.getStreams('ABCDEFGHIJK');
    });
    return { result, called };
  };

  // VISIONOS whole with HLS beside ANDROID_VR whole:
  // complete, bounded only by the sources themselves
  // (the 60s fetch-result cache span here).
  let { result, called } = await scenario(async (id, name) => okData(name));
  assert.equal(result.bodyCacheUntilAt, 1_060_000);
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR']);

  // The same whole main set stating no manifest, IOS
  // stating none either: partial for HLS alone.
  ({ result, called } = await scenario(async (id, name) => withoutHls(okData(name))));
  assert.equal(result.payload.hlsManifestUrl, null);
  assert.equal(result.bodyCacheUntilAt, 1_001_000, 'partial set: plain window only');
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);

  // ANDROID alone whole with HLS beside both main routes
  // refusing: track and surround source in one, complete.
  ({ result, called } = await scenario(async (id, name) =>
    name === 'ANDROID' ? withHls(okData(name)) : refused()));
  assert.equal(result.bodyCacheUntilAt, 1_001_000,
    'complete beside fresh refusals keeps the failure-window bound');
  assert.ok(!called.includes('IOS'));

  // IOS whole with HLS (track) beside ANDROID_VR whole
  // (surround), VISIONOS and ANDROID refusing: complete.
  ({ result } = await scenario(async (id, name) => {
    if (name === 'VISIONOS' || name === 'ANDROID') return refused();
    return name === 'IOS' ? withHls(okData(name)) : okData(name);
  }));
  assert.equal(result.bodyCacheUntilAt, 1_001_000);

  // VISIONOS whole with HLS beside an ANDROID_VR
  // refusal: no whole surround source, partial, and no
  // fallback is spent for the surround loss.
  ({ result, called } = await scenario(async (id, name) =>
    name === 'ANDROID_VR' ? refused() : okData(name)));
  assert.equal(result.bodyCacheUntilAt, null, 'partial beside a fresh refusal: no body cache');
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR']);

  // ANDROID and IOS whole but no usable HLS anywhere,
  // beside both main routes refusing: partial.
  ({ result } = await scenario(async (id, name) =>
    name === 'ANDROID' || name === 'IOS' ? okData(name) : refused()));
  assert.equal(result.payload.hlsManifestUrl, null);
  assert.equal(result.bodyCacheUntilAt, null);

  // ANDROID_VR whole with HLS beside VISIONOS and
  // ANDROID refusing: IOS is spent behind the stated
  // manifest for the missing whole track source, and
  // its whole answer completes the set beside the fresh
  // refusals.
  ({ result, called } = await scenario(async (id, name) => {
    if (name === 'VISIONOS' || name === 'ANDROID') return refused();
    return withHls(okData(name));
  }));
  assert.equal(result.bodyCacheUntilAt, 1_001_000,
    'complete beside fresh refusals keeps the failure-window bound');
  assert.ok(called.includes('IOS'));

  // IOS_PRODUCER alone whole with HLS beside every
  // full-format route refusing: the producer is neither
  // a track nor a surround source, so the set is
  // partial and, beside fresh refusals, not body-cached.
  // IOS is not spent behind the producer's manifest.
  ({ result, called } = await scenario(async (id, name) =>
    name === 'IOS_PRODUCER' ? okData(name) : refused()));
  assert.equal(result.payload.hlsManifestUrl, 'https://x.googlevideo.com/hls.m3u8');
  assert.equal(result.bodyCacheUntilAt, null,
    'producer-only whole set with HLS is partial');
  assert.ok(!called.includes('IOS'));
});

test('HTTP 429 is not retried and stops the fallback sends; a 403 beside it still retries', async () => {
  const httpStatus = (code) => {
    return httpError(502, `upstream HTTP ${code}`, { upstreamStatusCode: code });
  };
  // Both main routes 429: no session-replacement retry and
  // no immediate ANDROID/producer sends on the same session --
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
  assert.equal(called.filter((n) => n === 'ANDROID').length, 0);
  assert.equal(called.filter((n) => n === 'IOS').length, 0);

  // VISIONOS 429 beside an answering ANDROID_VR: the
  // ANDROID replacement and the IOS HLS send are not
  // spent either; the partial payload stands until the
  // 429 failure window lapses.
  const { svc: svc3, called: calls3 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') throw httpStatus(429);
    return okData(name);
  });
  const partial = await svc3.getStreams('ABCDEFGHIJK');
  assert.deepEqual(partial.payload.streams.video.map((v) => v.itag), [248]);
  assert.deepEqual(calls3.sort(), ['ANDROID_VR', 'VISIONOS']);

  // ANDROID itself answering 429 stops IOS and the
  // producer behind it: both main routes video-only, the
  // merged set still missing audio, no further send.
  const { svc: svc4, called: calls4 } = recordingService(async (id, name) => {
    if (name === 'ANDROID') throw httpStatus(429);
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const videoOnly = await svc4.getStreams('ABCDEFGHIJK');
  assert.equal(videoOnly.payload.streams.audio.length, 0);
  assert.deepEqual(calls4.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);

  // IOS answering 429 stops the producer the same way,
  // behind an ANDROID complement still missing audio.
  const { svc: svc5, called: calls5 } = recordingService(async (id, name) => {
    if (name === 'IOS') throw httpStatus(429);
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const videoOnly5 = await svc5.getStreams('ABCDEFGHIJK');
  assert.equal(videoOnly5.payload.streams.audio.length, 0);
  assert.deepEqual(calls5.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);

  // A local-resource failure is the same gate: on a main
  // route it stops the ANDROID and IOS sends, and on
  // ANDROID it stops IOS and the producer.
  const local = () => {
    throw httpError(502, 'decoded budget', { localResourceFailure: true });
  };
  const { svc: svc6, called: calls6 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') local();
    return okData(name);
  });
  const partial6 = await svc6.getStreams('ABCDEFGHIJK');
  assert.deepEqual(partial6.payload.streams.video.map((v) => v.itag), [248]);
  assert.deepEqual(calls6.sort(), ['ANDROID_VR', 'VISIONOS']);

  const { svc: svc7, called: calls7 } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return refused();
    if (name === 'ANDROID') local();
    return okData(name);
  });
  const partial7 = await svc7.getStreams('ABCDEFGHIJK');
  assert.deepEqual(partial7.payload.streams.video.map((v) => v.itag), [248]);
  assert.deepEqual(calls7.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);
});

test('a producer restriction or 429 standing from an earlier round stops the fallback sends', async () => {
  // The producer runs last, so its standing failure entry
  // can outlast the full-format plain failures recorded
  // before it: a restriction on its long window, a 429
  // recorded in a later round than the entries beside
  // it. In the offset round the main routes re-fetch and
  // the ANDROID/IOS plain entries have lapsed, so only
  // the producer's standing answer can stop the ANDROID
  // and IOS sends; the producer attempt itself replays
  // its entry and sends nothing. On a frozen clock, set into each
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
  // beside plain full-format failures; at +2s the plain
  // entries and the success cache have lapsed and the
  // restriction alone stands.
  await withFixedNow(1_000_000, async (setNow) => {
    const { svc, called } = scenario(() => ageRestricted());
    const first = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(called.sort(),
      ['ANDROID', 'ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
    assert.equal(first.payload.streams.audio.length, 0);
    setNow(1_002_000);
    called.length = 0;
    const second = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
      'the standing producer restriction stops the fallback sends; the producer replays');
    assert.equal(second.payload.streams.audio.length, 0);
  });

  // 429: round 1's producer answers video-only, so no
  // producer entry stands yet. At +900ms the full-format
  // plain entries still replay while the producer
  // re-fetches and records its 429; at +1.1s the plain
  // entries have lapsed and the producer 429 alone
  // stands.
  await withFixedNow(1_000_000, async (setNow) => {
    const { svc, called, setProducerAnswer } =
      scenario((name) => videoOnlyData(name));
    await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(called.sort(),
      ['ANDROID', 'ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
    setProducerAnswer(() => {
      throw httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 });
    });
    setNow(1_000_900);
    called.length = 0;
    await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(called, ['ANDROID_VR', 'IOS_PRODUCER'],
      'the producer records its 429 beside replayed full-format entries');
    setNow(1_001_100);
    called.length = 0;
    const third = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
      'the standing producer 429 stops the fallback sends; the producer replays');
    assert.equal(third.payload.streams.audio.length, 0);
  });
});

test('a restriction or 429 standing beside a main-route success cache stops the fallback sends', async () => {
  // The ok main outcome masks its own route's standing
  // entry: the success cache is the older answer (seeded
  // with its fetch moment before the restriction/429 was
  // recorded, as a late-landing older fetch leaves it),
  // so serving it deletes nothing, and the standing entry
  // still stops the ANDROID, IOS and producer sends --
  // all three candidates in the VISIONOS shape (track
  // source and a whole group missing, HLS missing), IOS
  // alone in the ANDROID_VR shape. Known fallback answers
  // would still be read; none stands here. On a frozen
  // clock; the background replacement is throttled, so no
  // landing deletes an entry early.
  const http429 = () => {
    throw httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 });
  };
  for (const [label, blockedAnswer] of [
    ['restriction', () => ageRestricted()],
    ['429', http429],
  ]) {
    // VISIONOS masked: ANDROID, IOS and producer sends stop.
    await withFixedNow(1_000_000, async () => {
      let phase = 1;
      const cache = makeCache(60_000);
      const { svc, called } = recordingService(
        async (id, name) => {
          if (phase === 2) return okData(name);
          return name === 'VISIONOS' ? blockedAnswer() : videoOnlyData(name);
        },
        {
          failureCacheMs: 1_000,
          longFailureCacheMs: 10_000,
          cache,
          session: throttledBackgroundSession(),
        }
      );
      const first = await svc.getStreams('ABCDEFGHIJK');
      assert.equal(first.payload.streams.audio.length, 0, label);
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'], label);
      cache.set('visionos:ABCDEFGHIJK', videoOnlyData('VISIONOS'), {
        storedAt: 999_000,
        ttlMs: 60_000,
      });
      phase = 2;
      called.length = 0;
      const second = await svc.getStreams('ABCDEFGHIJK');
      assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137, 248], label);
      assert.equal(second.payload.streams.audio.length, 0, label);
      assert.equal(second.payload.hlsManifestUrl, null, label);
      assert.deepEqual(called, [],
        `${label}: the standing entry beside the VISIONOS success stops every fallback send`);
    });

    // ANDROID_VR masked: the IOS send stops.
    await withFixedNow(1_000_000, async () => {
      let phase = 1;
      const cache = makeCache(60_000);
      const { svc, called } = recordingService(
        async (id, name) => {
          if (phase === 2) return okData(name);
          return name === 'ANDROID_VR' ? blockedAnswer() : withoutHls(okData(name));
        },
        {
          failureCacheMs: 1_000,
          longFailureCacheMs: 10_000,
          cache,
          session: throttledBackgroundSession(),
        }
      );
      const first = await svc.getStreams('ABCDEFGHIJK');
      assert.equal(first.payload.hlsManifestUrl, null, label);
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'], label);
      cache.set('android_vr:ABCDEFGHIJK', videoOnlyData('ANDROID_VR'), {
        storedAt: 999_000,
        ttlMs: 60_000,
      });
      phase = 2;
      called.length = 0;
      const second = await svc.getStreams('ABCDEFGHIJK');
      assert.equal(second.payload.hlsManifestUrl, null, label);
      assert.deepEqual(called, [],
        `${label}: the standing entry beside the ANDROID_VR success stops the IOS send`);
    });
  }
});

test('a standing ANDROID restriction stops the IOS send where ANDROID is not a candidate', async () => {
  // The non-masked shape: in the offset round VISIONOS
  // answers whole, so ANDROID does not run and no ANDROID
  // outcome states the restriction; only its standing
  // entry can stop the IOS send. (The masked shape --
  // ANDROID running and replaying or serving a success
  // cache beside the entry -- reaches the same standing
  // peek through the ANDROID outcome or the standing
  // list, and constructing a success cache beside a
  // newer ANDROID restriction needs a late-landing older
  // fetch; the peek itself is pinned here and by the
  // main-route masked test above.)
  // No standing-ANDROID-429 twin: this pins the ANDROID peek, the producer/main-route standing tests pin the 429 disjunct.
  const plain = () => ({ playabilityStatus: { status: 'SOMETHING_ELSE', reason: 'plain failure' } });
  await withFixedNow(1_000_000, async (setNow) => {
    let phase = 1;
    const { svc, called } = recordingService(
      async (id, name) => {
        if (phase === 1) {
          if (name === 'VISIONOS') return plain();
          if (name === 'ANDROID') return ageRestricted();
          return withoutHls(okData(name));
        }
        if (name === 'IOS') {
          const data = okData(name);
          data.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/ios.m3u8';
          return data;
        }
        return withoutHls(okData(name));
      },
      { failureCacheMs: 1_000, longFailureCacheMs: 10_000 }
    );
    const first = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [248]);
    assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID'],
      'the fresh ANDROID restriction stops the IOS send');
    setNow(1_002_000);
    phase = 2;
    called.length = 0;
    const second = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137, 248]);
    assert.equal(second.payload.hlsManifestUrl, null,
      'IOS was not sent behind the standing ANDROID restriction');
    assert.deepEqual(called, ['VISIONOS'],
      'ANDROID_VR is a cache hit, ANDROID is not a candidate, IOS does not send');
  });
});

test('a gone-confirmed round reads the known IOS answer without sending', async () => {
  // IOS is not a candidate with no ok source, but its
  // standing answer is read known-only once before the
  // producer judgment: a restriction, a 429 or a refusal
  // surfaces by the usual priority instead of standing
  // masked behind the gone 404 (the restriction and 429
  // are also what stopped the producer send), and a
  // success cache -- alone, or beside a newer restriction
  // entry -- serves as the payload. The IOS entry is
  // recorded beside a whole ANDROID_VR answer and 404s
  // from VISIONOS and ANDROID; in the next round
  // ANDROID_VR answers 404 too, the 404s replay, and gone
  // is confirmed beside the standing IOS entry. On a
  // frozen clock; the background replacement is
  // throttled, so the refusal entry is not deleted early.
  for (const [label, iosAnswer, code, message] of [
    ['restriction', () => ageRestricted(), 403, 'age'],
    ['429', () => {
      throw httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 });
    }, 502, 'upstream HTTP 429'],
    ['refusal', () => refused(), 403, 'bot'],
  ]) {
    await withFixedNow(1_000_000, async (setNow) => {
      let phase = 1;
      const { svc, called } = recordingService(
        async (id, name) => {
          if (phase === 2) return gone();
          if (name === 'IOS') return iosAnswer();
          return name === 'ANDROID_VR' ? withoutHls(okData(name)) : gone();
        },
        {
          failureCacheMs: 1_000,
          longFailureCacheMs: 10_000,
          cache: makeCache(50),
          session: throttledBackgroundSession(),
        }
      );
      const first = await svc.getStreams('ABCDEFGHIJK');
      assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [248], label);
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID', 'IOS'], label);
      setNow(1_000_100);
      phase = 2;
      called.length = 0;
      await rejectsCodeMessage(() => svc.getStreams('ABCDEFGHIJK'), code, message, label);
      assert.deepEqual(called, ['ANDROID_VR'],
        `${label}: gone confirmed on replays, IOS and the producer are not sent`);
    });
  }

  // A known IOS success serves beside the gone round,
  // and beside a newer IOS region-restriction entry the
  // success cache is still the answer read. (An age
  // restriction standing on IOS stops the both-404
  // ANDROID send itself, so that shape never reaches
  // gone confirmed; its known-only read and success
  // rescue are pinned in the next test.)
  for (const label of ['success alone', 'success beside restriction']) {
    await withFixedNow(1_000_000, async (setNow) => {
      let phase = 1;
      const cache = makeCache(60_000);
      const { svc, called } = recordingService(
        async (id, name) => {
          if (phase === 2) return gone();
          if (name === 'IOS') {
            return {
              playabilityStatus: {
                status: 'UNPLAYABLE',
                reason: 'not available in your country',
              },
            };
          }
          if (name !== 'ANDROID_VR') return gone();
          const data = withoutHls(okData(name));
          data.streamingData.expiresInSeconds = '1';
          return data;
        },
        {
          failureCacheMs: 1_000,
          longFailureCacheMs: 10_000,
          cache,
          session: throttledBackgroundSession(),
        }
      );
      if (label === 'success beside restriction') {
        await svc.getStreams('ABCDEFGHIJK');
        setNow(1_001_100);
      }
      const iosData = okData('IOS');
      iosData.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/ios.m3u8';
      cache.set('ios:ABCDEFGHIJK', iosData, {
        storedAt: 999_000,
        ttlMs: 60_000,
      });
      phase = 2;
      called.length = 0;
      const result = await svc.getStreams('ABCDEFGHIJK');
      assert.deepEqual(result.payload.streams.video.map((v) => v.itag), [137], label);
      assert.equal(result.payload.hlsManifestUrl, 'https://x.googlevideo.com/ios.m3u8', label);
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID'], label);
    });
  }
});

test('a standing IOS restriction is read known-only where no main/ANDROID source answered ok', async () => {
  // The gone-confirmed read above, in the shape where
  // gone is not confirmed: the main routes answer plain
  // 502s, so IOS is not a candidate, but a restriction
  // standing on IOS stops the ANDROID and producer
  // sends, and its known answer is read known-only
  // before the producer judgment instead of standing
  // masked behind the plain failures. A success cache
  // standing beside the restriction entry rescues the
  // payload the same way. The IOS entry is recorded
  // beside a whole ANDROID_VR answer stating no HLS
  // manifest and 404s from VISIONOS and ANDROID; that
  // answer's stated lifetime and the plain failure
  // window lapse before the next round, while the
  // restriction's long window stands. On a frozen clock.
  const standingIosService = (cache, answer) => {
    let phase = 1;
    const recording = recordingService(
      async (id, name) => {
        if (phase === 2) {
          if (name === 'VISIONOS' || name === 'ANDROID_VR') {
            return {
              playabilityStatus: {
                status: 'SOMETHING_ELSE',
                reason: 'plain failure',
              },
            };
          }
          return okData(name);
        }
        if (name === 'IOS') return answer();
        return name === 'ANDROID_VR' ? withoutHls(okData(name, '1')) : gone();
      },
      {
        failureCacheMs: 1_000,
        longFailureCacheMs: 10_000,
        cache,
        session: throttledBackgroundSession(),
      }
    );
    return { ...recording, toPhase2: () => { phase = 2; } };
  };
  for (const [label, answer, code, message, errorCode] of [
    ['age', () => ageRestricted(), 403, 'age', 'age_restricted'],
    ['region', () => ({
      playabilityStatus: {
        status: 'UNPLAYABLE',
        reason: 'not available in your country',
      },
    }), 404, 'not available in your country', 'region_restricted'],
  ]) {
    await withFixedNow(1_000_000, async (setNow) => {
      const { svc, called, toPhase2 } = standingIosService(makeCache(60_000), answer);
      await svc.getStreams('ABCDEFGHIJK');
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID', 'IOS'], label);
      setNow(1_001_100);
      toPhase2();
      called.length = 0;
      await assert.rejects(
        () => svc.getStreams('ABCDEFGHIJK'),
        (e) => e.code === code && e.message === message &&
          e.errorCode === errorCode,
        label);
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
        `${label}: ANDROID and producer sends stopped, IOS read known-only`);
    });
  }

  // The success-cache rescue: an IOS success fetched
  // before the age restriction was recorded still
  // stands beside its entry, and the known-only read
  // serves it where the ANDROID and producer sends are
  // stopped by that entry.
  await withFixedNow(1_000_000, async (setNow) => {
    const cache = makeCache(60_000);
    const { svc, called, toPhase2 } =
      standingIosService(cache, () => ageRestricted());
    await svc.getStreams('ABCDEFGHIJK');
    const iosData = okData('IOS');
    iosData.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/ios.m3u8';
    cache.set('ios:ABCDEFGHIJK', iosData, {
      storedAt: 999_000,
      ttlMs: 60_000,
    });
    setNow(1_001_100);
    toPhase2();
    called.length = 0;
    const result = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(result.payload.streams.video.map((v) => v.itag), [137]);
    assert.equal(result.payload.hlsManifestUrl, 'https://x.googlevideo.com/ios.m3u8');
    assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
      'the IOS success cache rescues; ANDROID and the producer are not sent');
  });
});

test('candidate conditions close over the complete set: track source, then IOS after the producer', async () => {
  // VISIONOS video-only with HLS beside ANDROID_VR whole:
  // no whole track source, so ANDROID is spent and its
  // whole answer completes the set; IOS is not spent.
  const { svc, called } = recordingService(async (id, name) => {
    if (name !== 'VISIONOS') return okData(name);
    const data = videoOnlyData(name);
    data.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/hls.m3u8';
    return data;
  });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(first.payload.streams.audio.length > 0);
  assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);

  // ANDROID refusing in that shape: IOS whole is the
  // remaining track source beside the whole surround
  // source, behind the stated manifest.
  const { svc: svc2, called: calls2 } = recordingService(async (id, name) => {
    if (name === 'ANDROID') return refused();
    if (name === 'VISIONOS') {
      const data = videoOnlyData(name);
      data.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/hls.m3u8';
      return data;
    }
    return okData(name);
  });
  const second = await svc2.getStreams('ABCDEFGHIJK');
  assert.ok(second.payload.streams.audio.length > 0);
  assert.deepEqual(calls2.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);

  // The producer alone answers whole but states no
  // manifest: IOS, not a candidate before the producer
  // with no ok source, is judged after it and picks the
  // manifest up. The set stays partial (no whole
  // surround source).
  const { svc: svc3, called: calls3 } = recordingService(async (id, name) => {
    if (name === 'IOS_PRODUCER') return withoutHls(okData(name));
    if (name === 'IOS') return withHls(okData(name));
    return refused();
  });
  const third = await svc3.getStreams('ABCDEFGHIJK');
  assert.equal(third.payload.hlsManifestUrl, 'https://x.googlevideo.com/hls.m3u8');
  assert.deepEqual(third.payload.streams.video.map((v) => v.itag), [137, 299]);
  // Partial beside the fresh refusals: no body cache. The
  // producer whole beside the IOS manifest does not
  // complete the set -- it is no surround source.
  assert.equal(third.bodyCacheUntilAt, null);
  assert.ok(calls3.indexOf('IOS') > calls3.indexOf('IOS_PRODUCER'),
    'IOS is judged after the producer in this shape');

  // IOS refusing there leaves the producer set as-is.
  const { svc: svc4, called: calls4 } = recordingService(async (id, name) =>
    name === 'IOS_PRODUCER' ? withoutHls(okData(name)) : refused());
  const fourth = await svc4.getStreams('ABCDEFGHIJK');
  assert.equal(fourth.payload.hlsManifestUrl, null);
  assert.deepEqual(fourth.payload.streams.video.map((v) => v.itag), [299]);
  assert.equal(fourth.bodyCacheUntilAt, null);
  assert.ok(calls4.includes('IOS'));

  // A known producer success stating no manifest beside
  // a gone-confirmed round does not spend an IOS send:
  // the known IOS answer was already read, and gone
  // stops the additional send.
  const cache = makeCache(60_000);
  cache.set('ios_producer:ABCDEFGHIJK', withoutHls(okData('IOS_PRODUCER')), {
    storedAt: nowMs(),
    ttlMs: 60_000,
  });
  const { svc: svc5, called: calls5 } = recordingService(
    async () => gone(),
    { cache }
  );
  const fifth = await svc5.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fifth.payload.streams.video.map((v) => v.itag), [299]);
  assert.equal(fifth.payload.hlsManifestUrl, null);
  assert.deepEqual(calls5, ['VISIONOS', 'ANDROID_VR', 'ANDROID']);
});

test('a known ANDROID/IOS/producer answer is read where the send gate stops the send', async () => {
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
  // failure: no ANDROID/producer send (IOS is not a
  // candidate with no ok source), and the cached producer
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

  // ANDROID and IOS whole successes cached (IOS stating
  // the manifest), then a VISIONOS age restriction beside
  // the cached ANDROID_VR set: both known sets join the
  // merge instead of the ANDROID_VR-only partial, with
  // no fallback send. The body is bounded by the
  // restriction's long window.
  await withFixedNow(1_000_000, async (setNow) => {
    let phase = 1;
    const { svc, called } = recordingService(
      async (id, name) => {
        if (phase === 1 && name === 'VISIONOS') return plain();
        if (phase === 2 && name === 'VISIONOS') return ageRestricted();
        const data = okData(name);
        if (name === 'IOS') {
          data.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/ios.m3u8';
        }
        return data;
      },
      { failureCacheMs: 1_000, longFailureCacheMs: 10_000 }
    );
    await svc.getStreams('ABCDEFGHIJK');
    setNow(1_002_000);
    phase = 2;
    called.length = 0;
    const second = await svc.getStreams('ABCDEFGHIJK');
    assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [300, 248, 137]);
    assert.equal(second.payload.hlsManifestUrl, 'https://x.googlevideo.com/ios.m3u8');
    assert.deepEqual(called, ['VISIONOS'], 'no fallback send beside the restriction');
    assert.equal(second.bodyCacheUntilAt, 1_012_000, 'restriction long-window body bound');
  });

  // A known failure replay surfaces by the usual priority
  // where the send stops: a producer region restriction
  // standing on its long window beside a fresh VISIONOS 429
  // and a plain ANDROID_VR failure answers the region 404,
  // not the 429's 502, with no ANDROID/producer send.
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

  // Confirmed gone (both main routes and ANDROID 404)
  // stops the producer send, not the known read: a
  // standing producer region restriction surfaces as
  // itself beside the gone round, and a cached producer
  // success still serves beside it, as a main route's
  // cached success would. IOS is not a candidate with
  // no ok source.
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
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID'],
        `${label}: the both-404 ANDROID send rides, the producer does not send`);
    });
  }
});

test('a fallback restriction standing from an earlier round stops the retry', async () => {
  // No fallback has run when the retry is judged, so a
  // restriction standing on ANDROID, IOS or the producer
  // is read by peek: both main routes refusing fresh in
  // the offset round spend no session replacement and no
  // retry send. What surfaces afterwards follows the
  // candidate judgments: ANDROID's own attempt replays
  // its restriction, the producer's known restriction is
  // read where its send stops, and IOS is not a
  // candidate with no ok main/ANDROID source, but its
  // standing restriction is read known-only before the
  // producer judgment, so the restriction surfaces over
  // the main refusal in every shape. On a frozen clock;
  // the success cache is short, so no cached set stands
  // beside the restriction.
  const plain = () => ({
    playabilityStatus: { status: 'SOMETHING_ELSE', reason: 'plain failure' },
  });
  for (const [restrictedRoute, firstItags, surfaced] of [
    ['ANDROID', [248], 'age'],
    ['IOS', [300, 248], 'age'],
    ['IOS_PRODUCER', [300, 248, 137], 'age'],
  ]) {
    await withFixedNow(1_000_000, async (setNow) => {
      let phase = 1;
      const { refreshes, session } = countedSession(
        (tally, old, options) => (options?.background ? null : `v${tally.foreground + 1}`)
      );
      const { svc, called } = recordingService(
        async (id, name) => {
          if (phase === 2) return refused();
          if (name === restrictedRoute) return ageRestricted();
          if (name === 'VISIONOS') return plain();
          return videoOnlyData(name);
        },
        {
          failureCacheMs: 1_000,
          longFailureCacheMs: 60_000,
          cache: makeCache(300),
          session,
        }
      );
      const first = await svc.getStreams('ABCDEFGHIJK');
      assert.deepEqual(
        first.payload.streams.video.map((v) => v.itag), firstItags, restrictedRoute);
      setNow(1_002_000);
      phase = 2;
      called.length = 0;
      const foregroundBefore = refreshes.foreground;
      await rejectsCodeMessage(
        () => svc.getStreams('ABCDEFGHIJK'), 403, surfaced, restrictedRoute);
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
        `${restrictedRoute}: main routes once each, no retry or fallback send`);
      assert.equal(refreshes.foreground - foregroundBefore, 0,
        `${restrictedRoute}: no foreground session replacement`);
    });
  }
});

test('a foreground replacement that does not land in time does not hold the round', async () => {
  // Both main routes refuse; the foreground replacement
  // hangs past its wait bound. The round falls through to
  // ANDROID on the standing session instead of waiting out the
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
    async (id, name) => {
      if (name !== 'ANDROID') return refused();
      const data = okData(name);
      data.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/android.m3u8';
      return data;
    },
    { session, foregroundRefreshWaitMs: 20 }
  );
  const startedAt = Date.now();
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(Date.now() - startedAt < 2_000, 'the round did not wait out the replacement');
  assert.equal(payload.streams.video[0].itag, 300, 'ANDROID answered on the standing session');
  assert.equal(foregroundRefreshes, 1, 'one bounded foreground wait, no second');
  assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);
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
    async (id, name) => (name === 'ANDROID' ? okData(name) : refused()),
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
  // lands while the ANDROID fetch is still unstarted (its
  // session not yet resolved, as a limiter-queued fetch
  // stands): ANDROID resolves the landed session, not the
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
  const androidGate = Promise.withResolvers();
  const androidStarted = Promise.withResolvers();
  const counts = { foreground: 0, background: 0 };
  const seen = [];
  const svc = makeRawService(async (id, client, resolveSession) => {
    const name = client.context.clientName;
    if (name === 'ANDROID') {
      androidStarted.resolve();
      await androidGate.promise;
    }
    const sess = await resolveSession();
    seen.push([name, sess?.visitorId]);
    if (name === 'ANDROID' && sess?.visitorId === 'v2') {
      const data = okData(name);
      data.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/android.m3u8';
      return data;
    }
    return refused();
  }, { session: lateLandingSession(refreshGate, counts), foregroundRefreshWaitMs: 20 });
  const pending = svc.getStreams('ABCDEFGHIJK');
  await androidStarted.promise;
  refreshGate.resolve(sessionOf('v2'));
  await flush();
  androidGate.resolve();
  const { payload } = await pending;
  assert.equal(payload.streams.video[0].itag, 300, 'ANDROID answered on the landed session');
  assert.deepEqual(seen.filter(([name]) => name === 'ANDROID'), [['ANDROID', 'v2']]);
  assert.deepEqual(
    seen.filter(([name]) => name !== 'ANDROID').map(([, visitorId]) => visitorId),
    ['v1', 'v1'],
    'the main routes fetched on the standing session'
  );
  assert.equal(counts.foreground, 1, 'one foreground replacement, no second');
  await waitFor(() => counts.background === 1, 'the background replacement ask');

  // The same landing during a started IOS fetch (behind
  // an ANDROID complement still missing audio): IOS
  // itself keeps the standing session it resolved, and
  // the producer behind it, still unstarted at the
  // landing, adopts the landed session instead of
  // sending on the refused one.
  const refreshGate2 = Promise.withResolvers();
  const iosGate2 = Promise.withResolvers();
  const iosStarted2 = Promise.withResolvers();
  const counts2 = { foreground: 0, background: 0 };
  const seen2 = [];
  const { svc: svc2 } = recordingService(async (id, name, sess) => {
    seen2.push([name, sess?.visitorId]);
    if (name === 'ANDROID') return videoOnlyData(name);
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
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [300, 299],
    'the producer answered behind the ANDROID complement');
  assert.deepEqual(seen2.filter(([name]) => name === 'ANDROID'), [['ANDROID', 'v1']]);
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
  // the ANDROID and IOS fallbacks included, fetches on it.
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
  assert.deepEqual(seen, ['v1', 'v1', 'v1', 'v1'], 'main routes and fallbacks share the session');
});

test('VISIONOS 404 with ANDROID_VR refused -> ANDROID and IOS still get their chance', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'VISIONOS') return gone();
    if (name === 'ANDROID_VR') return refused();
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  // Only both main routes and ANDROID answering 404
  // confirms the video is gone; here ANDROID answers.
  assert.ok(called.includes('ANDROID'));
  assert.ok(called.includes('IOS')); // HLS still missing behind ANDROID
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [300, 137]);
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
  // ...but every candidate route still gets its one
  // attempt (IOS is not a candidate with no ok source),
  // so a recovered egress is picked up at once.
  assert.deepEqual(fetches.sort(), ['ANDROID', 'ANDROID_VR', 'IOS_PRODUCER', 'VISIONOS']);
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
    return okData(name); // ANDROID_VR, ANDROID and IOS answer: a payload is built
  }, { session, refusalCooldownMs: 60_000 });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.payload.streams.video[0].itag, 300); // ANDROID took VISIONOS's place immediately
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

test('ANDROID_VR down, VISIONOS OK whole with HLS -> degraded payload, no fallback fetch', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'ANDROID_VR') throw httpError(502, 'boom');
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137]); // VISIONOS alone
  // The surround loss beside a whole VISIONOS set with
  // HLS spends no fallback.
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR']);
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

test('cooldown evidence is the four full-format routes, not the producer', async () => {
  const plain = () => ({
    playabilityStatus: { status: 'SOMETHING_ELSE', reason: 'plain failure' },
  });
  // A probe video refusing everywhere: its retry loop
  // runs only where no cooldown window stands.
  const probe = async (svc, refreshes) => {
    const foregroundBefore = refreshes.foreground;
    await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 403);
    return refreshes.foreground - foregroundBefore;
  };

  // ANDROID and IOS refusals tally: beside a plain
  // VISIONOS failure and an answering ANDROID_VR, those
  // two fresh refusals arm the window even though a
  // payload is built.
  {
    const { refreshes, session } = countedSession(
      (counter) => `v${counter.foreground + 1}`);
    const svc = makeService(async (id, name) => {
      if (id === 'MNOPQRSTUVW') return refused();
      if (name === 'VISIONOS') return plain();
      if (name === 'ANDROID' || name === 'IOS') return refused();
      return okData(name);
    }, { session, refusalCooldownMs: 60_000 });
    await svc.getStreams('ABCDEFGHIJK');
    assert.equal(await probe(svc, refreshes), 0,
      'ANDROID+IOS refusals armed the cooldown');
  }

  // A producer refusal does not tally: beside one
  // full-format refusal it leaves the tally at one.
  {
    const { refreshes, session } = countedSession(
      (counter) => `v${counter.foreground + 1}`);
    const svc = makeService(async (id, name) => {
      if (id === 'MNOPQRSTUVW') return refused();
      if (name === 'VISIONOS' || name === 'IOS_PRODUCER') return refused();
      return plain();
    }, { session, refusalCooldownMs: 60_000 });
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
    assert.ok(await probe(svc, refreshes) > 0,
      'one full-format refusal beside the producer armed nothing');
  }

  // A fresh ANDROID or IOS success clears an armed
  // window; a fresh producer success does not, and a
  // full-format success in a refusal-dominated round
  // does not either. Each scenario arms the window on
  // one video, answers the next with only the named
  // route's success fresh (the rest cached or plainly
  // failing), then probes.
  for (const [label, seed, answer, clears] of [
    ['ANDROID success clears',
      (cache) => {
        cache.set('visionos:LMNOPQRSTUV', videoOnlyData('VISIONOS'),
          { ttlMs: 60_000, storedAt: nowMs() });
        cache.set('android_vr:LMNOPQRSTUV', videoOnlyData('ANDROID_VR'),
          { ttlMs: 60_000, storedAt: nowMs() });
      },
      async (id, name) => (name === 'ANDROID' ? withHls(okData(name)) : refused()),
      true],
    ['IOS success clears',
      (cache) => {
        cache.set('visionos:LMNOPQRSTUV', videoOnlyData('VISIONOS'),
          { ttlMs: 60_000, storedAt: nowMs() });
        cache.set('android_vr:LMNOPQRSTUV', okAnswer([audioFormat()]),
          { ttlMs: 60_000, storedAt: nowMs() });
      },
      async (id, name) => (name === 'IOS' ? withHls(okData(name)) : refused()),
      true],
    ['producer success does not clear',
      (cache) => {
        cache.set('visionos:LMNOPQRSTUV', videoOnlyData('VISIONOS'),
          { ttlMs: 60_000, storedAt: nowMs() });
        cache.set('android_vr:LMNOPQRSTUV', videoOnlyData('ANDROID_VR'),
          { ttlMs: 60_000, storedAt: nowMs() });
      },
      async (id, name) => (name === 'IOS_PRODUCER' ? okData(name) : plain()),
      false],
    ['ANDROID success in a refusal-dominated round does not clear',
      null,
      async (id, name) => (name === 'ANDROID' ? withHls(okData(name)) : refused()),
      false],
    ['IOS success in a refusal-dominated round does not clear',
      null,
      async (id, name) => {
        if (name === 'VISIONOS' || name === 'ANDROID') return refused();
        return name === 'IOS' ? withHls(okData(name)) : okData(name);
      },
      false],
  ]) {
    const { refreshes, session } = countedSession(
      (counter) => `v${counter.foreground + 1}`);
    const cache = makeCache(60_000);
    if (seed) seed(cache);
    const svc = makeService(async (id, name) => {
      if (id === 'LMNOPQRSTUV') return answer(id, name);
      return refused();
    }, { session, cache, refusalCooldownMs: 60_000 });
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
    await svc.getStreams('LMNOPQRSTUV');
    const probeRefreshes = await probe(svc, refreshes);
    assert.equal(probeRefreshes > 0, clears, label);
  }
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

test('ANDROID_VR refuses but VISIONOS answers -> payload at once, no fallback, session replaced in the background', async () => {
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'ANDROID_VR') return refused();
    return okData(name);
  }, { session });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137]);
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR']);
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
  assert.equal(called.length, afterFirst); // VISIONOS failure + ANDROID_VR/ANDROID/IOS successes all cached
  assert.equal(second.cached, true);
  assert.equal(second.payload.streams.video[0].itag, 300);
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
  assert.equal(first.payload.streams.video[0].itag, 300);
  await waitFor(() => refreshArgs.length === 1, 'background replacement to start');
  assert.deepEqual(refreshArgs, ['v1']); // the refused session is the one replaced

  // A later partial refusal asks again (the per-slot once-a-minute
  // throttle lives in session.js); a replacement that does not
  // land must not surface on the response.
  const second = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(second.payload.streams.video[0].itag, 300);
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
  assert.deepEqual([...new Set(called)].sort(),
    ['ANDROID', 'ANDROID_VR', 'IOS_PRODUCER', 'VISIONOS'],
    'the fallthrough still runs each candidate once; IOS has no ok source');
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

  // VISIONOS empty but ANDROID_VR answers: ANDROID takes
  // VISIONOS's place, then IOS for the missing HLS.
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [300, 248, 137]);
  assert.equal(called.filter((n) => n === 'ANDROID').length, 1);
  assert.equal(called.filter((n) => n === 'IOS').length, 1);
  // The empty response was not response-cached as a success
  // (the fallbacks ran above); the failure is
  // failure-cached like any other, so a repeat inside the
  // window spends no upstream fetch at all.
  const snapshot = called.length;
  const repeat = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.length, snapshot);
  assert.equal(repeat.cached, true);
  assert.deepEqual(repeat.payload.streams.video.map((v) => v.itag), [300, 248, 137]);

  // Both main routes empty is not a gone video: ANDROID
  // and IOS still get their chance and the IOS_PRODUCER
  // stays unspent behind the whole union.
  const second = await svc.getStreams('LMNOPQRSTUV');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [300, 137]);
  assert.equal(called.filter((n) => n === 'IOS_PRODUCER').length, 0);

  // Every source empty: IOS is not a candidate with no
  // ok source, the IOS_PRODUCER is tried, and the
  // request fails with the empty-answer 502, not a
  // gone-video 404.
  const iosBefore = called.filter((n) => n === 'IOS').length;
  await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 502);
  assert.equal(called.filter((n) => n === 'IOS').length, iosBefore);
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

test('both main routes 404 but ANDROID answers whole -> payload (kids), IOS follows for HLS', async () => {
  const { svc, called } = recordingService(async (id, name) => {
    if (name === 'ANDROID') return okData(name);
    if (name === 'IOS') {
      const data = okData(name);
      data.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/ios.m3u8';
      return data;
    }
    return gone();
  });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(result.payload.streams.video.map((v) => v.itag), [300, 137]);
  assert.equal(result.payload.hlsManifestUrl, 'https://x.googlevideo.com/ios.m3u8');
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID', 'IOS'],
    'no retry behind both main routes 404; the producer is not spent');

  // ANDROID stating the manifest itself keeps IOS unspent.
  const { svc: svc1b, called: calls1b } = recordingService(async (id, name) => {
    if (name !== 'ANDROID') return gone();
    const data = okData(name);
    data.streamingData.hlsManifestUrl = 'https://x.googlevideo.com/android.m3u8';
    return data;
  });
  const result1b = await svc1b.getStreams('ABCDEFGHIJK');
  assert.deepEqual(result1b.payload.streams.video.map((v) => v.itag), [300]);
  assert.deepEqual(calls1b, ['VISIONOS', 'ANDROID_VR', 'ANDROID']);

  // ANDROID_VR whole while VISIONOS and ANDROID both
  // 404: IOS runs for the missing HLS and also 404s; the
  // whole union spends no producer.
  const { svc: vrOnly, called: vrCalled } = recordingService(async (id, name) =>
    name === 'ANDROID_VR' ? okData(name) : gone());
  const vrResult = await vrOnly.getStreams('ABCDEFGHIJK');
  assert.equal(vrResult.payload.streams.video[0].itag, 248);
  assert.deepEqual(vrCalled.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);

  // And a whole VISIONOS beside an ANDROID_VR 404 needs
  // no fallback.
  const { svc: vosOnly, called: vosCalled } = recordingService(async (id, name) =>
    name === 'VISIONOS' ? okData(name) : gone());
  const vosResult = await vosOnly.getStreams('ABCDEFGHIJK');
  assert.equal(vosResult.payload.streams.video[0].itag, 137);
  assert.deepEqual(vosCalled, ['VISIONOS', 'ANDROID_VR']);
});

test('both main routes and ANDROID 404 -> gone confirmed, IOS and IOS_PRODUCER never sent', async () => {
  const { svc, called } = recordingService(async () => gone());
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 404);
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID'],
    'ANDROID tried exactly once; IOS has no ok source and gone stops the producer');
  const afterFirst = called.length;
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), { code: 404, cached: true });
  assert.equal(called.length, afterFirst, 'repeat replays the gone failure cache');

  // Every attempted route 404 with its own message: the
  // first in route priority order surfaces, not the last
  // attempted.
  const distinct = makeService(async (id, name) => gone(`${name} gone`));
  await rejectsCodeMessage(() => distinct.getStreams('ABCDEFGHIJK'), 404, 'VISIONOS gone');

  // The gone window is the long one for the main routes
  // and ANDROID: past the plain window the repeat still
  // replays with no send at all.
  await withFixedNow(1_000_000, async (setNow) => {
    const { svc: svc2, called: calls2 } = recordingService(async () => gone(), {
      failureCacheMs: 1_000,
      longFailureCacheMs: 10_000,
    });
    await rejectsCode(() => svc2.getStreams('ABCDEFGHIJK'), 404);
    setNow(1_002_000);
    calls2.length = 0;
    await assert.rejects(() => svc2.getStreams('ABCDEFGHIJK'), { code: 404, cached: true });
    assert.deepEqual(calls2, [], 'the long gone window still replays past the plain window');
  });
});

test('known playability statuses keep their dispositions', async () => {
  // ERROR and LIVE_STREAM_OFFLINE are known-unplayable like
  // UNPLAYABLE, not unknown (502): both main routes 404, so
  // the one ANDROID attempt is spent, gone is confirmed,
  // and IOS and IOS_PRODUCER are not sent.
  // CONTENT_CHECK_REQUIRED and AGE_VERIFICATION_REQUIRED are
  // age restrictions by status alone, no reason text needed:
  // 403 from the main routes, with no fallback send.
  // Neither kind earns a session-replacement retry.
  for (const [status, code, calledNames] of [
    ['ERROR', 404, ['ANDROID', 'ANDROID_VR', 'VISIONOS']],
    ['LIVE_STREAM_OFFLINE', 404, ['ANDROID', 'ANDROID_VR', 'VISIONOS']],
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
    'no ANDROID, IOS or IOS_PRODUCER send for an age restriction'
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
  // refresh, no retry fetch and no fallback send is spent
  // on either mixture (the region exception below needs
  // both main routes 404, which a refused sibling is
  // not). The refusal itself still earns the background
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

test('region-restricted answer -> 404, the region restriction rides the both-main-routes-404 ANDROID send', async () => {
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(
    async (id, name) => {
      return gone('This video is not available in your country');
    },
    { session }
  );
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 404);
  // Both main routes answered 404, so the kids check
  // spends its one ANDROID attempt and the region
  // restriction rides that send; ANDROID answering the
  // same confirms gone, so IOS and IOS_PRODUCER are not
  // sent and no session-replacement retry is spent.
  assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'VISIONOS']);
  assert.deepEqual(refreshes, { foreground: 0, background: 0 });
});

test('both main routes 404: standing age restriction or 429 on IOS/producer stops the ANDROID send, region does not', async () => {
  // The one send-gate exception is narrow: a region
  // restriction rides the both-main-routes-404 ANDROID
  // send, standing ones included, but an age restriction
  // or HTTP 429 standing on IOS or the producer stops
  // even that send. The standing answer that stopped the
  // send is not masked behind the both-404 answer: the
  // producer's and ANDROID's replay through their
  // candidate attempts, and IOS's -- IOS not being a
  // candidate with no ok main/ANDROID source, and gone
  // unconfirmed where the ANDROID send stopped -- is
  // read known-only before the producer judgment, so it
  // surfaces by the usual priority. ANDROID's own
  // standing restriction is replayed by its attempt and
  // sends nothing.
  const plain = () => ({
    playabilityStatus: { status: 'SOMETHING_ELSE', reason: 'plain failure' },
  });
  const region = () => ({
    playabilityStatus: { status: 'UNPLAYABLE', reason: 'not available in your country' },
  });
  const http429 = () => {
    throw httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 });
  };
  // [standing route, standing answer, phase-2 outcome]
  // outcome: [code, message, errorCode] it surfaces with,
  // or 'payload'.
  for (const [standingRoute, standingAnswer, outcome] of [
    ['IOS', () => ageRestricted(), [403, 'age', 'age_restricted']],
    ['IOS_PRODUCER', () => ageRestricted(), [403, 'age', 'age_restricted']],
    ['IOS', region, 'payload'],
    ['IOS_PRODUCER', region, 'payload'],
    ['ANDROID', () => ageRestricted(), [403, 'age', 'age_restricted']],
  ]) {
    await withFixedNow(1_000_000, async (setNow) => {
      let phase = 1;
      const { svc, called } = recordingService(
        async (id, name) => {
          if (phase === 2) {
            if (name !== 'ANDROID') return gone();
            const data = okData(name);
            data.streamingData.hlsManifestUrl =
              'https://x.googlevideo.com/android.m3u8';
            return data;
          }
          if (name === standingRoute) return standingAnswer();
          if (name === 'VISIONOS') return plain();
          return videoOnlyData(name);
        },
        {
          failureCacheMs: 1_000,
          longFailureCacheMs: 10_000,
          cache: makeCache(300),
          session: throttledBackgroundSession(),
        }
      );
      await svc.getStreams('ABCDEFGHIJK');
      setNow(1_002_000);
      phase = 2;
      called.length = 0;
      const label = `${standingRoute} standing`;
      if (outcome === 'payload') {
        const { payload } = await svc.getStreams('ABCDEFGHIJK');
        assert.deepEqual(payload.streams.video.map((v) => v.itag), [300], label);
        assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR', 'ANDROID'], label);
      } else {
        await assert.rejects(
          () => svc.getStreams('ABCDEFGHIJK'),
          (e) => e.code === outcome[0] && e.message === outcome[1] &&
            e.errorCode === outcome[2],
          label);
        assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
          `${label}: the ANDROID send is stopped and nothing is sent`);
      }
    });
  }
  // A standing 429 sits on the plain window, so it is
  // recorded in a later round than the plain entries
  // beside it: at +900ms those still replay while the
  // standing route re-fetches and records its 429, and
  // at +1.1s they have lapsed and the 429 alone stands.
  for (const [standingRoute, outcome] of [
    ['IOS', [502, 'upstream HTTP 429', 'upstream_error']],
    ['IOS_PRODUCER', [502, 'upstream HTTP 429', 'upstream_error']],
  ]) {
    await withFixedNow(1_000_000, async (setNow) => {
      let phase = 1;
      const { svc, called } = recordingService(
        async (id, name) => {
          if (phase === 3) {
            if (name !== 'ANDROID') return gone();
            const data = okData(name);
            data.streamingData.hlsManifestUrl =
              'https://x.googlevideo.com/android.m3u8';
            return data;
          }
          if (phase === 2 && name === standingRoute) return http429();
          if (name === 'ANDROID_VR' || name === 'IOS' ||
              name === 'IOS_PRODUCER') {
            return videoOnlyData(name);
          }
          return plain();
        },
        {
          failureCacheMs: 1_000,
          longFailureCacheMs: 10_000,
          cache: makeCache(300),
          session: throttledBackgroundSession(),
        }
      );
      await svc.getStreams('ABCDEFGHIJK');
      setNow(1_000_900);
      phase = 2;
      called.length = 0;
      await svc.getStreams('ABCDEFGHIJK');
      assert.deepEqual(called,
        standingRoute === 'IOS'
          ? ['ANDROID_VR', 'IOS']
          : ['ANDROID_VR', 'IOS', 'IOS_PRODUCER'],
        `${standingRoute} records its 429 beside replayed plain entries`);
      setNow(1_001_100);
      phase = 3;
      called.length = 0;
      await assert.rejects(
        () => svc.getStreams('ABCDEFGHIJK'),
        (e) => e.code === outcome[0] && e.message === outcome[1] &&
          e.errorCode === outcome[2],
        `${standingRoute} 429 standing`);
      assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR'],
        `${standingRoute} 429 standing: the ANDROID send is stopped`);
    });
  }

});

test('restriction wording classifies uniformly on any non-OK status', async () => {
  // Age and region wording have the same activation rule:
  // neither is gated on one status, and age is judged first
  // when both appear. The outward code then decides the
  // usual path (403: main routes only; 404: the one
  // ANDROID try, which a region restriction rides).
  for (const [playabilityStatus, code, calledNames] of [
    [{ status: 'UNPLAYABLE', reason: 'Sign in to confirm your age' }, 403, ['ANDROID_VR', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'not available in your region' }, 404, ['ANDROID', 'ANDROID_VR', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'age-restricted in your country' }, 403, ['ANDROID_VR', 'VISIONOS']],
    [{ status: 'LOGIN_REQUIRED', reason: 'not available in your country' }, 404, ['ANDROID', 'ANDROID_VR', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'inappropriate content' }, 403, ['ANDROID_VR', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'region-restricted' }, 404, ['ANDROID', 'ANDROID_VR', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'This video is unavailable', subreason: 'SIGN IN TO CONFIRM YOUR AGE' }, 403, ['ANDROID_VR', 'VISIONOS']],
    [{ status: 'SOME_NEW_STATUS', reason: 'This video is unavailable', subreason: 'NOT AVAILABLE IN YOUR REGION' }, 404, ['ANDROID', 'ANDROID_VR', 'VISIONOS']],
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

test('playability failures carry their machine-readable code and log one line each', async () => {
  // Every route states the same answer, so that answer is
  // the one surfaced: its outward status and errorCode are
  // the classification, and each fresh stated failure
  // leaves one upstream-failure log line naming route,
  // status and reason as stated. The line count per
  // scenario is the fresh fetches that scenario spends:
  // a refusal is the main routes through both retries,
  // then ANDROID and the producer (8); an age restriction
  // stops at the main routes (2); a region restriction
  // and a gone answer add the both-404 ANDROID check (3);
  // an unknown status adds ANDROID and the producer (4);
  // an HTTP 429 is the main routes alone, unretried with
  // the fallback sends stopped (2). A repeat inside the
  // failure windows replays those entries and logs
  // nothing: the background replacement is throttled, so
  // a refusal entry stands instead of being deleted by a
  // landing and legitimately re-fetched (and re-logged)
  // on the repeat.
  const logged = [];
  const runScenario = async (svc, code, errorCode, expectedLines, label) => {
    const before = logged.length;
    await assert.rejects(
      () => svc.getStreams('ABCDEFGHIJK'),
      (e) => e.code === code && e.errorCode === errorCode,
      label
    );
    assert.equal(logged.length - before, expectedLines,
      `${label}: one log line per fresh failure`);
    await assert.rejects(
      () => svc.getStreams('ABCDEFGHIJK'),
      (e) => e.code === code && e.errorCode === errorCode,
      `${label} replay`
    );
    assert.equal(logged.length - before, expectedLines,
      `${label}: a failure-cache replay logs nothing`);
  };
  await withConsoleError(logged, async () => {
    for (const [playabilityStatus, code, errorCode, expectedLines] of [
      [{ status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' },
        403, 'bot_check', 8],
      [{ status: 'AGE_VERIFICATION_REQUIRED', reason: 'Sign in to confirm your age' },
        403, 'age_restricted', 2],
      [{ status: 'UNPLAYABLE', reason: 'This video is not available in your country' },
        404, 'region_restricted', 3],
      [{ status: 'LOGIN_REQUIRED', reason: 'Sign in to watch this video' },
        403, 'login_required', 8],
      // Only the measured bot-check spelling is read; another
      // spelling of the same request is a plain login refusal.
      [{ status: 'LOGIN_REQUIRED', reason: "Sign in to confirm you're not a bot" },
        403, 'login_required', 8],
      [{ status: 'UNPLAYABLE', reason: 'This video is unavailable' },
        404, 'video_unavailable', 3],
      [{ status: 'SOME_NEW_STATUS', reason: 'Something else went wrong' },
        502, 'upstream_error', 4],
      // The bot-check wording names its code only on the
      // measured LOGIN_REQUIRED answer: on another status
      // the outward status is that status's own, and the
      // code follows it instead of stating a 403 bot_check
      // beside a 404 or 502.
      [{ status: 'UNPLAYABLE', reason: 'Sign in to confirm you’re not a bot' },
        404, 'video_unavailable', 3],
      [{ status: 'SOME_NEW_STATUS', reason: 'Sign in to confirm you’re not a bot' },
        502, 'upstream_error', 4],
    ]) {
      const svc = makeService(
        async () => ({ playabilityStatus }),
        { session: throttledBackgroundSession() }
      );
      await runScenario(
        svc, code, errorCode, expectedLines,
        `${playabilityStatus.status}: ${errorCode}`);
    }
    // A non-200 upstream answer logs its HTTP status instead
    // of a playability status and reason: an HTTP 403 is a
    // refusal (8 fresh fetches, as above), an HTTP 429 is
    // rate limiting (the main routes alone).
    for (const [upstreamStatusCode, expectedLines] of [[403, 8], [429, 2]]) {
      const httpSvc = makeService(
        async () => {
          throw httpError(502, `upstream HTTP ${upstreamStatusCode}`, {
            upstreamStatusCode,
          });
        },
        { session: throttledBackgroundSession() }
      );
      await runScenario(
        httpSvc, 502, 'upstream_error', expectedLines,
        `upstream HTTP ${upstreamStatusCode}`);
    }
    // A stated status carrying a newline is quoted as stated:
    // it cannot forge a second log line. The line/paragraph
    // separators, DEL/C1 controls and format characters
    // JSON.stringify leaves raw are escaped the same way,
    // in the reason too.
    const forgedSvc = makeService(
      async () => ({
        playabilityStatus: {
          status: 'X\nupstream failure route=forged\u2028next',
          reason: 'line one\nline two\u2029para\u0085nel\u007fdel\u202ebidi\u{e0001}tag',
        },
      }),
      { session: throttledBackgroundSession() }
    );
    await runScenario(forgedSvc, 502, 'upstream_error', 4, 'forged status');
    // A stated status and reason past the log quote cap are
    // quoted to the cap, with each full length stated after
    // its quote: one failure line stays bounded however
    // long the stated values run.
    const hugeSvc = makeService(
      async () => ({
        playabilityStatus: {
          status: 'S'.repeat(300),
          reason: 'x'.repeat(10_000),
        },
      }),
      { session: throttledBackgroundSession() }
    );
    await runScenario(hugeSvc, 502, 'upstream_error', 4, 'huge status and reason');
    // At the cap boundary itself: a status of exactly 256
    // stands whole with no length stated, a reason of 257
    // is quoted to 256 with its full length after it.
    const boundarySvc = makeService(
      async () => ({
        playabilityStatus: {
          status: 'S'.repeat(256),
          reason: 'x'.repeat(257),
        },
      }),
      { session: throttledBackgroundSession() }
    );
    await runScenario(boundarySvc, 502, 'upstream_error', 4, 'cap-boundary status and reason');
  });
  assert.ok(
    logged.includes(
      'upstream failure route=visionos status="LOGIN_REQUIRED" ' +
      'reason="Sign in to confirm you’re not a bot"'
    ),
    `bot-check failure logged as stated: ${JSON.stringify(logged)}`
  );
  assert.ok(
    logged.includes('upstream failure route=visionos http=403'),
    `HTTP failure logged by status: ${JSON.stringify(logged)}`
  );
  assert.deepEqual(
    logged.filter((line) => line.endsWith(' http=429')),
    [
      'upstream failure route=visionos http=429',
      'upstream failure route=android_vr http=429',
    ],
    `HTTP 429 logged by status, main routes only: ${JSON.stringify(logged)}`
  );
  assert.ok(
    logged.every((line) => !line.includes('\n')),
    `every upstream-failure log entry is one line: ${JSON.stringify(logged)}`
  );
  assert.ok(
    logged.some((line) => line.includes('status="X\\nupstream failure route=forged\\u2028next"')),
    `stated status quoted as stated: ${JSON.stringify(logged)}`
  );
  assert.ok(
    logged.some((line) =>
      line.includes('reason="line one\\nline two\\u2029para\\u0085nel\\u007fdel\\u202ebidi\\u{e0001}tag"')),
    `stated reason quoted as stated: ${JSON.stringify(logged)}`
  );
  assert.ok(
    logged.every((line) => !/[\u007f-\u009f\u034f\u2028\u2029\p{Cf}]/u.test(line)),
    `no raw separator or control in a log entry: ${JSON.stringify(logged)}`
  );
  assert.ok(
    logged.includes(
      'upstream failure route=visionos ' +
      `status="${'S'.repeat(256)}" statusChars=300 ` +
      `reason="${'x'.repeat(256)}" reasonChars=10000`
    ),
    'a stated value past the cap is quoted to the cap with its full length'
  );
  assert.ok(
    logged.includes(
      'upstream failure route=visionos ' +
      `status="${'S'.repeat(256)}" ` +
      `reason="${'x'.repeat(256)}" reasonChars=257`
    ),
    'a value at the cap stands whole; one past it states its length'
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
  // ANDROID_VR answered from cache but expired by payload
  // time; VISIONOS, ANDROID and IOS freshly refuse (the
  // cached ANDROID_VR set makes IOS a candidate, and its
  // whole union keeps the producer unspent). The refusal
  // surfaces by the usual priority, and earns the
  // background replacement and the cooldown tally.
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
  assert.deepEqual(called.sort(), ['ABCDEFGHIJK:ANDROID', 'ABCDEFGHIJK:IOS', 'ABCDEFGHIJK:VISIONOS']);
  assert.deepEqual(refreshes, { foreground: 0, background: 1 }, 'one background replacement for the refused session');
  // The tally armed the cooldown: the next video's refusals
  // spend no foreground retry loop (each candidate route
  // once; IOS is not a candidate with no ok source); the
  // payload-less round still earns its one background
  // replacement.
  called.length = 0;
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  assert.deepEqual(called.sort(), [
    'LMNOPQRSTUV:ANDROID',
    'LMNOPQRSTUV:ANDROID_VR',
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
  assert.deepEqual(called.sort(),
    ['ANDROID', 'ANDROID_VR', 'IOS_PRODUCER', 'VISIONOS'],
    'each candidate route once, no retry fetch');
});

// One main route throws internally while its answer is
// judged (a null player answer, outside the fetch
// boundary) and the other refuses fresh; whichever lands
// second, the internal error is that route's no-status
// failure, exactly as one thrown inside the fetch: the
// sibling refusal still retries, ANDROID and IOS still
// answer, and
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
  const logged = [];
  const { payload } = await withConsoleError(
    logged, () => svc.getStreams('ABCDEFGHIJK'));
  assert.equal(payload.streams.video[0].itag, 300, 'ANDROID answers past the internal error');
  assert.equal(refreshes.background, 1, label);
  // The sibling refusal's upstream-failure log lines share
  // console.error; the internal error is the Error among them.
  const errors = logged.filter((e) => e instanceof Error);
  assert.equal(errors.length, 1, 'the hidden internal error is recorded once');
  assert.ok(errors[0] instanceof TypeError);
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
  // answers, ANDROID replaces VISIONOS and IOS follows
  // for the missing HLS, as for any other route failure.
  // Where in the attempt the error happened does not
  // turn the round into a 500.
  const { svc, called } = recordingService(async (id, name) =>
    name === 'VISIONOS' ? null : okData(name)
  );
  const logged = [];
  const { payload } = await withConsoleError(
    logged, () => svc.getStreams('ABCDEFGHIJK'));
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [300, 248, 137]);
  assert.deepEqual(called.sort(), ['ANDROID', 'ANDROID_VR', 'IOS', 'VISIONOS']);
  assert.equal(logged.length, 1, 'the hidden internal error is recorded once');
});

test('every candidate route throwing internally surfaces the first in route order', async () => {
  // Each candidate route's answer throws internally with
  // its own error when judged, fallbacks included: no
  // candidate is skipped for an internal error, and with
  // nothing else standing the first no-status failure in
  // route priority order (VISIONOS) is the one thrown;
  // the rest are recorded as hidden. IOS is not a
  // candidate with no ok source.
  const internal = (message) =>
    Object.defineProperty({}, 'videoDetails', {
      get() {
        throw new Error(message);
      },
    });
  const { svc, called } = recordingService(async (id, name) =>
    internal(`${name} internal`)
  );
  const logged = [];
  await withConsoleError(logged, () => assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.message === 'VISIONOS internal' && e.code === undefined
  ));
  assert.deepEqual(
    called.sort(),
    ['ANDROID', 'ANDROID_VR', 'IOS_PRODUCER', 'VISIONOS'],
    'every candidate route ran'
  );
  assert.deepEqual(
    logged.map((e) => e.message).sort(),
    ['ANDROID internal', 'ANDROID_VR internal', 'IOS_PRODUCER internal']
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
  const logged = [];
  await withConsoleError(logged, async () => {
    const controller = new AbortController();
    const pending = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
    await flush();
    controller.abort();
    await assert.rejects(pending, (e) => e.name === 'AbortError');
    // The subscriber settles at the abort; the hidden error
    // is recorded at the round's abort behind it, before
    // the round unwinds.
    await waitFor(() => logged.length === 1, 'the hidden internal error to be recorded');
  });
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
  const logged = [];
  await withConsoleError(logged, async () => {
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
  });
});

test('an assembly throw after finalization finalizes the round once', async () => {
  // VISIONOS answers video-only from cache, ANDROID_VR
  // refuses fresh, ANDROID complements the missing audio
  // and IOS follows for the missing HLS.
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
  assert.deepEqual(called, ['ANDROID_VR', 'ANDROID', 'IOS']);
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

test('a finalization throw carries the round cached judgment', async () => {
  // VISIONOS answers whole with HLS and ANDROID_VR refuses
  // fresh, so no fallback runs and the round is not
  // all-cached. Finalization's background replacement ask
  // throws before shaping: the error surfaces as itself
  // carrying cached: false, as a shaping throw does.
  const finalizeError = new Error('finalization broke');
  const session = {
    get: async () => sessionOf('v1'),
    refresh: () => { throw finalizeError; },
  };
  const { svc, called } = recordingService(
    async (id, name) => (name === 'ANDROID_VR' ? refused() : okData(name)),
    { session }
  );
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e === finalizeError && e.cached === false && e.code === undefined
  );
  assert.deepEqual(called, ['VISIONOS', 'ANDROID_VR']);
});
