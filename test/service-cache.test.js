'use strict';
// Service tests: failure cache, abort handling, completeness and
// the partial/body-cache windows.

const test = require('node:test');
const assert = require('node:assert/strict');

const { httpError } = require('../src/errors');
const { createTtlCache } = require('../src/cache');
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
} = require('../test-helpers/service');

test('failure-cache hits do not re-arm the refusal cooldown', async () => {
  let fetches = 0;
  const svc = makeService(async (id, client, session) => {
    fetches++;
    if (id === 'ABCDEFGHIJK') return refused();
    if (session?.visitorId === 'v1') return refused();
    return okData(client.context.clientName);
  }, { refusalCooldownMs: 200, failureCacheMs: 10_000, goneCacheMs: 10_000 });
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
  // The 60s harness source cache bounds the body deadline, not
  // the stated 3600s URL lifetime. It ages from the fetch start
  // (between the two timestamps), so the upper bound is judged
  // from afterFirst.
  assert.ok(
    first.bodyCacheUntilAt - afterFirst <= 60_000 && first.bodyCacheUntilAt - beforeFirst > 55_000,
    `body deadline bounded by the source cache: ${first.bodyCacheUntilAt - beforeFirst}`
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

test('failure-cache refusals do not spend a session-refresh retry', async () => {
  let refreshes = 0;
  let fetches = 0;
  const session = sessionStub({ onRefresh: () => refreshes++ });
  const svc = makeService(async (id, client) => {
    fetches++;
    if (client.context.clientName === 'VISIONOS') {
      return refused();
    }
    return gone('no');
  }, { session, failureCacheMs: 10_000, goneCacheMs: 10_000 });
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
  }, { failureCacheMs: 10_000, goneCacheMs: 10_000 });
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

test('session-refresh retry bypasses the failure cache its first attempt wrote', async () => {
  // Production failure-cache windows (harness defaults): both
  // primaries refuse on the first session, which failure-caches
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
    'each primary fetched once per session, never served its own failure-cache entry'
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
    { cache: createTtlCache({ ttlMs: 30, maxEntries: 100, maxBytes: 192 * 1024 * 1024 }) }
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
  // A source cache longer than both stated
  // lifetimes, so the URL expiry is the binding bound here.
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      return okBothData(name, name === 'ANDROID_VR' ? 100 : 10_000);
    },
    { cache: createTtlCache({ ttlMs: 200_000, maxEntries: 100, maxBytes: 192 * 1024 * 1024 }) }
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

test('a missing or malformed expiresInSeconds is a failed fetch; past 21540 succeeds', async () => {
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
  // A lifetime past 21540 seconds is valid as stated.
  const longLived = makeService(async (id, client) =>
    okBothData(client.context.clientName, 21_541)
  );
  assert.equal((await longLived.getStreams('ABCDEFGHIJK')).payload.expiresInSeconds, 21_541);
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
        // primaries gone, IOS is tried once and confirms it.
        return gone();
      }
      return okData(name);
    },
    // A source cache shorter than the failure window, so ANDROID_VR's
    // round-1 success has lapsed by round 2 and ANDROID_VR is fetched fresh.
    { failureCacheMs: 1_000, goneCacheMs: 5_000, cache: createTtlCache({ ttlMs: 300, maxEntries: 100, maxBytes: 192 * 1024 * 1024 }) }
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

test('a partial token first read after a deletion bump is born stale', async () => {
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
    svc.isPartialCacheCurrent(partial.partialToken),
    false,
    'token issued after the bump does not match'
  );
});

test('error priority: refusal first, then HTTP refusal, then client order', async () => {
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
  assert.equal(svc.isPartialCacheCurrent(partial.partialToken), true);
  // The background session replacement lands and deletes the
  // failure entry: the token stops matching, so a stored partial
  // body would be dropped instead of blocking completion.
  releaseReplacement();
  await waitFor(
    () => svc.isPartialCacheCurrent(partial.partialToken) === false,
    'the background replacement to invalidate the token'
  );

  const whole = makeService(async (id, client) => okBothData(client.context.clientName));
  const complete = await whole.getStreams('ABCDEFGHIJK');
  assert.equal(complete.complete, true);
  assert.ok(complete.bodyCacheUntilAt > Date.now(), 'complete set carries a body deadline');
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
  // Both primaries answer video-only: no failure at all, but the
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
      if (name === 'ANDROID_VR') return refused();
      return okBothData(name);
    },
    { session }
  );
  const a = await svc.getStreams('ABCDEFGHIJK');
  const b = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(svc.isPartialCacheCurrent(a.partialToken), true);
  assert.equal(svc.isPartialCacheCurrent(b.partialToken), true);
  releaseFirst(); // video A's background replacement lands
  await waitFor(
    () => svc.isPartialCacheCurrent(a.partialToken) === false,
    'video A background replacement to land'
  );
  assert.equal(svc.isPartialCacheCurrent(a.partialToken), false, 'A\u2019s token invalidated');
  assert.equal(svc.isPartialCacheCurrent(b.partialToken), true, 'B\u2019s token untouched');
});

test('the failure cache and generation records evict oldest past their caps', async () => {
  // Failure entries: 334 gone videos record three entries each
  // (both primaries and IOS), past the 1,000-entry cap, so the
  // oldest video's primaries are evicted and re-fetched on its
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

  // Generation records: a partial token per video, past the
  // 1,000-record cap, evicts the oldest video's record, so its
  // token stops being current while the newest still is.
  const partialSvc = makeService(async (id, client) => videoOnlyData(client.context.clientName));
  let firstToken;
  let lastToken;
  for (let n = 0; n < 1_001; n++) {
    const result = await partialSvc.getStreams(idOf(n));
    assert.equal(result.complete, false);
    if (n === 0) firstToken = result.partialToken;
    lastToken = result.partialToken;
  }
  assert.equal(partialSvc.isPartialCacheCurrent(firstToken), false, 'oldest record evicted');
  assert.equal(partialSvc.isPartialCacheCurrent(lastToken), true, 'newest record stands');
});

test('the failure cache is byte-budgeted: an oversized entry is dropped, overflow evicts oldest', async () => {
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
  assert.equal(visionosCalls, 2, 'first attempt plus the session-refresh retry');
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
