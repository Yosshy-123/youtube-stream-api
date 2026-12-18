'use strict';
// Content-Encoding decoding tests: only a lone gzip is decoded,
// a missing header or identity passes through, and anything else
// (another coding, several codings, parameters, an empty or
// non-string value) is a decode failure before any byte is
// consumed. The gunzipped output is byte-capped, including a
// chunk straddling the cap, and a cap that is not a finite
// positive number throws before any byte is consumed.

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
  for (const header of [undefined, null, 'identity', ' Identity ']) {
    const { stream, stages } = decodeResponse(Readable.from([Buffer.from('plain body')]), header, MAX_BYTES);
    assert.equal(stages.length, 2, `only the source and the input cap for ${header}`);
    assert.equal(await collect(stream), 'plain body', String(header));
  }
  // The gzip token match is case-insensitive and ignores
  // surrounding whitespace.
  const gzipped = decodeResponse(Readable.from([zlib.gzipSync('decoded body')]), ' GZIP ', MAX_BYTES);
  assert.equal(await collect(gzipped.stream), 'decoded body');
  // Prototype-named and other unknown codings fail like any
  // unsupported value, alone or mixed with a real one, and so do
  // parameters, an empty value and a non-string value.
  for (const header of [
    'constructor',
    '__proto__',
    'toString',
    'hasOwnProperty',
    'valueOf',
    'constructor, gzip, __proto__',
    'gzip;q=1',
    '',
    '   ',
    ['gzip'],
    42,
  ]) {
    unsupported(header);
  }
});

test('gzip expanding past the cap fails the decode', async () => {
  const wire = zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024));
  const { stream } = decodeResponse(Readable.from([wire]), 'gzip', 1024 * 1024);
  await assert.rejects(
    () => collect(stream),
    (e) => e.code === 'DECODE_TOO_LARGE'
  );
});

test('a chunk crossing the cap delivers its in-cap prefix before the error', async () => {
  // One chunk straddling the cap: the bytes up to the cap are
  // inside the envelope and reach the consumer; only then does
  // the stage fail. Read in flowing mode, as the session token
  // scan consumes the stream.
  const { stream } = decodeResponse(
    Readable.from([zlib.gzipSync('0123456789abcdef')]),
    'gzip',
    10
  );
  const events = [];
  await new Promise((resolve) => {
    stream.on('data', (chunk) => events.push(`data:${chunk.toString('utf8')}`));
    stream.on('error', (e) => {
      events.push(`error:${e.code}`);
      resolve();
    });
  });
  assert.deepEqual(events, ['data:0123456789', 'error:DECODE_TOO_LARGE']);
});

test('x-gzip, deflate, brotli and stacked codings are decode failures', () => {
  // Even a body that really is in the named coding is refused:
  // gzip is the only coding the requests ask for and the only
  // one accepted back.
  for (const header of [
    'x-gzip',
    'deflate',
    'Deflate',
    'br',
    'BR',
    'gzip, gzip',
    'gzip, br',
    'identity, gzip',
    'gzip, identity',
  ]) {
    unsupported(header);
  }
});

test('a large body decodes in 64KiB chunks, byte cap unchanged', async () => {
  const body = Buffer.alloc(300_000);
  for (let i = 0; i < body.length; i++) body[i] = 65 + ((i * 7) % 26);
  const { stream } = decodeResponse(Readable.from([zlib.gzipSync(body)]), 'gzip', MAX_BYTES);
  const lengths = [];
  let total = 0;
  for await (const chunk of stream) {
    lengths.push(chunk.length);
    total += chunk.length;
  }
  assert.equal(total, body.length);
  assert.equal(Math.max(...lengths), 64 * 1024, 'chunks reach 64KiB');
  // The byte cap still binds at the larger chunk size.
  const capped = decodeResponse(
    Readable.from([zlib.gzipSync(body)]),
    'gzip',
    100_000
  );
  await assert.rejects(
    () => collect(capped.stream),
    (e) => e.code === 'DECODE_TOO_LARGE'
  );
});

test('a maxBytes that is not a finite positive number throws', () => {
  // A NaN or infinite cap would silently disable the byte caps;
  // zero, negative and non-number caps state no envelope at all.
  // Each throws synchronously, whatever the coding.
  for (const maxBytes of [NaN, Infinity, -Infinity, 0, -1, undefined, null, '1024', {}]) {
    for (const header of [undefined, 'gzip']) {
      assert.throws(
        () => decodeResponse(Readable.from([Buffer.from('plain body')]), header, maxBytes),
        TypeError,
        `maxBytes ${String(maxBytes)} with Content-Encoding ${String(header)}`
      );
    }
  }
});
