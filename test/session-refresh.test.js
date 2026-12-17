'use strict';
// Session tests: background replacement, throttling refunds and
// the VISITOR_DATA token scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionProvider } = require('../src/session');
const https = require('https');
const net = require('net');
const zlib = require('zlib');

const { fillBothSlots } = require('../test-helpers/session');

test('an expired session whose re-fetch fails stays in use', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 5,
    fetchImpl: async () => (++fetches === 1 ? { visitorId: 's1', cookie: 'c1' } : null),
  });
  assert.equal((await provider.get()).visitorId, 's1');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal((await provider.get()).visitorId, 's1', 'stale served while re-fetching');
  await new Promise((r) => setTimeout(r, 20)); // background re-fetch fails
  assert.equal((await provider.get()).visitorId, 's1', 'old session still used after the failure');
  // The refusal-retry path likewise hands the old session back.
  assert.equal((await provider.refresh({ visitorId: 's1' })).visitorId, 's1');
});

test('VISITOR_DATA scan verifies matches in order and takes the first usable one', async (t) => {
  async function homepageSession(body, headers = '') {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('data', () => {
        socket.end(
          `HTTP/1.1 200 OK\r\n${headers}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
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
    return createSessionProvider({ agent, poolSize: 1, maxAgeMs: 60_000 }).get();
  }
  // First match over-long, second usable: the second wins.
  const overLongFirst = await homepageSession(
    `<script>{"VISITOR_DATA":"${'x'.repeat(600)}"}</script><script>{"VISITOR_DATA":"visitor-second"}</script>`
  );
  assert.equal(overLongFirst.visitorId, 'visitor-second');
  // First match with unusable characters, second usable.
  const badCharsFirst = await homepageSession(
    '<script>{"VISITOR_DATA":"has space"}</script><script>{"VISITOR_DATA":"visitor-ok"}</script>'
  );
  assert.equal(badCharsFirst.visitorId, 'visitor-ok');
  // First usable match wins over later ones.
  const firstUsable = await homepageSession(
    '<script>{"VISITOR_DATA":"visitor-first"}</script><script>{"VISITOR_DATA":"visitor-later"}</script>'
  );
  assert.equal(firstUsable.visitorId, 'visitor-first');
  // More decoder stages than the cap: a failed fetch, not a crash.
  let body = Buffer.from('<script>{"VISITOR_DATA":"visitor-deep"}</script>');
  for (let i = 0; i < 4; i++) body = zlib.gzipSync(body);
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.end(
        Buffer.concat([
          Buffer.from(
            `HTTP/1.1 200 OK\r\nContent-Encoding: gzip, gzip, gzip, gzip\r\nContent-Length: ${body.length}\r\n\r\n`
          ),
          body,
        ])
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
  assert.equal(await createSessionProvider({ agent, poolSize: 1, maxAgeMs: 60_000 }).get(), null);
});

test('replacement history is capped: old replacements are forgotten, recent ones answer', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({ visitorId: `s${++fetches}`, cookie: 'c' }),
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

test('incremental token scan: split prefix, split unusable matches, over-long token first', async (t) => {
  async function homepageChunks(parts) {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('data', async () => {
        socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
        for (const part of parts) {
          socket.write(`${Buffer.byteLength(part).toString(16)}\r\n${part}\r\n`);
          await new Promise((r) => setTimeout(r, 2));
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

  // The prefix itself arrives a character at a time, after an
  // unusable match split across chunks: the usable token wins.
  const splitPrefix = await homepageChunks([
    'x'.repeat(2_000),
    '<script>{"VISITOR_DATA":"has space',
    '"}</script><script>{',
    ...'"VISITOR_DATA":"'.split(''),
    'visitor-split',
    '"}</script>',
  ]);
  assert.equal(splitPrefix.visitorId, 'visitor-split');

  // An over-long token, unterminated for several chunks, is
  // skipped once it ends; the usable token after it wins.
  const overLong = await homepageChunks([
    '<script>{"VISITOR_DATA":"',
    'x'.repeat(300),
    'x'.repeat(300),
    '"}</script><script>{"VISITOR_DATA":"visitor-after-long"}</script>',
  ]);
  assert.equal(overLong.visitorId, 'visitor-after-long');

  // An empty token is not a match; a token at the length cap,
  // split across chunks, is.
  const atCap = 'y'.repeat(512);
  const capped = await homepageChunks([
    '<script>{"VISITOR_DATA":""}</script><script>{"VISITOR_DATA":"',
    atCap.slice(0, 200),
    atCap.slice(200),
    '"}</script>',
  ]);
  assert.equal(capped.visitorId, atCap);
});

test('a small non-200 homepage body is drained, not destroyed; a large one destroys', async (t) => {
  async function homepageStatus(body) {
    const sockets = new Set();
    let sawEnd = false;
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('end', () => {
        sawEnd = true;
      });
      socket.resume();
      socket.once('data', () => {
        socket.write(
          `HTTP/1.1 503 Service Unavailable\r\nContent-Length: ${body.length}\r\n\r\n`
        );
        socket.write(body);
        // Keep the socket open: only the client's drain decision
        // (reuse vs destroy) can end it.
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => {
      for (const s of sockets) s.destroy();
      server.close();
    });
    const agent = new https.Agent({ keepAlive: true });
    agent.createConnection = (options, cb) => {
      const socket = net.connect(server.address().port, '127.0.0.1', () => cb(null, socket));
      socket.on('error', () => {});
    };
    t.after(() => agent.destroy());
    const provider = createSessionProvider({ agent, poolSize: 1, maxAgeMs: 60_000 });
    assert.equal(await provider.get(), null);
    await new Promise((r) => setTimeout(r, 200));
    return sawEnd;
  }
  assert.equal(await homepageStatus(Buffer.from('no')), false, 'small error body drained for reuse');
  assert.equal(
    await homepageStatus(Buffer.alloc(65_537, 0x61)),
    true,
    'over-cap error body destroys the socket'
  );
});

test('VISITOR_DATA scan finds a nested usable token after an unusable one, however fragmented', async (t) => {
  // The unusable outer token's closing quote is the nested
  // token's opening quote. Skipping past that quote would lose
  // the nested match in a whole-body scan while keeping it when
  // a chunk boundary lands there; the answer must not depend on
  // the fragmentation.
  const bodies = [
    '<script>{"VISITOR_DATA":"bad token "VISITOR_DATA":"visitor-nested"}</script>',
    `<script>{"VISITOR_DATA":"${'x'.repeat(600)}"VISITOR_DATA":"visitor-after-long"}</script>`,
  ];
  const expected = ['visitor-nested', 'visitor-after-long'];
  let requestCount = 0;
  const chunkSizes = [Infinity, 1, 2, 3, 7];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('data', async () => {
      const n = requestCount++;
      const body = bodies[Math.floor(n / chunkSizes.length)];
      const chunkSize = chunkSizes[n % chunkSizes.length];
      socket.write(
        `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`
      );
      for (let i = 0; i < body.length; i += chunkSize) {
        socket.write(body.slice(i, i + chunkSize));
        await new Promise((r) => setImmediate(r));
      }
      socket.end();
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
  for (let b = 0; b < bodies.length; b++) {
    for (const chunkSize of chunkSizes) {
      const provider = createSessionProvider({ agent, poolSize: 1, maxAgeMs: 60_000 });
      const session = await provider.get();
      assert.equal(
        session?.visitorId,
        expected[b],
        `body ${b} in ${chunkSize === Infinity ? 'one chunk' : `${chunkSize}-byte chunks`}`
      );
    }
  }
});

test('an escaped VISITOR_DATA inside an over-long token is never picked up, however fragmented', async (t) => {
  // The nested spelling is escaped inside the outer token, so it
  // is token text, not a key: the usable token after the outer
  // one is the answer. A chunk boundary cutting the backslash
  // off the nested quote -- or landing anywhere else in the
  // nested spelling -- must not change that, whether the scan
  // has already entered its over-long discard state or is still
  // holding the token from its key.
  async function homepageParts(parts) {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('data', async () => {
        socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
        for (const part of parts) {
          socket.write(`${Buffer.byteLength(part).toString(16)}\r\n${part}\r\n`);
          await new Promise((r) => setTimeout(r, 2));
        }
        socket.end('0\r\n\r\n');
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

  const nested = '\\"VISITOR_DATA\\":\\"visitor-inside\\"';
  // The 9,000-byte runs push each part past the scan's
  // accumulation threshold, so a scan really runs on the first
  // part before the second arrives instead of the whole body
  // being judged at its end. In the first body the token is
  // already over-long when the nested spelling arrives (the
  // discard state); in the second it is still within the
  // still-usable raw bound and held from its key, crossing into
  // over-long only after the nested spelling.
  const bodies = [
    {
      body:
        `<script>{"VISITOR_DATA":"${'x'.repeat(9_000)}${nested}${'y'.repeat(9_000)}"}</script>` +
        '<script>{"VISITOR_DATA":"visitor-after"}</script>',
      expected: 'visitor-after',
    },
    {
      body:
        `${'x'.repeat(9_000)}<script>{"VISITOR_DATA":"${'y'.repeat(2_000)}${nested}` +
        `${'z'.repeat(9_000)}"}</script><script>{"VISITOR_DATA":"visitor-after-2"}</script>`,
      expected: 'visitor-after-2',
    },
  ];
  for (const { body, expected } of bodies) {
    const nestedAt = body.indexOf(nested);
    assert.notEqual(nestedAt, -1);
    // Whole body, then splits at the nested spelling: before
    // its backslash, between the backslash and the quote it
    // escapes (both ends of the spelling), inside the key word,
    // and just past the spelling.
    const splits = [
      null,
      nestedAt,
      nestedAt + 1,
      nestedAt + 10,
      nestedAt + nested.length - 1,
      nestedAt + nested.length,
    ];
    for (const split of splits) {
      const parts = split === null ? [body] : [body.slice(0, split), body.slice(split)];
      const session = await homepageParts(parts);
      assert.equal(
        session?.visitorId,
        expected,
        `split ${split === null ? 'none (whole body)' : `at ${split}`}: ` +
          'the escaped nested token is not the answer'
      );
    }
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
      { visitorId: 's1', cookie: 'c1' },
      { visitorId: 's2', cookie: 'c2' },
      { visitorId: 'same', cookie: 'cA' },
      { visitorId: 'same', cookie: 'cB' },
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
      { visitorId: 's1', cookie: 'c1' },
      { visitorId: 's2', cookie: 'c2' },
      { visitorId: 'same', cookie: 'cA' },
      { visitorId: 'same', cookie: 'cB' },
      { visitorId: 'fresh', cookie: 'cF' },
      { visitorId: 'extra', cookie: 'cX' },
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
      { visitorId: 's1', cookie: 'c1' },
      { visitorId: 's2', cookie: 'c2' },
      { visitorId: 'same', cookie: 'cA' },
      { visitorId: 'same', cookie: 'cB' },
      'gated-null',
      { visitorId: 'other', cookie: 'cO' },
      { visitorId: 'probe-fresh', cookie: 'cP' },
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

