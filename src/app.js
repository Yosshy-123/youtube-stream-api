'use strict';
// HTTP layer: routing, input validation, JSON responses. Nothing else.

const zlib = require('zlib');
const { httpError } = require('./errors');
const { videoIdRe } = require('./config');

const GZIP_MIN_BYTES = 1_024; // payloads are tens of KB of URLs; gzip cuts them to a fraction

const gzip = (buf) =>
  new Promise((resolve, reject) => zlib.gzip(buf, { level: 1 }, (e, out) => (e ? reject(e) : resolve(out))));

// Whether gzip is acceptable, following Accept-Encoding semantics:
// an explicit gzip entry wins over "*", a q of 0 refuses, and when a
// token repeats the last valid entry decides. An entry whose q
// parameter is malformed — a bare "q" with no value, "q=", a value
// that is not an RFC qvalue (0, 0.xxx, 1 or 1.000), or a repeated q
// — is invalid and ignored, as if it were not sent; it never counts
// as an unweighted acceptance. Encoding tokens and parameter names
// are case-insensitive.
const QVALUE_RE = /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/;
function acceptsGzip(header) {
  // A real Accept-Encoding is a handful of tokens; an abnormally
  // long one is not parsed entry by entry on the request path.
  if (!header || header.length > 256) return false;
  let gzipQ;
  let starQ;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName.trim().toLowerCase();
    if (name !== 'gzip' && name !== '*') continue;
    // Every q-shaped parameter must be a well-formed q=<qvalue>;
    // anything else ("q", "q=", "q==0.5", a second q) invalidates
    // the whole entry. Non-q parameters are ignored.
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

// A request carrying a body this API never reads (a GET with a
// Content-Length or chunked body): the body bytes must never be
// left on a keep-alive socket, where the parser would read them
// as the start of the next request. Such a connection is closed
// after the response instead of being reused.
const requestHasBody = (req) => {
  const headers = req.headers ?? {};
  if (headers['transfer-encoding'] !== undefined) return true;
  const length = Number(headers['content-length']);
  return Number.isFinite(length) && length > 0;
};

function createHandler(service, { bodyCacheMaxEntries = 256, bodyCacheMaxBytes = 64 * 1024 * 1024 } = {}) {
  // Serialized bodies, so a cache hit skips shaping and JSON
  // encoding. How long a body may be kept is service.js's call:
  // it hands over the absolute deadline (bodyCacheUntil) and the
  // round's sequence (roundSeq), fixed once per fetch round, and
  // they are stored exactly as given — never recomputed from the
  // moment this layer receives the payload, so handover and
  // serialization time counts against the window instead of
  // extending it, and coalesced subscribers of one round all
  // store the same deadline under the same sequence. A partial
  // payload additionally carries the service's per-video
  // partial-cache token: when a background session replacement
  // deletes a failure entry for that video, the token stops
  // matching and the stored partial body is dropped instead of
  // standing in the way of completing the set. A hit that waited
  // for gzip re-checks the expiry and the token afterwards, and
  // falls through to the service if either went stale meanwhile.
  // A stored body may hold only the plain form; the gzipped form is
  // made lazily by the first stored-body hit that accepts gzip,
  // shared by every concurrent hit through one promise — including
  // a failed compression, which is not retried per hit.
  const bodies = new Map(); // id -> { plain, gzipped, gzippedPromise, until, partialToken, seq, bytes }
  // The body cache is bounded by bytes as well as by count (see
  // config.js): a normal body is tens of KB, so the budget is
  // reached only when bodies grow far beyond normal. The charge
  // covers both stored forms plus a fixed allowance; the gzipped
  // form may land lazily on a later hit, and the charge (and the
  // eviction it may trigger) follows it then.
  let totalBodyBytes = 0;
  // Small buffers are slices of a shared 64KiB slab, so a stored
  // form at or under half a slab can retain the whole slab; the
  // charge rounds those up so the budget bounds retained memory,
  // not just logical length.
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
  const enforceBodyBudget = () => {
    while (bodies.size > 0 && (bodies.size > bodyCacheMaxEntries || totalBodyBytes > bodyCacheMaxBytes)) {
      deleteBody(bodies.keys().next().value); // oldest first
    }
  };
  // Store-order guard, on the round sequence above: a slow gzip
  // can let an older round's payload finish storing after a newer
  // round's body for the same video already landed; only a
  // strictly newer sequence may replace a stored body, so the
  // older one never overwrites it.

  // Expired bodies are removed, not left to occupy LRU slots until
  // they happen to be evicted or overwritten. The scan runs only
  // once the earliest stored expiry has passed (a watermark, kept
  // as bodies are stored), not on every store.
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

  // gzipAccepted and closeConnection are judged once per request
  // by the handler and passed in: re-parsing Accept-Encoding (or
  // re-judging the body) on every send path is wasted work on
  // the hot path.
  function send(res, startedAt, code, plain, gzipped, cached, extraHeaders, { gzipAccepted = false, closeConnection = false } = {}) {
    if (res.destroyed || res.writableEnded) return;
    const useGzip = gzipped && gzipAccepted;
    const body = useGzip ? gzipped : plain;
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      // The payload carries expiring, network-bound URLs; no
      // intermediary or browser may store and replay it.
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Cache': cached ? 'HIT' : 'MISS',
      'Content-Length': body.length,
      ...extraHeaders,
    };
    headers['Vary'] = 'Accept-Encoding';
    if (useGzip) headers['Content-Encoding'] = 'gzip';
    if (closeConnection) headers['Connection'] = 'close';
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    headers['X-Response-Time'] = `${ms.toFixed(1)}ms`;
    res.writeHead(code, headers);
    res.end(body);
  }

  // Concurrent requests for one video share a fetch round and so
  // the very same payload object; serialize it once for all of
  // them. Only the encoding a caller actually needs is produced: a
  // plain response never waits for a gzip it will not send, while
  // gzip callers share one compression. Async gzip throughout: the
  // sync variant blocks the event loop for every response, which
  // adds up exactly when bursts arrive. Compression is an
  // optimization, never a failure mode: a gzip error falls back to
  // the plain body.
  const serialized = new WeakMap(); // payload -> { plain, gzippedPromise, onGzipStart }
  function serializePayload(payload, wantGzip) {
    let entry = serialized.get(payload);
    if (!entry) {
      entry = {
        plain: Buffer.from(JSON.stringify(payload)),
        gzippedPromise: null,
        // Set when a plain-first caller stores the body before
        // any gzip caller started compressing: the stored entry
        // adopts the compression when it later starts, instead
        // of paying for a second one on its first gzip hit.
        onGzipStart: null,
      };
      serialized.set(payload, entry);
    }
    if (!wantGzip || entry.plain.length < GZIP_MIN_BYTES) {
      return Promise.resolve({
        plain: entry.plain,
        gzipped: null,
        gzippedPromise: entry.gzippedPromise,
        serializedEntry: entry,
      });
    }
    if (!entry.gzippedPromise) {
      entry.gzippedPromise = gzip(entry.plain).catch(() => null);
      entry.onGzipStart?.(entry.gzippedPromise);
    }
    return entry.gzippedPromise.then((gzipped) => ({
      plain: entry.plain,
      gzipped,
      gzippedPromise: entry.gzippedPromise,
      serializedEntry: entry,
    }));
  }

  async function sendJson(res, startedAt, code, obj, cached, extraHeaders, sendOptions) {
    const plain = Buffer.from(JSON.stringify(obj));
    let gzipped = null;
    if (plain.length >= GZIP_MIN_BYTES && sendOptions?.gzipAccepted) {
      gzipped = await gzip(plain).catch(() => null);
    }
    send(res, startedAt, code, plain, gzipped, cached, extraHeaders, sendOptions);
  }

  return async function handleRequest(req, res) {
    const startedAt = process.hrtime.bigint();
    // Judged once for the whole request (see send()).
    // Judged after routing and id validation below: error
    // responses are never gzipped, so an unknown path or a bad
    // id must not pay for parsing this header.
    let gzipAccepted = false;
    const closeConnection = requestHasBody(req);
    const sendOptions = { gzipAccepted, closeConnection };
    if (closeConnection) {
      // The unread body must not outlive the response on a
      // reused socket (see requestHasBody).
      res.shouldKeepAlive = false;
      if (typeof req.on === 'function') req.on('error', () => {});
    }
    // Client disconnect: the signal travels app -> service -> limit
    // -> player, so queued work for a gone client is dropped and a
    // running fetch is destroyed instead of completing for nobody.
    const controller = new AbortController();
    if (typeof res.on === 'function') {
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
    }
    try {
      // Origin-form ("/api/stream?id=...") and absolute-form
      // ("http://host/api/stream?id=...", as a proxy-facing client
      // sends) name the same endpoint: the absolute form is parsed
      // and its pathname/query are what routing sees. Only the
      // http and https schemes name this endpoint in absolute
      // form, and a fragment is not part of a request target in
      // either form: a target carrying one is refused the same
      // way in both, instead of the absolute form silently
      // dropping it while the origin form routes on it. Anything
      // else — asterisk-form ("*") included — is not this endpoint
      // and answers 404 like any other unknown path.
      let pathname;
      let query;
      // The one endpoint's target is tens of characters; an
      // abnormally long target names no endpoint here and is not
      // parsed form by form on the request path.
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
        // The raw path, not only the parsed one: the parser
        // normalizes dot segments away ("/x/../api/stream",
        // "/./api/stream" and their "%2e" spellings all parse to
        // "/api/stream"), so a target spelled with them would
        // route while naming a different path. A dot segment in
        // the raw path is an unknown path, like the same spelling
        // in origin form. A backslash delimits segments here too:
        // the parser treats it as one for http(s) URLs.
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
      if (!videoIdRe.test(id)) throw httpError(400, 'invalid video id');
      gzipAccepted = acceptsGzip(req.headers?.['accept-encoding']);
      sendOptions.gzipAccepted = gzipAccepted;

      const stored = bodies.get(id);
      if (stored && Date.now() < stored.until) {
        const tokenCurrent = () =>
          stored.partialToken === null ||
          service.isPartialCacheCurrent?.(stored.partialToken) === true;
        // A partial body whose token no longer matches (a failure
        // entry was deleted by a landed session replacement) is
        // dropped: the next request must be free to complete it.
        if (!tokenCurrent()) {
          deleteBody(id);
        } else {
          bodies.delete(id); // re-insert as the newest entry
          bodies.set(id, stored);
          if (
            !stored.gzipped &&
            stored.plain.length >= GZIP_MIN_BYTES &&
            gzipAccepted
          ) {
            // One compression shared by every concurrent hit; a
            // failure resolves to null once and is not retried.
            if (!stored.gzippedPromise) {
              stored.gzippedPromise = gzip(stored.plain).catch(() => null);
            }
            stored.gzipped = await stored.gzippedPromise;
            // The wait may have outlived the body or its token:
            // re-check both before serving, and fall through to
            // the service instead of answering with a stale set.
            if (Date.now() >= stored.until || !tokenCurrent()) {
              if (bodies.get(id) === stored) deleteBody(id);
            } else {
              // The lazily made gzipped form joins the byte
              // charge now — but only if this entry is still the
              // stored one: evicted or replaced during the wait,
              // its charge was already subtracted, and adding
              // the gzipped length would leak phantom bytes no
              // later delete could reclaim. Older bodies go
              // first if the budget no longer fits.
              if (bodies.get(id) === stored) {
                totalBodyBytes += bodyBytes(stored) - stored.bytes;
                stored.bytes = bodyBytes(stored);
                enforceBodyBudget();
              }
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

      const { payload, cached, complete, bodyCacheUntil, roundSeq, partialToken } =
        await service.getStreams(id, { signal: controller.signal });
      // The deadline and sequence are the round's own, stored
      // exactly as service.js fixed them (see the bodies comment
      // above): nothing here adds a span to the receipt moment.
      // A payload is stored whether its sources were fresh or
      // cached. A partial payload is stored only with its token
      // (see the bodies comment above); without a deadline, a
      // sequence or — for a partial set — a token, it is not
      // stored.
      let bodyUntil = 0;
      let storedPartialToken = null;
      if (
        typeof bodyCacheUntil === 'number' &&
        Number.isFinite(bodyCacheUntil) &&
        typeof roundSeq === 'number' &&
        Number.isFinite(roundSeq)
      ) {
        if (complete) {
          bodyUntil = bodyCacheUntil;
        } else if (
          partialToken != null &&
          typeof service.isPartialCacheCurrent === 'function'
        ) {
          bodyUntil = bodyCacheUntil;
          storedPartialToken = partialToken;
        }
      }
      const { plain, gzipped, gzippedPromise, serializedEntry } =
        await serializePayload(payload, gzipAccepted);
      send(res, startedAt, 200, plain, gzipped, cached, undefined, sendOptions);
      if (bodyUntil > Date.now()) {
        pruneBodies();
        const existing = bodies.get(id);
        if (!existing || existing.seq < roundSeq) {
          const entry = {
            plain,
            gzipped,
            gzippedPromise,
            until: bodyUntil,
            partialToken: storedPartialToken,
            seq: roundSeq,
            bytes: 0,
          };
          entry.bytes = bodyBytes(entry);
          // A body larger than the whole budget is served but
          // not stored: keeping it would evict everything else
          // and still not fit.
          if (entry.bytes <= bodyCacheMaxBytes) {
            deleteBody(id);
            bodies.set(id, entry);
            totalBodyBytes += entry.bytes;
            nextBodyExpiry = Math.min(nextBodyExpiry, bodyUntil);
            enforceBodyBudget();
            // A gzipped form still being made for a coalesced
            // caller lands after the store: adopt it into the
            // charge when it arrives, if this entry is still
            // the stored one and no hit adopted it first. Until
            // then its buffer is transient, not retained. The
            // same adoption is armed for a compression a later
            // coalesced caller has not started yet.
            if (!gzipped) {
              const adopt = (promise) => {
                entry.gzippedPromise = promise;
                promise.then((landed) => {
                  if (!landed || entry.gzipped || bodies.get(id) !== entry) return;
                  entry.gzipped = landed;
                  totalBodyBytes += bodyBytes(entry) - entry.bytes;
                  entry.bytes = bodyBytes(entry);
                  enforceBodyBudget();
                });
              };
              if (gzippedPromise) adopt(gzippedPromise);
              else serializedEntry.onGzipStart = adopt;
            }
          }
        }
      }
    } catch (e) {
      // A disconnected client gets no answer; there is nobody to
      // read one, and writing to the dead socket only errors.
      if (controller.signal.aborted) return;
      const code =
        Number.isInteger(e?.code) && e.code >= 400 && e.code <= 599 ? e.code : 500;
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
        // The error response itself failed (headers already sent, a
        // socket that died without an abort): there is no second
        // answer to give, and the failure must not escape as an
        // unhandled rejection. The connection is destroyed so a
        // half-sent response never leaves it lingering for reuse.
        try {
          res.destroy?.();
        } catch {
          // Destroying a dead response is best-effort only.
        }
      }
    }
  };
}

module.exports = { createHandler };
