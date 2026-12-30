'use strict';
// Content-Encoding decoding tests, in the shape the two real
// consumers use: decoded chunks delivered to a callback as
// they arrive (session scans and stops early, player retains
// under a budget and throws), one promise for the outcome,
// abort() to abandon the body. Only a lone gzip is decoded;
// a missing or empty header or identity passes through, and
// anything else is a decode failure before any byte is
// consumed. Raw input and decoded output are both capped at
// the caller's maxBytes, with the in-cap prefix delivered
// before the cap error. What is deliberately not pinned:
// the prefix in the same decoder job as corruption, and
// which error surfaces when a cap crossing and corruption
// overlap (decode.js header).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');
const { decodeCapped } = require('../src/decode');
const { flush, listen, trackSockets } = require('../test-helpers/common');

// The caller states its final cap; the tests use the player
// body's, as player.js does.
const MAX_BYTES = 8 * 1024 * 1024;
const MEMBER = zlib.gzipSync('{"VISITOR_DATA":"visitor-early"}');

// Collect every delivered chunk and the outcome, as a
// prefix-scanning consumer sees them.
const collect = async (res, header, maxBytes) => {
  const parts = [];
  let error = null;
  try {
    await decodeCapped(res, header, maxBytes, (chunk) => parts.push(chunk)).promise;
  } catch (e) {
    error = e;
  }
  return { body: Buffer.concat(parts), error, chunks: parts.length };
};

// Incompressible filler (xorshift), so the wire length tracks
// the plain length and a token placed at a plain offset sits
// at about the same wire offset.
const filler = (n, state) => {
  const buf = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    state.value ^= state.value << 13;
    state.value ^= state.value >>> 17;
    state.value ^= state.value << 5;
    state.value >>>= 0;
    buf[i] = state.value & 0xff;
  }
  return buf;
};

// A gzipped body whose token completes at about tokenAt wire
// bytes, with enough filler after it to cross a 512KiB cap.
const wireWithTokenAt = (tokenAt) => {
  const state = { value: 0x12345678 };
  const plain = Buffer.concat([
    filler(tokenAt, state),
    Buffer.from('{"VISITOR_DATA":"visitor-late"}'),
    filler(100_000, state),
  ]);
  return zlib.gzipSync(plain);
};

const chunked = (buf, size) => {
  const chunks = [];
  for (let i = 0; i < buf.length; i += size) chunks.push(buf.subarray(i, i + size));
  return chunks;
};

test('missing and identity codings pass through; unknown codings fail', async () => {
  for (const header of [undefined, '', 'identity', 'Identity']) {
    const { body, error } = await collect(
      Readable.from([Buffer.from('plain body')]), header, MAX_BYTES
    );
    assert.equal(error, null, String(header));
    assert.equal(body.toString('utf8'), 'plain body', String(header));
  }
  // The gzip token match is case-insensitive.
  const gzipped = await collect(
    Readable.from([zlib.gzipSync('decoded body')]), 'GZIP', MAX_BYTES
  );
  assert.equal(gzipped.error, null);
  assert.equal(gzipped.body.toString('utf8'), 'decoded body');
  // Another coding, several codings and parameters all fail
  // synchronously, before any byte is consumed.
  for (const header of ['br', 'x-gzip', 'gzip, gzip', 'gzip;q=1']) {
    let reads = 0;
    const res = new Readable({
      read() {
        reads++;
        this.push(Buffer.from('plain body'));
        this.push(null);
      },
    });
    assert.throws(
      () => decodeCapped(res, header, MAX_BYTES, () => {}),
      (e) => e.message === 'unsupported Content-Encoding',
      `Content-Encoding: ${JSON.stringify(header)}`
    );
    await flush();
    assert.equal(reads, 0, `no byte consumed for ${header}`);
  }
});

test('gzip expanding past the cap delivers the in-cap prefix, then fails', async () => {
  const wire = zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024));
  const { body, error } = await collect(Readable.from([wire]), 'gzip', 1024 * 1024);
  assert.equal(body.length, 1024 * 1024, 'every in-cap byte is delivered first');
  // One message whichever side tripped the cap; callers judge
  // by the code.
  assert.equal(error?.code, 'DECODE_TOO_LARGE');
  assert.equal(error?.message, 'body too large');
});

test('a chunk crossing the decoded cap is cut at the cap before the error', async () => {
  // A highly compressible body: the wire stays under the cap
  // while one decoded chunk straddles it.
  const events = [];
  const { promise } = decodeCapped(
    Readable.from([zlib.gzipSync(Buffer.alloc(5_000, 0x61))]),
    'gzip',
    1_000,
    (chunk) => events.push(`data:${chunk.length}`)
  );
  await assert.rejects(promise, (e) => {
    events.push(`error:${e.code}`);
    return true;
  });
  assert.deepEqual(events, ['data:1000', 'error:DECODE_TOO_LARGE']);
});

test('gzip raw bytes crossing the cap still deliver the decoded in-cap prefix', async () => {
  // Incompressible filler, so the wire itself crosses the
  // homepage scan cap while the token completes well inside
  // it: the input cap trips on a later chunk, but the decoded
  // bytes from the in-cap wire prefix (token included) reach
  // the consumer before the too-large error, exactly as they
  // do uncompressed.
  const wire = wireWithTokenAt(480_000);
  assert.ok(wire.length > 512 * 1024, 'the wire crosses the cap');
  const { body, error } = await collect(
    Readable.from(chunked(wire, 64 * 1024)), 'gzip', 512 * 1024
  );
  assert.ok(
    body.includes('"VISITOR_DATA":"visitor-late"'),
    'the in-cap token is delivered before the error'
  );
  assert.equal(error?.code, 'DECODE_TOO_LARGE');
});

test('a token completing inside the cap is delivered whatever the wire chunking', async () => {
  // The token completes just inside the cap, in the tail the
  // decoder holds until it is flushed: the flush at the cap
  // cut delivers it at every wire chunk size, one chunk
  // holding the whole body included.
  const wire = wireWithTokenAt(510_000);
  assert.ok(wire.length > 512 * 1024, 'the wire crosses the cap');
  for (const size of [16 * 1024, 64 * 1024, wire.length]) {
    const { body, error } = await collect(
      Readable.from(chunked(wire, size)), 'gzip', 512 * 1024
    );
    assert.ok(
      body.includes('"VISITOR_DATA":"visitor-late"'),
      `the in-cap token is delivered at chunk size ${size}`
    );
    assert.equal(error?.code, 'DECODE_TOO_LARGE');
  }
});

test('exactly the cap succeeds; one byte past it fails', async () => {
  // Identity, in chunks: at the cap, then one byte over, with
  // the in-cap prefix delivered before the error.
  const atCap = await collect(
    Readable.from([Buffer.alloc(600, 0x61), Buffer.alloc(400, 0x61)]), 'identity', 1_000
  );
  assert.equal(atCap.error, null);
  assert.equal(atCap.body.length, 1_000);
  const overCap = await collect(
    Readable.from([Buffer.alloc(600, 0x61), Buffer.alloc(401, 0x61)]), 'identity', 1_000
  );
  assert.equal(overCap.body.length, 1_000);
  assert.equal(overCap.error?.code, 'DECODE_TOO_LARGE');

  // Gzip decoded output at the cap and one byte over.
  const gzAtCap = await collect(
    Readable.from([zlib.gzipSync(Buffer.alloc(1_000, 0x61))]), 'gzip', 1_000
  );
  assert.equal(gzAtCap.error, null);
  assert.equal(gzAtCap.body.length, 1_000);
  const gzOverCap = await collect(
    Readable.from([zlib.gzipSync(Buffer.alloc(1_001, 0x61))]), 'gzip', 1_000
  );
  assert.equal(gzOverCap.body.length, 1_000);
  assert.equal(gzOverCap.error?.code, 'DECODE_TOO_LARGE');

  // Gzip raw input at the cap: a member exactly filling it
  // succeeds.
  const rawAtCap = await collect(Readable.from([MEMBER]), 'gzip', MEMBER.length);
  assert.equal(rawAtCap.error, null);
  assert.equal(rawAtCap.body.toString('utf8'), '{"VISITOR_DATA":"visitor-early"}');

  // Decoded output reaching the cap exactly, then one more
  // byte in a later member: the cap bytes stand, then failure.
  const gzThenOver = await collect(
    Readable.from([zlib.gzipSync(Buffer.alloc(1_000, 0x61)), zlib.gzipSync('b')]),
    'gzip',
    1_000
  );
  assert.equal(gzThenOver.body.length, 1_000);
  assert.equal(gzThenOver.error?.code, 'DECODE_TOO_LARGE');
  // No empty chunk is delivered for the byte past the cap:
  // the cap chunk is the only delivery.
  assert.equal(gzThenOver.chunks, 1);

  // The raw side is the same: identity input reaching the cap
  // exactly, then one more byte, delivers no empty chunk.
  const rawThenOver = await collect(
    Readable.from([Buffer.alloc(1_000, 0x61), Buffer.alloc(1, 0x61)]), 'identity', 1_000
  );
  assert.equal(rawThenOver.body.length, 1_000);
  assert.equal(rawThenOver.error?.code, 'DECODE_TOO_LARGE');
  assert.equal(rawThenOver.chunks, 1);
});

test('multi-member gzip decodes whole; empty bodies and members settle', async () => {
  const first = MEMBER;
  const second = zlib.gzipSync('second');
  for (const chunks of [[Buffer.concat([first, second])], [first, second]]) {
    const { body, error } = await collect(Readable.from(chunks), 'gzip', MAX_BYTES);
    assert.equal(error, null);
    assert.equal(body.toString('utf8'), '{"VISITOR_DATA":"visitor-early"}second');
  }
  // Empty identity body and empty gzip member succeed with no
  // bytes; an empty body claiming gzip is truncated, not an
  // empty success.
  for (const [chunks, header] of [
    [[], 'identity'],
    [[zlib.gzipSync('')], 'gzip'],
  ]) {
    const { body, error } = await collect(Readable.from(chunks), header, MAX_BYTES);
    assert.equal(error, null, header);
    assert.equal(body.length, 0, header);
  }
  const emptyGzip = await collect(Readable.from([]), 'gzip', MAX_BYTES);
  assert.equal(emptyGzip.error?.code, 'Z_BUF_ERROR');
});

test('garbage after a member is a decoder error, in a later chunk or the same one', async () => {
  // Later chunk: the member was delivered before the garbage
  // was reached, so its bytes stand.
  const later = await collect(
    Readable.from([MEMBER, Buffer.from('garbage!!')]), 'gzip', 512 * 1024
  );
  assert.equal(later.body.toString('utf8'), '{"VISITOR_DATA":"visitor-early"}');
  assert.equal(later.error?.code, 'Z_DATA_ERROR');
  // Same chunk: still a decoder error, never a successful
  // end. Whether the member's bytes survive that decoder job
  // is not part of the contract.
  const same = await collect(
    Readable.from([Buffer.concat([MEMBER, Buffer.from('garbage!!')])]), 'gzip', 512 * 1024
  );
  assert.equal(same.error?.code, 'Z_DATA_ERROR');
});

test('a bad CRC is a decoder error', async () => {
  const corrupt = Buffer.from(MEMBER);
  corrupt[corrupt.length - 8] ^= 0xff;
  // Trailer in its own chunk: the member's bytes were already
  // delivered when the CRC is checked.
  const separate = await collect(
    Readable.from([corrupt.subarray(0, corrupt.length - 8), corrupt.subarray(corrupt.length - 8)]),
    'gzip',
    512 * 1024
  );
  assert.equal(separate.body.toString('utf8'), '{"VISITOR_DATA":"visitor-early"}');
  assert.equal(separate.error?.code, 'Z_DATA_ERROR');
  // Whole member in one chunk: a decoder error either way.
  const same = await collect(Readable.from([corrupt]), 'gzip', 512 * 1024);
  assert.equal(same.error?.code, 'Z_DATA_ERROR');
});

test('a source error after a complete or truncated member delivers its prefix first', async () => {
  for (const wire of [MEMBER, MEMBER.subarray(0, MEMBER.length - 5)]) {
    const res = new Readable({ read() {} });
    const collected = collect(res, 'gzip', 512 * 1024);
    res.push(wire);
    res.destroy(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
    const { body, error } = await collected;
    assert.equal(body.toString('utf8'), '{"VISITOR_DATA":"visitor-early"}');
    assert.equal(error?.code, 'ECONNRESET', 'the source error, not a successful end');
  }
});

test('truncation and source errors deliver the arrived prefix first', async () => {
  // A member cut short by the end of the body is a decoder
  // error after its bytes; an identity body cut short by a
  // source error is that error after its bytes.
  const cut = await collect(
    Readable.from([MEMBER.subarray(0, MEMBER.length - 5)]), 'gzip', 512 * 1024
  );
  assert.equal(cut.body.toString('utf8'), '{"VISITOR_DATA":"visitor-early"}');
  assert.equal(cut.error?.code, 'Z_BUF_ERROR');

  const res = new Readable({ read() {} });
  const collected = collect(res, 'identity', 512 * 1024);
  res.push(Buffer.from('{"VISITOR_DATA":"visitor-early"}'));
  res.destroy(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
  const { body, error } = await collected;
  assert.equal(body.toString('utf8'), '{"VISITOR_DATA":"visitor-early"}');
  assert.equal(error?.code, 'ECONNRESET');
});

test('a complete member with trailing bytes past the cap is not a success', async () => {
  // The member ends exactly at the cap, so one trailing byte
  // starts past it: the member is delivered, and the outcome
  // is the cap error, not a clean end.
  const wire = Buffer.concat([MEMBER, Buffer.from([0x63])]);
  // Zero padding past the cap likewise: the member ends
  // inside the in-cap prefix, which must not turn the cap
  // error into a success.
  const padded = Buffer.concat([MEMBER, Buffer.alloc(2_000)]);
  const shapes = [
    [[wire], MEMBER.length],
    [[MEMBER, Buffer.from([0x63])], MEMBER.length],
    [[padded], 1_024],
    [[MEMBER, Buffer.alloc(2_000)], 1_024],
  ];
  for (const [chunks, cap] of shapes) {
    const { body, error } = await collect(Readable.from(chunks), 'gzip', cap);
    assert.equal(body.toString('utf8'), '{"VISITOR_DATA":"visitor-early"}');
    assert.equal(error?.code, 'DECODE_TOO_LARGE');
  }
});

test('a cap crossing overlapping corruption fails either way, never succeeds', async () => {
  // Which of the two errors surfaces is not part of the
  // contract: both consumers treat either as failure.
  const shapes = [
    // Corruption inside the cap, filler crossing it.
    Buffer.concat([MEMBER, Buffer.from('garbage!!'), Buffer.alloc(2_000, 0x63)]),
    // Decoded output crossing the cap before the garbage.
    Buffer.concat([zlib.gzipSync(Buffer.alloc(2_000, 0x61)), Buffer.from('garbage!!')]),
  ];
  for (const wire of shapes) {
    const { body, error } = await collect(Readable.from([wire]), 'gzip', 1_000);
    assert.ok(body.length <= 1_000, 'nothing past the cap is delivered');
    assert.ok(
      error?.code === 'Z_DATA_ERROR' || error?.code === 'DECODE_TOO_LARGE',
      `either error, got ${error?.code}`
    );
  }
});

test('abort destroys the upstream body and rejects with the given error', async () => {
  // Abandoned mid-body, as a deadline or disconnect does.
  const res = new Readable({ read() {} });
  const parts = [];
  const { promise, abort } = decodeCapped(res, 'identity', MAX_BYTES, (chunk) =>
    parts.push(chunk)
  );
  const sentinel = new Error('abandoned');
  res.push(Buffer.from('{"VISITOR_DATA":"visitor-early"}'));
  await flush();
  abort(sentinel);
  await assert.rejects(promise, (e) => e === sentinel);
  assert.equal(res.destroyed, true, 'the upstream body is destroyed');
  assert.equal(parts.length, 1, 'only what arrived before the abort was delivered');

  // Aborted from inside the callback, as the session scan
  // stops on its token: nothing after that chunk is delivered.
  const held = new Readable({ read() {} });
  const seen = [];
  let stop;
  const early = decodeCapped(held, 'identity', MAX_BYTES, (chunk) => {
    seen.push(chunk.toString('utf8'));
    stop();
  });
  stop = early.abort;
  held.push(Buffer.from('token chunk'));
  await assert.rejects(early.promise, { message: 'decode aborted' });
  assert.deepEqual(seen, ['token chunk']);
  assert.equal(held.destroyed, true);

  // Aborted from inside the callback on a gzipped body
  // whose remaining output is already decoded behind the
  // first chunk: nothing after that chunk is delivered,
  // however much the decoder still holds.
  const gzRes = new Readable({ read() {} });
  let deliveries = 0;
  let stopGz;
  const gz = decodeCapped(gzRes, 'gzip', MAX_BYTES, () => {
    deliveries++;
    stopGz(sentinel);
  });
  stopGz = gz.abort;
  gzRes.push(zlib.gzipSync(Buffer.alloc(200_000, 0x61)));
  gzRes.push(null);
  await assert.rejects(gz.promise, (e) => e === sentinel);
  await flush();
  assert.equal(deliveries, 1, 'no decoded chunk is delivered after the abort');
  assert.equal(gzRes.destroyed, true);
});

test('a late source error after the clean end does not overturn it', async () => {
  // The body ends cleanly and the decoder flush that
  // decides the outcome is still pending when a late reset
  // surfaces on the source, as a reset after a clean drain
  // surfaces on a drained body (drain.js). The end already
  // decided the input: the error must not replace the
  // pending clean outcome with its own, and the whole
  // body still lands. The error is emitted from a second
  // 'end' listener, attached after the decoder's own, so
  // it lands inside the flush by construction, not by a
  // timing race.
  const plain = filler(200_000, { value: 0x12345678 });
  const res = new Readable({ read() {} });
  const parts = [];
  const { promise } = decodeCapped(res, 'gzip', MAX_BYTES, (chunk) => parts.push(chunk));
  res.on('end', () =>
    res.emit('error', Object.assign(new Error('late reset'), { code: 'ECONNRESET' }))
  );
  res.push(zlib.gzipSync(plain));
  res.push(null);
  await promise;
  assert.ok(Buffer.concat(parts).equals(plain), 'the whole body decoded despite the late error');
});

test('a clean end leaves the source undestroyed for socket reuse', async () => {
  for (const [header, wire] of [
    ['identity', Buffer.from('plain body')],
    ['gzip', zlib.gzipSync('decoded body')],
  ]) {
    // autoDestroy off, as an HTTP response whose socket the
    // agent pools once the body has been read to its end.
    const res = new Readable({ read() {}, autoDestroy: false });
    const { promise, abort } = decodeCapped(res, header, MAX_BYTES, () => {});
    res.push(wire);
    res.push(null);
    await promise;
    assert.equal(res.destroyed, false, `${header}: clean end does not destroy`);
    abort(new Error('too late'));
    assert.equal(res.destroyed, false, `${header}: abort after the end does nothing`);
  }
});

test('a member ending before the source destroys the unfinished body', async () => {
  // Zero padding after the member ends the decoder while
  // the source is still open; the success stands, but the
  // body must not linger in flowing discard past the caps.
  const res = new Readable({ read() {}, autoDestroy: false });
  const parts = [];
  const { promise } = decodeCapped(res, 'gzip', MAX_BYTES, (chunk) => parts.push(chunk));
  res.push(Buffer.concat([zlib.gzipSync('decoded body'), Buffer.alloc(100)]));
  await promise;
  assert.equal(Buffer.concat(parts).toString(), 'decoded body');
  assert.equal(res.destroyed, true, 'the unfinished body is destroyed');
});

test('a consumer throw rejects with that error itself and destroys the body', async () => {
  // The player budget failure: judged by identity downstream,
  // so it must surface as itself, not wrapped or recoded.
  const sentinel = Object.assign(new Error('budget'), { code: 502 });
  const res = Readable.from([Buffer.from('first'), Buffer.from('second')]);
  const { promise } = decodeCapped(res, 'identity', MAX_BYTES, () => {
    throw sentinel;
  });
  await assert.rejects(promise, (e) => e === sentinel);
  assert.equal(res.destroyed, true);
});

test('settling destroys the decoder, on a clean end and on abort', async (t) => {
  // An undestroyed decoder would linger past settle holding
  // its buffers (decode.js settle). Counted through a
  // wrapped createGunzip, as app.js's gzip is wrapped in
  // the app tests: decode.js reads the property at call
  // time, so the wrapper is the decoder it builds.
  let destroys = 0;
  const realCreateGunzip = zlib.createGunzip;
  t.mock.method(zlib, 'createGunzip', (options) => {
    const decoder = realCreateGunzip(options);
    const destroy = decoder.destroy.bind(decoder);
    decoder.destroy = (...args) => {
      destroys++;
      return destroy(...args);
    };
    return decoder;
  });

  const clean = await collect(
    Readable.from([zlib.gzipSync('decoded body')]), 'gzip', MAX_BYTES
  );
  assert.equal(clean.error, null);
  // Twice: settle's destroy, and the stream's own
  // autoDestroy after its end. Without settle's, only
  // the autoDestroy call would stand.
  assert.equal(destroys, 2, 'a clean end destroys its decoder');

  // Abandoned mid-body, as the session scan abandons the
  // homepage once its token lands: the held source never
  // ends, so only the abort's settle can destroy it.
  const held = new Readable({ read() {} });
  const { promise, abort } = decodeCapped(held, 'gzip', MAX_BYTES, () => {});
  held.push(zlib.gzipSync('partial body'));
  await flush();
  abort(new Error('abandoned'));
  await assert.rejects(promise, { message: 'abandoned' });
  assert.equal(destroys, 3, 'an abort destroys its decoder');
});

test('a large gzip body over keep-alive pauses the source, completes, and reuses the socket', async (t) => {
  // Real HTTP, as the consumers fetch: an incompressible body
  // written in one go arrives in full socket chunks faster
  // than the gunzip drains them, so decoder backpressure must
  // pause the response and resume it on drain. Counting the
  // pause calls pins that pairing: with it removed the body
  // still decodes, but no pause is ever observed; with only
  // the resume removed the body would never complete. The
  // second fetch on a one-socket keep-alive agent then proves
  // the cleanly ended body left its socket reusable.
  const plain = filler(4 * 1024 * 1024, { value: 0x12345678 });
  const wire = zlib.gzipSync(plain);
  assert.ok(wire.length > plain.length / 2, 'the filler is incompressible');
  let connections = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/again') {
      res.writeHead(200, { 'content-length': 5 });
      res.end('again');
    } else {
      res.writeHead(200, {
        'content-encoding': 'gzip',
        'content-length': wire.length,
      });
      res.end(wire);
    }
  });
  server.on('connection', () => connections++);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  trackSockets(t, server);
  await listen(server);
  const { port } = server.address();
  const fetchDecoded = (path) =>
    new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path, agent }, (res) => {
        let pauses = 0;
        const pause = res.pause.bind(res);
        res.pause = () => {
          pauses++;
          return pause();
        };
        const parts = [];
        decodeCapped(res, res.headers['content-encoding'], MAX_BYTES, (chunk) =>
          parts.push(chunk)
        ).promise.then(() => resolve({ body: Buffer.concat(parts), pauses }), reject);
      });
      req.on('error', reject);
    });

  const first = await fetchDecoded('/');
  assert.ok(first.pauses >= 1, `decoder backpressure paused the source (${first.pauses} pauses)`);
  assert.ok(first.body.equals(plain), 'the whole body decoded');
  const second = await fetchDecoded('/again');
  assert.equal(second.body.toString('utf8'), 'again');
  assert.equal(connections, 1, 'the second fetch reused the pooled socket');
});
