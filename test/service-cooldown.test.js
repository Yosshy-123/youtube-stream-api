'use strict';
// Service tests: refusal cooldown, tombstones,
// failure-cache bounds and the limiter priority lane
// fallbacks and retries take.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRefusalCooldown } = require('../src/cooldown');
const { nowMs } = require('../src/clock');
const { httpError } = require('../src/errors');
const { flush, realSleep, waitFor, withDateOffset, withFixedNow, hangOnAbort, rejectsCode } = require('../test-helpers/common');
const {
  okData,
  videoOnlyData,
  refused,
  gone,
  visionosRefusedOthersOk,
  sessionOf,
  sessionStub,
  countedSession,
  countedThrottledBackgroundSession,
  recordingPlayer,
  recordingService,
  makeService,
} = require('../test-helpers/service');

// Seed a video whose ANDROID copy stays cached while the main
// routes' and IOS's failure records lapse, so a later round can
// arm the cooldown provisionally (both main routes refuse fresh)
// and then succeed from the cached ANDROID copy alone. Seeding
// reaches ANDROID as the usual fallback (VISIONOS refuses) and
// IOS as the HLS-missing fallback (the ANDROID copy states no
// HLS); IOS answers expired there and in the later round, so it
// is neither a second refusal in the seed tally nor a fresh
// success in the later one.
const makeCooldownFreshnessService = ({ refreshTo = 'v1' } = {}) => {
  const state = { mode: 'seed', foregroundRefreshes: 0, refuseMainRoutes: 0, androidFetches: 0 };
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
    async (id, name, session) => {
      if (id === 'ZZZZZZZZZZZ') {
        return refused();
      }
      if (id === 'LMNOPQRSTUV') return okData(name);
      if (name === 'ANDROID') {
        state.androidFetches++;
        return okData(name);
      }
      if (state.mode === 'seed') {
        if (name === 'VISIONOS') {
          return refused();
        }
        return okData(name, '0'); // expired lifetime: a failed fetch, failure-recorded (150ms), no success cached
      }
      if (session?.visitorId === 'v2') return okData(name);
      if (name === 'IOS') {
        return okData(name, '0'); // expired again: no fresh success, no refusal tally
      }
      state.refuseMainRoutes++;
      return refused();
    },
    {
      session,
      refusalCooldownMs: 60_000,
      failureCacheMs: 150,
    }
  );
  return { svc, state };
};

test('failure cache window is measured from the failure moment, not the round end', async () => {
  const { svc, called } = recordingService(
    async (id, name) => {
      if (name === 'VISIONOS') return refused();
      if (name === 'ANDROID_VR') await realSleep(900); // round ends ~900ms after VISIONOS failed
      return okData(name);
    },
    { failureCacheMs: 1200, longFailureCacheMs: 1200 }
  );
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(called.filter((n) => n === 'VISIONOS').length, 1);
  await realSleep(600); // ~1500ms after the failure, ~600ms after the round ended
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(
    called.filter((n) => n === 'VISIONOS').length,
    2,
    'window lapsed from the failure moment; VISIONOS re-fetched'
  );
});

test('cooldown boundary: retries suppressed inside the window, restored after it', async () => {
  // On a frozen clock: the inside-window probe is judged
  // at the arming moment itself, so a slow arming round
  // under load cannot carry the probe past the window
  // before it runs; the clock is then set past the window
  // outright for the restored probe.
  await withFixedNow(1_000_000, async (setNow) => {
    const { refreshes, session } = countedSession();
    // Every route refuses on every session: the retry loop's
    // presence is judged by its foreground replacements alone.
    // (Keying a rescue on a visitor id would not work here --
    // the arming round's own replacements already mint the
    // next ids, and a later round starts on one of them.)
    const svc = makeService(
      async () => refused(),
      { session, refusalCooldownMs: 1000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
    );
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
    const afterArm = refreshes.foreground;
    assert.ok(afterArm > 0, 'the arming round itself retried, exempt');
    await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
    assert.equal(refreshes.foreground, afterArm, 'inside the window: no session-replacement retry');
    setNow(1_001_280); // past the window
    await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 403);
    assert.ok(refreshes.foreground > afterArm, 'after the window the retry loop runs again');
  });
});

test('cooldown equality: the window ends at its stated moment, a success fetched at arming clears', async () => {
  // The exact boundary moments, on a mocked clock: the
  // window blocks before its end and not at it, and a
  // success fetched at the arming moment clears it while
  // one fetched a millisecond before arming does not.
  await withFixedNow(10_000, async (setNow) => {
    const ending = createRefusalCooldown(1_000);
    ending.arm(null);
    setNow(10_999);
    assert.equal(ending.blocks({}), true, 'inside the window');
    setNow(11_000);
    assert.equal(ending.blocks({}), false, 'at the window end: no longer blocked');
    ending.arm(null);
    assert.equal(ending.blocks({}), true, 'the re-armed window blocks');

    setNow(20_000);
    const clearing = createRefusalCooldown(1_000);
    clearing.arm(null);
    // Every recorded success moves the sequence, whether or
    // not it clears the window: a round that started before
    // it must not re-arm on the strength of its own tally.
    const seqBefore = clearing.successSeq();
    clearing.recordSuccess(19_999);
    assert.ok(clearing.successSeq() > seqBefore, 'a non-clearing success still records');
    assert.equal(clearing.blocks({}), true, 'fetched before arming: the window stands');
    const seqBeforeClearing = clearing.successSeq();
    clearing.recordSuccess(20_000);
    assert.ok(clearing.successSeq() > seqBeforeClearing, 'a clearing success records too');
    assert.equal(clearing.blocks({}), false, 'fetched at arming: the window clears');
  });
});

test('a stale provisional round cannot clear a later cooldown window', () => {
  // A round that provisionally armed a window, then saw
  // that window cleared by a success, must not clear the
  // window a later round armed when its own final tally
  // is judged: only the window a round started is its to
  // clear, and the exemption slot no longer stands with
  // the first round once the second has armed.
  const cooldown = createRefusalCooldown(60_000);
  const firstRound = {};
  const secondRound = {};
  const otherRound = {};
  cooldown.arm(firstRound);
  assert.equal(cooldown.blocks(otherRound), true, 'the first window blocks');
  cooldown.recordSuccess(nowMs());
  assert.equal(cooldown.blocks(otherRound), false, 'the success cleared the first window');
  cooldown.arm(secondRound);
  assert.equal(cooldown.blocks(otherRound), true, 'the second window blocks');
  cooldown.clearProvisional(firstRound, false);
  assert.equal(cooldown.blocks(otherRound), true, 'the stale round left the second window standing');
  assert.equal(cooldown.blocks(secondRound), false, 'the second round keeps its exemption');
  // The arming round itself still clears its own window
  // when its final tally is not refusal-dominated, and
  // not when it is.
  cooldown.clearProvisional(secondRound, true);
  assert.equal(cooldown.blocks(otherRound), true, 'a refusal-dominated tally keeps the window');
  cooldown.clearProvisional(secondRound, false);
  assert.equal(cooldown.blocks(otherRound), false, 'the arming round cleared its own window');
});

test('refusal-dominated evidence inside a window outlives a stale success', async () => {
  // A round judged refusal-dominated inside a running
  // window is the latest evidence: a success fetched
  // before it but recorded after it must not clear the
  // window, and a provisional window whose own tally is
  // not dominated still stands (exemption dropped) when
  // such evidence landed inside it.
  await withFixedNow(30_000, async (setNow) => {
    const cooldown = createRefusalCooldown(20_000);
    const provisional = {};
    const other = {};
    cooldown.arm(provisional); // provisional window from 30s
    setNow(35_000);
    cooldown.arm(null); // refusal-dominated round inside it
    cooldown.clearProvisional(provisional, false);
    assert.equal(cooldown.blocks(other), true, 'the later evidence keeps the window');
    assert.equal(cooldown.blocks(provisional), true, 'the exemption dropped with it');
    cooldown.recordSuccess(34_999); // fetched before that evidence
    assert.equal(cooldown.blocks(other), true, 'a stale success does not clear');
    cooldown.recordSuccess(35_000); // fetched at that evidence
    assert.equal(cooldown.blocks(other), false, 'a success at the evidence clears');
  });
});

test('dominated evidence inside a window is recorded even when a success was recorded during the round', async () => {
  // A success recorded during a refusal-dominated round
  // bars arming a new window, but inside a running
  // (provisional) window the round's final evidence still
  // stands: the recorded success may have been fetched
  // before the window and not clear it, so swallowing the
  // evidence with the arming would let the provisional
  // round's own non-dominated tally clear a window the
  // later evidence should keep.
  await withFixedNow(30_000, async (setNow) => {
    const cooldown = createRefusalCooldown(20_000);
    const provisional = {};
    const other = {};
    cooldown.arm(provisional); // provisional window from 30s
    const seqAtRoundStart = cooldown.successSeq();
    cooldown.recordSuccess(29_999); // fetched before arming: no clear, sequence moves
    assert.equal(cooldown.blocks(other), true, 'the stale success did not clear');
    setNow(35_000);
    cooldown.arm(null, seqAtRoundStart); // dominated round ending inside the window
    cooldown.clearProvisional(provisional, false);
    assert.equal(cooldown.blocks(other), true, 'the later evidence keeps the window');
    assert.equal(cooldown.blocks(provisional), true, 'the exemption dropped with it');
    // With no window running, the same moved sequence bars
    // arming a new one.
    cooldown.recordSuccess(35_000);
    assert.equal(cooldown.blocks(other), false, 'a success at the evidence clears');
    const seqBefore = cooldown.successSeq();
    cooldown.recordSuccess(35_000);
    cooldown.arm(null, seqBefore);
    assert.equal(cooldown.blocks(other), false, 'a success during the round bars a new window');
  });
});

test('cooldown clearing judges the latest fresh success, not the earliest', async () => {
  // The window arms at +2s. In the next round ANDROID_VR
  // succeeds fetched at +1s (before arming), VISIONOS and
  // ANDROID 404 once the clock stands at +3s, and IOS
  // succeeds fetched at +3s (after arming). The latest
  // success clears the window; judged by the earliest, it
  // would stand and the
  // probe round would spend no retry.
  const { refreshes, session } = countedThrottledBackgroundSession();
  const { promise: vrFetched, resolve: markVrFetched } = Promise.withResolvers();
  await withFixedNow(1_002_000, async (setNow) => {
    const svc = makeService(
      async (id, name) => {
        if (id === 'ABCDEFGHIJK') return refused(); // arms at +2s
        if (id === 'LMNOPQRSTUV') {
          if (name === 'ANDROID_VR') {
            markVrFetched(); // fetched at +1s, before arming
            return okData(name);
          }
          if (name === 'VISIONOS') {
            await vrFetched;
            setNow(1_003_000);
            return gone();
          }
          if (name === 'ANDROID') return gone(); // the usual fallback adds no success
          return okData(name); // IOS, fetched at +3s
        }
        return refused(); // the probe
      },
      { session, refusalCooldownMs: 60_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
    );
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
    setNow(1_001_000);
    await svc.getStreams('LMNOPQRSTUV');
    const beforeProbe = refreshes.foreground;
    await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 403);
    assert.ok(
      refreshes.foreground > beforeProbe,
      'the latest success cleared the window: the probe retry ran'
    );
  });
});

test('steady refusal traffic does not extend the cooldown window', async () => {
  // Failure window shorter than the cooldown: each repeat is a
  // fresh refusal inside the window. If meeting the conditions
  // extended the window, session replacement would be postponed
  // for as long as traffic continues.
  let replacementLands = false;
  const { refreshes, session } = countedSession(() => (replacementLands ? 'v2' : null));
  const svc = makeService(
    async (id, name, session) => {
      if (session?.visitorId === 'v1') return refused();
      return okData(name);
    },
    { session, refusalCooldownMs: 1600, failureCacheMs: 400, longFailureCacheMs: 400 }
  );
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const afterArm = refreshes.foreground;
  await realSleep(600); // failure lapsed, window running: fresh refusal again
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  assert.equal(refreshes.foreground, afterArm, 'inside the window: no session-replacement retry');
  await realSleep(1200); // past the original window, inside where an extension would run
  replacementLands = true;
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137, 'the window was not extended');
  assert.ok(refreshes.foreground > afterArm);
});

test('a round that started before a success does not re-arm the cooldown', async () => {
  const { promise: gateA, resolve: releaseA } = Promise.withResolvers();
  const { session } = countedSession((tally) => `v${tally.foreground + tally.background + 1}`);
  // The probe refuses on the session it starts with and
  // succeeds only on a replacement minted during the
  // probe itself, so it is rescued exactly when its
  // session-replacement retry runs: a re-armed window
  // would suppress that retry and the probe would 403.
  let probeStartId = null;
  const { svc, called } = recordingService(
    async (id, name, session) => {
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS' || name === 'ANDROID_VR') {
          await gateA;
        }
        return refused();
      }
      if (id === 'LMNOPQRSTUV') return okData(name); // the success
      if (probeStartId === null) probeStartId = session?.visitorId;
      if (session?.visitorId === probeStartId) return refused();
      return okData(name);
    },
    { session, refusalCooldownMs: 10_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await waitFor(() => called.length === 2, 'round A main routes to be gated in flight');
  await svc.getStreams('LMNOPQRSTUV'); // B succeeds meanwhile
  releaseA();
  await rejectsCode(roundA, 403);
  // A's tally predates B's success: no cooldown, so C's retry loop
  // runs and rescues it.
  const { payload } = await svc.getStreams('MNOPQRSTUVW');
  assert.equal(payload.streams.video[0].itag, 137);
});

test('a gone round beside a refusal round records no success: the cooldown still arms', async () => {
  // Round A (both main routes refuse) is gated in flight
  // while round B finishes with no fresh success and no
  // refusal tally (main routes and ANDROID 404, gone
  // confirmed). B must record no success: if it did, the
  // moved sequence would stop A
  // arming the cooldown, and the probe would spend a
  // session-replacement retry inside what should be the
  // window.
  const { promise: gateA, resolve: releaseA } = Promise.withResolvers();
  const { refreshes, session } = countedSession();
  const { svc, called } = recordingService(
    async (id, name) => {
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS' || name === 'ANDROID_VR') {
          await gateA;
        }
        return refused();
      }
      if (id === 'LMNOPQRSTUV') return gone();
      return refused(); // the probe
    },
    { session, refusalCooldownMs: 60_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await waitFor(() => called.length === 2, 'round A main routes to be gated in flight');
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 404);
  releaseA();
  await rejectsCode(roundA, 403);
  const beforeProbe = refreshes.foreground;
  await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 403);
  assert.equal(
    refreshes.foreground,
    beforeProbe,
    'the gone round recorded no success: the probe spends no retry inside the window'
  );
});

test('a fresh success expiring exactly at finalization does not clear the cooldown', async () => {
  // The window arms at 1_000_000. In the next round
  // VISIONOS succeeds fetched at arming, stating a
  // one-second lifetime; ANDROID_VR answers 404 once the
  // clock stands at exactly that bound, so finalization
  // judges the success at its expiry moment: expired, it
  // neither clears the window nor records, and the probe
  // spends no retry.
  const { refreshes, session } = countedSession();
  const { promise: gateVr, resolve: releaseVr } = Promise.withResolvers();
  await withFixedNow(1_000_000, async (setNow) => {
    const svc = makeService(
      async (id, name) => {
        if (id === 'ABCDEFGHIJK') return refused(); // arms the window
        if (id === 'LMNOPQRSTUV') {
          if (name === 'VISIONOS') return okData(name, '1');
          await gateVr;
          return gone();
        }
        return refused(); // the probe
      },
      { session, refusalCooldownMs: 60_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
    );
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
    const roundB = svc.getStreams('LMNOPQRSTUV');
    roundB.catch(() => {});
    await flush(); // VISIONOS fetched at 1_000_000; VR still gated
    setNow(1_001_000); // exactly the stated lifetime's bound
    releaseVr();
    await rejectsCode(roundB, 404);
    const beforeProbe = refreshes.foreground;
    await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 403);
    assert.equal(
      refreshes.foreground,
      beforeProbe,
      'expired at finalization: the window stands and the probe spends no retry'
    );
  });
});

test('disconnect tombstone: reconnect waits out the grace, then fetches fresh', async () => {
  let fetches = 0;
  const svc = makeService(async (id, name, session, { signal }) => {
    fetches++;
    if (fetches <= 2) {
      // First round hangs until the client disconnects.
      await hangOnAbort(signal);
    }
    return okData(name);
  });
  const controller = new AbortController();
  const first = svc.getStreams('ABCDEFGHIJK', { signal: controller.signal });
  first.catch(() => {});
  await waitFor(() => fetches === 2, 'first round to start');
  const abortedAt = Date.now();
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  // Immediate reconnect coalesces onto a delayed round: no new
  // upstream fetch until the grace passes, then a fresh round —
  // not a failure-cache replay.
  const second = svc.getStreams('ABCDEFGHIJK');
  await realSleep(300);
  assert.equal(fetches, 2, 'no upstream fetch inside the tombstone grace');
  const { payload } = await second;
  assert.equal(payload.streams.video[0].itag, 137);
  assert.ok(Date.now() - abortedAt >= 900, `grace honored: ${Date.now() - abortedAt}ms`);
  assert.equal(fetches, 4, 'exactly one fresh round after the grace');
});

test('fallbacks and retries take the limiter priority lane', async () => {
  const fallback = recordingPlayer(visionosRefusedOthersOk);
  await makeService(fallback.fetchPlayer).getStreams('ABCDEFGHIJK');
  assert.deepEqual(
    Object.fromEntries(fallback.calls.map((c) => [c.name, c.priorityLane])),
    { VISIONOS: false, ANDROID_VR: false, ANDROID: true, IOS: true },
    'main routes normal lane, ANDROID and IOS fallbacks priority lane'
  );

  const retry = recordingPlayer(async (id, name, session) => {
    if (session?.visitorId === 'v1') return refused();
    return okData(name);
  });
  await makeService(retry.fetchPlayer).getStreams('ABCDEFGHIJK');
  const retryCalls = retry.calls.filter((c) => c.session?.visitorId === 'v2');
  assert.ok(
    retryCalls.length > 0 && retryCalls.every((c) => c.priorityLane === true),
    `retry attempts are priority-lane: ${JSON.stringify(retry.calls)}`
  );

  const producer = recordingPlayer(async (id, name) => {
    if (name === 'IOS_PRODUCER') return okData(name);
    return refused();
  });
  await makeService(producer.fetchPlayer).getStreams('ABCDEFGHIJK');
  assert.equal(
    producer.calls.find((c) => c.name === 'IOS_PRODUCER').priorityLane,
    true
  );
});

test('session replacement with the same visitor id still retries (generation identity)', async () => {
  const { refreshes, session } = countedSession(() => 'v1'); // same visitor id, new generation
  const svc = makeService(
    async (id, name, session) => {
      if (session?.generation !== 2) return refused();
      return okData(name);
    },
    { session }
  );
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137, 'retry ran on the replacement session');
  assert.deepEqual(
    refreshes,
    { foreground: 1, background: 0 },
    'the session really changed despite the same visitor id'
  );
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
    async (id, name, session) => {
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS') {
          aVisionos++;
          if (session?.visitorId !== 'v2') {
            return refused();
          }
          return okData(name); // the retry would rescue A, if it ran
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
  await realSleep(30); // A is sleeping in its backoff, non-exempt, no window yet
  const roundB = svc.getStreams('LMNOPQRSTUV'); // both main routes refuse: arms the window
  roundB.catch(() => {});
  await rejectsCode(roundA, 403);
  assert.equal(aVisionos, 1, 'no retry fetch was spent after the window armed');
  await rejectsCode(roundB, 403);
});

test('a standing cooldown stops a non-exempt retry before its backoff sleep', async () => {
  // The sessionless first round arms the window without
  // sleeping out the backoff. A later round inside it must
  // break before sleeping: with a five-second backoff, it
  // answers at once and spends no replacement.
  const { refreshes, session: counted } = countedSession(() => null);
  let sessionless = true;
  const session = {
    get: async () => (sessionless ? null : counted.get()),
    refresh: (old, options) => counted.refresh(old, options),
  };
  const svc = makeService(async () => refused(), {
    session,
    refusalCooldownMs: 60_000,
    retryDelaysMs: [5_000],
  });
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const refreshesAfterArm = refreshes.foreground;
  sessionless = false;
  const started = Date.now();
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  assert.ok(
    Date.now() - started < 2_500,
    `the blocked round did not sleep out its backoff: ${Date.now() - started}ms`
  );
  assert.equal(refreshes.foreground, refreshesAfterArm, 'no session replacement was spent');
});

test('a cooldown armed during session replacement stops the retry fetch', async () => {
  // Round A refuses on VISIONOS alone (ANDROID_VR 404s), so
  // it arms no provisional window and waits in its session
  // replacement, non-exempt. Round B arms the window while
  // that replacement is held. When the replacement lands,
  // A must break before spending the retry fetch on the
  // fresh session, which would have rescued it.
  const { promise: gate, resolve: releaseGate } = Promise.withResolvers();
  let foregroundRefreshes = 0;
  let current = sessionOf('v1');
  const session = {
    get: async () => current,
    refresh: async (old, options) => {
      if (options?.background) return old;
      foregroundRefreshes++;
      if (foregroundRefreshes === 1) {
        await gate;
        current = sessionOf('v2');
        return current;
      }
      return old; // round B's replacement lands nowhere
    },
  };
  let aVisionos = 0;
  const svc = makeService(
    async (id, name, session) => {
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS') {
          aVisionos++;
          return session?.visitorId === 'v2' ? okData(name) : refused();
        }
        if (name === 'ANDROID_VR') return gone();
      }
      return refused();
    },
    { session, refusalCooldownMs: 60_000, retryDelaysMs: [0] }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await waitFor(() => foregroundRefreshes === 1, 'round A to wait in its replacement');
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  releaseGate();
  await rejectsCode(roundA, 403);
  assert.equal(aVisionos, 1, 'no retry fetch was spent after the window armed');
});

test('a cache-only success does not clear the refusal cooldown', async () => {
  const { svc, state } = makeCooldownFreshnessService();
  await svc.getStreams('ABCDEFGHIJK'); // seed the ANDROID copy
  await realSleep(250); // failure records lapse; the ANDROID copy lives on
  state.mode = 'refuse';
  const androidFetchesBefore = state.androidFetches;
  // Both main routes refuse fresh (provisional cooldown, this round
  // exempt), the retry finds no better session, IOS answers
  // expired, and the payload is the cached ANDROID copy alone:
  // no fresh success anywhere.
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(state.androidFetches, androidFetchesBefore, 'ANDROID answered from cache');
  // The window stands: a probe round spends no session-replacement
  // retry inside it.
  const refreshesBefore = state.foregroundRefreshes;
  await rejectsCode(() => svc.getStreams('ZZZZZZZZZZZ'), 403);
  assert.equal(state.foregroundRefreshes, refreshesBefore, 'cooldown still suppresses retries');
});

test('an exempt round\'s own fresh success clears the cooldown', async () => {
  const { svc, state } = makeCooldownFreshnessService({ refreshTo: 'v2' });
  await svc.getStreams('ABCDEFGHIJK');
  await realSleep(250); // failure records lapse; the ANDROID copy lives on
  state.mode = 'refuse';
  // Main routes refuse on v1, the session-replacement retry succeeds
  // fresh on v2: the exempt round itself proves recovery.
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(result.cached, false);
  const refreshesBefore = state.foregroundRefreshes;
  await rejectsCode(() => svc.getStreams('ZZZZZZZZZZZ'), 403);
  assert.ok(state.foregroundRefreshes > refreshesBefore, 'cooldown cleared: the probe retries again');
});

test('main routes refusing through retries beside fresh ANDROID and IOS successes keep the cooldown', async () => {
  // Both main routes refuse fresh, the exempt round retries
  // them on replaced sessions and they refuse again, and
  // ANDROID (the usual fallback) and IOS (HLS still missing
  // beside it) answer fresh: the final tally is still
  // refusal-dominated (two fresh refusals), so those
  // successes neither clear the provisional window nor
  // record a last success. The next videos spend no retry
  // loop at all — four player fetches and no foreground
  // replacement each — instead of re-arming and clearing
  // every round.
  const fetchesById = new Map();
  const { refreshes, session } = countedSession();
  const svc = makeService(
    async (id, name) => {
      fetchesById.set(id, (fetchesById.get(id) ?? 0) + 1);
      if (name === 'ANDROID' || name === 'IOS') return okData(name);
      return refused();
    },
    { session, refusalCooldownMs: 60_000 }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(first.payload.streams.video[0].itag, 300, 'ANDROID answers the first video');
  assert.equal(fetchesById.get('ABCDEFGHIJK'), 8, 'main routes, two retry rounds, ANDROID, IOS');
  assert.equal(refreshes.foreground, 2);
  assert.equal(refreshes.background, 1);
  for (const id of ['LMNOPQRSTUV', 'MNOPQRSTUVW']) {
    const result = await svc.getStreams(id);
    assert.equal(result.payload.streams.video[0].itag, 300, 'ANDROID still answers');
    assert.equal(fetchesById.get(id), 4, 'main routes, ANDROID and IOS only: no retry loop');
  }
  assert.equal(refreshes.foreground, 2, 'no further foreground replacement inside the window');
  assert.equal(refreshes.background, 3, 'one background replacement per round');
});

test('a refusal-dominated round that disconnects still arms the cooldown', async () => {
  // VISIONOS, ANDROID and IOS refuse fresh beside an
  // ANDROID_VR video-only success, and the round disconnects
  // while the producer is in flight.
  // The tally runs however the round ends, so the next round's
  // retry loop is suppressed by the window.
  const { refreshes, session } = countedSession();
  const { promise: producerGate, resolve: producerStarted } = Promise.withResolvers();
  const svc = makeService(
    async (id, name, session, options) => {
      if (id === 'ABCDEFGHIJK') {
        if (name === 'ANDROID_VR') return videoOnlyData(name);
        if (name === 'IOS_PRODUCER') {
          producerStarted();
          // Held until disconnect, then rejects as the real
          // player fetch does on abort.
          await hangOnAbort(options.signal);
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
  const before = refreshes.foreground;
  await rejectsCode(svc.getStreams('ZZZZZZZZZZZ'), 403);
  assert.equal(refreshes.foreground, before, 'cooldown from the disconnected round suppresses retries');
});

test('a fresh full-format success in a round that then aborts clears the cooldown', async () => {
  // Arm the window, then disconnect a round whose VISIONOS
  // fetch already succeeded fresh while ANDROID_VR hangs: the
  // clearing judgment runs on the abort path too. An expired
  // success in the same shape clears nothing.
  const run = async (expiresInSeconds) => {
    let visionosDone = false;
    const { refreshes, session } = countedThrottledBackgroundSession();
    const svc = makeService(
      async (id, name, session, options) => {
        if (id === 'ABCDEFGHIJK') return refused(); // arms the cooldown
        if (id === 'LMNOPQRSTUV') {
          if (name === 'VISIONOS') {
            visionosDone = true;
            return okData(name, expiresInSeconds);
          }
          await hangOnAbort(options.signal);
        }
        // The probe video refuses on every session (the arming
        // round already minted v2, so no visitor id can mark
        // the probe's own replacement): whether its retry
        // loop runs is judged by foreground replacements.
        return refused();
      },
      { session, refusalCooldownMs: 60_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
    );
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
    const controller = new AbortController();
    const round = svc.getStreams('LMNOPQRSTUV', { signal: controller.signal });
    round.catch(() => {});
    await waitFor(() => visionosDone, 'the fresh VISIONOS success to land');
    if (expiresInSeconds === '1') await realSleep(1_100); // let that success expire
    controller.abort();
    await assert.rejects(round, { name: 'AbortError' });
    const beforeProbe = refreshes.foreground;
    await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 403);
    return refreshes.foreground - beforeProbe;
  };
  assert.ok((await run('3600')) > 0, 'cooldown cleared: the probe retry ran');
  assert.equal(await run('1'), 0, 'an expired success does not clear the cooldown');
});

test('a provisional window clears when the final tally is not refusal-dominated', async () => {
  // Both main routes refuse fresh (provisional window), the
  // retry turns one into an age restriction: the final tally
  // has one refusal, so the window the round started is
  // cleared and the next video's refusals retry again.
  const { refreshes, session } = countedSession();
  let visionosCalls = 0;
  const svc = makeService(
    async (id, name) => {
      if (id === 'ABCDEFGHIJK' && name === 'VISIONOS' && ++visionosCalls > 1) {
        return refused('Sign in to confirm your age');
      }
      return refused();
    },
    { session, refusalCooldownMs: 60_000 }
  );
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const refreshesBefore = refreshes.foreground;
  await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
  assert.ok(
    refreshes.foreground > refreshesBefore,
    'provisional window cleared: the next round retries again'
  );
});

test('a round ending while another holds the exemption slot does not delete it', async () => {
  // Round A provisionally arms the window and sits in its
  // retry backoff, exempt. A fresh success clears the window,
  // round B provisionally arms a new one and takes the single
  // exemption slot, and A then ends: A's round-end processing
  // must not delete B's exemption, so B's retry still runs
  // inside its window and rescues it. A itself, no longer
  // exempt in B's window, spends no retry.
  const counts = new Map();
  const { refreshes, session } = countedThrottledBackgroundSession();
  const svc = makeService(
    async (id, name, session) => {
      const key = `${id}:${name}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (id === 'LMNOPQRSTUV') return okData(name); // the clearing success
      if (id === 'MNOPQRSTUVW' && session?.visitorId === 'v2') return okData(name);
      return refused();
    },
    { session, refusalCooldownMs: 60_000, retryDelaysMs: [1500, 1500], failureCacheMs: 0 }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await waitFor(
    () => counts.get('ABCDEFGHIJK:VISIONOS') === 1 && counts.get('ABCDEFGHIJK:ANDROID_VR') === 1,
    'round A main routes to refuse and arm provisionally'
  );
  await realSleep(200); // A is in its backoff, exempt in its own window
  await svc.getStreams('LMNOPQRSTUV'); // fresh success: window cleared
  const roundB = svc.getStreams('MNOPQRSTUVW'); // both main routes refuse: B arms, takes the slot
  roundB.catch(() => {});
  await rejectsCode(roundA, 403);
  assert.equal(counts.get('ABCDEFGHIJK:VISIONOS'), 1, 'A spent no retry in B\'s window');
  const { payload } = await roundB;
  assert.equal(payload.streams.video[0].itag, 137, 'B\'s exempt retry ran and rescued it');
  assert.equal(counts.get('MNOPQRSTUVW:VISIONOS'), 2, 'B fetched its main routes twice: attempt and retry');
  assert.equal(refreshes.foreground, 1, 'only B replaced the session in the foreground');
});

test('the last-success check is by sequence alone, not the wall clock', async () => {
  // A success is recorded with the clock an hour ahead; the
  // refusal round that follows starts, by the wall clock,
  // before that success. No success is recorded during the
  // refusal round, so it arms the cooldown all the same and
  // the probe round inside the window spends no retry.
  const { refreshes, session } = countedThrottledBackgroundSession();
  const svc = makeService(
    async (id, name, session) => {
      if (id === 'LMNOPQRSTUV') return okData(name); // the recorded success
      // Every other video refuses on every session (the arming
      // round already minted v2): the probe's retry loop, or
      // its absence, is judged by foreground replacements.
      return refused();
    },
    { session, refusalCooldownMs: 60_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
  );
  await withDateOffset(3_600_000, () => svc.getStreams('LMNOPQRSTUV'));
  await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403);
  const afterArm = refreshes.foreground;
  assert.ok(afterArm > 0, 'the arming round itself retried, exempt');
  await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 403);
  assert.equal(refreshes.foreground, afterArm, 'the window armed despite the clock: no probe retry');
});

test('a producer refusal does not tally toward the cooldown', async () => {
  // One full-format refusal (VISIONOS) beside fresh
  // full-format successes and a producer refusal: the
  // producer is not cooldown evidence either way, so the
  // tally is one, the success records, and no window arms.
  // The probe round's retry loop therefore still runs.
  const { refreshes, session } = countedThrottledBackgroundSession();
  const svc = makeService(
    async (id, name, session) => {
      if (id === 'ABCDEFGHIJK') {
        if (name === 'VISIONOS' || name === 'IOS_PRODUCER') return refused();
        // Video-only full-format answers (ANDROID_VR, then
        // ANDROID and IOS as the fallbacks): the merged set
        // still misses audio, so the producer runs.
        return videoOnlyData(name);
      }
      if (session?.visitorId === 'v2') return okData(name);
      return refused();
    },
    { session, refusalCooldownMs: 60_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
  );
  const first = await svc.getStreams('ABCDEFGHIJK');
  assert.ok(first.payload.streams.video.length > 0, 'full-format video-only set answers');
  const { payload } = await svc.getStreams('LMNOPQRSTUV');
  assert.equal(payload.streams.video[0].itag, 137, 'no cooldown: the probe retry ran');
  assert.ok(refreshes.foreground > 0, 'the probe spent its session replacement');
});

test('cooldown evidence: ANDROID and IOS successes clear, a producer success does not', async () => {
  // Each case arms the window on an all-refusing video, then
  // answers a second video with exactly one fresh success and
  // a tally below refusal-dominated, so whether the probe
  // video's retry loop runs judges that success alone. The
  // fetches of the answering round are pinned, so no other
  // fresh full-format success can sneak in beside the named
  // one: ANDROID answers beside 404s (IOS then 404s too);
  // IOS answers beside 404s and a cached ANDROID copy seeded
  // before the window armed (the copy is what makes IOS a
  // candidate at all, and it is not fetched again); the
  // producer answers beside main-route 404s and one ANDROID
  // refusal, IOS never becoming a candidate.
  const cases = [
    {
      label: 'ANDROID',
      clears: true,
      itag: 300,
      fetches: ['VISIONOS', 'ANDROID_VR', 'ANDROID', 'IOS'],
      answer: (name) => (name === 'ANDROID' ? okData(name) : gone()),
    },
    {
      label: 'IOS',
      clears: true,
      itag: 300, // the cached ANDROID copy merges ahead of IOS
      fetches: ['VISIONOS', 'ANDROID_VR', 'IOS'],
      seed: (name) => (name === 'ANDROID' ? okData(name) : gone()),
      answer: (name) => (name === 'IOS' ? okData(name) : gone()),
    },
    {
      label: 'IOS_PRODUCER',
      clears: false,
      itag: 299,
      fetches: ['VISIONOS', 'ANDROID_VR', 'ANDROID', 'IOS_PRODUCER'],
      answer: (name) => {
        if (name === 'IOS_PRODUCER') return okData(name);
        if (name === 'ANDROID') return refused();
        return gone();
      },
    },
  ];
  for (const { label, clears, itag, fetches, seed, answer } of cases) {
    const { refreshes, session } = countedSession();
    let phase = seed ? 'seed' : 'answer';
    const { svc, called } = recordingService(
      async (id, name) => {
        if (id !== 'LMNOPQRSTUV') return refused(); // the arming and probe videos
        return phase === 'seed' ? seed(name) : answer(name);
      },
      { session, refusalCooldownMs: 60_000, failureCacheMs: 150, longFailureCacheMs: 150 }
    );
    if (seed) {
      await svc.getStreams('LMNOPQRSTUV'); // cache the ANDROID copy
      await realSleep(250); // failure records lapse; the copy lives on
      phase = 'answer';
    }
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 403); // arms the window
    called.length = 0;
    const { payload } = await svc.getStreams('LMNOPQRSTUV');
    assert.deepEqual(called, fetches, `${label}: the answering round's fetches`);
    assert.equal(payload.streams.video[0].itag, itag, `${label}: the answering source`);
    const beforeProbe = refreshes.foreground;
    await rejectsCode(() => svc.getStreams('MNOPQRSTUVW'), 403);
    assert.equal(
      refreshes.foreground > beforeProbe,
      clears,
      `${label} success ${clears ? 'clears' : 'does not clear'} the cooldown`
    );
  }
});

test('cooldown tally: HTTP-level refusals count, plain 502 failures do not', async () => {
  // The tally is judged by a probe video whose LOGIN_REQUIRED
  // retry loop runs only while no cooldown stands.
  const cases = [
    ['HTTP 429', () => { throw httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 }); }, true],
    ['plain 502', () => { throw httpError(502, 'boom'); }, false],
  ];
  for (const [label, fail, arms] of cases) {
    const { refreshes, session } = countedSession();
    const svc = makeService(
      async (id) => (id === 'ABCDEFGHIJK' ? fail() : refused()),
      { session, refusalCooldownMs: 60_000, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
    );
    await rejectsCode(() => svc.getStreams('ABCDEFGHIJK'), 502);
    const before = refreshes.foreground;
    await rejectsCode(() => svc.getStreams('LMNOPQRSTUV'), 403);
    assert.equal(refreshes.foreground > before, !arms, `${label}: cooldown ${arms ? 'armed' : 'not armed'}`);
  }
});

test('a landed background replacement does not clear a 429 failure entry', async () => {
  // Rate limiting is not session-specific evidence: the 429
  // failure window runs in full even after the background
  // replacement lands, so the next round replays the failure
  // instead of re-fetching inside the window.
  const { refreshes, session } = countedSession();
  let visionosFetches = 0;
  const svc = makeService(
    async (id, name) => {
      if (name === 'VISIONOS') {
        visionosFetches++;
        throw httpError(502, 'upstream HTTP 429', { upstreamStatusCode: 429 });
      }
      return okData(name);
    },
    { session, failureCacheMs: 10_000, longFailureCacheMs: 10_000 }
  );
  await svc.getStreams('ABCDEFGHIJK');
  await flush();
  assert.equal(refreshes.background, 1, 'background replacement landed');
  await svc.getStreams('ABCDEFGHIJK');
  assert.equal(visionosFetches, 1, '429 entry survived the landing: no re-fetch');
});
