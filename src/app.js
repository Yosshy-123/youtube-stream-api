'use strict';
// HTTP layer: routing, input validation, JSON responses. Nothing else.

const zlib = require('zlib');
const { httpError, isAbortError } = require('./errors');
const { videoIdRe } = require('./config');

const GZIP_MIN_BYTES = 1_024; // payloads are tens of KB of URLs; gzip cuts them to a fraction

const gzip = (buf) =>
  new Promise((resolve, reject) => zlib.gzip(buf, { level: 1 }, (e, out) => (e ? reject(e) : resolve(out))));

// gzip is acceptable unless the client explicitly refused it
// (gzip;q=0, or *;q=0 without a gzip entry). Encoding tokens and
// parameter names are case-insensitive.
function acceptsGzip(header) {
  if (!header) return false;
  let star = null;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName.trim().toLowerCase();
    const q = params.map((p) => p.trim()).find((p) => /^q\s*=/i.test(p));
    const refused = q !== undefined && Number(q.slice(q.indexOf('=') + 1).trim()) === 0;
    if (name === 'gzip') return !refused;
    if (name === '*') star = !refused;
  }
  return star === true;
}

function createHandler(service, { bodyCacheTtlMs = 0, bodyCacheMaxEntries = 256 } = {}) {
  // Serialized bodies of complete payloads, so a cache hit skips
  // shaping, JSON encoding and compression. Partial payloads are
  // never stored: the next request must be free to complete them.
  const bodies = new Map(); // id -> { plain, gzipped, until }

  // Expired bodies are removed, not left to occupy LRU slots until
  // they happen to be evicted or overwritten.
  const pruneBodies = () => {
    const now = Date.now();
    for (const [id, entry] of bodies) if (now >= entry.until) bodies.delete(id);
  };

  function send(req, res, startedAt, code, plain, gzipped, cached, extraHeaders) {
    if (res.destroyed || res.writableEnded) return;
    const useGzip = gzipped && acceptsGzip(req.headers['accept-encoding']);
    const body = useGzip ? gzipped : plain;
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      // The payload carries expiring, network-bound URLs; no
      // intermediary or browser may store and replay it.
      'Cache-Control': 'no-store',
      'X-Cache': cached ? 'HIT' : 'MISS',
      'Content-Length': body.length,
      ...extraHeaders,
    };
    headers['Vary'] = 'Accept-Encoding';
    if (useGzip) headers['Content-Encoding'] = 'gzip';
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    headers['X-Response-Time'] = `${ms.toFixed(1)}ms`;
    res.writeHead(code, headers);
    res.end(body);
  }

  async function sendJson(req, res, startedAt, code, obj, cached, extraHeaders) {
    const plain = Buffer.from(JSON.stringify(obj));
    // Async gzip: the sync variant blocks the event loop for every
    // response, which adds up exactly when bursts arrive.
    let gzipped = null;
    if (plain.length >= GZIP_MIN_BYTES && acceptsGzip(req.headers['accept-encoding'])) {
      // Compression is an optimization, never a failure mode: a
      // gzip error falls back to the plain body.
      gzipped = await gzip(plain).catch(() => null);
    }
    send(req, res, startedAt, code, plain, gzipped, cached, extraHeaders);
    return { plain, gzipped };
  }

  return async function handleRequest(req, res) {
    const startedAt = process.hrtime.bigint();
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
      const q = req.url.indexOf('?');
      const pathname = q === -1 ? req.url : req.url.slice(0, q);
      if (pathname !== '/api/stream') throw httpError(404, 'not found');
      if (req.method !== 'GET') throw httpError(405, 'method not allowed', { Allow: 'GET' });

      const id = q === -1 ? null : new URLSearchParams(req.url.slice(q + 1)).get('id');
      if (!id) throw httpError(400, 'usage: GET /api/stream?id=VIDEO_ID');
      if (!videoIdRe.test(id)) throw httpError(400, 'invalid video id');

      const stored = bodies.get(id);
      if (stored && Date.now() < stored.until) {
        bodies.delete(id); // re-insert as the newest entry
        bodies.set(id, stored);
        send(req, res, startedAt, 200, stored.plain, stored.gzipped, true);
        return;
      }
      if (stored) bodies.delete(id); // expired: do not leave it behind

      const { payload, cached, complete } = await service.getStreams(id, { signal: controller.signal });
      let { plain, gzipped } = await sendJson(req, res, startedAt, 200, payload, cached);
      // Only an all-fresh payload is stored: its URLs were minted
      // just now, so the body TTL and the URL lifetime start
      // together. Storing a payload assembled from cached sources
      // would restart the TTL on already-aged URLs and could serve
      // them past their expiry.
      if (complete && !cached && bodyCacheTtlMs > 0) {
        // The stored copy carries both forms regardless of what this
        // client accepted.
        if (!gzipped && plain.length >= GZIP_MIN_BYTES) gzipped = await gzip(plain).catch(() => null);
        pruneBodies();
        bodies.delete(id);
        bodies.set(id, { plain, gzipped, until: Date.now() + bodyCacheTtlMs });
        while (bodies.size > bodyCacheMaxEntries) {
          bodies.delete(bodies.keys().next().value);
        }
      }
    } catch (e) {
      // A disconnected client gets no answer; there is nobody to
      // read one, and writing to the dead socket only errors.
      if (controller.signal.aborted || isAbortError(e)) return;
      const code =
        Number.isInteger(e?.code) && e.code >= 400 && e.code <= 599 ? e.code : 500;
      await sendJson(
        req,
        res,
        startedAt,
        code,
        { error: code === 500 ? 'internal error' : e.message || 'error' },
        e.cached === true,
        e.headers
      );
    }
  };
}

module.exports = { createHandler };
