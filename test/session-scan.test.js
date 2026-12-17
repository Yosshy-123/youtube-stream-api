'use strict';
// Session tests: replacement chains, empty-slot fills and token
// decoding shapes.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionProvider, sameSession } = require('../src/session');
const https = require('https');
const net = require('net');
const zlib = require('zlib');

const { flush, fillBothSlots } = require('../test-helpers/session');

test('the replacement chain follows repeated visitor ids without cycling', async () => {
  // Visitor ids repeat across generations (a -> b -> a -> b):
  // following the chain from the oldest generation, and from a
  // generation-less session, must terminate at the session now
  // in the pool instead of looping over the repeated ids.
  const ids = ['a', 'b', 'a', 'b', 'c'];
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({ visitorId: ids[fetches], cookie: `c${++fetches}` }),
  });
  const a1 = await provider.get();
  const b2 = await provider.refresh(a1);
  const a3 = await provider.refresh(b2);
  const b4 = await provider.refresh(a3);
  assert.equal((await provider.refresh(a1)).generation, b4.generation, 'oldest generation chains to the pool');
  assert.equal((await provider.refresh({ visitorId: 'a' })).generation, b4.generation);
  assert.equal(fetches, 4, 'chain answers spend no homepage fetch');
  const c5 = await provider.refresh(b4);
  assert.equal((await provider.refresh(a1)).generation, c5.generation);
  assert.equal((await provider.refresh({ visitorId: 'b' })).generation, c5.generation);
  assert.equal(fetches, 5);
});

test('a background refresh that cannot fetch inside the failure cooldown refunds the throttle', async () => {
  let offset = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + offset;
  try {
    const queue = [
      { visitorId: 's1', cookie: 'c1' },
      null, // the forced replacement fails: slot enters its 30s cooldown
      { visitorId: 's2', cookie: 'c2' },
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
    { visitorId: 's1', cookie: 'c1' }, // slot 0
    { visitorId: 's2', cookie: 'c2' }, // slot 1
    null, // replacing s1 fails: slot 0 enters its failure cooldown, still holding s1
    { visitorId: 's1', cookie: 'cB' }, // replacing s2 mints the same id in slot 1
    { visitorId: 'fresh', cookie: 'cF' },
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
    { visitorId: 'same', cookie: 'cA' },
    { visitorId: 'same', cookie: 'cB' },
    { visitorId: 'fresh', cookie: 'cF' },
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
    { visitorId: 'same', cookie: 'cA' },
    { visitorId: 'same', cookie: 'cB' },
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
    { visitorId: 's1', cookie: 'c1' }, // slot 0
    { visitorId: 's2', cookie: 'c2' }, // slot 1
    null, // replacing s1 fails: slot 0 enters its failure cooldown, still holding s1
    { visitorId: 's1', cookie: 'cB' }, // replacing s2 mints the same id in slot 1
    { visitorId: 'fresh', cookie: 'cF' },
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
      return { visitorId: `s${n}`, cookie: `c${n}` };
    },
  });
  assert.equal((await provider.get()).visitorId, 's1');
  // Slot 1 is empty and its fill is hanging: the working session
  // answers now, not after the fill's 15s cap.
  const started = Date.now();
  assert.equal((await provider.get()).visitorId, 's1');
  assert.ok(Date.now() - started < 1_000, 'substitute answered without waiting for the fill');
  release();
  await flush();
  assert.equal((await provider.get()).visitorId, 's1');
  assert.equal((await provider.get()).visitorId, 's2', 'slot 1 landed in the background');
  assert.equal(fetches, 2);
});

test('VISITOR_DATA JSON escapes are decoded before the token is used', async (t) => {
  async function homepageSession(body) {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('data', () => {
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
        );
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => {
      for (const sock of sockets) sock.destroy();
      server.close();
    });
    const agent = new https.Agent({ keepAlive: false });
    agent.createConnection = (options, cb) => {
      const socket = net.connect(server.address().port, '127.0.0.1', () => cb(null, socket));
      socket.on('error', () => {});
    };
    t.after(() => agent.destroy());
    return createSessionProvider({ agent, poolSize: 1, maxAgeMs: 60_000 }).get();
  }
  // \uXXXX, \/ and \\ spellings decode to the real token.
  const escaped = await homepageSession(
    '<script>{"VISITOR_DATA":"vis\\u0069tor\\/a\\\\b"}</script>'
  );
  assert.equal(escaped.visitorId, 'visitor/a\\b');
  // An escaped quote does not end the token early: the whole
  // decoded token is the answer, not the part before the quote.
  const quotedFirst = await homepageSession(
    '<script>{"VISITOR_DATA":"bad\\"token"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>'
  );
  assert.equal(quotedFirst.visitorId, 'bad"token');
  // A malformed escape is not a usable token either.
  const malformedFirst = await homepageSession(
    '<script>{"VISITOR_DATA":"bad\\xtoken"}</script><script>{"VISITOR_DATA":"visitor-ok2"}</script>'
  );
  assert.equal(malformedFirst.visitorId, 'visitor-ok2');
});

test('with every slot empty, a failed fill tries the next slot before answering null', async () => {
  let calls = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 60_000,
    fetchImpl: async () => {
      calls++;
      return calls === 1 ? null : { visitorId: 's2', cookie: 'c2' };
    },
  });
  assert.equal((await provider.get()).visitorId, 's2');
  assert.equal(calls, 2);
});

test('VISITOR_DATA whitespace around the colon is accepted, however fragmented', async (t) => {
  async function homepageChunks(parts, delayMs = 2) {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('data', async () => {
        socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
        for (let i = 0; i < parts.length; i++) {
          socket.write(`${Buffer.byteLength(parts[i]).toString(16)}\r\n${parts[i]}\r\n`);
          if (i + 1 < parts.length) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
        }
        socket.end('0\r\n\r\n');
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => {
      for (const s of sockets) s.destroy();
      server.close();
    });
    const agent = new https.Agent({ keepAlive: false });
    agent.createConnection = (options, cb) => {
      const socket = net.connect(server.address().port, '127.0.0.1', () => cb(null, socket));
      socket.on('error', () => {});
    };
    t.after(() => agent.destroy());
    return createSessionProvider({ agent, poolSize: 1, maxAgeMs: 60_000 }).get();
  }
  // The 9,000-byte filler puts the pair past the 8,192-byte scan
  // threshold, so the text before it is dropped and the
  // keep-overlap logic — not the end-of-body scan — must hold the
  // pair across each split. The 300ms delay between parts also
  // passes the scan's 250ms deferral, so a scan runs mid-pair.
  const filler = 'x'.repeat(9_000);
  for (const [parts, expected] of [
    [
      [
        filler,
        '<script>{"VISITOR_DA',
        'TA" ',
        ':',
        ' "visitor-boundary-',
        'key"}</script>',
      ],
      'visitor-boundary-key',
    ],
    [
      [filler, '<script>{"VISITOR_DATA"\t', '\n:\t', '"visitor-boundary-ws"}</script>'],
      'visitor-boundary-ws',
    ],
    [
      [filler, '<script>{"VISITOR_DATA" : "visitor-boundary-', 'token"}</script>'],
      'visitor-boundary-token',
    ],
  ]) {
    const session = await homepageChunks(parts, 300);
    assert.equal(session?.visitorId, expected, JSON.stringify(parts).slice(0, 80));
  }
  for (const [parts, expected] of [
    [['<script>{"VISITOR_DATA" : "visitor-spaced"}</script>'], 'visitor-spaced'],
    [['<script>{"VISITOR_DATA"\n:\t"visitor-tabs"}</script>'], 'visitor-tabs'],
    [
      [filler, '<script>{"VISITOR_DATA" ', ':', ' "visitor-split-colon"}</script>'],
      'visitor-split-colon',
    ],
    [
      [filler, '<script>{"VISITOR_DATA"', ' \n ', ': "visitor-split-ws"}</script>'],
      'visitor-split-ws',
    ],
    [
      [filler, '<script>{"VISITOR_DATA" : "visitor-split-token', '"}</script>'],
      'visitor-split-token',
    ],
    // An unusable spaced match is skipped like an unspaced one.
    [
      ['<script>{"VISITOR_DATA" : "has space"}</script><script>{"VISITOR_DATA" : "visitor-after"}</script>'],
      'visitor-after',
    ],
  ]) {
    const session = await homepageChunks(parts);
    assert.equal(session?.visitorId, expected, JSON.stringify(parts).slice(0, 80));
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
      pending.shift()({ visitorId: 'visitor-a', cookie: 'c1' });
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
      pending.shift()({ visitorId: 'visitor-b', cookie: 'c2' });
      assert.equal((await bg3).visitorId, 'visitor-b');
    }

    // Two joiners on a fill a background refresh started: that
    // starter's stamp is what the throttle counts from.
    {
      const { provider, pending, fetches } = pendingProvider();
      const first = provider.get();
      await flush();
      pending.shift()({ visitorId: 'visitor-a', cookie: 'c1' });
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
      pending.shift()({ visitorId: 'visitor-b', cookie: 'c2' });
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
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      requestText += chunk;
      if (!requestText.includes('\r\n\r\n')) return;
      const body = '<script>{"VISITOR_DATA":"visitor-ua"}</script>';
      socket.end(
        `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
      );
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (options, cb) => {
    const socket = net.connect(server.address().port, '127.0.0.1', () => cb(null, socket));
    socket.on('error', () => {});
  };
  t.after(() => agent.destroy());
  const provider = createSessionProvider({ agent, poolSize: 1, maxAgeMs: 60_000 });
  assert.equal((await provider.get()).visitorId, 'visitor-ua');
  assert.ok(
    requestText.includes(
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36\r\n'
    ),
    `pinned user agent sent, got request: ${requestText}`
  );
});

test('sameSession judges identity by generation, falling back to visitor id', () => {
  // Generations decide when both sides carry one: the same
  // visitor id with fresh cookies is a replaced session.
  assert.equal(
    sameSession({ visitorId: 'v1', generation: 1 }, { visitorId: 'v1', generation: 2 }),
    false
  );
  assert.equal(
    sameSession({ visitorId: 'v1', generation: 1 }, { visitorId: 'v2', generation: 1 }),
    true
  );
  // A generation-less side falls back to the visitor id.
  assert.equal(sameSession({ visitorId: 'v1' }, { visitorId: 'v1', generation: 3 }), true);
  assert.equal(sameSession({ visitorId: 'v1' }, { visitorId: 'v2' }), false);
  assert.equal(sameSession(null, { visitorId: 'v1' }), false);
  assert.equal(sameSession({ visitorId: 'v1' }, null), false);
  assert.equal(sameSession({}, {}), false, 'no visitor id on either side is not a match');
});
