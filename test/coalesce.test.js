'use strict';
// Coalescer tests: the disconnect tombstone a started round
// leaves behind, and its cleanup once the grace has elapsed
// and the round has settled; and the shared async waits'
// listener cleanup on settle.

const test = require('node:test');
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { createCoalescer } = require('../src/coalesce');
const { raceAbort, sleep } = require('../src/async');
const { flush, raceTimeout, withDateOffset, hangOnAbort, trackLiveTimers } = require('../test-helpers/common');

// Start 1,001 rounds (one past the tombstone cap) and
// disconnect every subscriber at once, settling all rounds.
const disconnectWave = async (getCoalesced, prefix) => {
  const controllers = [];
  const rounds = [];
  for (let i = 0; i <= 1_000; i++) {
    const controller = new AbortController();
    controllers.push(controller);
    const round = getCoalesced(`${prefix}-${i}`, { signal: controller.signal });
    round.catch(() => {});
    rounds.push(round);
  }
  for (const controller of controllers) controller.abort();
  await Promise.allSettled(rounds);
};

// Start the hanging first round, disconnect its
// subscriber, and let settlement run: the tombstone
// stands, with its cleanup timer armed where one arms.
// A later round from a subscriber that never disconnects.
const freshRound = (getCoalesced, id = 'ABCDEFGHIJK') =>
  getCoalesced(id, { signal: new AbortController().signal });

const assertNoAbortListener = (signal, message) =>
  assert.equal(getEventListeners(signal, 'abort').length, 0, message);

async function disconnectFirstRound(getCoalesced) {
  const first = new AbortController();
  const firstRound = getCoalesced('ABCDEFGHIJK', { signal: first.signal });
  firstRound.catch(() => {});
  first.abort();
  await assert.rejects(firstRound, { name: 'AbortError' });
  await flush();
}

// A coalescer whose first fetch hangs until its subscriber
// disconnects and whose later fetches answer at once.
function hangingFirstRound() {
  let fetches = 0;
  const getCoalesced = createCoalescer((id, signal) => {
    fetches++;
    if (fetches > 1) return Promise.resolve('fresh');
    return hangOnAbort(signal);
  });
  return { getCoalesced, fetches: () => fetches };
}

// Mock the timer clock and the internal clock
// (src/clock.js, reading performance.now) together and
// tick them as one: ticking is time passing, exactly as
// the cleanup timer and a waiting round read it. The
// internal clock is frozen between ticks, so no real
// wait can stretch past the grace. Restored with the
// test, as the mocked timers are.
const mockTime = (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const realPerformanceNow = performance.now;
  const start = performance.now();
  let offset = 0;
  performance.now = () => start + offset;
  t.after(() => { performance.now = realPerformanceNow; });
  return (ms) => {
    offset += ms;
    t.mock.timers.tick(ms);
  };
};

test('tombstone cleanup drops it once the grace elapses, waiting round or not', async (t) => {
  // The tombstone grace is a fixed 1s with no injection
  // point, so time is mocked and ticked as one
  // (mockTime above).
  const tick = mockTime(t);
  // A round waiting out the tombstone fetches once the
  // grace elapses: the cleanup dropping the tombstone
  // neither delays it nor lets it fetch early.
  {
    const { getCoalesced, fetches } = hangingFirstRound();
    await disconnectFirstRound(getCoalesced);
    assert.equal(fetches(), 1, 'first round started');
    const secondRound = freshRound(getCoalesced);
    await flush();
    assert.equal(fetches(), 1, 'waiting round starts no fetch inside the grace');
    tick(999);
    await flush();
    assert.equal(fetches(), 1, 'waiting round still waits 1ms before the grace ends');
    tick(1);
    assert.equal(await raceTimeout(secondRound, 10_000, 'still-pending'), 'fresh');
    assert.equal(fetches(), 2, 'exactly one fetch after the grace');
  }

  // A waiting round that abandons after the grace has
  // elapsed leaves nothing for the next round to wait
  // out: it fetches at once, with no further time passing.
  {
    const { getCoalesced, fetches } = hangingFirstRound();
    await disconnectFirstRound(getCoalesced);
    const second = new AbortController();
    const secondRound = getCoalesced('ABCDEFGHIJK', { signal: second.signal });
    secondRound.catch(() => {});
    await flush();
    assert.equal(fetches(), 1, 'waiting round starts no fetch inside the grace');
    // The grace elapses and the cleanup fires; the waiting
    // round disconnects before its fetch can start.
    tick(1_000);
    second.abort();
    await assert.rejects(secondRound, { name: 'AbortError' });
    assert.equal(fetches(), 1, 'abandoned waiting round starts no fetch');
    const thirdRound = freshRound(getCoalesced);
    assert.equal(await raceTimeout(thirdRound, 10_000, 'still-pending'), 'fresh');
    assert.equal(fetches(), 2, 'next round fetches at once past the grace');
  }

  // With no round waiting, only the cleanup timer drops
  // the tombstone: once the grace elapses the next round
  // fetches synchronously, not after a turn spent waiting
  // out a tombstone that is still standing.
  {
    const { getCoalesced, fetches } = hangingFirstRound();
    await disconnectFirstRound(getCoalesced);
    tick(1_000);
    const secondRound = freshRound(getCoalesced);
    assert.equal(fetches(), 2, 'cleanup dropped it, fetch starts at once');
    assert.equal(await raceTimeout(secondRound, 10_000, 'still-pending'), 'fresh');
  }
});

test('tombstone cleanup drops it when settlement lands after the grace', async (t) => {
  const tick = mockTime(t);
  // The first round ignores its abort and settles only
  // after the grace has elapsed, so no cleanup timer is
  // armed inside the grace: settlement itself drops the
  // tombstone, and the next round fetches at once.
  let fetches = 0;
  const firstGate = Promise.withResolvers();
  const getCoalesced = createCoalescer(() => {
    fetches++;
    return fetches > 1 ? Promise.resolve('fresh') : firstGate.promise;
  });
  const first = new AbortController();
  const firstRound = getCoalesced('ABCDEFGHIJK', { signal: first.signal });
  firstRound.catch(() => {});
  first.abort();
  await assert.rejects(firstRound, { name: 'AbortError' });
  tick(1_000);
  firstGate.resolve('late');
  await flush();
  const secondRound = freshRound(getCoalesced);
  // Settlement landed exactly at the grace end, so cleanup
  // was immediate: the fetch starts synchronously, not after
  // a zero-millisecond cleanup timer leaves the tombstone
  // standing for one more turn.
  assert.equal(fetches, 2, 'tombstone dropped at settlement, fetch starts at once');
  assert.equal(await raceTimeout(secondRound, 10_000, 'still-pending'), 'fresh');
});

test('a predecessor settling late does not delete the waiting successor entry', async (t) => {
  // The first round ignores its abort and settles while
  // the successor is still waiting out the tombstone.
  // Settlement must not delete the successor's inflight
  // entry: a third caller joins the successor, so exactly
  // one fetch follows the grace, not two in parallel.
  const tick = mockTime(t);
  let fetches = 0;
  const firstGate = Promise.withResolvers();
  const getCoalesced = createCoalescer(() => {
    fetches++;
    return fetches > 1 ? Promise.resolve('fresh') : firstGate.promise;
  });
  const first = new AbortController();
  const firstRound = getCoalesced('ABCDEFGHIJK', { signal: first.signal });
  firstRound.catch(() => {});
  await flush();
  first.abort();
  await assert.rejects(firstRound, { name: 'AbortError' });
  const secondRound = freshRound(getCoalesced);
  await flush();
  assert.equal(fetches, 1, 'successor waits out the tombstone');
  firstGate.resolve('late');
  await flush();
  const thirdRound = freshRound(getCoalesced);
  await flush();
  assert.equal(fetches, 1, 'third caller joins the successor, no parallel round');
  tick(1_000);
  assert.equal(await raceTimeout(secondRound, 10_000, 'still-pending'), 'fresh');
  assert.equal(await raceTimeout(thirdRound, 10_000, 'still-pending'), 'fresh');
  assert.equal(fetches, 2, 'exactly one fetch after the grace');
});

test('tombstone cap evicts the oldest tombstone, the newest still waits', async (t) => {
  // The cap is 1,000 tombstones (src/coalesce.js): 1,001
  // started rounds hanging until their subscriber
  // disconnects leave 1,001 tombstones, so the oldest is
  // evicted and its next round fetches at once, inside
  // the grace, while the newest tombstone still makes
  // its next round wait. The timer clock is mocked and
  // never ticked, so no grace elapses during the test:
  // a round that waits on a tombstone cannot settle.
  const tick = mockTime(t);
  const fetches = new Map();
  const getCoalesced = createCoalescer((id, signal) => {
    const count = (fetches.get(id) ?? 0) + 1;
    fetches.set(id, count);
    if (count > 1) return Promise.resolve('fresh');
    return hangOnAbort(signal);
  });
  await disconnectWave(getCoalesced, 'id');
  assert.equal(
    await raceTimeout(
      freshRound(getCoalesced, 'id-0'),
      5_000,
      null
    ),
    'fresh',
    'the evicted oldest tombstone lets its round fetch at once'
  );
  assert.equal(fetches.get('id-0'), 2);
  // Exactly at the cap the second-oldest tombstone stands:
  // 1,001 inserted, one evicted, 1,000 remain.
  for (const [id, message] of [
    ['id-1', 'the second-oldest tombstone still waits out its grace'],
    ['id-1000', 'the newest tombstone still waits out its grace'],
  ]) {
    const controller = new AbortController();
    const round = getCoalesced(id, { signal: controller.signal });
    round.catch(() => {});
    await flush();
    assert.equal(fetches.get(id), 1, message);
    controller.abort();
    await assert.rejects(round, { name: 'AbortError' });
  }
});

test('tombstone cleanup timers stay within the cap past it', async (t) => {
  // The cap is 1,000 tombstones (src/coalesce.js), and the
  // cleanup timers are held to it too: a tombstone evicted
  // before its round settles arms no timer, and one evicted
  // after arming has its timer cancelled, so disconnect
  // waves past the cap cannot accumulate timers holding
  // evicted tombstones for the rest of the grace. The timer
  // clock is mocked and not ticked until the end, so no
  // grace elapses between the waves. Every setTimeout in
  // the waves is a cleanup timer -- the rounds hang until
  // their subscriber disconnects and no round waits out a
  // tombstone, so nothing sleeps -- and trackLiveTimers
  // counts the live ones.
  const tick = mockTime(t);
  const { liveTimers, restore } = trackLiveTimers();
  try {
    const getCoalesced = createCoalescer((id, signal) => hangOnAbort(signal));
    // 1,001 started rounds disconnecting at once leave
    // 1,001 tombstones; the flush lets every round's
    // settlement run, which is when cleanup timers arm.
    const wave = async (prefix) => {
      await disconnectWave(getCoalesced, prefix);
      await flush();
    };
    // The oldest tombstone is evicted synchronously, before
    // its round settles: it arms no timer, and exactly the
    // 1,000 standing tombstones hold one each.
    await wave('first');
    assert.equal(liveTimers.size, 1_000, 'evicted before settlement arms no cleanup timer');
    // The second wave evicts the first wave's tombstones
    // after their timers armed: eviction cancels those, so
    // the count stays at the cap instead of doubling.
    await wave('second');
    assert.equal(liveTimers.size, 1_000, 'eviction cancels the armed cleanup timer');
    tick(1_000);
    assert.equal(liveTimers.size, 0, 'standing cleanup timers fire at the grace end');
  } finally {
    restore();
  }
});

test('a waiting round deletes the tombstone and cancels its cleanup timer', async (t) => {
  // The waiting round arrives after the cleanup timer
  // armed, so its own grace sleep -- stated from the
  // later arrival -- comes due before the cleanup timer
  // in mocked time, and the round itself deletes the
  // tombstone: the cleanup timer must be cancelled there,
  // not left live holding the deleted tombstone for the
  // rest of the grace. Only setTimeout is mocked; the
  // arrival runs under a 500ms clock offset, so the
  // internal clock alone separates the two due times
  // and no real wait can stretch past the grace.
  // Wrapping the mocked setTimeout/clearTimeout counts
  // the live timers, as in the cap test above.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { liveTimers, restore } = trackLiveTimers();
  try {
    const { getCoalesced, fetches } = hangingFirstRound();
    await disconnectFirstRound(getCoalesced); // settlement arms the cleanup timer
    assert.equal(liveTimers.size, 1, 'the cleanup timer is armed');
    await withDateOffset(500, async () => {
      const secondRound = freshRound(getCoalesced);
      assert.equal(liveTimers.size, 2, 'the waiting round\'s grace sleep is armed beside it');
      // The sleep (about 500ms of mocked time) fires; the
      // cleanup timer (about 1,000ms) does not.
      t.mock.timers.tick(750);
      assert.equal(await raceTimeout(secondRound, 10_000, 'still-pending'), 'fresh');
      assert.equal(fetches(), 2, 'the waiting round fetched after the grace');
      assert.equal(liveTimers.size, 0, 'deleting the tombstone cancelled its cleanup timer');
    });
  } finally {
    restore();
  }
});

test('the tombstone cleanup timer is unref\'d', async () => {
  // Cleanup is background maintenance: it must not keep
  // the process alive for a tombstone nobody waits on
  // (coalesce.js). Judged on the real timer handle --
  // a mocked handle's hasRef does not follow unref --
  // tracked as in the cap test above, without mocking
  // the clock: settlement arms the one cleanup timer.
  const { liveTimers, restore } = trackLiveTimers();
  try {
    const { getCoalesced } = hangingFirstRound();
    await disconnectFirstRound(getCoalesced);
    assert.equal(liveTimers.size, 1, 'the cleanup timer is armed');
    assert.equal(
      [...liveTimers][0].hasRef(), false,
      'the cleanup timer does not hold the process'
    );
  } finally {
    restore();
  }
});

test('sleep removes its abort listener when it completes', async () => {
  const controller = new AbortController();
  await sleep(1, controller.signal);
  assertNoAbortListener(controller.signal, 'no abort listener stands after a completed sleep');
});

test('sleep clears its timer when aborted', async () => {
  // Real timers, not mocked: a mocked handle's hasRef()
  // stays true even after unref(), so only a real handle
  // can judge the ref'd contract below.
  const { liveTimers, restore } = trackLiveTimers();
  try {
    const controller = new AbortController();
    const sleeping = sleep(60_000, controller.signal);
    assert.equal(liveTimers.size, 1, 'the sleep timer stands while sleeping');
    assert.equal(
      [...liveTimers][0].hasRef(), true,
      'the sleep timer holds the process until the wait settles'
    );
    controller.abort();
    await assert.rejects(sleeping, { name: 'AbortError' });
    assert.equal(liveTimers.size, 0, 'aborting the sleep cleared its timer');
  } finally {
    restore();
  }
});

test('raceAbort removes its abort listener when the promise settles', async () => {
  const resolved = new AbortController();
  assert.equal(await raceAbort(Promise.resolve('value'), resolved.signal), 'value');
  assertNoAbortListener(resolved.signal, 'no abort listener stands after a resolved raceAbort');
  const rejected = new AbortController();
  await assert.rejects(
    raceAbort(Promise.reject(new Error('settled failure')), rejected.signal),
    /settled failure/
  );
  assertNoAbortListener(rejected.signal, 'no abort listener stands after a rejected raceAbort');
});
