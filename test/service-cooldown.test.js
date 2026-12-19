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
// cooldown provisionally (both primaries refuse fresh) and then
// succeed from the cached IOS copy alone.
const makeCooldownFreshnessService = ({ retryDelaysMs = [0, 0], refreshTo = 'v1' } = {}) => {
  const state = { mode: 'seed', refreshes: 0, refusePrimaries: 0, iosFetches: 0 };
  // refreshTo 'v1' is a refresh that lands nowhere (the same
  // session back); 'v2' is a real replacement.
  const session = sessionStub({
    refreshVisitorId: () => (refreshTo === 'v1' ? null : refreshTo),
    onRefresh: () => state.refreshes++,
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
        return okBothData(name, 0.15); // sub-second lifetime: a failed fetch, failure-recorded (150ms), no success cached
      }
      if (session?.visitorId === 'v2') return okBothData(name);
      state.refusePrimaries++;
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
      if (name === 'ANDROID_VR') await sleep(300); // round ends ~300ms after VISIONOS failed
      return okBothData(name);
    },
    { failureCacheMs: 400, goneCacheMs: 400 }
  );
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(counts.VISIONOS, 1);
  await sleep(200); // ~500ms after the failure, ~200ms after the round ended
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(counts.VISIONOS, 2, 'window lapsed from the failure moment; VISIONOS re-fetched');
});

test('cooldown boundary: retries suppressed inside the window, restored after it', async () => {
  let refreshes = 0;
  const session = sessionStub({ onRefresh: () => refreshes++ });
  const svc = makeService(
    async (id, client, session) => {
      if (id === 'ABCDEFGHIJK' || session?.visitorId === 'v1') {
        return refused();
      }
      return okBothData(client.context.clientName);
    },
    { session, refusalCooldownMs: 250, failureCacheMs: 10_000, goneCacheMs: 10_000 }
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
  let gatedPrimaries = 0;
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
          gatedPrimaries++;
          await gateA;
        }
        return refused();
      }
      if (id === 'LMNOPQRSTUV') return okBothData(name); // the success
      if (session?.visitorId === 'v1') return refused();
      return okBothData(name);
    },
    { session, refusalCooldownMs: 10_000, failureCacheMs: 10_000, goneCacheMs: 10_000 }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await waitFor(() => gatedPrimaries === 2, 'round A primaries to be gated in flight');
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

test('fallbacks and retries are marked priority for the concurrency limiter', async () => {
  const fallback = recordingPlayer(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'VISIONOS') return refused();
    return okBothData(name);
  });
  await makeService(fallback.fetchPlayer).getStreams('ABCDEFGHIJK');
  assert.deepEqual(
    Object.fromEntries(fallback.calls.map((c) => [c.name, c.priority])),
    { VISIONOS: false, ANDROID_VR: false, IOS: true },
    'primaries normal, IOS fallback priority'
  );

  const retry = recordingPlayer(async (id, client, session) => {
    if (session?.visitorId === 'v1') return refused();
    return okBothData(client.context.clientName);
  });
  await makeService(retry.fetchPlayer).getStreams('ABCDEFGHIJK');
  const retryCalls = retry.calls.filter((c) => c.session?.visitorId === 'v2');
  assert.ok(
    retryCalls.length > 0 && retryCalls.every((c) => c.priority === true),
    `retry attempts are priority: ${JSON.stringify(retry.calls)}`
  );

  const producer = recordingPlayer(async (id, client) => {
    const name = client.context.clientName;
    if (name === 'IOS_PRODUCER') return okBothData(name);
    return refused();
  });
  await makeService(producer.fetchPlayer).getStreams('ABCDEFGHIJK');
  assert.equal(
    producer.calls.find((c) => c.name === 'IOS_PRODUCER').priority,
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
  // Round A: one primary refuses, the other 404s, so A arms no
  // provisional window and enters its retry backoff non-exempt.
  // Round B, started during that backoff, refuses on both
  // primaries and arms the window. When A's backoff ends it must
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

test('a cache-only success does not clear the refusal cooldown', async () => {
  const { svc, state } = makeCooldownFreshnessService();
  await svc.getStreams('ABCDEFGHIJK'); // seed the IOS copy
  await sleep(250); // ANDROID_VR/VISIONOS failure records lapse; IOS copy lives on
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

test('an exempt round\'s own fresh success clears the cooldown', async () => {
  const { svc, state } = makeCooldownFreshnessService({ refreshTo: 'v2' });
  await svc.getStreams('ABCDEFGHIJK');
  await sleep(250); // failure records lapse; IOS copy lives on
  state.mode = 'refuse';
  // Primaries refuse on v1, the session-refresh retry succeeds
  // fresh on v2: the exempt round itself proves recovery.
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(result.cached, false);
  const refreshesBefore = state.refreshes;
  await assert.rejects(() => svc.getStreams('ZZZZZZZZZZZ'), (e) => e.code === 403);
  assert.ok(state.refreshes > refreshesBefore, 'cooldown cleared: the probe retries again');
});

