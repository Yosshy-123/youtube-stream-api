'use strict';
// Content-Encoding decoding tests: unknown and prototype-named
// codings pass through, known codings (gzip/deflate/br) stack in
// reverse order under the stage cap, and each stage's expansion
// is capped, including a chunk straddling the cap.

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

test('brotli decodes, stacks with other codings, and counts toward the stage cap', async () => {
  const br = decodeResponse(
    Readable.from([zlib.brotliCompressSync('brotli body')]),
    'BR'
  );
  assert.equal(await collect(br.stream), 'brotli body');
  // Applied gzip-then-brotli, removed in reverse.
  const stacked = decodeResponse(
    Readable.from([zlib.brotliCompressSync(zlib.gzipSync('stacked body'))]),
    'gzip, br'
  );
  assert.equal(await collect(stacked.stream), 'stacked body');
  // Four known stages still refuse, br among them.
  assert.throws(
    () => decodeResponse(Readable.from([Buffer.from('x')]), 'br, gzip, deflate, br'),
    /too many Content-Encoding stages/
  );
  // The per-stage byte cap binds brotli expansion too.
  const capped = decodeResponse(
    Readable.from([zlib.brotliCompressSync(Buffer.alloc(2 * 1024 * 1024))]),
    'br',
    1024 * 1024
  );
  await assert.rejects(
    () => collect(capped.stream),
    (e) => e.code === 'DECODE_TOO_LARGE'
  );
});

test('a large body decodes in 64KiB chunks, byte cap unchanged', async () => {
  const body = Buffer.alloc(300_000);
  for (let i = 0; i < body.length; i++) body[i] = 65 + ((i * 7) % 26);
  for (const [header, wire] of [
    ['gzip', zlib.gzipSync(body)],
    ['deflate', zlib.deflateSync(body)],
    ['br', zlib.brotliCompressSync(body)],
  ]) {
    const { stream } = decodeResponse(Readable.from([wire]), header);
    const lengths = [];
    let total = 0;
    for await (const chunk of stream) {
      lengths.push(chunk.length);
      total += chunk.length;
    }
    assert.equal(total, body.length, header);
    assert.equal(Math.max(...lengths), 64 * 1024, `${header} chunks reach 64KiB`);
  }
  // The per-stage cap still binds at the larger chunk size.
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
