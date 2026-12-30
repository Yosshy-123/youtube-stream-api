'use strict';
// Content-Encoding decoding for upstream responses. Only gzip
// is decoded, matching what the requests ask for: missing,
// empty or "identity" passes through, a lone "gzip" is
// gunzipped, anything else (another/several codings,
// parameters) throws synchronously before any byte is
// consumed. Matching is case-insensitive.
//
// The consumers are fixed, so decoded bytes go to a callback
// as they arrive, not a stream for arbitrary reading forms:
// session scans each chunk and stops once its token is found,
// player retains each chunk under its budget and throws when
// a chunk crosses it. A throw from onChunk, or abort() from a
// caller abandoning the fetch, destroys the upstream body and
// rejects the promise with that error; abort after the
// outcome is decided does nothing, so a cleanly ended body
// keeps its socket for the pool.
//
// Raw and decoded bytes are each capped at maxBytes as they
// flow, and in-cap bytes are delivered before the cap error:
// a chunk crossing the decoded cap is cut at the cap, a raw
// crossing flushes the decoder over the in-cap prefix first.
// The same flush runs on a source error and at the end of the
// body, so a token completing inside the cap is delivered
// even if its chunk straddles the cap, the socket then dies,
// or the member is truncated there; without it the decoder
// drops a chunking-dependent tail. Exactly maxBytes succeeds;
// a complete member with trailing bytes past the cap is too
// large, never a success.
//
// Not guaranteed, because neither consumer can tell: output
// from the decoder job that hits corruption (garbage or a bad
// CRC after a member in one chunk) is lost with that job, and
// when a cap crossing and corruption overlap either error may
// surface. Session then finds no token it had not already
// scanned and player answers 502 either way, so no input is
// retained to recover the prefix.

const zlib = require('node:zlib');

// Larger than the decoder default, so a body arrives in
// fewer chunks (design choice).
const DECODER_CHUNK_BYTES = 64 * 1_024;

const tooLargeError = () =>
  Object.assign(new Error('body too large'), { code: 'DECODE_TOO_LARGE' });

function decodeCapped(res, header, maxBytes, onChunk) {
  // Swallow the destroy error after a synchronous throw below.
  res.on('error', () => {});
  // Node gives a string or undefined here (repeats are joined).
  const encoding = header?.toLowerCase();
  if (encoding && encoding !== 'identity' && encoding !== 'gzip') {
    throw new Error('unsupported Content-Encoding');
  }
  const decoder =
    encoding === 'gzip' ? zlib.createGunzip({ chunkSize: DECODER_CHUNK_BYTES }) : null;

  let rawTotal = 0;
  let decodedTotal = 0;
  let inputDone = false; // cap tripped, or source ended/errored
  let finishError = null; // cause finish() is flushing toward
  let settled = false;
  const { promise, resolve, reject } = Promise.withResolvers();

  function settle(error) {
    if (settled) return;
    settled = true;
    decoder?.destroy();
    if (!error) {
      resolve();
      return;
    }
    // Every error abandons the body; a clean end leaves the
    // source ended and its socket reusable.
    res.destroy();
    reject(error);
  }

  // Deliver decoded bytes, cutting at the cap. A consumer
  // that throws or aborts on the in-cap prefix settles first
  // and its outcome stands over the cap error. No settled
  // check stands here: the identity caller checks before
  // delivering, and a settled decode has destroyed its
  // decoder, which emits no further data to deliver.
  function deliver(chunk) {
    let cut = false;
    if (decodedTotal + chunk.length > maxBytes) {
      const allowed = maxBytes - decodedTotal;
      if (allowed <= 0) return settle(tooLargeError());
      // Copied, so the prefix does not retain the whole chunk.
      chunk = Buffer.from(chunk.subarray(0, allowed));
      cut = true;
    }
    decodedTotal += chunk.length;
    try {
      onChunk(chunk);
    } catch (e) {
      return settle(e);
    }
    if (cut) settle(tooLargeError());
  }

  // Flush what the decoder still holds to the consumer, then
  // settle with the cause, or end the decoder to check the
  // member is complete when the body ended cleanly (error
  // null). A decoder error during the flush means its
  // callback never runs; the error handler settles with
  // that decoder error itself, not the cause.
  function finish(error) {
    finishError = error;
    decoder.flush(() => {
      if (settled) return;
      if (error) settle(error);
      else decoder.end();
    });
  }

  res.on('data', (chunk) => {
    if (inputDone || settled) return;
    rawTotal += chunk.length;
    if (rawTotal > maxBytes) {
      const allowed = maxBytes - (rawTotal - chunk.length);
      const prefix = allowed > 0 ? Buffer.from(chunk.subarray(0, allowed)) : null;
      inputDone = true;
      // Past the cap the body is not read; the socket cannot
      // return to the pool undrained.
      res.destroy();
      if (!decoder) {
        if (prefix) deliver(prefix);
        settle(tooLargeError());
        return;
      }
      finishError = tooLargeError();
      if (prefix) decoder.write(prefix);
      finish(finishError);
      return;
    }
    if (!decoder) deliver(chunk);
    else if (!decoder.write(chunk)) {
      // Decoder behind: pause the source so queued raw input
      // is bounded by its buffer, not socket speed.
      res.pause();
      decoder.once('drain', () => {
        if (!inputDone && !settled) res.resume();
      });
    }
  });
  const onSourceDone = (e = null) => {
    if (inputDone || settled) return;
    inputDone = true;
    if (!decoder) settle(e);
    else finish(e);
  };
  res.on('end', onSourceDone);
  res.on('error', onSourceDone);

  if (decoder) {
    decoder.on('data', deliver);
    decoder.on('error', settle);
    decoder.on('end', () => {
      // The member can end before the source does (zero
      // padding after it). The outcome is already success,
      // but the unfinished body would otherwise keep its
      // socket in flowing discard, past every cap and
      // deadline; destroy it so the socket is released.
      if (!inputDone) res.destroy();
      // The member can also end inside finish()'s flush
      // (zero padding after it): the pending cause stands,
      // so padding past the cap or before a source error
      // does not turn either into a success.
      settle(finishError);
    });
  }

  return { promise, abort: (error) => settle(error ?? new Error('decode aborted')) };
}

module.exports = { decodeCapped };
