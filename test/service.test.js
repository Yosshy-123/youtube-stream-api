'use strict';
// Service orchestration tests with stubbed upstream + session provider:
// main-route/fallback routing, refusal handling and cache flags.

const test = require('node:test');
const assert = require('node:assert/strict');

const { httpError } = require('../src/errors');
const { sleep, waitFor, raceTimeout } = require('../test-helpers/common');
const {
  okData,
  videoOnlyData,
  okBothData,
  refused,
  gone,
  sessionStub,
  recordingPlayer,
  sessionOf,
  makeService,
  makeCache,
} = require('../test-helpers/service');

test('all main routes OK -> merged payload, no refresh, no IOS fetch', async () => {
  let refreshes = 0;
  const session = sessionStub({ onRefresh: () => refreshes++ });
  const player = recordingPlayer(async (id, client) =>
    okData(client.context.clientName)
  );
  const svc = makeService(player.fetchPlayer, { session });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(Object.keys(payload.streams).sort(), ['audio', 'video']);
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137, 248]); // VISIONOS + ANDROID_VR merged
  assert.equal(refreshes, 0);
  assert.deepEqual(player.calls.map((c) => c.name).sort(), ['ANDROID_VR', 'VISIONOS']);
});

test('LOGIN_REQUIRED with stale session -> refresh + retry succeeds', async () => {
  const seen = [];
  const svc = makeService(async (id, client, session) => {
    seen.push(session?.visitorId);
    if (session?.visitorId !== 'v2') {
      return refused();
    }
    return okData(client.context.clientName);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.ok(seen.includes('v2'));
});

test('refusal survives the first refresh -> second refresh rescues', async () => {
  const svc = makeService(async (id, client, session) => {
    if (session?.visitorId !== 'v3') {
      return refused();
    }
    return okData(client.context.clientName);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('VISIONOS refuses -> IOS takes its place in the merge, ANDROID_VR still rides along', async () => {
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return refused();
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137); // IOS preferred over ANDROID_VR (248) on ties
  assert.ok(payload.streams.video.some((v) => v.itag === 248)); // ANDROID_VR merged in
});

test('ANDROID_VR-only audio (surround) is merged in next to VISIONOS audio', async () => {
  const withAudio = (entries) => ({
    playabilityStatus: { status: 'OK' },
    videoDetails: { title: 'T', lengthSeconds: '60' },
    streamingData: { expiresInSeconds: 3600, adaptiveFormats: entries },
  });
  const audio = (itag, bitrate, url) => ({ itag, mimeType: 'audio/mp4; codecs="mp4a.40.2"', audioSampleRate: '48000', bitrate, url });
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return withAudio([audio(251, 140_000, 'https://x.example.com/vos-251')]);
    if (name === 'ANDROID_VR') return withAudio([audio(251, 140_000, 'https://x.example.com/vr-251'), audio(258, 380_000, 'https://x.example.com/vr-258')]);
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
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
});

test('VISIONOS 404 but ANDROID_VR answers -> video exists, IOS takes VISIONOS place', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'VISIONOS') return gone();
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(called.includes('IOS'));
  assert.equal(payload.streams.video[0].itag, 137); // IOS
});

test('HTTP-level 403 from the player endpoint -> session refresh + retry succeeds', async () => {
  const svc = makeService(async (id, client, session) => {
    if (session?.visitorId !== 'v2') {
      const err = httpError(502, 'upstream HTTP 403');
      err.upstreamStatusCode = 403;
      throw err;
    }
    return okData(client.context.clientName);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('persistent HTTP-level 403 -> outward answer stays 502', async () => {
  const svc = makeService(async () => {
    const err = httpError(502, 'upstream HTTP 403');
    err.upstreamStatusCode = 403;
    throw err;
  });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 502 && e.message === 'upstream HTTP 403');
});

test('whole adaptive side refuses -> IOS_PRODUCER is the final fallback', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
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
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'VISIONOS' || name === 'IOS') return refused();
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 248); // ANDROID_VR alone
  assert.ok(!called.includes('IOS_PRODUCER'));
});

test('a merged set missing a whole group is complemented by one extra fetch', async () => {
  // Both main routes video-only: IOS complements, producer does not run.
  const calls1 = [];
  const svc1 = makeService(async (id, client) => {
    const name = client.context.clientName;
    calls1.push(name);
    return name === 'IOS' ? okData(name) : videoOnlyData(name);
  });
  const r1 = await svc1.getStreams('ABCDEFGHIJK');
  assert.ok(r1.payload.streams.audio.length > 0, 'IOS supplied the missing audio');
  assert.deepEqual(calls1.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);

  // IOS complement still video-only: the producer follows in
  // the same round, exactly as when IOS ran as the
  // replacement (below) — the still-missing group decides,
  // not which role IOS ran in. Without this the missing
  // group would stay missing behind the success cache.
  const calls2 = [];
  const svc2 = makeService(async (id, client) => {
    const name = client.context.clientName;
    calls2.push(name);
    if (name === 'ANDROID_VR') return refused();
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r2 = await svc2.getStreams('ABCDEFGHIJK');
  assert.ok(r2.payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.ok(calls2.includes('IOS_PRODUCER'));

  // Both main routes video-only and the IOS complement
  // video-only too: same producer follow-up.
  const calls2b = [];
  const svc2b = makeService(async (id, client) => {
    const name = client.context.clientName;
    calls2b.push(name);
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r2b = await svc2b.getStreams('ABCDEFGHIJK');
  assert.ok(r2b.payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.deepEqual(calls2b.sort(), ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);

  // IOS already ran as the replacement and a group is still
  // missing: the producer is the one extra fetch.
  const calls3 = [];
  const svc3 = makeService(async (id, client) => {
    const name = client.context.clientName;
    calls3.push(name);
    if (name === 'VISIONOS') return refused();
    return name === 'IOS_PRODUCER' ? okData(name) : videoOnlyData(name);
  });
  const r3 = await svc3.getStreams('ABCDEFGHIJK');
  assert.ok(r3.payload.streams.audio.length > 0, 'producer supplied the missing audio');
  assert.ok(calls3.includes('IOS_PRODUCER'));

  // A restriction stops complementing: the partial set returns.
  const calls4 = [];
  const svc4 = makeService(async (id, client) => {
    const name = client.context.clientName;
    calls4.push(name);
    if (name === 'VISIONOS') {
      return { playabilityStatus: { status: 'AGE_VERIFICATION_REQUIRED', reason: 'age' } };
    }
    return videoOnlyData(name);
  });
  const r4 = await svc4.getStreams('ABCDEFGHIJK');
  assert.equal(r4.payload.streams.audio.length, 0);
  assert.deepEqual(calls4.sort(), ['ANDROID_VR', 'VISIONOS']);
});

test('HTTP 429 is not retried; a 403 beside it still is', async () => {
  const httpStatus = (code) => {
    const err = httpError(502, `upstream HTTP ${code}`);
    err.upstreamStatusCode = code;
    return err;
  };
  // Both main routes 429: fallbacks run, no session-replacement
  // retry, each route once. The refused sessions are still
  // replaced in the background once the round has failed.
  let foregroundRefreshes = 0;
  let backgroundRefreshes = 0;
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (options?.background) backgroundRefreshes++;
      else foregroundRefreshes++;
    },
  });
  const calls = [];
  const svc = makeService(
    async (id, client) => {
      calls.push(client.context.clientName);
      throw httpStatus(429);
    },
    { session }
  );
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.upstreamStatusCode === 429
  );
  assert.deepEqual(calls.sort(), ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
  assert.equal(foregroundRefreshes, 0, '429 earns no session-replacement retry');
  assert.equal(backgroundRefreshes, 1, 'the failed round still replaces the refused session in the background');

  // VISIONOS 403 (retryable) beside ANDROID_VR 429: only the
  // 403 main route is retried, on the replaced session.
  const counts = {};
  const svc2 = makeService(async (id, client, sess) => {
    const name = client.context.clientName;
    counts[name] = (counts[name] ?? 0) + 1;
    if (name === 'ANDROID_VR') throw httpStatus(429);
    if (sess?.visitorId !== 'v2') throw httpStatus(403);
    return okData(name);
  });
  const { payload } = await svc2.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.equal(counts.VISIONOS, 2, 'the 403 main route was retried');
  assert.equal(counts.ANDROID_VR, 1, 'the 429 main route was not retried');
  assert.equal(counts.IOS ?? 0, 0);
});

test('VISIONOS 404 (gone) with ANDROID_VR refused -> IOS still gets its chance', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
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
  let refreshes = 0;
  const fetches = [];
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (!options?.background) refreshes++;
    },
    refreshVisitorId: () => `v${refreshes + 1}`,
    });
  const svc = makeService(async (id, client) => {
    fetches.push(client.context.clientName);
    return refused();
  }, { session, refusalCooldownMs: 60_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const refreshesAfterFirst = refreshes;
  assert.ok(refreshesAfterFirst > 0); // the first request did retry on refreshed sessions
  fetches.length = 0;
  // A different video: the first video's failures are failure-cached
  // for 15s, so only a fresh video proves the cooldown itself (not
  // the failure cache) is what suppresses the retry loop.
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, refreshesAfterFirst); // no further foreground session churn during the cooldown
  // ...but every client still gets its one attempt, so a recovered
  // egress is picked up on the very next request.
  assert.deepEqual(fetches.sort(), ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
});

test('cooldown does not block recovery: first attempts still run and can succeed', async () => {
  let refusing = true;
  const svc = makeService(async (id, client) => {
    if (refusing) return refused();
    return okData(client.context.clientName);
  }, { refusalCooldownMs: 60_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  refusing = false;
  // A different video (the first is failure-cached): its first
  // attempts run during the cooldown and succeed at once.
  const { payload } = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('a partial refusal (payload still built) does not arm the cooldown', async () => {
  let refreshes = 0;
  let allRefuse = false;
  const session = sessionStub({
    onRefresh: () => refreshes++,
    refreshVisitorId: () => `v${refreshes + 8}`,
    });
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (allRefuse || name === 'VISIONOS') return refused();
    return okData(name); // ANDROID_VR and the IOS fallback answer: a payload is built
  }, { session, refusalCooldownMs: 60_000 });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.payload.streams.video[0].itag, 137); // IOS took VISIONOS's place immediately
  // The refused session is replaced in the background, never as a
  // retry the payload waits for. (The once-a-minute cap is the
  // session provider's per-slot throttle, tested in session.test.js;
  // this stub counts every ask.)
  await waitFor(() => refreshes === 1, 'background session replacement');
  await svc.getStreams('LMNOPQRSTUV');
  await waitFor(() => refreshes === 2, 'background replacement asked again');
  // No cooldown was armed: a later all-refuse round still spends
  // session-replacement retries.
  allRefuse = true;
  await assert.rejects(() => svc.getStreams('MNOPQRSTUVW'), (e) => e.code === 403);
  assert.ok(refreshes > 2, 'refresh retries still run after a partial refusal');
});

test('ANDROID_VR down, VISIONOS OK -> degraded payload, no error, no IOS fetch', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'ANDROID_VR') throw httpError(502, 'boom');
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137]); // VISIONOS alone
  assert.ok(!called.includes('IOS'));
});

test('concurrent requests for the same video share one upstream round', async () => {
  const called = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const svc = makeService(async (id, client) => {
    called.push(client.context.clientName);
    await gate; // keep both rounds in flight until both have started
    return okData(client.context.clientName);
  });
  const pending = Promise.all([
    svc.getStreams('ABCDEFGHIJK'),
    svc.getStreams('ABCDEFGHIJK'),
    svc.getStreams('LMNOPQRSTUV'),
  ]);
  await waitFor(() => called.length >= 4, 'both upstream rounds to start');
  await sleep(100); // a duplicate round, if one were fired, would show up here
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
  let refreshes = 0;
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (!options?.background) refreshes++;
    },
    refreshVisitorId: () => `v${refreshes + 1}`,
    });
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return gone();
    return refused();
  }, { session, refusalCooldownMs: 60_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const afterFirst = refreshes;
  // A different video, so no per-video failure-cache entry can
  // explain it: only the cooldown can be suppressing the
  // session-replacement retries here.
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, afterFirst); // cooldown: no session-replacement retries
});

test('a lone refusal among other failures does not arm the cooldown', async () => {
  let refreshes = 0;
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (!options?.background) refreshes++;
    },
    refreshVisitorId: () => `v${refreshes + 1}`,
    });
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return refused();
    return gone();
  }, { session, refusalCooldownMs: 60_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const afterFirst = refreshes;
  assert.ok(afterFirst > 0);
  // A different video, so no per-video failure-cache entry can
  // explain the outcome: if a cooldown had armed, the retries
  // would be suppressed here too.
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.ok(refreshes > afterFirst); // retries still happen: no cooldown
});

test('cached flag is HIT only when every needed fetch came from cache', async () => {
  const svc = makeService(async (id, client) => okData(client.context.clientName));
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
  cache.set('visionos:ABCDEFGHIJK', okData('VISIONOS'), { ttlMs: 60_000, storedAt: Date.now() });
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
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
  let refreshes = 0;
  const session = sessionStub({ onRefresh: () => refreshes++ });
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'ANDROID_VR') return refused();
    return okData(name);
  }, { session });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137]);
  await waitFor(() => refreshes === 1, 'background session replacement');
});

test('failed client fetches are failure-cached: repeats spend no upstream fetch', async () => {
  const called = [];
  // The background session replacement is throttled (it hands the
  // same session back), so nothing deletes the failure entry early:
  // this test isolates the failure-cache window itself. The
  // replacement-lands case is covered separately below.
  const session = sessionStub({ refreshVisitorId: () => null });
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      called.push(name);
      if (name === 'VISIONOS') return refused();
      return okData(name);
    },
    { session, failureCacheMs: 400, longFailureCacheMs: 60_000 }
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
    await sleep(20);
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
      refreshArgs.push(old?.visitorId);
      if (refreshArgs.length === 1) return new Promise(() => {}); // replacement hangs
      return Promise.resolve(sessionOf('v1')); // later, no landing: neither may surface
    },
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return refused();
    return okData(name);
  }, { session });
  const first = await raceTimeout(svc.getStreams('ABCDEFGHIJK'), 800, 'still-pending');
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
  await sleep(30);
});

test('retry backoff sleep happens before the session is replaced', async () => {
  const started = Date.now();
  const order = [];
  let refreshAt = null;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      order.push('refresh');
      refreshAt = Date.now() - started;
      return sessionOf('v2');
    },
  };
  const svc = makeService(async (id, client, session) => {
    if (!order.includes('fetch')) order.push('fetch');
    if (session?.visitorId !== 'v2') return refused();
    return okData(client.context.clientName);
  }, { session, retryDelaysMs: [90, 90] });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  // Order, not a wall-clock upper bound on the first attempt:
  // how soon the first fetch runs is the scheduler's business,
  // and bounding it only flakes under load. The lower bound on
  // the refresh stays: the 90ms backoff sleep cannot elapse
  // early, so it is not a load-sensitive assertion.
  assert.ok(
    order.indexOf('fetch') !== -1 && order.indexOf('fetch') < order.indexOf('refresh'),
    `first attempt precedes session replacement, order: ${order}`
  );
  assert.ok(refreshAt >= 75, `backoff sleep precedes session replacement, refreshed at ${refreshAt}ms`);
});

test('AbortSignal: one coalesced subscriber leaving keeps the round, all leaving aborts upstream', async () => {
  const seen = []; // { id, signal }
  const gates = new Map();
  const gateFor = (id) => {
    if (!gates.has(id)) {
      let release;
      const promise = new Promise((r) => (release = r));
      gates.set(id, { promise, release });
    }
    return gates.get(id);
  };
  const svc = makeService(async (id, client, session, { signal }) => {
    seen.push({ id, signal });
    await Promise.race([
      gateFor(id).promise,
      new Promise((resolve, reject) => {
        if (!signal) return;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    ]);
    return okData(client.context.clientName);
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
    const left = await raceTimeout(s1, 800, 'still-pending');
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
      800,
      'still-pending'
    );
    assert.ok(isAbort(outcome.error));
    await sleep(30);
    assert.equal(seen.length, before);
  } finally {
    for (const g of gates.values()) g.release();
  }
});

test('an OK response with zero formats is a failure: fallback runs, never response-cached, never "gone"', async () => {
  const emptyData = () => ({
    playabilityStatus: { status: 'OK' },
    videoDetails: { title: 'T', lengthSeconds: '60' },
    streamingData: { expiresInSeconds: 3600, adaptiveFormats: [] },
  });
  const counts = {};
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    counts[name] = (counts[name] || 0) + 1;
    if (id === 'ABCDEFGHIJK' && name === 'VISIONOS') return emptyData();
    if (id === 'LMNOPQRSTUV' && (name === 'VISIONOS' || name === 'ANDROID_VR')) return emptyData();
    if (id === 'MNOPQRSTUVW') return emptyData();
    return okData(name);
  }, { failureCacheMs: 60_000, longFailureCacheMs: 60_000 });

  // VISIONOS empty but ANDROID_VR answers: IOS takes VISIONOS's place.
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [137, 248]);
  assert.equal(counts.IOS, 1);
  // The empty response was not response-cached as a success (IOS
  // ran above); the failure is failure-cached like any other, so a
  // repeat inside the window spends no upstream fetch at all.
  const snapshot = { ...counts };
  const repeat = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(counts, snapshot);
  assert.equal(repeat.cached, true);
  assert.deepEqual(repeat.payload.streams.video.map((v) => v.itag), [137, 248]);

  // Both main routes empty is not a gone video: IOS still gets its
  // chance and the IOS_PRODUCER stays unspent.
  const second = await svc.getStreams('LMNOPQRSTUV');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137]);
  assert.equal(counts.IOS_PRODUCER || 0, 0);

  // Every source empty: the IOS_PRODUCER is tried and the request
  // fails with the empty-answer 502, not a gone-video 404.
  await assert.rejects(() => svc.getStreams('MNOPQRSTUVW'), (e) => e.code === 502);
  assert.equal(counts.IOS_PRODUCER, 1);
});

test('abort during the retry backoff stops the round; a session failure surfaces untouched', async () => {
  // Both main routes refuse, so the round enters the backoff sleep
  // before replacing the session. Disconnecting there must end
  // the round at once: no session replacement, no retry fetch.
  let fetches = 0;
  let foregroundRefreshes = 0;
  let backgroundRefreshes = 0;
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (options?.background) backgroundRefreshes++;
      else foregroundRefreshes++;
    },
  });
  const svc = makeService(
    async () => {
      fetches++;
      return refused();
    },
    { session, retryDelaysMs: [5_000, 5_000] }
  );
  const controller = new AbortController();
  const pending = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  pending.catch(() => {});
  await waitFor(() => fetches === 2, 'first refusal round');
  await sleep(30); // the round is now inside the backoff sleep
  const abortedAt = Date.now();
  controller.abort();
  await assert.rejects(pending, (e) => e.name === 'AbortError');
  assert.ok(Date.now() - abortedAt < 4_000, 'the backoff sleep is cut short by the disconnect');
  await sleep(30);
  assert.equal(foregroundRefreshes, 0, 'no foreground session replacement after disconnect');
  assert.equal(backgroundRefreshes, 1, 'the recorded refusals still earn one background replacement');
  assert.equal(fetches, 2, 'no retry fetch after disconnect');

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

test('both main routes 404 but IOS answers whole -> payload, complete set (kids)', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'IOS') return okBothData(name);
    return gone();
  });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(result.payload.streams.video[0].itag, 137, 'IOS payload answers');
  assert.equal(result.complete, true, 'whole track source + ANDROID_VR 404 is a complete set');
  assert.equal(called.filter((n) => n === 'IOS').length, 1);
  assert.ok(!called.includes('IOS_PRODUCER'));

  // Symmetric: ANDROID_VR whole while VISIONOS and IOS both 404.
  const vrOnly = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'ANDROID_VR') return okBothData(name);
    return gone();
  });
  const vrResult = await vrOnly.getStreams('ABCDEFGHIJK');
  assert.equal(vrResult.payload.streams.video[0].itag, 248);
  assert.equal(vrResult.complete, true, 'whole ANDROID_VR + track side 404 is a complete set');

  // And a whole VISIONOS beside an ANDROID_VR 404 needs no IOS.
  const vosOnly = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return okBothData(name);
    return gone();
  });
  assert.equal((await vosOnly.getStreams('ABCDEFGHIJK')).complete, true);
});

test('both main routes and IOS 404 -> gone is failure-cached, IOS tried once, IOS_PRODUCER never', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    called.push(client.context.clientName);
    return gone();
  });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 404);
  assert.equal(called.filter((n) => n === 'IOS').length, 1, 'IOS tried exactly once');
  const afterFirst = called.length;
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 404 && e.cached === true
  );
  assert.equal(called.length, afterFirst, 'repeat replays the gone failure cache');
  assert.ok(!called.includes('IOS_PRODUCER'));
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
    let refreshes = 0;
    const called = [];
    const session = sessionStub({ onRefresh: () => refreshes++ });
    const svc = makeService(
      async (id, client) => {
        called.push(client.context.clientName);
        return { playabilityStatus: { status } };
      },
      { session }
    );
    await assert.rejects(
      () => svc.getStreams('ABCDEFGHIJK'),
      (e) => e.code === code && e.message === `playability: ${status}`,
      status
    );
    assert.deepEqual(called.sort(), calledNames, status);
    assert.equal(refreshes, 0, status);
  }
});

test('age-restricted answer -> 403 with no retry, fallback or cooldown', async () => {
  let refreshes = 0;
  const called = [];
  const session = sessionStub({
    onRefresh: () => refreshes++,
    refreshVisitorId: () => `v${refreshes + 1}`,
    });
  const svc = makeService(
    async (id, client, session) => {
      const name = client.context.clientName;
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
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  assert.deepEqual(
    called.sort(),
    ['ABCDEFGHIJK:ANDROID_VR', 'ABCDEFGHIJK:VISIONOS'],
    'no IOS or IOS_PRODUCER fallback for an age restriction'
  );
  assert.equal(refreshes, 0, 'no session-replacement retry for an age restriction');
  const { payload } = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(payload.streams.video[0].itag, 137, 'retry loop still runs: no cooldown armed');
  assert.ok(refreshes > 0);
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
    let foregroundRefreshes = 0;
    let backgroundRefreshes = 0;
    const called = [];
    const session = sessionStub({
      onRefresh: (old, options) => {
        if (options?.background) backgroundRefreshes++;
        else foregroundRefreshes++;
      },
    });
    const svc = makeService(
      async (videoId, client) => {
        const name = client.context.clientName;
        called.push(name);
        return name === 'VISIONOS' ? { playabilityStatus: restricted } : refused();
      },
      { session }
    );
    // The restriction surfaces, not the refusal beside it.
    await assert.rejects(() => svc.getStreams(id), (e) => e.code === code);
    assert.deepEqual(called.sort(), ['ANDROID_VR', 'VISIONOS'], `${id}: main routes only, once each`);
    assert.equal(foregroundRefreshes, 0, `${id}: no foreground session replacement for a mixed restriction`);
    assert.equal(backgroundRefreshes, 1, `${id}: the refusal beside the restriction is replaced in the background`);
  }
});

test('region-restricted answer -> 404, IOS tried once as for any both-main-routes 404', async () => {
  let refreshes = 0;
  const called = [];
  const session = sessionStub({ onRefresh: () => refreshes++ });
  const svc = makeService(
    async (id, client) => {
      called.push(client.context.clientName);
      return gone('This video is not available in your country');
    },
    { session }
  );
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 404);
  // Both main routes answered 404, so the gone/kids rule spends
  // its one IOS attempt; IOS_PRODUCER and session-replacement
  // retries are not spent on a restricted answer.
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'IOS', 'VISIONOS']);
  assert.equal(refreshes, 0);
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
  ]) {
    const called = [];
    const svc = makeService(async (id, client) => {
      called.push(client.context.clientName);
      return { playabilityStatus };
    });
    await assert.rejects(
      () => svc.getStreams('ABCDEFGHIJK'),
      (e) => e.code === code,
      JSON.stringify(playabilityStatus)
    );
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
  let fetches = 0;
  const svc = makeService(
    async () => {
      fetches++;
      return { playabilityStatus: { status: 'AGE_VERIFICATION_REQUIRED', reason: 'age' } };
    },
    { failureCacheMs: 200, longFailureCacheMs: 5_000 }
  );
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const afterFirst = fetches;
  await sleep(300); // past the plain window, inside the gone window
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 403 && e.cached === true
  );
  assert.equal(fetches, afterFirst, 'no re-fetch inside the gone-length window');

  // Beside a live but incomplete source, the partial body's
  // deadline follows that same window instead of the plain
  // partial span: re-running the round sooner would only replay
  // the restriction.
  const partialSvc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'VISIONOS') {
        return { playabilityStatus: { status: 'AGE_VERIFICATION_REQUIRED', reason: 'age' } };
      }
      return videoOnlyData(name); // video-only: the set stays partial
    },
    { failureCacheMs: 200, longFailureCacheMs: 5_000 }
  );
  const partial = await partialSvc.getStreams('ABCDEFGHIJK');
  assert.equal(partial.complete, false);
  assert.ok(
    partial.bodyCacheUntilAt - Date.now() > 200 &&
      partial.bodyCacheUntilAt - Date.now() <= 5_000,
    `partial deadline follows the restricted window: ${partial.bodyCacheUntilAt - Date.now()}`
  );
});

test('an all-expired round still replaces a refused session and arms the cooldown', async () => {
  // ANDROID_VR answered from cache but expired by payload time;
  // VISIONOS and IOS freshly refuse. The outward answer stays
  // the already-expired 502, but the refusals earn the
  // background replacement and the cooldown tally (2 of 3).
  const cache = makeCache(60_000);
  cache.set('android_vr:ABCDEFGHIJK', okBothData('ANDROID_VR', 1), { storedAt: Date.now() - 2_000, ttlMs: 60_000 });
  let refreshes = 0;
  const session = sessionStub({ onRefresh: () => refreshes++ });
  const called = [];
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      called.push(`${id}:${name}`);
      return refused();
    },
    { cache, session, refusalCooldownMs: 60_000 }
  );
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message.includes('already-expired')
  );
  assert.deepEqual(called.sort(), ['ABCDEFGHIJK:IOS', 'ABCDEFGHIJK:VISIONOS']);
  assert.equal(refreshes, 1, 'one background replacement for the refused session');
  // The tally armed the cooldown: the next video's refusals
  // spend no foreground retry loop (each client once); the
  // payload-less round still earns its one background
  // replacement.
  called.length = 0;
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.deepEqual(called.sort(), [
    'LMNOPQRSTUV:ANDROID_VR',
    'LMNOPQRSTUV:IOS',
    'LMNOPQRSTUV:IOS_PRODUCER',
    'LMNOPQRSTUV:VISIONOS',
  ]);
  assert.equal(refreshes, 2, 'cooldown suppressed the retry loop; only the background replacement was spent');
});

test('playability text is as stated; textless parts state nothing', async () => {
  const answer = (playabilityStatus) =>
    makeService(async () => ({ playabilityStatus }));
  // Reason and subreason are joined as stated; a part with no
  // text in it (empty or whitespace-only) contributes nothing,
  // so the message is never blank.
  await assert.rejects(
    () =>
      answer({ status: 'LOGIN_REQUIRED', reason: '   ', subreason: '\t' }).getStreams(
        'ABCDEFGHIJK'
      ),
    (e) => e.code === 403 && e.message === 'playability: LOGIN_REQUIRED'
  );
  await assert.rejects(
    () =>
      answer({ status: 'LOGIN_REQUIRED', reason: '  ', subreason: ' real sub ' }).getStreams(
        'ABCDEFGHIJK'
      ),
    (e) => e.code === 403 && e.message === ' real sub '
  );
  // Empty reason and subreason state nothing: the status alone
  // is the message. A textless or non-string status is unknown.
  await assert.rejects(
    () =>
      answer({ status: 'LOGIN_REQUIRED', reason: '', subreason: '' }).getStreams(
        'ABCDEFGHIJK'
      ),
    (e) => e.code === 403 && e.message === 'playability: LOGIN_REQUIRED'
  );
  await assert.rejects(
    () => answer({ status: '  ', reason: '  ' }).getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message === 'playability: unknown'
  );
  await assert.rejects(
    () => answer({ status: '', reason: '' }).getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message === 'playability: unknown'
  );
  await assert.rejects(
    () => answer({ status: 'UNPLAYABLE', reason: '  ' }).getStreams('ABCDEFGHIJK'),
    (e) => e.code === 404 && e.message === 'playability: UNPLAYABLE'
  );
  // Restriction text with surrounding spaces still restricts:
  // no retry round is spent on it (two main routes only), and
  // the message is kept as stated.
  let fetches = 0;
  const restricted = makeService(async () => {
    fetches++;
    return {
      playabilityStatus: { status: 'LOGIN_REQUIRED', reason: ' Sign in to confirm your age ' },
    };
  });
  await assert.rejects(
    () => restricted.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 403 && e.message === ' Sign in to confirm your age '
  );
  assert.equal(fetches, 2, 'a restriction earns no session-replacement retry');
});

test('a total refusal earns background replacement, and its landing deletes the entries', async () => {
  let fetches = 0;
  let foregroundRefreshes = 0;
  let backgroundRefreshes = 0;
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (options?.background) backgroundRefreshes++;
      else foregroundRefreshes++;
    },
    refreshVisitorId: () => 'v2',
  });
  const svc = makeService(async () => {
    fetches++;
    return refused();
  }, { session });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  assert.equal(foregroundRefreshes, 2, 'the retry loop spent its two replacements');
  assert.equal(backgroundRefreshes, 1, 'the failed round asks for one background replacement');
  const afterFirst = fetches;
  await new Promise((r) => setImmediate(r)); // the background landing deletes the entries
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  assert.ok(fetches > afterFirst, 'repeat re-fetches instead of replaying the deleted entries');
});

test('no session resolved: the retry loop breaks before the dead backoff', async () => {
  let fetches = 0;
  let refreshes = 0;
  const session = {
    get: async () => null,
    refresh: async () => {
      refreshes++;
      return sessionOf('v2');
    },
  };
  const svc = makeService(
    async () => {
      fetches++;
      return refused();
    },
    { session, retryDelaysMs: [5_000, 5_000] }
  );
  const startedAt = Date.now();
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  assert.ok(Date.now() - startedAt < 4_000, 'no backoff sleep was spent with nothing to replace');
  assert.equal(refreshes, 0, 'no session replacement was asked for');
  assert.equal(fetches, 4, 'each client once, no retry fetch');
});
