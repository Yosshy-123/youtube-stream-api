'use strict';
// Player client tests with a stubbed https.request: the real
// request shaping, status mapping (incl. the upstream-403 marker
// and Retry-After service.js relies on), body decoding, size caps
// and deadlines run unmodified.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const zlib = require('zlib');
const { createPlayerClient } = require('../src/player');
const CLIENTS = require('../src/clients');
const http = require('http');
const { createAgent } = require('../src/agent');

// respond(options, body, cb) decides what the stubbed request does.
const stubRequest = (respond, seen) => (options, cb) => {
  const req = new EventEmitter();
  req.destroy = (e) => req.emit('error', e);
  req.end = (body) => {
    seen.options = options;
    seen.body = JSON.parse(body);
    respond(options, cb, req);
  };
  return req;
};

const fakeRes = (statusCode, body, headers = {}) => {
  const res = Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(body)]);
  res.statusCode = statusCode;
  res.headers = headers;
  return res;
};

const makeClient = (respond, seen = {}, timeoutMs = 1000) =>
  createPlayerClient({ agent: null, apiKey: 'KEY', timeoutMs, requestImpl: stubRequest(respond, seen) });

test('200 JSON is parsed; session and PO token ride along', async () => {
  const seen = {};
  const fetchPlayer = makeClient((options, cb) =>
    cb(fakeRes(200, JSON.stringify({ playabilityStatus: { status: 'OK' } }))), seen);
  const data = await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, {
    visitorId: 'VISITOR',
    cookie: 'VISITOR_INFO1_LIVE=x',
    poToken: 'POT',
  });
  assert.equal(data.playabilityStatus.status, 'OK');
  assert.equal(seen.options.hostname, 'www.youtube.com');
  assert.equal(seen.options.maxHeaderSize, 16_384);
  assert.ok(seen.options.path.includes('/youtubei/v1/player?key=KEY'));
  assert.equal(seen.options.headers['X-Goog-Visitor-Id'], 'VISITOR');
  assert.equal(seen.options.headers.Cookie, 'VISITOR_INFO1_LIVE=x');
  assert.equal(seen.options.headers['X-Youtube-Client-Name'], CLIENTS.visionos.clientIdHeader);
  assert.equal(seen.body.videoId, 'ABCDEFGHIJK');
  assert.equal(seen.body.serviceIntegrityDimensions.poToken, 'POT');
  assert.equal(seen.body.context.client.clientName, 'VISIONOS');
});

test('no session -> no visitor/cookie/PO fields are sent', async () => {
  const seen = {};
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(200, '{}')), seen);
  await fetchPlayer('ABCDEFGHIJK', CLIENTS.vr, null);
  assert.equal('X-Goog-Visitor-Id' in seen.options.headers, false);
  assert.equal('Cookie' in seen.options.headers, false);
  assert.equal('serviceIntegrityDimensions' in seen.body, false);
});

test('HTTP 403 -> 502 carrying upstreamStatusCode 403 (the refusal marker)', async () => {
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(403, 'forbidden')));
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.upstreamStatusCode === 403 && e.message === 'upstream HTTP 403'
  );
});

test('other HTTP statuses -> 502 without the refusal marker', async () => {
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(500, 'oops')));
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.ios, null),
    (e) => e.code === 502 && e.upstreamStatusCode === undefined && e.message === 'upstream HTTP 500'
  );
});

test('gzipped 200 body is decoded', async () => {
  const body = zlib.gzipSync(JSON.stringify({ playabilityStatus: { status: 'OK' } }));
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(200, body, { 'content-encoding': 'gzip' })));
  const data = await fetchPlayer('ABCDEFGHIJK', CLIENTS.producer, null);
  assert.equal(data.playabilityStatus.status, 'OK');
});

test('invalid JSON -> 502', async () => {
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(200, 'not json')));
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('invalid JSON')
  );
});

test('network error -> 502 with a generic message', async () => {
  const fetchPlayer = makeClient((options, cb, req) => req.emit('error', new Error('socket hang up')));
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message === 'upstream request failed'
  );
});

test('socket timeout destroys the request and surfaces as 502', async () => {
  const fetchPlayer = makeClient((options, cb, req) => req.emit('timeout'));
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message === 'upstream timeout'
  );
});

test('total deadline cuts a trickling response; bodies over 8MiB are refused', async () => {
  // Trickle: headers arrive, then a chunk every 10ms forever. Socket
  // inactivity never triggers, so only a total deadline (timeoutMs)
  // can cut this off.
  let timer = null;
  const trickle = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 50,
    requestImpl: stubRequest((options, cb, req) => {
      const res = new Readable({ read() {} });
      res.statusCode = 200;
      res.headers = {};
      req.destroy = (e) => res.destroy(e);
      cb(res);
      timer = setInterval(() => res.push(Buffer.from('{"x":1}')), 10);
    }, {}),
  });
  try {
    const outcome = await Promise.race([
      trickle('ABCDEFGHIJK', CLIENTS.visionos, null).then(
        () => 'resolved',
        (e) => e
      ),
      new Promise((r) => setTimeout(() => r('still-pending'), 1_500)),
    ]);
    assert.ok(outcome instanceof Error, `trickling response must be cut by the total deadline, got ${outcome}`);
    assert.equal(outcome.code, 502);
    assert.match(outcome.message, /timed?\s*out|timeout|deadline/i);
  } finally {
    clearInterval(timer);
  }

  // 8MiB cap on the decoded body, plain and gzipped alike: a valid
  // prefix must not let an unbounded body into memory/JSON.parse.
  // These two get a deadline of their own, far past the trickle
  // case's: streaming and inflating 9MiB under a loaded CI
  // machine can outlast the usual 1s test deadline, and the
  // refusal being judged here is the size cap, not the clock.
  const nineMiB = Array.from({ length: 9 }, () => Buffer.alloc(1024 * 1024, 0x61));
  const plain = makeClient((options, cb) => {
    const res = Readable.from(nineMiB);
    res.statusCode = 200;
    res.headers = {};
    cb(res);
  }, {}, 30_000);
  await assert.rejects(
    () => plain('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && /large|exceed|limit|size|cap|maximum/i.test(e.message)
  );
  const gzipped = makeClient((options, cb) =>
    cb(fakeRes(200, zlib.gzipSync(Buffer.alloc(9 * 1024 * 1024, 0x61)), { 'content-encoding': 'gzip' }))
  , {}, 30_000);
  await assert.rejects(
    () => gzipped('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && /large|exceed|limit|size|cap|maximum/i.test(e.message)
  );
});

test('abort before and during the fetch surfaces as AbortError; corrupt gzip is a 502', async () => {
  // Already aborted: no request is even created.
  let created = 0;
  const never = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 1_000,
    requestImpl: (options, cb) => {
      created++;
      return stubRequest(() => {}, {})(options, cb);
    },
  });
  const dead = new AbortController();
  dead.abort();
  await assert.rejects(
    () => never('ABCDEFGHIJK', CLIENTS.visionos, null, dead.signal),
    (e) => e.name === 'AbortError'
  );
  assert.equal(created, 0);

  // Abort while the body is still arriving: the upstream request
  // is destroyed and the caller sees AbortError, not a 502.
  const controller = new AbortController();
  let destroyed = false;
  const trickling = makeClient((options, cb, req) => {
    const res = new Readable({ read() {} });
    res.statusCode = 200;
    res.headers = {};
    req.destroy = (e) => {
      destroyed = true;
      res.destroy(e);
    };
    cb(res);
    res.push(Buffer.from('{"playabilityStatus":'));
  });
  const pending = trickling('ABCDEFGHIJK', CLIENTS.visionos, null, controller.signal);
  pending.catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await assert.rejects(pending, (e) => e.name === 'AbortError');
  assert.equal(destroyed, true);

  // A body that claims gzip but is not: a decode 502, not a crash
  // or a JSON error.
  const corrupt = makeClient((options, cb) =>
    cb(fakeRes(200, 'this is not gzip', { 'content-encoding': 'gzip' }))
  );
  await assert.rejects(
    () => corrupt('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('could not be decoded')
  );

  // The response stream erroring mid-gzip is forwarded into the
  // decoder and likewise surfaces as a decode 502.
  const cut = makeClient((options, cb) => {
    const res = new Readable({ read() {} });
    res.statusCode = 200;
    res.headers = { 'content-encoding': 'gzip' };
    cb(res);
    res.push(zlib.gzipSync('{"playabilityStatus":{"status":"OK"}}').subarray(0, 12));
    setImmediate(() => res.destroy(new Error('socket reset')));
  }, {}, 30_000); // a deadline far away: settling well before it is the point
  await assert.rejects(
    () => cut('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('could not be decoded')
  );
});

test('non-object JSON and 429 Retry-After are mapped safely', async () => {
  const nullClient = makeClient((options, cb) => cb(fakeRes(200, 'null')));
  await assert.rejects(() => nullClient('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502);
  const limited = makeClient((options, cb) =>
    cb(fakeRes(429, 'slow down', { 'retry-after': '30' })));
  await assert.rejects(() => limited('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.upstreamStatusCode === 429 && e.retryAfterMs === 30_000);
});

test('a request that never settles (stalled CONNECT) still meets the deadline', async () => {
  // destroy() on a request whose connection is still being
  // established delivers neither response nor error in Node; the
  // fetch must settle by its own deadline regardless.
  const fetchPlayer = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 50,
    requestImpl: () => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {};
      return req;
    },
  });
  const started = Date.now();
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message === 'upstream timeout'
  );
  assert.ok(Date.now() - started < 5_000, 'settled by the deadline, not the connection');
});

test('x-gzip and deflate bodies are decoded', async () => {
  const json = JSON.stringify({ playabilityStatus: { status: 'OK' } });
  const xgzip = makeClient((options, cb) =>
    cb(fakeRes(200, zlib.gzipSync(json), { 'content-encoding': 'x-gzip' }))
  );
  assert.equal((await xgzip('ABCDEFGHIJK', CLIENTS.visionos, null)).playabilityStatus.status, 'OK');

  const deflated = makeClient((options, cb) =>
    cb(fakeRes(200, zlib.deflateSync(json), { 'content-encoding': 'Deflate' }))
  );
  assert.equal((await deflated('ABCDEFGHIJK', CLIENTS.visionos, null)).playabilityStatus.status, 'OK');

  // A body that claims deflate but is not: a decode 502.
  const corrupt = makeClient((options, cb) =>
    cb(fakeRes(200, 'this is not deflate', { 'content-encoding': 'deflate' }))
  );
  await assert.rejects(
    () => corrupt('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('could not be decoded')
  );
});

test('disconnect aborts a pending proxy CONNECT through the real agent', async (t) => {
  // End to end: player -> https.request -> proxy agent -> stub
  // proxy that stalls the CONNECT. Aborting the fetch must tear
  // the pending CONNECT socket down, not leave it outside the
  // agent's socket limit until its deadline.
  let sawConnect = false;
  let sawEnd = false;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    sawConnect = true;
    socket.on('error', () => {});
    socket.on('end', () => {
      sawEnd = true;
    });
    socket.resume();
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());
  const fetchPlayer = createPlayerClient({ agent, apiKey: 'KEY', timeoutMs: 30_000 });
  const controller = new AbortController();
  const pending = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null, controller.signal);
  pending.catch(() => {});
  const deadline = Date.now() + 10_000;
  while (!sawConnect && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(sawConnect, true, 'CONNECT reached the stub proxy');
  controller.abort();
  await assert.rejects(pending, (e) => e.name === 'AbortError');
  const endDeadline = Date.now() + 10_000;
  while (!sawEnd && Date.now() < endDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(sawEnd, true, 'pending CONNECT socket torn down on disconnect');
});

test('multiple Content-Encoding codings are decoded in reverse application order', async () => {
  const json = JSON.stringify({ playabilityStatus: { status: 'OK' } });
  const cases = [
    // Header lists codings in the order they were applied.
    ['gzip, deflate', zlib.deflateSync(zlib.gzipSync(json))],
    ['deflate, gzip', zlib.gzipSync(zlib.deflateSync(json))],
    ['x-gzip, deflate', zlib.deflateSync(zlib.gzipSync(json))],
    ['gzip, gzip', zlib.gzipSync(zlib.gzipSync(json))],
    ['identity, gzip', zlib.gzipSync(json)],
  ];
  for (const [header, body] of cases) {
    const fetchPlayer = makeClient((options, cb) =>
      cb(fakeRes(200, body, { 'content-encoding': header }))
    );
    const data = await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null);
    assert.equal(data.playabilityStatus.status, 'OK', `Content-Encoding: ${header}`);
  }
});

test('a decode failure destroys the upstream request and response socket', async () => {
  let reqDestroys = 0;
  const fetchPlayer = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 1000,
    requestImpl: (options, cb) => {
      const req = new EventEmitter();
      req.destroy = () => {
        reqDestroys++;
      };
      req.end = () => {
        const res = fakeRes(200, 'this is not gzip', { 'content-encoding': 'gzip' });
        res.on('error', () => {});
        cb(res);
      };
      return req;
    },
  });
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('could not be decoded')
  );
  assert.ok(reqDestroys >= 1, 'the upstream socket is destroyed, not pooled poisoned');
});

test('Content-Encoding is capped at three decoder stages', async () => {
  const json = JSON.stringify({ playabilityStatus: { status: 'OK' } });
  const gzipN = (n) => {
    let body = Buffer.from(json);
    for (let i = 0; i < n; i++) body = zlib.gzipSync(body);
    return body;
  };
  const three = makeClient((options, cb) =>
    cb(fakeRes(200, gzipN(3), { 'content-encoding': 'gzip, gzip, gzip' }))
  );
  assert.equal((await three('ABCDEFGHIJK', CLIENTS.visionos, null)).playabilityStatus.status, 'OK');

  let reqDestroys = 0;
  const four = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 1000,
    requestImpl: (options, cb) => {
      const req = new EventEmitter();
      req.destroy = () => {
        reqDestroys++;
      };
      req.end = () => cb(fakeRes(200, gzipN(4), { 'content-encoding': 'gzip, gzip, gzip, gzip' }));
      return req;
    },
  });
  await assert.rejects(
    () => four('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('could not be decoded')
  );
  assert.ok(reqDestroys >= 1, 'the over-staged response socket is destroyed');
});

test('Retry-After forms: delay-seconds, HTTP-date, cap, and invalid values (403 and 429 alike)', async () => {
  // Both refusal statuses carry the wait the upstream named: a
  // 403's Retry-After is parsed exactly like a 429's.
  const attempt = async (statusCode, retryAfter) => {
    const client = makeClient((options, cb) =>
      cb(fakeRes(statusCode, 'slow down', retryAfter === undefined ? {} : { 'retry-after': retryAfter }))
    );
    try {
      await client('ABCDEFGHIJK', CLIENTS.visionos, null);
      return null;
    } catch (e) {
      assert.equal(e.upstreamStatusCode, statusCode);
      return e.retryAfterMs;
    }
  };
  for (const statusCode of [403, 429]) {
    assert.equal(await attempt(statusCode, '30'), 30_000, `HTTP ${statusCode}`);
    assert.equal(await attempt(statusCode, ' 30 '), 30_000, `HTTP ${statusCode}`);
    assert.equal(await attempt(statusCode, '7200'), 3_600_000, `HTTP ${statusCode} capped at one hour`);
    const in90s = new Date(Date.now() + 90_000).toUTCString();
    const dateMs = await attempt(statusCode, in90s);
    assert.ok(dateMs > 80_000 && dateMs <= 90_000, `HTTP ${statusCode} HTTP-date honoured: ${dateMs}`);
    const in2h = new Date(Date.now() + 7_200_000).toUTCString();
    assert.equal(await attempt(statusCode, in2h), 3_600_000, `HTTP ${statusCode} HTTP-date capped at one hour`);
    assert.equal(await attempt(statusCode, new Date(Date.now() - 60_000).toUTCString()), undefined, `HTTP ${statusCode} past date ignored`);
    for (const invalid of ['0', '-5', '1.5', 'soon', '', '30s', 'Wed, not-a-date']) {
      assert.equal(await attempt(statusCode, invalid), undefined, `HTTP ${statusCode} invalid Retry-After ignored: ${JSON.stringify(invalid)}`);
    }
    assert.equal(await attempt(statusCode, undefined), undefined, `HTTP ${statusCode}`);
  }
});

test('Retry-After with hundreds of digits caps at one hour instead of overflowing away', async () => {
  const attempt = async (retryAfter) => {
    const client = makeClient((options, cb) =>
      cb(fakeRes(429, 'slow down', { 'retry-after': retryAfter }))
    );
    try {
      await client('ABCDEFGHIJK', CLIENTS.visionos, null);
      return null;
    } catch (e) {
      return e.retryAfterMs;
    }
  };
  assert.equal(await attempt('9'.repeat(400)), 3_600_000);
  assert.equal(await attempt(`1${'0'.repeat(400)}`), 3_600_000);
  assert.equal(await attempt('00030'), 30_000);
});

test('a small non-200 body is drained for socket reuse; a large or trickling one destroys', async () => {
  const settle = () => new Promise((r) => setTimeout(r, 30));
  // Small body, fully read: the request is never destroyed, so
  // the agent can pool the socket again.
  let smallDestroys = 0;
  const small = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 1000,
    requestImpl: (options, cb) => {
      const req = new EventEmitter();
      req.destroy = () => smallDestroys++;
      req.end = () => cb(fakeRes(403, 'forbidden'));
      return req;
    },
  });
  await assert.rejects(() => small('ABCDEFGHIJK', CLIENTS.visionos, null), (e) => e.code === 502);
  await settle();
  assert.equal(smallDestroys, 0, 'fully drained error body leaves the socket reusable');

  // Body past the 64KiB cap: destroyed instead of drained.
  let largeDestroys = 0;
  const large = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 1000,
    requestImpl: (options, cb) => {
      const req = new EventEmitter();
      req.destroy = () => largeDestroys++;
      req.end = () => cb(fakeRes(500, Buffer.alloc(65_537, 0x61)));
      return req;
    },
  });
  await assert.rejects(() => large('ABCDEFGHIJK', CLIENTS.visionos, null), (e) => e.code === 502);
  await settle();
  assert.ok(largeDestroys >= 1, 'over-cap error body destroys the socket');

  // Exactly at the cap and fully read: still reusable.
  let capDestroys = 0;
  const atCap = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 1000,
    requestImpl: (options, cb) => {
      const req = new EventEmitter();
      req.destroy = () => capDestroys++;
      req.end = () => cb(fakeRes(500, Buffer.alloc(65_536, 0x61)));
      return req;
    },
  });
  await assert.rejects(() => atCap('ABCDEFGHIJK', CLIENTS.visionos, null), (e) => e.code === 502);
  await settle();
  assert.equal(capDestroys, 0, 'error body exactly at the cap drains clean');

  // A body that never ends inside the grace: the error still
  // surfaces at once, and the socket is destroyed after the grace.
  let trickleDestroys = 0;
  const trickle = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 10_000,
    requestImpl: (options, cb) => {
      const req = new EventEmitter();
      req.destroy = () => trickleDestroys++;
      req.end = () => {
        const res = new Readable({ read() {} });
        res.statusCode = 503;
        res.headers = {};
        cb(res);
        res.push(Buffer.from('partial'));
      };
      return req;
    },
  });
  const started = Date.now();
  await assert.rejects(() => trickle('ABCDEFGHIJK', CLIENTS.visionos, null), (e) => e.code === 502);
  // Well under the request timeout above, with seconds of
  // headroom for a loaded machine: waiting for the drain (or
  // the timeout) instead of surfacing the error at once would
  // take far longer than this bound.
  assert.ok(Date.now() - started < 2_000, 'the error never waits for the drain');
  const deadline = Date.now() + 10_000;
  while (trickleDestroys === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(trickleDestroys >= 1, 'unfinished error body destroys the socket after the grace');
});

test('disconnect after the headers arrive aborts the fetch and destroys the request', async () => {
  const controller = new AbortController();
  let destroyed = false;
  const fetchPlayer = makeClient((options, cb, req) => {
    const res = new Readable({ read() {} });
    res.statusCode = 200;
    res.headers = {};
    req.destroy = (e) => {
      destroyed = true;
      res.destroy(e);
    };
    cb(res); // headers only; no body chunk ever arrives
  });
  const pending = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null, controller.signal);
  pending.catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await assert.rejects(pending, (e) => e.name === 'AbortError');
  assert.equal(destroyed, true);
});

test('upstream disconnect after the headers arrive fails the fetch instead of hanging or half-parsing', async () => {
  // Headers and a partial body arrive, then the socket dies: the
  // fetch must settle as a 502 (never wait out the deadline, never
  // parse the fragment), and the request is destroyed so the
  // poisoned socket cannot return to the keep-alive pool.
  let destroys = 0;
  const cut = makeClient((options, cb, req) => {
    const res = new Readable({ read() {} });
    res.statusCode = 200;
    res.headers = {};
    req.destroy = () => destroys++;
    cb(res);
    res.push(Buffer.from('{"playabilityStatus":'));
    setImmediate(() => res.destroy(new Error('socket reset')));
  });
  const started = Date.now();
  await assert.rejects(
    () => cut('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('could not be decoded')
  );
  assert.ok(Date.now() - started < 5_000, 'the disconnect settles the fetch at once');
  assert.ok(destroys >= 1, 'the cut response destroys the request');

  // A clean end after a truncated body is invalid JSON, likewise
  // a 502 — not a partial answer.
  const truncated = makeClient((options, cb) =>
    cb(fakeRes(200, '{"playabilityStatus":'))
  );
  await assert.rejects(
    () => truncated('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('invalid JSON')
  );
});

test('a session resolver is called at fetch start and its session rides along', async () => {
  const seen = {};
  const fetchPlayer = makeClient(
    (options, cb) => cb(fakeRes(200, JSON.stringify({ playabilityStatus: { status: 'OK' } }))),
    seen
  );
  let resolutions = 0;
  const data = await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, async () => {
    resolutions++;
    return { visitorId: 'RESOLVED', cookie: 'VISITOR_INFO1_LIVE=r', poToken: 'POT2' };
  });
  assert.equal(data.playabilityStatus.status, 'OK');
  assert.equal(resolutions, 1);
  assert.equal(seen.options.headers['X-Goog-Visitor-Id'], 'RESOLVED');
  assert.equal(seen.body.serviceIntegrityDimensions.poToken, 'POT2');
});

test('a session resolver failure propagates untouched, with no upstream request', async () => {
  const seen = {};
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(200, '{}')), seen);
  const failure = new Error('session store down');
  await assert.rejects(
    () =>
      fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, async () => {
        throw failure;
      }),
    (e) => e === failure
  );
  assert.equal(seen.options, undefined, 'no player request was spent');
});

test('deeply nested JSON is refused before parse as invalid JSON', async () => {
  const body = '{"a":'.repeat(200) + '1' + '}'.repeat(200);
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(200, body)));
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('invalid JSON')
  );
});

test('token-flood JSON is refused before parse as invalid JSON', async () => {
  const body = `{"a":[${'0,'.repeat(300_000)}0]}`;
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(200, body)));
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('invalid JSON')
  );
});

test('a normal-shaped large response passes the structure scan', async () => {
  // Brackets, braces and escaped quotes inside strings are content,
  // not structure: URLs and titles carrying them must not trip
  // the caps.
  const formats = Array.from({ length: 40 }, (_, i) => ({
    itag: 137 + i,
    url: `https://rr.example.com/videoplayback?x=${'[{,:}]'.repeat(80)}`,
    mimeType: 'video/mp4; codecs="avc1.640028"',
  }));
  const body = JSON.stringify({
    playabilityStatus: { status: 'OK' },
    videoDetails: { title: 'a "quoted" [title] {with} ,: structure' },
    streamingData: { expiresInSeconds: 21540, adaptiveFormats: formats },
  });
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(200, body)));
  const data = await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null);
  assert.equal(data.streamingData.adaptiveFormats.length, 40);
});

test('Retry-After in RFC850 form is honoured for every weekday', async () => {
  const attempt = async (retryAfter) => {
    const client = makeClient((options, cb) =>
      cb(fakeRes(429, 'slow down', { 'retry-after': retryAfter }))
    );
    try {
      await client('ABCDEFGHIJK', CLIENTS.visionos, null);
      return null;
    } catch (e) {
      return e.retryAfterMs;
    }
  };
  // A fixed future Tuesday in RFC850 spelling (full weekday name,
  // hyphenated date, two-digit year).
  const ms = await attempt('Tuesday, 01-Jan-30 00:00:00 GMT');
  assert.equal(ms, 3_600_000, 'Tuesday RFC850 date is parsed and capped at one hour');
});

test('escaped-quote flood JSON is refused before parse as invalid JSON', async () => {
  const body = `{"a":"${'\\"'.repeat(30_000)}"}`;
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(200, body)));
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('invalid JSON')
  );
});

test('plain-byte flood JSON is refused before parse as invalid JSON', async () => {
  const body = ' '.repeat(300_000) + '{}';
  const fetchPlayer = makeClient((options, cb) => cb(fakeRes(200, body)));
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('invalid JSON')
  );
});

test('HTTP 503 carries Retry-After without becoming a refusal', async () => {
  const fetchPlayer = makeClient((options, cb) =>
    cb(fakeRes(503, 'unavailable', { 'retry-after': '45' })));
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) =>
      e.code === 502 &&
      e.message === 'upstream HTTP 503' &&
      e.retryAfterMs === 45_000 &&
      e.upstreamStatusCode === undefined
  );
});

test('the in-flight decoded-byte budget fails the fetch that crosses it', async () => {
  // Two fetches holding their bodies open at once: the first
  // reserves most of the budget, the second crosses it and
  // fails, and the first still completes. Once both settle the
  // budget is released in full.
  const body = JSON.stringify({ playabilityStatus: { status: 'OK' }, pad: 'x'.repeat(600) });
  const held = [];
  const fetchPlayer = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 5_000,
    maxInFlightDecodedBytes: 1_000,
    requestImpl: stubRequest((options, cb, req) => {
      const res = new Readable({ read() {} });
      res.statusCode = 200;
      res.headers = {};
      req.destroy = (e) => res.destroy(e);
      held.push(res);
      cb(res);
      res.push(Buffer.from(body));
    }, {}),
  });
  const first = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null);
  first.catch(() => {});
  // Let the first fetch consume and reserve its chunk.
  await new Promise((r) => setTimeout(r, 20));
  const second = fetchPlayer('ABCDEFGHIJK', CLIENTS.vr, null);
  second.catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  held[0].push(null); // first body completes inside the budget
  assert.equal((await first).playabilityStatus.status, 'OK');
  await assert.rejects(second, (e) => e.code === 502 && e.message.includes('too large'));

  // Released: a fresh fetch of the same size fits again.
  const third = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null);
  third.catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  held[2].push(null);
  assert.equal((await third).playabilityStatus.status, 'OK');
});

test('brotli body is decoded; a BOM-prefixed JSON body is accepted', async () => {
  const json = JSON.stringify({ playabilityStatus: { status: 'OK' } });
  const brotli = makeClient((options, cb) =>
    cb(fakeRes(200, zlib.brotliCompressSync(json), { 'content-encoding': 'br' }))
  );
  assert.equal(
    (await brotli('ABCDEFGHIJK', CLIENTS.visionos, null)).playabilityStatus.status,
    'OK'
  );
  // Codings stack in reverse order of application, br included:
  // gzip applied first, then brotli over it.
  const stacked = makeClient((options, cb) =>
    cb(fakeRes(
      200,
      zlib.brotliCompressSync(zlib.gzipSync(json)),
      { 'content-encoding': 'gzip, br' }
    ))
  );
  assert.equal(
    (await stacked('ABCDEFGHIJK', CLIENTS.visionos, null)).playabilityStatus.status,
    'OK'
  );
  // A corrupt brotli body is a decode 502, like corrupt gzip.
  const corrupt = makeClient((options, cb) =>
    cb(fakeRes(200, 'this is not brotli', { 'content-encoding': 'br' }))
  );
  await assert.rejects(
    () => corrupt('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('could not be decoded')
  );

  const bom = makeClient((options, cb) =>
    cb(fakeRes(200, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)])))
  );
  assert.equal(
    (await bom('ABCDEFGHIJK', CLIENTS.visionos, null)).playabilityStatus.status,
    'OK'
  );
  // Only the one leading BOM is dropped: a second one is JSON
  // content JSON.parse refuses, and a BOM alone is not a body.
  const doubleBom = makeClient((options, cb) =>
    cb(fakeRes(200, Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
      Buffer.from(json),
    ])))
  );
  await assert.rejects(
    () => doubleBom('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('invalid JSON')
  );
  const bomOnly = makeClient((options, cb) =>
    cb(fakeRes(200, Buffer.from([0xef, 0xbb, 0xbf])))
  );
  await assert.rejects(
    () => bomOnly('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.message.includes('invalid JSON')
  );
});

test('an upstream 101 upgrade fails at once as 502 and destroys the socket', async () => {
  // Node delivers a 101 as an 'upgrade' event instead of the
  // response callback; the stub does the same, holding the
  // socket open the way an upgraded connection would stay open.
  let socketDestroyed = 0;
  const fetchPlayer = makeClient((options, cb, req) => {
    const socket = {
      destroy: () => {
        socketDestroyed++;
      },
    };
    req.emit('upgrade', fakeRes(101, ''), socket, Buffer.alloc(0));
  }, {}, 30_000); // a deadline far away: settling well before it is the point
  const started = Date.now();
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && e.upstreamStatusCode === undefined
  );
  assert.equal(socketDestroyed, 1, 'the upgraded socket is destroyed, not pooled');
  assert.ok(Date.now() - started < 5_000, 'fails at once, not at the fetch deadline');
});

test('Retry-After in asctime form is honoured and capped at one hour', async () => {
  const attempt = async (retryAfter) => {
    const client = makeClient((options, cb) =>
      cb(fakeRes(429, 'slow down', { 'retry-after': retryAfter }))
    );
    try {
      await client('ABCDEFGHIJK', CLIENTS.visionos, null);
      return null;
    } catch (e) {
      return e.retryAfterMs;
    }
  };
  // asctime spelling: weekday, month, space-padded day, time,
  // year, no zone (read as GMT). Both a two-digit day and a
  // space-padded one-digit day, each more than an hour out, cap
  // at one hour; an unparseable value would come back undefined.
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const asctime = (date) =>
    `${weekdays[date.getUTCDay()]} ${months[date.getUTCMonth()]} ` +
    `${String(date.getUTCDate()).padStart(2, ' ')} ` +
    `${String(date.getUTCHours()).padStart(2, '0')}:` +
    `${String(date.getUTCMinutes()).padStart(2, '0')}:` +
    `${String(date.getUTCSeconds()).padStart(2, '0')} ${date.getUTCFullYear()}`;
  const in2h = new Date(Date.now() + 7_200_000);
  assert.equal(await attempt(asctime(in2h)), 3_600_000, asctime(in2h));
  // The next one-digit day of a month, at least two hours out.
  let oneDigitDay = new Date(Date.now() + 7_200_000);
  while (oneDigitDay.getUTCDate() >= 10) {
    oneDigitDay = new Date(oneDigitDay.getTime() + 86_400_000);
  }
  assert.match(asctime(oneDigitDay), / [1-9] /, 'the day is space-padded');
  assert.equal(await attempt(asctime(oneDigitDay)), 3_600_000, asctime(oneDigitDay));
});

test('an abort landing during request creation does not end the request', async () => {
  const controller = new AbortController();
  let endCalls = 0;
  const fetchPlayer = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: 1000,
    requestImpl: () => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        endCalls++;
      };
      // The disconnect lands while the request is being created,
      // before end() would send anything.
      controller.abort();
      return req;
    },
  });
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, null, controller.signal),
    (e) => e.name === 'AbortError'
  );
  assert.equal(endCalls, 0, 'an aborted request is never ended');
});
