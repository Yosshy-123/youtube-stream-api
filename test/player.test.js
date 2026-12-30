'use strict';
// Player client tests, mostly with a stubbed https.request:
// the real request shaping, status mapping (incl. the
// upstream-403/429 marker service.js relies on), body
// decoding, size caps and deadlines run unmodified. One
// success-path test runs over a real socket instead, so
// pooled-socket reuse is judged where a socket exists.

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { createPlayerClient } = require('../src/player');
const { drainErrorBody } = require('../src/drain');
const CLIENTS = require('../src/clients');
const { realSleep, flush, waitFor, raceTimeout, testConfig, stubHttpRes, trackLiveTimers, listen, trackSockets, rejectsCode, rejectsCodeMessage, rejectsCodeMessageIncludes } = require('../test-helpers/common');
const { makeAgentFor, refusingProxy } = require('../test-helpers/agent');

const OK_JSON = '{"playabilityStatus":{"status":"OK"}}';

// respond(options, cb, req) decides what the stubbed request does.
const stubRequest = (respond, seen = {}) => (options, cb) => {
  const req = new EventEmitter();
  req.destroy = (e) => req.emit('error', e);
  req.end = (body) => {
    seen.options = options;
    seen.rawBody = body;
    seen.body = JSON.parse(body);
    respond(options, cb, req);
  };
  return req;
};

// A destroy counter for a stubbed request: install(req,
// onDestroy) replaces req.destroy with a counting form
// that also runs onDestroy; count() reads the tally.
const destroyCounter = () => {
  let count = 0;
  return {
    install(req, onDestroy) {
      req.destroy = (e) => { count++; onDestroy?.(e); };
    },
    count: () => count,
  };
};

// A client with the harness defaults stated once; a test
// states only the options it varies (its request stub, a
// deadline, a byte budget); no resolver means no session
// and no signal means a live one.
const makeClientRaw = (options) => {
  const fetchPlayer = createPlayerClient({
    agent: null,
    apiKey: 'KEY',
    timeoutMs: testConfig.upstreamTimeoutMs,
    maxInFlightDecodedBytes: testConfig.maxInFlightDecodedBytes,
    maxHeaderSizeBytes: testConfig.maxHeaderSizeBytes,
    ...options,
  });
  return (id, client, resolveSession = async () => null, signal = new AbortController().signal) =>
    fetchPlayer(id, client, resolveSession, { signal });
};
const makeClient = (respond, seen = {}, timeoutMs = testConfig.upstreamTimeoutMs) =>
  makeClientRaw({ timeoutMs, requestImpl: stubRequest(respond, seen) });

// An upstream timeout, flagged when session resolution is
// what spent the deadline (undefined when the request did).
const isUpstreamTimeout = (sessionResolutionTimeout) => (e) =>
  e.code === 502 &&
  e.message === 'upstream timeout' &&
  e.sessionResolutionTimeout === sessionResolutionTimeout;

test('200 JSON is parsed; only the visitor id rides along', async () => {
  const seen = {};
  const fetchPlayer = makeClient((options, cb) =>
    cb(stubHttpRes(200, OK_JSON)), seen);
  let resolutions = 0;
  const data = await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, async () => {
    resolutions++;
    return {
      visitorId: 'VISITOR',
      // Stray fields a session object might carry: neither may
      // reach the wire — the visitor id alone is the session.
      cookie: 'STRAY-COOKIE',
      poToken: 'STRAY-PO-TOKEN',
    };
  });
  assert.equal(resolutions, 1, 'the session resolver is called once, at fetch start');
  assert.equal(data.playabilityStatus.status, 'OK');
  for (const [key, value] of [
    ['method', 'POST'], ['hostname', 'www.youtube.com'],
    ['maxHeaderSize', testConfig.maxHeaderSizeBytes],
    ['timeout', testConfig.upstreamTimeoutMs],
    ['path', '/youtubei/v1/player?key=KEY&prettyPrint=false'],
  ]) assert.equal(seen.options[key], value, key);
  // The whole header set: the visitor id is the whole
  // session on the wire, so a stray cookie or PO token on
  // the session object appears nowhere in it or the body.
  assert.deepEqual(seen.options.headers, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(seen.rawBody),
    'Accept-Encoding': 'gzip',
    'User-Agent': CLIENTS.visionos.context.userAgent,
    'X-Youtube-Client-Name': CLIENTS.visionos.clientIdHeader,
    'X-Youtube-Client-Version': CLIENTS.visionos.context.clientVersion,
    'X-Goog-Visitor-Id': 'VISITOR',
  });
  assert.deepEqual(seen.body, {
    context: { client: CLIENTS.visionos.context },
    videoId: 'ABCDEFGHIJK',
    racyCheckOk: true,
    contentCheckOk: true,
  });
});

test('no session -> no visitor id is sent', async () => {
  const seen = {};
  const fetchPlayer = makeClient((options, cb) => cb(stubHttpRes(200, '{}')), seen);
  await fetchPlayer('ABCDEFGHIJK', CLIENTS.android_vr);
  assert.equal('X-Goog-Visitor-Id' in seen.options.headers, false);
});

test('non-200 statuses -> 502; only 403 and 429 carry the refusal marker', async () => {
  // 201 included: a 2xx other than 200 is still a failure,
  // not an accepted answer.
  for (const [status, marker] of [[201, undefined], [403, 403], [429, 429], [500, undefined]]) {
    const fetchPlayer = makeClient((options, cb) => cb(stubHttpRes(status, 'no')));
    await assert.rejects(
      () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
      (e) =>
        e.code === 502 &&
        e.upstreamStatusCode === marker &&
        e.message === `upstream HTTP ${status}`,
      `HTTP ${status}`
    );
  }
});

test('gzipped and identity 200 bodies are decoded', async () => {
  const gzipped = makeClient((options, cb) =>
    cb(stubHttpRes(200, zlib.gzipSync(OK_JSON), { 'content-encoding': 'gzip' })));
  assert.equal(
    (await gzipped('ABCDEFGHIJK', CLIENTS.ios_producer)).playabilityStatus.status,
    'OK'
  );
  // No header and a lone identity pass the body through untouched.
  for (const headers of [{}, { 'content-encoding': 'identity' }]) {
    const plain = makeClient((options, cb) => cb(stubHttpRes(200, OK_JSON, headers)));
    assert.equal(
      (await plain('ABCDEFGHIJK', CLIENTS.ios_producer)).playabilityStatus.status,
      'OK',
      JSON.stringify(headers)
    );
  }
  // A body arriving in several chunks, split inside the
  // JSON, is assembled before it is parsed.
  const chunked = makeClient((options, cb) => {
    const res = Readable.from([
      Buffer.from(OK_JSON.slice(0, 10)),
      Buffer.from(OK_JSON.slice(10)),
    ]);
    res.statusCode = 200;
    res.headers = {};
    cb(res);
  });
  assert.equal(
    (await chunked('ABCDEFGHIJK', CLIENTS.ios_producer)).playabilityStatus.status,
    'OK'
  );
});

test('a cleanly decoded body leaves the upstream request undestroyed', async (t) => {
  // Socket reuse: a 200 body read to its end (gzipped here)
  // must not be torn down, so the agent can pool the socket.
  // The deadline is mocked so it can be ticked past after
  // the fetch settles: a deadline timer left armed would
  // then fire into the settled fetch, destroying the pooled
  // request and aborting the CONNECT signal long after the
  // answer landed.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reqDestroys = destroyCounter();
  const seen = {};
  const fetchPlayer = makeClient((options, cb, req) => {
    reqDestroys.install(req);
    cb(stubHttpRes(
      200,
      zlib.gzipSync(OK_JSON),
      { 'content-encoding': 'gzip' }
    ));
  }, seen, 1000);
  const data = await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos);
  assert.equal(data.playabilityStatus.status, 'OK');
  assert.equal(reqDestroys.count(), 0, 'the clean fetch destroys nothing');
  t.mock.timers.tick(1_000);
  assert.equal(reqDestroys.count(), 0, 'no deadline timer fires into the settled fetch');
  assert.equal(
    seen.options.proxyConnectSignal.aborted,
    false,
    'the settled fetch\'s CONNECT signal is not aborted after the fact'
  );
});

test('two successful fetches over a real socket reuse the pooled connection', async (t) => {
  // The stubbed-request tests cannot show the socket
  // returning to the agent pool: no socket exists there.
  // Here the production agent's createConnection is pointed
  // at a real local server (the homepageProvider shape in
  // test-helpers/session.js) that answers each request on
  // the connection it arrived on, keep-alive, so the second
  // fetch on the same agent reuses the first socket only if
  // the success path left it pooled.
  let connections = 0;
  let requests = 0;
  const server = net.createServer((socket) => {
    connections++;
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const headEnd = buffer.indexOf('\r\n\r\n');
        if (headEnd === -1) return;
        const head = buffer.subarray(0, headEnd).toString('latin1');
        const length = Number(/^content-length:\s*(\d+)$/im.exec(head)[1]);
        if (buffer.length < headEnd + 4 + length) return;
        buffer = buffer.subarray(headEnd + 4 + length);
        requests++;
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n' +
          `Content-Length: ${Buffer.byteLength(OK_JSON)}\r\n\r\n${OK_JSON}`
        );
      }
    });
  });
  trackSockets(t, server);
  await listen(server);
  const agent = makeAgentFor(t, null);
  agent.createConnection = (options, cb) => {
    const socket = net.connect(server.address().port, '127.0.0.1', () => cb(null, socket));
    socket.on('error', () => {});
  };
  const fetchPlayer = makeClientRaw({ agent, requestImpl: https.request });
  assert.equal(
    (await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos)).playabilityStatus.status,
    'OK'
  );
  assert.equal(
    (await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos)).playabilityStatus.status,
    'OK'
  );
  assert.equal(requests, 2, 'both fetches reached the stub server');
  assert.equal(connections, 1, 'the second fetch reused the pooled socket');
});

test('a response head past the parser header count loses late headers, not correctness', async (t) => {
  // Node's client parser keeps the first 1,000 response
  // headers and silently drops the rest within the header
  // size bound; there is no client option that raises the
  // count. A Content-Encoding past that point is therefore
  // unseen and the gzipped body passes through undecoded,
  // failing as invalid JSON -- an ordinary route failure,
  // never a silently misread success. The same head with
  // Content-Encoding early decodes as usual.
  const filler = Array.from({ length: 1_005 }, (_, i) => `X-H-${i}: v\r\n`).join('');
  const gzipped = zlib.gzipSync(OK_JSON);
  let lateEncoding = true;
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      const head = lateEncoding
        ? `HTTP/1.1 200 OK\r\n${filler}Content-Encoding: gzip\r\n`
        : `HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\n${filler}`;
      socket.end(Buffer.concat([
        Buffer.from(`${head}Content-Length: ${gzipped.length}\r\n\r\n`),
        gzipped,
      ]));
    });
  });
  trackSockets(t, server);
  await listen(server);
  const agent = makeAgentFor(t, null);
  agent.createConnection = (options, cb) => {
    const socket = net.connect(server.address().port, '127.0.0.1', () => cb(null, socket));
    socket.on('error', () => {});
  };
  const fetchPlayer = makeClientRaw({ agent, requestImpl: https.request });
  await rejectsCodeMessageIncludes(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
    502, 'invalid JSON', 'a dropped Content-Encoding fails the fetch');
  lateEncoding = false;
  assert.equal(
    (await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos)).playabilityStatus.status,
    'OK',
    'an early Content-Encoding survives the same head'
  );
});

test('a body that is not a JSON object -> 502', async () => {
  for (const body of [
    'not json',
    'null', // valid JSON, not an object
    '[]', // valid JSON, an array is not the player object
    '123', // valid JSON, a number is not the player object
    '{"playabilityStatus":', // truncated
    // No BOM is stripped: JSON.parse refuses the prefixed body.
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(OK_JSON)]),
  ]) {
    const fetchPlayer = makeClient((options, cb) => cb(stubHttpRes(200, body)));
    await rejectsCodeMessageIncludes(
      () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
      502, 'invalid JSON', String(body).slice(0, 30));
  }
});

test('invalid UTF-8 is invalid JSON; valid UTF-8 is read as stated', async () => {
  // A 0xff byte right after the sig value: a lossy decode
  // would replace it with U+FFFD and return a stream URL
  // upstream never stated, so the body is refused whole.
  const corrupted = Buffer.concat([
    Buffer.from(
      '{"streamingData":{"adaptiveFormats":[' +
        '{"url":"https://example.com/videoplayback?sig=abc'
    ),
    Buffer.from([0xff]),
    Buffer.from('"}]}}'),
  ]);
  const bad = makeClient((options, cb) => cb(stubHttpRes(200, corrupted)));
  await rejectsCodeMessageIncludes(
    () => bad('ABCDEFGHIJK', CLIENTS.visionos), 502, 'invalid JSON');
  // Genuine multi-byte UTF-8 passes through unchanged.
  const good = makeClient((options, cb) =>
    cb(stubHttpRes(200, JSON.stringify({ videoDetails: { title: '日本語タイトル' } })))
  );
  const data = await good('ABCDEFGHIJK', CLIENTS.visionos);
  assert.equal(data.videoDetails.title, '日本語タイトル');
});

test('network error -> 502 with a generic message', async () => {
  const fetchPlayer = makeClient((options, cb, req) => req.emit('error', new Error('socket hang up')));
  await rejectsCodeMessage(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
    502, 'upstream request failed');
});

test('total deadline cuts a trickling response; bodies over 8MiB are refused', async () => {
  // Trickle: headers arrive, then a chunk every 10ms forever. Socket
  // inactivity never triggers, so only a total deadline (timeoutMs)
  // can cut this off.
  let timer = null;
  const trickle = makeClientRaw({
    timeoutMs: 50,
    requestImpl: stubRequest((options, cb, req) => {
      const res = stubHttpRes(200, null);
      req.destroy = (e) => res.destroy(e);
      cb(res);
      timer = setInterval(() => res.push(Buffer.from('{"x":1}')), 10);
    }),
  });
  try {
    const outcome = await raceTimeout(
      trickle('ABCDEFGHIJK', CLIENTS.visionos).then(
        () => 'resolved',
        (e) => e
      ),
      7_500,
      'still-pending'
    );
    assert.ok(outcome instanceof Error, `trickling response must be cut by the total deadline, got ${outcome}`);
    assert.equal(outcome.code, 502);
    assert.equal(outcome.message, 'upstream timeout');
  } finally {
    clearInterval(timer);
  }

  // 8MiB cap on the decoded body, plain and gzipped alike: a valid
  // prefix must not let an unbounded body into memory/JSON.parse,
  // and the boundary is the stated 8MiB -- exactly that much is
  // read, one byte more is refused. These get a deadline of
  // their own, far past the trickle case's: streaming and
  // inflating 8MiB under a loaded CI machine can outlast the
  // usual 5s test deadline, and the refusal being judged here
  // is the size cap, not the clock.
  const cap = 8 * 1024 * 1024;
  const overhead = JSON.stringify({ playabilityStatus: { status: 'OK' }, pad: '' }).length;
  const exactBody = JSON.stringify({
    playabilityStatus: { status: 'OK' }, pad: 'x'.repeat(cap - overhead),
  });
  assert.equal(Buffer.byteLength(exactBody), cap);
  const exact = makeClient((options, cb) => cb(stubHttpRes(200, exactBody)), {}, 30_000);
  const exactData = await exact('ABCDEFGHIJK', CLIENTS.visionos);
  assert.equal(exactData.playabilityStatus.status, 'OK', 'exactly 8MiB is read');
  const plain = makeClient((options, cb) => {
    cb(stubHttpRes(200, Buffer.alloc(cap + 1, 0x61)));
  }, {}, 30_000);
  await assert.rejects(
    () => plain('ABCDEFGHIJK', CLIENTS.visionos),
    (e) =>
      e.code === 502 &&
      e.message === 'upstream response too large' &&
      e.localResourceFailure === undefined,
    'the per-fetch cap is a route failure, not a local-resource one'
  );
  const gzipped = makeClient(
    (options, cb) =>
      cb(stubHttpRes(200, zlib.gzipSync(Buffer.alloc(cap + 1, 0x61)), { 'content-encoding': 'gzip' })),
    {},
    30_000
  );
  await rejectsCodeMessage(
    () => gzipped('ABCDEFGHIJK', CLIENTS.visionos),
    502, 'upstream response too large');
});

test('abort before and during the fetch surfaces as AbortError; corrupt gzip is a 502', async () => {
  // Already aborted: no request is even created, and the
  // session resolution is not spent either.
  let created = 0;
  let resolutions = 0;
  const never = makeClientRaw({
    timeoutMs: 1_000,
    requestImpl: (options, cb) => {
      created++;
      return stubRequest(() => {})(options, cb);
    },
});
  const dead = new AbortController();
  dead.abort();
  await assert.rejects(
    () =>
      never(
        'ABCDEFGHIJK',
        CLIENTS.visionos,
        async () => {
          resolutions++;
          return null;
        },
        dead.signal
      ),
    { name: 'AbortError' }
  );
  assert.equal(created, 0);
  assert.equal(resolutions, 0, 'a disconnected caller spends no session resolution');

  // Abort while the body is still arriving: the upstream request
  // is destroyed and the caller sees AbortError, not a 502.
  const controller = new AbortController();
  const reqDestroys = destroyCounter();
  const trickling = makeClient((options, cb, req) => {
    const res = stubHttpRes(200, null);
    reqDestroys.install(req, (e) => res.destroy(e));
    cb(res);
    res.push(Buffer.from('{"playabilityStatus":'));
  });
  const pending = trickling('ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal);
  pending.catch(() => {});
  await realSleep(200);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(reqDestroys.count() >= 1, 'the upstream request was destroyed');

  // A body that claims gzip but is not: a decode 502, not a crash
  // or a JSON error.
  const corrupt = makeClient((options, cb) =>
    cb(stubHttpRes(200, 'this is not gzip', { 'content-encoding': 'gzip' }))
  );
  await rejectsCodeMessageIncludes(
    () => corrupt('ABCDEFGHIJK', CLIENTS.visionos), 502, 'could not be decoded');

  // The response stream erroring mid-gzip is forwarded into the
  // decoder and likewise surfaces as a decode 502.
  const cut = makeClient((options, cb) => {
    const res = stubHttpRes(200, null, { 'content-encoding': 'gzip' });
    cb(res);
    res.push(zlib.gzipSync(OK_JSON).subarray(0, 12));
    setImmediate(() => res.destroy(new Error('socket reset')));
  }, {}, 30_000); // a deadline far away: settling well before it is the point
  await rejectsCodeMessageIncludes(
    () => cut('ABCDEFGHIJK', CLIENTS.visionos), 502, 'could not be decoded');
});

test('a request that never settles (stalled CONNECT) still meets the deadline', async () => {
  // destroy() on a request whose connection is still being
  // established delivers neither response nor error in Node; the
  // fetch must settle by its own deadline regardless.
  const fetchPlayer = makeClientRaw({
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
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
    // Session resolved, request spent: an ordinary recorded
    // timeout, not a session-resolution one.
    isUpstreamTimeout(undefined)
  );
  assert.ok(Date.now() - started < 5_000, 'settled by the deadline, not the connection');
});

test('the deadline timer holds the process until the fetch settles', async () => {
  // Ref'd, unlike the background timers elsewhere: the
  // awaited fetch must settle even if nothing else holds
  // the process. Judged on the real handle (a mocked
  // handle's hasRef() ignores unref()), with a resolver
  // that never settles; disconnect ends the fetch.
  const { liveTimers, restore } = trackLiveTimers();
  try {
    const controller = new AbortController();
    const fetchPlayer = makeClient(() => {}, {}, 60_000);
    const fetching = fetchPlayer(
      'ABCDEFGHIJK', CLIENTS.visionos, () => new Promise(() => {}), controller.signal
    );
    fetching.catch(() => {});
    assert.equal(liveTimers.size, 1, 'the deadline timer stands while fetching');
    assert.equal(
      [...liveTimers][0].hasRef(), true,
      'the deadline timer holds the process until the fetch settles'
    );
    controller.abort();
    await assert.rejects(fetching, { name: 'AbortError' });
    assert.equal(liveTimers.size, 0, 'settling cleared the deadline timer');
  } finally {
    restore();
  }
});

test('a request error delivered by the deadline destroy surfaces as the timeout', async () => {
  // The stub's destroy() emits the request error
  // synchronously, so the deadline's own teardown is what
  // fails the request. The caller is settled by the deadline
  // itself: the answer is the timeout, not the generic
  // request failure that error would otherwise map to.
  const fetchPlayer = makeClient(() => {}, {}, 50);
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
    isUpstreamTimeout(undefined)
  );
});

test('disconnect aborts a pending proxy CONNECT through the real agent', async (t) => {
  // End to end: player -> https.request -> proxy agent -> stub
  // proxy that stalls the CONNECT. Aborting the fetch must tear
  // the pending CONNECT socket down, not leave it outside the
  // agent's socket limit until its deadline.
  let sawEnd = false;
  const { state, url } = await refusingProxy(t, (req, socket) => {
    socket.on('end', () => {
      sawEnd = true;
    });
    socket.resume();
  });
  const agent = makeAgentFor(t, url);
  const fetchPlayer = makeClientRaw({ agent, timeoutMs: 30_000, requestImpl: https.request });
  const controller = new AbortController();
  const pending = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal);
  pending.catch(() => {});
  await waitFor(() => state.connects >= 1, 'the CONNECT to reach the proxy');
  assert.equal(state.connects, 1, 'CONNECT reached the stub proxy');
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await waitFor(() => sawEnd, 'the pending CONNECT socket to be torn down');
});

test('a fetch abandoned at its deadline starts no queued proxy CONNECT', async (t) => {
  // End to end through the real agent. Caps of 0 and 0 size
  // the socket cap at two; the first two fetches fill it with
  // pending CONNECTs the stub proxy stalls, so the third
  // queues in the agent and meets its own short deadline
  // there. When a socket then frees, the abandoned fetch must
  // start no CONNECT (ipban surface, and work nobody waits
  // for).
  const { state, url } = await refusingProxy(t, (req, socket) => {
    socket.resume();
  });
  const agent = makeAgentFor(t, url, 0, 0);
  const holder = makeClientRaw({ agent, timeoutMs: 30_000, requestImpl: https.request });
  const queued = makeClientRaw({ agent, timeoutMs: 50, requestImpl: https.request });
  const controller = new AbortController();
  const holders = [
    holder('ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal),
    holder('ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal),
  ];
  for (const held of holders) held.catch(() => {});
  await waitFor(() => state.connects >= 2, 'the first two fetches to fill the socket cap');
  assert.equal(state.connects, 2, 'both stalled CONNECTs reached the stub proxy');
  const third = queued('ABCDEFGHIJK', CLIENTS.visionos);
  await rejectsCodeMessage(third, 502, 'upstream timeout');
  assert.equal(state.connects, 2, 'the queued fetch sent no CONNECT before its deadline');
  controller.abort();
  for (const held of holders) {
    await assert.rejects(held, { name: 'AbortError' });
  }
  await realSleep(500);
  assert.equal(state.connects, 2, 'the abandoned fetch started no CONNECT when a socket freed');
});

test('a decode failure destroys the upstream request and response socket', async () => {
  const reqDestroys = destroyCounter();
  const fetchPlayer = makeClient((options, cb, req) => {
    reqDestroys.install(req);
    const res = stubHttpRes(200, 'this is not gzip', { 'content-encoding': 'gzip' });
    res.on('error', () => {});
    cb(res);
  }, {}, 1000);
  await rejectsCodeMessageIncludes(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
    502, 'could not be decoded');
  assert.ok(reqDestroys.count() >= 1, 'the upstream socket is destroyed, not pooled poisoned');
});

test('an unsupported Content-Encoding destroys the upstream socket', async () => {
  // The refusal is synchronous, before any byte is consumed; the
  // socket is destroyed rather than left streaming a body nobody
  // will read.
  const reqDestroys = destroyCounter();
  const fetchPlayer = makeClient((options, cb, req) => {
    reqDestroys.install(req);
    cb(stubHttpRes(200, zlib.gzipSync('{}'), { 'content-encoding': 'gzip, gzip' }));
  }, {}, 1000);
  await rejectsCodeMessageIncludes(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
    502, 'could not be decoded');
  assert.ok(reqDestroys.count() >= 1, 'the unsupported-encoding response socket is destroyed');
});

test('a small non-200 body is drained for socket reuse; a large or trickling one destroys', async () => {
  const settle = () => realSleep(130); // past the 100ms drain grace
  // Small body, fully read: the request is never destroyed, so
  // the agent can pool the socket again.
  const smallDestroys = destroyCounter();
  const small = makeClient((options, cb, req) => {
    smallDestroys.install(req);
    cb(stubHttpRes(403, 'forbidden'));
  }, {}, 1000);
  await rejectsCode(() => small('ABCDEFGHIJK', CLIENTS.visionos), 502);
  await settle();
  assert.equal(smallDestroys.count(), 0, 'fully drained error body leaves the socket reusable');

  // Body past the 64KiB cap: destroyed instead of drained.
  const largeDestroys = destroyCounter();
  const large = makeClient((options, cb, req) => {
    largeDestroys.install(req);
    cb(stubHttpRes(500, Buffer.alloc(65_537, 0x61)));
  }, {}, 1000);
  await rejectsCode(() => large('ABCDEFGHIJK', CLIENTS.visionos), 502);
  await waitFor(() => largeDestroys.count() >= 1, 'the over-cap error body to destroy the socket');

  // Exactly at the cap and fully read: still reusable.
  const capDestroys = destroyCounter();
  const atCap = makeClient((options, cb, req) => {
    capDestroys.install(req);
    cb(stubHttpRes(500, Buffer.alloc(65_536, 0x61)));
  }, {}, 1000);
  await rejectsCode(() => atCap('ABCDEFGHIJK', CLIENTS.visionos), 502);
  await settle();
  assert.equal(capDestroys.count(), 0, 'error body exactly at the cap drains clean');

  // A body that never ends inside the grace: the error still
  // surfaces at once, and the socket is destroyed after the grace.
  const trickleDestroys = destroyCounter();
  const trickle = makeClient((options, cb, req) => {
    trickleDestroys.install(req);
    const res = stubHttpRes(503, null);
    cb(res);
    res.push(Buffer.from('partial'));
  }, {}, 10_000);
  const started = Date.now();
  await rejectsCode(() => trickle('ABCDEFGHIJK', CLIENTS.visionos), 502);
  // Well under the request timeout above, with seconds of
  // headroom for a loaded machine: waiting for the drain (or
  // the timeout) instead of surfacing the error at once would
  // take far longer than this bound.
  assert.ok(Date.now() - started < 2_000, 'the error never waits for the drain');
  await waitFor(() => trickleDestroys.count() !== 0, 'unfinished error body to destroy the socket after the grace');
});

test('the drain total accumulates across chunks', () => {
  // Two chunks under the 64KiB cap apiece, over it together:
  // the second destroys at once, synchronously -- judged
  // here directly, where the drain grace timer cannot mask
  // a total that resets per chunk.
  const res = new EventEmitter();
  let destroys = 0;
  const req = { destroy: () => destroys++ };
  drainErrorBody(res, req);
  res.emit('data', Buffer.alloc(40 * 1_024, 0x61));
  assert.equal(destroys, 0, 'the first 40KiB chunk is under the cap');
  res.emit('data', Buffer.alloc(40 * 1_024, 0x61));
  assert.equal(destroys, 1, 'the accumulated total crosses the cap');
  // Finished, the drain's own listeners are gone: further
  // data destroys nothing again, and a further end runs no
  // second finish. The one error listener left is the
  // swallow registered when the drain started, not one
  // finish adds.
  assert.equal(res.listenerCount('data'), 0, 'no data listener stands after the finish');
  assert.equal(res.listenerCount('end'), 0, 'no end listener stands after the finish');
  res.emit('data', Buffer.alloc(40 * 1_024, 0x61));
  res.emit('end');
  assert.equal(destroys, 1, 'data after the finish destroys nothing again');
  assert.equal(res.listenerCount('error'), 1, 'only the swallow handler stands');
});

test('the drain grace is 100ms: a trickling body is destroyed at it, not before', (t) => {
  // Judged directly on a mocked clock, as the drain total
  // above is: the trickle test through the client only
  // bounds the grace loosely (destroyed eventually, error
  // surfaced at once), so a longer grace holding a pooled
  // socket would pass it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const res = new EventEmitter();
  let destroys = 0;
  const req = { destroy: () => destroys++ };
  drainErrorBody(res, req);
  res.emit('data', Buffer.from('partial'));
  t.mock.timers.tick(99);
  assert.equal(destroys, 0, 'still draining inside the grace');
  t.mock.timers.tick(1);
  assert.equal(destroys, 1, 'destroyed at the 100ms grace');
});

test('the drain grace timer is unref\'d', () => {
  // The socket being drained holds the process; the grace
  // only bounds that drain, so it must not hold the
  // process itself (drain.js). Judged directly on the
  // real handle, as the drain total and grace above are.
  const { liveTimers, restore } = trackLiveTimers();
  try {
    const res = new EventEmitter();
    let destroys = 0;
    drainErrorBody(res, { destroy: () => destroys++ });
    assert.equal(liveTimers.size, 1, 'the drain grace timer stands while draining');
    assert.equal(
      [...liveTimers][0].hasRef(), false,
      'the drain grace timer does not hold the process'
    );
    res.emit('end');
    assert.equal(liveTimers.size, 0, 'a clean drain cleared the grace timer');
    assert.equal(destroys, 0, 'a clean drain destroys nothing');
  } finally {
    restore();
  }
});

test('a non-200 body erroring mid-drain destroys the request; a late error after a clean drain is swallowed', async () => {
  // Mid-drain error: the socket cannot return to the pool, so
  // the drain destroys the request at once instead of waiting
  // out its grace period on a dead body.
  const errorDestroys = destroyCounter();
  let errorRes;
  const erroring = makeClient((options, cb, req) => {
    errorDestroys.install(req);
    errorRes = stubHttpRes(503, null);
    cb(errorRes);
    errorRes.push(Buffer.from('partial'));
  }, {}, 1000);
  await rejectsCode(() => erroring('ABCDEFGHIJK', CLIENTS.visionos), 502);
  assert.equal(errorDestroys.count(), 0, 'still draining before the error');
  errorRes.emit('error', new Error('socket reset'));
  assert.equal(errorDestroys.count(), 1, 'a mid-drain error destroys the request');
  // The destruction itself can surface as a further response
  // error; that one is swallowed, and destroys nothing again.
  assert.doesNotThrow(() => errorRes.emit('error', new Error('socket reset again')));
  assert.equal(errorDestroys.count(), 1);

  // Clean drain, then a late reset: the drain already finished
  // and removed its error listener, so a swallow handler must
  // stand in its place -- unlistened, the error would crash
  // the process -- and the reusable socket stays undestroyed.
  const cleanDestroys = destroyCounter();
  let cleanRes;
  const clean = makeClient((options, cb, req) => {
    cleanDestroys.install(req);
    cleanRes = stubHttpRes(403, 'forbidden');
    cb(cleanRes);
  }, {}, 1000);
  await rejectsCode(() => clean('ABCDEFGHIJK', CLIENTS.visionos), 502);
  // Past the 100ms drain grace, as the drain test above waits:
  // the small body has long drained clean by then.
  await realSleep(130);
  assert.equal(cleanDestroys.count(), 0, 'fully drained error body leaves the socket reusable');
  assert.doesNotThrow(
    () => cleanRes.emit('error', new Error('late reset')),
    'a late error after a clean drain is swallowed, not unlistened'
  );
  assert.equal(cleanDestroys.count(), 0, 'the late error destroys nothing');
});

test('disconnect aborts the proxy CONNECT signal handed to the agent', async () => {
  // The combined disconnect/deadline signal rides as
  // proxyConnectSignal: a caller disconnect must abort it,
  // so a pending or queued CONNECT is torn down instead of
  // starting for a fetch nobody waits for.
  const seen = {};
  const fetchPlayer = makeClient(() => {}, seen);
  const controller = new AbortController();
  const pending = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal);
  pending.catch(() => {});
  await waitFor(() => seen.options !== undefined, 'the upstream request to start');
  assert.equal(seen.options.proxyConnectSignal.aborted, false);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(seen.options.proxyConnectSignal.aborted, true, 'disconnect aborted the CONNECT signal');
});

test('a caller disconnect after a successful fetch destroys nothing', async () => {
  // The abort listener is removed when the fetch settles: a
  // later disconnect must not destroy the pooled socket the
  // cleanly read body left reusable.
  const controller = new AbortController();
  const reqDestroys = destroyCounter();
  const fetchPlayer = makeClient((options, cb, req) => {
    reqDestroys.install(req);
    cb(stubHttpRes(200, '{}'));
  });
  const data = await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal);
  assert.deepEqual(data, {});
  controller.abort();
  await flush();
  assert.equal(reqDestroys.count(), 0, 'the settled fetch left no abort listener behind');
});

test('disconnect after the headers arrive aborts the fetch and destroys the request', async () => {
  const controller = new AbortController();
  const reqDestroys = destroyCounter();
  const fetchPlayer = makeClient((options, cb, req) => {
    const res = stubHttpRes(200, null);
    reqDestroys.install(req, (e) => res.destroy(e));
    cb(res); // headers only; no body chunk ever arrives
  });
  const pending = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal);
  pending.catch(() => {});
  await realSleep(200);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(reqDestroys.count() >= 1, 'the upstream request was destroyed');
});

test('upstream disconnect after the headers arrive fails the fetch instead of hanging or half-parsing', async () => {
  // Headers and a partial body arrive, then the socket dies: the
  // fetch must settle as a 502 (never wait out the deadline, never
  // parse the fragment), and the request is destroyed so the
  // poisoned socket cannot return to the keep-alive pool.
  const destroys = destroyCounter();
  const cut = makeClient((options, cb, req) => {
    const res = stubHttpRes(200, null);
    destroys.install(req);
    cb(res);
    res.push(Buffer.from('{"playabilityStatus":'));
    setImmediate(() => res.destroy(new Error('socket reset')));
  });
  const started = Date.now();
  await rejectsCodeMessageIncludes(
    () => cut('ABCDEFGHIJK', CLIENTS.visionos), 502, 'could not be decoded');
  assert.ok(Date.now() - started < 5_000, 'the disconnect settles the fetch at once');
  assert.ok(destroys.count() >= 1, 'the cut response destroys the request');

});

test('a session resolver failure propagates untouched, with no upstream request', async () => {
  const seen = {};
  const fetchPlayer = makeClient((options, cb) => cb(stubHttpRes(200, '{}')), seen);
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

test('session resolution is inside the deadline and the disconnect', async () => {
  // A resolver that never settles cannot hold the fetch past
  // its deadline, and no request is spent.
  const seen = {};
  const hanging = makeClient((options, cb) => cb(stubHttpRes(200, '{}')), seen, 50);
  await assert.rejects(
    () => hanging('ABCDEFGHIJK', CLIENTS.visionos, () => new Promise(() => {})),
    isUpstreamTimeout(true)
  );
  assert.equal(seen.options, undefined, 'no player request was spent');

  // A disconnect during resolution settles at once as an
  // abort; the resolver settling late spends no request.
  // Creation itself is counted, not the request's end: a
  // created-but-never-ended request still opens its TCP
  // connection, so end alone would not show the spend.
  let creations2 = 0;
  const disconnecting = makeClientRaw({
    requestImpl: (options, cb) => {
      creations2++;
      return stubRequest((o, c) => c(stubHttpRes(200, '{}')))(options, cb);
    },
  });
  const controller = new AbortController();
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const pending = disconnecting(
    'ABCDEFGHIJK',
    CLIENTS.visionos,
    async () => {
      await gate;
      return null;
    },
    controller.signal
  );
  pending.catch(() => {});
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  release();
  await flush(); // let the late resolution land, if it were going to
  assert.equal(creations2, 0, 'the late resolution created no request');

  // The deadline twin: resolution settling after the deadline
  // likewise spends no request — the fetch already settled as
  // a timeout, and a late session must not revive it upstream.
  let creations3 = 0;
  const late = makeClientRaw({
    timeoutMs: 50,
    requestImpl: (options, cb) => {
      creations3++;
      return stubRequest((o, c) => c(stubHttpRes(200, '{}')))(options, cb);
    },
  });
  const { promise: gate3, resolve: release3 } = Promise.withResolvers();
  const pending3 = late('ABCDEFGHIJK', CLIENTS.visionos, async () => {
    await gate3;
    return null;
  });
  pending3.catch(() => {});
  await assert.rejects(
    pending3,
    isUpstreamTimeout(true)
  );
  release3();
  await flush(); // let the late resolution land, if it were going to
  assert.equal(creations3, 0, 'the post-deadline resolution created no request');
});

test('a normal-shaped large response is parsed', async () => {
  // Brackets, braces and escaped quotes inside strings are
  // content, not structure.
  const formats = Array.from({ length: 40 }, (_, i) => ({
    itag: 137 + i,
    url: `https://rr.example.com/videoplayback?x=${'[{,:}]'.repeat(80)}`,
    mimeType: 'video/mp4; codecs="avc1.640028"',
  }));
  const body = JSON.stringify({
    playabilityStatus: { status: 'OK' },
    videoDetails: { title: 'a "quoted" [title] {with} ,: structure' },
    streamingData: { expiresInSeconds: '3600', adaptiveFormats: formats },
  });
  const fetchPlayer = makeClient((options, cb) => cb(stubHttpRes(200, body)));
  const data = await fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos);
  assert.equal(data.streamingData.adaptiveFormats.length, 40);
});

// A budget client whose responses are held open: each request's
// response lands in held, in start order, with the body pushed
// at once only when pushBody says so.
const heldBudgetClient = (body, { pushBody = false } = {}) => {
  const held = [];
  const fetchPlayer = makeClientRaw({
    maxInFlightDecodedBytes: 1_000,
    requestImpl: stubRequest((options, cb, req) => {
      const res = stubHttpRes(200, null);
      req.destroy = (e) => res.destroy(e);
      held.push(res);
      cb(res);
      if (pushBody) res.push(Buffer.from(body));
    }),
  });
  return { fetchPlayer, held };
};

test('the in-flight decoded-byte budget fails the fetch that crosses it', async () => {
  // Two fetches holding their bodies open at once: the first
  // exactly fills the budget, the second crosses it and
  // fails, and the first still completes. Once both settle the
  // budget is released in full.
  const body = JSON.stringify({ playabilityStatus: { status: 'OK' }, pad: 'x'.repeat(954) });
  const { fetchPlayer, held } = heldBudgetClient(body, { pushBody: true });
  const first = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos);
  first.catch(() => {});
  // Let the first fetch consume and reserve its chunk: the
  // chunk's delivery is queued ahead of a setImmediate
  // round, so one flush settles it however loaded the
  // machine -- a fixed sleep only hopes it was long enough
  // and, past it, proves nothing about the staging.
  await flush();
  const second = fetchPlayer('ABCDEFGHIJK', CLIENTS.android_vr);
  second.catch(() => {});
  await flush();
  held[0].push(null); // first body completes inside the budget
  assert.equal((await first).playabilityStatus.status, 'OK');
  await assert.rejects(
    second,
    (e) => e.code === 502 && e.message.includes('too large') && e.localResourceFailure === true,
    'the budget failure is marked local (service.js neither caches nor tallies it)'
  );

  // Released: a fresh fetch of the same size fits again.
  const third = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos);
  third.catch(() => {});
  await flush();
  held[2].push(null);
  assert.equal((await third).playabilityStatus.status, 'OK');
});

test('a multi-chunk body releases its whole decoded-byte reservation', async () => {
  // The reservation accumulates per chunk and is released
  // whole when the fetch settles: a body arriving in two
  // chunks must not leak the first chunk's charge, or the
  // next fetch of the same size would cross the budget.
  const body = JSON.stringify({ playabilityStatus: { status: 'OK' }, pad: 'x'.repeat(800) });
  const { fetchPlayer, held } = heldBudgetClient(body);
  const first = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos);
  first.catch(() => {});
  await waitFor(() => held.length === 1, 'the first fetch to start');
  const half = Math.floor(body.length / 2);
  held[0].push(Buffer.from(body.slice(0, half)));
  // The first chunk is consumed and reserved on its own
  // before the second lands: its delivery is queued ahead
  // of a setImmediate round, so one flush separates the
  // chunks deterministically. A fixed sleep under load
  // could let both chunks arrive as one, and the same
  // assertions would pass with no per-chunk reservation
  // exercised at all.
  await flush();
  held[0].push(Buffer.from(body.slice(half)));
  held[0].push(null);
  assert.equal((await first).playabilityStatus.status, 'OK');

  const second = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos);
  second.catch(() => {});
  await waitFor(() => held.length === 2, 'the second fetch to start');
  held[1].push(Buffer.from(body));
  held[1].push(null);
  assert.equal(
    (await second).playabilityStatus.status,
    'OK',
    'the whole reservation was released, not only the last chunk'
  );
});

test('a cap failure beside a disconnect or the deadline surfaces as the abort or timeout', async (t) => {
  // The chunk crosses the cap and settles the decode with
  // the too-large failure; the disconnect (or deadline)
  // lands before that failure surfaces. The abort/timeout
  // is the answer, as on the connection and non-200
  // paths: the cap failure -- plain or local-resource --
  // must not mask a round nobody is waiting for, or one
  // the deadline already ended. Both cap forms are
  // staged: the in-flight budget (local) and the
  // per-fetch decode cap (plain).
  const heldClient = (options) => {
    const held = [];
    const fetchPlayer = makeClientRaw({
      ...options,
      requestImpl: stubRequest((opts, cb, req) => {
        const res = stubHttpRes(200, null);
        req.destroy = () => {};
        held.push(res);
        cb(res);
      }),
    });
    return { fetchPlayer, held };
  };

  // Disconnect beside the budget failure.
  {
    const { fetchPlayer, held } = heldClient({ maxInFlightDecodedBytes: 1_000 });
    const controller = new AbortController();
    const pending = fetchPlayer(
      'ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal
    );
    pending.catch(() => {});
    await waitFor(() => held.length === 1, 'the fetch to start');
    await flush(); // the decode is attached and reading
    held[0].push(Buffer.alloc(2_000, 0x61)); // crosses the budget
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' },
      'the disconnect surfaces, not the local cap failure');
  }

  // Disconnect beside the per-fetch decode cap.
  {
    const { fetchPlayer, held } = heldClient({});
    const controller = new AbortController();
    const pending = fetchPlayer(
      'ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal
    );
    pending.catch(() => {});
    await waitFor(() => held.length === 1, 'the fetch to start');
    await flush();
    held[0].push(Buffer.alloc(8 * 1_024 * 1_024 + 1, 0x61)); // crosses the cap
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' },
      'the disconnect surfaces, not the plain cap failure');
  }

  // Deadline beside the budget failure: the clock is
  // mocked and ticked to the deadline in the same turn
  // the cap-crossing chunk lands, before either failure
  // surfaces.
  {
    const { fetchPlayer, held } = heldClient({
      timeoutMs: 1_000, maxInFlightDecodedBytes: 1_000,
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos);
      pending.catch(() => {});
      await waitFor(() => held.length === 1, 'the fetch to start');
      await flush();
      held[0].push(Buffer.alloc(2_000, 0x61)); // crosses the budget
      t.mock.timers.tick(1_000); // the deadline lands beside it
      await assert.rejects(pending, isUpstreamTimeout(undefined),
        'the deadline surfaces, not the local cap failure');
    } finally {
      t.mock.timers.reset();
    }
  }
});

test('a stream error carrying code 502 is a decode failure, not the budget failure', async () => {
  // Only the budget failure the read loop itself raises is
  // rethrown as-is (and marked local); a mid-stream error that
  // happens to carry the outward code 502 is an ordinary
  // decode failure.
  const fetchPlayer = makeClient((options, cb, req) => {
    const res = stubHttpRes(200, null);
    req.destroy = () => {};
    cb(res);
    res.push(Buffer.from('{"playabilityStatus":'));
    const err = new Error('socket said 502');
    err.code = 502;
    res.destroy(err);
  });
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
    (e) =>
      e.code === 502 &&
      e.message === 'upstream response could not be decoded' &&
      e.localResourceFailure === undefined
  );
});

test('non-gzip codings are decode failures', async () => {
  // gzip is the only coding accepted back, however the body is
  // actually coded and however codings are stacked.
  for (const [header, body] of [
    ['br', zlib.brotliCompressSync(OK_JSON)],
    ['x-gzip', zlib.gzipSync(OK_JSON)],
    ['gzip, gzip', zlib.gzipSync(zlib.gzipSync(OK_JSON))],
  ]) {
    const fetchPlayer = makeClient((options, cb) =>
      cb(stubHttpRes(200, body, { 'content-encoding': header })));
    await rejectsCodeMessageIncludes(
      () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
      502, 'could not be decoded', `Content-Encoding: ${header}`);
  }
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
    req.emit('upgrade', stubHttpRes(101, ''), socket, Buffer.alloc(0));
  }, {}, 30_000); // a deadline far away: settling well before it is the point
  const started = Date.now();
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos),
    (e) => e.code === 502 && e.upstreamStatusCode === undefined
  );
  assert.equal(socketDestroyed, 1, 'the upgraded socket is destroyed, not pooled');
  assert.ok(Date.now() - started < 5_000, 'fails at once, not at the fetch deadline');
});

test('an abort landing during request creation does not end the request', async () => {
  const controller = new AbortController();
  let endCalls = 0;
  const fetchPlayer = makeClientRaw({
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
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal),
    { name: 'AbortError' }
  );
  assert.equal(endCalls, 0, 'an aborted request is never ended');
});

test('an abort landing as the response arrives destroys it unread', async () => {
  // The disconnect fires inside the response callback, before
  // the fetch resumes: the arrived response must be destroyed
  // and the caller sees AbortError, not a parsed body. The
  // body is held open with autoDestroy off, as the deadline
  // twin below holds its late response: the abort itself
  // already destroys the request once and settles the caller,
  // so only the response arriving destroyed -- and the
  // request destroyed again for it -- shows the fetch
  // refused the body instead of reading it behind the
  // caller's back. Read clean, this response would end
  // undestroyed.
  const controller = new AbortController();
  const reqDestroys = destroyCounter();
  let res;
  const fetchPlayer = makeClient((options, cb, req) => {
    reqDestroys.install(req);
    res = new Readable({ read() {}, autoDestroy: false });
    res.statusCode = 200;
    res.headers = {};
    res.on('error', () => {});
    res.push(OK_JSON);
    res.push(null);
    controller.abort();
    cb(res);
  }, {}, 1_000);
  await assert.rejects(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos, async () => null, controller.signal),
    { name: 'AbortError' }
  );
  await waitFor(() => res.destroyed, 'the arrived response to be destroyed unread');
  assert.ok(reqDestroys.count() >= 2, 'the request is destroyed again for the arrived response');
});

test('a response arriving after the deadline is destroyed unread', async () => {
  // The request settles neither way by the deadline (a stalled
  // CONNECT shape: destroy() delivers no error), the caller
  // times out, and only then does the stub answer. The late
  // response must be destroyed, not parsed for a caller that
  // already settled.
  let answer;
  const reqDestroys = destroyCounter();
  const fetchPlayer = makeClient((options, cb, req) => {
    reqDestroys.install(req);
    answer = cb;
  }, {}, 50);
  await rejectsCodeMessage(
    () => fetchPlayer('ABCDEFGHIJK', CLIENTS.visionos), 502, 'upstream timeout');
  const res = new Readable({ read() {}, autoDestroy: false });
  res.statusCode = 200;
  res.headers = {};
  res.on('error', () => {});
  res.push(OK_JSON);
  res.push(null);
  answer(res);
  await waitFor(() => res.destroyed, 'the late response to be destroyed');
  assert.ok(reqDestroys.count() >= 2, 'the request is destroyed again for the late response');
});
