'use strict';
// One shared, long-lived keep-alive HTTPS agent for
// YouTube-bound traffic, optionally tunnelled through
// HTTPS_PROXY (CONNECT). Warm sockets avoid re-handshakes.

const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { abortError } = require('./errors');
const { isWellFormedHostname, bareHost } = require('./hostname');

// CONNECT + TLS share one hard deadline, so a stalling proxy
// cannot hold a concurrency slot indefinitely; a shorter
// request timeout caps it. A disconnect tears a pending
// CONNECT down at once instead of leaving it holding a
// counted slot (createAgent) until that deadline.
// Design choice.
const PROXY_CONNECT_TIMEOUT_MS = 10_000;
// All CONNECT response heads (interim and final) count toward
// one cumulative cap, so endless interim heads cannot make the
// parser chew unboundedly before the deadline. A non-2xx final
// head fails at once; its body is never read. Design choice.
const MAX_CONNECT_RESPONSE_BYTES = 128 * 1_024;
// Maximum pooled-socket idle lifetime -- only an upstream
// Keep-Alive advertisement in the leading timeout= form
// caps retention, at the advertised value minus the
// 1-second agentKeepAliveTimeoutBuffer in createAgent; an
// advertisement not in that form (for example
// max=100, timeout=2) does not cap it, and an advertised
// value of 1 second or less leaves no retention -- and the
// delay before TCP keep-alive probes, which therefore
// start only where retention exceeds that delay
// (createAgent). Design choices.
const POOLED_SOCKET_IDLE_TIMEOUT_MS = 120_000;
const KEEP_ALIVE_PROBE_MS = 30_000;
// Shared empty buffer for the CONNECT head parser's resets
// and no-rest return; nothing mutates it.
const EMPTY = Buffer.alloc(0);

// Validate an HTTPS_PROXY value in the documented form
// http://[username[:password]@]host:port. Only http proxies
// (CONNECT is plaintext HTTP), with an explicit port: ":80"
// is stripped by the URL parser, so the port is recovered
// from the raw authority. A spelling whose written form
// names a different destination from the parsed one is
// refused: control characters (which the parser strips), a
// backslash (which it reads as a delimiter), and a host the
// parser rewrites (percent-encoding, a non-canonical IPv4
// spelling). Percent-encoding in the credentials is decoded
// below, so a password can carry special characters.
// Path/query/hash after the authority is ignored — a proxy
// connection uses none of it. A backslash before the first
// /, ? or # is part of the authority text read below and
// is refused with it; a backslash after that delimiter is
// in the ignored suffix and is not judged.
function parseProxyUrl(raw) {
  const invalid = () =>
    new Error('HTTPS_PROXY is not a usable http proxy authority with an explicit port, e.g. http://127.0.0.1:8080');
  if (!raw.startsWith('http://')) throw invalid();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  if (!isWellFormedHostname(url.hostname, { requireDot: false, allowUnderscore: true })) throw invalid();
  const authority = raw.slice('http://'.length).split(/[/?#]/, 1)[0];
  if (/[\x00-\x1f\x7f\\]/.test(authority)) throw invalid();
  // ":pass@" and a bare "@" are malformed, not anonymous.
  const at = authority.lastIndexOf('@');
  if (at !== -1 && (at === 0 || authority[0] === ':')) throw invalid();
  const hostPort = authority.slice(at + 1);
  // The last colon separates the port, bracketed IPv6
  // included; a bracketed host with no port leaves a
  // non-digit tail, refused below.
  const colon = hostPort.lastIndexOf(':');
  const portText = colon === -1 ? null : hostPort.slice(colon + 1);
  if (!portText || !/^\d+$/.test(portText)) throw invalid();
  const port = Number(portText);
  // The URL parser already refused a port past 65535; only
  // the explicit ":0" it accepts is left to refuse here.
  if (port === 0) throw invalid();
  const rawHost = hostPort.startsWith('[')
    ? hostPort.slice(1, hostPort.indexOf(']'))
    : hostPort.slice(0, colon);
  const hostname = bareHost(url.hostname);
  if (rawHost.toLowerCase().replace(/\.$/, '') !== hostname.replace(/\.$/, '')) {
    throw invalid();
  }

  let username;
  let password;
  try {
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw invalid();
  }
  // A colon in the decoded username (only via percent-encoding)
  // would split the Basic credentials at the wrong place, so
  // it is a startup error. Other characters, control ones
  // included, travel base64-encoded and are taken as stated.
  if (username.includes(':')) throw invalid();
  return { hostname, port, username, password };
}

// Only the status decides the tunnel's fate, so CONNECT
// response headers are not read at all.
function parseConnectStatus(buffer) {
  const lineEnd = buffer.indexOf('\r\n');
  const line = buffer.toString('latin1', 0, lineEnd === -1 ? buffer.length : lineEnd);
  const status = line.match(/^HTTP\/1\.[01] (\d{3})(?:\s|$)/);
  if (!status) throw new Error('proxy CONNECT failed: malformed response');
  return Number(status[1]);
}

// Options ride to tls.connect as the direct agent would
// hand them over -- Node's https layer has already stated
// servername from the host, and a caller's ca, cert or
// rejectUnauthorized is not silently dropped for taking
// the proxy path -- except proxyConnectSignal, which is
// this agent's own.
function connectViaProxy(proxy, options, cb) {
  const targetHost =
    options.host.includes(':') && !options.host.startsWith('[')
      ? `[${options.host}]`
      : options.host;
  const target = `${targetHost}:${options.port}`;
  const signal = options.proxyConnectSignal;

  let tlsSocket = null;
  let settled = false;

  const detach = () => {
    socket.removeListener('data', onData);
    socket.removeListener('error', done);
    socket.removeListener('close', onSocketClose);
    socket.removeListener('end', onSocketClose);
  };

  // Callback fires exactly once: first of failure, timeout,
  // abort or success wins. Every failure destroys the socket.
  const done = (err, sock) => {
    if (settled) {
      sock?.destroy();
      return;
    }
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (err) {
      tlsSocket?.destroy();
      detach();
      socket.destroy();
      cb(err);
    } else {
      cb(null, sock);
    }
  };
  const onAbort = () => done(abortError());
  // No finite caller timeout: the full CONNECT deadline.
  // Math.min with an absent timeout is NaN, and a NaN timer
  // fires at once.
  const timer = setTimeout(() => {
    done(new Error('proxy CONNECT timeout'));
  }, Number.isFinite(options.timeout)
    ? Math.min(PROXY_CONNECT_TIMEOUT_MS, options.timeout)
    : PROXY_CONNECT_TIMEOUT_MS);
  // Unref'd: the connecting socket itself holds the process;
  // this timer only bounds a wait something else keeps alive.
  timer.unref();

  signal?.addEventListener('abort', onAbort, { once: true });

  const onSocketClose = () =>
    done(new Error('proxy CONNECT failed: socket closed'));

  // Incremental head parsing: each byte counted once, however
  // finely the proxy dribbles. Re-scanning the whole buffer per
  // chunk would be quadratic; only the tail that could begin a
  // delimiter the next chunk completes is searched again.
  let headChunks = [];
  let headTail = EMPTY;
  let responseBytes = 0;
  // Bytes past the final head are never fed to the parser, so
  // they never count toward the cap.
  const countResponseBytes = (n) => {
    responseBytes += n;
    if (responseBytes > MAX_CONNECT_RESPONSE_BYTES) {
      throw new Error('proxy CONNECT response too large');
    }
  };

  // Returns bytes past a discarded interim head, else EMPTY.
  const consumeHead = (buf) => {
    const search = headTail.length ? Buffer.concat([headTail, buf]) : buf;
    const idx = search.indexOf('\r\n\r\n');
    if (idx === -1) {
      countResponseBytes(buf.length);
      headChunks.push(buf);
      // Copied, so a large chunk is not retained by the view.
      headTail = Buffer.from(search.subarray(Math.max(0, search.length - 3)));
      return EMPTY;
    }
    const headEnd =
      headChunks.reduce((sum, chunk) => sum + chunk.length, 0) -
      headTail.length + idx;
    // Only the part completing the head counts now; the rest
    // counts when consumed, or never (tunnel data).
    countResponseBytes(idx + 4 - headTail.length);
    const total = headChunks.length ? Buffer.concat([...headChunks, buf]) : buf;
    const statusCode = parseConnectStatus(total.subarray(0, headEnd));
    const rest = total.subarray(headEnd + 4);
    headChunks = [];
    headTail = EMPTY;
    if (statusCode >= 100 && statusCode < 200) {
      // 101 is neither interim nor a tunnel: fail now.
      if (statusCode === 101) throw new Error('proxy CONNECT failed: malformed response');
      return rest;
    }
    if (statusCode >= 200 && statusCode < 300) {
      // Bytes past the head are already tunnel data.
      detach();
      socket.pause();
      if (rest.length) socket.unshift(rest);
      const tlsOptions = { ...options, socket };
      delete tlsOptions.proxyConnectSignal;
      tlsSocket = tls.connect(tlsOptions);
      tlsSocket.once('secureConnect', () => {
        tlsSocket.removeListener('error', done);
        done(null, tlsSocket);
      });
      tlsSocket.once('error', done);
      return EMPTY;
    }
    throw new Error(`proxy CONNECT failed: ${statusCode}`);
  };

  const onData = (chunk) => {
    try {
      let buf = chunk;
      while (buf.length && !settled) buf = consumeHead(buf);
    } catch (e) {
      done(e);
    }
  };

  // The caller guarantees the signal is not already aborted
  // (createConnection judges it before start, and a queued
  // entry is removed synchronously on abort), so the listener
  // above is enough and no CONNECT is sent for a request
  // already gone.
  const socket = net.connect({ host: proxy.hostname, port: proxy.port });
  // Small latency-path writes: Nagle would hold each behind
  // the previous segment's acknowledgement.
  socket.setNoDelay(true);
  socket.on('data', onData);
  socket.on('error', done);
  socket.on('close', onSocketClose);
  socket.on('end', onSocketClose);
  // Auth is sent exactly when a username was spelled: a
  // password-only authority was rejected at parse time, and
  // an empty password still sends "username:".
  const auth = proxy.username === '' ? '' :
    `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}\r\n`;
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
}

function createAgent(proxyUrl, upstreamConcurrency, sessionPoolSize) {
  // The socket pool is sized here, from the player
  // concurrency cap and the session pool with two spare, so
  // admitted fetches are not queued behind each other in
  // normal operation; callers state the two caps, not the
  // pool size, so the sizing rule lives in one place. lifo
  // reuses the warmest socket. timeout is the maximum pooled
  // idle lifetime, not the in-flight bound (each request
  // carries its own); the Keep-Alive advertisement cap and
  // the probe delay are stated at the constants above.
  // agentKeepAliveTimeoutBuffer and noDelay are stated at
  // Node's defaults, so the values this agent runs with do
  // not drift with a default change.
  // On the proxy path the cap is enforced by the queue below,
  // not by Node: Node's own request queue would take later
  // arrivals once the established count reached maxSockets
  // and hand them a released warm socket ahead of entries
  // already queued below, so maxSockets is Infinity there
  // and every arrival reaches the one queue in order.
  // maxFreeSockets is stated at the cap on both paths:
  // pooled free sockets are a subset of the sockets the cap
  // already bounds, and stating it keeps Node's own default
  // from binding below a raised cap.
  const socketCap = upstreamConcurrency + sessionPoolSize + 2;
  const agent = new https.Agent({
    keepAlive: true,
    maxSockets: proxyUrl ? Infinity : socketCap,
    maxFreeSockets: socketCap,
    keepAliveMsecs: KEEP_ALIVE_PROBE_MS,
    agentKeepAliveTimeoutBuffer: 1_000,
    noDelay: true,
    scheduling: 'lifo',
    timeout: POOLED_SOCKET_IDLE_TIMEOUT_MS,
  });
  if (!proxyUrl) return agent;
  const proxy = parseProxyUrl(proxyUrl);
  // Node counts a socket toward maxSockets only once
  // createConnection calls back, and this callback waits for
  // secureConnect, so pending CONNECT/TLS attempts would
  // escape the cap: excess pending establishes excess
  // sockets, which Node then destroys on release instead of
  // pooling them warm. Count pending and established
  // together here and queue the excess. A queued entry
  // leaves on its proxyConnectSignal abort; the next entry
  // is admitted when a pending attempt fails or an
  // established socket closes. A socket released to the
  // warm pool while entries queue is destroyed instead of
  // pooled: a queued request is already committed to a new
  // connection and cannot take the warm socket, so pooling
  // it would leave the queue waiting for a close that may
  // not come before the queued request's deadline; the
  // destroyed socket's close admits the next entry and the
  // total stays at the cap. Only as many sockets are
  // destroyed as queued entries not already covered by a
  // destroyed socket awaiting its close: in a burst of
  // releases against a short queue, the rest pool warm
  // instead of being destroyed for an admission already on
  // its way. The set holds exactly those destroyed
  // sockets, from the destroy until their own close --
  // where counted drops and admission runs -- so an
  // unrelated close cannot spend the cover and a credit
  // never outlives the close it stands for. That identity
  // is not pinned by a test: pinning it needs same-tick
  // staging of an unrelated close against a standing
  // credit, a flake source, so the set rests on this
  // reasoning alone. A queued entry aborting meanwhile
  // only leaves that close to admit
  // whatever queues next, and with no queue a released
  // socket pools warm as usual. Only a socket Node pooled
  // (present in freeSockets -- Node's own free listener
  // runs first and pools or destroys) is destroyed for a
  // credit: a free for a socket Node already destroyed
  // can also land after that socket's close already ran
  // and admitted the queue (a body consumed only after
  // the peer's FIN), and crediting it would leave a
  // credit no close ever deletes, suppressing every
  // later destroy. The cost is the mirror case: a
  // destroyed socket whose close is still pending takes
  // no credit, so a pooled release in the same burst is
  // destroyed for an admission already on its way and
  // the pool ends one socket smaller.
  let counted = 0;
  const destroyedAwaitingClose = new Set();
  const queue = [];
  const start = (options, cb) => {
    counted++;
    connectViaProxy(proxy, options, (err, socket) => {
      if (err) {
        counted--;
        cb(err);
        admit();
        return;
      }
      socket.once('close', () => {
        counted--;
        destroyedAwaitingClose.delete(socket);
        admit();
      });
      cb(null, socket);
    });
  };
  const admit = () => {
    while (queue.length && counted < socketCap) {
      const entry = queue.shift();
      entry.signal?.removeEventListener('abort', entry.onAbort);
      start(entry.options, entry.cb);
    }
  };
  agent.on('free', (socket) => {
    if (
      queue.length > destroyedAwaitingClose.size &&
      Object.values(agent.freeSockets).some((sockets) => sockets.includes(socket))
    ) {
      destroyedAwaitingClose.add(socket);
      socket.destroy();
    }
  });
  agent.createConnection = (options, cb) => {
    admit();
    const signal = options.proxyConnectSignal;
    // An already-aborted signal never fires its listener;
    // starting or queueing it would spend a CONNECT, or wait
    // for an admission, nobody wants.
    if (signal?.aborted) {
      cb(abortError());
      return;
    }
    if (!queue.length && counted < socketCap) {
      start(options, cb);
      return;
    }
    const entry = { options, cb, signal, onAbort: () => {
      queue.splice(queue.indexOf(entry), 1);
      cb(abortError());
    } };
    signal?.addEventListener('abort', entry.onAbort, { once: true });
    queue.push(entry);
  };
  return agent;
}

// parseProxyUrl is exported for its unit tests; production
// reaches it only through createAgent.
module.exports = { createAgent, parseProxyUrl };
