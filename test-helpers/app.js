'use strict';
// Shared harness for the app tests.

const { createHandler } = require('../src/app');
const config = require('../src/config');

// A minimal response stub: it records the status, headers
// and body the handler sends. Its on() records nothing, so
// disconnect behavior is judged with EventEmitter or real-HTTP
// responses in their own tests, never through this stub.
function stubRes() {
  return {
    code: null,
    headers: null,
    body: null,
    writableEnded: false,
    destroyed: false,
    shouldKeepAlive: true,
    on() {},
    writeHead(code, headers) {
      this.code = code;
      this.headers = headers;
    },
    end(body) {
      this.body = body;
      this.writableEnded = true;
    },
    destroy() {
      this.destroyed = true;
    },
  };
}

// Handler with the production body-cache bounds from config,
// as server.js passes them; a test exercising a bound
// overrides just that bound.
const makeHandler = (service, bounds = {}) =>
  createHandler(service, {
    bodyCacheMaxEntries: config.bodyCacheMaxEntries,
    bodyCacheMaxCharge: config.bodyCacheMaxCharge,
    ...bounds,
  });

// One service result in the complete shape service.js
// returns: every field present, a fresh round sequence per
// call (as each real round carries its own), no body-cache
// deadline and no body token unless the test states them.
// A stated roundSeq in fields is kept as stated.
let nextStubRoundSeq = 0;
const serviceResult = (fields = {}) => ({
  payload: { id: 'ABCDEFGHIJK', streams: { video: [], audio: [] } },
  cached: false,
  complete: false,
  bodyCacheUntilAt: null,
  roundSeq: ++nextStubRoundSeq,
  bodyToken: null,
  ...fields,
});

// The absolute body-cache deadline a complete (or partial)
// result carries, minted per call: a deadline fixed at module
// load would expire under a long test run and quietly change
// what later calls store.
const bodyCacheFields = (spanMs = 60_000) => ({
  bodyCacheUntilAt: Date.now() + spanMs,
});

// A service stub in the complete shape app.js consumes. The
// body token is current by default, as a token the real
// service just issued is; a test exercising invalidation
// states its own judgment.
const stubService = (getStreams, isBodyCacheCurrent = () => true) => ({
  getStreams,
  isBodyCacheCurrent,
});

const payloadService = stubService(async () =>
  serviceResult({ complete: true, ...bodyCacheFields() })
);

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
// request carries on(), as a real request does: the handler
// subscribes to its error event when a body is declared. A
// test states only what it varies, and gets the response back.
const callHandler = async (
  handle,
  { method = 'GET', url = '/api/stream?id=ABCDEFGHIJK', headers = {}, res = stubRes() } = {}
) => {
  await handle({ method, url, headers, on() {} }, res);
  return res;
};

module.exports = {
  stubRes,
  serviceResult,
  bodyCacheFields,
  stubService,
  payloadService,
  bigPayload,
  bigPayloadService,
  makeHandler,
  callHandler,
};
