'use strict';
// Session pool tests: rotation, refresh/throttle, failure cooldown
// and the real homepage fetch against stub sockets.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionProvider } = require('../src/session');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const { mock } = require('node:test');
const { stubFetch, flush, fillBothSlots } = require('../test-helpers/session');

test('pool rotates sessions round-robin and caches them', async () => {
  const provider = createSessionProvider({ agent: null, poolSize: 2, maxAgeMs: 60_000, fetchImpl: stubFetch() });
  assert.equal((await provider.get()).visitorId, 's1');
  // Slot 1 is still empty: its session is not waited for while
  // slot 0 holds one — the substitute answers at once and slot 1
  // fills in the background.
  assert.equal((await provider.get()).visitorId, 's1');
  await flush();
  assert.equal((await provider.get()).visitorId, 's1'); // cached, no new fetch
  assert.equal((await provider.get()).visitorId, 's2'); // slot 1 landed behind the substitute
});

test('refresh replaces only the refused session', async () => {
  const provider = createSessionProvider({ agent: null, poolSize: 2, maxAgeMs: 60_000, fetchImpl: stubFetch() });
  const s1 = await provider.get();
  const s2 = await provider.get();
  const fresh = await provider.refresh(s1);
  assert.equal(fresh.visitorId, 's3');
  assert.equal((await provider.get()).visitorId, 's3'); // slot 0 now holds the fresh one
  assert.equal((await provider.get()).visitorId, 's2'); // the other session is untouched
});

test('a stale session is served while its replacement is fetched in the background', async () => {
  const provider = createSessionProvider({ agent: null, poolSize: 1, maxAgeMs: 5, fetchImpl: stubFetch() });
  assert.equal((await provider.get()).visitorId, 's1');
  const staleDeadline = Date.now() + 10_000;
  while (Date.now() < staleDeadline) {
    // wait until the slot is stale, then the stale value is served
    // while its replacement is fetched in the background
    await new Promise((r) => setTimeout(r, 5));
    if ((await provider.get()).visitorId === 's1') break;
  }
  const deadline = Date.now() + 10_000;
  let current = 's1';
  while (current !== 's2' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
    current = (await provider.get()).visitorId;
  }
  assert.equal(current, 's2'); // replacement landed
});

test('a failed fetch yields null, not a throw', async () => {
  const provider = createSessionProvider({ agent: null, poolSize: 1, maxAgeMs: 60_000, fetchImpl: async () => null });
  assert.equal(await provider.get(), null);
  // A fetchImpl that throws is likewise a failed slot (null +
  // cooldown), never an exception on the request path.
  let throws = 0;
  const throwing = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => {
      throws++;
      throw new Error('homepage unreachable');
    },
  });
  assert.equal(await throwing.get(), null);
  assert.equal(await throwing.get(), null);
  assert.equal(throws, 1, 'the throwing slot is in its failure cooldown');
});

test('a synchronous throw from https.request yields a null session, not a throw', async (t) => {
  // The real homepage fetch, with the request constructor itself
  // failing synchronously: that is a failed fetch like any
  // other, answered with null and the slot's failure cooldown,
  // never an exception (or a timer firing into a request binding
  // that was never assigned) on the request path.
  const originalRequest = https.request;
  let calls = 0;
  https.request = () => {
    calls++;
    throw new Error('request construction exploded');
  };
  t.after(() => {
    https.request = originalRequest;
  });
  const provider = createSessionProvider({ agent: null, poolSize: 1, maxAgeMs: 60_000 });
  assert.equal(await provider.get(), null);
  assert.equal(calls, 1);
  assert.equal(await provider.get(), null);
  assert.equal(calls, 1, 'the failed slot is in its failure cooldown, not retried at once');
});

test('refresh of an already-replaced session returns a current one without churn', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({ visitorId: `s${++fetches}`, cookie: 'c' }),
  });
  const s1 = await provider.get();
  await provider.get();
  await provider.refresh(s1); // slot 0 replaced
  const before = fetches;
  const current = await provider.refresh(s1); // s1 no longer in the pool
  assert.notEqual(current.visitorId, 's1');
  assert.equal(fetches, before); // no healthy slot was churned
  // Refreshing "no session" replaces nothing and hands back
  // null: callers with no refused session go through get().
  assert.equal(await provider.refresh(null), null);
  assert.equal(fetches, before);
});

test('a failed slot fetch cools down for 30s; a hung fetch is cut by the total cap', async () => {
  // Failure cooldown: one homepage fetch per slot per 30s window,
  // however many requests arrive; recovery is picked up afterwards.
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => (++fetches === 1 ? null : { visitorId: 's2', cookie: 'c2' }),
  });
  assert.equal(await provider.get(), null);
  assert.equal(await provider.get(), null);
  assert.equal(await provider.get(), null);
  assert.equal(fetches, 1, 'no refetch inside the 30s failure cooldown');
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000;
  try {
    assert.equal((await provider.get()).visitorId, 's2');
    assert.equal(fetches, 2, 'retried once the cooldown lapsed');
  } finally {
    Date.now = realNow;
  }

  // Total cap: the real homepage fetch (no fetchImpl) against a
  // local stub socket that answers headers and a first chunk, then
  // stalls. The 15s cap is fixed, so the clock is mocked and
  // ticked to just before / at the deadline; socket inactivity
  // alone must not be what saves us.
  let sawRequest = false;
  const serverSockets = new Set();
  const server = net.createServer((socket) => {
    serverSockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', () => {
      sawRequest = true;
      socket.write(
        'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n'
      );
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const agent = new https.Agent({ keepAlive: false });
    agent.createConnection = (options, cb) => {
      const socket = net.connect(server.address().port, '127.0.0.1', () => cb(null, socket));
      socket.on('error', () => {});
    };
    const capped = createSessionProvider({ agent, poolSize: 1, maxAgeMs: 60_000 });
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let outcome = 'still-pending';
      capped.get().then((v) => {
        outcome = v;
      });
      const deadline = Date.now() + 10_000;
      while (!sawRequest && Date.now() < deadline) await new Promise((r) => setImmediate(r));
      assert.equal(sawRequest, true, 'homepage fetch reached the stub');
      // Let the response headers land before ticking.
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
      mock.timers.tick(14_999);
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
      assert.equal(outcome, 'still-pending', 'no failure before the 15s total cap');
      mock.timers.tick(1);
      const settleDeadline = Date.now() + 10_000;
      while (outcome === 'still-pending' && Date.now() < settleDeadline) {
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(outcome, null, 'stalled homepage fetch yields null at the 15s cap');
    } finally {
      mock.timers.reset();
      agent.destroy();
    }
  } finally {
    for (const s of serverSockets) s.destroy();
    server.close();
  }
});

test('the real homepage fetch: visitor token and cookies, gzip, and failure shapes', async (t) => {
  // No fetchImpl: the production fetchSession runs against a local
  // stub socket (the agent's createConnection is pointed at it), so
  // the response-scanning callbacks execute for real.

  async function homepageSession(respond) {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('data', () => respond(socket));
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
    return provider.get();
  }
  const html = (visitor) => `<html><script>ytcfg.set({"VISITOR_DATA":"${visitor}"});</script></html>`;

  // Plain 200: token scanned out, cookies kept as one unit with it.
  const plain = await homepageSession((socket) => {
    const body = html('visitor-plain');
    socket.end(
      'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n' +
        'Set-Cookie: VISITOR_INFO1_LIVE=abc; Path=/; Secure\r\n' +
        'Set-Cookie: PREF=tz=UTC; Path=/\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    );
  });
  assert.equal(plain.visitorId, 'visitor-plain');
  assert.equal(plain.cookie, 'VISITOR_INFO1_LIVE=abc; PREF=tz=UTC');
  assert.equal(typeof plain.generation, 'number'); // identity is the generation

  // Duplicate cookie names collapse to one entry, last value wins.
  const dup = await homepageSession((socket) => {
    const body = html('visitor-dup');
    socket.end(
      'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n' +
        'Set-Cookie: VISITOR_INFO1_LIVE=old; Path=/\r\n' +
        'Set-Cookie: PREF=tz=UTC; Path=/\r\n' +
        'Set-Cookie: VISITOR_INFO1_LIVE=new; Path=/\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    );
  });
  assert.equal(dup.cookie, 'VISITOR_INFO1_LIVE=new; PREF=tz=UTC');

  // Gzipped 200 (encoding token in upper case): decoded, then scanned.
  const gzipped = await homepageSession((socket) => {
    const body = zlib.gzipSync(html('visitor-gzip'));
    socket.end(
      Buffer.concat([
        Buffer.from(
          'HTTP/1.1 200 OK\r\nContent-Encoding: GZIP\r\n' +
            `Content-Length: ${body.length}\r\n\r\n`
        ),
        body,
      ])
    );
  });
  assert.equal(gzipped.visitorId, 'visitor-gzip');
  assert.equal(gzipped.cookie, null);

  // A token arriving after 5,000 bytes of page, in a later chunk:
  // under the 8,192-byte unscanned threshold no mid-stream scan
  // runs, so the end-of-body scan over the retained text finds it.
  const tailed = await homepageSession((socket) => {
    socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
    const filler = 'x'.repeat(5_000);
    socket.write(`${filler.length.toString(16)}\r\n${filler}\r\n`);
    setTimeout(() => {
      const tail = html('visitor-tail');
      socket.end(`${tail.length.toString(16)}\r\n${tail}\r\n0\r\n\r\n`);
    }, 20);
  });
  assert.equal(tailed.visitorId, 'visitor-tail');

  // Non-200 homepage: a failed fetch (null), not a throw.
  const refused = await homepageSession((socket) => {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\n\r\nno');
  });
  assert.equal(refused, null);

  // 200 without a visitor token anywhere: null at end of body.
  const tokenless = await homepageSession((socket) => {
    const body = '<html>no token here</html>';
    socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  });
  assert.equal(tokenless, null);

  // A huge tokenless page is abandoned at the scan limit instead
  // of being downloaded whole.
  const huge = await homepageSession((socket) => {
    const body = 'x'.repeat(600_000);
    socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  });
  assert.equal(huge, null);

  // The socket dying mid-response is a failed fetch, not a crash.
  const cut = await homepageSession((socket) => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n<html>');
    setTimeout(() => socket.destroy(), 20);
  });
  assert.equal(cut, null);

  // A body that claims gzip but is not: likewise null.
  const corrupt = await homepageSession((socket) => {
    const body = 'this is not gzip';
    socket.end(
      `HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${body.length}\r\n\r\n${body}`
    );
  });
  assert.equal(corrupt, null);

  // A gzip body that corrupts after delivering the token (its
  // tail cut off): what arrived before the decode error is
  // scanned, so the session is still minted.
  const corruptAfterToken = await homepageSession((socket) => {
    const full = zlib.gzipSync(html('visitor-corrupt-tail'));
    const body = full.subarray(0, full.length - 8);
    socket.end(
      Buffer.concat([
        Buffer.from(
          'HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\n' +
            'Set-Cookie: VISITOR_INFO1_LIVE=abc; Path=/\r\n' +
            `Content-Length: ${body.length}\r\n\r\n`
        ),
        body,
      ])
    );
  });
  assert.equal(corruptAfterToken.visitorId, 'visitor-corrupt-tail');
  assert.equal(corruptAfterToken.cookie, 'VISITOR_INFO1_LIVE=abc');

  // Corrupt gzip on a socket the server keeps open: the request is
  // destroyed at once, not left draining until the total cap.
  let serverSawEnd = false;
  const corruptOpen = await homepageSession((socket) => {
    socket.on('end', () => {
      serverSawEnd = true;
    });
    socket.resume();
    socket.write(
      'HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n\r\n' +
        '10\r\nthis is not gzip\r\n'
    );
    // No terminating chunk: the socket stays open.
  });
  assert.equal(corruptOpen, null);
  const endDeadline = Date.now() + 10_000;
  while (!serverSawEnd && Date.now() < endDeadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(serverSawEnd, true, 'corrupt gzip tears the request socket down');

  // A 101 Switching Protocols answer: Node delivers it as an
  // 'upgrade' event, not the response callback. The fetch fails
  // at once (null) and the upgraded socket is destroyed, instead
  // of the fetch sitting out its 15s cap on a held-open socket.
  let upgradeSocketClosed = false;
  const upgraded = await homepageSession((socket) => {
    socket.on('close', () => {
      upgradeSocketClosed = true;
    });
    socket.resume();
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n\r\n'
    );
    // Hold the socket open, as an upgraded connection would.
  });
  assert.equal(upgraded, null, 'a 101 homepage answer is a failed fetch');
  const closeDeadline = Date.now() + 10_000;
  while (!upgradeSocketClosed && Date.now() < closeDeadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(upgradeSocketClosed, true, 'the upgraded socket is destroyed');
});

test('background refresh is throttled per slot for 60s, even across the id change', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({ visitorId: `s${++fetches}`, cookie: 'c' }),
  });
  const s1 = await provider.get();
  const s2 = await provider.refresh(s1, { background: true });
  assert.equal(s2.visitorId, 's2');
  // The replacement changed the id; a second background refresh of
  // the new session inside the minute must not fetch again.
  const again = await provider.refresh(s2, { background: true });
  assert.equal(again.visitorId, 's2');
  assert.equal(fetches, 2, 'per-slot throttle survives the id change');
  // The refusal-retry path (no background flag) is never throttled.
  const forced = await provider.refresh(s2);
  assert.equal(forced.visitorId, 's3');
});

test('a failed empty slot hands back the other slot instead of alternating null', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 60_000,
    fetchImpl: async () => (++fetches === 1 ? { visitorId: 's1', cookie: 'c1' } : null),
  });
  assert.equal((await provider.get()).visitorId, 's1'); // slot 0 fills
  // Slot 1 is empty and its fetch fails: the working session is
  // handed back, not null.
  assert.equal((await provider.get()).visitorId, 's1');
  assert.equal((await provider.get()).visitorId, 's1'); // slot 0 again
  // Slot 1 is now in its failure cooldown: still s1, no new fetch,
  // and no alternation between a session and null.
  assert.equal((await provider.get()).visitorId, 's1');
  assert.equal((await provider.get()).visitorId, 's1');
  assert.equal(fetches, 2, 'the failed slot is not re-asked inside its cooldown');
});

test('refresh of an already-replaced session returns its replacement, never another slot', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({ visitorId: `s${++fetches}`, cookie: 'c' }),
  });
  const [s1, s2] = await fillBothSlots(provider);
  assert.equal((await provider.refresh(s1)).visitorId, 's3'); // slot 0 replaced
  const before = fetches;
  // A racing refresh of the same refused session gets the
  // replacement that already landed — not s2, which may itself be
  // refused in a concurrent round — and fetches nothing.
  assert.equal((await provider.refresh(s1)).visitorId, 's3');
  assert.equal(fetches, before);
  // The chain is followed through later replacements.
  assert.equal((await provider.refresh({ visitorId: 's3' })).visitorId, 's4');
  assert.equal((await provider.refresh(s1)).visitorId, 's4');
  assert.equal(fetches, before + 1);
  // An unknown session has no replacement to hand back, and a
  // background refresh whose target is already gone does nothing:
  // no fetch, and no throttle consumed on any slot.
  assert.equal(await provider.refresh({ visitorId: 'never-seen' }), null);
  assert.equal(await provider.refresh(s1, { background: true }), null);
  assert.equal(fetches, before + 1);
  // The next background refresh of a live session still runs: the
  // no-op above consumed no slot's throttle.
  assert.equal((await provider.refresh(s2, { background: true })).visitorId, 's5');
});

test('both slots holding the same session are both replaced', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 60_000,
    // The homepage mints the same id for both slots, then fresh ids.
    fetchImpl: async () => ({ visitorId: ++fetches <= 2 ? 'same' : `s${fetches}`, cookie: 'c' }),
  });
  const [sameFirst, sameSecond] = await fillBothSlots(provider);
  assert.equal(sameFirst.visitorId, 'same');
  assert.equal(sameSecond.visitorId, 'same');
  assert.notEqual(sameFirst.generation, sameSecond.generation);
  const fresh = await provider.refresh({ visitorId: 'same' });
  assert.notEqual(fresh.visitorId, 'same');
  assert.equal(fetches, 3, 'one homepage fetch replaced both copies');
  const ids = [(await provider.get()).visitorId, (await provider.get()).visitorId];
  assert.ok(!ids.includes('same'), `refused session no longer in the pool: ${ids}`);
});

test('a throttled background refresh joins an in-flight replacement', async () => {
  let fetches = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => {
      const n = ++fetches;
      if (n === 2) await gate; // the replacement hangs until released
      return { visitorId: `s${n}`, cookie: 'c' };
    },
  });
  const s1 = await provider.get();
  const first = provider.refresh(s1, { background: true }); // starts, consumes the throttle
  const joined = provider.refresh(s1, { background: true }); // throttled, but joins in-flight
  release();
  assert.equal((await first).visitorId, 's2');
  assert.equal((await joined).visitorId, 's2', 'joined caller sees the landing, not the old session');
  assert.equal(fetches, 2, 'no second homepage fetch for the joined refresh');

  // Joining a replacement started by the non-background path also
  // counts as the slot's background replacement for the minute.
  let fetches2 = 0;
  let release2;
  const gate2 = new Promise((r) => (release2 = r));
  const provider2 = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => {
      const n = ++fetches2;
      if (n === 2) await gate2;
      return { visitorId: `t${n}`, cookie: 'c' };
    },
  });
  const t1 = await provider2.get();
  const forced = provider2.refresh(t1); // non-background replacement in flight
  const backgroundJoined = provider2.refresh(t1, { background: true });
  release2();
  assert.equal((await forced).visitorId, 't2');
  assert.equal((await backgroundJoined).visitorId, 't2');
  const throttled = await provider2.refresh({ visitorId: 't2' }, { background: true });
  assert.equal(throttled.visitorId, 't2');
  assert.equal(fetches2, 2, 'the join consumed the background throttle');
});

test('an over-long visitor id is a failed fetch; a token split across chunks is found', async (t) => {
  const tooLong = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({ visitorId: 'x'.repeat(513), cookie: 'c' }),
  });
  assert.equal(await tooLong.get(), null);
  const atCap = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({ visitorId: 'x'.repeat(512), cookie: 'c' }),
  });
  assert.equal((await atCap.get()).visitorId.length, 512);

  // The real homepage fetch: a long token split across chunk
  // boundaries after several KB of page, and multi-coding bodies.
  async function homepageSession(respond) {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('data', () => respond(socket));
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
  const chunk = (socket, text) => socket.write(`${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`);

  const token = `${'a'.repeat(200)}${'b'.repeat(200)}`;
  const split = await homepageSession((socket) => {
    socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
    chunk(socket, 'x'.repeat(5_000));
    setTimeout(() => {
      chunk(socket, `<script>{"VISITOR_DATA":"${'a'.repeat(200)}`);
      setTimeout(() => {
        chunk(socket, `${'b'.repeat(200)}"}</script>`);
        socket.end('0\r\n\r\n');
      }, 20);
    }, 20);
  });
  assert.equal(split.visitorId, token, 'token spanning chunk boundaries is scanned whole');

  const html = '<html><script>ytcfg.set({"VISITOR_DATA":"visitor-multi"});</script></html>';
  for (const [header, body] of [
    ['x-gzip', zlib.gzipSync(html)],
    ['deflate', zlib.deflateSync(html)],
    ['gzip, deflate', zlib.deflateSync(zlib.gzipSync(html))],
    ['deflate, gzip', zlib.gzipSync(zlib.deflateSync(html))],
  ]) {
    const session = await homepageSession((socket) => {
      socket.end(
        Buffer.concat([
          Buffer.from(`HTTP/1.1 200 OK\r\nContent-Encoding: ${header}\r\nContent-Length: ${body.length}\r\n\r\n`),
          body,
        ])
      );
    });
    assert.equal(session.visitorId, 'visitor-multi', `Content-Encoding: ${header}`);
  }
});

test('same visitor id with fresh cookies is a successful replacement (generation identity)', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({ visitorId: 'same-id', cookie: `c${++fetches}` }),
  });
  const first = await provider.get();
  const fresh = await provider.refresh(first);
  assert.equal(fresh.visitorId, 'same-id');
  assert.equal(fresh.cookie, 'c2');
  assert.notEqual(fresh.generation, first.generation);
  // A racing refresh of the old generation gets the replacement
  // that already landed, without another homepage fetch — even
  // though the visitor id never changed.
  const again = await provider.refresh(first);
  assert.equal(again.generation, fresh.generation);
  assert.equal(fetches, 2);
  // Background replacement likewise reports the new generation.
  const background = await provider.refresh(fresh, { background: true });
  assert.equal(background.cookie, 'c3');
  assert.notEqual(background.generation, fresh.generation);
});

test('both slots holding the same visitor id: one homepage fetch for a background replacement', async () => {
  let fetches = 0;
  const provider = createSessionProvider({
    agent: null,
    poolSize: 2,
    maxAgeMs: 60_000,
    fetchImpl: async () => ({
      visitorId: ++fetches <= 2 ? 'same' : `s${fetches}`,
      cookie: `c${fetches}`,
    }),
  });
  const [first] = await fillBothSlots(provider); // second slot also mints 'same'
  assert.equal(fetches, 2);
  const fresh = await provider.refresh(first, { background: true });
  assert.equal(fetches, 3, 'one homepage fetch replaced both slots');
  assert.notEqual(fresh.visitorId, 'same');
  const ids = [(await provider.get()).visitorId, (await provider.get()).visitorId];
  assert.ok(!ids.includes('same'), `both slots hold the replacement: ${ids}`);
});

test('joining an in-flight expiry fill that fails refunds the background throttle', async () => {
  let fetches = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const provider = createSessionProvider({
    agent: null,
    poolSize: 1,
    maxAgeMs: 5,
    fetchImpl: async () => {
      const n = ++fetches;
      if (n === 1) return { visitorId: 's1', cookie: 'c1' };
      if (n === 2) {
        await gate;
        return null; // the expiry fill fails
      }
      return { visitorId: 's3', cookie: 'c3' };
    },
  });
  const s1 = await provider.get();
  await new Promise((r) => setTimeout(r, 15)); // slot goes stale
  assert.equal((await provider.get()).visitorId, 's1', 'stale session served, fill in flight');
  const joined = provider.refresh(s1, { background: true }); // joins the expiry fill
  release();
  assert.equal((await joined).visitorId, 's1', 'the joined fill failed; old session stands');
  // The throttle was refunded: once the slot's own failure
  // cooldown (30s) lapses — still inside the 60s throttle window
  // had it been consumed — a background replacement actually
  // fetches instead of being locked out.
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000;
  try {
    const retry = await provider.refresh(s1, { background: true });
    assert.equal(retry.visitorId, 's3');
  } finally {
    Date.now = realNow;
  }
  assert.equal(fetches, 3);
});
