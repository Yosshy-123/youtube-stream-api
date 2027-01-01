'use strict';
// Agent tests: CONNECT answer heads, interim answers, head caps
// and malformed-answer handling. A non-2xx final head fails the
// connection at once and its socket is destroyed; the error body
// is never read and no proxy socket is reused.

const test = require('node:test');
const assert = require('node:assert/strict');
const { flush, raceTimeout, waitFor } = require('../test-helpers/common');
const { makeAgentFor, rawProxy, refusingProxy, connectOnce, countedConnection, makeTunneledAgent } = require('../test-helpers/agent');

// One CONNECT scenario: the first CONNECT gets
// firstResponse (null: the proxy closes in the middle of
// the head, before the blank line that ends it), the
// second a plain 502 head on a fresh socket -- the first
// socket is destroyed, never reused. Returns the first
// CONNECT's outcome.
const runConnectScenario = async (t, firstResponse) => {
  const small = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello';
  const { state, url } = await rawProxy(t, (socket, n) => {
    if (n === 1 && firstResponse === null) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n');
    } else {
      socket.write(n === 1 ? firstResponse : small);
    }
  });
  const agent = makeAgentFor(t, url);
  const first = await connectOnce(t, agent);
  const second = await connectOnce(t, agent);
  agent.destroy(); // scenarios repeat within one test: release this agent now
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 2, 'the socket was destroyed, not reused');
  return first;
};

test('a non-2xx CONNECT fails at the head and its socket is discarded, whatever its headers claim', async (t) => {
  // Only the status decides: keep-alive spellings, a stated or
  // chunked body, a non-chunked Transfer-Encoding, malformed
  // chunk framing and a header line without a colon are all
  // unread, and none of them keeps the socket for another
  // CONNECT. The proxy holds every socket open, so a failure
  // that waited for a body or a close would not settle here.
  for (const [response, code] of [
    // 300 included: the first status past 2xx fails, it does
    // not establish the tunnel.
    ['HTTP/1.1 300 Multiple Choices\r\nContent-Length: 5\r\n\r\nhello', 300],
    ['HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 5\r\n\r\nhello', 502],
    ['HTTP/1.0 502 Bad Gateway\r\nConnection: keep-alive\r\nContent-Length: 5\r\n\r\nhello', 502],
    ['HTTP/1.0 502 Bad Gateway\r\nProxy-Connection: keep-alive\r\nContent-Length: 5\r\n\r\nhello', 502],
    ['HTTP/1.1 407 Proxy Authentication Required\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n', 407],
    ['HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: gzip\r\nContent-Length: 5\r\n\r\nhello world', 502],
    ['HTTP/1.1 502 Bad Gateway\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\nhello\r\n', 502],
    ['HTTP/1.1 502 Bad Gateway\r\nContent-Length\r\n\r\nhello', 502],
  ]) {
    const first = await runConnectScenario(t, response);
    assert.ok(first.e.message.includes(`proxy CONNECT failed: ${code}`), response.split('\r\n')[0]);
  }

  // The proxy closing right after the head changes nothing:
  // the failure is the status, and the next CONNECT is fresh.
  const { state, url } = await rawProxy(t, (socket) => {
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\nhello');
  });
  const agent = makeAgentFor(t, url);
  assert.ok((await connectOnce(t, agent)).e.message.includes('proxy CONNECT failed: 502'));
  assert.ok((await connectOnce(t, agent)).e.message.includes('proxy CONNECT failed: 502'));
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
      await flush();
    }
  });
  const agent = makeAgentFor(t, url);
  const first = await connectOnce(t, agent);
  assert.ok(first.e.message.includes('proxy CONNECT failed: 502'));
  const second = await connectOnce(t, agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 2, 'each CONNECT ran on its own socket');
});

test('interim 1xx CONNECT answers are skipped before the final answer', async (t) => {
  const first = await runConnectScenario(
    t,
    'HTTP/1.1 100 Continue\r\n\r\n' +
      'HTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\n' +
      'HTTP/1.1 199 Early Hints\r\n\r\n' +
      'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello'
  );
  assert.ok(first.e.message.includes('proxy CONNECT failed: 502'));

  // 101 is neither interim nor a tunnel: it fails at once as
  // malformed, and the final answer behind it is never read
  // as that CONNECT's answer.
  const switching = await runConnectScenario(
    t,
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n' +
      'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello'
  );
  assert.ok(
    switching.e.message.includes('malformed response'),
    `101 must fail as malformed, got: ${switching.e.message}`
  );
});

test('a proxy socket that dies before any response byte fails that CONNECT; the next uses a fresh socket', async (t) => {
  const { state, url } = await rawProxy(t, (socket, n) => {
    if (n === 1) socket.destroy();
    else socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\nhello');
  });
  const agent = makeAgentFor(t, url);
  const first = await connectOnce(t, agent);
  assert.ok(first.e, 'the dead socket fails its CONNECT');
  assert.ok(
    !first.e.message.includes('proxy CONNECT failed: 502'),
    'the CONNECT is not retried on a fresh socket'
  );
  const second = await connectOnce(t, agent);
  assert.ok(second.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(state.requests, 2);
  assert.equal(state.connections, 2, 'the next CONNECT opened a fresh socket');
});

test('a proxy that FINs without answering fails the CONNECT at once', async (t) => {
  // A clean FIN with no response byte and no socket error:
  // the close itself must settle the CONNECT promptly, not
  // leave it to the CONNECT deadline.
  const { url } = await rawProxy(t, (socket) => {
    socket.end();
  });
  const agent = makeAgentFor(t, url);
  const outcome = await raceTimeout(connectOnce(t, agent), 5_000, null);
  assert.ok(outcome, 'the CONNECT settled on the FIN, not the deadline');
  assert.ok(
    outcome.e.message.includes('socket closed'),
    `the FIN is the failure, got: ${outcome.e.message}`
  );
});

test('CONNECT answer heads are capped cumulatively at 128KiB, interim heads included', async (t) => {
  const finalHead = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5\r\n\r\n';
  const interim = (total) => {
    const head = 'HTTP/1.1 100 Continue\r\nX-Pad: ';
    const tail = '\r\n\r\n';
    return head + 'x'.repeat(total - head.length - tail.length) + tail;
  };
  // Interim heads plus the final head under the cumulative
  // cap: accepted, and the socket is still discarded after the
  // non-2xx final head.
  const under = interim(45_000) + interim(45_000) + finalHead;
  assert.ok((await runConnectScenario(t, under)).e.message.includes('proxy CONNECT failed: 502'));

  // Interim plus final head at exactly the 128KiB cap
  // (src/agent.js): accepted, judged by the final status.
  const exact = interim(128 * 1_024 - finalHead.length) + finalHead;
  assert.equal(exact.length, 128 * 1_024);
  assert.ok((await runConnectScenario(t, exact)).e.message.includes('proxy CONNECT failed: 502'));

  // One byte past the cumulative cap: refused.
  const over = interim(128 * 1_024 - finalHead.length + 1) + finalHead;
  assert.ok((await runConnectScenario(t, over)).e.message.includes('proxy CONNECT response too large'));

  // Bytes past the final head are the unread error body and
  // never count toward the cap, however many arrive.
  assert.ok(
    (await runConnectScenario(t, interim(60_000) + finalHead + 'x'.repeat(100_000))).e.message.includes(
      'proxy CONNECT failed: 502'
    )
  );
});

test('a malformed CONNECT status line fails the connection and its socket is discarded', async (t) => {
  for (const response of [
    'garbage\r\n\r\n',
    'HTTP/2 502 Bad Gateway\r\n\r\n',
    'HTTP/1.1 50 Bad Gateway\r\n\r\n',
    'HTTP/1.1 5020 Bad Gateway\r\n\r\n',
    'http/1.1 502 Bad Gateway\r\n\r\n',
  ]) {
    const first = await runConnectScenario(t, response);
    assert.ok(
      first.e.message.includes('malformed response'),
      `bad status line must be malformed, got: ${first.e.message} for ${JSON.stringify(response)}`
    );
  }
  assert.ok((await runConnectScenario(t, null)).e.message.includes('socket closed'));
});

test('the tunneled handshake carries the caller TLS options', async (t) => {
  const { agent, tls } = await makeTunneledAgent(t, (socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  // Caller TLS options ride to tls.connect as they would on
  // the direct path, never silently dropped for taking the
  // proxy; an explicitly spelled servername is the SNI name.
  // The agent's own proxyConnectSignal is the one option not
  // forwarded.
  const outcome = await countedConnection(agent, {
    timeout: 10_000,
    servername: 'pinned.googlevideo.com',
    ca: 'stub-ca',
    rejectUnauthorized: false,
    session: Buffer.from('ticket'),
    proxyConnectSignal: new AbortController().signal,
  }).done;
  assert.equal(outcome.e, null);
  assert.equal(tls.options.ca, 'stub-ca');
  assert.equal(tls.options.rejectUnauthorized, false);
  assert.deepEqual(tls.options.session, Buffer.from('ticket'));
  assert.equal('proxyConnectSignal' in tls.options, false);
  assert.equal(tls.options.servername, 'pinned.googlevideo.com');
  assert.ok(tls.options.socket, 'the CONNECT socket is handed to TLS');
  // The target itself rides over too, as countedConnection
  // stated it: tls.connect judges the certificate against
  // the host (and defaults the SNI name from it) even on
  // the tunnelled socket, so dropping host/port here
  // would silently change that judgment.
  assert.equal(tls.options.host, 'www.youtube.com');
  assert.equal(tls.options.port, 443);

  // Unspelled, no servername is invented here: Node's
  // https layer states it from the host before
  // createConnection in production, and tls.connect
  // defaults it the same way. An IP-literal target
  // likewise carries none. Node's https layer hands
  // createConnection an IPv6 host unbracketed, so that
  // is the form stated here.
  const hostOutcome = await connectOnce(t, agent);
  assert.equal(hostOutcome.e, null);
  assert.equal(tls.options.servername, undefined);
  // Unspelled, certificate verification stays at Node's
  // default: the proxy path adds no weakening of its own.
  assert.equal(tls.options.rejectUnauthorized, undefined);
  assert.equal(tls.options.ca, undefined);
  const ipOutcome = await connectOnce(t, agent, '2606:4700:4700::1111');
  assert.equal(ipOutcome.e, null);
  assert.equal(tls.options.servername, undefined, 'no SNI name for an IP literal');
});

test('an unbracketed IPv6 target is bracketed in the CONNECT authority', async (t) => {
  // Node's https layer hands createConnection an IPv6 host
  // unbracketed; the CONNECT authority (and the Host header
  // carrying the same target) must bracket it, or the port
  // cannot be told from the address. The proxy refuses, so
  // only the issued CONNECT is judged here.
  let seen = null;
  const { url } = await refusingProxy(t, (req, socket) => {
    seen = { url: req.url, host: req.headers.host, auth: req.headers['proxy-authorization'] };
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  const agent = makeAgentFor(t, url);
  const outcome = await connectOnce(t, agent, '2606:4700:4700::1111');
  assert.ok(outcome.e.message.includes('proxy CONNECT failed: 502'));
  assert.equal(seen.url, '[2606:4700:4700::1111]:443');
  assert.equal(seen.host, '[2606:4700:4700::1111]:443');
  assert.equal(seen.auth, undefined, 'no username spelled, no Proxy-Authorization sent');
});

test('tunnel bytes arriving in the same chunk as the CONNECT 200 head are kept', async (t) => {
  // The proxy answers the head and the first tunnel bytes in
  // one write, so one chunk carries both: the bytes past the
  // head are already tunnel data and must still be readable
  // from the socket handed to TLS, not discarded with the head.
  const { agent, tls } = await makeTunneledAgent(
    t,
    (socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\nTUNNEL-SENTINEL');
    },
    { raw: true }
  );
  const outcome = await connectOnce(t, agent);
  assert.equal(outcome.e, null);
  const tunnelSocket = tls.options.socket;
  assert.ok(tunnelSocket, 'the CONNECT socket is handed to TLS');
  t.after(() => tunnelSocket.destroy());
  let received = '';
  tunnelSocket.on('data', (chunk) => {
    received += chunk.toString('latin1');
  });
  tunnelSocket.resume();
  await waitFor(
    () => received.includes('TUNNEL-SENTINEL'),
    'the same-chunk tunnel bytes to be readable',
    5_000
  );
});
