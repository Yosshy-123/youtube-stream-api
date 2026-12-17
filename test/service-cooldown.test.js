'use strict';
// Service tests: refusal cooldown, Retry-After floors, tombstones
// and failure-cache bounds.

const test = require('node:test');
const assert = require('node:assert/strict');

const { httpError } = require('../src/errors');
const { sleep, waitFor } = require('../test-helpers/common');
const {
  okData,
  okBothData,
  sessionOf,
  makeService,
  makeCooldownFreshnessService,
} = require('../test-helpers/service');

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
    { failureCacheMs: 400, goneCacheMs: 400 }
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
    { session, refusalCooldownMs: 100, failureCacheMs: 10_000, goneCacheMs: 10_000 }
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
    { session, refusalCooldownMs: 10_000, failureCacheMs: 10_000, goneCacheMs: 10_000 }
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
    { session, refusalCooldownMs: 10_000, failureCacheMs: 10_000, goneCacheMs: 10_000 }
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
  // 1000 more stored partial bodies push the first video's
  // generation record out of the capped map. Reading each
  // token is the store-time issuance app.js performs.
  let last = null;
  for (let i = 1; i <= 1_000; i++) {
    last = await svc.getStreams(idOf(i));
    void last.partialToken;
  }
  assert.equal(
    svc.isPartialCacheCurrent(first.partialToken),
    false,
    'evicted generation does not match again'
  );
  assert.equal(svc.isPartialCacheCurrent(last.partialToken), true, 'newest token still current');
});

test('an unstored partial body issues no token and evicts no generation record', async () => {
  const session = {
    get: async () => sessionOf('v1'),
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
  // Fill the generation map to its cap with stored bodies.
  const first = await svc.getStreams(idOf(0));
  void first.partialToken;
  let second = null;
  for (let i = 1; i < 1_000; i++) {
    const result = await svc.getStreams(idOf(i));
    void result.partialToken;
    if (i === 1) second = result;
  }
  // A partial payload whose token is never read (its body is
  // never stored) creates no record and evicts nothing.
  const unstored = await svc.getStreams(idOf(1_000));
  assert.equal(unstored.complete, false);
  assert.equal(
    svc.isPartialCacheCurrent(first.partialToken),
    true,
    'unstored body evicted no generation record'
  );
  // Reading the token is the issuance: only now does the new
  // record push the oldest untouched record out. (The currency
  // check above touched the first record, so the second is
  // the one evicted.)
  void unstored.partialToken;
  assert.equal(svc.isPartialCacheCurrent(unstored.partialToken), true);
  assert.equal(
    svc.isPartialCacheCurrent(second.partialToken),
    false,
    'issuance at store time evicts the oldest record'
  );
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
    'neither IOS nor the IOS_PRODUCER is fetched after the retry session fails'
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
        // it while ANDROID_VR's copy and the VISIONOS failure record are
        // still live.
        return okBothData(name, 1);
      }
      return okBothData(name);
    },
    { session }
  );
  const seed = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(seed.complete, true, 'seed round completes via IOS + ANDROID_VR');
  sessionDown = true;
  // Two seconds on, the IOS source cache has lapsed; ANDROID_VR's cache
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
  assert.ok(partial.payload.streams.video.length > 0, 'ANDROID_VR still answers');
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

test('another round fresh success during an exempt cache-only round clears the cooldown', async () => {
  const { svc, state } = makeCooldownFreshnessService({ retryDelaysMs: [250, 250] });
  await svc.getStreams('ABCDEFGHIJK');
  await sleep(250); // failure records lapse; IOS copy lives on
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
  // A round whose VISIONOS failure window lapses while ANDROID_VR is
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
    { failureCacheMs: 50, goneCacheMs: 60_000, retryDelaysMs: [] }
  );
  const target = svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => vrEntered, 'target ANDROID_VR fetch to be in flight');
  // 500 gone videos fill the 1000-entry failure cache with live
  // 60s entries, evicting the target's 50ms failure entry.
  const idOf = (i) => String(i).padStart(11, '0');
  for (let i = 0; i < 500; i++) {
    await assert.rejects(svc.getStreams(idOf(i)), (e) => e.code === 404);
  }
  await sleep(80); // the target failure window has lapsed
  releaseVr();
  const result = await target; // IOS + ANDROID_VR answer; VISIONOS failure re-recorded, already expired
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
