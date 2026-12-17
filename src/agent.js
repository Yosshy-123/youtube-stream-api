'use strict';
// One keep-alive HTTPS agent for the YouTube-bound traffic (player
// fetches and the homepage session fetch), optionally tunnelled
// through HTTPS_PROXY (CONNECT). The PO token provider does not use
// it. Warm sockets are where most of the latency win comes from, so
// the agent is shared and long-lived.

const https = require('https');
const net = require('net');
const tls = require('tls');
const { abortError } = require('./errors');
const { isWellFormedHostname, bareHost } = require('./hostname');

// CONNECT + TLS handshake together get one hard deadline: a proxy
// that accepts TCP then stalls must not hold a concurrency slot
// indefinitely. A shorter request timeout caps it instead, and a
// disconnect abort tears a pending CONNECT down at once — pending
// connections are not yet agent sockets, so otherwise they would
// accumulate outside the agent's socket limit.
const PROXY_CONNECT_TIMEOUT_MS = 10_000;
// A non-2xx CONNECT answer carries a small error body. It is read
// to its end (at most this many bytes) so the proxy socket can be
// reused for the next CONNECT instead of paying a fresh TCP
// handshake per failure. Reuse is the exception-checked path, not
// the default: the body must end exactly where its framing says
// (no trailing bytes), the answer must allow keep-alive, and the
// pool must accept the socket — a close-delimited body, an
// over-cap or malformed body, or extra bytes all destroy it.
const MAX_CONNECT_ERROR_BODY_BYTES = 65_536;
const MAX_CONNECT_HEADER_BYTES = 65_536;
// On top of the per-head and per-body caps, the whole CONNECT
// answer is capped cumulatively: interim heads, the final head,
// chunk-size lines with their extensions, the body and the
// trailers all count toward one total, so no combination of
// individually-in-cap parts makes the parser chew through an
// unbounded answer before the deadline.
const MAX_CONNECT_RESPONSE_BYTES = 131_072; // 128KiB
const MAX_IDLE_PROXY_SOCKETS = 16;
const IDLE_PROXY_SOCKET_MS = 30_000;

// Validate and normalize an HTTPS_PROXY value. Only http:// proxies
// are supported (the CONNECT itself is plaintext HTTP), and the port
// must be written out explicitly — a proxy on the default port is
// spelled ":80", which the URL parser then strips back off
// (url.port === ''), so the explicit port is recovered from the raw
// authority instead of trusting url.port.
function parseProxyUrl(raw) {
  const invalid = () =>
    new Error('HTTPS_PROXY must be an http:// URL with an explicit port, e.g. http://127.0.0.1:8080');
  if (typeof raw !== 'string') throw invalid();
  const text = raw.trim();
  // The raw text is checked, not only the parsed URL: the parser
  // silently strips control characters, and an empty query or hash
  // (".../?", ".../#") parses to empty search/hash fields, so both
  // spellings would otherwise pass validation here.
  if (/[\x00-\x1f\x7f]/.test(text) || text.includes('?') || text.includes('#')) {
    throw invalid();
  }
  // The scheme must be spelled with its slashes: the parser
  // accepts "http:host:port" and "http:/host:port" as the same
  // URL, but the documented form is http:// and a missing slash
  // is a spelling error, not a variant to honour.
  if (!/^http:\/\//i.test(text)) throw invalid();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw invalid();
  }
  if (url.protocol !== 'http:' || !isWellFormedHostname(url.hostname, { allowUnderscore: true })) throw invalid();
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) throw invalid();
  // The raw path, not only the parsed one: the parser normalizes
  // dot segments away ("/../", "/./", "/%2e%2e/" all parse to
  // pathname "/"), so a path spelled with them would pass the
  // check above while naming something other than the bare proxy
  // authority. Only an empty raw path or a single "/" is the
  // proxy itself; every other spelling is a startup error.
  const afterScheme = text.slice(text.indexOf('://') + 3);
  // A backslash counts as a path delimiter here too: the parser
  // treats it as one for http URLs, so "\../" must not slip past
  // as an empty path.
  const rawPathAt = afterScheme.search(/[/\\]/);
  const rawPath = rawPathAt === -1 ? '' : afterScheme.slice(rawPathAt);
  if (rawPath !== '' && rawPath !== '/') throw invalid();

  const authority = afterScheme.split(/[/?#]/, 1)[0];
  // Credentials need a username: ":pass@" (and a bare "@") is a
  // malformed authority, not an anonymous proxy with a password.
  const userinfo = authority.includes('@')
    ? authority.slice(0, authority.lastIndexOf('@'))
    : null;
  if (userinfo !== null && (userinfo === '' || userinfo.startsWith(':'))) throw invalid();
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  let portText = null;
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']');
    if (end !== -1 && hostPort[end + 1] === ':') portText = hostPort.slice(end + 2);
  } else {
    const i = hostPort.lastIndexOf(':');
    if (i !== -1) portText = hostPort.slice(i + 1);
  }
  if (!portText || !/^\d+$/.test(portText)) throw invalid();
  const port = Number(portText);
  if (port < 1 || port > 65_535) throw invalid();

  let username;
  let password;
  try {
    username = decodeURIComponent(url.username);
    // A username without a password has url.password === ''; the
    // empty string is what goes into the credentials, never the
    // text "undefined".
    password = url.password ? decodeURIComponent(url.password) : '';
  } catch {
    throw invalid();
  }
  // The decoded username goes into the Basic credentials as
  // "username:password": a colon inside it (only reachable
  // percent-encoded, e.g. "a%3Ab") would silently split the
  // credentials at the wrong place, and a control character has no
  // business in a credential at all. Both are startup errors.
  if (/[:\x00-\x1f\x7f]/.test(username)) throw invalid();
  const hostname = bareHost(url.hostname);
  return { hostname, port, username, password };
}

// The disconnect signal for a pending CONNECT (mechanism:
// player.js). A direct createConnection caller may pass either name.
const connectSignalOf = (options) =>
  options.proxyConnectSignal instanceof AbortSignal
    ? options.proxyConnectSignal
    : options.signal instanceof AbortSignal
      ? options.signal
      : null;

// The one rule for every agent callback in this file: its
// exception never propagates. The callback is the agent's own
// plumbing; letting it escape into a socket event handler,
// abort listener or timer would crash the process over one
// connection.
const answerSafely = (cb, err, sock) => {
  try {
    cb(err, sock);
  } catch {
    if (sock) sock.destroy();
  }
};

const connectDeadlineMs = (options) =>
  typeof options.timeout === 'number' && options.timeout > 0
    ? Math.min(PROXY_CONNECT_TIMEOUT_MS, options.timeout)
    : PROXY_CONNECT_TIMEOUT_MS;

// Idle proxy sockets whose CONNECT failed with a small, fully-read
// error body, ready for the next CONNECT. Sockets are paused and
// unref'd while idle; one that errors, closes, or becomes readable
// (extra bytes, or the proxy half-closing — nothing may speak on
// the socket between CONNECTs) is dropped and destroyed rather
// than handed out or parsed as the next CONNECT's answer, and a
// socket holding buffered bytes is never handed out. Every pool
// listener is removed when the socket leaves, whichever way it
// leaves: setTimeout's callback is a 'timeout' listener, and
// leaving it would stack one stale closure per reuse cycle.
function createProxySocketPool() {
  const idle = [];
  const detachPool = (socket) => {
    if (!socket._poolDrop) return;
    socket.removeListener('error', socket._poolDrop);
    socket.removeListener('close', socket._poolDrop);
    socket.removeListener('timeout', socket._poolDrop);
    socket.removeListener('readable', socket._poolDrop);
    delete socket._poolDrop;
  };
  const drop = (socket) => {
    const i = idle.indexOf(socket);
    if (i !== -1) idle.splice(i, 1);
    detachPool(socket);
  };
  return {
    acquire() {
      while (idle.length) {
        const socket = idle.pop();
        detachPool(socket);
        socket.setTimeout(0);
        if (!socket.destroyed && socket.writable && socket.readableLength === 0) {
          socket.ref();
          return socket;
        }
        socket.destroy();
      }
      return null;
    },
    release(socket) {
      if (
        socket.destroyed ||
        !socket.writable ||
        socket.readableLength > 0 ||
        idle.length >= MAX_IDLE_PROXY_SOCKETS
      ) {
        socket.destroy();
        return;
      }
      socket.pause();
      socket._poolDrop = () => {
        drop(socket);
        socket.destroy();
      };
      socket.once('error', socket._poolDrop);
      socket.once('close', socket._poolDrop);
      socket.on('readable', socket._poolDrop);
      socket.setTimeout(IDLE_PROXY_SOCKET_MS, socket._poolDrop);
      socket.unref();
      idle.push(socket);
    },
    destroyAll() {
      for (const socket of idle.splice(0)) {
        detachPool(socket);
        socket.destroy();
      }
    },
  };
}

// Parse one CONNECT response head (the bytes before the blank
// line). Returns { statusCode, httpVersion, headers } with
// lower-cased header names (duplicates joined). Only the four
// headers the tunnel logic reads are kept: transfer-encoding,
// content-length, connection and proxy-connection.
function parseConnectHead(buffer) {
  const lines = buffer.toString('latin1').split('\r\n');
  const status = lines[0].match(/^HTTP\/(1\.[01]) (\d{3})(?:\s|$)/);
  if (!status) throw new Error('proxy CONNECT failed: malformed response');
  // Only the headers the tunnel logic reads are kept: joining
  // duplicates of every header a proxy cares to send would let a
  // head full of repeated lines cost quadratic copying.
  const headers = {};
  for (const line of lines.slice(1)) {
    // A header line is exactly "name: value": a line with no
    // colon, whitespace before the colon (including a folded
    // continuation line), or a name that is not a token is a
    // malformed head, not a line to skip or trim into shape --
    // the framing headers below decide socket reuse, so they
    // are only trusted in their exact spelling.
    const colon = line.indexOf(':');
    const rawName = colon === -1 ? '' : line.slice(0, colon);
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(rawName)) {
      throw new Error('proxy CONNECT failed: malformed response');
    }
    const name = rawName.toLowerCase();
    if (
      name !== 'transfer-encoding' &&
      name !== 'content-length' &&
      name !== 'connection' &&
      name !== 'proxy-connection'
    ) {
      continue;
    }
    const value = line.slice(colon + 1).trim();
    // Collected, then joined once below: joining on every line
    // copies the accumulated value per duplicate, which a head
    // full of repeated kept headers turns quadratic.
    (headers[name] ??= []).push(value);
  }
  for (const name of Object.keys(headers)) headers[name] = headers[name].join(', ');
  return { httpVersion: status[1], statusCode: Number(status[2]), headers };
}

// TLS options a caller (request or agent options) may carry that
// the tunnelled handshake must honour exactly as a direct
// connection would: a proxy must not silently drop a pinned CA, a
// client certificate, a checkServerIdentity, or a
// rejectUnauthorized the caller set. Forwarding is by this
// allowlist of known client-side names (plus host/servername,
// handled in tlsOptionsOf): anything else in the options — agent
// plumbing, server-only options such as ticketKeys, dialling
// options for a socket that already exists — is not forwarded.
const TLS_OPTION_NAMES = [
  'ca', 'cert', 'key', 'pfx', 'passphrase', 'rejectUnauthorized',
  'ALPNProtocols', 'minVersion', 'maxVersion', 'ciphers',
  'honorCipherOrder', 'secureProtocol', 'secureOptions', 'session',
  'crl', 'dhparam', 'ecdhCurve', 'sigalgs', 'clientCertEngine',
  'secureContext', 'requestOCSP', 'checkServerIdentity',
  'pskCallback', 'minDHSize', 'enableTrace',
  'allowPartialTrustChain', 'certificateCompression',
  'privateKeyEngine', 'privateKeyIdentifier', 'highWaterMark',
  'handshakeTimeout', 'maxSendFragment',
];
const tlsOptionsOf = (options) => {
  const out = {};
  for (const name of TLS_OPTION_NAMES) {
    if (options[name] !== undefined) out[name] = options[name];
  }
  // The host rides along for certificate identity checking
  // (with a socket supplied, tls.connect ignores it for dialling):
  // an IP-literal target has no SNI name, and its identity check
  // still needs the address the caller named.
  out.host = bareHost(options.host);
  // An explicitly spelled servername is the caller's, empty
  // string included (SNI off, as a direct connection would
  // honour it). Unspelled, it defaults to the host — except an
  // IP literal, which never names an SNI host.
  if (options.servername !== undefined) {
    out.servername = options.servername;
  } else if (!net.isIP(bareHost(options.host))) {
    out.servername = options.host;
  }
  return out;
};

// The CONNECT target is spelled into the request line and the Host
// header, so this is an injection guard, not a hostname-validity
// check: it refuses whitespace, controls and header/path
// delimiters, but deliberately passes names hostname.js would
// reject (underscores, single labels, hyphen-led labels, an IPv6
// spelling that is only hex groups and colons). Whether the name
// resolves is the proxy's judgement; the port must be a real TCP
// port.
const isValidConnectTarget = (host, port) => {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
  if (typeof host !== 'string' || host === '' || host.length > 253) return false;
  const bare = bareHost(host);
  if (bare.includes(':')) {
    // IPv6 literal: hex groups and colons (an embedded IPv4 tail
    // carries dots); zone ids are not a CONNECT target.
    return /^[0-9A-Fa-f:.]+$/.test(bare) && bare.includes(':');
  }
  return /^[A-Za-z0-9._-]+$/.test(bare) && !bare.startsWith('.') && !bare.endsWith('.');
};

function connectViaProxy(proxy, pool, options, cb, deadlineMs = connectDeadlineMs(options)) {
  const targetPort = options.port === undefined ? 443 : Number(options.port);
  if (!isValidConnectTarget(options.host, targetPort)) {
    // Answered through the callback, never thrown into the
    // agent's plumbing, and no socket is opened for it.
    answerSafely(cb, new Error('proxy CONNECT failed: invalid target'));
    return () => {};
  }
  const targetHost =
    options.host.includes(':') && !options.host.startsWith('[')
      ? `[${options.host}]`
      : options.host;
  const target = `${targetHost}:${targetPort}`;
  const signal = connectSignalOf(options);

  let socket = null;
  let tlsSocket = null;
  let settled = false;
  let retried = false;

  // The agent's callback fires exactly once: whichever of CONNECT
  // failure, TLS failure, timeout, abort or success happens first
  // wins, and a late error on an already-handed-over socket is the
  // socket's own business, not a second callback. Only a failure
  // the parser marked reusable (see the error-body cap) hands its
  // socket back to the pool instead of destroying it.
  const done = (err, sock, reusable = false) => {
    if (settled) {
      if (sock) sock.destroy();
      return;
    }
    settled = true;
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    if (err) {
      if (tlsSocket) tlsSocket.destroy();
      if (socket) {
        detach();
        if (reusable) pool.release(socket);
        else socket.destroy();
      }
      answerSafely(cb, err);
    } else {
      answerSafely(cb, null, sock);
    }
  };
  // A failure inside the TLS handshake — as opposed to the CONNECT
  // stage, which says nothing about the session — is marked so the
  // agent can drop a session ticket the peer may have rejected
  // instead of offering it forever. A disconnect abort carries no
  // such mark even mid-handshake: it says nothing about the
  // session, so the offered ticket stays cached. (The deadline
  // below does mark, when the handshake is what timed out.)
  const onTlsError = (err) => {
    try {
      err.tlsHandshakeFailed = true;
    } catch {
      // A frozen error object still fails the connection.
    }
    done(err);
  };
  const onAbort = () => done(abortError());
  const timer = setTimeout(() => {
    const err = new Error('proxy CONNECT timeout');
    if (tlsSocket) err.tlsHandshakeFailed = true;
    done(err);
  }, deadlineMs);
  timer.unref();

  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  let head = null; // parsed response head, once complete
  let reused = false;
  let sawBytes = false;
  // Incremental response-parser state. Received chunks are kept in
  // an array and each byte is counted once, however finely the
  // proxy dribbles the answer out: re-concatenating and re-scanning
  // the whole buffer per chunk would make a fragmented response
  // cost quadratic time. Only the remembered tail overlap
  // (headTail/lineTail: the last bytes that could still begin a
  // delimiter the next chunk completes) is searched again with
  // each new chunk; the chunked state (size/data/trailer, bytes
  // still to skip) likewise resumes where the previous chunk
  // stopped.
  let phase = 'head'; // 'head' | 'body'
  let headChunks = [];
  let headBytes = 0;
  let headTail = Buffer.alloc(0);
  let kind = null; // error-body kind: 'length' | 'chunked' | 'close'
  let bodyRemaining = 0; // 'length': body bytes still to arrive
  let closeBodyBytes = 0; // 'close': body bytes seen so far
  let chunkState = 'size'; // chunked: 'size' | 'data' | 'trailer'
  let lineChunks = [];
  let lineBytes = 0;
  let lineTail = Buffer.alloc(0);
  let chunkDataRemaining = 0; // chunk data plus its trailing CRLF
  let chunkBodyBytes = 0; // sum of stated chunk sizes, for the cap
  let chunkConsumed = 0; // all chunked-body bytes, for the trailer cap
  let responseBytes = 0; // every CONNECT-answer byte consumed, for the cumulative cap
  // Count answer bytes as the parser consumes them — heads
  // (interim ones included), body and chunk framing alike. Bytes
  // past the answer (tunnel data after a 2xx head, junk after an
  // error body) are never fed to the parser, so they never count.
  const countResponseBytes = (n) => {
    responseBytes += n;
    if (responseBytes > MAX_CONNECT_RESPONSE_BYTES) {
      throw new Error('proxy CONNECT response too large');
    }
  };
  const resetParser = () => {
    head = null;
    phase = 'head';
    headChunks = [];
    headBytes = 0;
    headTail = Buffer.alloc(0);
    kind = null;
    bodyRemaining = 0;
    closeBodyBytes = 0;
    chunkState = 'size';
    lineChunks = [];
    lineBytes = 0;
    lineTail = Buffer.alloc(0);
    chunkDataRemaining = 0;
    chunkBodyBytes = 0;
    chunkConsumed = 0;
    responseBytes = 0;
  };

  const detach = () => {
    if (!socket) return;
    socket.removeListener('data', onData);
    socket.removeListener('error', onSocketError);
    socket.removeListener('close', onSocketClose);
    socket.removeListener('end', onSocketEnd);
  };

  // A reused idle socket can turn out to have been closed by the
  // proxy while it sat in the pool. If it dies before a single
  // response byte, the CONNECT was never answered: retry once on a
  // fresh socket inside the same deadline. Any byte at all means
  // the proxy did answer, and the failure is real.
  const retryOrFail = (err) => {
    if (reused && !retried && !sawBytes && !settled) {
      retried = true;
      detach();
      if (socket) socket.destroy();
      socket = null;
      start(false);
      return;
    }
    done(err);
  };
  const onSocketError = (err) => retryOrFail(err);
  const onSocketClose = () =>
    retryOrFail(new Error('proxy CONNECT failed: socket closed'));
  const onSocketEnd = () => {
    // The proxy half-closed. A body delimited by the close is
    // complete now (and the socket is not reusable); anything else
    // is a truncated answer.
    if (phase === 'body' && kind === 'close') {
      if (closeBodyBytes > MAX_CONNECT_ERROR_BODY_BYTES) {
        done(new Error('proxy CONNECT error body too large'));
      } else {
        done(new Error(`proxy CONNECT failed: ${head.statusCode}`));
      }
      return;
    }
    retryOrFail(new Error('proxy CONNECT failed: socket closed'));
  };

  // A comma-separated header value as its lower-cased tokens.
  const headerTokens = (value) =>
    (value || '').toLowerCase().split(',').map((t) => t.trim());
  const bodyKind = (parsed) => {
    const encoding = headerTokens(parsed.headers['transfer-encoding']);
    if (encoding[encoding.length - 1] === 'chunked') return 'chunked';
    // A Transfer-Encoding that does not end in chunked delimits
    // the body by the close; a Content-Length beside it is
    // ignored, not a length to trust for socket reuse.
    if (parsed.headers['transfer-encoding'] !== undefined) return 'close';
    if (parsed.headers['content-length'] !== undefined) return 'length';
    return 'close';
  };

  const reusableAfter = (parsed) => {
    const connection = headerTokens(parsed.headers.connection);
    const proxyConnection = headerTokens(parsed.headers['proxy-connection']);
    // Either header saying close ends reuse; keep-alive in either
    // is enough for an HTTP/1.0 answer.
    if (connection.includes('close') || proxyConnection.includes('close')) return false;
    if (
      parsed.httpVersion === '1.0' &&
      !connection.includes('keep-alive') &&
      !proxyConnection.includes('keep-alive')
    ) {
      return false;
    }
    return true;
  };

  const EMPTY = Buffer.alloc(0);

  // Consume response-head bytes. Returns the bytes past the head
  // (tunnel data, an error body, or the next head after an interim
  // response), or EMPTY when everything was consumed or the
  // connection settled.
  const consumeHead = (buf) => {
    const search = headTail.length ? Buffer.concat([headTail, buf]) : buf;
    const idx = search.indexOf('\r\n\r\n');
    if (idx === -1) {
      countResponseBytes(buf.length);
      headChunks.push(buf);
      headBytes += buf.length;
      if (headBytes > MAX_CONNECT_HEADER_BYTES) {
        throw new Error('proxy CONNECT response too large');
      }
      // Only the last three bytes can still begin a delimiter that
      // the next chunk completes; remember them (copied, so a
      // large chunk is not retained by the view). Earlier bytes
      // are not searched again.
      headTail = Buffer.from(search.subarray(Math.max(0, search.length - 3)));
      return EMPTY;
    }
    const headEnd = headBytes - headTail.length + idx; // delimiter start
    // Only the part of this chunk that completes the head counts
    // now; the rest counts when the parser consumes it (or never,
    // when it is tunnel data past a 2xx head).
    countResponseBytes(idx + 4 - headTail.length);
    if (headEnd > MAX_CONNECT_HEADER_BYTES) {
      throw new Error('proxy CONNECT response too large');
    }
    const total = headChunks.length ? Buffer.concat([...headChunks, buf]) : buf;
    const parsed = parseConnectHead(total.subarray(0, headEnd));
    const rest = total.subarray(headEnd + 4);
    headChunks = [];
    headBytes = 0;
    headTail = Buffer.alloc(0);
    if (parsed.statusCode === 101) {
      // Switching Protocols is neither an interim answer nor a
      // CONNECT tunnel: fail now instead of reading a close-
      // delimited body until the deadline.
      throw new Error('proxy CONNECT failed: malformed response');
    }
    if (parsed.statusCode >= 100 && parsed.statusCode < 200) {
      // An interim response: discard it and parse the final one.
      return rest;
    }
    head = parsed;
    if (head.statusCode >= 200 && head.statusCode < 300) {
      // Any 2xx establishes the tunnel; bytes past the head are
      // already tunnel data for the TLS handshake.
      detach();
      socket.pause();
      if (rest.length) socket.unshift(rest);
      tlsSocket = tls.connect({ socket, ...tlsOptionsOf(options) });
      tlsSocket.once('secureConnect', () => {
        tlsSocket.removeListener('error', onTlsError);
        done(null, tlsSocket);
      });
      tlsSocket.once('error', onTlsError);
      return EMPTY;
    }
    // Non-2xx: read the error body to its end, capped; whether the
    // socket may then be reused is decided per framing below (see
    // the error-body cap).
    // A 304 carries no body by definition, whatever its
    // headers claim.
    if (head.statusCode === 304) {
      const reusable = rest.length === 0 && reusableAfter(head);
      done(new Error(`proxy CONNECT failed: ${head.statusCode}`), null, reusable);
      return EMPTY;
    }
    kind = bodyKind(head);
    phase = 'body';
    if (kind === 'length') {
      const lengths = head.headers['content-length'].split(',').map((v) => v.trim());
      if (!lengths.every((v) => /^\d+$/.test(v) && v === lengths[0])) {
        done(new Error('proxy CONNECT failed: malformed response'));
        return EMPTY;
      }
      bodyRemaining = Number(lengths[0]);
      if (bodyRemaining > MAX_CONNECT_ERROR_BODY_BYTES) {
        done(new Error('proxy CONNECT error body too large'));
        return EMPTY;
      }
      if (bodyRemaining === 0) {
        done(
          new Error(`proxy CONNECT failed: ${head.statusCode}`),
          null,
          rest.length === 0 && reusableAfter(head)
        );
        return EMPTY;
      }
    }
    return rest;
  };

  // Consume error-body bytes, resuming the chunked state machine
  // where the previous chunk stopped. Body bytes are counted or
  // skipped, never accumulated (only a chunk-size or trailer line
  // is buffered, and only until its CRLF arrives).
  const consumeBody = (buf) => {
    if (kind === 'length') {
      countResponseBytes(Math.min(buf.length, bodyRemaining));
      if (buf.length < bodyRemaining) {
        bodyRemaining -= buf.length;
        return EMPTY;
      }
      const reusable = buf.length === bodyRemaining && reusableAfter(head);
      done(new Error(`proxy CONNECT failed: ${head.statusCode}`), null, reusable);
      return EMPTY;
    }
    if (kind === 'close') {
      // Complete only when the proxy closes (onSocketEnd); past
      // the cap, stop reading at once.
      countResponseBytes(buf.length);
      closeBodyBytes += buf.length;
      if (closeBodyBytes > MAX_CONNECT_ERROR_BODY_BYTES) {
        done(new Error('proxy CONNECT error body too large'));
      }
      return EMPTY;
    }
    // Chunked.
    while (buf.length && !settled) {
      if (chunkState === 'data') {
        const take = Math.min(buf.length, chunkDataRemaining);
        // The last two bytes counted in chunkDataRemaining are
        // the chunk's trailing CRLF, verified as they arrive (a
        // fragment boundary can split them): a chunk not ending
        // in CRLF is malformed framing, and its socket is
        // destroyed rather than reused on a guess about where
        // the body ended.
        if (chunkDataRemaining - take < 2) {
          const crAt = chunkDataRemaining - 2;
          const lfAt = chunkDataRemaining - 1;
          if (
            (crAt >= 0 && crAt < take && buf[crAt] !== 0x0d) ||
            (lfAt < take && buf[lfAt] !== 0x0a)
          ) {
            throw new Error('proxy CONNECT failed: malformed response');
          }
        }
        countResponseBytes(take);
        chunkDataRemaining -= take;
        chunkConsumed += take;
        buf = buf.subarray(take);
        if (chunkDataRemaining === 0) chunkState = 'size';
        continue;
      }
      // A size or trailer line: search the new bytes plus the
      // remembered trailing CR that this chunk may complete.
      const search = lineTail.length ? Buffer.concat([lineTail, buf]) : buf;
      const idx = search.indexOf('\r\n');
      if (idx === -1) {
        countResponseBytes(buf.length);
        lineChunks.push(buf);
        lineBytes += buf.length;
        chunkConsumed += buf.length;
        if (lineBytes > MAX_CONNECT_ERROR_BODY_BYTES) {
          throw new Error('proxy CONNECT error body too large');
        }
        lineTail = Buffer.from(search.subarray(search.length - 1));
        return EMPTY;
      }
      const consumedFromBuf = idx + 2 - lineTail.length;
      const lineTotal = lineBytes + consumedFromBuf; // line plus its CRLF
      countResponseBytes(consumedFromBuf);
      chunkConsumed += consumedFromBuf;
      const line = (
        lineChunks.length
          ? Buffer.concat([...lineChunks, buf.subarray(0, consumedFromBuf)])
          : buf.subarray(0, consumedFromBuf)
      ).subarray(0, lineTotal - 2);
      buf = buf.subarray(consumedFromBuf);
      lineChunks = [];
      lineBytes = 0;
      lineTail = Buffer.alloc(0);
      if (chunkState === 'size') {
        const sizeText = line.toString('latin1').split(';', 1)[0].trim();
        if (!/^[0-9a-fA-F]+$/.test(sizeText)) {
          throw new Error('proxy CONNECT failed: malformed response');
        }
        const size = parseInt(sizeText, 16);
        chunkBodyBytes += size;
        if (chunkBodyBytes > MAX_CONNECT_ERROR_BODY_BYTES) {
          throw new Error('proxy CONNECT error body too large');
        }
        if (size === 0) {
          chunkState = 'trailer';
        } else {
          chunkDataRemaining = size + 2; // chunk data plus its trailing CRLF
          chunkState = 'data';
        }
      } else {
        // Trailers end at the first empty line.
        if (line.length === 0) {
          const reusable = buf.length === 0 && reusableAfter(head);
          done(new Error(`proxy CONNECT failed: ${head.statusCode}`), null, reusable);
          return EMPTY;
        }
        if (chunkConsumed > MAX_CONNECT_ERROR_BODY_BYTES) {
          throw new Error('proxy CONNECT error body too large');
        }
      }
    }
    return EMPTY;
  };

  const onData = (chunk) => {
    sawBytes = true;
    try {
      let buf = chunk;
      while (buf.length && !settled) {
        buf = phase === 'head' ? consumeHead(buf) : consumeBody(buf);
      }
    } catch (e) {
      done(e);
    }
  };

  function start(allowReuse) {
    // Re-check the abort signal at the moment of starting,
    // not only when the connection was queued: the signal can
    // have fired while this entry waited for a pending slot
    // (its queue listener is removed before selection) or
    // while a reused socket's retry was being decided, and a
    // CONNECT must never be sent for a request already gone.
    if (signal?.aborted) {
      done(abortError());
      return;
    }
    resetParser();
    sawBytes = false;
    socket = allowReuse ? pool.acquire() : null;
    reused = socket !== null;
    if (!socket) {
      socket = net.connect({ host: proxy.hostname, port: proxy.port });
      // The CONNECT request, the TLS handshake and the player
      // request are small writes on a latency path: Nagle batching
      // would hold each behind the previous segment's
      // acknowledgement. A caller that spelled noDelay: false
      // keeps Nagle on a fresh socket, as a direct connection
      // would honour it. A pooled socket is not reconfigured: it
      // keeps the setting it was created with, whatever this
      // request spelled.
      if (options.noDelay !== false) socket.setNoDelay(true);
    }
    socket.on('data', onData);
    socket.on('error', onSocketError);
    socket.on('close', onSocketClose);
    socket.on('end', onSocketEnd);
    const lines = [
      `CONNECT ${target} HTTP/1.1`,
      `Host: ${target}`,
      'Connection: keep-alive',
    ];
    if (proxy.username || proxy.password) {
      const auth = `${proxy.username}:${proxy.password}`;
      lines.push(`Proxy-Authorization: Basic ${Buffer.from(auth).toString('base64')}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    socket.resume();
  }

  start(true);
  // Cancellation for agent.destroy(): a pending CONNECT (or TLS
  // handshake) is torn down and answered with an error at once,
  // instead of completing into an agent that no longer exists.
  return () => done(new Error('proxy CONNECT failed: agent destroyed'));
}

function createAgent(proxyUrl) {
  // lifo scheduling: always reuse the warmest (most recently used) socket.
  const agent = new https.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30_000, scheduling: 'lifo', timeout: 30_000 });
  if (!proxyUrl) return agent;
  const proxy = parseProxyUrl(proxyUrl);
  const pool = createProxySocketPool();
  // TLS session resumption, which replacing createConnection would
  // otherwise bypass: Node's agent caches the session per agent key
  // and offers it on reconnect instead of a full handshake. The
  // tunnelled path keeps the same cache, capped like the pool.
  const tlsSessions = new Map(); // agent key -> session buffer
  const TLS_SESSION_CACHE_MAX = 16;
  const destroyAgent = agent.destroy.bind(agent);
  // Release everything a queued entry retains and hand back its
  // callback for the error answer.
  const releaseEntry = (entry) => {
    const answer = entry.cb;
    entry.cb = null;
    entry.options = null;
    entry.signal = null;
    entry.onAbort = null;
    return answer;
  };
  let destroyed = false;
  agent.destroy = () => {
    if (destroyed) return;
    destroyed = true;
    tlsSessions.clear();
    pool.destroyAll();
    // Queued connections are answered with an error and their
    // timers/listeners released; pending CONNECTs are cancelled
    // through the handle connectViaProxy returned. Neither may
    // start or complete a connection into a destroyed agent.
    for (const entry of [...startedEntries]) entry.cancel?.();
    for (let i = queueHead; i < queue.length; i++) {
      const entry = queue[i];
      if (!entry || entry.dropped || entry.started) continue;
      entry.dropped = true;
      clearTimeout(entry.timer);
      if (entry.signal) entry.signal.removeEventListener('abort', entry.onAbort);
      answerSafely(releaseEntry(entry), new Error('proxy CONNECT failed: agent destroyed'));
    }
    queue.length = 0;
    queueHead = 0;
    husks = 0;
    destroyAgent();
  };

  // Pending CONNECTs are not agent sockets yet, so maxSockets does
  // not bound them. Bound the pending count at the same limit and
  // queue the rest; a queued connection still honours its abort
  // signal and deadline (queue wait counts toward it), so it never
  // starts a CONNECT for a request that is already gone.
  let pending = 0;
  const queue = []; // entries waiting for a pending slot, oldest first; consumed via queueHead
  let queueHead = 0;
  // Dropped entries still in the queue (see dropQueued): pump()
  // skips them, but abort churn during a stall would retain one
  // husk per aborted request until a slot frees. When husks
  // dominate they are compacted out in place, live entries keeping
  // their order; the threshold keeps the scan amortized.
  let husks = 0;
  const compactQueue = () => {
    if (husks <= 1024 || husks * 2 < queue.length - queueHead) return;
    let write = 0;
    for (let read = queueHead; read < queue.length; read++) {
      const entry = queue[read];
      if (entry && !entry.dropped) queue[write++] = entry;
    }
    queue.length = write;
    queueHead = 0;
    husks = 0;
  };
  // Entries whose CONNECT is in flight. pump() consumes their
  // queue slots, so destroy() finds them here, not in the queue.
  const startedEntries = new Set();

  const pumpQueue = () => {
    while (pending < agent.maxSockets && queueHead < queue.length) {
      const entry = queue[queueHead];
      queue[queueHead++] = null; // release the consumed slot at once
      if (queueHead > 1024 && queueHead * 2 >= queue.length) {
        queue.splice(0, queueHead);
        queueHead = 0;
      }
      if (entry.dropped) {
        husks--;
        continue; // aborted/timed out while queued; already answered
      }
      clearTimeout(entry.timer);
      if (entry.signal) entry.signal.removeEventListener('abort', entry.onAbort);
      if (entry.signal?.aborted) {
        // Aborted while queued, after its queue listener was
        // removed above: answer the abort without starting a
        // CONNECT (connectViaProxy re-checks at start too).
        answerSafely(releaseEntry(entry), abortError());
        continue;
      }
      const remainingMs = entry.deadlineAt - performance.now();
      if (remainingMs <= 0) {
        // The deadline passed while queued (its timer and this
        // selection raced): answer the timeout without starting
        // a CONNECT the deadline would only tear down after one
        // request had already been sent.
        answerSafely(releaseEntry(entry), new Error('proxy CONNECT timeout'));
        continue;
      }
      entry.started = true;
      startedEntries.add(entry);
      pending++;
      // Node's agent key distinguishes the TLS options a session
      // was negotiated under. The fallback key (a direct
      // createConnection caller without one) is only
      // host:port:servername, so it does not tell such options
      // apart.
      const sessionKey =
        entry.options._agentKey ||
        `${entry.options.host}:${entry.options.port || 443}:${entry.options.servername || ''}`;
      const offeredSession =
        entry.options.session === undefined ? tlsSessions.get(sessionKey) : undefined;
      const connectOptions = offeredSession
        ? { ...entry.options, session: offeredSession }
        : entry.options;
      entry.cancel = connectViaProxy(proxy, pool, connectOptions, (err, sock) => {
        if (err?.tlsHandshakeFailed && offeredSession) {
          if (tlsSessions.get(sessionKey) === offeredSession) {
            tlsSessions.delete(sessionKey);
          }
        }
        if (sock && typeof sock.on === 'function' && typeof sock.once === 'function') {
          // Tickets can arrive after the handshake (TLS 1.3), and
          // more than one can arrive on one socket: keep the
          // latest, so the listener outlives the connect callback
          // and is not spent on the first ticket. It ends with the
          // socket, though: an error drops the session this socket
          // was offered (a rejected resumption must not be offered
          // forever), and error or close removes the listener, so
          // a late 'session' event cannot revive a dropped ticket
          // — nor store one into a destroyed agent's cleared cache.
          // A plain close drops nothing: the cached ticket is for
          // the next connection, after this socket is gone.
          const onSession = (session) => {
            if (destroyed) return;
            tlsSessions.delete(sessionKey);
            tlsSessions.set(sessionKey, session);
            while (tlsSessions.size > TLS_SESSION_CACHE_MAX) {
              tlsSessions.delete(tlsSessions.keys().next().value);
            }
          };
          const onSocketClose = () => sock.removeListener('session', onSession);
          const onSocketError = () => {
            onSocketClose();
            if (
              offeredSession &&
              tlsSessions.get(sessionKey) === offeredSession
            ) {
              tlsSessions.delete(sessionKey);
            }
          };
          sock.on('session', onSession);
          sock.once('error', onSocketError);
          sock.once('close', onSocketClose);
        }
        // Callback exceptions never propagate (see
        // answerSafely), and here one must also not leak the
        // pending slot and wedge every later connection.
        try {
          entry.cb(err, sock);
        } catch {
          if (sock) sock.destroy();
        } finally {
          startedEntries.delete(entry);
          pending--;
          pump();
        }
      }, remainingMs);
    }
    // Fully drained: drop the consumed prefix at once instead of
    // retaining completed entries until the compaction threshold.
    if (queueHead === queue.length && queueHead > 0) {
      queue.length = 0;
      queueHead = 0;
      husks = 0;
    }
  };
  // Re-entrancy guard: a CONNECT can settle synchronously and its
  // callback queue the next connection, whose pump() would settle
  // the next — recursion growing with synchronous callbacks. A
  // nested pump() only marks another pass wanted; the outermost
  // call loops, so the cost is constant stack.
  let pumping = false;
  let pumpAgain = false;
  const pump = () => {
    if (destroyed) return;
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = true;
    try {
      do {
        pumpAgain = false;
        pumpQueue();
      } while (pumpAgain && !destroyed);
    } finally {
      pumping = false;
    }
  };

  agent.createConnection = (options, cb) => {
    if (destroyed) {
      answerSafely(cb, new Error('proxy CONNECT failed: agent destroyed'));
      return;
    }
    const signal = connectSignalOf(options);
    if (signal?.aborted) {
      // Already aborted before anything started: answer at once.
      answerSafely(cb, abortError());
      return;
    }
    const entry = {
      options,
      cb,
      signal,
      started: false,
      dropped: false,
      cancel: null,
      deadlineAt: performance.now() + connectDeadlineMs(options),
      timer: null,
      onAbort: null,
    };
    const dropQueued = (err) => {
      if (entry.started || entry.dropped) return; // started: connectViaProxy owns it
      // Mark, don't splice (a linear scan); pump() skips dropped
      // entries and compactQueue() reclaims husk slots in bulk.
      // Everything retained is released here.
      entry.dropped = true;
      husks++;
      clearTimeout(entry.timer);
      if (signal) signal.removeEventListener('abort', entry.onAbort);
      const answer = releaseEntry(entry);
      compactQueue();
      answerSafely(answer, err);
    };
    entry.onAbort = () => dropQueued(abortError());
    entry.timer = setTimeout(
      () => dropQueued(new Error('proxy CONNECT timeout')),
      connectDeadlineMs(options)
    );
    entry.timer.unref();
    if (signal) signal.addEventListener('abort', entry.onAbort, { once: true });
    queue.push(entry);
    pump();
  };
  return agent;
}

module.exports = { createAgent, parseProxyUrl };
