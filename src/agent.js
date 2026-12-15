'use strict';
// One keep-alive HTTPS agent for all upstream traffic, optionally
// tunnelled through HTTPS_PROXY (CONNECT). Warm sockets are where most
// of the latency win comes from, so the agent is shared and long-lived.

const http = require('http');
const https = require('https');
const tls = require('tls');

// CONNECT + TLS handshake together get one hard deadline: a proxy
// that accepts the TCP connection and then stalls must not hold a
// concurrency slot (or the request) indefinitely.
const PROXY_CONNECT_TIMEOUT_MS = 10_000;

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
  let url;
  try {
    url = new URL(text);
  } catch {
    throw invalid();
  }
  if (url.protocol !== 'http:' || !url.hostname) throw invalid();
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) throw invalid();

  const authority = text.slice(text.indexOf('://') + 3).split(/[/?#]/, 1)[0];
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
  const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1');
  return { hostname, port, username, password };
}

function connectViaProxy(proxy, options, cb) {
  const targetPort = options.port || 443;
  const headers = { Host: `${options.host}:${targetPort}` };
  if (proxy.username || proxy.password) {
    const auth = `${proxy.username}:${proxy.password}`;
    headers['Proxy-Authorization'] = `Basic ${Buffer.from(auth).toString('base64')}`;
  }

  let req = null;
  let socket = null;
  let tlsSocket = null;
  let settled = false;
  // The agent's callback fires exactly once: whichever of CONNECT
  // failure, TLS failure, timeout or success happens first wins,
  // and a late error on an already-handed-over socket is the
  // socket's own business, not a second callback.
  const done = (err, sock) => {
    if (settled) {
      if (sock) sock.destroy();
      return;
    }
    settled = true;
    clearTimeout(timer);
    if (req) {
      // Swap in a swallow handler instead of just removing ours:
      // destroying the request below makes it emit a late
      // "socket hang up" error, and an error event with no listener
      // would crash the process.
      req.removeListener('error', onError);
      req.on('error', () => {});
    }
    if (err) {
      if (tlsSocket) tlsSocket.destroy();
      if (socket) socket.destroy();
      if (req) req.destroy();
      cb(err);
    } else {
      cb(null, sock);
    }
  };
  const onError = (err) => done(err);
  const timer = setTimeout(() => done(new Error('proxy CONNECT timeout')), PROXY_CONNECT_TIMEOUT_MS);
  timer.unref();

  req = http.request({
    host: proxy.hostname,
    port: proxy.port,
    method: 'CONNECT',
    path: `${options.host}:${targetPort}`,
    headers,
  });
  req.on('connect', (res, sock, head) => {
    socket = sock;
    if (res.statusCode !== 200) {
      done(new Error(`proxy CONNECT failed: ${res.statusCode}`));
      return;
    }
    if (head && head.length) sock.unshift(head);
    tlsSocket = tls.connect({ socket, servername: options.host });
    tlsSocket.once('secureConnect', () => {
      tlsSocket.removeListener('error', onError);
      done(null, tlsSocket);
    });
    tlsSocket.once('error', onError);
  });
  req.on('error', onError);
  req.end();
}

function createAgent(proxyUrl) {
  // lifo scheduling: always reuse the warmest (most recently used) socket.
  const agent = new https.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30_000, scheduling: 'lifo', timeout: 30_000 });
  if (proxyUrl) {
    const proxy = parseProxyUrl(proxyUrl);
    agent.createConnection = (options, cb) => connectViaProxy(proxy, options, cb);
  }
  return agent;
}

module.exports = { createAgent, parseProxyUrl };
