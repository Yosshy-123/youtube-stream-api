'use strict';
// The internal clock (src/clock.js): every internal stamp
// is a duration or an ordering, so a wall-clock jump --
// mocked here by moving Date.now alone, leaving the real
// monotonic clock and timers running -- neither stretches
// nor shortens a window, an age or a wait.

const test = require('node:test');
const assert = require('node:assert/strict');
const { nowMs } = require('../src/clock');
const { createCoalescer } = require('../src/coalesce');
const { createTtlCache } = require('../src/cache');
const { createRefusalCooldown } = require('../src/cooldown');
const { createSessionProvider } = require('../src/session');
const { flush, raceTimeout, realSleep, hangOnAbort } = require('../test-helpers/common');

const DAY_MS = 24 * 3_600_000;

// Run fn with the wall clock shifted by the given span.
// Only Date.now moves: the internal clock and real timers
// keep running, as they do across a real wall-clock jump.
const withWallShift = async (shiftMs, fn) => {
  const realNow = Date.now;
  Date.now = () => realNow() + shiftMs;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
};

test('nowMs does not move with the wall clock', async () => {
  const before = nowMs();
  await withWallShift(-25 * DAY_MS, async () => {
    assert.ok(nowMs() >= before, 'a 25-day rollback does not move it back');
  });
  await withWallShift(25 * DAY_MS, async () => {
    assert.ok(nowMs() - before < 60_000, 'a 25-day forward jump does not move it forward');
  });
});

test('tombstone grace is a duration across wall-clock jumps', async () => {
  // A started round disconnects and leaves its tombstone;
  // the next round waits out the 1s grace and fetches.
  const stage = async () => {
    let fetches = 0;
    const getCoalesced = createCoalescer((id, signal) => {
      fetches++;
      return fetches > 1 ? Promise.resolve('fresh') : hangOnAbort(signal);
    });
    const first = new AbortController();
    const firstRound = getCoalesced('ABCDEFGHIJK', { signal: first.signal });
    firstRound.catch(() => {});
    first.abort();
    await assert.rejects(firstRound, { name: 'AbortError' });
    await flush();
    return { getCoalesced, fetches: () => fetches };
  };
  const nextRound = (getCoalesced) =>
    getCoalesced('ABCDEFGHIJK', { signal: new AbortController().signal });

  // Rollback past the setTimeout 32-bit span: the wait is
  // still the grace, not the rollback span and not an
  // overflowed immediate fire.
  {
    const { getCoalesced, fetches } = await stage();
    await withWallShift(-25 * DAY_MS, async () => {
      const round = nextRound(getCoalesced);
      await flush();
      assert.equal(fetches(), 1, 'the grace still stands after the rollback');
      assert.equal(
        await raceTimeout(round, 2_500, 'still-pending'), 'fresh',
        'the next round fetches once the grace elapses'
      );
      assert.equal(fetches(), 2);
    });
  }

  // Forward jump: the grace is not shortened either.
  {
    const { getCoalesced, fetches } = await stage();
    await withWallShift(25 * DAY_MS, async () => {
      const round = nextRound(getCoalesced);
      await flush();
      assert.equal(fetches(), 1, 'the forward jump does not end the grace');
      assert.equal(
        await raceTimeout(round, 2_500, 'still-pending'), 'fresh',
        'the next round fetches once the grace elapses'
      );
    });
  }
});

test('cache expiry and late-landing order are durations across wall-clock jumps', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 10, maxCharge: 1_000_000 });
  assert.equal(cache.set('k', 'old', { storedAt: nowMs() - 1_000, ttlMs: 60_000 }).stored, true);
  await withWallShift(-3_600_000, async () => {
    // A store after the rollback is the newer store: it
    // replaces, instead of reading as an older late landing
    // against the standing entry.
    assert.equal(cache.set('k', 'new', { storedAt: nowMs(), ttlMs: 60_000 }).stored, true);
    assert.equal(cache.peekEntry('k').value, 'new');
  });

  const short = createTtlCache({ ttlMs: 60_000, maxEntries: 10, maxCharge: 1_000_000 });
  short.set('k', 'v', { storedAt: nowMs(), ttlMs: 30 });
  await withWallShift(3_600_000, async () => {
    assert.equal(short.peekEntry('k')?.value, 'v', 'a forward jump does not expire the entry');
    await realSleep(60);
    assert.equal(short.peekEntry('k'), undefined, 'the entry expires once its duration elapses');
  });
});

test('refusal cooldown window and evidence order ignore wall-clock jumps', async () => {
  const cooldown = createRefusalCooldown(20_000);
  const fetchedBeforeArm = nowMs() - 1_000;
  cooldown.arm(null);
  assert.equal(cooldown.blocks(1), true);
  await withWallShift(-3_600_000, async () => {
    assert.equal(cooldown.blocks(1), true, 'a rollback does not stretch the window into the past');
  });
  await withWallShift(3_600_000, async () => {
    assert.equal(cooldown.blocks(1), true, 'a forward jump does not end the window');
  });
  cooldown.recordSuccess(fetchedBeforeArm);
  assert.equal(cooldown.blocks(1), true, 'a success fetched before the evidence does not clear');
  cooldown.recordSuccess(nowMs());
  assert.equal(cooldown.blocks(1), false, 'a success fetched after the evidence clears');
});

test('session age and failure cooldown are durations across wall-clock jumps', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => (++fetches === 1 ? { visitorId: 'X' } : null),
  });
  const session = await provider.get();
  assert.equal(session.visitorId, 'X');
  await withWallShift(3_600_000, async () => {
    assert.equal((await provider.get()).visitorId, 'X', 'a forward jump does not age the session out');
    await flush();
    assert.equal(fetches, 1, 'no re-fetch inside the age');
  });

  // A failed fill arms the slot failure cooldown; a
  // forward jump does not end it, so a refresh inside it
  // spends no homepage fetch.
  const failed = await provider.refresh(session);
  assert.equal(failed.generation, session.generation, 'the refused session stands');
  assert.equal(fetches, 2, 'the refresh spent its fetch');
  await withWallShift(3_600_000, async () => {
    assert.equal((await provider.refresh(session)).generation, session.generation);
    assert.equal(fetches, 2, 'no fetch inside the failure cooldown');
  });
  await withWallShift(-3_600_000, async () => {
    assert.equal((await provider.refresh(session)).generation, session.generation);
    assert.equal(fetches, 2, 'a rollback does not move the cooldown either');
  });
});
