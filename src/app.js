'use strict';
// HTTP layer: routing, input validation, JSON/gzip responses,
// the serialized-body cache, and disconnect detection.

const zlib = require('zlib');
const { httpError } = require('./errors');

// The video id shape this endpoint accepts. It lives here, with
// the routing that judges it, not in config.js: reading the
// whole configuration (and validating the environment with it)
// for one regular expression would couple the handler to
// startup state it never uses.
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const GZIP_MIN_BYTES = 1_024; // payloads are tens of KB of URLs; gzip cuts them to a fraction

const gzip = (buf) =>
  new Promise((resolve, reject) => zlib.gzip(buf, { level: 1 }, (e, out) => (e ? reject(e) : resolve(out))));
// Compression is never a failure mode: a gzip error resolves to
// null and the plain body is served.
const gzipOrNull = (buf) => gzip(buf).catch(() => null);
const jsonBuffer = (obj) => Buffer.from(JSON.stringify(obj));

// Accept-Encoding judgement for gzip: an explicit gzip entry
// wins over "*", q=0 refuses, the last valid repeat decides.
// An entry with a malformed q (bare "q", "q=", a non-qvalue,
// a repeated q) is invalid and ignored, never an unweighted
// acceptance. Tokens and parameter names are case-insensitive.
const QVALUE_RE = /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/;
function acceptsGzip(header) {
  // An abnormally long header is not parsed entry by entry.
  if (!header || header.length > 256) return false;
  let gzipQ;
  let starQ;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName.trim().toLowerCase();
    if (name !== 'gzip' && name !== '*') continue;
    // Every q-shaped parameter must be a well-formed q=<qvalue>;
    // anything else invalidates the entry. Other parameters pass.
    let q = 1;
    let valid = true;
    let seenQ = false;
    for (const rawParam of params) {
      const param = rawParam.trim();
      if (!/^q(?=[\s=]|$)/i.test(param)) continue;
      const m = param.match(/^q\s*=\s*(\S+)$/i);
      if (seenQ || !m || !QVALUE_RE.test(m[1])) {
        valid = false;
        break;
      }
      seenQ = true;
      q = Number(m[1]);
    }
    if (!valid) continue;
    if (name === 'gzip') gzipQ = q;
    else starQ = q;
  }
  if (gzipQ !== undefined) return gzipQ > 0;
  return starQ !== undefined && starQ > 0;
}

// A request body this API never reads must not be left on a
// keep-alive socket for the parser to read as the next request:
// any Transfer-Encoding header, or a positive Content-Length,
// closes the connection after the response.
const requestHasBody = (req) => {
  const headers = req.headers ?? {};
  if (headers['transfer-encoding'] !== undefined) return true;
  const length = Number(headers['content-length']);
  return Number.isFinite(length) && length > 0;
};

// The headers every JSON response this server generates
// carries, in one place: the handler's send path and server.js's
// raw CONNECT answer (written to the socket itself, where no
// ServerResponse exists to writeHead on) must not drift apart.
function jsonResponseHeaders(
  startedAt,
  bodyLength,
  { cached = false, gzipped = false, closeConnection = false, extraHeaders } = {}
) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    // Expiring, network-bound URLs: no intermediary or browser
    // may store and replay this payload.
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Cache': cached ? 'HIT' : 'MISS',
    'Content-Length': bodyLength,
    ...extraHeaders,
  };
  headers['Vary'] = 'Accept-Encoding';
  if (gzipped) headers['Content-Encoding'] = 'gzip';
  if (closeConnection) headers['Connection'] = 'close';
  const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
  headers['X-Response-Time'] = `${ms.toFixed(1)}ms`;
  return headers;
}

// Body-cache bounds come from config.js via server.js; the
// defaults serve direct callers (tests) only.
function createHandler(service, { bodyCacheMaxEntries = 1_024, bodyCacheMaxBytes = 64 * 1024 * 1024 } = {}) {
  // Serialized bodies: a hit skips shaping and JSON encoding.
  // The deadline (bodyCacheUntil), round sequence (roundSeq) and,
  // for a partial set, token are service.js's, stored exactly as
  // given -- handover and serialization time counts against the
  // deadline, and coalesced subscribers store the same pair. A
  // partial body whose token stops matching is dropped so the
  // set can complete. The gzipped form is made lazily by the
  // first hit that accepts gzip, through one shared promise; a
  // failed compression is recorded on the entry (gzipFailed),
  // unretried per hit, and later hits serve the plain body
  // without re-entering the async path. A hit that waited for
  // gzip re-checks deadline and token.
  const bodies = new Map(); // id -> { plain, gzipped, gzipFailed, gzippedPromise, until, partialToken, seq, bytes }
  // Bounded by count and by charged bytes: both stored forms
  // plus a fixed allowance. A lazily made gzipped form joins
  // the charge when it lands, with any eviction it triggers.
  let totalBodyBytes = 0;
  // Small buffers can be slices of a shared pool slab and retain
  // it whole, so the charge rounds those up to the slab size;
  // larger forms are charged at length. It is a charge, not an
  // exact retained-memory measure.
  const slabCharge = (buf) => (buf.length <= 32_768 ? 65_536 : buf.length);
  const bodyBytes = (entry) =>
    slabCharge(entry.plain) + (entry.gzipped ? slabCharge(entry.gzipped) : 0) + 128;
  const deleteBody = (id) => {
    const entry = bodies.get(id);
    if (entry) {
      totalBodyBytes -= entry.bytes;
      bodies.delete(id);
    }
  };
  const touchBody = (id, entry) => {
    bodies.delete(id); // re-insert as the newest entry
    bodies.set(id, entry);
  };
  const enforceBodyBudget = () => {
    while (bodies.size > 0 && (bodies.size > bodyCacheMaxEntries || totalBodyBytes > bodyCacheMaxBytes)) {
      deleteBody(bodies.keys().next().value); // oldest first
    }
  };
  // Re-charge a stored entry after its gzipped form landed, and
  // evict if the new charge puts the cache over budget. Only for
  // the entry actually stored: an evicted or replaced entry's
  // charge was already subtracted, and re-adding would leak
  // phantom bytes.
  const rechargeBody = (id, entry) => {
    if (bodies.get(id) !== entry) return;
    totalBodyBytes += bodyBytes(entry) - entry.bytes;
    entry.bytes = bodyBytes(entry);
    enforceBodyBudget();
  };

  // Expired bodies are pruned on the store path once the
  // earliest stored expiry (the watermark) has passed, not on
  // every store and not by a timer; a hit deletes its own
  // expired entry.
  let nextBodyExpiry = Infinity;
  const pruneBodies = () => {
    const now = Date.now();
    if (now < nextBodyExpiry) return;
    nextBodyExpiry = Infinity;
    for (const [id, entry] of bodies) {
      if (now >= entry.until) deleteBody(id);
      else nextBodyExpiry = Math.min(nextBodyExpiry, entry.until);
    }
  };

  // gzipAccepted and closeConnection are judged once per
  // request (order at the handler) and passed in, not re-judged
  // on every send path.
  function send(res, startedAt, code, plain, gzipped, cached, extraHeaders, { gzipAccepted = false, closeConnection = false } = {}) {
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

  // Coalesced callers share one payload object; serialize it
  // once. Only the encoding a caller needs is produced, gzip
  // callers share one compression, and async gzip keeps the
  // event loop free under bursts. A gzip error falls back to
  // the plain body: compression is never a failure mode.
  // Synchronous on purpose: the plain body exists the moment
  // this returns, so the handler stores it before any gzip
  // wait -- a repeat request arriving during that wait hits
  // the stored body instead of starting a second round for
  // the same video.
  const serialized = new WeakMap(); // payload -> { plain, gzippedPromise, onGzipStart }
  function serializePayload(payload, wantGzip) {
    let entry = serialized.get(payload);
    if (!entry) {
      entry = {
        plain: jsonBuffer(payload),
        gzippedPromise: null,
        // Set when a caller stores the body before any gzip
        // caller compresses: the stored entry adopts that later
        // compression instead of paying for a second one.
        onGzipStart: null,
      };
      serialized.set(payload, entry);
    }
    if (wantGzip && entry.plain.length >= GZIP_MIN_BYTES && !entry.gzippedPromise) {
      entry.gzippedPromise = gzipOrNull(entry.plain);
      entry.onGzipStart?.(entry.gzippedPromise);
    }
    return entry;
  }

  // Store a round's plain body under the service's deadline
  // and sequence, exactly as given. Only a strictly newer
  // round sequence replaces a stored body, so an older round
  // returning late never overwrites a newer round's body. A
  // body larger than the whole budget is served, not stored.
  // issuePartialToken is null for a complete set; for a
  // partial set it is called only here, once every guard has
  // passed and the body is about to be stored, so a body that
  // is never stored spends no generation record in service.js
  // (and evicts no other video's). A token that is missing or
  // already stale stores nothing.
  function storeBody(id, serializedEntry, until, seq, issuePartialToken) {
    if (until <= Date.now() || bodyCacheMaxEntries <= 0) return;
    pruneBodies();
    const existing = bodies.get(id);
    if (existing && existing.seq >= seq) return;
    const entry = {
      plain: serializedEntry.plain,
      gzipped: null,
      gzipFailed: false,
      gzippedPromise: null,
      until,
      partialToken: null,
      seq,
      bytes: 0,
    };
    entry.bytes = bodyBytes(entry);
    if (entry.bytes > bodyCacheMaxBytes) return;
    if (issuePartialToken) {
      const token = issuePartialToken();
      if (token == null || service.isPartialCacheCurrent?.(token) !== true) return;
      entry.partialToken = token;
    }
    deleteBody(id);
    bodies.set(id, entry);
    totalBodyBytes += entry.bytes;
    nextBodyExpiry = Math.min(nextBodyExpiry, until);
    enforceBodyBudget();
    // A gzipped form landing after the store is adopted into
    // the entry and its charge; the same adoption arms for a
    // compression not yet started. Until adoption the buffer
    // is uncharged, not unretained: the shared promise holds
    // it. A failed compression is recorded, not retried.
    const adopt = (promise) => {
      entry.gzippedPromise = promise;
      promise.then((landed) => {
        if (entry.gzipped || entry.gzipFailed) return;
        if (!landed) {
          entry.gzipFailed = true;
          return;
        }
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
    if (plain.length >= GZIP_MIN_BYTES && sendOptions?.gzipAccepted) {
      gzipped = await gzipOrNull(plain);
    }
    send(res, startedAt, code, plain, gzipped, cached, extraHeaders, sendOptions);
  }

  return async function handleRequest(req, res) {
    const startedAt = process.hrtime.bigint();
    // Judgement order: closeConnection is judged now, before
    // routing; gzipAccepted only after routing, method and id
    // validation, so those errors are never gzipped. An error
    // raised after that point may be gzipped like any response.
    let gzipAccepted = false;
    const closeConnection = requestHasBody(req);
    const sendOptions = { gzipAccepted, closeConnection };
    if (closeConnection) {
      // The unread body must not outlive the response (see above).
      res.shouldKeepAlive = false;
      if (typeof req.on === 'function') req.on('error', () => {});
    }
    // Client disconnect: this caller's signal goes to service.js,
    // which counts subscribers on the shared round. One caller
    // disconnecting rejects only its own wait; the round -- and
    // with it queued or running upstream work -- aborts only when
    // the last subscriber disconnects.
    const controller = new AbortController();
    if (typeof res.on === 'function') {
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
    }
    try {
      // Origin-form and absolute-form (http/https only) name the
      // same endpoint; routing sees pathname and query. A fragment
      // in either form, any other scheme, and asterisk-form are not
      // this endpoint and answer 404 like any unknown path.
      let pathname;
      let query;
      // An abnormally long target names no endpoint here and is
      // not parsed form by form.
      if (req.url.length > 2_048) {
        pathname = null;
        query = '';
      } else if (req.url.includes('#')) {
        pathname = null;
        query = '';
      } else if (/^https?:\/\//i.test(req.url)) {
        let parsed = null;
        try {
          parsed = new URL(req.url);
        } catch {
          parsed = null;
        }
        // Judge dot segments on the raw path: the URL parser
        // normalizes them (and their "%2e" spellings) away, and treats
        // a backslash as a segment delimiter for http(s). A raw dot
        // segment is an unknown path, as in origin form.
        const afterScheme = req.url.slice(req.url.indexOf('://') + 3);
        const rawPathAt = afterScheme.search(/[/\\?]/);
        const rawPath =
          rawPathAt === -1 || afterScheme[rawPathAt] === '?'
            ? ''
            : afterScheme.slice(rawPathAt).split('?')[0];
        const hasDotSegment = rawPath
          .split(/[/\\]/)
          .some((segment) => {
            const dots = segment.replace(/%2e/gi, '.');
            return dots === '.' || dots === '..';
          });
        pathname = parsed && !hasDotSegment ? parsed.pathname : null;
        query = parsed ? parsed.search.slice(1) : '';
      } else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(req.url)) {
        pathname = null; // absolute-form, but not an http(s) scheme
        query = '';
      } else {
        const q = req.url.indexOf('?');
        pathname = q === -1 ? req.url : req.url.slice(0, q);
        query = q === -1 ? '' : req.url.slice(q + 1);
      }
      if (pathname !== '/api/stream') throw httpError(404, 'not found');
      if (req.method !== 'GET') throw httpError(405, 'method not allowed', { Allow: 'GET' });

      const id = query ? new URLSearchParams(query).get('id') : null;
      if (!id) throw httpError(400, 'usage: GET /api/stream?id=VIDEO_ID');
      if (!VIDEO_ID_RE.test(id)) throw httpError(400, 'invalid video id');
      gzipAccepted = acceptsGzip(req.headers?.['accept-encoding']);
      sendOptions.gzipAccepted = gzipAccepted;

      const stored = bodies.get(id);
      if (stored && Date.now() < stored.until) {
        const tokenCurrent = () =>
          stored.partialToken === null ||
          service.isPartialCacheCurrent?.(stored.partialToken) === true;
        // Token mismatch (deletion bump or evicted record): this
        // partial body drops so the set can complete.
        if (!tokenCurrent()) {
          deleteBody(id);
        } else {
          touchBody(id, stored);
          if (
            !stored.gzipped &&
            !stored.gzipFailed &&
            stored.plain.length >= GZIP_MIN_BYTES &&
            gzipAccepted
          ) {
            // One shared compression; a failure is recorded on
            // the entry, so later hits take the plain branch
            // below at once instead of awaiting a settled
            // promise on every hit.
            if (!stored.gzippedPromise) {
              stored.gzippedPromise = gzipOrNull(stored.plain);
            }
            const landed = await stored.gzippedPromise;
            if (landed) stored.gzipped = landed;
            else stored.gzipFailed = true;
            // The wait may have outlived the body or its token: re-check
            // both and fall through to the service if either went stale.
            if (Date.now() >= stored.until || !tokenCurrent()) {
              if (bodies.get(id) === stored) deleteBody(id);
            } else {
              rechargeBody(id, stored);
              send(res, startedAt, 200, stored.plain, stored.gzipped, true, undefined, sendOptions);
              return;
            }
          } else {
            send(res, startedAt, 200, stored.plain, stored.gzipped, true, undefined, sendOptions);
            return;
          }
        }
      } else if (stored) {
        deleteBody(id); // expired: do not leave it behind
      }

      const result = await service.getStreams(id, { signal: controller.signal });
      const { payload, cached, complete, bodyCacheUntil, roundSeq } = result;
      // Deadline and sequence are stored exactly as service.js
      // fixed them. A body stores only with a finite deadline
      // and sequence and, for a partial set, a token the
      // service can judge; fresh and cached sources store
      // alike. The token itself is read only inside storeBody,
      // at the moment of storing (see there): reading it here
      // would issue it for bodies that are never stored.
      let bodyUntil = 0;
      let issuePartialToken = null;
      if (
        typeof bodyCacheUntil === 'number' &&
        Number.isFinite(bodyCacheUntil) &&
        typeof roundSeq === 'number' &&
        Number.isFinite(roundSeq)
      ) {
        if (complete) {
          bodyUntil = bodyCacheUntil;
        } else if (typeof service.isPartialCacheCurrent === 'function') {
          bodyUntil = bodyCacheUntil;
          issuePartialToken = () => result.partialToken;
        }
      }
      const serializedEntry = serializePayload(payload, gzipAccepted);
      // The plain body is stored before the gzip wait below,
      // so a repeat request during that wait is a body-cache
      // hit, not a second round. The deadline is not extended
      // by the wait: a body whose deadline passes during gzip
      // is already expired when the next request reads it.
      if (bodyUntil) {
        storeBody(id, serializedEntry, bodyUntil, roundSeq, issuePartialToken);
      }
      const gzipped =
        gzipAccepted && serializedEntry.gzippedPromise
          ? await serializedEntry.gzippedPromise
          : null;
      send(res, startedAt, 200, serializedEntry.plain, gzipped, cached, undefined, sendOptions);
    } catch (e) {
      // A disconnected client gets no answer; nobody reads one.
      if (controller.signal.aborted) return;
      const code =
        Number.isInteger(e.code) && e.code >= 400 && e.code <= 599 ? e.code : 500;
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
        // The error response itself failed: no second answer exists,
        // and the failure must not escape unhandled. Destroying the
        // connection keeps a half-sent response from being reused.
        try {
          res.destroy?.();
        } catch {
          // Destroying a dead response is best-effort only.
        }
      }
    }
  };
}

module.exports = { createHandler, jsonResponseHeaders };
