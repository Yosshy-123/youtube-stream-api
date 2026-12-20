'use strict';
// Session tests: background replacement, throttling refunds and
// the VISITOR_DATA token scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor, withDateOffset } = require('../test-helpers/common');
const { makeProvider, flush, fillBothSlots, homepageSession, homepageBody, homepageChunks } = require('../test-helpers/session');

test('an expired session whose re-fetch fails stays in use', async () => {
  let fetches = 0;
  const provider = makeProvider(async () => (++fetches === 1 ? { visitorId: 's1' } : null), { poolSize: 1, maxAgeMs: 5 });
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
  // A long first token is usable as stated; later pairs are
  // not read.
  const longFirst = await homepageBody(t,
    `<script>{"VISITOR_DATA":"${'x'.repeat(600)}"}</script><script>{"VISITOR_DATA":"visitor-second"}</script>`
  );
  assert.equal(longFirst.visitorId.length, 600);
  // A control character makes the first token unusable: a
  // failed fetch, and later pairs are still not read.
  const controlFirst = await homepageBody(t,
    '<script>{"VISITOR_DATA":"bad\u0001token"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>'
  );
  assert.equal(controlFirst, null);
  // A character above U+00FF cannot be sent in a header
  // value and is likewise dropped before sending: a failed
  // fetch, so the player fetch proceeds session-less instead
  // of erroring. DEL is dropped on the same ground.
  for (const unsendableToken of ['visitor-\u3042', 'visitor-\u0100', 'visitor-\u007f', 'visitor-\n']) {
    const unsendable = await homepageBody(t,
      `<script>{"VISITOR_DATA":"${unsendableToken}"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>`
    );
    assert.equal(unsendable, null, JSON.stringify(unsendableToken));
  }
  // The U+0080-U+00FF range can be sent and is used as read.
  const latin1 = await homepageBody(t,
    '<script>{"VISITOR_DATA":"\u0080visitor-\u00e9\u00ff"}</script>'
  );
  assert.equal(latin1.visitorId, '\u0080visitor-\u00e9\u00ff');
  // Spaces and tabs, at the edges included, can be sent and
  // are not trimmed. Only the empty token is dropped for
  // emptiness (covered by the empty-first-pair test below).
  for (const spaced of ['   ', ' visitor ', 'visitor ', '\tvisitor\tid\t']) {
    const session = await homepageBody(t,
      `<script>{"VISITOR_DATA":"${spaced}"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>`
    );
    assert.equal(session.visitorId, spaced, JSON.stringify(spaced));
  }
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
  const provider = makeProvider(async () => ({ visitorId: `s${++fetches}` }), { poolSize: 1 });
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

test('replacement history is least-recently-used: a looked-up entry survives eviction', async () => {
  let fetches = 0;
  const provider = makeProvider(async () => ({ visitorId: `s${++fetches}` }), { poolSize: 1 });
  const sessions = [await provider.get()];
  // Fill the remembered history to its cap (16 entries).
  for (let i = 0; i < 16; i++) sessions.push(await provider.refresh(sessions[i]));
  // Looking up an early replacement touches it: it becomes
  // the most recently used entry, ahead of its successors.
  const touched = sessions[4];
  assert.equal((await provider.refresh(touched)).visitorId, sessions[16].visitorId);
  // Twelve further replacements evict twelve coldest entries:
  // the untouched successor of the touched entry goes, the
  // touched entry itself stands.
  let current = sessions[16];
  for (let i = 0; i < 12; i++) current = await provider.refresh(current);
  const before = fetches;
  assert.equal(await provider.refresh(sessions[5]), null, 'untouched successor evicted');
  assert.equal(
    (await provider.refresh(touched)).visitorId,
    current.visitorId,
    'touched entry still answers with the session in the pool'
  );
  assert.equal(fetches, before, 'lookups spend no homepage fetch');
});

test('token scan: plain pair split across chunks, empty first pair fails', async (t) => {
  // The pair itself arrives split, key and token alike.
  const splitPair = await homepageChunks(t, [
    'x'.repeat(2_000),
    '<script>{"VISITOR_DA',
    'TA":"visitor-',
    'split"}</script>',
  ]);
  assert.equal(splitPair.visitorId, 'visitor-split');

  // An empty first token fails the fetch; later pairs are
  // not read.
  const emptyFirst = await homepageChunks(t, [
    '<script>{"VISITOR_DATA":""}</script><script>{"VISITOR_DATA":"visitor-after"}</script>',
  ]);
  assert.equal(emptyFirst, null);

  // A long token split across chunks is usable as stated.
  const long = 'y'.repeat(600);
  const capped = await homepageChunks(t, [
    '<script>{"VISITOR_DATA":"',
    long.slice(0, 200),
    long.slice(200),
    '"}</script>',
  ]);
  assert.equal(capped.visitorId, long);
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
  // The scan reads the first plain pair's token up to the next
  // quote, escapes undecoded; that token carries a backslash,
  // so it is unusable, and neither the escaped nested
  // spelling nor the later pair is the answer.
  const nested = '\\"VISITOR_DATA\\":\\"visitor-inside\\"';
  const body =
    `<script>{"VISITOR_DATA":"bad token ${nested} tail"}</script>` +
    '<script>{"VISITOR_DATA":"visitor-after"}</script>';
  const session = await homepageBody(t, body);
  assert.equal(session, null);
});

test('background refresh returns the refused session itself when throttled or the landing fails', async () => {
  // Two slots holding the same visitor id at different
  // generations. A throttled or failed background replacement
  // must hand back the refused session, never the other slot's
  // generation: the caller reads a different generation as a
  // landed replacement and deletes failure-cache entries on it.
  let offset = 0;
  await withDateOffset(() => offset, async () => {
    const queue = [
      { visitorId: 's1' },
      { visitorId: 's2' },
      { visitorId: 'same' },
      { visitorId: 'same' },
      null, // the landing fill fails
    ];
    let fetches = 0;
    const provider = makeProvider(async () => queue[fetches++], { maxAgeMs: 3_600_000 });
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
  });
});

test('a fill landing after its slot was swapped does not overwrite the newer session', async () => {
  // Both slots carry the same visitor id. Slot 0's expiry fill
  // fails (arming its cooldown), so a refresh of the shared id
  // starts its fill on slot 1. While that fill is in flight,
  // slot 0's cooldown lapses and its own expiry fill starts.
  // The refresh then lands and installs its session into both
  // slots; slot 0's older fill landing afterwards must not
  // overwrite the session the refresh just installed there.
  let offset = 0;
  const deferreds = [];
  const provider = makeProvider(() => new Promise((resolve) => deferreds.push(resolve)), { maxAgeMs: 10_000 });
  await withDateOffset(() => offset, async () => {
    const first = provider.get(); // fills both slots in parallel
    await flush();
    deferreds[0]({ visitorId: 'same' });
    deferreds[1]({ visitorId: 'same' });
    const gen1 = await first;
    await flush();
    const gen2 = await provider.get();
    assert.notEqual(gen1.generation, gen2.generation);

    offset = 11_000; // both slots expired
    assert.equal((await provider.get()).generation, gen1.generation, 'stale slot 0 served');
    await flush();
    deferreds[2](null); // slot 0's expiry fill fails: cooldown armed
    await flush();

    const refresh = provider.refresh(gen1); // starter is slot 1
    await flush();
    offset = 42_000; // slot 0's cooldown has lapsed
    assert.equal((await provider.get()).generation, gen2.generation, 'slot 1 joins the refresh fill');
    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 starts its own fill');
    await flush();

    deferreds[3]({ visitorId: 'fresh' }); // the refresh lands in both slots
    const fresh = await refresh;
    assert.equal(fresh.visitorId, 'fresh');
    deferreds[4]({ visitorId: 'stale-fill' }); // slot 0's older fill lands after
    await flush();
    await flush();

    assert.equal((await provider.get()).visitorId, 'fresh', 'slot 1 holds the refresh session');
    const slot0 = await provider.get();
    assert.equal(slot0.visitorId, 'fresh', 'slot 0 was not overwritten by the older fill');
    assert.equal(slot0.generation, fresh.generation);
  });
});

test('a small homepage flush carrying the token is scanned as it lands', async (t) => {
  // The body never ends after the flush: the token is found
  // from that chunk alone, with no batching wait.
  const session = await homepageSession(t, (socket) => {
    const body = '<script>{"VISITOR_DATA":"visitor-flush"}</script>';
    socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
    socket.write(`${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n`);
    // No terminating chunk: the page stalls after the flush.
  });
  assert.equal(session.visitorId, 'visitor-flush');
});
