'use strict';
// Session tests: forced replacement, the empty-slot
// substitute and parallel fills, and the plain-spelling
// token scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const { sameSession } = require('../src/session');

const { flush, realSleep, waitFor } = require('../test-helpers/common');
const { makeProvider, queuedProvider, fillBothSlots, homepageSession, homepageBody, homepageChunks } = require('../test-helpers/session');

test('a forced replacement of both matching slots spends one homepage fetch', async () => {
  // Same visitor id in both slots: one forced fetch replaces
  // both, leaving no copy of the refused session in the pool.
  const { provider, queue } = queuedProvider(['same', 'same', 'fresh'], { maxAgeMs: 3_600_000 });
  const [first] = await fillBothSlots(provider);
  const fresh = await provider.refresh(first);
  assert.equal(fresh.visitorId, 'fresh');
  assert.equal(queue.length, 0, 'one homepage fetch for both matching slots');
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
  const { provider: failing, queue: failQueue } = queuedProvider(['same', 'same', null], { maxAgeMs: 3_600_000 });
  const [failFirst, failSecond] = await fillBothSlots(failing);
  assert.notEqual(failFirst.generation, failSecond.generation);
  const answer = await failing.refresh(failFirst);
  assert.equal(answer.generation, failFirst.generation, 'no landing: the refused session stands');
  assert.equal(failQueue.length, 0, 'the failed replacement also spent one fetch');
  const stillHeld = [(await failing.get()).generation, (await failing.get()).generation];
  assert.deepEqual(stillHeld, [failFirst.generation, failSecond.generation], 'neither slot was overwritten');
});

test('a forced replacement prefers a matching slot that can fetch over a cooling one', async () => {
  const { provider, queue } = queuedProvider([
    's1', // slot 0
    's2', // slot 1
    null, // replacing s1 fails: slot 0 enters its failure cooldown, still holding s1
    's1', // replacing s2 mints the same id in slot 1
    'fresh',
  ], { maxAgeMs: 3_600_000 });
  const [s1, s2] = await fillBothSlots(provider);
  assert.equal((await provider.refresh(s1)).generation, s1.generation);
  assert.equal((await provider.refresh(s2)).visitorId, 's1');
  // Both slots hold s1, slot 0 cooling down: the shared forced
  // replacement runs on slot 1.
  const fresh = await provider.refresh(s1);
  assert.equal(fresh.visitorId, 'fresh');
  assert.equal(queue.length, 0, 'one homepage fetch, on the slot that could fetch');
  const held = [(await provider.get()).generation, (await provider.get()).generation];
  assert.deepEqual(held, [fresh.generation, fresh.generation], 'both slots hold the replacement');
});

test('an empty slot answers with the substitute at once instead of waiting for its fill', async () => {
  let fetches = 0;
  const { promise: gate, resolve: release } = Promise.withResolvers();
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
  for (const [label, body] of [
    ['escaped', '<script>{"VISITOR_DATA":"vis\\u0069tor\\/a\\\\b"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>'],
    ['quoted-first', '<script>{"VISITOR_DATA":"bad\\"token"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>'],
    ['plain-backslash', '<script>{"VISITOR_DATA":"visitor\\\\id"}</script>'],
  ]) assert.equal(await homepageBody(t, body), null, label);
});

test('with every slot empty, the candidate fills run in parallel', async () => {
  // Both fills start before either settles: a hanging picked
  // slot does not stack its fetch cap in front of the other
  // slot's, and the first session to land answers while the
  // hanging fill runs on into its own slot. A concurrent first
  // get() joins the same fills and is answered by that same
  // first session, not by one of its own.
  let calls = 0;
  const { promise: gate, resolve: releaseFirst } = Promise.withResolvers();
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
    // Whitespace around the colon is not the plain spelling:
    // no session is read from it.
    [['<script>{"VISITOR_DATA" : "visitor-spaced"}</script>'], null],
    [['<script>{"VISITOR_DATA"\n:\t"visitor-tabs"}</script>'], null],
    [[filler, '<script>{"VISITOR_DATA" ', ':', ' "visitor-split-colon"}</script>'], null],
    [[filler, '<script>{"VISITOR_DATA"', ' \n ', ': "visitor-split-ws"}</script>'], null],
  ]) {
    const session = await homepageChunks(t, parts);
    assert.equal(
      session === null ? null : session.visitorId,
      expected,
      JSON.stringify(parts).slice(0, 80)
    );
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
    /^User-Agent: Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/131\.0\.0\.0 Safari\/537\.36\r$/m,
    `pinned user agent sent, got request: ${requestText}`
  );
  assert.match(requestText, /^GET \/ HTTP\/1\.1\r$/m, `request line, got: ${requestText}`);
  assert.match(requestText, /^Host: www\.youtube\.com\r$/m);
  assert.match(requestText, /^Accept-Language: en-US,en;q=0\.9\r$/m);
  assert.match(requestText, /^Accept-Encoding: gzip\r$/m);
  assert.doesNotMatch(requestText, /^(Cookie|X-Goog-Visitor-Id):/m);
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
  // No generation on either side is not an identity.
  assert.equal(sameSession({ visitorId: 'v1' }, { visitorId: 'v1' }), false);
  assert.equal(sameSession({ visitorId: 'v1', generation: null }, { visitorId: 'v1', generation: null }), false);
});

test('a token character split across homepage chunks is read whole', async (t) => {
  // The token's é arrives as its two UTF-8 bytes in separate
  // chunks; the scan must not corrupt it into a replacement
  // character (which would make the token unusable).
  const head = Buffer.from('<script>{"VISITOR_DATA":"visitor-');
  const tail = Buffer.from('"}</script>');
  const session = await homepageSession(t, async (socket) => {
    socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
    for (const part of [head, Buffer.from([0xc3]), Buffer.from([0xa9]), tail]) {
      socket.write(`${part.length.toString(16)}\r\n`);
      socket.write(part);
      socket.write('\r\n');
      await realSleep(2);
    }
    socket.end('0\r\n\r\n');
  });
  assert.equal(session.visitorId, 'visitor-é');
});

test('a found token stops the homepage download instead of reading the rest', async (t) => {
  // The token chunk lands and the socket then stays open with
  // no terminating chunk: the session resolves from that
  // chunk alone, and the request socket is torn down rather
  // than drained to the end of the page.
  let serverSawEnd = false;
  const session = await homepageSession(t, (socket) => {
    socket.on('end', () => {
      serverSawEnd = true;
    });
    socket.resume();
    const body = '<script>{"VISITOR_DATA":"visitor-early-stop"}</script>';
    socket.write(
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n' +
        `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n`
    );
    // No terminating chunk: the rest of the page never comes.
  });
  assert.equal(session.visitorId, 'visitor-early-stop');
  await waitFor(() => serverSawEnd, 'the download to be stopped, not drained');
});

test('a token completing at the scan limit is accepted; one straddling it is not', async (t) => {
  // The scan cap is 512KiB raw and decoded alike. A pair
  // whose closing quote is the last byte inside the cap is
  // accepted even though the page runs past it; a pair cut by
  // the cap itself is a failed fetch.
  const pair = '{"VISITOR_DATA":"visitor-at-cap"}';
  const cap = 512 * 1024;
  // One byte past the old filler: the closing quote (the
  // pair's second-to-last byte) is exactly the cap's last
  // byte, and the trailing } already lies outside it.
  const atCap = 'x'.repeat(cap - pair.length + 1) + pair + 'x'.repeat(10_000);
  const accepted = await homepageBody(t, atCap);
  assert.equal(accepted.visitorId, 'visitor-at-cap');

  // One byte further and the closing quote itself is the
  // first byte outside the cap: the token never completes
  // inside the scanned span.
  const justPast = 'x'.repeat(cap - pair.length + 2) + pair + 'x'.repeat(10_000);
  const refused = await homepageBody(t, justPast);
  assert.equal(refused, null);

  const straddling = 'x'.repeat(cap - 10) + pair + 'x'.repeat(10_000);
  assert.equal(await homepageBody(t, straddling), null);
});

test('the pair and the token are read whole across one-character chunks', async (t) => {
  // Every character lands in its own chunk: the pair is
  // completed from the retained tail and the token is joined
  // from its per-chunk parts, closing quote included.
  const session = await homepageChunks(t, [...'{"VISITOR_DATA":"visitor-one-char"}']);
  assert.equal(session.visitorId, 'visitor-one-char');
});

test('a long unclosed token in small chunks is scanned in linear time', async (t) => {
  // An unclosed token delivered as 8-byte chunks, at two
  // sizes under the 512KiB scan cap. Searching only each new
  // chunk grows with the token; searching a token
  // re-concatenated per chunk would flatten the whole token
  // every chunk and grow with its square. The harness CPU
  // (one setImmediate write per frame, in this process) is
  // counted too and also grows with the token, so the
  // doubling ratio separates the two shapes without an
  // absolute bound that a slower runner would break. The
  // fetch itself still answers session-less, as an unclosed
  // token is no token.
  const scanCpuMs = async (frames) => {
    const cpuBefore = process.cpuUsage();
    const session = await homepageSession(t, async (socket) => {
      socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
      const head = '{"VISITOR_DATA":"';
      socket.write(`${head.length.toString(16)}\r\n${head}\r\n`);
      const frame = '8\r\nxxxxxxxx\r\n';
      for (let i = 0; i < frames; i++) {
        socket.write(frame);
        // Yield so each frame lands as its own chunk instead of
        // coalescing into one large delivery.
        await new Promise((r) => setImmediate(r));
      }
      socket.end('0\r\n\r\n');
    });
    assert.equal(session, null);
    const cpu = process.cpuUsage(cpuBefore);
    return (cpu.user + cpu.system) / 1_000;
  };
  const halfMs = await scanCpuMs(31_000);
  const fullMs = await scanCpuMs(62_000);
  assert.ok(
    fullMs < halfMs * 3,
    `scan CPU ${Math.round(halfMs)}ms -> ${Math.round(fullMs)}ms on doubling stays linear, not quadratic`
  );
});
