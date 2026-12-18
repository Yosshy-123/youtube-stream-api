'use strict';
// Shared Content-Encoding decoding for upstream responses (the
// player JSON and the homepage session fetch). Only gzip is
// decoded, matching what the requests ask for: a missing header
// or "identity" passes the body through, a lone "gzip" is
// gunzipped, and anything else — another coding, several codings,
// parameters, an empty or non-string value — throws synchronously
// (code DECODE_UNSUPPORTED_ENCODING) before any byte is consumed,
// so the caller treats it as a decode failure. The token match is
// case-insensitive and ignores surrounding whitespace.
//
// The raw input and the gunzipped output are both byte-capped as
// they flow, so neither a body that never expands into the output
// (gzip extra fields, comments, empty members) nor one that
// expands past the cap is received without bound inside the
// caller's timeout. The input cap allows framing overhead on a
// body at the cap; on the passthrough path it is also the final
// stream's cap, allowance included, and the caller's own cap
// still binds what it retains. The caller states its final cap
// (maxBytes) explicitly, so the decoded output is held to the
// same envelope the caller retains.

const zlib = require('node:zlib');
const { Transform } = require('node:stream');

// Decoder output chunk size: bodies run to hundreds of KB, so
// the 16KiB default would hand the byte cap (and the consumer)
// many small chunks per body.
const DECODER_CHUNK_BYTES = 64 * 1024;
// The raw input may exceed the output cap by this allowance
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
        const err = new Error('decoded body too large');
        err.code = 'DECODE_TOO_LARGE';
        callback(err);
        return;
      }
      callback(null, chunk);
    },
  });
};

// Pipe res through the input cap and, for gzip, the gunzip stage
// and its output cap. Returns the final readable stream plus
// every stage (res first), so the caller can tear the whole chain
// down on timeout/abort. An error on any earlier stage is
// forwarded to the final stream: a piped stream's own error does
// not reach its destination, and an unlistened error event would
// crash the process.
function decodeResponse(res, header, maxBytes) {
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new TypeError('maxBytes must be a finite positive number');
  }
  const encoding =
    header == null
      ? null
      : typeof header === 'string'
        ? header.trim().toLowerCase()
        : '';
  if (encoding !== null && encoding !== 'identity' && encoding !== 'gzip') {
    const err = new Error('unsupported Content-Encoding');
    err.code = 'DECODE_UNSUPPORTED_ENCODING';
    throw err;
  }
  const inputCap = byteCap(maxBytes + INPUT_FRAMING_ALLOWANCE_BYTES);
  const stages = [res, inputCap];
  let stream = res.pipe(inputCap);
  if (encoding === 'gzip') {
    const decoder = zlib.createGunzip({ chunkSize: DECODER_CHUNK_BYTES });
    const outputCap = byteCap(maxBytes);
    stream = stream.pipe(decoder).pipe(outputCap);
    stages.push(decoder, outputCap);
  }
  for (const stage of stages.slice(0, -1)) {
    stage.on('error', (e) => stream.destroy(e));
  }
  return { stream, stages };
}

module.exports = { decodeResponse };
