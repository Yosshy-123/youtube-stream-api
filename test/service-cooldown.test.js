'use strict';
// Service tests: refusal cooldown, tombstones and
// failure-cache bounds.

const test = require('node:test');
const assert = require('node:assert/strict');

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
  let gatedPrimaries = 0;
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
          gatedPrimaries++;
          await gateA;
        }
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
  await waitFor(() => gatedPrimaries === 2, 'round A primaries to be gated in flight');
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
  let gatedPrimaries = 0;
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
          gatedPrimaries++;
          await gateA;
        }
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
    await waitFor(() => gatedPrimaries === 2, 'round A primaries to be gated in flight');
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
  let refreshes = 0;
  const session = {
    get: async () => ({ visitorId: 'v1', generation: 1 }),
    refresh: async () => {
      refreshes++;
      return { visitorId: 'v1', generation: 2 };
    },
  };
  const svc = makeService(
    async (id, client, sess) => {
      if (sess?.generation !== 2) return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      return okBothData(client.context.clientName);
    },
    { session }
  );
  const { payload } = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(payload.streams.video[0].itag, 137, 'retry ran on the replacement session');
  assert.equal(refreshes, 1, 'the session really changed despite the same visitor id');
});

test('failure cache boundary: 1000 entries fit, the next failure evicts the oldest', async () => {
  let fetches = 0;
  const svc = makeService(async (id, client) => {
    fetches++;
    // The 'Z' video fails only on VISIONOS (one failure entry);
    // every other video is gone on both primaries and IOS
    // (three failure entries).
    if (id.startsWith('Z') && client.context.clientName !== 'VISIONOS') {
      return okBothData(client.context.clientName);
    }
    return { playabilityStatus: { status: 'ERROR', reason: 'gone' } };
  });
  const idOf = (i) => String(i).padStart(11, '0');
  // 333 gone videos (999 entries) plus the one-entry video fill
  // the 1000-entry failure cache exactly.
  for (let i = 0; i < 333; i++) {
    await assert.rejects(svc.getStreams(idOf(i)), (e) => e.code === 404);
  }
  await svc.getStreams('ZZZZZZZZZZZ');
  assert.equal(fetches, 333 * 3 + 3);
  // All 1000 fit: the first video is still answered from the
  // failure cache with no upstream fetch.
  await assert.rejects(svc.getStreams(idOf(0)), (e) => e.code === 404 && e.cached === true);
  assert.equal(fetches, 333 * 3 + 3, 'no eviction at exactly 1000 entries');
  // One more gone video (three entries) evicts the three oldest.
  // The hit above re-inserted video 0 as newest, so video 1 goes.
  await assert.rejects(svc.getStreams(idOf(333)), (e) => e.code === 404);
  assert.equal(fetches, 333 * 3 + 6);
  await assert.rejects(svc.getStreams(idOf(0)), (e) => e.code === 404 && e.cached === true);
  assert.equal(fetches, 333 * 3 + 6, 'touched entries survived');
  await assert.rejects(svc.getStreams(idOf(1)), (e) => e.code === 404);
  assert.equal(fetches, 333 * 3 + 9, 'the evicted video is fetched again');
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
    // Oldest entries: 200 gone videos (three entries each --
    // both primaries and IOS -- 600 entries, live for 60s).
    for (let i = 0; i < 200; i++) {
      await assert.rejects(svc.getStreams(idOf('G', i)), (e) => e.code === 404);
    }
    // Newest entries: 100 refusing videos (four entries each,
    // 400 entries, live 15s). The failure cache is now exactly
    // full at 1000.
    for (let i = 0; i < 100; i++) {
      await assert.rejects(svc.getStreams(idOf('R', i)), (e) => e.code === 403);
    }
    // The refusing entries expire; the gone entries stay live.
    offset = 16_000;
    const before = fetches;
    // A new failure is recorded the moment it completes, before
    // the round ends: that immediate recording must sweep the
    // expired entries instead of evicting the oldest live ones.
    await assert.rejects(svc.getStreams(idOf('G', 200)), (e) => e.code === 404);
    assert.equal(fetches, before + 3);
    await assert.rejects(
      svc.getStreams(idOf('G', 0)),
      (e) => e.code === 404 && e.cached === true
    );
    assert.equal(fetches, before + 3, 'oldest live failure entry was not evicted');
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

test('a trimming exception is that source\'s failure, and the fallback completes', async () => {
  const data = okBothData('VISIONOS');
  Object.defineProperty(data.videoDetails, 'title', {
    get() {
      throw new Error('title exploded');
    },
  });
  const called = [];
  const svc = makeService(async (id, client) => {
    const name = client.context.clientName;
    called.push(name);
    return name === 'VISIONOS' ? data : okBothData(name);
  });
  const result = await svc.getStreams('ABCDEFGHIJK');
  assert.equal(result.complete, true, 'IOS + ANDROID_VR complete the set');
  assert.ok(called.includes('IOS'), 'the failed source earns its fallback');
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

test('a cooldown armed during session replacement stops the retry itself', async () => {
  // Round A refuses on one primary (the other 404s), backs off
  // at once and is held inside its session replacement. Round B
  // arms the window meanwhile. When A's replacement lands, the
  // cooldown is re-judged immediately before the retry fetch:
  // the retry on the fresh session must not be spent.
  let refreshes = 0;
  let releaseRefresh;
  let refreshEntered;
  const refreshGate = new Promise((r) => (releaseRefresh = r));
  const entered = new Promise((r) => (refreshEntered = r));
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      refreshes++;
      if (refreshes === 1) {
        refreshEntered();
        await refreshGate; // A's replacement is held here
      }
      return sessionOf('v2');
    },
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
    { session, refusalCooldownMs: 60_000, retryDelaysMs: [0, 0] }
  );
  const roundA = svc.getStreams('ABCDEFGHIJK');
  roundA.catch(() => {});
  await entered; // A is inside its session replacement
  const roundB = svc.getStreams('LMNOPQRSTUV'); // both primaries refuse: arms the window
  roundB.catch(() => {});
  await assert.rejects(roundB, (e) => e.code === 403);
  releaseRefresh();
  await assert.rejects(roundA, (e) => e.code === 403);
  assert.equal(aVisionos, 1, 'no retry fetch after the window armed during replacement');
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
  const reconnect = svc.getStreams('ABCDEFGHIJK');
  // The fresh round's primaries start at once: no second grace
  // is being waited out before fetching.
  await waitFor(() => fetches === 4, 'the reconnect round to start upstream');
  const { payload } = await reconnect;
  assert.equal(payload.streams.video[0].itag, 137);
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
  const fetchesBeforeFirst = fetches;
  const firstRound = svc.getStreams(ids[0]);
  await waitFor(
    () => fetches === fetchesBeforeFirst + 2,
    'the evicted tombstone reconnect to start upstream'
  );
  const first = await firstRound;
  assert.equal(first.payload.streams.video[0].itag, 137);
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
  assert.ok(Date.now() - started < 4_000, 'no backoff sleep was entered');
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
      // The 'Z' video fails only on VISIONOS: one failure entry.
      if (id.startsWith('Z') && name !== 'VISIONOS') return okBothData(name);
      return { playabilityStatus: { status: 'ERROR', reason: 'gone' } };
    },
    { failureCacheMs: 50, goneCacheMs: 60_000, retryDelaysMs: [] }
  );
  const target = svc.getStreams('ABCDEFGHIJK');
  await waitFor(() => vrEntered, 'target ANDROID_VR fetch to be in flight');
  // 333 gone videos (three live 60s entries each) plus the
  // one-entry 'Z' failure fill the 1000-entry failure cache
  // past the target's entry, evicting exactly that 50ms entry.
  const idOf = (i) => String(i).padStart(11, '0');
  for (let i = 0; i < 333; i++) {
    await assert.rejects(svc.getStreams(idOf(i)), (e) => e.code === 404);
  }
  await svc.getStreams('ZZZZZZZZZZZ');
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
