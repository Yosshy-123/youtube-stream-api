'use strict';
// One keep-alive HTTPS agent for the YouTube-bound traffic (player
// fetches and the homepage session fetch), optionally tunnelled
// through HTTPS_PROXY (CONNECT). Warm sockets are where most of
// the latency win comes from, so the agent is shared and long-lived.

const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { abortError } = require('./errors');
const { isWellFormedHostname, bareHost } = require('./hostname');

// CONNECT + TLS handshake together get one hard deadline: a proxy
// that accepts TCP then stalls must not hold a concurrency slot
// indefinitely. A shorter request timeout caps it instead, and a
// disconnect abort tears a pending CONNECT down at once — pending
// connections are not yet agent sockets, so otherwise they would
// accumulate outside the agent's socket limit.
const PROXY_CONNECT_TIMEOUT_MS = 10_000;
// One CONNECT response head is capped, and every head of one
// answer (interim heads and the final head alike) counts toward
// one cumulative cap, so a proxy answering with an endless stream
// of interim heads cannot make the parser chew through an
// unbounded answer before the deadline. A non-2xx final head
// fails the connection at once: its body is never read and the
// socket is destroyed, so no body framing is parsed at all.
const MAX_CONNECT_HEADER_BYTES = 65_536;
const MAX_CONNECT_RESPONSE_BYTES = 131_072; // 128KiB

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
  const text = raw;
  // The raw text is checked, not only the parsed URL: the parser
  // silently strips control characters, and an empty query or hash
  // (".../?", ".../#") parses to empty search/hash fields, so both
  // spellings would otherwise pass validation here.
  if (/[\s\x00-\x1f\x7f]/.test(text) || text.includes('?') || text.includes('#')) {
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

// The disconnect signal for a pending CONNECT rides as
// proxyConnectSignal (mechanism: player.js); the request timeout
// caps the CONNECT deadline.
// A caller that states no finite timeout gets the full CONNECT
// deadline: Math.min with an absent timeout is NaN, and a NaN
// timer fires at once, failing every such connection instantly.
const connectDeadlineMs = (options) =>
  Number.isFinite(options.timeout)
    ? Math.min(PROXY_CONNECT_TIMEOUT_MS, options.timeout)
    : PROXY_CONNECT_TIMEOUT_MS;

// The status code of one CONNECT response head (the bytes before
// the blank line). Only the status decides the tunnel's fate — a
// 2xx starts TLS on the bytes past the head, a 1xx is discarded
// for the final answer, anything else fails — so the headers are
// not read at all.
function parseConnectStatus(buffer) {
  const lineEnd = buffer.indexOf('\r\n');
  const line = buffer.toString('latin1', 0, lineEnd === -1 ? buffer.length : lineEnd);
  const status = line.match(/^HTTP\/1\.[01] (\d{3})(?:\s|$)/);
  if (!status) throw new Error('proxy CONNECT failed: malformed response');
  return Number(status[1]);
}

// The tunnelled handshake is spelled with the socket and the
// SNI name only: an explicitly spelled servername is the
// caller's, empty string included (SNI off); unspelled, it
// defaults to the host, except an IP literal, which never
// names an SNI host. Certificate verification stays at the
// tls.connect defaults.
const servernameOf = (options) => {
  if (options.servername !== undefined) return options.servername;
  const host = bareHost(options.host);
  return net.isIP(host) ? undefined : host;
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

function connectViaProxy(proxy, options, cb, deadlineMs = connectDeadlineMs(options)) {
  const targetPort = options.port;
  if (!isValidConnectTarget(options.host, targetPort)) {
    // Answered through the callback, never thrown into the
    // agent's plumbing, and no socket is opened for it.
    cb(new Error('proxy CONNECT failed: invalid target'));
    return () => {};
  }
  const targetHost =
    options.host.includes(':') && !options.host.startsWith('[')
      ? `[${options.host}]`
      : options.host;
  const target = `${targetHost}:${targetPort}`;
  const signal = options.proxyConnectSignal ?? null;

  let socket = null;
  let tlsSocket = null;
  let settled = false;

  const detach = () => {
    if (!socket) return;
    socket.removeListener('data', onData);
    socket.removeListener('error', onSocketError);
    socket.removeListener('close', onSocketClose);
    socket.removeListener('end', onSocketEnd);
  };

  // The agent's callback fires exactly once: whichever of CONNECT
  // failure, TLS failure, timeout, abort or success happens first
  // wins, and a late error on an already-handed-over socket is the
  // socket's own business, not a second callback. Every failure
  // destroys the proxy socket.
  const done = (err, sock) => {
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
        socket.destroy();
      }
      cb(err);
    } else {
      cb(null, sock);
    }
  };
  const onTlsError = (err) => done(err);
  const onAbort = () => done(abortError());
  const timer = setTimeout(() => {
    done(new Error('proxy CONNECT timeout'));
  }, deadlineMs);
  timer.unref();

  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  const onSocketError = (err) => done(err);
  const onSocketClose = () =>
    done(new Error('proxy CONNECT failed: socket closed'));
  const onSocketEnd = onSocketClose;

  // Incremental head-parser state. Received chunks are kept in an
  // array and each byte is counted once, however finely the proxy
  // dribbles the answer out: re-concatenating and re-scanning the
  // whole buffer per chunk would make a fragmented response cost
  // quadratic time. Only the remembered tail overlap (the last
  // bytes that could still begin a delimiter the next chunk
  // completes) is searched again with each new chunk.
  let headChunks = [];
  let headBytes = 0;
  let headTail = Buffer.alloc(0);
  let responseBytes = 0; // every CONNECT-answer head byte consumed, for the cumulative cap
  // Count head bytes as the parser consumes them, interim heads
  // included. Bytes past the final head (tunnel data after a 2xx,
  // an unread error body after anything else) are never fed to
  // the parser, so they never count.
  const countResponseBytes = (n) => {
    responseBytes += n;
    if (responseBytes > MAX_CONNECT_RESPONSE_BYTES) {
      throw new Error('proxy CONNECT response too large');
    }
  };

  const EMPTY = Buffer.alloc(0);

  // Consume response-head bytes. Returns the bytes past the head
  // when an interim response was discarded (the next head follows
  // in them), or EMPTY when everything was consumed or the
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
    const statusCode = parseConnectStatus(total.subarray(0, headEnd));
    const rest = total.subarray(headEnd + 4);
    headChunks = [];
    headBytes = 0;
    headTail = Buffer.alloc(0);
    if (statusCode === 101) {
      // Switching Protocols is neither an interim answer nor a
      // CONNECT tunnel: fail now instead of waiting for a final
      // head that never comes.
      throw new Error('proxy CONNECT failed: malformed response');
    }
    if (statusCode >= 100 && statusCode < 200) {
      // An interim response: discard it and parse the final one.
      return rest;
    }
    if (statusCode >= 200 && statusCode < 300) {
      // Any 2xx establishes the tunnel; bytes past the head are
      // already tunnel data for the TLS handshake.
      detach();
      socket.pause();
      if (rest.length) socket.unshift(rest);
      tlsSocket = tls.connect({ socket, servername: servernameOf(options) });
      tlsSocket.once('secureConnect', () => {
        tlsSocket.removeListener('error', onTlsError);
        done(null, tlsSocket);
      });
      tlsSocket.once('error', onTlsError);
      return EMPTY;
    }
    // Non-2xx: fail at the head. The error body is not read and
    // done() destroys the socket.
    done(new Error(`proxy CONNECT failed: ${statusCode}`));
    return EMPTY;
  };

  const onData = (chunk) => {
    try {
      let buf = chunk;
      while (buf.length && !settled) buf = consumeHead(buf);
    } catch (e) {
      done(e);
    }
  };

  // Re-check the abort signal at the moment of starting, not only
  // when the connection was queued: the signal can have fired
  // while this entry waited for a pending slot, and a CONNECT
  // must never be sent for a request already gone.
  if (signal?.aborted) {
    done(abortError());
  } else {
    socket = net.connect({ host: proxy.hostname, port: proxy.port });
    // The CONNECT request, the TLS handshake and the player
    // request are small writes on a latency path: Nagle batching
    // would hold each behind the previous segment's
    // acknowledgement. A caller that spelled noDelay: false
    // keeps Nagle on, as a direct connection would honour it.
    if (options.noDelay !== false) socket.setNoDelay(true);
    socket.on('data', onData);
    socket.on('error', onSocketError);
    socket.on('close', onSocketClose);
    socket.on('end', onSocketEnd);
    const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`];
    if (proxy.username || proxy.password) {
      const auth = `${proxy.username}:${proxy.password}`;
      lines.push(`Proxy-Authorization: Basic ${Buffer.from(auth).toString('base64')}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  }
  // Cancellation for agent.destroy(): a pending CONNECT (or TLS
  // handshake) is torn down and answered with an error at once,
  // instead of completing into an agent that no longer exists.
  return () => done(new Error('proxy CONNECT failed: agent destroyed'));
}

function createAgent(proxyUrl) {
  // lifo scheduling: always reuse the warmest (most recently
  // used) socket. timeout is the idle lifetime of a pooled
  // socket: a warm socket survives two minutes between bursts
  // instead of being re-handshaken after thirty seconds. It is
  // not the in-flight bound -- each request carries its own
  // timeout (player.js / session.js), which governs while the
  // socket is busy. keepAliveMsecs is a different knob: the
  // initial delay before TCP keep-alive probes on an idle
  // socket, kept at thirty seconds so a silently dead pooled
  // socket is probed well inside its idle lifetime.
  const agent = new https.Agent({
    keepAlive: true,
    maxSockets: 16,
    keepAliveMsecs: 30_000,
    scheduling: 'lifo',
    timeout: 120_000,
  });
  if (!proxyUrl) return agent;
  const proxy = parseProxyUrl(proxyUrl);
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
      releaseEntry(entry)(new Error('proxy CONNECT failed: agent destroyed'));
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
        releaseEntry(entry)(abortError());
        continue;
      }
      const remainingMs = entry.deadlineAt - performance.now();
      if (remainingMs <= 0) {
        // The deadline passed while queued (its timer and this
        // selection raced): answer the timeout without starting
        // a CONNECT the deadline would only tear down after one
        // request had already been sent.
        releaseEntry(entry)(new Error('proxy CONNECT timeout'));
        continue;
      }
      entry.started = true;
      startedEntries.add(entry);
      pending++;
      entry.cancel = connectViaProxy(proxy, entry.options, (err, sock) => {
        try {
          entry.cb(err, sock);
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
      cb(new Error('proxy CONNECT failed: agent destroyed'));
      return;
    }
    const signal = options.proxyConnectSignal ?? null;
    if (signal?.aborted) {
      // Already aborted before anything started: answer at once.
      cb(abortError());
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
      answer(err);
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
