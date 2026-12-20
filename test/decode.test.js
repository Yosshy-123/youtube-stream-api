'use strict';
// Content-Encoding decoding tests: only a lone gzip is decoded,
// a missing or empty header or identity passes through, and
// anything else (another coding, several codings, parameters)
// is a decode failure before any byte is consumed. The raw input and the gunzipped output are both
// byte-capped at the caller's maxBytes.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');
const { decodeResponse } = require('../src/decode');

// The caller states its final cap; the tests use the player
// body's, as player.js does.
const MAX_BYTES = 8 * 1024 * 1024;

const collect = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

const unsupported = (header) =>
  assert.throws(
    () => decodeResponse(Readable.from([Buffer.from('plain body')]), header, MAX_BYTES),
    (e) => e.code === 'DECODE_UNSUPPORTED_ENCODING',
    `Content-Encoding: ${JSON.stringify(header)}`
  );

test('missing and identity codings pass through; unknown codings fail', async () => {
  for (const header of [undefined, null, '', '  ', 'identity', ' Identity ']) {
    const { stream, stages } = decodeResponse(Readable.from([Buffer.from('plain body')]), header, MAX_BYTES);
    assert.equal(stages.length, 2, `only the source and the input cap for ${header}`);
    assert.equal(await collect(stream), 'plain body', String(header));
  }
  // The gzip token match is case-insensitive and ignores
  // surrounding whitespace.
  const gzipped = decodeResponse(Readable.from([zlib.gzipSync('decoded body')]), ' GZIP ', MAX_BYTES);
  assert.equal(await collect(gzipped.stream), 'decoded body');
  // Another coding, several codings and parameters all fail
  // the same way.
  for (const header of ['br', 'x-gzip', 'gzip, gzip', 'gzip;q=1']) {
    unsupported(header);
  }
});

test('gzip expanding past the cap fails the decode', async () => {
  const wire = zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024));
  const { stream } = decodeResponse(Readable.from([wire]), 'gzip', 1024 * 1024);
  await assert.rejects(
    () => collect(stream),
    // One message whichever stage tripped the cap; callers
    // judge by the code.
    (e) => e.code === 'DECODE_TOO_LARGE' && e.message === 'body too large'
  );
});

test('a chunk crossing the cap delivers its in-cap prefix before the error', async () => {
  // A highly compressible body: the wire stays under the cap
  // while one decoded chunk straddles it. The bytes up to the
  // cap are inside the envelope and reach the consumer; only
  // then does the stage fail. Read in flowing mode, as the
  // session token scan consumes the stream.
  const { stream } = decodeResponse(
    Readable.from([zlib.gzipSync(Buffer.alloc(5_000, 0x61))]),
    'gzip',
    1_000
  );
  const events = [];
  await new Promise((resolve) => {
    stream.on('data', (chunk) => events.push(`data:${chunk.length}`));
    stream.on('error', (e) => {
      events.push(`error:${e.code}`);
      resolve();
    });
  });
  assert.deepEqual(events, ['data:1000', 'error:DECODE_TOO_LARGE']);
});
