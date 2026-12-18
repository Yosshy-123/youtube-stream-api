'use strict';
// Shared harness for the app tests.

// A minimal response double: it records the status, headers
// and body the handler sends. Its on() records nothing, so
// disconnect behavior is judged with EventEmitter or real-HTTP
// responses in their own tests, never through this mock.
function mockRes() {
  return {
    code: null,
    headers: null,
    body: null,
    writableEnded: false,
    on() {},
    writeHead(code, headers) {
      this.code = code;
      this.headers = headers;
    },
    end(body) {
      this.body = body;
    },
  };
}

// Complete-payload mocks mint the service's absolute body-cache
// deadline and round sequence; partial mocks add a partialToken
// of their own (or a null deadline, which stores nothing).
let nextMockRoundSeq = 0;
const bodyCacheFields = (spanMs = 60_000) => ({
  bodyCacheUntil: Date.now() + spanMs,
  roundSeq: ++nextMockRoundSeq,
});

const payloadService = {
  // The body-cache fields are minted inside getStreams, per
  // call: a deadline fixed at module load would expire under
  // a long test run and quietly change what later calls store.
  getStreams: async () => ({
    payload: { id: 'ABCDEFGHIJK', streams: { video: [], audio: [] } },
    cached: false,
    complete: true,
    ...bodyCacheFields(),
  }),
  isPartialCacheCurrent: () => false,
};

module.exports = { mockRes, bodyCacheFields, payloadService };
