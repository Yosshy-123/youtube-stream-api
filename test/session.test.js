'use strict';
// Session pool tests with a stubbed homepage fetch.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionProvider } = require('../src/session');

const stubFetch = () => {
  let n = 0;
  return async () => ({ visitorId: `s${++n}`, cookie: `c${n}` });
};

test('pool rotates sessions round-robin and caches them', async () => {
  const provider = createSessionProvider({ agent: null, poolSize: 2, maxAgeMs: 60_000, fetchImpl: stubFetch() });
  assert.equal((await provider.get()).visitorId, 's1');
  assert.equal((await provider.get()).visitorId, 's2');
  assert.equal((await provider.get()).visitorId, 's1'); // cached, no new fetch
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
  const staleDeadline = Date.now() + 2_000;
  while (Date.now() < staleDeadline) {
    // wait until the slot is stale, then the stale value is served
    // while its replacement is fetched in the background
    await new Promise((r) => setTimeout(r, 5));
    if ((await provider.get()).visitorId === 's1') break;
  }
  const deadline = Date.now() + 2_000;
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
  // Refreshing "no session" (the fetch ran session-less) hands back
  // a current session instead of throwing.
  const fromNull = await provider.refresh(null);
  assert.ok(fromNull.visitorId);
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
      const deadline = Date.now() + 2_000;
      while (!sawRequest && Date.now() < deadline) await new Promise((r) => setImmediate(r));
      assert.equal(sawRequest, true, 'homepage fetch reached the stub');
      // Let the response headers land before ticking.
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
      mock.timers.tick(14_999);
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
      assert.equal(outcome, 'still-pending', 'no failure before the 15s total cap');
      mock.timers.tick(1);
      const settleDeadline = Date.now() + 2_000;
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
  assert.deepEqual(plain, { visitorId: 'visitor-plain', cookie: 'VISITOR_INFO1_LIVE=abc; PREF=tz=UTC' });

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

  // A token that only arrives after >4KB of page: the scan keeps
  // just the tail between chunks and still finds it.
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
