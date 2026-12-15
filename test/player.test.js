'use strict';
// Player client tests with a stubbed https.request: the real request
// shaping, status mapping (incl. the upstream-403 marker service.js
// relies on) and body decoding run unmodified.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const zlib = require('zlib');
const { createPlayerClient } = require('../src/player');
const CLIENTS = require('../src/clients');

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

const makeClient = (respond, seen = {}) =>
  createPlayerClient({ agent: null, apiKey: 'KEY', timeoutMs: 1000, requestImpl: stubRequest(respond, seen) });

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
  assert.match(seen.options.path, /\/youtubei\/v1\/player\?key=KEY/);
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
    (e) => e.code === 502 && /invalid JSON/.test(e.message)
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
  const nineMiB = Array.from({ length: 9 }, () => Buffer.alloc(1024 * 1024, 0x61));
  const plain = makeClient((options, cb) => {
    const res = Readable.from(nineMiB);
    res.statusCode = 200;
    res.headers = {};
    cb(res);
  });
  await assert.rejects(
    () => plain('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && /large|exceed|limit|size|cap|maximum/i.test(e.message)
  );
  const gzipped = makeClient((options, cb) =>
    cb(fakeRes(200, zlib.gzipSync(Buffer.alloc(9 * 1024 * 1024, 0x61)), { 'content-encoding': 'gzip' }))
  );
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
    (e) => e.code === 502 && /could not be decoded/.test(e.message)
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
  });
  await assert.rejects(
    () => cut('ABCDEFGHIJK', CLIENTS.visionos, null),
    (e) => e.code === 502 && /could not be decoded/.test(e.message)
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
