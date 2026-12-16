'use strict';
// Content-Encoding decoding tests, focused on header tokens that
// collide with Object.prototype members.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('stream');
const zlib = require('zlib');
const { decodeResponse } = require('../src/decode');

const collect = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

test('prototype-named codings are unknown codings, passed through untouched', async () => {
  for (const header of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    const { stream, stages } = decodeResponse(Readable.from([Buffer.from('plain body')]), header);
    assert.equal(stages.length, 2, `only the source and the input cap for ${header}`);
    assert.equal(await collect(stream), 'plain body', header);
  }
  // Mixed with a real coding, only the real one is decoded.
  const gzipped = zlib.gzipSync('decoded body');
  const { stream } = decodeResponse(Readable.from([gzipped]), 'constructor, gzip, __proto__');
  assert.equal(await collect(stream), 'decoded body');
  // Prototype tokens do not count toward the stage cap either.
  const deep = decodeResponse(
    Readable.from([Buffer.from('plain body')]),
    'constructor, __proto__, toString, hasOwnProperty'
  );
  assert.equal(await collect(deep.stream), 'plain body');
});

test('an intermediate stage expanding past the cap fails the decode', async () => {
  // Inner layer expands to 2MiB of zeros; the outer gzip makes the
  // wire form tiny and the final output would be small again only
  // after the intermediate bytes flowed. The stage cap stops it.
  const inner = zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024));
  const wire = zlib.gzipSync(inner);
  const { stream } = decodeResponse(Readable.from([wire]), 'gzip, gzip', 1024 * 1024);
  await assert.rejects(
    () => collect(stream),
    (e) => e.code === 'DECODE_TOO_LARGE'
  );
});
