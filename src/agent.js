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
// CONNECT down at once — pending connections are not yet agent
// sockets and would otherwise accumulate outside its limit.
// Design choice.
const PROXY_CONNECT_TIMEOUT_MS = 10_000;
// All CONNECT response heads (interim and final) count toward
// one cumulative cap, so endless interim heads cannot make the
// parser chew unboundedly before the deadline. A non-2xx final
// head fails at once; its body is never read. Design choice.
const MAX_CONNECT_RESPONSE_BYTES = 128 * 1_024;
// Pooled-socket idle lifetime, and delay before TCP keep-alive
// probes (createAgent). Design choices.
const POOLED_SOCKET_IDLE_TIMEOUT_MS = 120_000;
const KEEP_ALIVE_PROBE_MS = 30_000;
// Shared empty buffer for the CONNECT head parser's resets
// and no-rest return; nothing mutates it.
const EMPTY = Buffer.alloc(0);

// Validate an HTTPS_PROXY value. Only http proxies (CONNECT
// is plaintext HTTP), with an explicit port: ":80" is stripped
// by the URL parser, so the port is recovered from the raw
// authority. Spellings the parser reads one way only are
// taken as read (missing slashes after the scheme, a
// percent-encoded host it decodes deterministically, an
// IPv4 spelling it normalizes). What is refused is a
// spelling whose written form names a different
// destination from the parsed one: control characters
// (which the parser strips) and a backslash (which it
// reads as a delimiter). Percent-encoding in the
// credentials is decoded below.
// Checks: scheme spelling, well-formed host, explicit port,
// usable credentials. Path/query/hash after the authority is
// ignored — a proxy connection uses none of it.
function parseProxyUrl(raw) {
  const invalid = () =>
    new Error('HTTPS_PROXY must be an http:// URL with an explicit port, e.g. http://127.0.0.1:8080');
  if (!/^http:/i.test(raw)) throw invalid();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  if (!isWellFormedHostname(url.hostname, { requireDot: false, allowUnderscore: true })) throw invalid();
  const afterScheme = raw.slice(raw.indexOf(':') + 1).replace(/^\/+/, '');
  const authority = afterScheme.split(/[/?#]/, 1)[0];
  if (/[\x00-\x1f\x7f\\]/.test(authority)) throw invalid();
  // ":pass@" and a bare "@" are malformed, not anonymous.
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
    password = decodeURIComponent(url.password);
  } catch {
    throw invalid();
  }
  // A colon in the decoded username (only via percent-encoding)
  // would split the Basic credentials at the wrong place, so
  // it is a startup error. Other characters, control ones
  // included, travel base64-encoded and are taken as stated.
  if (username.includes(':')) throw invalid();
  const hostname = bareHost(url.hostname);
  return { hostname, port, username, password };
}

// No finite caller timeout: the full CONNECT deadline.
// Math.min with an absent timeout is NaN, and a NaN timer fires
// at once.
const connectTimeoutMs = (options) =>
  Number.isFinite(options.timeout)
    ? Math.min(PROXY_CONNECT_TIMEOUT_MS, options.timeout)
    : PROXY_CONNECT_TIMEOUT_MS;

// Only the status decides the tunnel's fate, so CONNECT
// response headers are not read at all.
function parseConnectStatus(buffer) {
  const lineEnd = buffer.indexOf('\r\n');
  const line = buffer.toString('latin1', 0, lineEnd === -1 ? buffer.length : lineEnd);
  const status = line.match(/^HTTP\/1\.[01] (\d{3})(?:\s|$)/);
  if (!status) throw new Error('proxy CONNECT failed: malformed response');
  return Number(status[1]);
}

// An explicitly spelled servername is the caller's, empty
// string included (SNI off); unspelled, it defaults to the
// host, except an IP literal. Certificate verification stays
// at tls.connect defaults.
const servernameOf = (options) => {
  if (options.servername !== undefined) return options.servername;
  const host = bareHost(options.host);
  return net.isIP(host) ? undefined : host;
};

function connectViaProxy(proxy, options, cb) {
  const targetPort = options.port;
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

  // Callback fires exactly once: first of failure, timeout,
  // abort or success wins. Every failure destroys the socket.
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
  }, connectTimeoutMs(options));
  // Unref'd: the connecting socket itself holds the process;
  // this timer only bounds a wait something else keeps alive.
  timer.unref();

  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  const onSocketError = (err) => done(err);
  const onSocketClose = () =>
    done(new Error('proxy CONNECT failed: socket closed'));
  const onSocketEnd = onSocketClose;

  // Incremental head parsing: each byte counted once, however
  // finely the proxy dribbles. Re-scanning the whole buffer per
  // chunk would be quadratic; only the tail that could begin a
  // delimiter the next chunk completes is searched again.
  let headChunks = [];
  let headBytes = 0;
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
      headBytes += buf.length;
      // Copied, so a large chunk is not retained by the view.
      headTail = Buffer.from(search.subarray(Math.max(0, search.length - 3)));
      return EMPTY;
    }
    const headEnd = headBytes - headTail.length + idx;
    // Only the part completing the head counts now; the rest
    // counts when consumed, or never (tunnel data).
    countResponseBytes(idx + 4 - headTail.length);
    const total = headChunks.length ? Buffer.concat([...headChunks, buf]) : buf;
    const statusCode = parseConnectStatus(total.subarray(0, headEnd));
    const rest = total.subarray(headEnd + 4);
    headChunks = [];
    headBytes = 0;
    headTail = EMPTY;
    if (statusCode === 101) {
      // Neither interim nor a tunnel: fail now.
      throw new Error('proxy CONNECT failed: malformed response');
    }
    if (statusCode >= 100 && statusCode < 200) {
      return rest;
    }
    if (statusCode >= 200 && statusCode < 300) {
      // Bytes past the head are already tunnel data.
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

  // An already-aborted signal never fires its listener; send no
  // CONNECT for a request already gone.
  if (signal?.aborted) {
    done(abortError());
  } else {
    socket = net.connect({ host: proxy.hostname, port: proxy.port });
    // Small latency-path writes: Nagle would hold each behind
    // the previous segment's acknowledgement. An explicit
    // noDelay: false is honored.
    if (options.noDelay !== false) socket.setNoDelay(true);
    socket.on('data', onData);
    socket.on('error', onSocketError);
    socket.on('close', onSocketClose);
    socket.on('end', onSocketEnd);
    const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`];
    // Auth is sent exactly when a username was spelled: a
    // password-only authority was rejected at parse time, and
    // an empty password still sends "username:".
    if (proxy.username !== '') {
      const auth = `${proxy.username}:${proxy.password}`;
      lines.push(`Proxy-Authorization: Basic ${Buffer.from(auth).toString('base64')}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  }
}

function createAgent(proxyUrl, maxSockets) {
  // maxSockets is injected by server.js, sized there from
  // the player concurrency cap and the session pool so
  // admitted fetches are not queued behind each other in
  // normal operation. lifo reuses the warmest socket.
  // timeout is pooled idle lifetime, not the in-flight bound
  // (each request carries its own). keepAliveMsecs delays TCP
  // probes on an idle socket, inside that lifetime.
  const agent = new https.Agent({
    keepAlive: true,
    maxSockets,
    keepAliveMsecs: KEEP_ALIVE_PROBE_MS,
    scheduling: 'lifo',
    timeout: POOLED_SOCKET_IDLE_TIMEOUT_MS,
  });
  if (!proxyUrl) return agent;
  const proxy = parseProxyUrl(proxyUrl);
  agent.createConnection = (options, cb) => connectViaProxy(proxy, options, cb);
  return agent;
}

// parseProxyUrl is exported for its unit tests; production
// reaches it only through createAgent.
module.exports = { createAgent, parseProxyUrl };
