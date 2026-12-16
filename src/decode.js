'use strict';
// Shared Content-Encoding decoding for upstream responses (the
// player JSON and the homepage session fetch). Tokens are
// case-insensitive; gzip is what the requests ask for, x-gzip is
// its historic alias, and deflate is decoded too, so an upstream
// that answers with either still yields the body instead of a
// decode failure. A header may list several codings ("gzip,
// deflate"): they were applied in the listed order, so they are
// removed in reverse order. Unknown codings (and "identity") are
// passed through untouched — the caller's own validation (JSON
// parse, token scan) decides whether the result is usable. At most
// three decoder stages are stacked: a header naming more is a
// decode failure (thrown), not a chain to build without bound.
//
// Every stage's output is byte-capped as it flows: the caller's
// cap binds only the final stream, and without a per-stage bound
// an intermediate stage could expand without limit into the next
// decoder (empty gzip members with large extra fields, re-gzipped)
// while the final output stays small — CPU and memory spent on
// bytes nobody ever reads. The default cap matches the player
// body's own; a caller with a smaller final cap passes it so
// intermediates are held to the same envelope.

const zlib = require('zlib');
const { Transform } = require('stream');

const MAX_DECODE_STAGES = 3;
const DEFAULT_MAX_STAGE_BYTES = 8 * 1024 * 1024;

const byteCap = (maxBytes) => {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error('decoded stage too large');
        err.code = 'DECODE_TOO_LARGE';
        callback(err);
        return;
      }
      callback(null, chunk);
    },
  });
};

// A Map, not a plain object: a header token like "constructor" or
// "__proto__" must be an unknown coding passed through untouched,
// never an inherited Object member mistaken for a decoder.
const DECODERS = new Map([
  ['gzip', () => zlib.createGunzip()],
  ['x-gzip', () => zlib.createGunzip()],
  ['deflate', () => zlib.createInflate()],
]);

// Pipe res through the decoders its Content-Encoding names.
// Returns the final readable stream plus every stage (res first),
// so the caller can tear the whole chain down on timeout/abort.
// An error on any earlier stage is forwarded to the final stream:
// a piped stream's own error does not reach its destination, and
// an unlistened error event would crash the process.
function decodeResponse(res, header, maxStageBytes = DEFAULT_MAX_STAGE_BYTES) {
  const tokens =
    typeof header === 'string'
      ? header
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter((t) => DECODERS.has(t))
      : [];
  if (tokens.length > MAX_DECODE_STAGES) {
    throw new Error('too many Content-Encoding stages');
  }
  // The raw input is capped too: bytes that never appear in any
  // stage's output (gzip extra fields, comments, empty members)
  // would otherwise be received and decoded without bound inside
  // the caller's timeout. A body at the stage cap needs at most
  // its own size plus framing overhead on the wire.
  const inputCap = byteCap(maxStageBytes + 65_536);
  const stages = [res, inputCap];
  let stream = res.pipe(inputCap);
  for (const token of tokens.reverse()) {
    const decoder = DECODERS.get(token)();
    const cap = byteCap(maxStageBytes);
    stream = stream.pipe(decoder).pipe(cap);
    stages.push(decoder, cap);
  }
  for (const stage of stages.slice(0, -1)) {
    stage.on('error', (e) => stream.destroy(e));
  }
  return { stream, stages };
}

module.exports = { decodeResponse };
