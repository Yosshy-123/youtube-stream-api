'use strict';
// Session tests: replacement lookup, empty-slot fills and the
// plain-spelling token scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionProvider, sameSession } = require('../src/session');

const { waitFor } = require('../test-helpers/common');
const { flush, fillBothSlots, homepageSession, homepageBody, homepageChunks } = require('../test-helpers/session');

test('the replacement lookup follows repeated visitor ids by generation', async () => {
  // Visitor ids repeat across generations (a -> b -> a -> b):
  // a late refresh of the oldest generation answers the session
  // now in the pool, judged by generation alone.
  const ids = ['a', 'b', 'a', 'b', 'c'];
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({ visitorId: ids[fetches++] }),
  });
  const a1 = await provider.get();
  const b2 = await provider.refresh(a1);
  const a3 = await provider.refresh(b2);
  const b4 = await provider.refresh(a3);
  assert.equal((await provider.refresh(a1)).generation, b4.generation, 'oldest generation answers the pool session');
  assert.equal(fetches, 4, 'lookup answers spend no homepage fetch');
  const c5 = await provider.refresh(b4);
  assert.equal((await provider.refresh(a1)).generation, c5.generation);
  assert.equal(fetches, 5);
});

test('a background refresh that cannot fetch inside the failure cooldown refunds the throttle', async () => {
  let offset = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + offset;
  try {
    const queue = [
      { visitorId: 's1' },
      null, // the forced replacement fails: slot enters its 30s cooldown
      { visitorId: 's2' },
    ];
    let fetches = 0;
    const provider = createSessionProvider({
      agent: null,
      poolSize: 1,
      maxAgeMs: 3_600_000,
      fetchImpl: async () => queue[fetches++],
    });
    const s1 = await provider.get();
    assert.equal((await provider.refresh(s1)).generation, s1.generation);
    assert.equal(fetches, 2);
    // Inside the failure cooldown: no fetch, refused session back.
    const empty = await provider.refresh(s1, { background: true });
    assert.equal(empty.generation, s1.generation);
    assert.equal(fetches, 2, 'no homepage fetch inside the failure cooldown');
    // Cooldown lapsed, still inside 60s had the empty refresh
    // consumed the throttle: it fetches, so it was refunded.
    offset = 31_000;
    const fresh = await provider.refresh(s1, { background: true });
    assert.equal(fresh.visitorId, 's2');
    assert.equal(fetches, 3);
  } finally {
    Date.now = realNow;
  }
});

test('a background replacement prefers a matching slot that can fetch over a cooling one', async () => {
  const queue = [
    { visitorId: 's1' }, // slot 0
    { visitorId: 's2' }, // slot 1
    null, // replacing s1 fails: slot 0 enters its failure cooldown, still holding s1
    { visitorId: 's1' }, // replacing s2 mints the same id in slot 1
    { visitorId: 'fresh' },
  ];
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 3_600_000,
    fetchImpl: async () => queue[fetches++],
  });
  const [s1, s2] = await fillBothSlots(provider);
  assert.equal((await provider.refresh(s1)).generation, s1.generation);
  assert.equal((await provider.refresh(s2)).visitorId, 's1');
  // Both slots hold s1, slot 0 cooling down: the shared
  // background replacement runs on slot 1.
  const fresh = await provider.refresh(s1, { background: true });
  assert.equal(fresh.visitorId, 'fresh');
  assert.equal(fetches, 5, 'one homepage fetch, on the slot that could fetch');
  const held = [(await provider.get()).generation, (await provider.get()).generation];
  assert.deepEqual(held, [fresh.generation, fresh.generation], 'both slots hold the replacement');
});

test('a forced replacement of both matching slots spends one homepage fetch', async () => {
  // Same visitor id in both slots: one forced fetch replaces
  // both, leaving no copy of the refused session in the pool.
  const queue = [
    { visitorId: 'same' },
    { visitorId: 'same' },
    { visitorId: 'fresh' },
  ];
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 3_600_000,
    fetchImpl: async () => queue[fetches++],
  });
  const [first] = await fillBothSlots(provider);
  const fresh = await provider.refresh(first);
  assert.equal(fresh.visitorId, 'fresh');
  assert.equal(fetches, 3, 'one homepage fetch for both matching slots');
  const held = [(await provider.get()), (await provider.get())];
  assert.deepEqual(
    held.map((s) => s.generation),
    [fresh.generation, fresh.generation],
    'no copy of the refused session remains'
  );

  // The one fetch failing is not a landing, even though each
  // slot's standing copy is a different generation from the
  // refused session handed in: nothing is installed over
  // either slot and the refused session itself comes back.
  const failQueue = [
    { visitorId: 'same' },
    { visitorId: 'same' },
    null,
  ];
  let failFetches = 0;
  const failing = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 3_600_000,
    fetchImpl: async () => failQueue[failFetches++],
  });
  const [failFirst, failSecond] = await fillBothSlots(failing);
  assert.notEqual(failFirst.generation, failSecond.generation);
  const answer = await failing.refresh(failFirst);
  assert.equal(answer.generation, failFirst.generation, 'no landing: the refused session stands');
  assert.equal(failFetches, 3, 'the failed replacement also spent one fetch');
  const stillHeld = [(await failing.get()).generation, (await failing.get()).generation];
  assert.deepEqual(stillHeld, [failFirst.generation, failSecond.generation], 'neither slot was overwritten');
});

test('a forced replacement prefers a matching slot that can fetch over a cooling one', async () => {
  const queue = [
    { visitorId: 's1' }, // slot 0
    { visitorId: 's2' }, // slot 1
    null, // replacing s1 fails: slot 0 enters its failure cooldown, still holding s1
    { visitorId: 's1' }, // replacing s2 mints the same id in slot 1
    { visitorId: 'fresh' },
  ];
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 3_600_000,
    fetchImpl: async () => queue[fetches++],
  });
  const [s1, s2] = await fillBothSlots(provider);
  assert.equal((await provider.refresh(s1)).generation, s1.generation);
  assert.equal((await provider.refresh(s2)).visitorId, 's1');
  // Both slots hold s1, slot 0 cooling down: the shared forced
  // replacement runs on slot 1.
  const fresh = await provider.refresh(s1);
  assert.equal(fresh.visitorId, 'fresh');
  assert.equal(fetches, 5, 'one homepage fetch, on the slot that could fetch');
  const held = [(await provider.get()).generation, (await provider.get()).generation];
  assert.deepEqual(held, [fresh.generation, fresh.generation], 'both slots hold the replacement');
});

test('an empty slot answers with the substitute at once instead of waiting for its fill', async () => {
  let fetches = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 60_000,
    fetchImpl: async () => {
      const n = ++fetches;
      if (n === 2) await gate; // slot 1's homepage fetch hangs
      return { visitorId: `s${n}` };
    },
  });
  assert.equal((await provider.get()).visitorId, 's1');
  // Slot 1 is empty and its fill is hanging: the working session
  // answers now, not after the fill's 15s cap.
  // The fill hangs until released below, so the substitute
  // answering at all is the proof it was not waited for.
  assert.equal((await provider.get()).visitorId, 's1');
  release();
  await flush();
  assert.equal((await provider.get()).visitorId, 's1');
  assert.equal((await provider.get()).visitorId, 's2', 'slot 1 landed in the background');
  assert.equal(fetches, 2);
});

test('VISITOR_DATA escapes are not decoded', async (t) => {
  // Only the plain spelling is read: a token carrying escapes
  // is unusable, and later pairs are not read either.
  const escaped = await homepageBody(t,
    '<script>{"VISITOR_DATA":"vis\\u0069tor\\/a\\\\b"}</script>'
  );
  assert.equal(escaped, null);
  const quotedFirst = await homepageBody(t,
    '<script>{"VISITOR_DATA":"bad\\"token"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>'
  );
  assert.equal(quotedFirst, null);
  const malformedFirst = await homepageBody(t,
    '<script>{"VISITOR_DATA":"bad\\xtoken"}</script><script>{"VISITOR_DATA":"visitor-ok2"}</script>'
  );
  assert.equal(malformedFirst, null);
});

test('with every slot empty, the candidate fills run in parallel', async () => {
  // Both fills start before either settles: a hanging picked
  // slot does not stack its fetch cap in front of the other
  // slot's, and the first session to land answers while the
  // hanging fill runs on into its own slot. A concurrent first
  // get() joins the same fills and is answered by that same
  // first session, not by one of its own.
  let calls = 0;
  let releaseFirst;
  const gate = new Promise((r) => (releaseFirst = r));
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 60_000,
    fetchImpl: async () => {
      const n = ++calls;
      if (n === 1) {
        await gate;
        return { visitorId: 's1' };
      }
      return { visitorId: 's2' };
    },
  });
  const [firstGet, secondGet] = await Promise.all([provider.get(), provider.get()]);
  assert.equal(firstGet.visitorId, 's2', 'the landed session answers');
  assert.equal(secondGet, firstGet, 'the concurrent first get shares that session');
  assert.equal(calls, 2, 'both candidate fills started in parallel');
  releaseFirst();
  await flush();
  // Both sessions are installed: rotation serves each slot's own.
  assert.equal((await provider.get()).visitorId, 's1');
  assert.equal((await provider.get()).visitorId, 's2');
  assert.equal(calls, 2, 'no further homepage fetch');
});

test('with every slot empty and every fill failing, the answer is session-less', async () => {
  let calls = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 60_000,
    fetchImpl: async () => {
      calls++;
      return null;
    },
  });
  assert.equal(await provider.get(), null);
  assert.equal(calls, 2, 'both candidates were tried');
  // Each failed slot is in its failure cooldown: the next
  // request answers session-less without another homepage fetch.
  assert.equal(await provider.get(), null);
  assert.equal(calls, 2, 'cooling slots are not retried');
});

test('VISITOR_DATA is read in the plain spelling only, however fragmented', async (t) => {
  // The 9,000-byte filler puts the pair past the 8,192-byte scan
  // threshold, and the 300ms delay between parts passes the
  // scan's 250ms deferral, so a scan runs mid-pair. The plain
  // pair split across chunks is still read whole.
  const filler = 'x'.repeat(9_000);
  for (const [parts, expected] of [
    [
      [filler, '<script>{"VISITOR_DA', 'TA":"visitor-boundary-', 'key"}</script>'],
      'visitor-boundary-key',
    ],
    [
      [filler, '<script>{"VISITOR_DATA":"visitor-boundary-', 'token"}</script>'],
      'visitor-boundary-token',
    ],
  ]) {
    const session = await homepageChunks(t, parts, 300);
    assert.equal(session?.visitorId, expected, JSON.stringify(parts).slice(0, 80));
  }
  // Whitespace around the colon is not the plain spelling:
  // no session is read from it.
  for (const parts of [
    ['<script>{"VISITOR_DATA" : "visitor-spaced"}</script>'],
    ['<script>{"VISITOR_DATA"\n:\t"visitor-tabs"}</script>'],
    [filler, '<script>{"VISITOR_DATA" ', ':', ' "visitor-split-colon"}</script>'],
    [filler, '<script>{"VISITOR_DATA"', ' \n ', ': "visitor-split-ws"}</script>'],
  ]) {
    const session = await homepageChunks(t, parts);
    assert.equal(session, null, JSON.stringify(parts).slice(0, 80));
  }
});

test('several background refreshes joining one failed fill refund the throttle', async () => {
  // A fill neither joiner caused fails: the 60s throttle ends as
  // it was before the joins — refunded (expiry fill) or counting
  // from the starter (background-started) — however many joined.
  const realNow = Date.now;
  let fakeNow = 1_000_000_000_000;
  Date.now = () => fakeNow;
  try {
    const pendingProvider = () => {
      let fetches = 0;
      const pending = [];
      const provider = createSessionProvider({
        agent: null,
        poolSize: 1,
        maxAgeMs: 3_600_000,
        fetchImpl: () => {
          fetches++;
          return new Promise((resolve) => pending.push(resolve));
        },
      });
      return { provider, pending, fetches: () => fetches };
    };

    // Two joiners on an expiry fill.
    {
      const { provider, pending, fetches } = pendingProvider();
      const first = provider.get();
      await flush();
      pending.shift()({ visitorId: 'visitor-a' });
      const sessA = await first;
      fakeNow += 3_600_001; // stale: get() starts the expiry fill
      assert.equal(await provider.get(), sessA);
      await flush();
      assert.equal(fetches(), 2, 'expiry fill in flight');
      fakeNow += 1_000;
      const bg1 = provider.refresh(sessA, { background: true });
      fakeNow += 1_000;
      const bg2 = provider.refresh(sessA, { background: true });
      await flush();
      assert.equal(fetches(), 2, 'both background refreshes joined the fill');
      pending.shift()(null); // the joined fill fails
      assert.equal(await bg1, sessA);
      assert.equal(await bg2, sessA);
      // Past the 30s cooldown, inside 60s from the first join:
      // refunded, so this refresh fetches.
      fakeNow += 31_000;
      const bg3 = provider.refresh(sessA, { background: true });
      await flush();
      assert.equal(fetches(), 3, 'throttle refunded after two joins on a failed fill');
      pending.shift()({ visitorId: 'visitor-b' });
      assert.equal((await bg3).visitorId, 'visitor-b');
    }

    // Two joiners on a fill a background refresh started: that
    // starter's stamp is what the throttle counts from.
    {
      const { provider, pending, fetches } = pendingProvider();
      const first = provider.get();
      await flush();
      pending.shift()({ visitorId: 'visitor-a' });
      const sessA = await first;
      const starter = provider.refresh(sessA, { background: true });
      await flush();
      assert.equal(fetches(), 2, 'background fill in flight');
      fakeNow += 1_000;
      const bg1 = provider.refresh(sessA, { background: true });
      fakeNow += 1_000;
      const bg2 = provider.refresh(sessA, { background: true });
      await flush();
      assert.equal(fetches(), 2, 'both later refreshes joined the fill');
      pending.shift()(null);
      assert.equal(await starter, sessA);
      assert.equal(await bg1, sessA);
      assert.equal(await bg2, sessA);
      // 61s after the starter, 59s after the last joiner: the
      // joins did not extend the starter's minute.
      fakeNow += 59_000;
      const bg3 = provider.refresh(sessA, { background: true });
      await flush();
      assert.equal(fetches(), 3, 'throttle counts from the starter, not the joiners');
      pending.shift()({ visitorId: 'visitor-b' });
      assert.equal((await bg3).visitorId, 'visitor-b');
    }
  } finally {
    Date.now = realNow;
  }
});

test('the homepage fetch sends the pinned browser user agent', async (t) => {
  // The user agent is part of the session's identity: pin the
  // exact value the real homepage fetch puts on the wire, so it
  // cannot drift silently.
  let requestText = '';
  const session = await homepageSession(t, (socket, firstChunk) => {
    requestText += firstChunk;
    socket.on('data', (chunk) => {
      requestText += chunk;
    });
    const body = '<script>{"VISITOR_DATA":"visitor-ua"}</script>';
    socket.end(
      `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    );
  });
  assert.equal(session.visitorId, 'visitor-ua');
  // The session can land before the stub socket has delivered
  // every request-header chunk: wait for the header terminator
  // before judging what was sent.
  await waitFor(
    () => requestText.includes('\r\n\r\n'),
    'the request headers to arrive whole'
  );
  assert.ok(
    requestText.includes(
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36\r\n'
    ),
    `pinned user agent sent, got request: ${requestText}`
  );
});

test('sameSession judges identity by generation alone', () => {
  // The same visitor id at a new generation is a replaced session.
  assert.equal(
    sameSession({ visitorId: 'v1', generation: 1 }, { visitorId: 'v1', generation: 2 }),
    false
  );
  assert.equal(
    sameSession({ visitorId: 'v1', generation: 1 }, { visitorId: 'v2', generation: 1 }),
    true
  );
  assert.equal(sameSession(null, { visitorId: 'v1', generation: 1 }), false);
  assert.equal(sameSession({ visitorId: 'v1', generation: 1 }, null), false);
});
