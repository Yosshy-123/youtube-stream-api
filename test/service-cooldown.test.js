'use strict';
// Service tests: refusal cooldown, tombstones and
// failure-cache bounds.

const test = require('node:test');
const assert = require('node:assert/strict');

const { sleep, waitFor } = require('../test-helpers/common');
const {
  okBothData,
  refused,
  gone,
  sessionStub,
  recordingPlayer,
  makeService,
} = require('../test-helpers/service');

// Seed a video whose IOS copy stays cached while the ANDROID_VR and
// VISIONOS failure records lapse, so a later round can arm the
// cooldown provisionally (both main routes refuse fresh) and then
// succeed from the cached IOS copy alone.
const makeCooldownFreshnessService = ({ retryDelaysMs = [0, 0], refreshTo = 'v1' } = {}) => {
  const state = { mode: 'seed', foregroundRefreshes: 0, refuseMainRoutes: 0, iosFetches: 0 };
  // refreshTo 'v1' is a refresh that lands nowhere (the same
  // session back); 'v2' is a real replacement. Only foreground
  // (retry) replacements are counted: a background replacement
  // is asked on every refusal round, cooldown or not, and
  // proves nothing about the retry loop.
  const session = sessionStub({
    refreshVisitorId: () => (refreshTo === 'v1' ? null : refreshTo),
    onRefresh: (old, options) => {
      if (!options?.background) state.foregroundRefreshes++;
    },
  });
  const svc = makeService(
    async (id, client, session) => {
      const name = client.context.clientName;
      if (id === 'ZZZZZZZZZZZ') {
        return refused();
      }
      if (id === 'LMNOPQRSTUV') return okBothData(name);
      if (name === 'IOS') {
        state.iosFetches++;
        return okBothData(name);
      }
      if (state.mode === 'seed') {
        if (name === 'VISIONOS') {
          return refused();
        }
        return okBothData(name, '0'); // expired lifetime: a failed fetch, failure-recorded (150ms), no success cached
      }
      if (session?.visitorId === 'v2') return okBothData(name);
      state.refuseMainRoutes++;
      return refused();
    },
    {
      session,
      retryDelaysMs,
      refusalCooldownMs: 60_000,
      failureCacheMs: 150,
    }
  );
  return { svc, state };
};

test('failure cache window is measured from the failure moment, not the round end', async () => {
  const counts = {};
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      counts[name] = (counts[name] || 0) + 1;
      if (name === 'VISIONOS') return refused();
      if (name === 'ANDROID_VR') await sleep(900); // round ends ~900ms after VISIONOS failed
      return okBothData(name);
    },
    { failureCacheMs: 1200, longFailureCacheMs: 1200 }
  );
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(counts.VISIONOS, 1);
  await sleep(600); // ~1500ms after the failure, ~600ms after the round ended
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(counts.VISIONOS, 2, 'window lapsed from the failure moment; VISIONOS re-fetched');
});

test('cooldown boundary: retries suppressed inside the window, restored after it', async () => {
  let refreshes = 0;
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (!options?.background) refreshes++;
    },
  });
  const svc = makeService(
    async (id, client, session) => {
      if (id === 'ABCDEFGHIJK' || session?.visitorId === 'v1') {
        return refused();
      }
      return okBothData(client.context.clientName);
    },
    { session, refusalCooldownMs: 1000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
  );
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const afterArm = refreshes;
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.equal(refreshes, afterArm, 'inside the window: no session-replacement retry');
  await sleep(1280); // past the window
  const { payload } = await svc.getStreams('MNOPQRSTUVW');
  assert.equal(payload.streams.video[0].itag, 137, 'after the window the retry loop runs again');
  assert.ok(refreshes > afterArm);
});

test('steady refusal traffic does not extend the cooldown window', async () => {
  // Failure window shorter than the cooldown: each repeat is a
  // fresh refusal inside the window. If meeting the conditions
  // extended the window, session replacement would be postponed
  // for as long as traffic continues.
  let refreshes = 0;
  let replacementLands = false;
  const session = sessionStub({
    refreshVisitorId: () => (replacementLands ? 'v2' : null),
    onRefresh: (old, options) => {
      if (!options?.background) refreshes++;
    },
  });
  const svc = makeService(
    async (id, client, session) => {
      if (session?.visitorId === 'v1') return refused();
      return okBothData(client.context.clientName);
    },
    { session, refusalCooldownMs: 1600, failureCacheMs: 400, longFailureCacheMs: 400 }
  );
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const afterArm = refreshes;
  await sleep(600); // failure lapsed, window running: fresh refusal again
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  assert.equal(refreshes, afterArm, 'inside the window: no session-replacement retry');
  await sleep(1200); // past the original window, inside where an extension would run
  replacementLands = true;
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137, 'the window was not extended');
  assert.ok(refreshes > afterArm);
});

test('a round that started before a success does not re-arm the cooldown', async () => {
  let releaseA;
  const gateA = new Promise((r) => (releaseA = r));
  let gatedMainRoutes = 0;
  let refreshes = 0;
  const session = sessionStub({
    onRefresh: () => refreshes++,
    refreshVisitorId: () => `v${refreshes + 1}`,
    });
  const svc = makeService(
    async (id, client, session) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS' || name === 'ANDROID_VR') {
          gatedMainRoutes++;
          await gateA;
        }
        return refused();
      }
      if (id === 'LMNOPQRSTUV') return okBothData(name); // the success
      if (session?.visitorId === 'v1') return refused();
      return okBothData(name);
    },
    { session, refusalCooldownMs: 10_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await waitFor(() => gatedMainRoutes === 2, 'round A main routes to be gated in flight');
  await svc.getStreams('LMNOPQRSTUV'); // B succeeds meanwhile
  releaseA();
  await assert.rejects(roundA, (e) => e.code === 403);
  // A's tally predates B's success: no cooldown, so C's retry loop
  // runs and rescues it.
  const { payload } = await svc.getStreams('MNOPQRSTUVW');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('disconnect tombstone: reconnect waits out the grace, then fetches fresh', async () => {
  let fetches = 0;
  const svc = makeService(async (id, client, session, { signal }) => {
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
  assert.ok(Date.now() - abortedAt >= 900, `grace honored: ${Date.now() - abortedAt}ms`);
  assert.equal(fetches, 4, 'exactly one fresh round after the grace');
});

test('fallbacks and retries take the limiter priority lane', async () => {
  const fallback = recordingPlayer(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return refused();
    return okBothData(name);
  });
  await makeService(fallback.fetchPlayer).getStreams('ABCDEFGHIJK');
  assert.deepEqual(
    Object.fromEntries(fallback.calls.map((c) => [c.name, c.priorityLane])),
    { VISIONOS: false, ANDROID_VR: false, IOS: true },
    'main routes normal lane, IOS fallback priority lane'
  );

  const retry = recordingPlayer(async (id, client, session) => {
    if (session?.visitorId === 'v1') return refused();
    return okBothData(client.context.clientName);
  });
  await makeService(retry.fetchPlayer).getStreams('ABCDEFGHIJK');
  const retryCalls = retry.calls.filter((c) => c.session?.visitorId === 'v2');
  assert.ok(
    retryCalls.length > 0 && retryCalls.every((c) => c.priorityLane === true),
    `retry attempts are priority-lane: ${JSON.stringify(retry.calls)}`
  );

  const producer = recordingPlayer(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'IOS_PRODUCER') return okBothData(name);
    return refused();
  });
  await makeService(producer.fetchPlayer).getStreams('ABCDEFGHIJK');
  assert.equal(
    producer.calls.find((c) => c.name === 'IOS_PRODUCER').priorityLane,
    true
  );
});

test('session replacement with the same visitor id still retries (generation identity)', async () => {
  let refreshes = 0;
  const session = sessionStub({
    onRefresh: () => refreshes++,
    refreshVisitorId: () => 'v1', // same visitor id, new generation
  });
  const svc = makeService(
    async (id, client, session) => {
      if (session?.generation !== 2) return refused();
      return okBothData(client.context.clientName);
    },
    { session }
  );
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137, 'retry ran on the replacement session');
  assert.equal(refreshes, 1, 'the session really changed despite the same visitor id');
});

test('a cooldown armed during the backoff stops a non-exempt retry before session replacement', async () => {
  // Round A: one main route refuses, the other 404s, so A arms no
  // provisional window and enters its retry backoff non-exempt.
  // Round B, started during that backoff, refuses on both
  // main routes and arms the window. When A's backoff ends it must
  // re-judge the cooldown and break before replacing the session
  // — the retry on the fresh session (which would succeed) must
  // never be spent.
  const session = sessionStub();
  let aVisionos = 0;
  const svc = makeService(
    async (id, client, session) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS') {
          aVisionos++;
          if (session?.visitorId !== 'v2') {
            return refused();
          }
          return okBothData(name); // the retry would rescue A, if it ran
        }
        if (name === 'ANDROID_VR') {
          return gone();
        }
        return refused();
      }
      return refused();
    },
    { session, refusalCooldownMs: 60_000, retryDelaysMs: [1200, 1200] }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await waitFor(() => aVisionos === 1, 'round A main routes to settle into the backoff');
  await sleep(30); // A is sleeping in its backoff, non-exempt, no window yet
  const roundB = svc.getStreams('LMNOPQRSTUV'); // both main routes refuse: arms the window
  roundB.catch(() => {});
  await assert.rejects(roundA, (e) => e.code === 403);
  assert.equal(aVisionos, 1, 'no retry fetch was spent after the window armed');
  await assert.rejects(roundB, (e) => e.code === 403);
});

test('a cache-only success does not clear the refusal cooldown', async () => {
  const { svc, state } = makeCooldownFreshnessService();
  await svc.getStreams('ABCDEFGHIJK'); // seed the IOS copy
  await sleep(250); // ANDROID_VR/VISIONOS failure records lapse; IOS copy lives on
  state.mode = 'refuse';
  const iosFetchesBefore = state.iosFetches;
  // Both main routes refuse fresh (provisional cooldown, this round
  // exempt), the retry finds no better session, and the payload
  // is the cached IOS copy alone: no fresh success anywhere.
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(state.iosFetches, iosFetchesBefore, 'IOS answered from cache');
  // The window stands: a probe round spends no session-replacement
  // retry inside it.
  const refreshesBefore = state.foregroundRefreshes;
  await assert.rejects(() => svc.getStreams('ZZZZZZZZZZZ'), (e) => e.code === 403);
  assert.equal(state.foregroundRefreshes, refreshesBefore, 'cooldown still suppresses retries');
});

test('an exempt round\'s own fresh success clears the cooldown', async () => {
  const { svc, state } = makeCooldownFreshnessService({ refreshTo: 'v2' });
  await svc.getStreams('ABCDEFGHIJK');
  await sleep(250); // failure records lapse; IOS copy lives on
  state.mode = 'refuse';
  // Main routes refuse on v1, the session-replacement retry succeeds
  // fresh on v2: the exempt round itself proves recovery.
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(result.cached, false);
  const refreshesBefore = state.foregroundRefreshes;
  await assert.rejects(() => svc.getStreams('ZZZZZZZZZZZ'), (e) => e.code === 403);
  assert.ok(state.foregroundRefreshes > refreshesBefore, 'cooldown cleared: the probe retries again');
});

test('main routes refusing through retries beside a fresh IOS success keep the cooldown', async () => {
  // Both main routes refuse fresh, the exempt round retries
  // them on replaced sessions and they refuse again, and IOS
  // answers fresh: the final tally is still refusal-dominated
  // (two fresh refusals), so the IOS success neither clears
  // the provisional window nor records a last success. The
  // next videos spend no retry loop at all — three player
  // fetches and no foreground replacement each — instead of
  // re-arming and clearing every round.
  const fetchesById = new Map();
  let foregroundRefreshes = 0;
  let backgroundRefreshes = 0;
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (options?.background) backgroundRefreshes++;
      else foregroundRefreshes++;
    },
    refreshVisitorId: () => 'v2',
  });
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      fetchesById.set(id, (fetchesById.get(id) ?? 0) + 1);
      if (name === 'IOS') return okBothData(name);
      return refused();
    },
    { session, refusalCooldownMs: 60_000 }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.payload.streams.video[0].itag, 137, 'IOS answers the first video');
  assert.equal(fetchesById.get('ABCDEFGHIJK'), 7, 'main routes, two retry rounds, IOS');
  assert.equal(foregroundRefreshes, 2);
  assert.equal(backgroundRefreshes, 1);
  for (const id of ['LMNOPQRSTUV', 'MNOPQRSTUVW']) {
    const result = await svc.getStreams(id);
    assert.equal(result.payload.streams.video[0].itag, 137, 'IOS still answers');
    assert.equal(fetchesById.get(id), 3, 'main routes and IOS only: no retry loop');
  }
  assert.equal(foregroundRefreshes, 2, 'no further foreground replacement inside the window');
  assert.equal(backgroundRefreshes, 3, 'one background replacement per round');
});

test('a refusal-dominated round that disconnects still arms the cooldown', async () => {
  // VISIONOS and IOS refuse fresh beside an ANDROID_VR success,
  // and the round disconnects while the producer is in flight.
  // The tally runs however the round ends, so the next round's
  // retry loop is suppressed by the window.
  let foregroundRefreshes = 0;
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (!options?.background) foregroundRefreshes++;
    },
  });
  let producerStarted;
  const producerGate = new Promise((r) => (producerStarted = r));
  const svc = makeService(
    async (id, client, session, options) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK') {
        if (name === 'ANDROID_VR') {
          return {
            playabilityStatus: { status: 'OK' },
            videoDetails: { title: 'T', lengthSeconds: '60' },
            streamingData: {
              expiresInSeconds: '3600',
              adaptiveFormats: [{
                itag: 248, mimeType: 'video/mp4; codecs="avc1.64002a"',
                url: 'https://x.example.com/248', width: 1920, height: 1080,
                qualityLabel: '1080p',
              }],
            },
          };
        }
        if (name === 'IOS_PRODUCER') {
          producerStarted();
          // Held until disconnect, then rejects as the real
          // player fetch does on abort.
          await new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => {
              const e = new Error('client disconnected');
              e.name = 'AbortError';
              reject(e);
            }, { once: true });
          });
        }
        return refused();
      }
      return refused();
    },
    { session, refusalCooldownMs: 60_000, failureCacheMs: 0 }
  );
  const controller = new AbortController();
  const round = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  await producerGate;
  controller.abort();
  await assert.rejects(round, { name: 'AbortError' });
  const before = foregroundRefreshes;
  await assert.rejects(svc.getStreams('ZZZZZZZZZZZ'), { code: 403 });
  assert.equal(foregroundRefreshes, before, 'cooldown from the disconnected round suppresses retries');
});

test('a fresh adaptive success in a round that then aborts clears the cooldown', async () => {
  // Arm the window, then disconnect a round whose VISIONOS
  // fetch already succeeded fresh while ANDROID_VR hangs: the
  // clearing judgment runs on the abort path too. An expired
  // success in the same shape clears nothing.
  const run = async (expiresInSeconds) => {
    let visionosDone = false;
    const session = sessionStub({
      refreshVisitorId: (old, options) => (options?.background ? null : 'v2'),
    });
    const svc = makeService(
      async (id, client, session, options) => {
        const name = client.context.clientName;
        if (id === 'ABCDEFGHIJK') return refused(); // arms the cooldown
        if (id === 'LMNOPQRSTUV') {
          if (name === 'VISIONOS') {
            visionosDone = true;
            return okBothData(name, expiresInSeconds);
          }
          await new Promise((_, reject) => {
            options.signal.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('x'), { name: 'AbortError' })),
              { once: true }
            );
          });
        }
        // The probe video: only a session-replacement retry rescues it.
        if (name === 'IOS' || name === 'IOS_PRODUCER') return refused();
        return session?.visitorId === 'v2' ? okBothData(name) : refused();
      },
      { session, refusalCooldownMs: 60_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
    );
    await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
    const controller = new AbortController();
    const round = svc.getStreams('LMNOPQRSTUV', { signal: controller.signal });
    round.catch(() => {});
    await waitFor(() => visionosDone, 'the fresh VISIONOS success to land');
    if (expiresInSeconds === '1') await sleep(1_100); // let that success expire
    controller.abort();
    await assert.rejects(round, (e) => e.name === 'AbortError');
    return svc.getStreams('MNOPQRSTUVW');
  };
  const { payload } = await run('3600');
  assert.equal(payload.streams.video[0].itag, 137, 'cooldown cleared: the probe retry ran');
  await assert.rejects(
    () => run('1'),
    (e) => e.code === 403,
    'an expired success does not clear the cooldown'
  );
});

test('a provisional window clears when the final tally is not refusal-dominated', async () => {
  // Both main routes refuse fresh (provisional window), the
  // retry turns one into an age restriction: the final tally
  // has one refusal, so the window the round started is
  // cleared and the next video's refusals retry again.
  let foregroundRefreshes = 0;
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (!options?.background) foregroundRefreshes++;
    },
    refreshVisitorId: () => 'v2',
  });
  let visionosCalls = 0;
  const svc = makeService(
    async (id, client) => {
      const name = client.context.clientName;
      if (id === 'ABCDEFGHIJK' && name === 'VISIONOS' && ++visionosCalls > 1) {
        return {
          playabilityStatus: {
            status: 'LOGIN_REQUIRED',
            reason: 'Sign in to confirm your age',
          },
        };
      }
      return refused();
    },
    { session, refusalCooldownMs: 60_000 }
  );
  await assert.rejects(() => svc.getStreams('ABCDEFGHIJK'), (e) => e.code === 403);
  const refreshesBefore = foregroundRefreshes;
  await assert.rejects(() => svc.getStreams('LMNOPQRSTUV'), (e) => e.code === 403);
  assert.ok(
    foregroundRefreshes > refreshesBefore,
    'provisional window cleared: the next round retries again'
  );
});
