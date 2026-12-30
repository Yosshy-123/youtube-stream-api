'use strict';
// Session pool tests: rotation, refresh/throttle, failure cooldown
// and the real homepage fetch against stub sockets.

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { flush, raceTimeout, realSleep, testConfig, waitFor, withDateOffset, stubHttpRes, trackLiveTimers } = require('../test-helpers/common');
const { boundFetchSession, stubFetch, makeProvider, fillBothSlots, homepageProvider, homepageSession, homepageBody } = require('../test-helpers/session');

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
  await provider.get();
  const fresh = await provider.refresh(s1);
  assert.equal(fresh.visitorId, 's3');
  assert.equal((await provider.get()).visitorId, 's3'); // slot 0 now holds the fresh one
  assert.equal((await provider.get()).visitorId, 's2'); // the other session is untouched
});

test('a stale session\'s background replacement lands and is served afterwards', async () => {
  const provider = makeProvider(stubFetch(), { poolSize: 1, maxAgeMs: 5 });
  assert.equal((await provider.get()).visitorId, 's1');
  // Poll until the background replacement lands and a later
  // get() serves it. Serving the stale value in the meantime
  // is fixed by the gated tests, not by this poll.
  let current = 's1';
  await waitFor(async () => {
    current = (await provider.get()).visitorId;
    return current === 's2';
  }, 'the replacement session to land');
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

test('a fast-failing slot does not answer null while another fill is still landing', async () => {
  // The pool starts empty, so both slots fill in parallel.
  // One fill fails at once and the other lands later:
  // get() waits for the landing session instead of
  // answering null on the first empty settle -- null is
  // only for every candidate settled empty.
  let fetches = 0;
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const provider = makeProvider(async () => {
    if (++fetches === 1) return null;
    await gate;
    return { visitorId: 's2' };
  });
  const pending = provider.get();
  await flush();
  release();
  assert.equal((await pending).visitorId, 's2');
});

test('a synchronous throw from https.request yields a null session, not a throw', async (t) => {
  // The real homepage fetch, with the request constructor itself
  // failing synchronously: that is a failed fetch like any
  // other, answered with null and the slot's failure cooldown,
  // never an exception (or a timer firing into a request binding
  // that was never assigned) on the request path.
  let calls = 0;
  t.mock.method(https, 'request', () => {
    calls++;
    throw new Error('request construction exploded');
  });
  const provider = makeProvider(() => boundFetchSession(null), { poolSize: 1 });
  assert.equal(await provider.get(), null);
  assert.equal(calls, 1);
  assert.equal(await provider.get(), null);
  assert.equal(calls, 1, 'the failed slot is in its failure cooldown, not retried at once');
});

test('a failed slot fetch cools down for 30s; a hung fetch is cut by the total cap', async (t) => {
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

  // Total cap: the real homepage fetch, bound as fetchImpl, against a
  // local stub socket that answers headers and a first chunk, then
  // stalls. The 15s cap is fixed, so the clock is mocked and
  // ticked to just before / at the deadline; socket inactivity
  // alone must not be what saves us.
  let sawRequest = false;
  const capped = await homepageProvider(t, (socket) => {
    sawRequest = true;
    socket.write(
      'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n'
    );
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let outcome = 'still-pending';
  capped.get().then((v) => {
    outcome = v;
  });
  await waitFor(() => sawRequest, 'the homepage fetch to reach the stub');
  // Let the response headers land before ticking.
  await flush();
  t.mock.timers.tick(14_999);
  await flush();
  assert.equal(outcome, 'still-pending', 'no failure before the 15s total cap');
  t.mock.timers.tick(1);
  await waitFor(() => outcome !== 'still-pending', 'the capped fetch to settle');
  assert.equal(outcome, null, 'stalled homepage fetch yields null at the 15s cap');
});

test('the homepage fetch cap aborts the proxy-connect signal', async (t) => {
  // A homepage fetch abandoned at its total cap while queued
  // in the agent must start no CONNECT when the queue reaches
  // it: the cap aborts the signal handed to the agent.
  let seenOptions = null;
  let reqDestroys = 0;
  t.mock.method(https, 'request', (options) => {
    seenOptions = options;
    const req = new EventEmitter();
    req.destroy = () => reqDestroys++;
    req.end = () => {};
    return req;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = boundFetchSession(new https.Agent());
  assert.equal(seenOptions.proxyConnectSignal.aborted, false);
  assert.equal(reqDestroys, 0, 'nothing destroyed before the cap');
  t.mock.timers.tick(15_000);
  assert.equal(reqDestroys, 1, 'the cap destroys the queued request');
  // Bounded: a cap that never fires fails here as
  // still-pending instead of hanging to the test timeout.
  assert.equal(await raceTimeout(pending, 10_000, 'still-pending'), null);
  assert.equal(seenOptions.proxyConnectSignal.aborted, true);
});

test('the homepage fetch cap timer is unref\'d', async (t) => {
  // The request socket holds the process; the cap only
  // bounds a wait something else keeps alive, so it must
  // not hold the process itself (session.js). Judged on
  // the real handle -- a mocked handle's hasRef does not
  // follow unref -- with the request stubbed to stall;
  // its error then settles the fetch and clears the cap.
  let req = null;
  t.mock.method(https, 'request', () => {
    req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {};
    return req;
  });
  const { liveTimers, restore } = trackLiveTimers();
  try {
    const pending = boundFetchSession(new https.Agent());
    assert.equal(liveTimers.size, 1, 'the fetch cap timer stands while fetching');
    assert.equal(
      [...liveTimers][0].hasRef(), false,
      'the fetch cap timer does not hold the process'
    );
    req.emit('error', new Error('socket reset'));
    assert.equal(await pending, null);
    assert.equal(liveTimers.size, 0, 'settling cleared the fetch cap timer');
  } finally {
    restore();
  }
});

test('a settled homepage fetch leaves no cap timer to destroy its socket', async (t) => {
  // The 15s cap is cleared when the fetch settles, however
  // it settles: a timer left armed would fire into the
  // settled fetch, aborting its proxy-connect signal and
  // destroying the request again -- on the clean-end path
  // that is the pooled socket the undestroyed body left
  // reusable. The clock is mocked and ticked past the cap
  // after each settle, as the cap tests above tick it.
  let seenOptions = null;
  let reqDestroys = 0;
  let body = '';
  t.mock.method(https, 'request', (options, cb) => {
    seenOptions = options;
    const req = new EventEmitter();
    req.destroy = () => reqDestroys++;
    req.end = () => {
      cb(stubHttpRes(200, body));
    };
    return req;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });

  // Token found: the download is stopped at once. However
  // many destroys settling itself made, the cap moment
  // adds none.
  body = '<html><script>ytcfg.set({"VISITOR_DATA":"visitor-settled"});</script></html>';
  assert.equal((await boundFetchSession(new https.Agent())).visitorId, 'visitor-settled');
  const settledDestroys = reqDestroys;
  assert.ok(settledDestroys >= 1, 'finding the token stops the download');
  t.mock.timers.tick(15_000);
  assert.equal(reqDestroys, settledDestroys, 'no cap timer destroys the settled fetch again');
  assert.equal(seenOptions.proxyConnectSignal.aborted, false);

  // Clean end with no token: nothing is destroyed, so the
  // socket returns to the pool -- and stays there past the
  // cap moment.
  body = '<html>no token here</html>';
  assert.equal(await boundFetchSession(new https.Agent()), null);
  assert.equal(reqDestroys, settledDestroys, 'a cleanly ended body destroys nothing');
  t.mock.timers.tick(15_000);
  assert.equal(reqDestroys, settledDestroys, 'no cap timer destroys the pooled socket');
  assert.equal(seenOptions.proxyConnectSignal.aborted, false);
});

test('finding the token aborts the decode, destroying its decoder', async (t) => {
  // done() aborts the decode (session.js): with the body
  // held open and the stub request's destroy doing nothing
  // to it, that abort is the only thing that can destroy
  // the decoder once the token lands -- an undestroyed
  // decoder would linger past the fetch settling.
  let decoderDestroys = 0;
  const realCreateGunzip = zlib.createGunzip;
  t.mock.method(zlib, 'createGunzip', (options) => {
    const decoder = realCreateGunzip(options);
    const destroy = decoder.destroy.bind(decoder);
    decoder.destroy = (...args) => {
      decoderDestroys++;
      return destroy(...args);
    };
    return decoder;
  });
  let res;
  t.mock.method(https, 'request', (options, cb) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {
      res = stubHttpRes(200, null, { 'content-encoding': 'gzip' });
      cb(res);
    };
    return req;
  });
  const pending = boundFetchSession(new https.Agent());
  res.push(zlib.gzipSync(
    '<html><script>ytcfg.set({"VISITOR_DATA":"visitor-gzip-held"});</script></html>'
  ));
  assert.equal((await pending).visitorId, 'visitor-gzip-held');
  assert.equal(decoderDestroys, 1, 'the settled fetch destroyed its decoder');
  res.destroy();
});

test('an unsupported Content-Encoding fails the fetch and swallows a late response error', async (t) => {
  // decodeCapped refuses the coding synchronously, before any
  // byte is consumed: the fetch fails at once, the request is
  // destroyed rather than left streaming a body nobody reads,
  // and that destruction surfacing as a response 'error' after
  // the fetch settled must not crash the process.
  let reqDestroys = 0;
  let res;
  t.mock.method(https, 'request', (options, cb) => {
    const req = new EventEmitter();
    req.destroy = () => reqDestroys++;
    req.end = () => {
      res = stubHttpRes(200, null, { 'content-encoding': 'gzip, gzip' });
      cb(res);
    };
    return req;
  });
  assert.equal(await boundFetchSession(new https.Agent()), null);
  assert.equal(reqDestroys, 1, 'the unsupported-encoding request is destroyed');
  assert.doesNotThrow(
    () => res.emit('error', new Error('socket reset')),
    'a late response error is swallowed, not unlistened'
  );
});

test('the socket inactivity timeout is 10s and destroys the request', async (t) => {
  // The 10s inactivity bound sits inside the 15s total cap
  // (docs/state-and-limits.md). A stalled socket surfaces it
  // as the request 'timeout' event; the handler destroys the
  // request, whose resulting error settles the fetch as null
  // instead of the fetch sitting out the total cap.
  let seenOptions = null;
  let req;
  let reqDestroys = 0;
  t.mock.method(https, 'request', (options) => {
    seenOptions = options;
    req = new EventEmitter();
    req.destroy = () => reqDestroys++;
    req.end = () => {};
    return req;
  });
  const pending = boundFetchSession(new https.Agent());
  assert.equal(seenOptions.timeout, 10_000, 'the inactivity bound handed to the socket');
  // The injected header bound reaches the parser as-is, so an
  // operator's NODE_OPTIONS cannot move it (config.js). This
  // assert is the pin: Node's own default equals the bound,
  // so the oversized-head case below would still fail with
  // the option dropped.
  assert.equal(seenOptions.maxHeaderSize, testConfig.maxHeaderSizeBytes);
  req.emit('timeout');
  assert.equal(reqDestroys, 1, 'the inactivity timeout destroys the request');
  req.emit('error', new Error('socket hang up'));
  assert.equal(await pending, null);
});

test('the real homepage fetch: visitor token, gzip, and failure shapes', async (t) => {
  // The production fetchSession, bound as fetchImpl by
  // homepageSession, runs against a local stub socket
  // (the agent's createConnection is pointed at it), so
  // the response-scanning callbacks execute for real.

  const html = (visitor) => `<html><script>ytcfg.set({"VISITOR_DATA":"${visitor}"});</script></html>`;

  // Plain 200: token scanned out. Set-Cookie headers are not
  // carried: a session is the visitor id plus its generation.
  const plain = await homepageBody(t, html('visitor-plain'),
    'Content-Type: text/html\r\n' +
    'Set-Cookie: VISITOR_INFO1_LIVE=abc; Path=/; Secure\r\n' +
    'Set-Cookie: PREF=tz=UTC; Path=/\r\n');
  assert.equal(plain.visitorId, 'visitor-plain');
  assert.deepEqual(Object.keys(plain), ['visitorId', 'generation']);
  assert.equal(typeof plain.generation, 'number'); // identity is the generation

  // Gzipped 200 (encoding token in upper case): decoded, then scanned.
  const gzipped = await homepageBody(t, zlib.gzipSync(html('visitor-gzip')),
    'Content-Encoding: GZIP\r\n');
  assert.equal(gzipped.visitorId, 'visitor-gzip');

  // A token arriving after 5,000 bytes of page, in a later chunk:
  // each chunk is scanned as it lands and the scanned prefix is
  // dropped, so the later chunk's token is still found whole.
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

  // A redirect status is likewise a failed fetch, even
  // with a usable token in its body: the token is not
  // adopted from a page the fetch did not ask for.
  const redirectedBody = html('visitor-redirect');
  const redirected = await homepageSession(t, (socket) => {
    socket.end(
      'HTTP/1.1 302 Found\r\nLocation: https://example.com/\r\n' +
      `Content-Length: ${Buffer.byteLength(redirectedBody)}\r\n\r\n${redirectedBody}`
    );
  });
  assert.equal(redirected, null);

  // A 2xx other than 200 is likewise a failed fetch, even
  // with a usable token in its body.
  const createdBody = html('visitor-created');
  const created = await homepageSession(t, (socket) => {
    socket.end(
      'HTTP/1.1 201 Created\r\n' +
      `Content-Length: ${Buffer.byteLength(createdBody)}\r\n\r\n${createdBody}`
    );
  });
  assert.equal(created, null);

  // 200 without a visitor token anywhere: null at end of body.
  const tokenless = await homepageBody(t, '<html>no token here</html>');
  assert.equal(tokenless, null);

  // A response head past the header bound is a failed fetch,
  // even with a usable token in the body: the parser rejects
  // it before the scan ever runs.
  const oversizedHead = await homepageBody(t, html('visitor-oversized-head'),
    `X-Pad: ${'a'.repeat(20_000)}\r\n`);
  assert.equal(oversizedHead, null);

  // A head within the size bound but past the parser's
  // header count drops its late headers: a Content-Encoding
  // there is unseen, the gzipped body is scanned undecoded,
  // and no token is found -- a failed fetch, as above.
  const filler = Array.from({ length: 1_005 }, (_, i) => `X-H-${i}: v\r\n`).join('');
  const lateEncoding = await homepageBody(
    t,
    zlib.gzipSync(html('visitor-late-encoding')),
    `${filler}Content-Encoding: gzip\r\n`
  );
  assert.equal(lateEncoding, null);

  // A huge tokenless page is abandoned at the scan limit instead
  // of being downloaded whole.
  const huge = await homepageBody(t, 'x'.repeat(600_000));
  assert.equal(huge, null);

  // The socket dying mid-response is a failed fetch, not a crash.
  const cut = await homepageSession(t, (socket) => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n<html>');
    setTimeout(() => socket.destroy(), 20);
  });
  assert.equal(cut, null);

  // A body that claims gzip but is not: likewise null.
  const corrupt = await homepageBody(t, 'this is not gzip', 'Content-Encoding: gzip\r\n');
  assert.equal(corrupt, null);

  // A gzip body that corrupts after delivering the token (its
  // tail cut off): what arrived before the decode error is
  // scanned, so the session is still minted.
  const full = zlib.gzipSync(html('visitor-corrupt-tail'));
  const corruptAfterToken = await homepageBody(t, full.subarray(0, full.length - 8),
    'Content-Encoding: gzip\r\n');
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
  await waitFor(() => serverSawEnd, 'corrupt gzip to tear the request socket down');

  // A 101 Switching Protocols answer: Node delivers it as an
  // 'upgrade' event, not the response callback. The fetch fails
  // at once (null) and the upgraded socket is destroyed, instead
  // of the fetch sitting out its 15s cap on a held-open socket.
  let upgradeSocketClosed = false;
  const upgradeStartedAt = Date.now();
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
  const upgradeElapsedMs = Date.now() - upgradeStartedAt;
  assert.ok(
    upgradeElapsedMs < 5_000,
    `a 101 fails at once, not at the 15s fetch cap (${upgradeElapsedMs}ms)`
  );
  await waitFor(() => upgradeSocketClosed, 'the upgraded socket to be destroyed');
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
  // An unknown session has no replacement to hand back,
  // foreground or background. A background refresh whose
  // target is already gone likewise hands back the recorded
  // replacement -- so its round deletes its failure entries
  // as if it had joined the landing -- fetching nothing and
  // consuming no slot's throttle.
  assert.equal(await provider.refresh({ visitorId: 'never-seen', generation: 999 }), null);
  assert.equal(
    await provider.refresh({ visitorId: 'never-seen', generation: 999 }, { background: true }),
    null
  );
  assert.equal((await provider.refresh(s1, { background: true })).visitorId, 's4');
  assert.equal(fetches, before + 1);
  // The next background refresh of a live session still runs: the
  // recorded answer above consumed no slot's throttle.
  assert.equal((await provider.refresh(s2, { background: true })).visitorId, 's5');
});

test('same visitor id is a successful replacement (generation identity)', async () => {
  let fetches = 0;
  const provider = makeProvider(async () => { fetches++; return { visitorId: 'same-id' }; }, { poolSize: 1 });
  const first = await provider.get();
  const fresh = await provider.refresh(first);
  assert.equal(fresh.visitorId, 'same-id');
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
  const { promise: gate, resolve: release } = Promise.withResolvers();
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
  await realSleep(15); // slot goes stale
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
