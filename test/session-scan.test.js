'use strict';
// Session tests: replacement lookup, empty-slot fills and the
// plain-spelling token scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const { sameSession } = require('../src/session');

const { waitFor } = require('../test-helpers/common');
const { makeProvider, flush, fillBothSlots, homepageSession, homepageBody, homepageChunks } = require('../test-helpers/session');

test('a forced replacement of both matching slots spends one homepage fetch', async () => {
  // Same visitor id in both slots: one forced fetch replaces
  // both, leaving no copy of the refused session in the pool.
  const queue = [
    { visitorId: 'same' },
    { visitorId: 'same' },
    { visitorId: 'fresh' },
  ];
  let fetches = 0;
  const provider = makeProvider(async () => queue[fetches++], { maxAgeMs: 3_600_000 });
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
  const failing = makeProvider(async () => failQueue[failFetches++], { maxAgeMs: 3_600_000 });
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
  const provider = makeProvider(async () => queue[fetches++], { maxAgeMs: 3_600_000 });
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
  const provider = makeProvider(async () => {
    const n = ++fetches;
    if (n === 2) await gate; // slot 1's homepage fetch hangs
    return { visitorId: `s${n}` };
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

test('VISITOR_DATA escapes are not decoded: a backslash token is unusable', async (t) => {
  // Only the plain spelling is read. A token containing a
  // backslash would need escape decoding to mean what it
  // states, so it is a failed fetch, not a literal token;
  // the first pair still decides and later pairs are unread.
  const escaped = await homepageBody(t,
    '<script>{"VISITOR_DATA":"vis\\u0069tor\\/a\\\\b"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>'
  );
  assert.equal(escaped, null);
  const quotedFirst = await homepageBody(t,
    '<script>{"VISITOR_DATA":"bad\\"token"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>'
  );
  assert.equal(quotedFirst, null);
  const plainBackslash = await homepageBody(t,
    '<script>{"VISITOR_DATA":"visitor\\\\id"}</script>'
  );
  assert.equal(plainBackslash, null);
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
  const provider = makeProvider(async () => {
    const n = ++calls;
    if (n === 1) {
      await gate;
      return { visitorId: 's1' };
    }
    return { visitorId: 's2' };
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
  const provider = makeProvider(async () => {
    calls++;
    return null;
  });
  assert.equal(await provider.get(), null);
  assert.equal(calls, 2, 'both candidates were tried');
  // Each failed slot is in its failure cooldown: the next
  // request answers session-less without another homepage fetch.
  assert.equal(await provider.get(), null);
  assert.equal(calls, 2, 'cooling slots are not retried');
});

test('VISITOR_DATA is read in the plain spelling only, however fragmented', async (t) => {
  // Each chunk is scanned as it lands, so a scan runs
  // mid-pair; the plain pair split across chunks is still
  // read whole.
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
    const session = await homepageChunks(t, parts);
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

test('the homepage fetch sends the pinned browser user agent', async (t) => {
  // The user agent is part of the session's identity: pin its
  // identifying parts (platform, engine, Chrome version) as
  // the real homepage fetch puts them on the wire, so they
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
  assert.match(
    requestText,
    /^User-Agent: Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 .*Chrome\/131\.0\.0\.0 Safari\/537\.36\r$/m,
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
