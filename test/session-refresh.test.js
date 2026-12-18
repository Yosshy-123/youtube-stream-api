'use strict';
// Session tests: background replacement, throttling refunds and
// the VISITOR_DATA token scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionProvider } = require('../src/session');

const { waitFor } = require('../test-helpers/common');
const { fillBothSlots, homepageSession, homepageBody, homepageChunks } = require('../test-helpers/session');

test('an expired session whose re-fetch fails stays in use', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 5,
    fetchImpl: async () => (++fetches === 1 ? { visitorId: 's1' } : null),
  });
  const s1 = await provider.get();
  assert.equal(s1.visitorId, 's1');
  await new Promise((r) => setTimeout(r, 15)); // the slot goes stale
  assert.equal((await provider.get()).visitorId, 's1', 'stale served while re-fetching');
  await waitFor(() => fetches === 2, 'the background re-fetch to run');
  await new Promise((r) => setImmediate(r)); // its failure lands
  assert.equal((await provider.get()).visitorId, 's1', 'old session still used after the failure');
  // The refusal-retry path likewise hands the old session back.
  assert.equal((await provider.refresh(s1)).visitorId, 's1');
});

test('VISITOR_DATA scan reads the first plain pair only', async (t) => {
  // An unusable first token is a failed fetch: later pairs are
  // not read.
  const overLongFirst = await homepageBody(t,
    `<script>{"VISITOR_DATA":"${'x'.repeat(600)}"}</script><script>{"VISITOR_DATA":"visitor-second"}</script>`
  );
  assert.equal(overLongFirst, null);
  const badCharsFirst = await homepageBody(t,
    '<script>{"VISITOR_DATA":"has space"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>'
  );
  assert.equal(badCharsFirst, null);
  // The first pair wins over later ones.
  const firstUsable = await homepageBody(t,
    '<script>{"VISITOR_DATA":"visitor-first"}</script><script>{"VISITOR_DATA":"visitor-later"}</script>'
  );
  assert.equal(firstUsable.visitorId, 'visitor-first');
  // Several codings at once are not decoded (a lone gzip is
  // the only coding requested): a failed fetch, not a crash.
  const deep = await homepageBody(t,
    '<script>{"VISITOR_DATA":"visitor-deep"}</script>',
    'Content-Encoding: gzip, gzip\r\n'
  );
  assert.equal(deep, null);
});

test('replacement history is capped: old replacements are forgotten, recent ones answer', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({ visitorId: `s${++fetches}` }),
  });
  const sessions = [await provider.get()];
  for (let i = 0; i < 20; i++) sessions.push(await provider.refresh(sessions[i]));
  const current = sessions[sessions.length - 1];
  const before = fetches;
  // The most recent replacement is still remembered and answers
  // with the session now in the pool, without a fetch.
  assert.equal((await provider.refresh(sessions[sessions.length - 2])).visitorId, current.visitorId);
  // A replacement from long ago fell out of the capped history:
  // nothing to hand back, and still no fetch churn.
  assert.equal(await provider.refresh(sessions[0]), null);
  assert.equal(fetches, before);
});

test('token scan: plain pair split across chunks, unusable first pair fails', async (t) => {
  // The pair itself arrives split, key and token alike.
  const splitPair = await homepageChunks(t, [
    'x'.repeat(2_000),
    '<script>{"VISITOR_DA',
    'TA":"visitor-',
    'split"}</script>',
  ]);
  assert.equal(splitPair.visitorId, 'visitor-split');

  // An over-long first token, unterminated for several chunks,
  // fails the fetch once it ends; later pairs are not read.
  const overLong = await homepageChunks(t, [
    '<script>{"VISITOR_DATA":"',
    'x'.repeat(300),
    'x'.repeat(300),
    '"}</script><script>{"VISITOR_DATA":"visitor-after-long"}</script>',
  ]);
  assert.equal(overLong, null);

  // An empty first token fails the fetch the same way.
  const emptyFirst = await homepageChunks(t, [
    '<script>{"VISITOR_DATA":""}</script><script>{"VISITOR_DATA":"visitor-after"}</script>',
  ]);
  assert.equal(emptyFirst, null);

  // A token at the length cap, split across chunks, is usable.
  const atCap = 'y'.repeat(512);
  const capped = await homepageChunks(t, [
    '<script>{"VISITOR_DATA":"',
    atCap.slice(0, 200),
    atCap.slice(200),
    '"}</script>',
  ]);
  assert.equal(capped.visitorId, atCap);
});

test('a small non-200 homepage body is drained, not destroyed; a large one destroys', async (t) => {
  // Keep the socket open after the error body: only the
  // client's drain decision (reuse vs destroy) can end it.
  const homepageStatus = async (body, expectEnd = false) => {
    let sawEnd = false;
    const session = await homepageSession(
      t,
      (socket) => {
        socket.on('end', () => {
          sawEnd = true;
        });
        socket.resume();
        socket.write(
          `HTTP/1.1 503 Service Unavailable\r\nContent-Length: ${body.length}\r\n\r\n`
        );
        socket.write(body);
      },
      { keepAlive: true }
    );
    assert.equal(session, null);
    // The over-cap side is a positive event, waited for; the
    // drained side is its absence, which only a fixed window
    // can judge.
    if (expectEnd) await waitFor(() => sawEnd, 'the over-cap error body to end the socket');
    else await new Promise((r) => setTimeout(r, 200));
    return sawEnd;
  };
  assert.equal(await homepageStatus(Buffer.from('no')), false, 'small error body drained for reuse');
  assert.equal(
    await homepageStatus(Buffer.alloc(65_537, 0x61), true),
    true,
    'over-cap error body destroys the socket'
  );
});

test('an escaped VISITOR_DATA inside a token is never picked up', async (t) => {
  // The first plain pair's token carries spaces and backslashes,
  // so it is unusable and the fetch fails; the escaped nested
  // spelling and the later pair are not read, however the body
  // is fragmented.
  const nested = '\\"VISITOR_DATA\\":\\"visitor-inside\\"';
  const body =
    `<script>{"VISITOR_DATA":"bad token ${nested} tail"}</script>` +
    '<script>{"VISITOR_DATA":"visitor-after"}</script>';
  const nestedAt = body.indexOf(nested);
  assert.notEqual(nestedAt, -1);
  for (const split of [null, nestedAt, nestedAt + 1, nestedAt + nested.length]) {
    const parts = split === null ? [body] : [body.slice(0, split), body.slice(split)];
    const session = await homepageChunks(t, parts);
    assert.equal(
      session,
      null,
      `split ${split === null ? 'none (whole body)' : `at ${split}`}: ` +
        'the escaped nested token is not the answer'
    );
  }
});

test('background refresh returns the refused session itself when throttled or the landing fails', async () => {
  // Two slots holding the same visitor id at different
  // generations. A throttled or failed background replacement
  // must hand back the refused session, never the other slot's
  // generation: the caller reads a different generation as a
  // landed replacement and deletes failure-cache entries on it.
  let offset = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + offset;
  try {
    const queue = [
      { visitorId: 's1' },
      { visitorId: 's2' },
      { visitorId: 'same' },
      { visitorId: 'same' },
      null, // the landing fill fails
    ];
    let fetches = 0;
    const provider = createSessionProvider({
      agent: null,
      poolSize: 2,
      maxAgeMs: 3_600_000,
      fetchImpl: async () => queue[fetches++],
    });
    const [s1, s2] = await fillBothSlots(provider);
    const sameA = await provider.refresh(s1, { background: true }); // slot 0 -> same (gen A)
    offset = 50_000;
    const sameB = await provider.refresh(s2, { background: true }); // slot 1 -> same (gen B)
    assert.notEqual(sameA.generation, sameB.generation);

    // Both slots inside their throttle windows: throttled, and
    // the refused session (gen B, the second slot) comes back —
    // not the first matching slot's gen A.
    offset = 55_000;
    const throttled = await provider.refresh(sameB, { background: true });
    assert.equal(throttled.generation, sameB.generation, 'throttled: old session itself');
    assert.equal(fetches, 4, 'throttled: no homepage fetch');

    // Slot 0 leaves its window first and starts the shared fill,
    // which fails. The landing hands back the refused session,
    // not slot 0's standing gen A.
    offset = 61_000;
    const failed = await provider.refresh(sameB, { background: true });
    assert.equal(failed.generation, sameB.generation, 'landing failed: old session itself');
    assert.equal(fetches, 5, 'the shared fill ran once');
  } finally {
    Date.now = realNow;
  }
});

test('a shared background replacement stamps every matching slot throttle', async () => {
  let offset = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + offset;
  try {
    const queue = [
      { visitorId: 's1' },
      { visitorId: 's2' },
      { visitorId: 'same' },
      { visitorId: 'same' },
      { visitorId: 'fresh' },
      { visitorId: 'extra' },
    ];
    let fetches = 0;
    const provider = createSessionProvider({
      agent: null,
      poolSize: 2,
      maxAgeMs: 3_600_000,
      fetchImpl: async () => queue[fetches++],
    });
    const [s1, s2] = await fillBothSlots(provider);
    const sameA = await provider.refresh(s1, { background: true }); // slot 0 stamped at 0
    offset = 50_000;
    await provider.refresh(s2, { background: true }); // slot 1 stamped at 50s
    // At 61s slot 0 is outside its window and slot 1 is inside:
    // one shared replacement for both, stamped on both at 61s.
    offset = 61_000;
    const fresh = await provider.refresh(sameA, { background: true });
    assert.equal(fresh.visitorId, 'fresh');
    assert.equal(fetches, 5, 'one homepage fetch for both slots');
    // At 111s the shared stamp is 50s old on both slots, so the
    // next background replacement is throttled. Had slot 1 kept
    // its 50s stamp, it would be outside its window here and a
    // second replacement would run inside the shared minute.
    offset = 111_000;
    const throttled = await provider.refresh(fresh, { background: true });
    assert.equal(throttled.generation, fresh.generation);
    assert.equal(fetches, 5, 'both slots throttled from the shared stamp');
  } finally {
    Date.now = realNow;
  }
});

test('a joined background replacement that fails refunds every matching slot throttle', async () => {
  let offset = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + offset;
  try {
    let release;
    const gate = new Promise((r) => (release = r));
    const queue = [
      { visitorId: 's1' },
      { visitorId: 's2' },
      { visitorId: 'same' },
      { visitorId: 'same' },
      'gated-null',
      { visitorId: 'other' },
      { visitorId: 'probe-fresh' },
    ];
    let fetches = 0;
    const provider = createSessionProvider({
      agent: null,
      poolSize: 2,
      maxAgeMs: 100_000, // slot 0 stale at 100s, slot 1 at 75s of its own age
      fetchImpl: async () => {
        const next = queue[fetches++];
        if (next === 'gated-null') {
          await gate;
          return null;
        }
        return next;
      },
    });
    const [s1, s2] = await fillBothSlots(provider);
    const sameA = await provider.refresh(s1, { background: true }); // slot 0 stamped at 0
    offset = 50_000;
    const sameB = await provider.refresh(s2, { background: true }); // slot 1 stamped at 50s
    // At 61s a forced replacement of both matching slots (one
    // homepage fetch) is in flight and failing; the background
    // refresh joins it and stamps both slots at 61s.
    offset = 61_000;
    const forced = provider.refresh(sameA);
    const joined = provider.refresh(sameA, { background: true });
    release();
    await forced;
    assert.equal((await joined).generation, sameA.generation, 'the joined fill failed');
    // Slot 0 goes stale and is refilled with a different id, so
    // slot 1 can be probed on its own stamp. At 115s slot 1's
    // refunded stamp (50s) is outside its window, while the
    // joined stamp (61s) would still be inside it: the probe
    // fetches only if the refund restored slot 1 too.
    offset = 115_000;
    assert.equal((await provider.get()).visitorId, 'same', 'stale slot 0 served');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const probe = await provider.refresh(sameB, { background: true });
    assert.equal(probe.visitorId, 'probe-fresh', 'slot 1 throttle was refunded');
    assert.equal(fetches, 7);
  } finally {
    Date.now = realNow;
  }
});
