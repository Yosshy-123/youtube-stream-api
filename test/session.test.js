'use strict';
// Session pool tests: rotation, refresh/throttle, failure cooldown
// and the real homepage fetch against stub sockets.

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');
const { listen, waitFor, withDateOffset } = require('../test-helpers/common');
const { mock } = test;
const { fetchSession, stubFetch, makeProvider, flush, fillBothSlots, homepageSession } = require('../test-helpers/session');

test('pool rotates sessions round-robin and caches them', async () => {
  const provider = makeProvider(stubFetch());
  // The pool starts empty, so both slots fill in parallel and
  // the first session to land answers; the other installs into
  // its slot behind it.
  assert.equal((await provider.get()).visitorId, 's1');
  await flush();
  assert.equal((await provider.get()).visitorId, 's2'); // slot 1, landed in parallel
  assert.equal((await provider.get()).visitorId, 's1'); // cached, no new fetch
  assert.equal((await provider.get()).visitorId, 's2');
});

test('refresh replaces only the refused session', async () => {
  const provider = makeProvider(stubFetch());
  const s1 = await provider.get();
  const s2 = await provider.get();
  const fresh = await provider.refresh(s1);
  assert.equal(fresh.visitorId, 's3');
  assert.equal((await provider.get()).visitorId, 's3'); // slot 0 now holds the fresh one
  assert.equal((await provider.get()).visitorId, 's2'); // the other session is untouched
});

test('a stale session is served while its replacement is fetched in the background', async () => {
  const provider = makeProvider(stubFetch(), { poolSize: 1, maxAgeMs: 5 });
  assert.equal((await provider.get()).visitorId, 's1');
  // Poll: once the slot is stale, get() serves the stale
  // value while its replacement is fetched in the background,
  // and a later get() serves the replacement.
  let current = 's1';
  await waitFor(async () => {
    current = (await provider.get()).visitorId;
    return current === 's2';
  }, 'the replacement session to land');
  assert.equal(current, 's2'); // replacement landed
});

test('a failed fetch yields null, not a throw', async () => {
  const provider = makeProvider(async () => null, { poolSize: 1 });
  assert.equal(await provider.get(), null);
  // A fetchImpl that throws is likewise a failed slot (null +
  // cooldown), never an exception on the request path.
  let throws = 0;
  const throwing = makeProvider(async () => {
    throws++;
    throw new Error('homepage unreachable');
  }, { poolSize: 1 });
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
  const provider = makeProvider(fetchSession, { poolSize: 1 });
  assert.equal(await provider.get(), null);
  assert.equal(calls, 1);
  assert.equal(await provider.get(), null);
  assert.equal(calls, 1, 'the failed slot is in its failure cooldown, not retried at once');
});

test('a failed slot fetch cools down for 30s; a hung fetch is cut by the total cap', async () => {
  // Failure cooldown: one homepage fetch per slot per 30s window,
  // however many requests arrive; recovery is picked up afterwards.
  let fetches = 0;
  const provider = makeProvider(async () => (++fetches === 1 ? null : { visitorId: 's2' }), { poolSize: 1 });
  assert.equal(await provider.get(), null);
  assert.equal(await provider.get(), null);
  assert.equal(await provider.get(), null);
  assert.equal(fetches, 1, 'no refetch inside the 30s failure cooldown');
  await withDateOffset(31_000, async () => {
    assert.equal((await provider.get()).visitorId, 's2');
    assert.equal(fetches, 2, 'retried once the cooldown lapsed');
  });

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
  await listen(server);
  try {
    const agent = new https.Agent({ keepAlive: false });
    agent.createConnection = (options, cb) => {
      const socket = net.connect(server.address().port, '127.0.0.1', () => cb(null, socket));
      socket.on('error', () => {});
    };
    const capped = makeProvider(fetchSession, { agent, poolSize: 1 });
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let outcome = 'still-pending';
      capped.get().then((v) => {
        outcome = v;
      });
      await waitFor(() => sawRequest, 'the homepage fetch to reach the stub');
      assert.equal(sawRequest, true, 'homepage fetch reached the stub');
      // Let the response headers land before ticking.
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
      mock.timers.tick(14_999);
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
      assert.equal(outcome, 'still-pending', 'no failure before the 15s total cap');
      mock.timers.tick(1);
      await waitFor(() => outcome !== 'still-pending', 'the capped fetch to settle');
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

test('the homepage fetch cap aborts the proxy-connect signal', async (t) => {
  // A homepage fetch abandoned at its total cap while queued
  // in the agent must start no CONNECT when the queue reaches
  // it: the cap aborts the signal handed to the agent.
  const { EventEmitter } = require('node:events');
  const originalRequest = https.request;
  let seenOptions = null;
  https.request = (options) => {
    seenOptions = options;
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {};
    return req;
  };
  t.after(() => {
    https.request = originalRequest;
  });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = fetchSession(new https.Agent());
    assert.equal(seenOptions.proxyConnectSignal.aborted, false);
    mock.timers.tick(15_000);
    assert.equal(await pending, null);
    assert.equal(seenOptions.proxyConnectSignal.aborted, true);
  } finally {
    mock.timers.reset();
  }
});

test('the real homepage fetch: visitor token, gzip, and failure shapes', async (t) => {
  // No fetchImpl: the production fetchSession runs against a local
  // stub socket (the agent's createConnection is pointed at it), so
  // the response-scanning callbacks execute for real.

  const html = (visitor) => `<html><script>ytcfg.set({"VISITOR_DATA":"${visitor}"});</script></html>`;

  // Plain 200: token scanned out. Set-Cookie headers are not
  // carried: a session is the visitor id plus its generation.
  const plain = await homepageSession(t, (socket) => {
    const body = html('visitor-plain');
    socket.end(
      'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n' +
        'Set-Cookie: VISITOR_INFO1_LIVE=abc; Path=/; Secure\r\n' +
        'Set-Cookie: PREF=tz=UTC; Path=/\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    );
  });
  assert.equal(plain.visitorId, 'visitor-plain');
  assert.deepEqual(Object.keys(plain), ['visitorId', 'generation']);
  assert.equal(typeof plain.generation, 'number'); // identity is the generation

  // Gzipped 200 (encoding token in upper case): decoded, then scanned.
  const gzipped = await homepageSession(t, (socket) => {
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

  // A token arriving after 5,000 bytes of page, in a later chunk:
  // under the 8,192-byte unscanned threshold no mid-stream scan
  // runs, so the end-of-body scan over the retained text finds it.
  const tailed = await homepageSession(t, (socket) => {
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
  const refused = await homepageSession(t, (socket) => {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\n\r\nno');
  });
  assert.equal(refused, null);

  // 200 without a visitor token anywhere: null at end of body.
  const tokenless = await homepageSession(t, (socket) => {
    const body = '<html>no token here</html>';
    socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  });
  assert.equal(tokenless, null);

  // A huge tokenless page is abandoned at the scan limit instead
  // of being downloaded whole.
  const huge = await homepageSession(t, (socket) => {
    const body = 'x'.repeat(600_000);
    socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  });
  assert.equal(huge, null);

  // The socket dying mid-response is a failed fetch, not a crash.
  const cut = await homepageSession(t, (socket) => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n<html>');
    setTimeout(() => socket.destroy(), 20);
  });
  assert.equal(cut, null);

  // A body that claims gzip but is not: likewise null.
  const corrupt = await homepageSession(t, (socket) => {
    const body = 'this is not gzip';
    socket.end(
      `HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${body.length}\r\n\r\n${body}`
    );
  });
  assert.equal(corrupt, null);

  // A gzip body that corrupts after delivering the token (its
  // tail cut off): what arrived before the decode error is
  // scanned, so the session is still minted.
  const corruptAfterToken = await homepageSession(t, (socket) => {
    const full = zlib.gzipSync(html('visitor-corrupt-tail'));
    const body = full.subarray(0, full.length - 8);
    socket.end(
      Buffer.concat([
        Buffer.from(
          'HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\n' +
            `Content-Length: ${body.length}\r\n\r\n`
        ),
        body,
      ])
    );
  });
  assert.equal(corruptAfterToken.visitorId, 'visitor-corrupt-tail');

  // Corrupt gzip on a socket the server keeps open: the request is
  // destroyed at once, not left draining until the total cap.
  let serverSawEnd = false;
  const corruptOpen = await homepageSession(t, (socket) => {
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
  await waitFor(() => serverSawEnd, 'the stub server to see the socket end');
  assert.equal(serverSawEnd, true, 'corrupt gzip tears the request socket down');

  // A 101 Switching Protocols answer: Node delivers it as an
  // 'upgrade' event, not the response callback. The fetch fails
  // at once (null) and the upgraded socket is destroyed, instead
  // of the fetch sitting out its 15s cap on a held-open socket.
  let upgradeSocketClosed = false;
  const upgraded = await homepageSession(t, (socket) => {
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
  await waitFor(() => upgradeSocketClosed, 'the upgrade socket to close');
  assert.equal(upgradeSocketClosed, true, 'the upgraded socket is destroyed');
});

test('background refresh is throttled per slot for 60s, even across the id change', async () => {
  let fetches = 0;
  const provider = makeProvider(async () => ({ visitorId: `s${++fetches}` }), { poolSize: 1 });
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
  const provider = makeProvider(async () => (++fetches === 1 ? { visitorId: 's1' } : null)
  );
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
  const provider = makeProvider(async () => ({ visitorId: `s${++fetches}` })
  );
  const [s1, s2] = await fillBothSlots(provider);
  const s3 = await provider.refresh(s1);
  assert.equal(s3.visitorId, 's3'); // slot 0 replaced
  const before = fetches;
  // A racing refresh of the same refused session gets the
  // replacement that already landed — not s2, which may itself be
  // refused in a concurrent round — and fetches nothing.
  assert.equal((await provider.refresh(s1)).visitorId, 's3');
  assert.equal(fetches, before);
  // The lookup follows through later replacements.
  assert.equal((await provider.refresh(s3)).visitorId, 's4');
  assert.equal((await provider.refresh(s1)).visitorId, 's4');
  assert.equal(fetches, before + 1);
  // An unknown session has no replacement to hand back, and a
  // background refresh whose target is already gone does nothing:
  // no fetch, and no throttle consumed on any slot.
  assert.equal(await provider.refresh({ visitorId: 'never-seen', generation: 999 }), null);
  assert.equal(await provider.refresh(s1, { background: true }), null);
  assert.equal(fetches, before + 1);
  // The next background refresh of a live session still runs: the
  // no-op above consumed no slot's throttle.
  assert.equal((await provider.refresh(s2, { background: true })).visitorId, 's5');
});

test('a token split across chunks is found whole', async (t) => {
  // The real homepage fetch: a long token split across chunk
  // boundaries after several KB of page.
  const chunk = (socket, text) => socket.write(`${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`);

  const token = `${'a'.repeat(200)}${'b'.repeat(200)}`;
  const split = await homepageSession(t, (socket) => {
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
});

test('same visitor id is a successful replacement (generation identity)', async () => {
  let fetches = 0;
  const provider = makeProvider(async () => { fetches++; return { visitorId: 'same-id' }; }, { poolSize: 1 });
  const first = await provider.get();
  const fresh = await provider.refresh(first);
  assert.equal(fresh.visitorId, 'same-id');
  assert.deepEqual(Object.keys(fresh), ['visitorId', 'generation']);
  assert.notEqual(fresh.generation, first.generation);
  // A racing refresh of the old generation gets the replacement
  // that already landed, without another homepage fetch — even
  // though the visitor id never changed.
  const again = await provider.refresh(first);
  assert.equal(again.generation, fresh.generation);
  assert.equal(fetches, 2);
  // Background replacement likewise reports the new generation.
  const background = await provider.refresh(fresh, { background: true });
  assert.equal(background.visitorId, 'same-id');
  assert.notEqual(background.generation, fresh.generation);
});

test('joining an in-flight expiry fill that fails refunds the background throttle', async () => {
  let fetches = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const provider = makeProvider(async () => {
    const n = ++fetches;
    if (n === 1) return { visitorId: 's1' };
    if (n === 2) {
      await gate;
      return null; // the expiry fill fails
    }
    return { visitorId: 's3' };
  }, { poolSize: 1, maxAgeMs: 5 });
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
  await withDateOffset(31_000, async () => {
    const retry = await provider.refresh(s1, { background: true });
    assert.equal(retry.visitorId, 's3');
  });
  assert.equal(fetches, 3);
});

test('refresh of no session resolves null and spends no fetch', async () => {
  let fetches = 0;
  const provider = makeProvider(
    async () => ({ visitorId: `s${++fetches}` }),
    { poolSize: 1 }
  );
  const first = await provider.get();
  assert.equal(fetches, 1);
  assert.equal(await provider.refresh(null), null);
  assert.equal(await provider.refresh(null, { background: true }), null);
  assert.equal(fetches, 1, 'no homepage fetch was spent');
  assert.equal((await provider.get()).generation, first.generation, 'the slot stands');
  // A real session still refreshes as before.
  const fresh = await provider.refresh(first);
  assert.notEqual(fresh.generation, first.generation);
  assert.equal(fetches, 2);
});
