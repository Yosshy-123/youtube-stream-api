'use strict';
// Service orchestration tests with faked upstream + session provider.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStreamService } = require('../src/service');
const { createTtlCache } = require('../src/cache');
const { limitConcurrency } = require('../src/limit');
const { httpError } = require('../src/errors');

const adaptive = (itag) => ({
  expiresInSeconds: 21540,
  adaptiveFormats: [{ itag, mimeType: 'video/mp4; codecs="avc1.64002a"', url: `https://x.example.com/${itag}`, width: 1920, height: 1080, qualityLabel: '1080p' }],
});
const okData = (clientName) => ({
  playabilityStatus: { status: 'OK' },
  videoDetails: { title: 'T', lengthSeconds: '60' },
  streamingData: adaptive(clientName === 'ANDROID_VR' ? 248 : clientName === 'IOS_PRODUCER' ? 299 : 137), // distinct itags so tests can tell sources apart
});

const sessionOf = (visitorId) => ({ visitorId, cookie: `VISITOR_INFO1_LIVE=${visitorId}` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond, what) => {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};
const makeSession = () => {
  let n = 0;
  return {
    get: async () => sessionOf('v1'),
    refresh: async () => sessionOf(`v${++n + 1}`),
  };
};

// Harness defaults: the failure windows match production
// (15s/60s), but the source cache and body-cache span are 60s
// (production: the 2h cache TTL) with 100 entries (production:
// 1,000), and the retry backoff and cooldown are zeroed; tests
// that exercise those pass their own values.
const makeService = (fetchPlayer, extra = {}) =>
  createStreamService({
    // Like the production player client: the session resolver is
    // called when the fetch starts, and the mock receives the
    // resolved session.
    fetchPlayer: async (id, client, resolveSession, signal, options) =>
      fetchPlayer(
        id,
        client,
        typeof resolveSession === 'function' ? await resolveSession() : resolveSession,
        signal,
        options
      ),
    cache: createTtlCache({ ttlMs: 60_000, maxEntries: 100 }),
    session: makeSession(),
    retryDelaysMs: [0, 0], // no real backoff in tests
    refusalCooldownMs: 0,
    negativeCacheMs: 15_000,
    goneCacheMs: 60_000,
    bodyCacheTtlMs: 60_000, // matches the harness source cache (production: cacheTtlMs)
    ...extra,
  });

// A source carrying both groups (video + audio), for complete-set
// checks; okData above is video-only.
const okBothData = (clientName, expiresInSeconds = 21540) => ({
  playabilityStatus: { status: 'OK' },
  videoDetails: { title: 'T', lengthSeconds: '60' },
  streamingData: {
    expiresInSeconds,
    adaptiveFormats: [
      { itag: clientName === 'ANDROID_VR' ? 248 : 137, mimeType: 'video/mp4; codecs="avc1.64002a"', url: 'https://x.example.com/v', width: 1920, height: 1080, qualityLabel: '1080p' },
      {
        itag: 251, mimeType: 'audio/webm; codecs="opus"', url: 'https://x.example.com/a', bitrate: 140_000, audioSampleRate: '48000',
        audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: true },
      },
    ],
  },
});

test('all primaries OK -> merged payload, no refresh, no IOS fetch', async () => {
  let refreshes = 0;
  const called = [];
  const session = { get: async () => sessionOf('v1'), refresh: async () => { refreshes++; return sessionOf('v2'); } };
  const svc = makeService(async (id, client) => {
    called.push(client.context.clientName);
    return okData(client.context.clientName);
  }, { session });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(Object.keys(payload.streams).sort(), ['audio', 'video']);
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137, 248]); // VISIONOS + VR merged
  assert.equal(refreshes, 0);
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'VISIONOS']);
});

test('LOGIN_REQUIRED with stale session -> refresh + retry succeeds', async () => {
  const seen = [];
  const svc = makeService(async (id, client, sess) => {
    seen.push(sess?.visitorId);
    if (sess?.visitorId !== 'v2') {
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    }
    return okData(client.context.clientName);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.ok(seen.includes('v2'));
});

test('refusal survives the first refresh -> second refresh rescues', async () => {
  const svc = makeService(async (id, client, sess) => {
    if (sess?.visitorId !== 'v3') {
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    }
    return okData(client.context.clientName);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('session carries the PO token when a provider is configured', async () => {
  const seen = [];
  const pot = { get: async () => 'TOKEN', refresh: async () => 'TOKEN2' };
  const svc = makeService(async (id, client, sess) => {
    seen.push(sess?.poToken);
    return okData(client.context.clientName);
  }, { pot });
  await svc.getStreams('ABCDEFGHIJK');
  assert.ok(seen.length > 0 && seen.every((t) => t === 'TOKEN'));
});

test('VISIONOS refuses -> IOS takes its place in the merge, VR still rides along', async () => {
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137); // IOS preferred over VR (248) on ties
  assert.ok(payload.streams.video.some((v) => v.itag === 248)); // VR merged in
});

test('VR-only audio (surround) is merged in next to VISIONOS audio', async () => {
  const withAudio = (entries) => ({
    playabilityStatus: { status: 'OK' },
    videoDetails: { title: 'T', lengthSeconds: '60' },
    streamingData: { expiresInSeconds: 21540, adaptiveFormats: entries },
  });
  const audio = (itag, bitrate, url) => ({ itag, mimeType: 'audio/mp4; codecs="mp4a.40.2"', audioSampleRate: '48000', bitrate, url });
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return withAudio([audio(251, 140_000, 'https://x.example.com/vos-251')]);
    if (name === 'ANDROID_VR') return withAudio([audio(251, 140_000, 'https://x.example.com/vr-251'), audio(258, 380_000, 'https://x.example.com/vr-258')]);
    return okData(name);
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
  const svc = makeService(async () => ({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } }));
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
});

test('both primaries 404 (gone) -> no IOS or IOS_PRODUCER fetch is spent, 404 surfaces', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
  });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 404);
  assert.ok(!called.includes('IOS'));
  assert.ok(!called.includes('IOS_PRODUCER'));
});

test('VISIONOS 404 but VR answers -> video exists, IOS takes VISIONOS place', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(called.includes('IOS'));
  assert.equal(payload.streams.video[0].itag, 137); // IOS
});

test('HTTP-level 403 from the player endpoint -> session refresh + retry succeeds', async () => {
  const svc = makeService(async (id, client, sess) => {
    if (sess?.visitorId !== 'v2') {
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
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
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
    if (name === 'VISIONOS' || name === 'IOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 248); // VR alone
  assert.ok(!called.includes('IOS_PRODUCER'));
});

test('VISIONOS 404 (gone) with VR refused -> IOS still gets its chance', async () => {
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
    if (name === 'ANDROID_VR') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okData(name);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(called.includes('IOS')); // only both-primaries-404 proves the video is gone
  assert.equal(payload.streams.video[0].itag, 137); // IOS answered
  assert.ok(!called.includes('IOS_PRODUCER'));
});

test('total refusal arms the cooldown: the next request skips session-refresh retries', async () => {
  let refreshes = 0;
  const fetches = [];
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => { refreshes++; return sessionOf(`v${refreshes + 1}`); },
  };
  const svc = makeService(async (id, client) => {
    fetches.push(client.context.clientName);
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  }, { session, refusalCooldownMs: 60_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const refreshesAfterFirst = refreshes;
  assert.ok(refreshesAfterFirst > 0); // the first request did retry on refreshed sessions
  fetches.length = 0;
  // A different video: the first video's failures are negative-cached
  // for 15s, so only a fresh video proves the cooldown itself (not
  // the negative cache) is what suppresses the retry loop.
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, refreshesAfterFirst); // no further session churn during the cooldown
  // ...but every client still gets its one attempt, so a recovered
  // egress is picked up on the very next request.
  assert.deepEqual(fetches.sort(), ['ANDROID_VR', 'IOS', 'IOS_PRODUCER', 'VISIONOS']);
});

test('cooldown does not block recovery: first attempts still run and can succeed', async () => {
  let refusing = true;
  const svc = makeService(async (id, client) => {
    if (refusing) return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okData(client.context.clientName);
  }, { refusalCooldownMs: 60_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  refusing = false;
  // A different video (the first is negative-cached): its first
  // attempts run during the cooldown and succeed at once.
  const { payload } = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('a partial refusal (payload still built) does not arm the cooldown', async () => {
  let refreshes = 0;
  let allRefuse = false;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => { refreshes++; return sessionOf(`v${refreshes + 8}`); },
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (allRefuse || name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okData(name); // VR and the IOS fallback answer: a payload is built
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
  // session-refresh retries.
  allRefuse = true;
  await assert.rejects(() => svc.getStreams('MNOPQRSTUVW'), (e) => e.code === 403);
  assert.ok(refreshes > 2, 'refresh retries still run after a partial refusal');
});

test('VR down, VISIONOS OK -> degraded payload, no error, no IOS fetch', async () => {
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
  await sleep(30); // a duplicate round, if one were fired, would show up here
  assert.equal(called.length, 4);
  release();
  const [a, b, c] = await pending;
  assert.equal(a.payload, b.payload); // same shared round, not two fetches
  assert.notEqual(a.payload, c.payload);
  // Coalesced subscribers share the round's body-cache deadline
  // and sequence exactly; the other video's round has its own.
  assert.equal(a.bodyCacheUntil, b.bodyCacheUntil);
  assert.equal(a.roundSeq, b.roundSeq);
  assert.notEqual(a.roundSeq, c.roundSeq);
  assert.deepEqual(called.sort(), ['ANDROID_VR', 'ANDROID_VR', 'VISIONOS', 'VISIONOS']); // 2 videos x 2 primaries
});

test('VISIONOS 404 while the rest refuse -> cooldown arms and 403 surfaces', async () => {
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => { refreshes++; return sessionOf(`v${refreshes + 1}`); },
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  }, { session, refusalCooldownMs: 60_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const afterFirst = refreshes;
  // A different video, so no per-video failure-cache entry can
  // explain it: only the cooldown can be suppressing the
  // session-refresh retries here.
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, afterFirst); // cooldown: no session-refresh retries
});

test('a lone refusal among other failures does not arm the cooldown', async () => {
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => { refreshes++; return sessionOf(`v${refreshes + 1}`); },
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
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
  // VISIONOS is already in the response cache; VR has no entry, so
  // its failure is a fresh upstream fetch and the response is a
  // MISS despite the cached half.
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  cache.set('visionos:ABCDEFGHIJK', okData('VISIONOS'));
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'ANDROID_VR') throw httpError(502, 'boom');
    return okData(name);
  }, { cache });
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.cached, false);
  // The repeat spends no upstream fetch at all (VISIONOS from the
  // response cache, VR's failure from the negative cache): a HIT.
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(second.cached, true);
});

test('VR refuses but VISIONOS answers -> payload at once, session replaced in the background', async () => {
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => { refreshes++; return sessionOf('v2'); },
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'ANDROID_VR') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okData(name);
  }, { session });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137]);
  await waitFor(() => refreshes === 1, 'background session replacement');
});

test('failed client fetches are negative-cached: repeats spend no upstream fetch', async () => {
  const called = [];
  // The background session replacement is throttled (it hands the
  // same session back), so nothing deletes the failure entry early:
  // this test isolates the negative-cache window itself. The
  // replacement-lands case is covered separately below.
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async (old) => old,
  };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      called.push(name);
      if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return okData(name);
    },
    { session, negativeCacheMs: 400, goneCacheMs: 60_000 }
  );
  await svc.getStreams('ABCDEFGHIJK');
  const afterFirst = called.length;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.length, afterFirst); // VISIONOS failure + IOS/VR successes all cached
  assert.equal(second.cached, true);
  assert.equal(second.payload.streams.video[0].itag, 137);
  // Once the negative window lapses, recovery is picked up: the
  // failed client is fetched again.
  const deadline = Date.now() + 10_000;
  while (called.length === afterFirst && Date.now() < deadline) {
    await sleep(20);
    await svc.getStreams('ABCDEFGHIJK');
  }
  assert.ok(called.length > afterFirst, 'failed client refetched after the negative window');
});

test('a gone video is negative-cached: repeats rethrow 404 without upstream fetches', async () => {
  let calls = 0;
  const svc = makeService(
    async () => {
      calls++;
      return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
    },
    { negativeCacheMs: 60_000, goneCacheMs: 60_000 }
  );
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 404);
  const afterFirst = calls;
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 404 && e.cached === true);
  assert.equal(calls, afterFirst);
});

test('partial refusal: background session replacement never blocks the payload', async () => {
  const refreshArgs = [];
  const session = {
    get: async () => sessionOf('v1'),
    refresh: (old) => {
      refreshArgs.push(old?.visitorId);
      if (refreshArgs.length === 1) return new Promise(() => {}); // replacement hangs
      throw new Error('replacement failed'); // later throws synchronously: neither may surface
    },
  };
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okData(name);
  }, { session });
  const first = await Promise.race([
    svc.getStreams('ABCDEFGHIJK'),
    sleep(800).then(() => 'still-pending'),
  ]);
  assert.notEqual(first, 'still-pending', 'payload is not held back for the background replacement');
  assert.equal(first.payload.streams.video[0].itag, 137);
  await waitFor(() => refreshArgs.length === 1, 'background replacement to start');
  assert.deepEqual(refreshArgs, ['v1']); // the refused session is the one replaced

  // A later partial refusal asks again (the per-slot once-a-minute
  // throttle lives in session.js); a synchronous throw from the
  // replacement must be swallowed, not surface on the response.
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
  const svc = makeService(async (id, client, sess) => {
    if (!order.includes('fetch')) order.push('fetch');
    if (sess?.visitorId !== 'v2') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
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
  const svc = makeService(async (id, client, sess, signal) => {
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
    const left = await Promise.race([s1, sleep(800).then(() => 'still-pending')]);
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
    const outcome = await Promise.race([
      settle(svc.getStreams('MNOPQRSTUVW', { signal: dead.signal })),
      sleep(800).then(() => 'still-pending'),
    ]);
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
    streamingData: { expiresInSeconds: 21540, adaptiveFormats: [] },
  });
  const counts = {};
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    counts[name] = (counts[name] || 0) + 1;
    if (id === 'ABCDEFGHIJK' && name === 'VISIONOS') return emptyData();
    if (id === 'LMNOPQRSTUV' && (name === 'VISIONOS' || name === 'ANDROID_VR')) return emptyData();
    if (id === 'MNOPQRSTUVW') return emptyData();
    return okData(name);
  }, { negativeCacheMs: 60_000, goneCacheMs: 60_000 });

  // VISIONOS empty but VR answers: IOS takes VISIONOS's place.
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [137, 248]);
  assert.equal(counts.IOS, 1);
  // The empty response was not response-cached as a success (IOS
  // ran above); the failure is negative-cached like any other, so a
  // repeat inside the window spends no upstream fetch at all.
  const snapshot = { ...counts };
  const repeat = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(counts, snapshot);
  assert.equal(repeat.cached, true);
  assert.deepEqual(repeat.payload.streams.video.map((v) => v.itag), [137, 248]);

  // Both primaries empty is not a gone video: IOS still gets its
  // chance and the producer stays unspent.
  const second = await svc.getStreams('LMNOPQRSTUV');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137]);
  assert.equal(counts.IOS_PRODUCER || 0, 0);

  // Every source empty: the producer is tried and the request
  // fails with the empty-answer 502, not a gone-video 404.
  await assert.rejects(() => svc.getStreams('MNOPQRSTUVW'), (e) => e.code === 502);
  assert.equal(counts.IOS_PRODUCER, 1);
});

test('abort during the retry backoff stops the round; a session failure surfaces as-is', async () => {
  // Both primaries refuse, so the round enters the backoff sleep
  // before replacing the session. Disconnecting there must end
  // the round at once: no session replacement, no retry fetch.
  let fetches = 0;
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      return sessionOf('v2');
    },
  };
  const svc = makeService(
    async () => {
      fetches++;
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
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
  assert.ok(Date.now() - abortedAt < 1_000, 'the backoff sleep is cut short by the disconnect');
  await sleep(30);
  assert.equal(refreshes, 0, 'no session replacement after disconnect');
  assert.equal(fetches, 2, 'no retry fetch after disconnect');

  // A session provider failure (with a signal attached) surfaces
  // as that failure, and spends no upstream fetch.
  let upstream = 0;
  const broken = makeService(
    async (id, client) => {
      upstream++;
      return okData(client.context.clientName);
    },
    {
      session: {
        get: async () => {
          throw new Error('session store down');
        },
        refresh: async () => sessionOf('v2'),
      },
    }
  );
  const live = new AbortController();
  await assert.rejects(
    () => broken.getStreams('ABCDEFGHIJK', { signal: live.signal }),
    /session store down/
  );
  assert.equal(upstream, 0);
});

test('a cached empty answer is evicted and refetched, never served as a success', async () => {
  // A cache entry holding an empty answer is never a success: the
  // service drops it and fetches fresh.
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  cache.set('visionos:ABCDEFGHIJK', {
    playabilityStatus: { status: 'OK' },
    videoDetails: { title: 'T', lengthSeconds: '60' },
    streamingData: { expiresInSeconds: 21540, adaptiveFormats: [] },
  });
  const called = [];
  const svc = makeService(
    async (id, client) => {
      called.push(client.context.clientName);
      return okData(client.context.clientName);
    },
    { cache }
  );
  const { payload, cached } = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(payload.streams.video.map((v) => v.itag), [137, 248]);
  assert.ok(called.includes('VISIONOS'), 'the empty cached entry was not served');
  assert.equal(cached, false);
});

test('negative-cache hits do not re-arm the refusal cooldown', async () => {
  let fetches = 0;
  const svc = makeService(async (id, client, sess) => {
    fetches++;
    if (id === 'ABCDEFGHIJK') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    if (sess?.visitorId === 'v1') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okData(client.context.clientName);
  }, { refusalCooldownMs: 200, negativeCacheMs: 10_000, goneCacheMs: 10_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const afterFirst = fetches;
  await sleep(120);
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  assert.equal(fetches, afterFirst, 'second answer came from the negative cache');
  await sleep(120); // past the original cooldown, inside a re-armed one
  const { payload } = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(payload.streams.video[0].itag, 137, 'retry loop still runs for a new video');
});

test('complete requires each of the track source and VR to carry both groups', async () => {
  const audioOnly = (name) => ({
    playabilityStatus: { status: 'OK' },
    videoDetails: { title: 'T', lengthSeconds: '60' },
    streamingData: {
      expiresInSeconds: 21540,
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
  // The 60s harness source cache bounds the body deadline, not
  // the stated 21540s URL lifetime. It ages from the fetch start
  // (between the two timestamps), so the upper bound is judged
  // from afterFirst.
  assert.ok(
    first.bodyCacheUntil - afterFirst <= 60_000 && first.bodyCacheUntil - beforeFirst > 55_000,
    `body deadline bounded by the source cache: ${first.bodyCacheUntil - beforeFirst}`
  );
  const second = await whole.getStreams('ABCDEFGHIJK');
  assert.equal(second.cached, true);
  assert.equal(second.complete, true, 'a complete set from cached sources is still complete');
  assert.ok(second.bodyCacheUntil <= first.bodyCacheUntil, 'the deadline does not restart');
  assert.ok(second.roundSeq > first.roundSeq, 'each round carries its own sequence');

  // Video-only sources: both payload groups are not filled.
  const videoOnly = makeService(async (id, client) => okData(client.context.clientName));
  assert.equal((await videoOnly.getStreams('ABCDEFGHIJK')).complete, false);

  // A video-only track source merged with a whole VR fills both
  // payload groups, but the set is partial and must not count as
  // complete (it must never be body-cached as the full set).
  const partialTrack = makeService(async (id, client) => {
    const name = client.context.clientName;
    return name === 'ANDROID_VR' ? okBothData(name) : okData(name);
  });
  const partial = await partialTrack.getStreams('ABCDEFGHIJK');
  assert.ok(partial.payload.streams.video.length > 0 && partial.payload.streams.audio.length > 0);
  assert.equal(partial.complete, false, 'video-only track source is not complete');

  // Symmetrically, an audio-only VR next to a whole track source.
  const partialVr = makeService(async (id, client) => {
    const name = client.context.clientName;
    return name === 'ANDROID_VR' ? audioOnly(name) : okBothData(name);
  });
  assert.equal((await partialVr.getStreams('ABCDEFGHIJK')).complete, false);

  // VISIONOS down, IOS whole, VR whole: complete via the fallback.
  const viaIos = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okBothData(name);
  });
  assert.equal((await viaIos.getStreams('ABCDEFGHIJK')).complete, true);
});

test('a long Retry-After cooldown is not shortened by a later plain refusal round', async () => {
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => { refreshes++; return sessionOf(`v${refreshes + 1}`); },
  };
  const svc = makeService(async (id, client, sess) => {
    if (id === 'ABCDEFGHIJK') {
      const err = httpError(502, 'upstream HTTP 429');
      err.upstreamStatusCode = 429;
      err.retryAfterMs = 60_000;
      throw err;
    }
    if (sess?.visitorId === 'v1') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okData(client.context.clientName);
  }, { session, refusalCooldownMs: 20_000, negativeCacheMs: 10_000, goneCacheMs: 10_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 502);
  // A different video refusing plainly inside the Retry-After
  // window must not re-arm the cooldown to a mere 20s, and its own
  // retry loop stays suppressed by the running window.
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, 0, 'no session-refresh retry inside the Retry-After window');
});

test('negative-cache refusals do not spend a session-refresh retry', async () => {
  let refreshes = 0;
  let fetches = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => { refreshes++; return sessionOf('v2'); },
  };
  const svc = makeService(async (id, client) => {
    fetches++;
    if (client.context.clientName === 'VISIONOS') {
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    }
    return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'no' } };
  }, { session, negativeCacheMs: 10_000, goneCacheMs: 10_000 });
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'));
  const fetchesAfterFirst = fetches;
  const refreshesAfterFirst = refreshes;
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'));
  assert.equal(fetches, fetchesAfterFirst, 'repeat served from the negative cache');
  assert.equal(refreshes, refreshesAfterFirst, 'no session replacement for a cached refusal');
});

test('failures completed before a disconnect are still negative-cached', async () => {
  let fetches = 0;
  const names = [];
  const svc = makeService(async (id, client, sess, signal) => {
    fetches++;
    const name = client.context.clientName;
    names.push(name);
    if (name === 'IOS') {
      // Hang until the client disconnects.
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' })), { once: true });
      });
    }
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okData(name);
  }, { negativeCacheMs: 10_000, goneCacheMs: 10_000 });
  const controller = new AbortController();
  const pending = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  await waitFor(() => fetches >= 3, 'IOS fetch to start');
  controller.abort();
  await assert.rejects(pending, (e) => e.name === 'AbortError');
  const fetchesAfterAbort = fetches;
  // VISIONOS's refusal was recorded despite the disconnect, so the
  // repeat spends no VISIONOS fetch (VR answers from cache; IOS is
  // attempted again because its own fetch never completed).
  const controller2 = new AbortController();
  const again = svc.getStreams('ABCDEFGHIJK', { signal: controller2.signal });
  await waitFor(() => fetches > fetchesAfterAbort, 'repeat round to start');
  assert.deepEqual(names.slice(fetchesAfterAbort), ['IOS'], 'only IOS is re-fetched');
  controller2.abort();
  await assert.rejects(again, (e) => e.name === 'AbortError');
});

test('session-refresh retry bypasses the negative cache its first attempt wrote', async () => {
  // Production negative-cache windows (harness defaults): both
  // primaries refuse on the first session, which negative-caches
  // both failures immediately. The retry on the fresh session must
  // fetch upstream again, not re-read those entries.
  const fetches = [];
  const svc = makeService(async (id, client, sess) => {
    fetches.push(`${client.context.clientName}@${sess?.visitorId}`);
    if (sess?.visitorId !== 'v2') {
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    }
    return okData(client.context.clientName);
  });
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.deepEqual(
    fetches.sort(),
    ['ANDROID_VR@v1', 'ANDROID_VR@v2', 'VISIONOS@v1', 'VISIONOS@v2'],
    'each primary fetched once per session, never served its own negative-cache entry'
  );
});

test('a retry success deletes the failure entry, not just shadows it', async () => {
  // Short response-cache TTL so the success entry lapses quickly;
  // the negative window is the production 15s. If the failure
  // entry survived the retry success, the repeat after the
  // response entry lapses would replay the refusal for 15s.
  let refusing = true;
  let fetches = 0;
  const svc = makeService(
    async (id, client, sess) => {
      fetches++;
      if (refusing && sess?.visitorId === 'v1') {
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      return okData(client.context.clientName);
    },
    { cache: createTtlCache({ ttlMs: 30, maxEntries: 100 }) }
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
  const fetches = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    fetches.push(name);
    if (name === 'VISIONOS' && !visionosOk) {
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    }
    return okData(name);
  });
  const first = await svc.getStreams('ABCDEFGHIJK'); // IOS + VR answer, VISIONOS refused
  assert.equal(first.payload.streams.video[0].itag, 137);
  // The background replacement (makeSession hands back v2) lands
  // asynchronously; give it a moment, then VISIONOS must be
  // re-fetched on the next request despite the 15s negative window.
  await sleep(30);
  visionosOk = true;
  fetches.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, ['VISIONOS'], 'only the refused client is re-fetched');
  assert.equal(second.cached, false);
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137, 248]);
});

test('partial refusal: a throttled background replacement deletes nothing', async () => {
  const fetches = [];
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async (old) => old, // throttled: same session back
  };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      fetches.push(name);
      if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return okData(name);
    },
    { session }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await sleep(30);
  fetches.length = 0;
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(fetches, [], 'failure entry stands until its window lapses');
  assert.equal(second.cached, true);
});

test('cooldown exemption survives another round extending the window', async () => {
  // Round A (video 1) arms the cooldown provisionally and sits in
  // its retry backoff. Round B (video 2) fails refusal-dominated,
  // extending the window. A must keep its exemption and still
  // spend its retry when the backoff ends. (An extension carrying
  // an explicit Retry-After is different: that floor binds even
  // exempt rounds, tested separately.)
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => sessionOf('v2'),
  };
  let aPrimaries = 0;
  const svc = makeService(
    async (id, client, sess) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK') {
        aPrimaries++;
        if (sess?.visitorId !== 'v2') {
          return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
        }
        return okData(name);
      }
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    },
    { session, refusalCooldownMs: 60_000, retryDelaysMs: [200, 200] }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => aPrimaries === 2, 'round A primaries to refuse and arm the cooldown');
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  const { payload } = await roundA; // retry still ran on the fresh session
  assert.equal(payload.streams.video[0].itag, 137);
});

test('source cache TTL is capped at the stated URL lifetime', async () => {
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
  assert.ok(repeat.bodyCacheUntil - Date.now() <= 1_000, 'body deadline is capped by the stated expiry');
  // Past the stated expiry (but far inside the 60s cache TTL) the
  // sources are re-fetched instead of replaying expired URLs.
  const realNow = Date.now;
  Date.now = () => realNow() + 2_000;
  try {
    const third = await svc.getStreams('ABCDEFGHIJK');
    assert.ok(fetches > afterFirst, 'expired-URL entries are not served');
    assert.equal(third.cached, false);
  } finally {
    Date.now = realNow;
  }
});

test('bodyCacheUntil is the earliest source bound, aged from fetch time', async () => {
  // A source cache (and body-cache span) longer than both stated
  // lifetimes, so the URL expiry is the binding bound here.
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      return okBothData(name, name === 'ANDROID_VR' ? 100 : 10_000);
    },
    { cache: createTtlCache({ ttlMs: 200_000, maxEntries: 100 }), bodyCacheTtlMs: 200_000 }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(first.bodyCacheUntil - Date.now() <= 100_000 && first.bodyCacheUntil - Date.now() > 90_000);
  assert.equal(first.payload.expiresInSeconds, 100, 'payload expiry is the minimum across sources');
  // Five seconds later (clock-shifted), the cached sources report
  // the very same absolute deadline: it ages with the URLs and
  // does not restart when a body is assembled from cache.
  const realNow = Date.now;
  Date.now = () => realNow() + 5_000;
  try {
    const second = await svc.getStreams('ABCDEFGHIJK');
    assert.equal(second.cached, true);
    assert.equal(
      second.bodyCacheUntil,
      first.bodyCacheUntil,
      'absolute deadline is identical five seconds later, not re-anchored'
    );
  } finally {
    Date.now = realNow;
  }
});

test('a session failure spends no player fetch and reports a cache HIT', async () => {
  const svc = makeService(
    async (id, client) => okData(client.context.clientName),
    {
      session: {
        get: async () => {
          throw new Error('session store down');
        },
        refresh: async () => sessionOf('v2'),
      },
    }
  );
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => /session store down/.test(e.message) && e.cached === true
  );
});

test('unknown playability status is a refusal-like 502 and the reason is truncated to 512 chars', async () => {
  const svc = makeService(async () => ({
    playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason: 'x'.repeat(2_000) },
  }));
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message.length === 512
  );
  // The cap counts UTF-16 code units, and a cut landing inside a
  // surrogate pair drops the dangling half instead of emitting
  // it: 511 units plus a pair truncates to 511, while a pair
  // that fits whole inside the cap is kept.
  const split = makeService(async () => ({
    playabilityStatus: {
      status: 'SOME_FUTURE_STATUS',
      reason: `${'x'.repeat(511)}\u{1F600}${'y'.repeat(100)}`,
    },
  }));
  await assert.rejects(
    () => split.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message === 'x'.repeat(511)
  );
  const whole = makeService(async () => ({
    playabilityStatus: {
      status: 'SOME_FUTURE_STATUS',
      reason: `${'x'.repeat(510)}\u{1F600}${'y'.repeat(100)}`,
    },
  }));
  await assert.rejects(
    () => whole.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message === `${'x'.repeat(510)}\u{1F600}`
  );
});

test('truncation keeps lone surrogates inside the cut exactly as stated', async () => {
  // The flat copy a truncated reason becomes preserves every
  // code unit inside the cap, a lone surrogate included: it is
  // neither dropped nor replaced.
  const reason = `${'x'.repeat(100)}\uD83D${'y'.repeat(1_000)}`;
  const svc = makeService(async () => ({
    playabilityStatus: { status: 'SOME_FUTURE_STATUS', reason },
  }));
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) =>
      e.code === 502 &&
      e.message.length === 512 &&
      e.message.charCodeAt(100) === 0xd83d &&
      e.message === reason.slice(0, 512)
  );
  // The status truncation (64 units) preserves them the same way.
  const status = `${'S'.repeat(10)}\uDC00${'T'.repeat(100)}`;
  const svc2 = makeService(async () => ({ playabilityStatus: { status } }));
  await assert.rejects(
    () => svc2.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && e.message === `playability: ${status.slice(0, 64)}`
  );
});

test('an OK answer for a different video, or with absurd format count, is a failed fetch', async () => {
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

  // Every source mismatched: a 502, never a payload for the wrong video.
  const allWrong = makeService(async (id, client) => {
    const data = okData(client.context.clientName);
    data.videoDetails.videoId = 'ZZZZZZZZZZZ';
    return data;
  });
  await assert.rejects(
    () => allWrong.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && /different video/.test(e.message)
  );

  // A source stating more than 2000 formats fails as a whole
  // instead of being silently truncated.
  const many = makeService(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') {
      return {
        playabilityStatus: { status: 'OK' },
        videoDetails: { title: 'T', lengthSeconds: '60' },
        streamingData: {
          expiresInSeconds: 21540,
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
  assert.equal(merged.payload.streams.video[0].itag, 137, 'IOS answered in its place');
  assert.ok(merged.payload.streams.video.length < 10, 'the absurd set was not merged in');
});

test('bodyCacheUntil is bounded by the source cache when no expiry is stated', async () => {
  const noExpiry = (name) => {
    const data = okBothData(name);
    delete data.streamingData.expiresInSeconds;
    return data;
  };
  const svc = makeService(async (id, client) => noExpiry(client.context.clientName));
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.payload.expiresInSeconds, null);
  // Harness source cache: 60s. The body deadline must not restart
  // the clock past the sources it was built from.
  assert.ok(
    first.bodyCacheUntil - Date.now() <= 60_000 && first.bodyCacheUntil - Date.now() > 55_000,
    `deadline bounded by fetch time + cache TTL: ${first.bodyCacheUntil - Date.now()}`
  );
  // A stated expiry beyond the URL lifetime is capped in the payload.
  const capped = makeService(async (id, client) => okBothData(client.context.clientName, 999_999));
  assert.equal((await capped.getStreams('ABCDEFGHIJK')).payload.expiresInSeconds, 21_540);
});

test('gone judgement aligns a negative-cache hit with the fresh 404 expiry', async () => {
  let visionosCalls = 0;
  let vrGone = false;
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'VISIONOS') {
        visionosCalls++;
        return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
      }
      if (name === 'ANDROID_VR' && vrGone) {
        return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
      }
      return okData(name);
    },
    // A source cache shorter than the failure window, so VR's
    // round-1 success has lapsed by round 2 and VR is fetched fresh.
    { negativeCacheMs: 400, goneCacheMs: 5_000, cache: createTtlCache({ ttlMs: 150, maxEntries: 100 }) }
  );
  // Round 1: VISIONOS 404s (400ms window), VR+IOS answer.
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(visionosCalls, 1);
  await sleep(200);
  // Round 2: VISIONOS is a negative-cache 404, VR now 404s fresh:
  // the video is gone, and the cached entry is aligned to the
  // fresh entry's gone window instead of lapsing at 400ms.
  vrGone = true;
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 404);
  assert.equal(visionosCalls, 1, 'round 2 spent no VISIONOS fetch');
  await sleep(300); // past the original 400ms window, inside the gone window
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 404 && e.cached === true
  );
  assert.equal(visionosCalls, 1, 'aligned entry did not lapse into a lone re-fetch');
});

test('a disconnect after both primaries 404 still applies the gone window', async () => {
  let calls = 0;
  const controller = new AbortController();
  const svc = makeService(
    async () => {
      calls++;
      await sleep(10); // both primaries in flight before the disconnect
      controller.abort(); // disconnect lands as the primaries settle
      return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
    },
    { negativeCacheMs: 50, goneCacheMs: 5_000 }
  );
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK', { signal: controller.signal }),
    (e) => e.name === 'AbortError'
  );
  const afterAbort = calls;
  await sleep(90); // past the 50ms per-failure window, inside the gone window
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 404 && e.cached === true
  );
  assert.equal(calls, afterAbort, 'gone window applied despite the disconnect');
});

test('a Retry-After inside the backoff schedule is waited out before the retry', async () => {
  let refreshAt = null;
  const started = Date.now();
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshAt = Date.now() - started;
      return sessionOf('v2');
    },
  };
  const svc = makeService(
    async (id, client, sess) => {
      if (sess?.visitorId !== 'v2') {
        const err = httpError(502, 'upstream HTTP 429');
        err.upstreamStatusCode = 429;
        err.retryAfterMs = 300; // inside the [250, 750] schedule
        throw err;
      }
      return okData(client.context.clientName);
    },
    { session, retryDelaysMs: [250, 750] }
  );
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137, 'retry after the wait succeeded');
  assert.ok(refreshAt >= 290, `session replaced only after the Retry-After wait, at ${refreshAt}ms`);
});

test('error priority: refusal first, then HTTP refusal, then client order', async () => {
  const gone = () => ({ playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } });
  const refusedLogin = () => ({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } });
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
  const session = { get: async () => sessionOf('v1'), refresh: async (old) => old };
  const run = (byClient) =>
    makeService(
      async (id, client) => byClient[client.context.clientName](),
      { session }
    ).getStreams('ABCDEFGHIJK');

  // LOGIN_REQUIRED anywhere beats every other failure.
  await assert.rejects(
    () => run({ VISIONOS: gone, ANDROID_VR: httpRefusal(403), IOS: gone, IOS_PRODUCER: refusedLogin }),
    (e) => e.code === 403
  );
  // Otherwise an HTTP-level refusal beats a 404 and a plain 502.
  await assert.rejects(
    () => run({ VISIONOS: gone, ANDROID_VR: boom, IOS: httpRefusal(429), IOS_PRODUCER: gone }),
    (e) => e.code === 502 && e.upstreamStatusCode === 429
  );
  // Otherwise the first rejection in client-priority order.
  await assert.rejects(
    () => run({ VISIONOS: boom, ANDROID_VR: gone, IOS: gone, IOS_PRODUCER: gone }),
    (e) => e.code === 502 && e.message === 'boom'
  );
  await assert.rejects(
    () => run({ VISIONOS: gone, ANDROID_VR: boom, IOS: boom, IOS_PRODUCER: boom }),
    (e) => e.code === 404
  );
});

test('partial results carry a bounded partial-cache window and token', async () => {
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
      if (name === 'ANDROID_VR') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return okBothData(name);
    },
    { session }
  );
  const partial = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(partial.complete, false);
  assert.ok(
    partial.bodyCacheUntil - Date.now() > 0 && partial.bodyCacheUntil - Date.now() <= 15_000,
    `partial deadline bounded by the failure cache: ${partial.bodyCacheUntil - Date.now()}`
  );
  assert.equal(svc.isPartialCacheCurrent(partial.partialToken), true);
  // The background session replacement lands and deletes the
  // failure entry: the token stops matching, so a stored partial
  // body would be dropped instead of blocking completion.
  releaseReplacement();
  await sleep(30);
  assert.equal(svc.isPartialCacheCurrent(partial.partialToken), false);

  const whole = makeService(async (id, client) => okBothData(client.context.clientName));
  const complete = await whole.getStreams('ABCDEFGHIJK');
  assert.equal(complete.complete, true);
  assert.ok(complete.bodyCacheUntil > Date.now(), 'complete set carries a body deadline');
  assert.equal(complete.partialToken, null);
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
  assert.equal(payload.expiresInSeconds, 21540);
  assert.equal(complete, true, 'complete via IOS + VR, never via the expired source');
  // The failure is negative-cached and the success response-cached:
  // a repeat spends no upstream fetch.
  const after = called.length;
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.length, after);

  // Every source expired (negative values included): 502, the
  // producer is tried, and repeats replay the failure cache.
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
  // Both primaries answer video-only: no failure at all, but the
  // set is partial and must not be body-cached for the sources'
  // full remaining lifetime.
  const svc = makeService(async (id, client) => okData(client.context.clientName), {
    negativeCacheMs: 400,
  });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(result.complete, false);
  assert.ok(
    result.bodyCacheUntil - Date.now() > 0 && result.bodyCacheUntil - Date.now() <= 400,
    `partial deadline is the short span, not the sources' lifetime: ${result.bodyCacheUntil - Date.now()}`
  );
});

test('partial-cache token is per video: another video\u2019s deletion does not invalidate it', async () => {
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
      if (name === 'ANDROID_VR') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return okBothData(name);
    },
    { session }
  );
  const a = await svc.getStreams('ABCDEFGHIJK');
  const b = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(svc.isPartialCacheCurrent(a.partialToken), true);
  assert.equal(svc.isPartialCacheCurrent(b.partialToken), true);
  releaseFirst(); // video A's background replacement lands
  await sleep(30);
  assert.equal(svc.isPartialCacheCurrent(a.partialToken), false, 'A\u2019s token invalidated');
  assert.equal(svc.isPartialCacheCurrent(b.partialToken), true, 'B\u2019s token untouched');
});

test('failure cache window is measured from the failure moment, not the round end', async () => {
  const counts = {};
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      counts[name] = (counts[name] || 0) + 1;
      if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      if (name === 'ANDROID_VR') await sleep(300); // round ends ~300ms after VISIONOS failed
      return okBothData(name);
    },
    { negativeCacheMs: 400, goneCacheMs: 400 }
  );
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(counts.VISIONOS, 1);
  await sleep(200); // ~500ms after the failure, ~200ms after the round ended
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(counts.VISIONOS, 2, 'window lapsed from the failure moment; VISIONOS re-fetched');
});

test('the Retry-After floor stands even when an adaptive success clears the plain cooldown', async () => {
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      return sessionOf('v2');
    },
  };
  const svc = makeService(
    async (id, client, sess) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK' && (name === 'VISIONOS' || name === 'ANDROID_VR')) {
        const err = httpError(502, 'upstream HTTP 429');
        err.upstreamStatusCode = 429;
        err.retryAfterMs = 5_000;
        throw err;
      }
      // IOS answers fresh: that adaptive success clears the
      // plain 100ms window down to the Retry-After floor, which
      // it must not shorten.
      if (id === 'ABCDEFGHIJK') return okBothData(name);
      if (sess?.visitorId === 'v1') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return okBothData(name);
    },
    { session, refusalCooldownMs: 100, negativeCacheMs: 10_000, goneCacheMs: 10_000 }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.payload.streams.video[0].itag, 137, 'IOS answered');
  await sleep(180); // past the plain 100ms window, inside the Retry-After window
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, 0, 'the Retry-After floor suppresses the retry loop');
});

test('cooldown boundary: retries suppressed inside the window, restored after it', async () => {
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      return sessionOf('v2');
    },
  };
  const svc = makeService(
    async (id, client, sess) => {
      if (id === 'ABCDEFGHIJK' || sess?.visitorId === 'v1') {
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      return okBothData(client.context.clientName);
    },
    { session, refusalCooldownMs: 250, negativeCacheMs: 10_000, goneCacheMs: 10_000 }
  );
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const afterArm = refreshes;
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, afterArm, 'inside the window: no session-refresh retry');
  await sleep(320); // past the window
  const { payload } = await svc.getStreams('MNOPQRSTUVW');
  assert.equal(payload.streams.video[0].itag, 137, 'after the window the retry loop runs again');
  assert.ok(refreshes > afterArm);
});

test('a round that started before a success does not re-arm the cooldown', async () => {
  let releaseA;
  const gateA = new Promise((r) => (releaseA = r));
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => sessionOf(`v${++refreshes + 1}`),
  };
  const svc = makeService(
    async (id, client, sess) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS' || name === 'ANDROID_VR') await gateA;
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      if (id === 'LMNOPQRSTUV') return okBothData(name); // the success
      if (sess?.visitorId === 'v1') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return okBothData(name);
    },
    { session, refusalCooldownMs: 10_000, negativeCacheMs: 10_000, goneCacheMs: 10_000 }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await sleep(30); // A is in flight, its primaries gated
  await svc.getStreams('LMNOPQRSTUV'); // B succeeds meanwhile
  releaseA();
  await assert.rejects(roundA, (e) => e.code === 403);
  // A's tally predates B's success: no cooldown, so C's retry loop
  // runs and rescues it.
  const { payload } = await svc.getStreams('MNOPQRSTUVW');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('a success in the same millisecond the round started still makes its tally stale', async () => {
  // Date.now is frozen, so round A starts in the very millisecond
  // round B succeeds: timestamps alone cannot order them, and
  // only the success sequence tells A's provisional and final
  // tallies apart from fresh evidence. If either tally armed the
  // cooldown, the probe round's retry loop would be suppressed.
  let releaseA;
  const gateA = new Promise((r) => (releaseA = r));
  let refreshes = 0;
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => sessionOf(`v${++refreshes + 1}`),
  };
  const svc = makeService(
    async (id, client, sess) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS' || name === 'ANDROID_VR') await gateA;
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      if (id === 'LMNOPQRSTUV') return okBothData(name); // the success
      if (sess?.visitorId === 'v1') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return okBothData(name);
    },
    { session, refusalCooldownMs: 10_000, negativeCacheMs: 10_000, goneCacheMs: 10_000 }
  );
  const realNow = Date.now;
  const frozen = realNow();
  Date.now = () => frozen;
  try {
    const roundA = svc.getStreams('ABCDEFGHIJK');
    roundA.catch(() => {});
    await sleep(30); // A is in flight, its primaries gated
    await svc.getStreams('LMNOPQRSTUV'); // B succeeds, same frozen millisecond
    releaseA();
    await assert.rejects(roundA, (e) => e.code === 403);
    // Neither A's provisional window nor its final tally armed:
    // the probe's retry loop runs and rescues it.
    const { payload } = await svc.getStreams('MNOPQRSTUVW');
    assert.equal(payload.streams.video[0].itag, 137);
  } finally {
    Date.now = realNow;
  }
});

test('disconnect tombstone: reconnect waits out the grace, then fetches fresh', async () => {
  let fetches = 0;
  const svc = makeService(async (id, client, sess, signal) => {
    fetches++;
    if (fetches <= 2) {
      // First round hangs until the client disconnects.
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' })), {
          once: true,
        });
      });
    }
    return okBothData(client.context.clientName);
  });
  const controller = new AbortController();
  const first = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  first.catch(() => {});
  await waitFor(() => fetches === 2, 'first round to start');
  const abortedAt = Date.now();
  controller.abort();
  await assert.rejects(first, (e) => e.name === 'AbortError');
  // Immediate reconnect coalesces onto a delayed round: no new
  // upstream fetch until the grace passes, then a fresh round —
  // not a failure-cache replay.
  const second = svc.getStreams('ABCDEFGHIJK');
  await sleep(300);
  assert.equal(fetches, 2, 'no upstream fetch inside the tombstone grace');
  const { payload } = await second;
  assert.equal(payload.streams.video[0].itag, 137);
  assert.ok(Date.now() - abortedAt >= 900, `grace honoured: ${Date.now() - abortedAt}ms`);
  assert.equal(fetches, 4, 'exactly one fresh round after the grace');
});

test('fallbacks and retries are marked priority for the concurrency limiter', async () => {
  const marks = [];
  const svc = makeService(async (id, client, sess, signal, options) => {
    const name = client.context.clientName;
    marks.push([name, options?.priority]);
    if (name === 'VISIONOS') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okBothData(name);
  });
  await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(
    Object.fromEntries(marks),
    { VISIONOS: false, ANDROID_VR: false, IOS: true },
    'primaries normal, IOS fallback priority'
  );

  const retryMarks = [];
  const retrying = makeService(async (id, client, sess, signal, options) => {
    retryMarks.push([client.context.clientName, sess?.visitorId, options?.priority]);
    if (sess?.visitorId === 'v1') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    return okBothData(client.context.clientName);
  });
  await retrying.getStreams('ABCDEFGHIJK');
  assert.ok(
    retryMarks.filter(([, v]) => v === 'v2').every(([, , p]) => p === true),
    `retry attempts are priority: ${JSON.stringify(retryMarks)}`
  );

  const producerMarks = [];
  const producerSvc = makeService(async (id, client, sess, signal, options) => {
    const name = client.context.clientName;
    producerMarks.push([name, options?.priority]);
    if (name === 'IOS_PRODUCER') return okBothData(name);
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  });
  await producerSvc.getStreams('ABCDEFGHIJK');
  assert.equal(Object.fromEntries(producerMarks).IOS_PRODUCER, true);
});

test('session replacement with the same visitor id still retries (generation identity)', async () => {
  const session = {
    get: async () => ({ visitorId: 'v1', cookie: 'c1', generation: 1 }),
    refresh: async () => ({ visitorId: 'v1', cookie: 'c2', generation: 2 }),
  };
  let potRefreshes = 0;
  const pot = {
    get: async () => 'TOK1',
    refresh: async () => {
      potRefreshes++;
      return 'TOK2';
    },
  };
  const svc = makeService(
    async (id, client, sess) => {
      if (sess?.cookie !== 'c2') return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return okBothData(client.context.clientName);
    },
    { session, pot }
  );
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137, 'retry ran on the fresh cookies');
  assert.equal(potRefreshes, 1, 'PO refresh spent: the session really changed');
});

test('failure cache boundary: 1000 entries fit, the next failure evicts the oldest', async () => {
  let fetches = 0;
  const svc = makeService(async () => {
    fetches++;
    return { playabilityStatus: { status: 'ERROR', reason: 'gone' } };
  });
  const idOf = (i) => String(i).padStart(11, '0');
  // Both primaries 404 per video: two failure entries each, so
  // 500 videos fill the 1000-entry failure cache exactly.
  for (let i = 0; i < 500; i++) {
    await assert.rejects(svc.getStreams(idOf(i)), (e) => e.code === 404);
  }
  assert.equal(fetches, 1_000);
  // All 1000 fit: the first video is still answered from the
  // failure cache with no upstream fetch.
  await assert.rejects(svc.getStreams(idOf(0)), (e) => e.code === 404 && e.cached === true);
  assert.equal(fetches, 1_000, 'no eviction at exactly 1000 entries');
  // One more gone video (two entries) evicts the two oldest. The
  // hit above re-inserted video 0 as newest, so video 1 goes.
  await assert.rejects(svc.getStreams(idOf(500)), (e) => e.code === 404);
  assert.equal(fetches, 1_002);
  await assert.rejects(svc.getStreams(idOf(0)), (e) => e.code === 404 && e.cached === true);
  assert.equal(fetches, 1_002, 'touched entries survived');
  await assert.rejects(svc.getStreams(idOf(1)), (e) => e.code === 404);
  assert.equal(fetches, 1_004, 'the evicted video is fetched again');
});

test('immediate failure recording sweeps expired entries before evicting live ones', async () => {
  let fetches = 0;
  let offset = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + offset;
  try {
    const svc = makeService(async (id, client) => {
      fetches++;
      // 'G' videos are gone (60s window); 'R' videos refuse on
      // every client (15s window, four entries each).
      if (id.startsWith('G')) return { playabilityStatus: { status: 'ERROR', reason: 'gone' } };
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    }, { retryDelaysMs: [] }); // no session-refresh retries: four entries per refusing video, no backoff
    const idOf = (prefix, i) => prefix + String(i).padStart(10, '0');
    // Oldest entries: 250 gone videos (500 entries, live for 60s).
    for (let i = 0; i < 250; i++) {
      await assert.rejects(svc.getStreams(idOf('G', i)), (e) => e.code === 404);
    }
    // Newest entries: 125 refusing videos (500 entries, live 15s).
    // The failure cache is now exactly full at 1000.
    for (let i = 0; i < 125; i++) {
      await assert.rejects(svc.getStreams(idOf('R', i)), (e) => e.code === 403);
    }
    // The refusing entries expire; the gone entries stay live.
    offset = 16_000;
    const before = fetches;
    // A new failure is recorded the moment it completes, before
    // the round ends: that immediate recording must sweep the
    // expired entries instead of evicting the oldest live ones.
    await assert.rejects(svc.getStreams(idOf('G', 250)), (e) => e.code === 404);
    assert.equal(fetches, before + 2);
    await assert.rejects(
      svc.getStreams(idOf('G', 0)),
      (e) => e.code === 404 && e.cached === true
    );
    assert.equal(fetches, before + 2, 'oldest live failure entry was not evicted');
  } finally {
    Date.now = realNow;
  }
});

test('a partial-cache token never revives after its generation record is evicted', async () => {
  const session = {
    get: async () => sessionOf('v1'),
    // Same session back: no replacement lands, so no generation
    // bump interferes with the eviction being tested.
    refresh: async () => sessionOf('v1'),
  };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'ANDROID_VR') return okData(name);
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    },
    { session }
  );
  const idOf = (i) => String(i).padStart(11, '0');
  const first = await svc.getStreams(idOf(0));
  assert.equal(first.complete, false);
  assert.equal(svc.isPartialCacheCurrent(first.partialToken), true);
  // 1000 more partial videos push the first video's generation
  // record out of the capped map.
  let last = null;
  for (let i = 1; i <= 1_000; i++) last = await svc.getStreams(idOf(i));
  assert.equal(
    svc.isPartialCacheCurrent(first.partialToken),
    false,
    'evicted generation does not match again'
  );
  assert.equal(svc.isPartialCacheCurrent(last.partialToken), true, 'newest token still current');
});

test('a session exception during the refusal retry ends the round, no fallback spent', async () => {
  const called = [];
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      throw new Error('homepage exploded');
    },
  };
  const svc = makeService(async (id, client) => {
    called.push(client.context.clientName);
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  }, { session });
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.message === 'homepage exploded'
  );
  assert.deepEqual(
    called.sort(),
    ['ANDROID_VR', 'VISIONOS'],
    'neither IOS nor the producer is fetched after the retry session fails'
  );
});

test('a shaping exception propagates and is not mistaken for an upstream answer', async () => {
  const data = okBothData('VISIONOS');
  Object.defineProperty(data.videoDetails, 'title', {
    get() {
      throw new Error('title exploded');
    },
  });
  const svc = makeService(async (id, client) =>
    client.context.clientName === 'ANDROID_VR' ? okBothData('ANDROID_VR') : data
  );
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.message === 'title exploded' && e.cached === false
  );
  // The sources themselves answered and are cached; shaping the
  // cached set fails the same way, now reported as cached.
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.message === 'title exploded' && e.cached === true
  );
});

test('a cooldown armed during the backoff stops a non-exempt retry before session replacement', async () => {
  // Round A: one primary refuses, the other 404s, so A arms no
  // provisional window and enters its retry backoff non-exempt.
  // Round B, started during that backoff, refuses on both
  // primaries and arms the window. When A's backoff ends it must
  // re-judge the cooldown and break before replacing the session
  // — the retry on the fresh session (which would succeed) must
  // never be spent.
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => sessionOf('v2'),
  };
  let aVisionos = 0;
  const svc = makeService(
    async (id, client, sess) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS') {
          aVisionos++;
          if (sess?.visitorId !== 'v2') {
            return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
          }
          return okBothData(name); // the retry would rescue A, if it ran
        }
        if (name === 'ANDROID_VR') {
          return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'gone' } };
        }
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    },
    { session, refusalCooldownMs: 60_000, retryDelaysMs: [300, 300] }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await waitFor(() => aVisionos === 1, 'round A primaries to settle into the backoff');
  await sleep(30); // A is sleeping in its backoff, non-exempt, no window yet
  const roundB = svc.getStreams('LMNOPQRSTUV'); // both primaries refuse: arms the window
  roundB.catch(() => {});
  await assert.rejects(roundA, (e) => e.code === 403);
  assert.equal(aVisionos, 1, 'no retry fetch was spent after the window armed');
  await assert.rejects(roundB, (e) => e.code === 403);
});

test('a reconnect that disconnects during the tombstone wait does not extend it', async () => {
  let fetches = 0;
  const svc = makeService(async (id, client, sess, signal) => {
    fetches++;
    if (fetches <= 2) {
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' })), {
          once: true,
        });
      });
    }
    return okBothData(client.context.clientName);
  });
  const first = new AbortController();
  const roundA = svc.getStreams('ABCDEFGHIJK', { signal: first.signal });
  roundA.catch(() => {});
  await waitFor(() => fetches === 2, 'first round to start');
  const abortedAt = Date.now();
  first.abort();
  await assert.rejects(roundA, (e) => e.name === 'AbortError');
  // A reconnect waits out the grace, then disconnects during the
  // wait: the tombstone stands on its original schedule, neither
  // extended by the abandoned wait nor left behind past it.
  const second = new AbortController();
  const roundB = svc.getStreams('ABCDEFGHIJK', { signal: second.signal });
  roundB.catch(() => {});
  await sleep(300);
  assert.equal(fetches, 2, 'still inside the tombstone grace');
  second.abort();
  await assert.rejects(roundB, (e) => e.name === 'AbortError');
  const remaining = 1_100 - (Date.now() - abortedAt);
  if (remaining > 0) await sleep(remaining); // past the original grace
  const started = Date.now();
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137);
  assert.ok(Date.now() - started < 500, 'no second grace after the abandoned wait');
  assert.equal(fetches, 4, 'exactly one fresh round');
});

test('tombstones are capped: the oldest is evicted, the newest still delays', async () => {
  let fetches = 0;
  let hanging = true;
  const svc = makeService(async (id, client, sess, signal) => {
    fetches++;
    if (hanging) {
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' })), {
          once: true,
        });
      });
    }
    return okBothData(client.context.clientName);
  });
  const ids = Array.from({ length: 1_001 }, (_, i) => `A${String(i).padStart(10, '0')}`);
  const controllers = ids.map(() => new AbortController());
  const rounds = ids.map((id, i) => {
    const round = svc.getStreams(id, { signal: controllers[i].signal });
    round.catch(() => {});
    return round;
  });
  await waitFor(() => fetches === 2_002, 'every round to start upstream');
  const abortedAt = Date.now();
  for (const controller of controllers) controller.abort();
  await Promise.allSettled(rounds);
  hanging = false;
  // The first tombstone was evicted by the cap: its reconnect
  // fetches at once, inside what would have been its grace.
  const firstStarted = Date.now();
  const first = await svc.getStreams(ids[0]);
  assert.equal(first.payload.streams.video[0].itag, 137);
  assert.ok(Date.now() - firstStarted < 500, 'evicted tombstone does not delay');
  // The newest tombstone still stands: its reconnect waits out
  // the grace from the disconnect before fetching.
  const fetchesBeforeLast = fetches;
  const last = svc.getStreams(ids[1_000]);
  await sleep(300);
  assert.equal(fetches, fetchesBeforeLast, 'newest tombstone still delays its reconnect');
  const lastResult = await last;
  assert.equal(lastResult.payload.streams.video[0].itag, 137);
  assert.ok(Date.now() - abortedAt >= 900, `grace honoured: ${Date.now() - abortedAt}ms`);
});

test('a partial set mixing a recorded failure with an unrecorded one gets no body-cache window', async () => {
  // VISIONOS fails with a failure-cache record; IOS then fails
  // before any fetch (session resolution), which records
  // nothing. The partial set must not be body-cached: there is
  // no failure expiry bounding when IOS would be re-asked, and
  // the recorded VISIONOS window does not bound it either.
  let sessionDown = false;
  let iosFetches = 0;
  const session = {
    get: async () => {
      if (sessionDown) throw new Error('session store down');
      return sessionOf('v1');
    },
    refresh: async () => sessionOf('v1'), // no replacement lands; the failure record stands
  };
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (name === 'VISIONOS') {
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      if (name === 'IOS') {
        iosFetches++;
        // IOS's copy lives 1s (the shortest stated lifetime that
        // is not already expired), so a later round must re-ask
        // it while VR's copy and the VISIONOS failure record are
        // still live.
        return okBothData(name, 1);
      }
      return okBothData(name);
    },
    { session }
  );
  const seed = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(seed.complete, true, 'seed round completes via IOS + VR');
  sessionDown = true;
  // Two seconds on, the IOS source cache has lapsed; VR's cache
  // and the VISIONOS failure record live on.
  const realNow = Date.now;
  Date.now = () => realNow() + 2_000;
  let partial;
  try {
    partial = await svc.getStreams('ABCDEFGHIJK');
  } finally {
    Date.now = realNow;
  }
  assert.equal(partial.complete, false);
  assert.equal(partial.bodyCacheUntil, null, 'no body-cache deadline for the mixed partial set');
  assert.equal(iosFetches, 1, 'IOS failed at session resolution, before any fetch');
  assert.ok(partial.payload.streams.video.length > 0, 'VR still answers');
});

// Seed a video whose IOS copy stays cached while the VR and
// VISIONOS failure records lapse, so a later round can arm the
// cooldown provisionally (both primaries refuse fresh) and then
// succeed from the cached IOS copy alone.
const makeCooldownFreshnessService = ({ retryDelaysMs = [0, 0], refreshTo = 'v1' } = {}) => {
  const state = { mode: 'seed', refreshes: 0, refusePrimaries: 0, iosFetches: 0 };
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      state.refreshes++;
      return sessionOf(refreshTo);
    },
  };
  const svc = makeService(
    async (id, client, sess) => {
      const name = client.context.clientName;
      if (id === 'ZZZZZZZZZZZ') {
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      if (id === 'LMNOPQRSTUV') return okBothData(name);
      if (name === 'IOS') {
        state.iosFetches++;
        return okBothData(name);
      }
      if (state.mode === 'seed') {
        if (name === 'VISIONOS') {
          return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
        }
        return okBothData(name, 0.05); // sub-second lifetime: a failed fetch, failure-recorded (50ms), no success cached
      }
      if (sess?.visitorId === 'v2') return okBothData(name);
      state.refusePrimaries++;
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    },
    {
      session,
      retryDelaysMs,
      refusalCooldownMs: 60_000,
      negativeCacheMs: 50,
    }
  );
  return { svc, state };
};

test('a cache-only success does not clear the refusal cooldown', async () => {
  const { svc, state } = makeCooldownFreshnessService();
  await svc.getStreams('ABCDEFGHIJK'); // seed the IOS copy
  await sleep(80); // VR/VISIONOS failure records lapse; IOS copy lives on
  state.mode = 'refuse';
  const iosFetchesBefore = state.iosFetches;
  // Both primaries refuse fresh (provisional cooldown, this round
  // exempt), the retry finds no better session, and the payload
  // is the cached IOS copy alone: no fresh success anywhere.
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(result.complete, false);
  assert.equal(state.iosFetches, iosFetchesBefore, 'IOS answered from cache');
  // The window stands: a probe round spends no session-refresh
  // retry inside it.
  const refreshesBefore = state.refreshes;
  await assert.rejects(() => svc.getStreams('ZZZZZZZZZZZ'), (e) => e.code === 403);
  assert.equal(state.refreshes, refreshesBefore, 'cooldown still suppresses retries');
});

test('another round fresh success during an exempt cache-only round clears the cooldown', async () => {
  const { svc, state } = makeCooldownFreshnessService({ retryDelaysMs: [250, 250] });
  await svc.getStreams('ABCDEFGHIJK');
  await sleep(80);
  state.mode = 'refuse';
  const round = svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => state.refusePrimaries === 2, 'primaries to refuse and arm the cooldown');
  // While the exempt round sits in its backoff, another video
  // succeeds with fresh fetches: fresh evidence the egress
  // answers, landed during the exempt round.
  const other = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(other.cached, false);
  const result = await round; // succeeds from the cached IOS copy alone
  assert.equal(result.complete, false);
  const refreshesBefore = state.refreshes;
  await assert.rejects(() => svc.getStreams('ZZZZZZZZZZZ'), (e) => e.code === 403);
  assert.ok(state.refreshes > refreshesBefore, 'cooldown cleared: the probe retries again');
});

test('an exempt round own fresh success clears the cooldown', async () => {
  const { svc, state } = makeCooldownFreshnessService({ refreshTo: 'v2' });
  await svc.getStreams('ABCDEFGHIJK');
  await sleep(80);
  state.mode = 'refuse';
  // Primaries refuse on v1, the session-refresh retry succeeds
  // fresh on v2: the exempt round itself proves recovery.
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(result.cached, false);
  const refreshesBefore = state.refreshes;
  await assert.rejects(() => svc.getStreams('ZZZZZZZZZZZ'), (e) => e.code === 403);
  assert.ok(state.refreshes > refreshesBefore, 'cooldown cleared: the probe retries again');
});

test('abort landing before the retry backoff sleep starts stops the round without sleeping', async () => {
  // The disconnect lands as the primaries settle, before the
  // backoff sleep is even entered: the round must reject at
  // once, with no session replacement and no retry fetch, rather
  // than sleeping out the backoff for a gone client.
  let fetches = 0;
  let refreshes = 0;
  const controller = new AbortController();
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      return sessionOf('v2');
    },
  };
  const svc = makeService(
    async () => {
      fetches++;
      if (fetches === 2) controller.abort(); // disconnect as the primaries settle
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    },
    { session, retryDelaysMs: [5_000, 5_000] }
  );
  const started = Date.now();
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK', { signal: controller.signal }),
    (e) => e.name === 'AbortError'
  );
  assert.ok(Date.now() - started < 1_000, 'no backoff sleep was entered');
  assert.equal(fetches, 2, 'only the primaries were fetched');
  assert.equal(refreshes, 0, 'no session replacement');

  // An already-aborted signal spends no fetch at all.
  const dead = new AbortController();
  dead.abort();
  await assert.rejects(
    () => svc.getStreams('LMNOPQRSTUV', { signal: dead.signal }),
    (e) => e.name === 'AbortError'
  );
  assert.equal(fetches, 2);
});

test('re-inserting an already-expired failure evicts no live failure entry', async () => {
  // A round whose VISIONOS failure window lapses while VR is
  // still fetching, and whose failure entry is evicted meanwhile
  // by a full failure cache: the round-end re-insertion carries
  // an already-expired window and must be swept, not push the
  // oldest live entry out at the cap.
  let releaseVr;
  const vrGate = new Promise((r) => (releaseVr = r));
  let vrEntered = false;
  const fetchesById = new Map();
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      fetchesById.set(id, (fetchesById.get(id) ?? 0) + 1);
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS') {
          return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
        }
        if (name === 'ANDROID_VR') {
          vrEntered = true;
          await vrGate;
        }
        return okBothData(name);
      }
      return { playabilityStatus: { status: 'ERROR', reason: 'gone' } };
    },
    { negativeCacheMs: 50, goneCacheMs: 60_000, retryDelaysMs: [] }
  );
  const target = svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => vrEntered, 'target VR fetch to be in flight');
  // 500 gone videos fill the 1000-entry failure cache with live
  // 60s entries, evicting the target's 50ms failure entry.
  const idOf = (i) => String(i).padStart(11, '0');
  for (let i = 0; i < 500; i++) {
    await assert.rejects(svc.getStreams(idOf(i)), (e) => e.code === 404);
  }
  await sleep(80); // the target failure window has lapsed
  releaseVr();
  const result = await target; // IOS + VR answer; VISIONOS failure re-recorded, already expired
  assert.equal(result.complete, true);
  await sleep(10); // let the background session replacement settle
  const fillerFetches = fetchesById.get(idOf(0));
  await assert.rejects(
    svc.getStreams(idOf(0)),
    (e) => e.code === 404 && e.cached === true,
    'oldest live failure entry survived the expired re-insertion'
  );
  assert.equal(fetchesById.get(idOf(0)), fillerFetches, 'no re-fetch for the oldest gone video');
});

test('gone alignment extends a hit entry that lapses while the fresh 404 is fetching', async () => {
  // Round 2's VISIONOS answer is a failure-cache hit whose
  // window lapses during VR's slow fresh 404. The alignment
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
    { negativeCacheMs: 100, goneCacheMs: 5_000, cache: createTtlCache({ ttlMs: 50, maxEntries: 100 }) }
  );
  await svc.getStreams('ABCDEFGHIJK'); // VISIONOS 404 recorded for 100ms; VR + IOS answer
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
  const fetchPlayer = limitConcurrency(async (id, client, resolveSession) => {
    const sess = await resolveSession();
    seen.push([id, client.context.clientName, sess.visitorId]);
    if (!gated) {
      gated = true;
      await gate; // round A's first primary holds the slot
    }
    return okData(client.context.clientName);
  }, 1);
  const svc = createStreamService({
    fetchPlayer,
    cache: createTtlCache({ ttlMs: 60_000, maxEntries: 100 }),
    session,
    retryDelaysMs: [0, 0],
    refusalCooldownMs: 0,
    negativeCacheMs: 15_000,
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
    { session, negativeCacheMs: 50 }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.complete, true, 'IOS + VR complete the set');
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
  // gone judgement: no IOS, no producer, 404.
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
  // failure in client-priority order (VISIONOS, IOS, VR,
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
    { negativeCacheMs: 50 }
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
    { negativeCacheMs: 50 }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.payload.streams.video[0].itag, 299, 'producer payload answers');
  await sleep(90); // background replacement lands; plain windows lapse
  await svc.getStreams('ABCDEFGHIJK');
  // VISIONOS's entry was deleted by the landed replacement and
  // is re-asked; IOS, held to VR's Retry-After window, is not.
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
    'only the live VR source is merged'
  );
  assert.equal(result.payload.expiresInSeconds, 21_540, 'expiry judged on live sources');
  assert.equal(result.complete, false, 'a dropped source cannot make the set complete');
  assert.equal(result.bodyCacheUntil, null, 'partial set with a dropped source is not body-cached');
  assert.equal(cache.getEntry('visionos:ABCDEFGHIJK'), undefined, 'dead cache entry deleted');
});

test('every answered source expired by payload time fails 502, and the next request re-fetches', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  cache.set('visionos:ABCDEFGHIJK', okBothData('VISIONOS', 1), { at: Date.now() - 2_000 });
  cache.set('vr:ABCDEFGHIJK', okBothData('ANDROID_VR', 1), { at: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    called.push(client.context.clientName);
    return okBothData(client.context.clientName);
  }, { cache });
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && /already-expired/.test(e.message)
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
    (e) => e.code === 502 && /already-expired/.test(e.message)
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
  cache.set('producer:ABCDEFGHIJK', okBothData('IOS_PRODUCER', 1), { at: Date.now() - 2_000 });
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    if (name === 'IOS_PRODUCER') return okBothData(name);
    return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
  }, { cache, session: { get: async () => sessionOf('v1'), refresh: async () => sessionOf('v1') } });
  await assert.rejects(
    () => svc.getStreams('ABCDEFGHIJK'),
    (e) => e.code === 502 && /already-expired/.test(e.message)
  );
  assert.ok(!called.includes('IOS_PRODUCER'), 'producer answered from cache, then expired out');
  // The repeat request reaches the producer again and its
  // fresh answer is served.
  const second = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(called.includes('IOS_PRODUCER'), 'producer re-fetched on the repeat request');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [137]);
});

test('an expired VR beside a refused VISIONOS still serves the cached IOS set', async () => {
  // VR answered (then expired) and IOS took VISIONOS's place:
  // the cached IOS answer is served instead of a 502, with no
  // IOS_PRODUCER fetch.
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100 });
  cache.set('vr:ABCDEFGHIJK', okBothData('ANDROID_VR', 1), { at: Date.now() - 2_000 });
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

test('a producer-only payload does not clear the cooldown: the next video spends no retry loop', async () => {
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
  assert.deepEqual(first.payload.streams.video.map((v) => v.itag), [299], 'producer alone answers');
  // Two foreground session replacements for the retry loop, one
  // background replacement for the partial refusal.
  assert.equal(refreshes, 3);
  fetches.length = 0;
  const second = await svc.getStreams('LMNOPQRSTUV');
  assert.deepEqual(second.payload.streams.video.map((v) => v.itag), [299]);
  // Each client once, no retry loop: the producer success did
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

test('a producer-only payload arms the cooldown on its tally, provisional window or not', async () => {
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
    // The seeded VISIONOS success lapses quickly; the VR failure
    // record (15s) stands, so the main round has one primary
    // refusing fresh and one refusing from the failure cache:
    // no provisional window can arm there.
    cache: createTtlCache({ ttlMs: 50, maxEntries: 100 }),
  });
  await svc.getStreams('ABCDEFGHIJK'); // seed: VISIONOS ok, VR refused and recorded
  await sleep(80);
  mode = 'main';
  fetches.length = 0;
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.deepEqual(result.payload.streams.video.map((v) => v.itag), [299], 'producer alone answers');
  assert.deepEqual(fetches.sort(), ['IOS', 'IOS_PRODUCER', 'VISIONOS'], 'VR refused from cache');
  // Fresh attempts were VISIONOS, IOS and the producer; two of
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
  // VISIONOS and IOS refuse; VR and the producer 404. Only one
  // primary refused, so no provisional window: the final tally
  // (2 of 4) is what arms.
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const refreshesAfterFirst = refreshes;
  assert.ok(refreshesAfterFirst > 0, 'the first round spent its retry');
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, refreshesAfterFirst, 'cooldown suppresses the probe retry loop');
});

test('a producer-only success does not make an earlier round stale evidence', async () => {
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
  // the producer-only payload in between does not stale it.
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
  // The final round errors (retry primaries, IOS, producer) are
  // the recorded ones; none retains its session (cookie and PO
  // token ride on it) for the failure window.
  for (const err of captured.slice(-4)) {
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
  const first = await svc.getStreams('ABCDEFGHIJK'); // IOS + VR answer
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
    { session, refusalCooldownMs: 100, negativeCacheMs: 10_000, goneCacheMs: 10_000 }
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
