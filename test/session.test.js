'use strict';
// Session pool tests: rotation, refresh/throttle and failure
// cooldown with a stubbed homepage fetch, plus the real homepage
// fetch (token scan, cookies, decoding) against stub sockets.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionProvider } = require('../src/session');

const stubFetch = () => {
  let n = 0;
  return async () => ({ visitorId: `s${++n}`, cookie: `c${n}` });
};

const flush = () => new Promise((r) => setImmediate(r));
// Fill both slots of a 2-slot pool and hand back their sessions.
// The second get() answers with the first slot's session at once
// (the substitute) while the empty slot fills in the background,
// so the second slot's own session is read after a flush and a
// full rotation.
const fillBothSlots = async (provider) => {
  const first = await provider.get();
  await provider.get(); // substitute answer; slot 1 fills behind it
  await flush();
  await provider.get();
  const second = await provider.get();
  return [first, second];
};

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
  const https = require('https');
  const net = require('net');
  const { mock } = require('node:test');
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
  const https = require('https');
  const net = require('net');
  const zlib = require('zlib');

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
  const https = require('https');
  const net = require('net');
  const zlib = require('zlib');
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
  const https = require('https');
  const net = require('net');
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
  const zlib = require('zlib');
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
  const https = require('https');
  const net = require('net');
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
  const https = require('https');
  const net = require('net');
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
  const https = require('https');
  const net = require('net');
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
  const https = require('https');
  const net = require('net');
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
  const https = require('https');
  const net = require('net');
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
  const https = require('https');
  const net = require('net');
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
