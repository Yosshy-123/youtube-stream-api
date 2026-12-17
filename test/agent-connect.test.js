'use strict';
// Agent tests: CONNECT answer framing, proxy socket reuse and
// malformed-answer handling.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createAgent, parseProxyUrl } = require('../src/agent');
const { EventEmitter } = require('events');
const net = require('net');
const tls = require('tls');

const { sleep } = require('../test-helpers/common');
const { rawProxy, connectOnce } = require('../test-helpers/agent');

test('CONNECT Connection header decides proxy socket reuse', async (t) => {
  for (const [response, connections] of [
    ['HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 5\r\n\r\nhello', 2],
    ['HTTP/1.0 502 Bad Gateway\r\nConnection: keep-alive\r\nContent-Length: 5\r\n\r\nhello', 1],
    ['HTTP/1.0 502 Bad Gateway\r\nProxy-Connection: keep-alive\r\nContent-Length: 5\r\n\r\nhello', 1],
  ]) {
    const { state, url } = await rawProxy(t, (socket) => socket.write(response));
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    await connectOnce(agent);
    await connectOnce(agent);
    assert.equal(state.connections, connections, response.split('\r\n')[0]);
    agent.destroy();
  }
});

test('a non-2xx CONNECT body past the cap destroys the proxy socket', async (t) => {
  const { state, url } = await rawProxy(t, (socket, n) => {
    if (n === 1) {
      socket.write(
        `HTTP/1.1 502 Bad Gateway\r\nContent-Length: ${70_000}\r\n\r\n${'x'.repeat(70_000)}`
      );
    } else {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello');
    }
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.ok(first.e.message.includes('too large'));
  const second = await connectOnce(agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.connections, 2, 'the over-cap socket was destroyed, not reused');
});

test('fragmented CONNECT head and chunked error body parse incrementally and reuse the socket', async (t) => {
  // The answer dribbles out a few bytes at a time, splitting the
  // status line, the header delimiter, a chunk-size line, chunk
  // data and a trailer: the parser must resume where it stopped
  // each time, not need the whole response in one chunk.
  const response =
    'HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\n' +
    '5;ext=x\r\nhello\r\n3\r\nbye\r\n0\r\nX-Trailer: y\r\n\r\n';
  const { state, url } = await rawProxy(t, async (socket) => {
    socket.setNoDelay(true);
    for (let i = 0; i < response.length; i += 2) {
      socket.write(response.slice(i, i + 2));
      await new Promise((r) => setImmediate(r));
    }
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.ok(first.e.message.includes('proxy CONNECT failed: 502'));
  const second = await connectOnce(agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 1, 'fragmented chunked body still ends cleanly enough to reuse');
});

test('many small chunks in a fragmented chunked body resume without losing framing', async (t) => {
  const parts = ['HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\n'];
  for (let i = 0; i < 200; i++) parts.push(`64\r\n${'x'.repeat(100)}\r\n`);
  parts.push('0\r\n\r\n');
  const response = parts.join('');
  const { state, url } = await rawProxy(t, async (socket) => {
    socket.setNoDelay(true);
    for (let i = 0; i < response.length; i += 13) {
      socket.write(response.slice(i, i + 13));
      await new Promise((r) => setImmediate(r));
    }
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.ok(first.e.message.includes('proxy CONNECT failed: 502'));
  const second = await connectOnce(agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.connections, 1);
});

test('interim 1xx CONNECT answers are skipped before the final answer', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write(
      'HTTP/1.1 100 Continue\r\n\r\n' +
        'HTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\n' +
        'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello'
    );
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.ok(first.e.message.includes('proxy CONNECT failed: 502'));
  const second = await connectOnce(agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.connections, 1, 'socket reused after interim responses plus a final body');
});

test('a 304 CONNECT answer carries no body, whatever its headers claim', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write('HTTP/1.1 304 Not Modified\r\nContent-Length: 100\r\n\r\n');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.ok(first.e.message.includes('proxy CONNECT failed: 304'));
  const second = await connectOnce(agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 304'));
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 1, 'no phantom 100-byte body was waited for; socket reused');
});

test('a close-delimited CONNECT error body completes when the proxy closes', async (t) => {
  const { state, url } = await rawProxy(t, (socket) => {
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\nhello');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.ok(first.e.message.includes('proxy CONNECT failed: 502'));
  const second = await connectOnce(agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.connections, 2, 'a close-delimited socket is never reused');
});

test('a reused proxy socket that dies before any response byte is retried on a fresh socket', async (t) => {
  const state = { connections: 0, requests: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    state.connections++;
    const connection = state.connections;
    sockets.add(socket);
    socket.on('error', () => {});
    let buffer = '';
    let requestsOnConnection = 0;
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      while (buffer.includes('\r\n\r\n')) {
        buffer = buffer.slice(buffer.indexOf('\r\n\r\n') + 4);
        state.requests++;
        requestsOnConnection++;
        if (connection === 1 && requestsOnConnection === 2) {
          // The pooled socket turns out to be dead: it dies after
          // the CONNECT is written but before a single response
          // byte, so the CONNECT was never answered.
          socket.destroy();
        } else {
          socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello');
        }
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  const agent = createAgent(`http://127.0.0.1:${server.address().port}`);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.ok(first.e.message.includes('proxy CONNECT failed: 502'));
  const second = await connectOnce(agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'), 'the retry on a fresh socket answers');
  assert.equal(state.connections, 2, 'exactly one fresh socket for the retry');
  assert.equal(state.requests, 3, 'first CONNECT, dead reused CONNECT, retried CONNECT');
});

test('proxy URL raw path must be empty or a single slash, dot segments included', () => {
  assert.equal(parseProxyUrl('http://127.0.0.1:3128').port, 3128);
  assert.equal(parseProxyUrl('http://127.0.0.1:3128/').port, 3128);
  for (const url of [
    'http://127.0.0.1:3128/../',
    'http://127.0.0.1:3128/./',
    'http://127.0.0.1:3128/%2e%2e/',
    'http://127.0.0.1:3128/%2E./',
    'http://127.0.0.1:3128/foo/..',
    'http://127.0.0.1:3128//',
    'http://127.0.0.1:3128\\../',
    'http://127.0.0.1:3128\\',
  ]) {
    assert.throws(() => parseProxyUrl(url), /HTTPS_PROXY/, url);
  }
});

test('thirty reuses of one pooled proxy socket stack no pool listeners', async (t) => {
  // Each release arms error/close/timeout/readable pool listeners;
  // each acquire must remove every one of them. The timeout
  // listener is the easy one to leave behind (setTimeout registers
  // it), and a leaked one per cycle trips Node's max-listeners
  // warning well before thirty cycles.
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning);
  process.on('warning', onWarning);
  try {
    for (let i = 0; i < 30; i++) {
      const { e } = await connectOnce(agent);
      assert.ok(e.message.includes('proxy CONNECT failed: 502'));
    }
  } finally {
    process.removeListener('warning', onWarning);
  }
  assert.equal(state.requests, 30);
  assert.equal(state.connections, 1, 'the same pooled socket served every CONNECT');
  assert.deepEqual(
    warnings.filter((w) => w.name === 'MaxListenersExceededWarning'),
    [],
    'no pool listener accumulated across reuse cycles'
  );
});

test('the CONNECT answer is capped cumulatively at 128KiB, interim heads and chunk framing included', async (t) => {
  const final = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
  const interim = (total) => {
    const head = 'HTTP/1.1 100 Continue\r\nX-Pad: ';
    const tail = '\r\n\r\n';
    return head + 'x'.repeat(total - head.length - tail.length) + tail;
  };
  const small = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
  const run = async (firstResponse) => {
    const { state, url } = await rawProxy(t, (socket, n) => {
      socket.write(n === 1 ? firstResponse : small);
    });
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    const first = await connectOnce(agent);
    const second = await connectOnce(agent);
    agent.destroy();
    return { state, first, second };
  };

  // Exactly at the cap, spread over three interim heads (each
  // inside the per-head cap) plus the final answer: accepted, and
  // the socket is reused.
  const exact =
    interim(45_000) + interim(45_000) + interim(131_072 - 90_000 - final.length) + final;
  assert.equal(exact.length, 131_072);
  const atCap = await run(exact);
  assert.ok(atCap.first.e.message.includes('proxy CONNECT failed: 502'));
  assert.ok(atCap.second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(atCap.state.connections, 1, 'an answer exactly at the cap reuses its socket');

  // One byte past it: refused at once and the socket destroyed,
  // even though every individual head is inside its own cap.
  const over = await run(interim(45_001) + interim(45_000) + interim(131_072 - 90_000 - final.length) + final);
  assert.ok(over.first.e.message.includes('proxy CONNECT response too large'));
  assert.ok(over.second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(over.state.connections, 2, 'the over-cap socket was destroyed, not reused');

  // Chunk extensions count too: two 40,000-byte extension lines
  // behind a 60,000-byte interim head cross the cumulative cap
  // mid-body, before any trailer arrives.
  const extensions =
    interim(60_000) +
    'HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\n' +
    `5;ext=${'x'.repeat(40_000)}\r\nhello\r\n` +
    `5;ext=${'x'.repeat(40_000)}\r\nhello\r\n` +
    '0\r\n\r\n';
  const extRun = await run(extensions);
  assert.ok(extRun.first.e.message.includes('proxy CONNECT response too large'));
  assert.equal(extRun.state.connections, 2);

  // And trailers: a 22,000-byte trailer is inside the 64KiB
  // chunked-body cap on its own, but behind a 60,000-byte interim
  // head and a padded final head the cumulative total crosses it.
  const trailerHead = 'HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\nX-Pad: ';
  const trailer =
    interim(60_000) +
    trailerHead + 'x'.repeat(50_000) + '\r\n\r\n' +
    '5\r\nhello\r\n0\r\n' +
    `X-Trailer: ${'y'.repeat(22_000)}\r\n\r\n`;
  const trailerRun = await run(trailer);
  assert.ok(trailerRun.first.e.message.includes('proxy CONNECT response too large'));
  assert.equal(trailerRun.state.connections, 2);
});

test('extra bytes on an idle pooled proxy socket destroy it instead of answering the next CONNECT', async (t) => {
  // Nothing may speak on the socket between CONNECTs. Junk sent
  // while the socket sits pooled must drop it, so the next
  // CONNECT runs on a fresh socket and gets its real answer —
  // never a parse of the junk as a response head.
  let serverSocket = null;
  const { state, url } = await rawProxy(t, (socket) => {
    serverSocket = socket;
    socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.ok(first.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.connections, 1);
  serverSocket.write('junk-that-is-not-a-connect-answer');
  await sleep(250); // let the junk reach the pooled socket
  const second = await connectOnce(agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'), 'the fresh socket answers');
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 2, 'the polluted pooled socket was destroyed, not reused');
});

test('chunked CONNECT error body anomalies fail the connection and destroy the socket', async (t) => {
  const head = 'HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\n';
  const small = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
  // Each anomaly answers the first CONNECT; the second CONNECT is
  // answered cleanly, and must run on a fresh socket: a body the
  // parser could not frame to its end never returns its socket to
  // the pool.
  const run = async (firstResponse) => {
    const { state, url } = await rawProxy(t, (socket, n) => {
      if (n === 1 && firstResponse === null) {
        // Truncated chunk, then the proxy closes mid-body.
        socket.end(`${head}5\r\nhel`);
      } else {
        socket.write(n === 1 ? firstResponse : small);
      }
    });
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    const first = await connectOnce(agent);
    const second = await connectOnce(agent);
    agent.destroy();
    assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
    assert.equal(state.connections, 2, 'the anomalous socket was destroyed, not reused');
    return first;
  };

  // A chunk size that is not hex at all.
  assert.ok((await run(`${head}zz\r\nhello\r\n0\r\n\r\n`)).e.message.includes('malformed response'));
  // A chunk size with a sign or a fraction is not hex either.
  assert.ok((await run(`${head}-5\r\nhello\r\n0\r\n\r\n`)).e.message.includes('malformed response'));
  assert.ok((await run(`${head}5.0\r\nhello\r\n0\r\n\r\n`)).e.message.includes('malformed response'));
  // One stated chunk past the error-body cap, refused on the size
  // line alone without reading the body.
  assert.ok((await run(`${head}10001\r\n`)).e.message.includes('error body too large'));
  // Chunks that are each in cap but sum past it.
  const manyChunks =
    head + `${'2710\r\n' + 'x'.repeat(10_000) + '\r\n'}`.repeat(7) + '0\r\n\r\n';
  assert.ok((await run(manyChunks)).e.message.includes('error body too large'));
  // A chunk-size line (extension) that never terminates inside
  // the cap.
  assert.ok(
    (await run(`${head}5;ext=${'x'.repeat(70_000)}`)).e.message.includes('error body too large')
  );
  // Trailers summing past the cap, each line small.
  const trailers = `${head}5\r\nhello\r\n0\r\n` +
    `X-Trailer: ${'y'.repeat(1_000)}\r\n`.repeat(70) + '\r\n';
  assert.ok((await run(trailers)).e.message.includes('error body too large'));
  // Extra bytes after the final chunk: the body framed cleanly,
  // but the socket is polluted and must not be reused.
  assert.ok((await run(`${head}5\r\nhello\r\n0\r\n\r\njunk`)).e.message.includes('proxy CONNECT failed: 502'));
  // The proxy closes in the middle of a chunk.
  assert.ok((await run(null)).e.message.includes('socket closed'));

  // Uppercase hex sizes and extensions frame normally and reuse.
  const { state, url } = await rawProxy(t, (socket) => {
    socket.write(`${head}A;ext=x\r\n0123456789\r\n0\r\n\r\n`);
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  assert.ok((await connectOnce(agent)).e.message.includes('proxy CONNECT failed: 502'));
  assert.ok((await connectOnce(agent)).e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.connections, 1, 'a well-framed chunked body reuses its socket');
});

test('a chunk not ending in CRLF is malformed and its socket is not reused', async (t) => {
  const head = 'HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\n';
  const small = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
  // The first CONNECT is answered with the corrupt framing, the
  // second cleanly: it must run on a fresh socket, because a
  // chunk whose trailing CRLF is wrong leaves the body boundary
  // in doubt and the socket must not return to the pool.
  const run = async (respond) => {
    const { state, url } = await rawProxy(t, (socket, n) => {
      if (n === 1) respond(socket);
      else socket.write(small);
    });
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    const first = await connectOnce(agent);
    assert.ok(
      first.e.message.includes('malformed response'),
      `corrupt chunk ending must be malformed, got: ${first.e.message}`
    );
    const second = await connectOnce(agent);
    assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
    assert.equal(state.connections, 2, 'the corruptly framed socket was destroyed, not reused');
    agent.destroy();
  };

  // Both trailing bytes wrong, the CR wrong, and the LF wrong.
  await run((socket) => socket.write(`${head}5\r\nhelloXX0\r\n\r\n`));
  await run((socket) => socket.write(`${head}5\r\nhelloX\n0\r\n\r\n`));
  await run((socket) => socket.write(`${head}5\r\nhello\rX0\r\n\r\n`));
  // The corrupt ending split across writes, at each of its two
  // bytes: a fragment boundary must not let the parser skip
  // the verification.
  await run(async (socket) => {
    socket.write(`${head}5\r\nhello`);
    await new Promise((r) => setImmediate(r));
    socket.write('X\n0\r\n\r\n');
  });
  await run(async (socket) => {
    socket.write(`${head}5\r\nhello\r`);
    await new Promise((r) => setImmediate(r));
    socket.write('X0\r\n\r\n');
  });
});

test('a CONNECT header line without a colon, or with space before it, is malformed', async (t) => {
  const small = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
  // The framing headers decide socket reuse, so they are only
  // trusted in their exact "name: value" spelling; a line that
  // is not that shape is a malformed head, kept header or not,
  // and its socket is destroyed rather than reused.
  const run = async (firstResponse) => {
    const { state, url } = await rawProxy(t, (socket, n) => {
      socket.write(n === 1 ? firstResponse : small);
    });
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    const first = await connectOnce(agent);
    assert.ok(
      first.e.message.includes('malformed response'),
      `bad header line must be malformed, got: ${first.e.message} for ${JSON.stringify(firstResponse)}`
    );
    const second = await connectOnce(agent);
    assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
    assert.equal(state.connections, 2, 'the malformed head socket was destroyed, not reused');
    agent.destroy();
  };

  // No colon at all: a framing header's name alone, and a line
  // for a header the tunnel logic does not even keep.
  await run('HTTP/1.1 502 Bad Gateway\r\nContent-Length\r\n\r\nhello');
  await run('HTTP/1.1 502 Bad Gateway\r\nX-Junk\r\nContent-Length: 5\r\n\r\nhello');
  // Whitespace before the colon, on a framing header and on an
  // unkept one; trimming either into shape would trust a
  // spelling the proxy did not quite send.
  await run('HTTP/1.1 502 Bad Gateway\r\nContent-Length : 5\r\n\r\nhello');
  await run('HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding\t: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n');
  await run('HTTP/1.1 502 Bad Gateway\r\nX-Junk : y\r\nContent-Length: 5\r\n\r\nhello');
  // A folded continuation line is whitespace before any colon
  // the same way.
  await run('HTTP/1.1 502 Bad Gateway\r\n Content-Length: 5\r\n\r\nhello');
});

test('TLS options from the caller are forwarded to the tunnelled handshake', async (t) => {
  const originalConnect = tls.connect;
  t.after(() => {
    tls.connect = originalConnect;
  });
  const proxy = http.createServer();
  const proxySockets = new Set();
  proxy.on('connect', (req, socket) => {
    proxySockets.add(socket);
    socket.on('error', () => {});
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const sock of proxySockets) sock.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());
  let tlsOptions = null;
  const fakeTls = new EventEmitter();
  fakeTls.destroy = () => {};
  tls.connect = (options) => {
    tlsOptions = options;
    process.nextTick(() => fakeTls.emit('secureConnect'));
    return fakeTls;
  };
  const ca = '-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----';
  const checkServerIdentity = () => undefined;
  const pskCallback = () => null;
  const outcome = await new Promise((resolve) => {
    agent.createConnection(
      {
        host: 'www.youtube.com',
        servername: 'pinned.example.com',
        ca,
        rejectUnauthorized: false,
        ALPNProtocols: ['http/1.1'],
        minVersion: 'TLSv1.2',
        checkServerIdentity,
        pskCallback,
        minDHSize: 2048,
        enableTrace: true,
        allowPartialTrustChain: true,
        certificateCompression: ['zlib'],
        privateKeyEngine: 'engine',
        privateKeyIdentifier: 'key-id',
        secureOptions: 0x1234,
        highWaterMark: 65_536,
        handshakeTimeout: 5_000,
        maxSendFragment: 1024,
        headers: { 'X-Not-Tls': '1' },
      },
      (err, sock) => resolve({ err, sock })
    );
  });
  assert.equal(outcome.err, null);
  assert.equal(tlsOptions.servername, 'pinned.example.com');
  assert.equal(tlsOptions.host, 'www.youtube.com', 'host rides along for identity checking');
  assert.equal(tlsOptions.ca, ca);
  assert.equal(tlsOptions.rejectUnauthorized, false);
  assert.deepEqual(tlsOptions.ALPNProtocols, ['http/1.1']);
  assert.equal(tlsOptions.minVersion, 'TLSv1.2');
  assert.equal(tlsOptions.checkServerIdentity, checkServerIdentity);
  assert.equal(tlsOptions.pskCallback, pskCallback);
  assert.equal(tlsOptions.minDHSize, 2048);
  assert.equal(tlsOptions.enableTrace, true);
  assert.equal(tlsOptions.allowPartialTrustChain, true);
  assert.deepEqual(tlsOptions.certificateCompression, ['zlib']);
  assert.equal(tlsOptions.privateKeyEngine, 'engine');
  assert.equal(tlsOptions.privateKeyIdentifier, 'key-id');
  assert.equal(tlsOptions.secureOptions, 0x1234);
  assert.equal(tlsOptions.highWaterMark, 65_536);
  assert.equal(tlsOptions.handshakeTimeout, 5_000);
  assert.equal(tlsOptions.maxSendFragment, 1024);
  assert.equal(tlsOptions.headers, undefined, 'non-TLS options are not forwarded');

  // An IP-literal target carries no SNI name, and the host
  // handed to TLS for identity checking is the bare address.
  const ipOutcome = await new Promise((resolve) => {
    agent.createConnection(
      { host: '[2606:4700:4700::1111]' },
      (err, sock) => resolve({ err, sock })
    );
  });
  assert.equal(ipOutcome.err, null);
  assert.equal(tlsOptions.host, '2606:4700:4700::1111');
  assert.equal(tlsOptions.servername, undefined, 'no SNI name for an IP literal');
});

