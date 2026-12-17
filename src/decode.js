'use strict';
// Shared Content-Encoding decoding for upstream responses (the
// player JSON and the homepage session fetch). Tokens are
// case-insensitive. gzip is what the requests ask for; x-gzip (its
// historic alias), deflate and brotli (br) are decoded too, so an
// upstream answering with any of them still yields the body. Brotli
// is decoded but not advertised: requests keep asking for gzip,
// whose negotiation and cost are the known quantity.
//
// A header may list several codings ("gzip, deflate"): they were
// applied in the listed order, so they are removed in reverse
// order. At most three known decoder stages are stacked; a header
// naming more is a decode failure (thrown), not a chain to build
// without bound.
//
// Unknown codings (and "identity") get no decoder stage. Mixed with
// known ones ("gzip, zstd"), the known stages are still removed
// and the unknown coding's bytes reach the caller as they are —
// the caller's own validation (JSON parse, token scan) decides
// whether the result is usable. Unknown tokens do not count
// toward the stage cap.
//
// Every stage's output is byte-capped as it flows: the caller's cap
// binds only the final stream, and without a per-stage bound an
// intermediate stage could expand without limit into the next
// decoder while the final output stays small. The default cap
// matches the player body's own; a caller with a smaller final cap
// passes it so intermediates are held to the same envelope.

const zlib = require('zlib');
const { Transform } = require('stream');

const MAX_DECODE_STAGES = 3;
const DEFAULT_MAX_STAGE_BYTES = 8 * 1024 * 1024;
// Decoder output chunk size: bodies run to hundreds of KB, so
// the 16KiB default would hand the byte cap (and the consumer)
// many small chunks per body.
const DECODER_CHUNK_BYTES = 64 * 1024;
// The raw input may exceed the stage cap by this allowance
// (framing overhead on a body at the cap) before it is refused.
const INPUT_FRAMING_ALLOWANCE_BYTES = 65_536;

const byteCap = (maxBytes) => {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        // The part of this chunk up to the cap is delivered
        // before the error: it is inside the caller's envelope,
        // and a consumer scanning the prefix (the session token
        // scan) must not lose bytes solely because the chunk
        // that carried them also crossed the cap.
        const allowed = maxBytes - (total - chunk.length);
        if (allowed > 0) this.push(chunk.subarray(0, allowed));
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
const gunzip = () => zlib.createGunzip({ chunkSize: DECODER_CHUNK_BYTES });
const DECODERS = new Map([
  ['gzip', gunzip],
  ['x-gzip', gunzip],
  ['deflate', () => zlib.createInflate({ chunkSize: DECODER_CHUNK_BYTES })],
  ['br', () => zlib.createBrotliDecompress({ chunkSize: DECODER_CHUNK_BYTES })],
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
  // The raw input is capped too, at the stage cap plus the
  // framing allowance: bytes that never appear in any stage's
  // output (gzip extra fields, comments, empty members) would
  // otherwise be received and decoded without bound inside the
  // caller's timeout. With no known decoder stage the input cap
  // is also the final stream's cap, allowance included; the
  // caller's own cap still binds what it retains.
  const inputCap = byteCap(maxStageBytes + INPUT_FRAMING_ALLOWANCE_BYTES);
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
