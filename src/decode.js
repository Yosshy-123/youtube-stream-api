'use strict';
// Content-Encoding decoding for upstream responses. Only gzip
// is decoded, matching what the requests ask for: missing,
// empty or "identity" passes through, a lone "gzip" is
// gunzipped, and anything else (another/several codings,
// parameters) throws synchronously with code
// DECODE_UNSUPPORTED_ENCODING before any byte is consumed.
// Matching is case-insensitive, ignoring surrounding whitespace.
//
// Raw input and gunzipped output are each capped at the caller's
// maxBytes as they flow, so neither a body that never expands
// into output nor one expanding past the cap is received
// without bound.

const zlib = require('node:zlib');
const { Transform } = require('node:stream');

// Larger than the decoder default, so a body arrives in fewer
// chunks (design choice).
const DECODER_CHUNK_BYTES = 64 * 1_024;

// Callers judge a tripped cap by the error code.
const byteCap = (maxBytes) => {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        // Deliver the part up to the cap before erroring: a
        // prefix-scanning consumer (session token scan) must not
        // lose in-cap bytes because their chunk crossed it.
        const allowed = maxBytes - (total - chunk.length);
        if (allowed > 0) this.push(chunk.subarray(0, allowed));
        const err = new Error('body too large');
        err.code = 'DECODE_TOO_LARGE';
        callback(err);
        return;
      }
      callback(null, chunk);
    },
  });
};

// Pipe res through the input cap and, for gzip, gunzip plus its
// output cap. Returns the final stream and every stage (res
// first) so the caller can tear the chain down. Earlier-stage
// errors are forwarded to the final stream: a piped stream's
// error does not reach its destination, and an unlistened one
// would crash the process.
function decodeResponse(res, header, maxBytes) {
  // Node gives a string or undefined here (repeats are joined).
  const encoding = header == null ? null : header.trim().toLowerCase();
  if (encoding !== null && encoding !== '' && encoding !== 'identity' && encoding !== 'gzip') {
    const err = new Error('unsupported Content-Encoding');
    err.code = 'DECODE_UNSUPPORTED_ENCODING';
    throw err;
  }
  const inputCap = byteCap(maxBytes);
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
