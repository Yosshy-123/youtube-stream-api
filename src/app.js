'use strict';
// HTTP layer: routing, input validation, JSON/gzip responses,
// the serialized-body cache, and disconnect detection.

const zlib = require('node:zlib');
const { httpError, isHttpError } = require('./errors');
const { entryCharge } = require('./cache');

// The one accepted query shape, exactly. Kept with the routing
// that judges it, not in config.js, so the handler does not
// depend on startup configuration it never uses.
const QUERY_RE = /^id=([A-Za-z0-9_-]{11})$/;

// Below this, gzip is not attempted (design choice). Level 1
// likewise: speed over ratio (design choice).
const GZIP_MIN_BYTES = 1_024;
const GZIP_LEVEL = 1;

// Compression failure resolves null: the plain body is
// already in hand, so it is served instead of an error.
const gzip = (buf) =>
  new Promise((resolve) => zlib.gzip(buf, { level: GZIP_LEVEL }, (e, out) => resolve(e ? null : out)));
const jsonBuffer = (obj) => Buffer.from(JSON.stringify(obj));

// Explicit gzip wins over "*"; last repeat decides. Tokens
// and the q name are case-insensitive. A q read as a finite
// number accepts exactly when positive: the sender stated a
// weight, and its spelling (more decimals, above 1) does not
// change that. A q with no numeric reading refuses. A header
// containing a quoted string is not split on commas/semicolons
// inside the quotes by this reader, so it is not judged at
// all: the plain body is served, which also keeps an explicit
// q=0 refusal in such a header from being read as acceptance.
function acceptsGzip(header) {
  if (!header || header.includes('"')) return false;
  let gzipQ;
  let starQ;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.split(';');
    const name = rawName.trim().toLowerCase();
    if (name !== 'gzip' && name !== '*') continue;
    let q = 1;
    for (const rawParam of params) {
      const param = rawParam.trim();
      if (!/^q(?:\s|=|$)/i.test(param)) continue;
      const m = param.match(/^q\s*=\s*(\S+)$/i);
      const value = m ? Number(m[1]) : NaN;
      q = Number.isFinite(value) && value > 0 ? value : 0;
    }
    if (name === 'gzip') gzipQ = q;
    else starQ = q;
  }
  if (gzipQ !== undefined) return gzipQ > 0;
  return starQ !== undefined && starQ > 0;
}

// An unread body must not be left for the parser to read as
// the next request. This is a safety disposition, not a
// numeric reading: any Transfer-Encoding, and any
// Content-Length other than absent, empty or all zeros,
// declares a body and closes the connection after the
// response. No spelling is read as a number here.
const requestHasBody = (req) => {
  const headers = req.headers;
  if (headers['transfer-encoding'] !== undefined) return true;
  const length = headers['content-length'];
  return length !== undefined && !/^0*$/.test(length);
};

// Headers for every generated JSON response, in one place so
// the handler and server.js's raw CONNECT answer cannot drift.
function jsonResponseHeaders(
  startedAt,
  bodyLength,
  { cached = false, gzipped = false, closeConnection = false, extraHeaders } = {}
) {
  // Extra headers (Allow on a 405) go first: no fixed header
  // below can be overridden by them.
  const headers = {
    ...extraHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    // Expiring URLs: nothing may store and replay this payload.
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Cache': cached ? 'HIT' : 'MISS',
    'Content-Length': bodyLength,
    Vary: 'Accept-Encoding',
  };
  if (gzipped) headers['Content-Encoding'] = 'gzip';
  if (closeConnection) headers['Connection'] = 'close';
  const ms = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
  headers['X-Response-Time'] = `${ms.toFixed(1)}ms`;
  return headers;
}

function createHandler(service, { bodyCacheMaxEntries, bodyCacheMaxCharge }) {
  // Serialized bodies: a hit skips shaping, and skips encoding
  // only for a form already made — the gzipped form is built
  // lazily through one shared promise, so the first gzip hit
  // may still wait for that one compression, unless that form
  // was already dropped as over the whole budget, in which
  // case the plain body serves (rechargeBody). The deadline,
  // round sequence and body token are service.js's, stored
  // exactly as given; handover/serialization time counts
  // against the deadline. A body whose token stops matching
  // is dropped so the failed route can be re-fetched. A hit that
  // waited for the gzipped form re-checks deadline, token and
  // stored identity.
  const bodies = new Map();
  // Charged by cache.js's entryCharge over the retained
  // forms as one array value: key length, the array node,
  // and each form's Buffer node (fixed charge plus actual
  // byte length). A lazily made gzipped form joins the
  // charge when it lands, if the entry together fits the
  // whole budget (rechargeBody).
  let totalBodyCharge = 0;
  const bodyCharge = (id, entry) =>
    entryCharge(id, entry.gzipped ? [entry.plain, entry.gzipped] : [entry.plain]);
  const deleteBody = (id) => {
    const entry = bodies.get(id);
    if (entry) {
      totalBodyCharge -= entry.charge;
      bodies.delete(id);
    }
  };
  const touchBody = (id, entry) => {
    bodies.delete(id);
    bodies.set(id, entry);
  };
  // Swept on the store path and before budget eviction, once
  // the earliest expiry passes; no timer. A hit deletes its
  // own expired entry. Pruning before eviction keeps an
  // expired body's charge from evicting a live oldest body
  // when a gzipped form lands and recharges the budget.
  let nextBodyExpiryAt = Infinity;
  const sweepExpiredBodies = () => {
    const now = Date.now();
    if (now < nextBodyExpiryAt) return;
    nextBodyExpiryAt = Infinity;
    for (const [id, entry] of bodies) {
      if (now >= entry.untilAt) deleteBody(id);
      else nextBodyExpiryAt = Math.min(nextBodyExpiryAt, entry.untilAt);
    }
  };
  const enforceBodyBudget = () => {
    sweepExpiredBodies();
    while (bodies.size > 0 && (bodies.size > bodyCacheMaxEntries || totalBodyCharge > bodyCacheMaxCharge)) {
      deleteBody(bodies.keys().next().value);
    }
  };
  // Only for the entry actually stored: an evicted/replaced
  // entry's charge was already subtracted; re-adding would leak
  // phantom charge.
  const rechargeBody = (id, entry) => {
    if (bodies.get(id) !== entry) return;
    // Plain plus gzipped over the whole budget: drop the
    // gzipped form and keep the plain body, as an over-budget
    // body is not stored at all — enforcing instead would
    // evict every other body and then this one. The promise
    // clears with it, so the dropped buffer is not retained
    // uncharged. The entry remembers the form does not fit:
    // its plain body and the budget never change, so a later
    // gzip hit serves the plain body (legal under
    // Accept-Encoding: gzip) instead of deterministically
    // re-compressing and dropping the form again. A failed
    // compression remembers nothing and is retried.
    let charge = bodyCharge(id, entry);
    if (charge > bodyCacheMaxCharge) {
      entry.gzipped = null;
      entry.gzippedPromise = null;
      entry.gzipDoesNotFit = true;
      charge = bodyCharge(id, entry);
    }
    totalBodyCharge += charge - entry.charge;
    entry.charge = charge;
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
  // issueBodyToken is called only here, after every guard,
  // so a body never stored spends no generation record in
  // service.js; an already stale token stores nothing.
  function storeBody(id, serializedEntry, untilAt, seq, issueBodyToken) {
    if (untilAt <= Date.now()) return;
    sweepExpiredBodies();
    const existing = bodies.get(id);
    if (existing && existing.seq >= seq) return;
    const entry = {
      plain: serializedEntry.plain,
      gzipped: null,
      gzippedPromise: null,
      // Set only by rechargeBody when plain plus gzipped
      // exceeds the whole budget; a replacement entry starts
      // unset, as its plain body may fit.
      gzipDoesNotFit: false,
      untilAt,
      bodyToken: null,
      seq,
      charge: 0,
    };
    entry.charge = bodyCharge(id, entry);
    if (entry.charge > bodyCacheMaxCharge) return;
    if (issueBodyToken) {
      const token = issueBodyToken();
      if (token !== null && !service.isBodyCacheCurrent(token)) return;
      entry.bodyToken = token;
    }
    deleteBody(id);
    bodies.set(id, entry);
    totalBodyCharge += entry.charge;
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
    const closeConnection = requestHasBody(req);
    const sendOptions = { gzipAccepted: false, closeConnection };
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
      sendOptions.gzipAccepted = acceptsGzip(req.headers['accept-encoding']);
      const gzipAccepted = sendOptions.gzipAccepted;

      const stored = bodies.get(id);
      if (stored && Date.now() < stored.untilAt) {
        const tokenCurrent = () =>
          stored.bodyToken === null ||
          service.isBodyCacheCurrent(stored.bodyToken);
        if (!tokenCurrent()) {
          deleteBody(id);
        } else {
          touchBody(id, stored);
          if (
            !stored.gzipped &&
            !stored.gzipDoesNotFit &&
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
              // Recharging may evict this entry or drop its
              // stored gzipped form; unlike eviction during
              // the wait, that does not divert this response —
              // the gzipped body in hand is served either way.
              // A failed compression serves the plain body and
              // is retried on a later hit.
              if (landed) rechargeBody(id, stored);
              send(res, startedAt, 200, stored.plain, landed, true, undefined, sendOptions);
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
      const { payload, cached, bodyCacheUntilAt, roundSeq } = result;
      // A null deadline stores nothing. The body token is
      // read only inside storeBody: reading it here would issue
      // it for bodies never stored.
      const serializedEntry = serializePayload(payload, gzipAccepted);
      // Stored before the gzip wait; the wait does not extend
      // the deadline. A null deadline stores nothing.
      if (bodyCacheUntilAt !== null) {
        storeBody(id, serializedEntry, bodyCacheUntilAt, roundSeq, () => result.bodyToken);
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
