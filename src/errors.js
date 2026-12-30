'use strict';
// Failure records and the errors that surface them.
//
// A route failure travels between layers as one explicit
// record, created whole by its owning layer and never
// extended afterwards:
//   { code, message, upstreamStatusCode, restricted,
//     localResourceFailure }
// - code / message: the outward status and text. app.js
//   answers 500 for anything without an integer code in
//   400..599 and a string message (isHttpError).
// - upstreamStatusCode (403/429 or null): player.js, marking
//   an HTTP-level refusal whose outward answer stays 502.
// - restricted ('age'/'region' or null): route.js
//   playability classification.
// - localResourceFailure: player.js, marking the in-flight
//   decoded-budget failure. The outward answer stays 502,
//   but no failure-cache entry is recorded for it, it stays
//   out of the cooldown count, and service.js spends no
//   additional fetch after one: a local resource bound says
//   nothing about the route, and more fetching is the load
//   it bounds.
// Everything else a round knows about a failure — the session
// it used, when it failed, whether it replayed from the
// failure cache — rides beside the record in the round's own
// outcome object (route.js), never on the record, so the
// failure cache retains the record alone and nothing is
// stripped before retention or surfacing.
//
// Only a record with an outward status enters the failure
// cache, and a localResourceFailure record never does: an
// internal error without an outward status surfaces as itself
// and is never replayed from the cache. The one stated
// exception is player.js's session-resolution timeout: its
// deadline passed while the session was still unresolved, so
// no player request was spent and it says nothing about the
// route. It states sessionResolutionTimeout at creation and
// failureRecordOf gives it no record — the no-status
// disposition (nothing recorded, no body stored, fallback
// fetches continue, unlike a local-resource failure) — while
// the error itself, a 502, surfaces if it is the one selected.
//
// httpError is a real Error carrying the outward code and
// message, plus the details its creator states at creation:
// player.js's upstreamStatusCode / localResourceFailure /
// sessionResolutionTimeout above. cached (all answers from
// cache, read by app.js for X-Cache) is stated at creation
// in service.js, and assigned onto internal errors there
// on shaping throws. No headers ride
// on it: app.js derives Allow from the 405 itself. decode.js
// instead sets the string code DECODE_TOO_LARGE on its byte-cap
// failure (player.js branches on it); it is not an outward
// status and isHttpError is false for it.
const failureRecord = (
  code,
  message,
  { upstreamStatusCode = null, restricted = null, localResourceFailure = false } = {}
) => ({ code, message, upstreamStatusCode, restricted, localResourceFailure });

const httpError = (code, message, details = {}) =>
  Object.assign(new Error(message), { code, ...details });

// The record a thrown HTTP-shaped error states, or null for
// an internal error and for a session-resolution timeout
// (above). The one translation at the player boundary:
// player.js throws httpError stating only an upstream status
// code, a local-resource failure or a session-resolution
// timeout beside the outward status, so those are the only
// fields read here — a restriction is route.js's
// classification, created as a record directly, and no thrown
// error states one.
const failureRecordOf = (e) =>
  isHttpError(e) && e.sessionResolutionTimeout !== true
    ? failureRecord(e.code, e.message, {
        upstreamStatusCode: e.upstreamStatusCode,
        localResourceFailure: e.localResourceFailure === true,
      })
    : null;

// The outward shape app.js can answer as stated: an integer
// code in 400..599 and a string message. Anything else -- a
// missing or non-string message included -- is internal, so
// it surfaces as the fixed 500 body instead of a body built
// from a value JSON cannot state.
const isHttpError = (e) =>
  Number.isInteger(e?.code) &&
  e.code >= 400 &&
  e.code <= 599 &&
  typeof e.message === 'string';

// Disconnect aborts are identified by name alone, never by HTTP
// code, so no layer mistakes one for an upstream answer worth
// caching. Any error bearing the name counts, ours or foreign.
const abortError = () => new DOMException('client disconnected', 'AbortError');
const isAbortError = (e) => e?.name === 'AbortError';

module.exports = {
  failureRecord,
  httpError,
  failureRecordOf,
  isHttpError,
  abortError,
  isAbortError,
};
