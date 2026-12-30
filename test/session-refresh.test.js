'use strict';
// Session replacement, throttling, history and the
// VISITOR_DATA token scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const { flush, realSleep, waitFor, withDateOffset, withFixedNow } = require('../test-helpers/common');
const { makeProvider, queuedProvider, deferredProvider, fillBothSlots, fillBothDeferred, fillOneDeferred, homepageSession, homepageBody, homepageChunks } = require('../test-helpers/session');

// withDateOffset from a zero span: the setter moves the
// offset between phases while real time still passes.
const withOffsetClock = (run) => withDateOffset(0, run);

// Both slots filled with X under an offset clock.
const withBothSlotsFilled = async (run) => {
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 10_000 });
  await withOffsetClock(async (setOffset) => {
    const [gen1, gen2] = await fillBothDeferred(provider, deferreds, ['X', 'X']);
    await run({ provider, deferreds, setOffset, gen1, gen2 });
  });
};

// Start a background refresh and, after a flush, pin the
// deferred-fetch count it left behind: unchanged for a
// join or a throttle, one more for a started fill. The
// refresh promise rides in an object so awaiting this
// staging does not await the fill itself.
const stageBackground = async (provider, deferreds, session, fetchCount, message) => {
  const refresh = provider.refresh(session, { background: true });
  await flush();
  assert.equal(deferreds.length, fetchCount, message);
  return { refresh };
};

// Refresh a refused session and land the given visitor
// id on the deferred fetch at the given index; answers
// the replacement, pinned to that id.
const refreshLanding = async (provider, deferreds, refused, index, visitorId, message) => {
  const refresh = provider.refresh(refused);
  await flush();
  deferreds[index]({ visitorId });
  const replacement = await refresh;
  assert.equal(replacement.visitorId, visitorId, message);
  return replacement;
};

// Both slots serve stale X in turn while a background
// refresh joins slot 0's expiry fill and stamps both
// slots; answers that joined refresh.
const stageJoinedFill = async (provider, deferreds, gen1, gen2) => {
  assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 serves stale X');
  await flush();
  const { refresh: joined } = await stageBackground(
    provider, deferreds, gen1, 3, 'the background refresh joined the fill');
  assert.equal((await provider.get()).generation, gen2.generation, 'slot 1 serves stale X');
  await flush();
  return { joined };
};

test('an expired session whose re-fetch fails stays in use', async () => {
  let fetches = 0;
  const provider = makeProvider(async () => (++fetches === 1 ? { visitorId: 's1' } : null), { poolSize: 1, maxAgeMs: 5 });
  const s1 = await provider.get();
  assert.equal(s1.visitorId, 's1');
  await realSleep(15); // the slot goes stale
  assert.equal((await provider.get()).visitorId, 's1', 'stale served while re-fetching');
  await waitFor(() => fetches === 2, 'the background re-fetch to run');
  await flush(); // its failure lands
  assert.equal((await provider.get()).visitorId, 's1', 'old session still used after the failure');
  // The refusal-retry path likewise hands the old session back.
  assert.equal((await provider.refresh(s1)).visitorId, 's1');
});

test('a failed refresh does not try the other same-id slot in the same attempt', async () => {
  // Both slots hold X. One refresh attempt spends at most
  // one homepage fetch it starts itself: that fetch
  // failing hands the refused session back without
  // immediately re-fetching on the other slot -- the
  // failure is the egress/homepage's, not the slot's, and
  // a second immediate fetch is the load the cooldowns
  // exist to bound. The failed slot's cooldown then
  // directs the next (background) attempt to the other
  // slot, whose landing replaces both.
  const { provider, queue } = queuedProvider(['X', 'X', null, 'fresh']);
  const [gen1] = await fillBothSlots(provider);
  const failed = await provider.refresh(gen1);
  assert.equal(failed.generation, gen1.generation, 'the refused session stands');
  assert.equal(queue.length, 1, 'the other slot was not fetched in the same attempt');
  const landed = await provider.refresh(gen1, { background: true });
  assert.equal(landed.visitorId, 'fresh', 'the next attempt starts on the other slot');
  assert.equal(queue.length, 0);
  assert.equal((await provider.get()).visitorId, 'fresh');
  assert.equal((await provider.get()).visitorId, 'fresh', 'both slots replaced');
});

test('a foreground refresh whose joined fill fails starts its one fetch on the free slot', async () => {
  // Both slots hold X and slot 0's expiry fill is in
  // flight. The foreground refresh joins that fill and
  // spends no fetch of its own, so its failure does not
  // end the attempt: the attempt starts its one fetch on
  // the free slot instead of handing the refused session
  // back while that slot sits idle, and the landing
  // replaces both slots.
  await withBothSlotsFilled(async ({ provider, deferreds, setOffset, gen1 }) => {
    setOffset(11_000); // both slots stale
    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 serves stale X');
    await flush();
    assert.equal(deferreds.length, 3, 'slot 0 expiry fill in flight');
    const refresh = provider.refresh(gen1);
    await flush();
    assert.equal(deferreds.length, 3, 'the refresh joined the expiry fill, spending no fetch');
    deferreds[2](null); // the joined fill fails
    await flush();
    assert.equal(deferreds.length, 4, 'the attempt started its one fetch on the free slot');
    deferreds[3]({ visitorId: 'fresh' });
    const landed = await refresh;
    assert.equal(landed.visitorId, 'fresh', 'the retry landing answers the attempt');
    assert.equal((await provider.get()).visitorId, 'fresh');
    assert.equal((await provider.get()).visitorId, 'fresh', 'both slots replaced');
    assert.equal(deferreds.length, 4, 'no further fetch');
  });
});

test('concurrent foreground refreshes coalesce onto the joined-failure retry', async () => {
  // Refresh A starts the fill and refresh B joins it.
  // The fill failing ends A (it spent its one fetch) and
  // B starts its one fetch on the free slot; a refresh
  // arriving then joins B's retry fill instead of
  // starting a third fetch, so the concurrent attempts
  // spend one fetch per slot, not one each.
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 3_600_000 });
  const [gen1] = await fillBothDeferred(provider, deferreds, ['X', 'X']);
  const refreshA = provider.refresh(gen1);
  const refreshB = provider.refresh(gen1);
  await flush();
  assert.equal(deferreds.length, 3, 'B joined A\'s fill');
  deferreds[2](null); // the shared fill fails
  assert.equal((await refreshA).generation, gen1.generation, 'A spent its fetch and stands refused');
  await flush();
  assert.equal(deferreds.length, 4, 'B started its one fetch on the free slot');
  const refreshC = provider.refresh(gen1);
  await flush();
  assert.equal(deferreds.length, 4, 'C joined B\'s retry fill');
  deferreds[3]({ visitorId: 'fresh' });
  assert.equal((await refreshB).visitorId, 'fresh');
  assert.equal((await refreshC).visitorId, 'fresh', 'C lands with B');
});

test('a foreground refresh whose joined fill fails with no slot to try hands the refused session back', async () => {
  // One slot, its expiry fill in flight. The joined
  // failure leaves that slot in its failure cooldown and
  // no other slot exists to start on or join, so the
  // attempt ends with the refused session and spends no
  // fetch of its own.
  const { provider, deferreds } = deferredProvider({ poolSize: 1, maxAgeMs: 10_000 });
  await withOffsetClock(async (setOffset) => {
    const refused = await fillOneDeferred(provider, deferreds, 'X');
    setOffset(11_000); // the slot is stale
    assert.equal((await provider.get()).generation, refused.generation, 'stale X served');
    await flush();
    assert.equal(deferreds.length, 2, 'the expiry fill is in flight');
    const refresh = provider.refresh(refused);
    await flush();
    assert.equal(deferreds.length, 2, 'the refresh joined the expiry fill');
    deferreds[1](null); // the joined fill fails
    assert.equal(
      (await refresh).generation, refused.generation,
      'the refused session stands'
    );
    assert.equal(deferreds.length, 2, 'no fetch was started');
  });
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
  const tabbed = await homepageBody(t,
    '<script>{"VISITOR_DATA":"visitor\tid"}</script>'
  );
  assert.equal(tabbed.visitorId, 'visitor\tid', 'a tab is used as read');
  const latin1 = await homepageBody(t,
    '<script>{"VISITOR_DATA":"\u0080visitor-\u00e9\u00ff"}</script>'
  );
  assert.equal(latin1.visitorId, '\u0080visitor-\u00e9\u00ff');
  // Interior spaces and tabs can be sent and are used as
  // read. Edge tab/space cannot: header parsing trims it,
  // so the receiver would read a token upstream never
  // issued; such a token is unusable, the all-whitespace
  // one with it, and later pairs are still not read.
  for (const spaced of ['vis itor', 'visitor\tid']) {
    const session = await homepageBody(t,
      `<script>{"VISITOR_DATA":"${spaced}"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>`
    );
    assert.equal(session.visitorId, spaced, JSON.stringify(spaced));
  }
  for (const edged of ['   ', ' visitor ', 'visitor ', ' visitor', '\tvisitor\tid\t']) {
    const session = await homepageBody(t,
      `<script>{"VISITOR_DATA":"${edged}"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>`
    );
    assert.equal(session, null, JSON.stringify(edged));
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
  assert.equal((await provider.refresh(sessions[0])).visitorId, sessions[16].visitorId, 'at the cap the oldest record still answers');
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

test('a diverting lookup touches its history entry, as a replacement lookup does', async () => {
  // Fill the history to its cap (16 entries, s1..s16
  // replaced, s17 standing), then land the early replaced
  // id s5 in an expiry fill: the divert to s17 touches
  // s5's entry, making it the most recently used. Twelve
  // further replacements then evict twelve coldest
  // entries -- s5's untouched successor s6 among them --
  // while s5's entry stands and still answers.
  let fetches = 0;
  const provider = makeProvider(
    async () => ({ visitorId: ++fetches === 18 ? 's5' : `s${fetches}` }),
    { poolSize: 1, maxAgeMs: 10_000 }
  );
  await withOffsetClock(async (setOffset) => {
    const sessions = [await provider.get()];
    for (let i = 0; i < 16; i++) sessions.push(await provider.refresh(sessions[i]));
    const standing = sessions[16];
    assert.equal(standing.visitorId, 's17');
    setOffset(11_000); // the slot expires; its fill lands s5
    assert.equal((await provider.get()).generation, standing.generation, 'stale s17 served');
    await flush(); // the expiry fill lands s5 and diverts to s17
    assert.equal((await provider.get()).generation, standing.generation, 'the divert kept s17');
    assert.equal(fetches, 18);
    // The diverted install kept s17's expired age and armed
    // the failure cooldown; replacements run past it.
    setOffset(42_000);
    let current = standing;
    for (let i = 0; i < 12; i++) current = await provider.refresh(current);
    const before = fetches;
    assert.equal(await provider.refresh(sessions[5]), null, 'untouched successor evicted');
    assert.equal(
      (await provider.refresh(sessions[4])).visitorId,
      current.visitorId,
      'the divert-touched entry still answers with the session in the pool'
    );
    assert.equal(fetches, before, 'lookups spend no homepage fetch');
  });
});

test('token scan: empty first pair fails; a long token split across chunks is usable', async (t) => {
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
    else await realSleep(200);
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
  await withOffsetClock(async (setOffset) => {
    const { provider, queue } = queuedProvider(
      ['s1', 's2', 'same', 'same', null], // the landing fill fails
      { maxAgeMs: 3_600_000 }
    );
    const [s1, s2] = await fillBothSlots(provider);
    const sameA = await provider.refresh(s1, { background: true }); // slot 0 -> same (gen A)
    setOffset(50_000);
    const sameB = await provider.refresh(s2, { background: true }); // slot 1 -> same (gen B)
    assert.notEqual(sameA.generation, sameB.generation);

    // Both slots inside their throttle windows: throttled, and
    // the refused session (gen B, the second slot) comes back —
    // not the first matching slot's gen A.
    setOffset(55_000);
    const throttled = await provider.refresh(sameB, { background: true });
    assert.equal(throttled.generation, sameB.generation, 'throttled: old session itself');
    assert.equal(queue.length, 1, 'throttled: no homepage fetch');

    // Slot 0 leaves its window first and starts the shared fill,
    // which fails. The landing hands back the refused session,
    // not slot 0's standing gen A.
    setOffset(61_000);
    const failed = await provider.refresh(sameB, { background: true });
    assert.equal(failed.generation, sameB.generation, 'landing failed: old session itself');
    assert.equal(queue.length, 0, 'the shared fill ran once');
  });
});

test('background throttle runs from the starter throttle time when a joiner lands successfully', async () => {
  // The starter stamps the slot (throttle time and stamp
  // token) and starts the fill; a joiner 50s later joins
  // that fill and stamps nothing, the starter's token
  // still being pending. When it lands, the token is
  // cleared but the throttle time stands, so the throttle
  // origin is the starter's time, not the joiner's
  // arrival: 61s after the starter (11s after the joiner)
  // the next background replacement fetches instead of
  // reading as throttled.
  const { provider, deferreds } = deferredProvider({ poolSize: 1, maxAgeMs: 3_600_000 });
  await withOffsetClock(async (setOffset) => {
    const s1 = await fillOneDeferred(provider, deferreds, 's1');
    const { refresh: starter } = await stageBackground(
      provider, deferreds, s1, 2, 'the starter started the fill');
    setOffset(50_000);
    const { refresh: joiner } = await stageBackground(
      provider, deferreds, s1, 2, 'the joiner joined the starter fill');
    deferreds[1]({ visitorId: 's2' });
    const s2 = await starter;
    assert.equal(s2.visitorId, 's2');
    assert.equal((await joiner).visitorId, 's2');

    setOffset(61_000);
    const { refresh: next } = await stageBackground(
      provider, deferreds, s2, 3, 'the throttle origin is the starter throttle time, not the joiner');
    deferreds[2]({ visitorId: 's3' });
    assert.equal((await next).visitorId, 's3');
  });
});

test('a cooling-down slot fetches nothing on refresh and consumes no background throttle', async () => {
  // The replacement fetch fails, arming the slot's failure
  // cooldown. While it runs, neither refresh path can fetch:
  // both hand the refused session itself back and spend no
  // homepage fetch, and the background attempt stamps no
  // slot (no throttle time moves, no stamp token is left
  // pending) -- once the cooldown lapses, still inside
  // the 60s throttle window a stamp would have imposed, a
  // background replacement fetches.
  const { provider, queue } = queuedProvider(['s1', null, 's3'], { poolSize: 1 });
  const s1 = await provider.get();
  assert.equal(await provider.refresh(s1), s1, 'the failed replacement hands the old session back');
  assert.equal(queue.length, 1);
  assert.equal(await provider.refresh(s1), s1, 'cooling: foreground refresh fetches nothing');
  assert.equal(
    await provider.refresh(s1, { background: true }),
    s1,
    'cooling: background refresh fetches nothing'
  );
  assert.equal(queue.length, 1, 'no homepage fetch while cooling down');
  await withDateOffset(31_000, async () => {
    const fresh = await provider.refresh(s1, { background: true });
    assert.equal(fresh.visitorId, 's3', 'no slot was stamped by the cooling attempt');
  });
  assert.equal(queue.length, 0);
});

// Both slots hold the same visitor id. Slot 0's expiry fill
// fails (arming its cooldown), so a refresh of the shared
// id starts its fill on slot 1. While that fill is in
// flight, slot 0's cooldown lapses and its own expiry fill
// starts. Stops with both fills in flight: deferreds[3] is
// the refresh fill, deferreds[4] slot 0's own fill, and
// the next get() picks slot 1. With background, the
// refresh is a background one, stamping both slots
// (throttle times and stamp tokens) at offset 11_000.
const withRefreshAndSlotFillInFlight = async ({ background = false }, run) => {
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 10_000 });
  await withOffsetClock(async (setOffset) => {
    const [gen1, gen2] = await fillBothDeferred(provider, deferreds, ['same', 'same']);
    assert.notEqual(gen1.generation, gen2.generation);

    setOffset(11_000); // both slots expired
    assert.equal((await provider.get()).generation, gen1.generation, 'stale slot 0 served');
    await flush();
    deferreds[2](null); // slot 0's expiry fill fails: cooldown armed
    await flush();

    const refresh = provider.refresh(gen1, { background });
    await flush();
    setOffset(42_000); // slot 0's cooldown has lapsed
    assert.equal((await provider.get()).generation, gen2.generation, 'slot 1 joins the refresh fill');
    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 starts its own fill');
    await flush();
    assert.equal(deferreds.length, 5, 'both fills are in flight');
    await run({ provider, deferreds, gen1, gen2, refresh, setOffset });
  });
};

test('a fill landing after its slot was swapped does not overwrite the newer session', async () => {
  // The refresh lands first, installing its session into
  // both slots; slot 0's older fill landing afterwards
  // must not overwrite the session just installed there.
  await withRefreshAndSlotFillInFlight({}, async ({ provider, deferreds, refresh }) => {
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

test('a refresh landing does not overwrite a non-starter slot that moved to a different visitor id', async () => {
  // Slot 0's own fill lands first, moving it to a different
  // visitor id while the refresh is still in flight. The
  // refresh landing must install into the starter alone
  // and leave slot 0's newer session standing: it no
  // longer holds the refused id.
  await withRefreshAndSlotFillInFlight({}, async ({ provider, deferreds, refresh }) => {
    deferreds[4]({ visitorId: 'moved' }); // slot 0 moves on first
    await flush();
    deferreds[3]({ visitorId: 'fresh' }); // then the refresh lands
    const fresh = await refresh;
    assert.equal(fresh.visitorId, 'fresh');
    await flush();

    assert.equal((await provider.get()).visitorId, 'fresh', 'slot 1 holds the refresh session');
    const slot0 = await provider.get();
    assert.equal(slot0.visitorId, 'moved', 'slot 0 kept the session it moved to');
    assert.notEqual(slot0.generation, fresh.generation);
  });
});

test('a background landing replaces a non-starter slot that moved to the same visitor id at a new generation', async () => {
  // Slot 0's own fill lands first, re-minting the refused
  // id at a new generation. The background landing must
  // replace that copy too: leaving it standing would keep
  // serving the refused id after the landing deleted its
  // failure records, with the throttle time delaying recovery.
  await withRefreshAndSlotFillInFlight({ background: true }, async ({ provider, deferreds, gen1, gen2, refresh }) => {
    deferreds[4]({ visitorId: 'same' }); // slot 0 re-mints the refused id first
    await flush();
    assert.equal((await provider.get()).generation, gen2.generation, 'slot 1 still holds its old copy');
    const reminted = await provider.get();
    assert.equal(reminted.visitorId, 'same');
    assert.notEqual(reminted.generation, gen1.generation);
    assert.notEqual(reminted.generation, gen2.generation);

    deferreds[3]({ visitorId: 'new' }); // then the background replacement lands
    const fresh = await refresh;
    assert.equal(fresh.visitorId, 'new');
    await flush();

    const slot1 = await provider.get();
    const slot0 = await provider.get();
    assert.equal(slot1.visitorId, 'new', 'slot 1 holds the replacement');
    assert.equal(slot0.visitorId, 'new', 'slot 0 does not keep serving the refused id');
    assert.equal(slot0.generation, fresh.generation);
    assert.equal(slot1.generation, fresh.generation);
    // The re-minted generation is remembered as replaced by
    // fresh: a late refresh of it answers with fresh and
    // fetches nothing.
    assert.equal((await provider.refresh(reminted, { background: true })).generation, fresh.generation);
    assert.equal(deferreds.length, 5, 'no further homepage fetch');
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

// The free slot's fetch (deferreds[5]) lands as the
// replacement; the older fill (deferreds[4]) landing after
// it installs nothing in either slot.
async function landNewerAndDiscardOlderFill(provider, deferreds, refresh, fresh) {
  deferreds[5]({ visitorId: 'newer' });
  const newer = await refresh;
  assert.equal(newer.visitorId, 'newer');
  assert.notEqual(newer.generation, fresh.generation);

  deferreds[4]({ visitorId: 'discarded-fill' }); // the older fill lands after
  await flush();
  assert.equal((await provider.get()).generation, newer.generation, 'slot 1 holds the replacement');
  assert.equal((await provider.get()).generation, newer.generation, 'slot 0 was not overwritten');
}

test('foreground refresh does not join a fill whose landing will be discarded', async () => {
  // The refresh lands in both slots, and the landed
  // session is refused while slot 0's older fill is still
  // in flight. Joining that fill would wait for a landing
  // that installs nothing and hand the refused session
  // back; the refresh must fetch on the free slot instead.
  await withRefreshAndSlotFillInFlight({}, async ({ provider, deferreds, refresh: firstRefresh }) => {
    deferreds[3]({ visitorId: 'fresh' }); // the refresh lands in both slots
    const fresh = await firstRefresh;
    assert.equal(fresh.visitorId, 'fresh');
    const refresh = provider.refresh(fresh);
    await flush();
    assert.equal(deferreds.length, 6, 'a new homepage fetch started on the free slot');
    await landNewerAndDiscardOlderFill(provider, deferreds, refresh, fresh);
  });
});

test('background refresh neither joins nor stamps for a fill whose landing will be discarded', async () => {
  // The background refresh lands in both slots, having
  // stamped both (throttle times and stamp tokens) at
  // offset 11_000; its completion cleared the tokens and
  // left the throttle times. Refused again at 42_000,
  // the free slot is still throttled and slot 0 is busy
  // with the discarded fill: nothing can fetch, so the
  // refused session comes back at once, no fetch runs,
  // and no slot is stamped and no throttle time is
  // refunded. Once the original throttle time lapses,
  // the free slot fetches instead of joining the
  // discarded fill.
  await withRefreshAndSlotFillInFlight({ background: true }, async ({ provider, deferreds, refresh: firstRefresh, setOffset }) => {
    deferreds[3]({ visitorId: 'fresh' }); // the refresh lands in both slots
    const fresh = await firstRefresh;
    assert.equal(fresh.visitorId, 'fresh');
    let settled = false;
    const throttled = provider.refresh(fresh, { background: true }).then((value) => {
      settled = true;
      return value;
    });
    await flush();
    assert.equal(settled, true, 'returned at once instead of waiting on the discarded fill');
    assert.equal((await throttled).generation, fresh.generation, 'the refused session itself');
    assert.equal(deferreds.length, 5, 'no homepage fetch while throttled');

    setOffset(72_000); // 61s after the throttle time: it has lapsed
    const { refresh } = await stageBackground(
      provider, deferreds, fresh, 6, 'the throttle time was not moved by the throttled attempt');
    await landNewerAndDiscardOlderFill(provider, deferreds, refresh, fresh);
  });
});

test('two refreshes joining one fill land it once, without consuming replacement history', async () => {
  // Both slots hold the same visitor id and two refreshes
  // join the same fill, which re-mints that id. The first
  // landing installs the new generation into both slots;
  // the second landing handler must install nothing again.
  // A second install would record the new generation as
  // replaced by itself. That self entry is overwritten by
  // the next replacement, so it only costs anything while
  // the new generation stands -- at the 16-entry history
  // cap it evicts the earliest remembered replacement.
  // Fill the history to one below the cap first, so the
  // shared landing itself reaches the cap: the earliest
  // generation must still answer afterwards.
  const deferreds = [];
  let immediate = true;
  let fetches = 0;
  const provider = makeProvider(() => {
    fetches++;
    return immediate
      ? Promise.resolve({ visitorId: 'same' })
      : new Promise((resolve) => deferreds.push(resolve));
  }, { maxAgeMs: 3_600_000 });
  const gen1 = await provider.get(); // fills both slots in parallel
  await flush();
  let current = await provider.get();
  assert.notEqual(gen1.generation, current.generation);
  // Each refresh replaces both slots and remembers one
  // more generation (the first remembers both initial
  // generations): 14 refreshes leave 15 entries.
  for (let i = 0; i < 14; i++) current = await provider.refresh(current);

  immediate = false;
  const refreshA = provider.refresh(current);
  const refreshB = provider.refresh(current); // joins the same fill
  await flush();
  assert.equal(deferreds.length, 1, 'one shared homepage fetch');
  deferreds[0]({ visitorId: 'same' }); // the refused id re-minted
  const freshA = await refreshA;
  const freshB = await refreshB;
  assert.equal(freshA.visitorId, 'same');
  assert.equal(freshB.generation, freshA.generation, 'both refreshes land the same generation');
  assert.notEqual(freshA.generation, current.generation);

  const before = fetches;
  assert.equal(
    (await provider.refresh(gen1)).generation,
    freshA.generation,
    'the earliest replacement is still remembered at the cap'
  );
  assert.equal(fetches, before, 'the lookup spends no homepage fetch');
});

// Slot 0 holds X and slot 1 is still empty with its first
// fill in flight when a background refresh of X starts on
// slot 0. Stops with both fills in flight: deferreds[1]
// is the empty slot's fill, deferreds[2] the refresh
// fill, and the next get() picks slot 1.
const withEmptySlotFillRacingRefresh = async (run) => {
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 3_600_000 });
  const first = provider.get(); // fills both slots in parallel
  await flush();
  deferreds[0]({ visitorId: 'X' }); // slot 0 lands; slot 1 still filling
  const refused = await first;
  const { refresh } = await stageBackground(
    provider, deferreds, refused, 3, 'the refresh started its own homepage fetch');
  await run({ provider, deferreds, refused, refresh });
};

test('a background landing replaces an empty slot that landed the refused id meanwhile', async () => {
  // The empty slot's fill lands the refused id at a new
  // generation before the refresh lands. The slot held
  // nothing when the attempt began, so it was not a
  // matching slot then; the landing must still replace
  // it, or the pool keeps serving the refused id after
  // the landing deleted its failure records. The sweep
  // also records the attempt's throttle time on it: it
  // was not stamped at the attempt's start, and without
  // that recording the next background refresh could
  // start on it at once, bypassing the starter's
  // throttle.
  await withEmptySlotFillRacingRefresh(async ({ provider, deferreds, refresh }) => {
    deferreds[1]({ visitorId: 'X' }); // slot 1 lands the refused id first
    await flush();
    deferreds[2]({ visitorId: 'Y' }); // then the background replacement lands
    const fresh = await refresh;
    assert.equal(fresh.visitorId, 'Y');
    await flush();

    const slot1 = await provider.get();
    assert.equal(slot1.visitorId, 'Y', 'slot 1 does not keep serving the refused id');
    assert.equal(slot1.generation, fresh.generation);
    assert.equal((await provider.get()).generation, fresh.generation, 'slot 0 holds it too');
    assert.equal(deferreds.length, 3, 'no further homepage fetch');
    const throttled = await provider.refresh(fresh, { background: true });
    assert.equal(throttled.generation, fresh.generation, 'both slots throttled: fresh itself back');
    assert.equal(deferreds.length, 3, 'the swept slot does not bypass the throttle');
  });
});

test('an empty slot fill landing the refused id after the replacement installs the replacement', async () => {
  // The refresh lands first, recording X as replaced by
  // Y. The empty slot's fill then lands X: installing it
  // would put the refused id back in the pool, so the
  // recorded replacement is installed instead.
  await withEmptySlotFillRacingRefresh(async ({ provider, deferreds, refused, refresh }) => {
    deferreds[2]({ visitorId: 'Y' }); // the background replacement lands first
    const fresh = await refresh;
    assert.equal(fresh.visitorId, 'Y');
    deferreds[1]({ visitorId: 'X' }); // then the empty slot's fill lands the refused id
    await flush();

    const slot1 = await provider.get();
    assert.equal(slot1.visitorId, 'Y', 'slot 1 holds the replacement, not the refused id');
    assert.equal(slot1.generation, fresh.generation);
    assert.equal((await provider.get()).generation, fresh.generation, 'slot 0 holds it too');
    assert.equal(
      (await provider.refresh(refused, { background: true })).generation,
      fresh.generation,
      'a late refresh still answers from the record'
    );
    assert.equal(deferreds.length, 3, 'no further homepage fetch');
  });
});

test('an expiry fill landing a replaced id keeps the replacement; a refresh landing it installs it', async () => {
  // X is replaced by Y. Y's expiry fill then lands X
  // again: nothing refused Y, so the recorded
  // replacement stands instead of the refused id
  // re-entering. When Y itself is refused and its
  // replacement fetch lands X, that landed session
  // installs: diverting back to Y would hand the refused
  // session back as a failed landing.
  const { provider, deferreds } = deferredProvider({ poolSize: 1, maxAgeMs: 10_000 });
  await withOffsetClock(async (setOffset) => {
    const refused = await fillOneDeferred(provider, deferreds, 'X');
    const replacement = await refreshLanding(provider, deferreds, refused, 1, 'Y');

    setOffset(11_000); // the slot expires
    assert.equal((await provider.get()).generation, replacement.generation, 'stale Y served');
    await flush();
    deferreds[2]({ visitorId: 'X' }); // the expiry fill lands the replaced id
    await flush();
    const kept = await provider.get();
    assert.equal(kept.visitorId, 'Y', 'the replacement stands');
    assert.equal(kept.generation, replacement.generation);

    // The diverted install kept Y's age, already expired
    // in the slot, so the slot is in the failure cooldown
    // a failed fill would have armed; the refusal below
    // is attempted once it has lapsed.
    setOffset(42_000);
    const nextRefresh = provider.refresh(replacement);
    await flush();
    deferreds[3]({ visitorId: 'X' }); // the replacement fetch lands the predecessor id
    const landed = await nextRefresh;
    assert.equal(landed.visitorId, 'X', 'the landed session installs');
    assert.notEqual(landed.generation, replacement.generation);
    assert.equal((await provider.get()).generation, landed.generation);
    assert.equal(deferreds.length, 4, 'no further homepage fetch');
  });
});

test('a refresh landing an id recorded as replaced installs the recorded replacement', async () => {
  // X is replaced by Y in slot 0. Refreshing slot 1's Z
  // then lands X: the starter slot itself must not
  // re-enter the refused id, so it installs Y and the
  // refresh answers with Y.
  const { provider, queue } = queuedProvider(['X', 'Z', 'Y', 'X'], { maxAgeMs: 3_600_000 });
  const [refused, other] = await fillBothSlots(provider);
  const replacement = await provider.refresh(refused);
  assert.equal(replacement.visitorId, 'Y');
  const landed = await provider.refresh(other);
  assert.equal(landed.visitorId, 'Y', 'the recorded replacement answers');
  assert.equal(landed.generation, replacement.generation);
  assert.equal((await provider.get()).generation, replacement.generation, 'slot 0 holds Y');
  assert.equal((await provider.get()).generation, replacement.generation, 'slot 1 holds Y, not X');
  assert.equal(queue.length, 0, 'no further homepage fetch');
});

test('a refresh landing an id whose recorded replacement carries that id installs a new generation', async () => {
  // Slot 0 holds X and slot 1 holds Y. Refreshing X
  // re-mints X: the record points the first generation
  // at the new one, which carries the landed id itself
  // and is that id's standing lineage. Refreshing Y then
  // lands X again: the fresh generation installs in
  // slot 1 instead of diverting back to the generation
  // standing in slot 0.
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 3_600_000 });
  const [refused, other] = await fillBothDeferred(provider, deferreds, ['X', 'Y']);
  assert.equal(other.visitorId, 'Y', 'slot 1 holds Y');
  const reminted = await refreshLanding(provider, deferreds, refused, 2, 'X'); // X re-minted in slot 0
  assert.notEqual(reminted.generation, refused.generation);

  const landed = await refreshLanding(provider, deferreds, other, 3, 'X', 'the landed session installs'); // slot 1's refresh lands X
  assert.notEqual(landed.generation, reminted.generation, 'not diverted to the standing generation');
  assert.equal((await provider.get()).generation, reminted.generation, 'slot 0 holds the re-mint');
  assert.equal((await provider.get()).generation, landed.generation, 'slot 1 holds the new generation');
  assert.equal(deferreds.length, 4, 'no further homepage fetch');
});

test('a refresh whose starter holds another generation of the refused id installs the minted session', async () => {
  // Slot 0 holds A and slot 1 holds B. Refreshing B mints
  // a new generation of A into slot 1, recording B as
  // replaced by that A. Refreshing that A then starts its
  // fill on slot 0 (the first slot holding the refused
  // id, another generation) and lands B: diverting to
  // the recorded A would hand the refused session back
  // despite the fetch, so the minted B installs.
  const { provider, queue } = queuedProvider(['A', 'B', 'A', 'B'], { maxAgeMs: 3_600_000 });
  const [, other] = await fillBothSlots(provider);
  const refused = await provider.refresh(other);
  assert.equal(refused.visitorId, 'A');
  const landed = await provider.refresh(refused);
  assert.equal(landed.visitorId, 'B', 'the minted session installs, not the refused id');
  assert.equal(queue.length, 0, 'no further homepage fetch');
});

test('a replaced id landing after its history record is evicted installs as usual', async () => {
  // Seventeen replacements evict the first record from
  // the capped history. An expiry fill then landing that
  // first id again has no record to divert to, so the
  // landed session installs.
  let fetches = 0;
  const provider = makeProvider(
    async () => ({ visitorId: ++fetches <= 18 ? `s${fetches}` : 's1' }),
    { poolSize: 1, maxAgeMs: 10_000 }
  );
  await withOffsetClock(async (setOffset) => {
    let current = await provider.get();
    for (let i = 0; i < 17; i++) current = await provider.refresh(current);
    assert.equal(current.visitorId, 's18');
    setOffset(11_000); // the slot expires
    assert.equal((await provider.get()).visitorId, 's18', 'stale session served');
    await flush();
    assert.equal((await provider.get()).visitorId, 's1', 'the evicted id installs again');
    assert.equal(fetches, 19);
  });
});

test('a record whose replacement id is minted again points at the newer generation', async () => {
  // Slot 0 holds X and slot 1 holds Y. Refreshing X
  // mints A (generation 3), recording X as replaced by
  // that A; refreshing Y then mints A again (generation
  // 4). The X record's replacement carries the fresh id
  // A, so it is repointed at generation 4: a late
  // refresh of X answers with the A now standing in
  // slot 1, not the superseded generation 3 in slot 0,
  // and fetches nothing.
  const { provider, queue } = queuedProvider(['X', 'Y', 'A', 'A'], { poolSize: 2, maxAgeMs: 3_600_000 });
  const [refused, other] = await fillBothSlots(provider);
  assert.equal(refused.visitorId, 'X', 'slot 0 holds X');
  assert.equal(other.visitorId, 'Y', 'slot 1 holds Y');
  const firstA = await provider.refresh(refused);
  assert.equal(firstA.visitorId, 'A');
  const secondA = await provider.refresh(other);
  assert.equal(secondA.visitorId, 'A');
  assert.notEqual(secondA.generation, firstA.generation);
  const late = await provider.refresh(refused);
  assert.equal(late.visitorId, 'A');
  assert.equal(late.generation, secondA.generation, 'the X record points at the newer A');
  assert.equal(queue.length, 0, 'the late refresh spends no homepage fetch');
});

test('records for one replaced id point at its latest replacement', async () => {
  // Both slots hold X. Their expiry fills replace it
  // with Z in slot 0 and then W in slot 1, recording X
  // twice. A later fill landing X diverts to W, the
  // latest recorded replacement, not back to Z.
  const { provider, queue } = queuedProvider([
    'X', 'X', 'Z', 'W', 'X',
    'W', // slot 1's own expiry fill, started by the get below
  ], { maxAgeMs: 10_000 });
  await withOffsetClock(async (setOffset) => {
    const [gen1, gen2] = await fillBothSlots(provider);
    assert.notEqual(gen1.generation, gen2.generation);
    setOffset(11_000); // both slots expired
    assert.equal((await provider.get()).generation, gen1.generation, 'stale slot 0 served');
    await flush(); // slot 0 expiry fill lands Z
    assert.equal((await provider.get()).generation, gen2.generation, 'stale slot 1 served');
    await flush(); // slot 1 expiry fill lands W
    const slot0 = await provider.get();
    const slot1 = await provider.get();
    assert.equal(slot0.visitorId, 'Z');
    assert.equal(slot1.visitorId, 'W');

    setOffset(22_000); // slot 0 expired again
    assert.equal((await provider.get()).visitorId, 'Z', 'stale Z served');
    await flush(); // its expiry fill lands X, diverted to W
    assert.equal((await provider.get()).generation, slot1.generation, 'slot 1 still holds W');
    const diverted = await provider.get();
    assert.equal(diverted.visitorId, 'W', 'slot 0 holds the latest replacement');
    assert.equal(diverted.generation, slot1.generation);
    assert.equal(queue.length, 0);
  });
});

test('a divert landing on the standing session does not renew its age', async () => {
  // X is replaced by Y. At exactly Y's maxAge, its expiry
  // fill lands X and diverts back to the standing Y: that
  // install must not restart Y's age, or every such
  // landing would extend Y by another maxAge. An age of
  // exactly maxAge is already expired, so the slot waits
  // out the failure cooldown a failed fill would have
  // armed instead of fetching on every get, and the next
  // fill runs once it lapses.
  const { provider, deferreds } = deferredProvider({ poolSize: 1, maxAgeMs: 60_000 });
  await withOffsetClock(async (setOffset) => {
    const refused = await fillOneDeferred(provider, deferreds, 'X');
    const replacement = await refreshLanding(provider, deferreds, refused, 1, 'Y');

    setOffset(60_000); // Y is exactly at its maxAge: expired
    assert.equal((await provider.get()).generation, replacement.generation, 'stale Y served');
    await flush();
    deferreds[2]({ visitorId: 'X' }); // diverted back to the standing Y
    await flush();
    assert.equal((await provider.get()).generation, replacement.generation, 'Y still stands');
    assert.equal(deferreds.length, 3, 'no fetch while the divert cooldown runs');
    setOffset(89_000); // still inside the 30s cooldown from the divert landing
    assert.equal((await provider.get()).generation, replacement.generation);
    await flush();
    assert.equal(deferreds.length, 3, 'no fetch on every get while expired');

    setOffset(91_000); // the cooldown has lapsed; Y was not renewed at 60s
    assert.equal((await provider.get()).generation, replacement.generation, 'stale Y served');
    await flush();
    assert.equal(deferreds.length, 4, 'the slot re-fetches after the cooldown');
    deferreds[3]({ visitorId: 'Z' });
    await flush();
    assert.equal((await provider.get()).visitorId, 'Z');
  });
});

test("the second slot's staggered age is three quarters of the first", async () => {
  // Slot ages 200s and 150s: at 140s neither slot has
  // expired, so serving both starts no fetch; at 160s
  // slot 1 alone has expired and its re-fetch starts.
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 200_000 });
  await withOffsetClock(async (setOffset) => {
    await fillBothDeferred(provider, deferreds, ['X', 'W']);
    setOffset(140_000);
    await provider.get();
    await provider.get();
    await flush();
    assert.equal(deferreds.length, 2, 'no fetch before the staggered age');
    setOffset(160_000);
    await provider.get();
    await provider.get();
    await flush();
    assert.equal(deferreds.length, 3, 'slot 1 re-fetches past the staggered age');
    deferreds[2]({ visitorId: 'Q' });
    await flush();
  });
});

test("a divert into another slot inherits the standing slot's age origin", async () => {
  // Y stands in slot 0 from the start. Slot 1 expires
  // first (its age is the shorter) and its expiry fill
  // lands the replaced X, diverting Y into slot 1. The
  // install inherits slot 0's age origin, so Y is already
  // expired in slot 1: it waits out the failure cooldown
  // there and re-fetches when it lapses, while slot 0,
  // whose age is longer, keeps serving Y fresh.
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 200_000 }); // slot ages 200s and 150s
  await withOffsetClock(async (setOffset) => {
    const [refused, other] = await fillBothDeferred(provider, deferreds, ['X', 'W']);
    assert.equal(other.visitorId, 'W', 'slot 1 holds W');
    const replacement = await refreshLanding(provider, deferreds, refused, 2, 'Y'); // slot 0 now holds Y, age origin at the start

    setOffset(160_000); // slot 1 expired, slot 0 still fresh
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 0 serves fresh Y');
    assert.equal((await provider.get()).visitorId, 'W', 'slot 1 serves stale W');
    await flush();
    deferreds[3]({ visitorId: 'X' }); // diverted to Y in slot 1
    await flush();
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 0 still holds Y');
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 1 holds Y');
    await flush();
    assert.equal(deferreds.length, 4, 'expired in slot 1: its cooldown bars a fetch');
    setOffset(189_000); // still inside that cooldown
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 0 serves fresh Y');
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 1 serves Y');
    await flush();
    assert.equal(deferreds.length, 4, 'no fetch while the divert cooldown runs');

    setOffset(191_000); // cooldown lapsed, slot 0 still fresh, slot 1 not renewed
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 0 serves fresh Y');
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 1 serves stale Y');
    await flush();
    assert.equal(deferreds.length, 5, 'slot 1 re-fetches after the cooldown');
    deferreds[4]({ visitorId: 'Q' });
    await flush();
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 0 still holds Y');
    assert.equal((await provider.get()).visitorId, 'Q', 'slot 1 holds the re-fetch');
  });
});

test('a throttle time is not refunded over a slot replaced since it was stamped', async () => {
  // Both slots hold X. Slot 0's expiry fill starts, a
  // background refresh of X joins it and stamps both
  // slots, then slot 1's own expiry fill lands Z,
  // replacing that slot after it was stamped and ending
  // its stamp token's ownership. When the joined fill
  // fails, the refund must not roll slot 1's throttle
  // time back over Z: a background refresh of Z is
  // throttled from that time, and fetches only once the
  // throttle interval has run from it.
  await withBothSlotsFilled(async ({ provider, deferreds, setOffset, gen1, gen2 }) => {
    assert.notEqual(gen1.generation, gen2.generation);

    setOffset(11_000); // both slots expired
    const { joined } = await stageJoinedFill(provider, deferreds, gen1, gen2);
    deferreds[3]({ visitorId: 'Z' }); // slot 1 is replaced after it was stamped
    await flush();
    deferreds[2](null); // the joined fill fails
    assert.equal((await joined).generation, gen1.generation, 'the refused session stands');

    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 holds X');
    const z = await provider.get();
    assert.equal(z.visitorId, 'Z', 'slot 1 holds Z');
    const { refresh: throttled } = await stageBackground(
      provider, deferreds, z, 4, 'no fetch: the throttle time was not refunded over Z');
    assert.equal((await throttled).generation, z.generation, 'throttled: Z itself');

    setOffset(72_000); // 61s after the throttle time was stamped: it stood
    const { refresh: next } = await stageBackground(
      provider, deferreds, z, 5, 'the next background replacement fetches');
    deferreds[4]({ visitorId: 'W' });
    assert.equal((await next).visitorId, 'W');
  });
});

test('a later background refresh joining a different fill does not overwrite a pending stamp token', async () => {
  // Both slots hold X and expire. Refresh #1 joins slot
  // 1's expiry fill and stamps both slots; refresh #2
  // then joins slot 0's expiry fill and stamps neither,
  // refresh #1's tokens still being pending. The pending
  // tokens and their throttle times stand: both fills
  // fail, neither refresh caused the fill it joined, and
  // refresh #1's completion refunds both throttle times
  // and clears its tokens. Once the failure cooldown
  // lapses, refresh #3 fetches instead of staying locked
  // out by a throttle time refresh #2 overwrote.
  await withBothSlotsFilled(async ({ provider, deferreds, setOffset, gen1, gen2 }) => {
    assert.notEqual(gen1.generation, gen2.generation);
    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 again');

    setOffset(11_000); // both slots expired
    assert.equal((await provider.get()).generation, gen2.generation, 'slot 1 serves stale X');
    await flush();
    assert.equal(deferreds.length, 3, "slot 1's expiry fill is in flight");
    const { refresh: refresh1 } = await stageBackground(
      provider, deferreds, gen1, 3, 'refresh #1 joined the fill'); // joins it, stamps both slots
    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 serves stale X');
    await flush();
    assert.equal(deferreds.length, 4, "slot 0's expiry fill is in flight");

    setOffset(20_000);
    const { refresh: refresh2 } = await stageBackground(
      provider, deferreds, gen1, 4, 'refresh #2 joined the other fill'); // joins slot 0's fill
    deferreds[2](null); // slot 1's fill fails
    deferreds[3](null); // slot 0's fill fails
    assert.equal((await refresh1).generation, gen1.generation, 'the refused session stands');
    assert.equal((await refresh2).generation, gen1.generation, 'the refused session stands');

    setOffset(51_000); // the failure cooldown from 20s has lapsed
    const { refresh: refresh3 } = await stageBackground(
      provider, deferreds, gen1, 5, 'the refunded throttle times let refresh #3 fetch');
    deferreds[4]({ visitorId: 'Y' });
    assert.equal((await refresh3).visitorId, 'Y');
  });
});

test('a background refresh that started the failed fill keeps its throttle time', async () => {
  // One slot. The background refresh starts its own fill
  // and it fails: that failure is the refresh's own, so
  // its completion clears its stamp token but does not
  // refund its throttle time. Once the failure cooldown
  // lapses, still inside the throttle window, a further
  // background refresh fetches nothing.
  const { provider, deferreds } = deferredProvider({ poolSize: 1, maxAgeMs: 3_600_000 });
  await withOffsetClock(async (setOffset) => {
    const refused = await fillOneDeferred(provider, deferreds, 'X');
    const { refresh } = await stageBackground(
      provider, deferreds, refused, 2, 'the background refresh started the fill'); // starts the fill
    deferreds[1](null); // its own fill fails
    assert.equal((await refresh).generation, refused.generation, 'the refused session stands');

    setOffset(31_000); // the failure cooldown has lapsed; the throttle has not
    const { refresh: throttled } = await stageBackground(
      provider, deferreds, refused, 2, 'no fetch: the started fill failure kept the throttle time');
    assert.equal((await throttled).generation, refused.generation, 'throttled: the refused session itself');
  });
});

test('a joined failure refunds the throttle time and clears the stamp token, so the next started fill stamps again', async () => {
  // One slot, expired. A background refresh joins the
  // expiry fill and stamps the slot; the fill fails and
  // the completion refunds the throttle time and clears
  // the stamp token. After the failure cooldown, the next
  // background refresh starts its own fill and stamps
  // again; that fill fails too, and after its cooldown,
  // still inside the second throttle time's window, a
  // further background refresh fetches nothing. A token
  // left standing by the refund would block the second
  // stamp and let that last refresh fetch.
  const { provider, deferreds } = deferredProvider({ poolSize: 1, maxAgeMs: 10_000 });
  await withOffsetClock(async (setOffset) => {
    const refused = await fillOneDeferred(provider, deferreds, 'X');

    setOffset(11_000); // the slot expired
    assert.equal((await provider.get()).generation, refused.generation, 'stale X served');
    await flush();
    const { refresh: joined } = await stageBackground(
      provider, deferreds, refused, 2, 'the background refresh joined the fill'); // joins the expiry fill
    deferreds[1](null); // the joined fill fails: time refunded, token cleared
    assert.equal((await joined).generation, refused.generation, 'the refused session stands');

    setOffset(42_000); // 31s later: the failure cooldown has lapsed
    const { refresh: started } = await stageBackground(
      provider, deferreds, refused, 3, 'the refunded throttle time lets it fetch'); // starts its own fill
    deferreds[2](null); // the started fill fails: token cleared, time stands
    assert.equal((await started).generation, refused.generation, 'the refused session stands');

    setOffset(73_000); // 31s later: cooldown lapsed, second throttle time has not
    const { refresh: throttled } = await stageBackground(
      provider, deferreds, refused, 3, 'no fetch: the second throttle time throttles');
    assert.equal((await throttled).generation, refused.generation, 'throttled: the refused session itself');
  });
});

test('a joined landing keeps both slots throttle times, so an immediate background refresh is throttled', async () => {
  // Both slots hold the same visitor id and expire. A
  // background refresh joins slot 0's expiry fill and
  // stamps both slots (throttle times and stamp tokens);
  // the fill lands. A landing is not the joined-failure
  // refund case: the completion clears the tokens but
  // keeps both throttle times, so a background refresh
  // of the landed session at once is throttled and
  // fetches nothing. Slot 1 is what pins this: slot 0's
  // token already ended with the install there, while
  // slot 1's is still pending when the completion is
  // judged, before the sweep installs into it, so
  // refunding on the join alone would roll slot 1's
  // throttle time back and let the immediate refresh
  // fetch from slot 1.
  await withBothSlotsFilled(async ({ provider, deferreds, setOffset, gen1, gen2 }) => {
    assert.notEqual(gen1.generation, gen2.generation);

    setOffset(11_000); // both slots expired
    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 serves stale X');
    await flush();
    const { refresh: joined } = await stageBackground(
      provider, deferreds, gen1, 3, 'the background refresh joined the expiry fill'); // joins slot 0's fill, stamps both slots
    deferreds[2]({ visitorId: 'Y' }); // the joined fill lands
    const landed = await joined;
    assert.equal(landed.visitorId, 'Y');

    const { refresh: throttled } = await stageBackground(
      provider, deferreds, landed, 3, 'no fetch: the joined landing kept both throttle times');
    assert.equal((await throttled).generation, landed.generation, 'throttled: the landed session itself');
    assert.equal((await provider.get()).generation, landed.generation, 'slot 1 holds the landed session');
    assert.equal((await provider.get()).generation, landed.generation, 'slot 0 holds the landed session');
  });
});

test('after a started fill fails, a later joined landing stamps again and throttles from that later throttle time', async () => {
  // One slot. Refresh #1 at t0 starts its own fill and
  // it fails: its completion clears its stamp token but
  // keeps its throttle time. At t0+31s, the failure
  // cooldown lapsed, refresh #2 joins the slot's expiry
  // fill and stamps again -- token and throttle time --
  // inside #1's remaining interval, which the cleared
  // token allows; the fill lands, clearing #2's token
  // and keeping its throttle time. Refresh #3 at t0+61s
  // is throttled from #2's throttle time, only 30s
  // earlier, even though #1's throttle time has lapsed;
  // it fetches
  // once #2's interval has run.
  const { provider, deferreds } = deferredProvider({ poolSize: 1, maxAgeMs: 10_000 });
  await withOffsetClock(async (setOffset) => {
    const refused = await fillOneDeferred(provider, deferreds, 'X');

    const { refresh: started } = await stageBackground(
      provider, deferreds, refused, 2, 'refresh #1 started the fill'); // #1 starts its own fill at t0
    deferreds[1](null); // its own fill fails: token cleared, throttle time kept
    assert.equal((await started).generation, refused.generation, 'the refused session stands');

    setOffset(31_000); // t0+31s: cooldown lapsed, slot expired
    assert.equal((await provider.get()).generation, refused.generation, 'stale X served');
    await flush();
    const { refresh: joined } = await stageBackground(
      provider, deferreds, refused, 3, 'refresh #2 joined the expiry fill'); // #2 joins the expiry fill, stamps again
    deferreds[2]({ visitorId: 'Y' }); // the joined fill lands
    const landed = await joined;
    assert.equal(landed.visitorId, 'Y');

    setOffset(61_000); // t0+61s: 61s after #1, 30s after #2
    const { refresh: throttled } = await stageBackground(
      provider, deferreds, landed, 3, 'no fetch: refresh #3 is throttled from #2 throttle time'); // #3
    assert.equal((await throttled).generation, landed.generation, 'throttled: the landed session itself');

    setOffset(92_000); // 61s after #2 throttle time: its interval has run
    const { refresh: next } = await stageBackground(
      provider, deferreds, landed, 4, 'the next background replacement fetches');
    deferreds[3]({ visitorId: 'Z' });
    assert.equal((await next).visitorId, 'Z');
  });
});

test("a divert into another slot inherits the holder origin, not the receiving slot's", async () => {
  // Y stands in slot 0 with its age origin at the start.
  // Slot 1's session is refreshed at 100s, so that slot's
  // origin is later; refreshing it again at 160s lands
  // the replaced X and diverts Y into slot 1. The
  // inherited origin makes Y already expired in slot 1
  // (its age is 150s), so it waits out the failure
  // cooldown there and re-fetches when it lapses. The
  // receiving slot's own origin would make Y fresh.
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 200_000 }); // slot ages 200s and 150s
  await withOffsetClock(async (setOffset) => {
    const [refused, other] = await fillBothDeferred(provider, deferreds, ['X', 'W']);
    assert.equal(other.visitorId, 'W', 'slot 1 holds W');
    const replacement = await refreshLanding(provider, deferreds, refused, 2, 'Y'); // slot 0 holds Y, origin at the start

    setOffset(100_000);
    const moved = await refreshLanding(provider, deferreds, other, 3, 'V'); // slot 1 holds V, origin at 100s

    setOffset(160_000);
    const refreshMoved = provider.refresh(moved);
    await flush();
    deferreds[4]({ visitorId: 'X' }); // diverted to Y in slot 1
    assert.equal((await refreshMoved).generation, replacement.generation);
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 0 serves fresh Y');
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 1 holds Y');
    await flush();
    assert.equal(deferreds.length, 5, 'expired in slot 1: its cooldown bars a fetch');

    setOffset(191_000); // the cooldown has lapsed
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 0 serves fresh Y');
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 1 serves stale Y');
    await flush();
    assert.equal(deferreds.length, 6, 'slot 1 re-fetches after the cooldown');
    deferreds[5]({ visitorId: 'Q' });
    await flush();
    assert.equal((await provider.get()).generation, replacement.generation, 'slot 0 still holds Y');
    assert.equal((await provider.get()).visitorId, 'Q', 'slot 1 holds the re-fetch');
  });
});

test("a swept slot inherits the starter origin, not its own previous origin", async () => {
  // Both slots hold X from the start. Refreshing it at
  // 100s lands Y in the starter slot with that origin,
  // and the sweep installs Y into slot 1 with the same
  // origin: at 160s Y is 60s old there, inside slot 1's
  // 150s age, and stays fresh. Slot 1's own previous
  // origin would make Y expired there and re-fetch.
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 200_000 }); // slot ages 200s and 150s
  await withOffsetClock(async (setOffset) => {
    const [gen1, gen2] = await fillBothDeferred(provider, deferreds, ['X', 'X']);
    assert.notEqual(gen1.generation, gen2.generation);

    setOffset(100_000);
    const fresh = await refreshLanding(provider, deferreds, gen1, 2, 'Y'); // lands in slot 0, swept into slot 1

    setOffset(160_000);
    assert.equal((await provider.get()).generation, fresh.generation, 'slot 0 holds Y');
    assert.equal((await provider.get()).generation, fresh.generation, 'slot 1 holds swept Y');
    await flush();
    assert.equal(deferreds.length, 3, 'swept Y is still fresh in slot 1: no re-fetch');
  });
});

test('a same-generation divert reinstall keeps the background stamp ownership', async () => {
  // Both slots hold Q; refreshing it lands X in both at
  // one generation and records Q as replaced by X. Both
  // slots expire: a background refresh joins slot 0's
  // expiry fill and stamps both slots, then slot 1's own
  // expiry fill lands Q and diverts back to the standing
  // X, reinstalling the same generation there. That
  // reinstall keeps the stamp token pending, so when the
  // joined fill fails, slot 1's throttle time is refunded
  // with slot 0's and both tokens are cleared. Once slot
  // 0 has moved to another id, a background refresh of X
  // fetches on slot 1 instead of reading as throttled
  // from that throttle time.
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 10_000 });
  await withOffsetClock(async (setOffset) => {
    const [gen1] = await fillBothDeferred(provider, deferreds, ['Q', 'Q']);
    const standing = await refreshLanding(provider, deferreds, gen1, 2, 'X'); // lands in slot 0, swept into slot 1

    setOffset(11_000); // both slots expired
    assert.equal((await provider.get()).generation, standing.generation, 'slot 0 serves stale X');
    await flush();
    const { refresh: joined } = await stageBackground(
      provider, deferreds, standing, 4, 'the background refresh joined the fill'); // joins slot 0's fill
    assert.equal((await provider.get()).generation, standing.generation, 'slot 1 serves stale X');
    await flush();
    deferreds[4]({ visitorId: 'Q' }); // diverted back to the standing X in slot 1
    await flush();
    deferreds[3](null); // the joined fill fails
    assert.equal((await joined).generation, standing.generation, 'the refused session stands');

    setOffset(42_000); // both slots' failure cooldowns have lapsed
    assert.equal((await provider.get()).generation, standing.generation, 'slot 0 serves stale X');
    await flush();
    deferreds[5]({ visitorId: 'Z' }); // slot 0 moves to another id
    await flush();
    const { refresh: next } = await stageBackground(
      provider, deferreds, standing, 7, 'slot 1 fetches: its throttle time was refunded');
    deferreds[6]({ visitorId: 'Y' });
    assert.equal((await next).visitorId, 'Y');
  });
});

test('a swept install within age clears the receiving slot failure cooldown', async () => {
  // Slot 0's throttle time is stamped at 100s by a
  // background refresh landing a new generation of X
  // there (its stamp token cleared on completion); slot 1
  // then comes to hold X too. Foreground refreshes fail
  // on slot 0 at 102s and on slot 1 at 103s, arming both
  // failure cooldowns. At 132s slot 0's cooldown has
  // lapsed and its refresh lands Y, sweeping Y into the
  // still-cooling slot 1 within that slot's age: the
  // install clears slot 1's cooldown. A background
  // refresh of Y at once cannot start on slot 0 (still
  // throttled from 100s) and fetches on slot 1 instead
  // of being barred by the cooldown it carried.
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 200_000 }); // slot ages 200s and 150s
  await withOffsetClock(async (setOffset) => {
    const [gen1, other] = await fillBothDeferred(provider, deferreds, ['X', 'W']);
    assert.equal(other.visitorId, 'W', 'slot 1 holds W');

    setOffset(100_000);
    const backgroundRefresh = provider.refresh(gen1, { background: true });
    await flush();
    deferreds[2]({ visitorId: 'X' }); // a new generation of X in slot 0
    const standing = await backgroundRefresh;
    assert.equal(standing.visitorId, 'X');
    assert.notEqual(standing.generation, gen1.generation);

    setOffset(101_000);
    const refreshOther = provider.refresh(other);
    await flush();
    deferreds[3]({ visitorId: 'X' }); // slot 1 comes to hold X
    assert.equal((await refreshOther).visitorId, 'X');

    setOffset(102_000);
    const failedSlot0 = provider.refresh(standing);
    await flush();
    deferreds[4](null); // slot 0's refresh fill fails: cooldown to 132s
    assert.equal((await failedSlot0).generation, standing.generation);

    setOffset(103_000);
    const failedSlot1 = provider.refresh(standing);
    await flush();
    deferreds[5](null); // slot 1's refresh fill fails: cooldown to 133s
    assert.equal((await failedSlot1).generation, standing.generation);

    setOffset(132_000); // slot 0's cooldown lapsed, slot 1 still cooling
    const fresh = await refreshLanding(provider, deferreds, standing, 6, 'Y'); // lands in slot 0, swept into slot 1

    const { refresh: next } = await stageBackground(
      provider, deferreds, fresh, 8, 'slot 1 fetches: the swept install cleared its cooldown');
    deferreds[7]({ visitorId: 'Z' });
    assert.equal((await next).visitorId, 'Z');
  });
});

test('a stamp token restamped in the same millisecond is not refunded by the earlier joined failure', async () => {
  // Both slots hold X and expire. A background refresh
  // joins slot 0's expiry fill and stamps both slots at
  // one fixed millisecond; slot 1's own fill then lands
  // Z, ending that slot's token, and a foreground fill
  // on slot 1 is joined by a later background refresh,
  // which stamps slot 1 again in the same millisecond.
  // When the earlier joined fill then fails, only the
  // slots that refresh still owns are refunded: the
  // later stamp on slot 1, token and throttle time
  // alike, stands, so the session its fill lands is
  // throttled from that time. Judging ownership by the
  // throttle time would refund the later stamp too,
  // both stamps sharing the millisecond.
  const { provider, deferreds } = deferredProvider({ maxAgeMs: 10_000 });
  await withFixedNow(1_000_000, async (setNow) => {
    const [gen1, gen2] = await fillBothDeferred(provider, deferreds, ['X', 'X']);
    setNow(1_011_000); // both slots expired
    const { joined } = await stageJoinedFill(provider, deferreds, gen1, gen2);
    deferreds[3]({ visitorId: 'Z' }); // slot 1 is replaced after it was stamped
    await flush();
    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 holds X');
    const z = await provider.get();
    assert.equal(z.visitorId, 'Z', 'slot 1 holds Z');

    const foreground = provider.refresh(z); // starts slot 1's fill
    await flush();
    const { refresh: restamped } = await stageBackground(
      provider, deferreds, z, 5, 'the later background refresh joined the foreground fill'); // joins it, stamps slot 1 again
    deferreds[2](null); // the earlier joined fill fails
    assert.equal((await joined).generation, gen1.generation, 'the refused session stands');
    deferreds[4]({ visitorId: 'W' }); // the later joined fill lands
    const fresh = await foreground;
    assert.equal(fresh.visitorId, 'W');
    assert.equal((await restamped).generation, fresh.generation);

    const { refresh: throttled } = await stageBackground(
      provider, deferreds, fresh, 5, 'no fetch: the later same-millisecond stamp was not refunded');
    assert.equal((await throttled).generation, fresh.generation, 'throttled: W itself');

    setNow(1_072_000); // 61s after the stamp: its interval has run
    const { refresh: next } = await stageBackground(
      provider, deferreds, fresh, 6, 'the next background replacement fetches');
    deferreds[5]({ visitorId: 'Y' });
    assert.equal((await next).visitorId, 'Y');
  });
});

test('a slot replaced by a new generation of the same visitor id does not refund its throttle time', async () => {
  // Both slots hold X and expire. A background refresh
  // joins slot 0's expiry fill and stamps both slots,
  // then slot 1's own expiry fill re-mints X at a new
  // generation, replacing that slot after it was
  // stamped and ending its stamp token's ownership:
  // identity is the generation, not the visitor id.
  // When the joined fill fails, slot 1's throttle time
  // is not refunded over the new generation. Once slot
  // 0 has moved to another id, a background refresh of
  // the new generation is throttled from that time and
  // fetches only once the interval has run.
  await withBothSlotsFilled(async ({ provider, deferreds, setOffset, gen1, gen2 }) => {
    setOffset(11_000); // both slots expired
    const { joined } = await stageJoinedFill(provider, deferreds, gen1, gen2);
    deferreds[3]({ visitorId: 'X' }); // slot 1 re-mints X at a new generation
    await flush();
    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 holds X');
    const reminted = await provider.get();
    assert.equal(reminted.visitorId, 'X', 'slot 1 holds the re-mint');
    assert.notEqual(reminted.generation, gen1.generation);
    assert.notEqual(reminted.generation, gen2.generation);
    deferreds[2](null); // the joined fill fails
    assert.equal((await joined).generation, gen1.generation, 'the refused session stands');

    setOffset(42_000); // slot 0's failure cooldown has lapsed
    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 serves stale X');
    await flush();
    deferreds[4]({ visitorId: 'Z' }); // slot 0 moves to another id
    await flush();
    const { refresh: throttled } = await stageBackground(
      provider, deferreds, reminted, 5, 'no fetch: the throttle time was not refunded over the re-mint');
    assert.equal((await throttled).generation, reminted.generation, 'throttled: the re-mint itself');

    setOffset(72_000); // 61s after the throttle time was stamped: it stood
    const { refresh: next } = await stageBackground(
      provider, deferreds, reminted, 6, 'the next background replacement fetches');
    deferreds[5]({ visitorId: 'Y' });
    assert.equal((await next).visitorId, 'Y');
  });
});

test('a joined failure refunds the throttle time to its previous value, not to zero', async () => {
  // Both slots hold X. A background refresh starts its
  // own fill and stamps both slots; the fill fails, so
  // the tokens are cleared and the throttle times stand
  // as the previous values. Inside that interval, a
  // later background refresh joins slot 1's expiry fill
  // (slot 0 still cooling down) and stamps both slots
  // again; that joined fill fails and refunds both
  // throttle times to the previous values, not to zero.
  // Slot 0, whose cooldown has lapsed, is therefore
  // still throttled from the first stamp and fetches
  // only once its interval has run.
  await withBothSlotsFilled(async ({ provider, deferreds, setOffset, gen1, gen2 }) => {
    const { refresh: started } = await stageBackground(
      provider, deferreds, gen1, 3, 'the background refresh started the fill'); // starts slot 0's fill, stamps both slots
    deferreds[2](null); // its own fill fails: tokens cleared, throttle times stand
    assert.equal((await started).generation, gen1.generation, 'the refused session stands');

    setOffset(29_000); // both slots expired; slot 0 still cooling down
    assert.equal((await provider.get()).generation, gen1.generation, 'slot 0 serves stale X');
    assert.equal((await provider.get()).generation, gen2.generation, 'slot 1 serves stale X');
    await flush();
    assert.equal(deferreds.length, 4, "slot 1's expiry fill is in flight");
    const { refresh: joined } = await stageBackground(
      provider, deferreds, gen1, 4, 'the background refresh joined the fill'); // joins it, stamps both slots again
    deferreds[3](null); // the joined fill fails: throttle times refunded
    assert.equal((await joined).generation, gen1.generation, 'the refused session stands');

    setOffset(45_000); // slot 0's cooldown has lapsed; the first throttle time has not
    const { refresh: throttled } = await stageBackground(
      provider, deferreds, gen1, 4, 'no fetch: the refund restored the previous throttle time');
    assert.equal((await throttled).generation, gen1.generation, 'throttled: the refused session itself');

    setOffset(61_000); // the first throttle interval has run
    const { refresh: next } = await stageBackground(
      provider, deferreds, gen1, 5, 'the next background replacement fetches');
    deferreds[4]({ visitorId: 'Y' });
    assert.equal((await next).visitorId, 'Y');
  });
});

test('a background replacement can start exactly one throttle interval after the stamp', async () => {
  // One slot. The background refresh starts its own
  // fill at the stamp time and it fails, keeping its
  // throttle time. One millisecond before the interval
  // has run a further background refresh fetches
  // nothing; exactly one interval after the stamp it
  // starts.
  const { provider, deferreds } = deferredProvider({ poolSize: 1, maxAgeMs: 3_600_000 });
  await withFixedNow(1_000_000, async (setNow) => {
    const refused = await fillOneDeferred(provider, deferreds, 'X');
    const { refresh: started } = await stageBackground(
      provider, deferreds, refused, 2, 'the background refresh started the fill'); // stamps the slot, starts the fill
    deferreds[1](null); // its own fill fails: token cleared, throttle time kept
    assert.equal((await started).generation, refused.generation, 'the refused session stands');

    setNow(1_059_999); // 1ms before the throttle interval has run
    const { refresh: throttled } = await stageBackground(
      provider, deferreds, refused, 2, 'no fetch inside the throttle interval');
    assert.equal((await throttled).generation, refused.generation, 'throttled: the refused session itself');

    setNow(1_060_000); // exactly one interval after the stamp
    const { refresh: next } = await stageBackground(
      provider, deferreds, refused, 3, 'the background replacement starts at exactly one interval');
    deferreds[2]({ visitorId: 'Y' });
    assert.equal((await next).visitorId, 'Y');
  });
});
