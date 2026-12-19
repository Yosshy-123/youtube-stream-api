'use strict';
// Agent tests: CONNECT answer heads, interim answers, head caps
// and malformed-answer handling. A non-2xx final head fails the
// connection at once and its socket is destroyed; the error body
// is never read and no proxy socket is reused.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const tls = require('node:tls');
const { createAgent } = require('../src/agent');
const { listen } = require('../test-helpers/common');
const { rawProxy, connectOnce, stubTlsSocket } = require('../test-helpers/agent');

test('a non-2xx CONNECT fails at the head and its socket is discarded, whatever its headers claim', async (t) => {
  // Only the status decides: keep-alive spellings, a stated or
  // chunked body, a non-chunked Transfer-Encoding, malformed
  // chunk framing and a header line without a colon are all
  // unread, and none of them keeps the socket for another
  // CONNECT. The proxy holds every socket open, so a failure
  // that waited for a body or a close would not settle here.
  for (const [response, code] of [
    ['HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 5\r\n\r\nhello', 502],
    ['HTTP/1.0 502 Bad Gateway\r\nConnection: keep-alive\r\nContent-Length: 5\r\n\r\nhello', 502],
    ['HTTP/1.0 502 Bad Gateway\r\nProxy-Connection: keep-alive\r\nContent-Length: 5\r\n\r\nhello', 502],
    ['HTTP/1.1 407 Proxy Authentication Required\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n', 407],
    ['HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: gzip\r\nContent-Length: 5\r\n\r\nhello world', 502],
    ['HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\nhello\r\n', 502],
    ['HTTP/1.1 502 Bad Gateway\r\nContent-Length\r\n\r\nhello', 502],
  ]) {
    const { state, url } = await rawProxy(t, (socket) => socket.write(response));
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    const first = await connectOnce(agent);
    assert.ok(first.e.message.includes(`proxy CONNECT failed: ${code}`), response.split('\r\n')[0]);
    const second = await connectOnce(agent);
    assert.ok(second.e.message.includes(`proxy CONNECT failed: ${code}`));
    assert.equal(state.requests, 2);
    assert.equal(state.connections, 2, `socket discarded after: ${response.split('\r\n')[0]}`);
    agent.destroy();
  }

  // The proxy closing right after the head changes nothing:
  // the failure is the status, and the next CONNECT is fresh.
  const { state, url } = await rawProxy(t, (socket) => {
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\nhello');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  assert.ok((await connectOnce(agent)).e.message.includes('proxy CONNECT failed: 502'));
  assert.ok((await connectOnce(agent)).e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.connections, 2, 'the closed socket is not reused');
});

test('fragmented CONNECT heads parse incrementally', async (t) => {
  // The answer dribbles out a few bytes at a time, splitting
  // the status lines, a header and both head delimiters: the
  // parser must resume where it stopped each time, not need a
  // whole head in one chunk.
  const response =
    'HTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\n' +
    'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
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
  assert.equal(state.connections, 2, 'each CONNECT ran on its own socket');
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
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 2, 'the socket is discarded after the final non-2xx head');
});

test('a proxy socket that dies before any response byte fails that CONNECT; the next uses a fresh socket', async (t) => {
  const { state, url } = await rawProxy(t, (socket, n) => {
    if (n === 1) socket.destroy();
    else socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello');
  });
  const agent = createAgent(url);
  t.after(() => agent.destroy());
  const first = await connectOnce(agent);
  assert.ok(first.e, 'the dead socket fails its CONNECT');
  assert.ok(
    !first.e.message.includes('proxy CONNECT failed: 502'),
    'the CONNECT is not retried on a fresh socket'
  );
  const second = await connectOnce(agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 2, 'the next CONNECT opened a fresh socket');
});

test('CONNECT answer heads are capped cumulatively at 128KiB, interim heads included', async (t) => {
  const finalHead = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\n';
  const interim = (total) => {
    const head = 'HTTP/1.1 100 Continue\r\nX-Pad: ';
    const tail = '\r\n\r\n';
    return head + 'x'.repeat(total - head.length - tail.length) + tail;
  };
  const small = finalHead + 'hello';
  const run = async (firstResponse) => {
    const { state, url } = await rawProxy(t, (socket, n) => {
      socket.write(n === 1 ? firstResponse : small);
    });
    const agent = createAgent(url);
    t.after(() => agent.destroy());
    const first = await connectOnce(agent);
    const second = await connectOnce(agent);
    agent.destroy();
    assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
    assert.equal(state.connections, 2, 'the socket was destroyed, not reused');
    return first;
  };

  // Interim heads plus the final head under the cumulative
  // cap: accepted, and the socket is still discarded after the
  // non-2xx final head.
  const under = interim(45_000) + interim(45_000) + finalHead;
  assert.ok((await run(under)).e.message.includes('proxy CONNECT failed: 502'));

  // Past the cumulative cap across interim heads: refused.
  const over = interim(70_000) + interim(70_000) + finalHead;
  assert.ok((await run(over)).e.message.includes('proxy CONNECT response too large'));

  // Bytes past the final head are the unread error body and
  // never count toward the cap, however many arrive.
  assert.ok(
    (await run(interim(60_000) + finalHead + 'x'.repeat(100_000))).e.message.includes(
      'proxy CONNECT failed: 502'
    )
  );
});

test('a malformed CONNECT status line fails the connection and its socket is discarded', async (t) => {
  const small = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
  const run = async (firstResponse) => {
    const { state, url } = await rawProxy(t, (socket, n) => {
      if (n === 1 && firstResponse === null) {
        // The proxy closes in the middle of the head, before
        // the blank line that ends it.
        socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n');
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
    assert.equal(state.connections, 2, 'the socket was destroyed, not reused');
    return first;
  };

  for (const response of [
    'garbage\r\n\r\n',
    'HTTP/2 502 Bad Gateway\r\n\r\n',
    'HTTP/1.1 50 Bad Gateway\r\n\r\n',
    'HTTP/1.1 5020 Bad Gateway\r\n\r\n',
    'http/1.1 502 Bad Gateway\r\n\r\n',
  ]) {
    const first = await run(response);
    assert.ok(
      first.e.message.includes('malformed response'),
      `bad status line must be malformed, got: ${first.e.message} for ${JSON.stringify(response)}`
    );
  }
  assert.ok((await run(null)).e.message.includes('socket closed'));
});

test('the tunneled handshake is spelled with socket and servername only', async (t) => {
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
  await listen(proxy);
  t.after(() => {
    for (const sock of proxySockets) sock.destroy();
    proxy.close();
  });
  const agent = createAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => agent.destroy());
  let tlsOptions = null;
  const tlsStub = stubTlsSocket();
  tls.connect = (options) => {
    tlsOptions = options;
    process.nextTick(() => tlsStub.emit('secureConnect'));
    return tlsStub;
  };
  // Caller TLS options are not forwarded; an explicitly spelled
  // servername is the SNI name.
  const outcome = await new Promise((resolve) => {
    agent.createConnection(
      {
        host: 'www.youtube.com',
        port: 443,
        timeout: 10_000,
        servername: 'pinned.example.com',
        ca: 'stub-ca',
        rejectUnauthorized: false,
        session: Buffer.from('ticket'),
      },
      (err, sock) => resolve({ err, sock })
    );
  });
  assert.equal(outcome.err, null);
  assert.deepEqual(Object.keys(tlsOptions).sort(), ['servername', 'socket']);
  assert.equal(tlsOptions.servername, 'pinned.example.com');
  assert.ok(tlsOptions.socket, 'the CONNECT socket is handed to TLS');

  // Unspelled, the servername defaults to the host; an
  // IP-literal target carries no SNI name.
  const hostOutcome = await new Promise((resolve) => {
    agent.createConnection(
      { host: 'www.youtube.com', port: 443, timeout: 10_000 },
      (err, sock) => resolve({ err, sock })
    );
  });
  assert.equal(hostOutcome.err, null);
  assert.equal(tlsOptions.servername, 'www.youtube.com');
  const ipOutcome = await new Promise((resolve) => {
    agent.createConnection(
      { host: '[2606:4700:4700::1111]', port: 443, timeout: 10_000 },
      (err, sock) => resolve({ err, sock })
    );
  });
  assert.equal(ipOutcome.err, null);
  assert.equal(tlsOptions.servername, undefined, 'no SNI name for an IP literal');
});
