'use strict';
// Throw contract: thrown values are Errors (abortError's
// DOMException excepted), so callers read code/name/message
// directly. httpError carries the outward status and any
// headers that status requires (Allow on a 405).
//
// Fields an error may carry between layers, each written by
// its owning layer only:
// - code / headers: httpError, at creation. The outward
//   status; app.js answers 500 for anything without an
//   integer code in 400..599 (isHttpError). decode.js
//   instead sets a string code naming the decode failure
//   kind (player.js branches on DECODE_TOO_LARGE); it is not an
//   outward status and isHttpError is false for it.
// - upstreamStatusCode (403/429): player.js, marking an
//   HTTP-level refusal whose outward answer stays 502.
// - localResourceFailure: player.js, marking the in-flight
//   decoded-budget failure. The outward answer stays 502,
//   but service.js records no failure-cache entry for it and
//   keeps it out of the cooldown count: a local
//   resource bound says nothing about the route.
// - restricted ('age'/'region'): service.js playability
//   classification.
// - sessionUsed: service.js, for background replacement;
//   stripped before the error is retained or surfaced.
// - failedAt / fromFailureCache: service.js failure-cache
//   bookkeeping. A failure-cache hit is a fresh error
//   carrying code/message/upstreamStatusCode/restricted
//   copied from the stored one, never the stored object.
// - cached: service.js, whether every answer came from
//   cache; read by app.js for X-Cache.
// Only isHttpError failures enter the failure cache, and
// localResourceFailure never does: an internal error without
// an outward status surfaces as itself and is never replayed
// from the cache.
const httpError = (code, message, headers) =>
  Object.assign(new Error(message), { code, ...(headers ? { headers } : {}) });
const isHttpError = (e) =>
  Number.isInteger(e?.code) && e.code >= 400 && e.code <= 599;

// Disconnect aborts are identified by name alone, never by HTTP
// code, so no layer mistakes one for an upstream answer worth
// caching. Any error bearing the name counts, ours or foreign.
const abortError = () => new DOMException('client disconnected', 'AbortError');
const isAbortError = (e) => e?.name === 'AbortError';

module.exports = { httpError, isHttpError, abortError, isAbortError };
