'use strict';
// HTTP layer: routing, input validation, JSON/gzip responses,
// the serialized-body cache, and disconnect detection.

const zlib = require('node:zlib');
const { httpError, isHttpError } = require('./errors');

// The one accepted query shape, exactly. Kept with the routing
// that judges it, not in config.js, so the handler does not
// depend on startup configuration it never uses.
const QUERY_RE = /^id=([A-Za-z0-9_-]{11})$/;

// Below this, gzip is not attempted (design choice). Level 1
// likewise: speed over ratio (design choice).
const GZIP_MIN_BYTES = 1_024;

// Compression failure resolves null: the plain body is
// already in hand, so it is served instead of an error.
const gzip = (buf) =>
  new Promise((resolve) => zlib.gzip(buf, { level: 1 }, (e, out) => resolve(e ? null : out)));
const jsonBuffer = (obj) => Buffer.from(JSON.stringify(obj));

// Explicit gzip wins over "*"; q=0 refuses; last repeat
// decides. Tokens and the q name are case-insensitive.
function acceptsGzip(header) {
  if (!header) return false;
  let gzipQ;
  let starQ;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.split(';');
    const name = rawName.trim().toLowerCase();
    if (name !== 'gzip' && name !== '*') continue;
    let q = 1;
    for (const rawParam of params) {
      const m = rawParam.trim().match(/^q\s*=\s*([0-9.]+)$/i);
      if (m) q = Number(m[1]);
    }
    if (name === 'gzip') gzipQ = q;
    else starQ = q;
  }
  if (gzipQ !== undefined) return gzipQ > 0;
  return starQ !== undefined && starQ > 0;
}

// An unread body must not be left for the parser to read as
// the next request: any Transfer-Encoding, or a positive
// Content-Length, closes the connection after the response.
const requestHasBody = (req) => {
  const headers = req.headers;
  if (headers['transfer-encoding'] !== undefined) return true;
  const length = Number(headers['content-length']);
  return Number.isFinite(length) && length > 0;
};

// Headers for every generated JSON response, in one place so
// the handler and server.js's raw CONNECT answer cannot drift.
function jsonResponseHeaders(
  startedAt,
  bodyLength,
  { cached = false, gzipped = false, closeConnection = false, extraHeaders } = {}
) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    // Expiring URLs: nothing may store and replay this payload.
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Cache': cached ? 'HIT' : 'MISS',
    'Content-Length': bodyLength,
    ...extraHeaders,
  };
  headers['Vary'] = 'Accept-Encoding';
  if (gzipped) headers['Content-Encoding'] = 'gzip';
  if (closeConnection) headers['Connection'] = 'close';
  const ms = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
  headers['X-Response-Time'] = `${ms.toFixed(1)}ms`;
  return headers;
}

function createHandler(service, { bodyCacheMaxEntries, bodyCacheMaxBytes }) {
  // Serialized bodies: a hit skips shaping, and skips encoding
  // only for a form already made — the gzipped form is built
  // lazily through one shared promise, so the first gzip hit
  // may still wait for that one compression. The deadline,
  // round sequence and partial token are service.js's, stored
  // exactly as given; handover/serialization time counts
  // against the deadline. A partial body whose token stops
  // matching is dropped so the set can complete. A hit that
  // waited for the gzipped form re-checks deadline, token and
  // stored identity.
  const bodies = new Map();
  // Charged at actual length, both forms; a lazily made gzipped
  // form joins the charge when it lands.
  let totalBodyBytes = 0;
  const bodyBytes = (entry) =>
    entry.plain.length + (entry.gzipped ? entry.gzipped.length : 0);
  const deleteBody = (id) => {
    const entry = bodies.get(id);
    if (entry) {
      totalBodyBytes -= entry.bytes;
      bodies.delete(id);
    }
  };
  const touchBody = (id, entry) => {
    bodies.delete(id);
    bodies.set(id, entry);
  };
  // Pruned on the store path and before budget eviction, once
  // the earliest expiry passes; no timer. A hit deletes its
  // own expired entry. Pruning before eviction keeps an
  // expired body's charge from evicting a live oldest body
  // when a gzipped form lands and recharges the budget.
  let nextBodyExpiryAt = Infinity;
  const pruneBodies = () => {
    const now = Date.now();
    if (now < nextBodyExpiryAt) return;
    nextBodyExpiryAt = Infinity;
    for (const [id, entry] of bodies) {
      if (now >= entry.untilAt) deleteBody(id);
      else nextBodyExpiryAt = Math.min(nextBodyExpiryAt, entry.untilAt);
    }
  };
  const enforceBodyBudget = () => {
    pruneBodies();
    while (bodies.size > 0 && (bodies.size > bodyCacheMaxEntries || totalBodyBytes > bodyCacheMaxBytes)) {
      deleteBody(bodies.keys().next().value);
    }
  };
  // Only for the entry actually stored: an evicted/replaced
  // entry's charge was already subtracted; re-adding would leak
  // phantom bytes.
  const rechargeBody = (id, entry) => {
    if (bodies.get(id) !== entry) return;
    totalBodyBytes += bodyBytes(entry) - entry.bytes;
    entry.bytes = bodyBytes(entry);
    enforceBodyBudget();
  };

  function send(res, startedAt, code, plain, gzipped, cached, extraHeaders, { gzipAccepted, closeConnection }) {
    if (res.destroyed || res.writableEnded) return;
    const useGzip = Boolean(gzipped && gzipAccepted);
    const body = useGzip ? gzipped : plain;
    const headers = jsonResponseHeaders(startedAt, body.length, {
      cached,
      gzipped: useGzip,
      closeConnection,
      extraHeaders,
    });
    res.writeHead(code, headers);
    res.end(body);
  }

  // Coalesced callers share one payload object; serialize once.
  // Gzip callers share one compression; a gzip failure answers
  // plain. Synchronous on purpose:
  // the plain body exists on return, so the handler stores it
  // before any gzip wait and a repeat request hits it instead
  // of starting a second round.
  const serialized = new WeakMap();
  function serializePayload(payload, wantGzip) {
    let entry = serialized.get(payload);
    if (!entry) {
      entry = {
        plain: jsonBuffer(payload),
        gzippedPromise: null,
        // The stored entry adopts a later compression instead of
        // paying for a second one.
        onGzipStart: null,
      };
      serialized.set(payload, entry);
    }
    if (wantGzip && entry.plain.length >= GZIP_MIN_BYTES && !entry.gzippedPromise) {
      entry.gzippedPromise = gzip(entry.plain);
      entry.onGzipStart?.(entry.gzippedPromise);
    }
    return entry;
  }

  // Only a strictly newer round sequence replaces a stored
  // body. A body over the whole budget is served, not stored.
  // issuePartialToken is called only here, after every guard,
  // so a body never stored spends no generation record in
  // service.js; an already stale token stores nothing.
  function storeBody(id, serializedEntry, untilAt, seq, issuePartialToken) {
    if (untilAt <= Date.now()) return;
    pruneBodies();
    const existing = bodies.get(id);
    if (existing && existing.seq >= seq) return;
    const entry = {
      plain: serializedEntry.plain,
      gzipped: null,
      gzippedPromise: null,
      untilAt,
      partialToken: null,
      seq,
      bytes: 0,
    };
    entry.bytes = bodyBytes(entry);
    if (entry.bytes > bodyCacheMaxBytes) return;
    if (issuePartialToken) {
      const token = issuePartialToken();
      if (!service.isPartialCacheCurrent(token)) return;
      entry.partialToken = token;
    }
    deleteBody(id);
    bodies.set(id, entry);
    totalBodyBytes += entry.bytes;
    nextBodyExpiryAt = Math.min(nextBodyExpiryAt, untilAt);
    enforceBodyBudget();
    // Adopt a gzipped form landing after the store into the
    // entry and its charge (arming adoption if not yet started).
    // Until then it is uncharged but retained by the promise. A
    // failed compression (null) clears the promise for a later
    // retry; its waiter answers plain.
    const adopt = (promise) => {
      entry.gzippedPromise = promise;
      promise.then((landed) => {
        // Expired while compressing: drop it rather than charge
        // the budget and evict a live entry for a dead one.
        if (Date.now() >= entry.untilAt) {
          if (bodies.get(id) === entry) deleteBody(id);
          return;
        }
        if (!landed) {
          if (entry.gzippedPromise === promise) entry.gzippedPromise = null;
          return;
        }
        if (entry.gzipped) return;
        entry.gzipped = landed;
        rechargeBody(id, entry);
      });
    };
    if (serializedEntry.gzippedPromise) adopt(serializedEntry.gzippedPromise);
    else if (entry.plain.length >= GZIP_MIN_BYTES) serializedEntry.onGzipStart = adopt;
  }

  async function sendJson(res, startedAt, code, obj, cached, extraHeaders, sendOptions) {
    const plain = jsonBuffer(obj);
    let gzipped = null;
    if (plain.length >= GZIP_MIN_BYTES && sendOptions.gzipAccepted) {
      gzipped = await gzip(plain);
    }
    send(res, startedAt, code, plain, gzipped, cached, extraHeaders, sendOptions);
  }

  return async function handleRequest(req, res) {
    const startedAt = process.hrtime.bigint();
    // closeConnection is judged before routing; gzipAccepted
    // only after routing/method/id, so those errors are never
    // gzipped. Later errors may be.
    let gzipAccepted = false;
    const closeConnection = requestHasBody(req);
    const sendOptions = { gzipAccepted, closeConnection };
    if (closeConnection) {
      res.shouldKeepAlive = false;
      req.on('error', () => {});
    }
    // One disconnect rejects only its own wait; the shared
    // round aborts only when its last subscriber disconnects.
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      // Only the plain origin form names the endpoint.
      const q = req.url.indexOf('?');
      const pathname = q === -1 ? req.url : req.url.slice(0, q);
      const query = q === -1 ? '' : req.url.slice(q + 1);
      if (pathname !== '/api/stream') throw httpError(404, 'not found');
      if (req.method !== 'GET') throw httpError(405, 'method not allowed', { Allow: 'GET' });

      const idMatch = QUERY_RE.exec(query);
      if (!idMatch) {
        throw httpError(
          400,
          query === ''
            ? 'usage: GET /api/stream?id=VIDEO_ID'
            : 'invalid video id'
        );
      }
      const id = idMatch[1];
      gzipAccepted = acceptsGzip(req.headers['accept-encoding']);
      sendOptions.gzipAccepted = gzipAccepted;

      const stored = bodies.get(id);
      if (stored && Date.now() < stored.untilAt) {
        const tokenCurrent = () =>
          stored.partialToken === null ||
          service.isPartialCacheCurrent(stored.partialToken);
        if (!tokenCurrent()) {
          deleteBody(id);
        } else {
          touchBody(id, stored);
          if (
            !stored.gzipped &&
            stored.plain.length >= GZIP_MIN_BYTES &&
            gzipAccepted
          ) {
            if (!stored.gzippedPromise) {
              stored.gzippedPromise = gzip(stored.plain);
            }
            const promise = stored.gzippedPromise;
            const landed = await promise;
            if (landed) stored.gzipped = landed;
            else if (stored.gzippedPromise === promise) stored.gzippedPromise = null;
            // The wait may have outlived the deadline/token, or
            // a newer body may have replaced this entry; then
            // fall through to the service rather than answer
            // with a superseded body. Eviction alone does not
            // divert: deadline and token are the freshness
            // judgment, as on the recharge path below.
            const held = bodies.get(id);
            if (
              Date.now() >= stored.untilAt ||
              !tokenCurrent() ||
              (held !== undefined && held !== stored)
            ) {
              if (held === stored) deleteBody(id);
            } else {
              // Recharging may evict this entry; unlike eviction
              // during the wait, that does not divert this
              // response — the body in hand is served. A failed
              // compression serves the plain body and is retried
              // on a later hit.
              if (landed) rechargeBody(id, stored);
              send(res, startedAt, 200, stored.plain, stored.gzipped, true, undefined, sendOptions);
              return;
            }
          } else {
            send(res, startedAt, 200, stored.plain, stored.gzipped, true, undefined, sendOptions);
            return;
          }
        }
      } else if (stored) {
        deleteBody(id);
      }

      const result = await service.getStreams(id, { signal: controller.signal });
      const { payload, cached, complete, bodyCacheUntilAt, roundSeq } = result;
      // A null deadline stores nothing. The partial token is
      // read only inside storeBody: reading it here would issue
      // it for bodies never stored.
      let bodyUntilAt = 0;
      let issuePartialToken = null;
      if (bodyCacheUntilAt !== null) {
        bodyUntilAt = bodyCacheUntilAt;
        if (!complete) issuePartialToken = () => result.partialToken;
      }
      const serializedEntry = serializePayload(payload, gzipAccepted);
      // Stored before the gzip wait; the wait does not extend
      // the deadline.
      if (bodyUntilAt) {
        storeBody(id, serializedEntry, bodyUntilAt, roundSeq, issuePartialToken);
      }
      const gzipped =
        gzipAccepted && serializedEntry.gzippedPromise
          ? await serializedEntry.gzippedPromise
          : null;
      send(res, startedAt, 200, serializedEntry.plain, gzipped, cached, undefined, sendOptions);
    } catch (e) {
      if (controller.signal.aborted) return;
      const code = isHttpError(e) ? e.code : 500;
      try {
        await sendJson(
          res,
          startedAt,
          code,
          { error: code === 500 ? 'internal error' : e.message || 'error' },
          e.cached === true,
          e.headers,
          sendOptions
        );
      } catch {
        // No second answer exists; destroy the connection so a
        // half-sent response is not reused. (Gzip failure is
        // not this path: it answers plain.)
        res.destroy();
      }
    }
  };
}

module.exports = { createHandler, jsonResponseHeaders };
