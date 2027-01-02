'use strict';
// Shared harness for the app tests.

const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { createHandler } = require('../src/app');
const { nowMs } = require('../src/clock');
const { testConfig } = require('./common');

// A minimal response stub: it records the status, headers
// and body the handler sends, and settles as a real response
// does -- 'finish' then 'close' at end(), 'close' at
// destroy(), and 'close' only once however often destroy
// follows -- so the handler's flush wait, admission
// release and close judgment run through it. The close
// after a normal end is the real order: a handler that
// read every close as a disconnect would abort its round
// after answering, which only this order can show. A test
// holding the flush open overrides end() to record
// without emitting, then emits 'finish' itself; disconnect
// before any answer is judged with a bare EventEmitter or
// real-HTTP responses in their own tests. A second writeHead
// or end throws, as a real response's would.
function stubRes() {
  const res = new EventEmitter();
  Object.assign(res, {
    code: null,
    headers: null,
    body: null,
    writableEnded: false,
    destroyed: false,
    destroyCalls: 0,
    shouldKeepAlive: true,
  });
  let closed = false;
  const emitClose = () => {
    if (closed) return;
    closed = true;
    res.emit('close');
  };
  res.destroy = () => {
    res.destroyed = true;
    res.destroyCalls++;
    emitClose();
  };
  res.writeHead = (code, headers) => {
    if (res.code !== null) throw new Error('writeHead called twice');
    res.code = code;
    res.headers = headers;
  };
  res.end = (body) => {
    if (res.writableEnded) throw new Error('end called twice');
    res.body = body;
    res.writableEnded = true;
    res.emit('finish');
    emitClose();
  };
  return res;
}

// Handler with the production body-cache bounds (common.js's
// testConfig), as server.js passes the production ones; a
// test exercising a bound overrides just that bound.
const makeHandler = (service, bounds = {}) =>
  createHandler(service, {
    bodyCacheMaxEntries: testConfig.bodyCacheMaxEntries,
    bodyCacheMaxCharge: testConfig.bodyCacheMaxCharge,
    ...bounds,
  });

// One service result in the complete shape service.js
// returns: every field present, a fresh round sequence per
// call (as each real round carries its own), no body-cache
// deadline unless the test states one.
// A stated roundSeq in fields is kept as stated.
let nextStubRoundSeq = 0;
const serviceResult = (fields = {}) => ({
  payload: { id: 'ABCDEFGHIJK', streams: { video: [], audio: [] } },
  cached: false,
  bodyCacheUntilAt: null,
  roundSeq: ++nextStubRoundSeq,
  ...fields,
});

// The absolute body-cache deadline a complete (or partial)
// result carries, minted per call: a deadline fixed at module
// load would expire under a long test run and quietly change
// what later calls store. Read on the production clock: the
// wall clock can sit a millisecond ahead of it, which would
// store a zero-span deadline the handler then serves as a hit.
const bodyCacheFields = (spanMs = 60_000) => ({
  bodyCacheUntilAt: nowMs() + spanMs,
});

// A service stub in the shape app.js consumes.
const stubService = (getStreams) => ({ getStreams });

const payloadService = () =>
  stubService(async () => serviceResult({ ...bodyCacheFields() }));

// A handler whose service throws, minting the error per
// call through the thunk: a shared error object would
// carry app.js's cached stamp into the next call.
const throwingHandler = (makeError) =>
  makeHandler(stubService(async () => { throw makeError(); }));

// A payload large enough to gzip, and a service returning it
// uncached and incomplete unless the test states otherwise.
// Fields are stated once by the caller, so a deadline among
// them is fixed at that moment; the round sequence is still
// minted per call unless fields state one.
const bigPayload = () => ({ id: 'ABCDEFGHIJK', data: 'x'.repeat(5_000) });
const bigPayloadService = (fields = {}) =>
  stubService(async () => serviceResult({ payload: bigPayload(), ...fields }));

// One handler call with the ordinary request spelled once: a
// GET of the usual video id, no headers, a fresh stubRes. The
// handler reads only method, url, and headers from the
// request. A test states only what it varies, and gets the
// response back.
const callHandler = async (
  handle,
  { method = 'GET', url = '/api/stream?id=ABCDEFGHIJK', headers = {}, res = stubRes() } = {}
) => {
  await handle({ method, url, headers }, res);
  return res;
};

// One handler call for a stated video id, with stated
// headers when the test varies them.
const ask = (handle, id, headers) =>
  callHandler(handle, { url: `/api/stream?id=${id}`, headers });

// A handler whose service calls are counted before the
// result is made: counter.calls is the total so far and
// counter.byId the per-id tally, and makeResult receives
// (id, total, perIdCount) -- this call included in both
// counts -- and returns the service result (or throws, as
// a failing round does). bounds is makeHandler's.
const countingHandler = (makeResult, bounds) => {
  const counter = { calls: 0, byId: new Map() };
  const handle = makeHandler(
    stubService(async (id) => {
      counter.calls++;
      const perIdCount = (counter.byId.get(id) ?? 0) + 1;
      counter.byId.set(id, perIdCount);
      return makeResult(id, counter.calls, perIdCount);
    }),
    bounds
  );
  return { handle, counter };
};

// Run fn with zlib.gzip replaced, restoring the real one
// afterwards even when fn throws. The replacement is
// called as (originalGzip, buf, options, cb), so a test
// states only how compression behaves -- held, delayed,
// failing, counted -- never the save and restore itself.
// app.js reads zlib.gzip at call time, so the replacement
// is the one the handler compresses through.
const withGzip = async (replacement, fn) => {
  const originalGzip = zlib.gzip;
  zlib.gzip = (buf, options, cb) => replacement(originalGzip, buf, options, cb);
  try {
    return await fn();
  } finally {
    zlib.gzip = originalGzip;
  }
};

// withGzip holding the first holdCount compressions open
// (zero holds none: counting alone)
// (later ones pass through to the real gzip): fn receives
// the held tally -- calls so far, the held releases, and
// releaseAll() to let every held compression land. Any
// compression still held when fn returns or throws is
// released here, so a failing assertion before fn's own
// releaseAll() cannot leave one held; fn still releases
// itself wherever it awaits a held compression landing.
const withHeldGzip = async (holdCount, fn) => {
  const held = {
    calls: 0,
    releases: [],
    releaseAll() {
      for (const release of held.releases.splice(0)) release();
    },
  };
  try {
    return await withGzip(
      (originalGzip, buf, options, cb) => {
        held.calls++;
        if (held.calls <= holdCount) {
          held.releases.push(() => originalGzip(buf, options, cb));
        } else {
          originalGzip(buf, options, cb);
        }
      },
      () => fn(held)
    );
  } finally {
    held.releaseAll();
  }
};

// withGzip failing the first compression and passing later
// ones to the real gzip: fn receives the gzip tally, whose
// calls count every compression, the failed one included.
const withFailingFirstGzip = async (fn) => {
  const gzip = { calls: 0 };
  return withGzip(
    (originalGzip, buf, options, cb) => {
      gzip.calls++;
      if (gzip.calls === 1) cb(new Error('compression exploded'));
      else originalGzip(buf, options, cb);
    },
    () => fn(gzip)
  );
};

module.exports = {
  withGzip,
  withHeldGzip,
  withFailingFirstGzip,
  stubRes,
  serviceResult,
  bodyCacheFields,
  stubService,
  payloadService,
  bigPayload,
  bigPayloadService,
  makeHandler,
  throwingHandler,
  countingHandler,
  callHandler,
  ask,
};
