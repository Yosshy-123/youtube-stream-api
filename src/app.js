'use strict';
// HTTP layer: routing, input validation, JSON/gzip responses,
// the serialized-body cache, and disconnect detection.

const zlib = require('node:zlib');
const { httpError, isHttpError } = require('./errors');
const { createTtlCache } = require('./cache');
const { raceAbort } = require('./async');
const { nowMs } = require('./clock');

// Unknown query parameters are ignored, a percent-encoded
// id name among them; exactly one id parameter, spelled
// plainly, names the video. A duplicated id is ambiguous
// and a percent-encoded id value is not decoded: both 400.
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
function videoIdOf(query) {
  let id = null;
  for (const part of query.split('&')) {
    if (part !== 'id' && !part.startsWith('id=')) continue;
    if (id !== null) return null;
    id = part.slice(3);
  }
  return id !== null && VIDEO_ID_RE.test(id) ? id : null;
}

// Below this, gzip is not attempted (design choice). Level 1
// likewise: speed over ratio (design choice).
const GZIP_MIN_BYTES = 1_024;
const GZIP_LEVEL = 1;
// Admission for compression work: at most this many zlib jobs
// are submitted at once (design choice); past it, further
// work would only queue behind them while retaining its
// input and output. A caller that finds no slot is answered
// with the plain body at once instead of queueing (design
// choice: plain is a legal answer to a gzip-accepting
// request, and waiting would trade latency for bandwidth).
// A stored body whose compression was turned away is retried
// on a later hit.
const GZIP_MAX_CONCURRENT = 4;

// Admission for handler executions (design choice): at most
// this many fully received requests are inside the handler at
// once, bounding the handler, coalescing and upstream-queue
// state they retain between them, however many connections
// or pipelined requests state them. Past it, a request is
// answered 503 at once and its connection closes, so
// requests pipelined behind it are discarded unhandled
// (server.js) instead of queueing retained state behind a
// stalled earlier response. An execution ends only when its
// answer has flushed to the socket or the connection has
// closed, not when the answer is handed to the response:
// handed off, a body queued in Node's pipeline behind a
// client that stops reading is retained just the same, so
// ending there would let pipelined followers mint further
// retained bodies without bound. Holding the slot to the
// flush bounds retained handler answer bodies to this many,
// with no separate byte cap; the fixed small closing answers
// outside admission (the 503 itself, server.js's 417 and raw
// answers) are one per closing connection. The cost is that
// a slow reader holds its slot until it reads, disconnects,
// or server.js's settle bound destroys its socket, and new
// requests are turned away meanwhile.
const MAX_CONCURRENT_HANDLERS = 128;

// Accept-Encoding (RFC 9110): a list of codings, each with an
// optional q weight. Only gzip and "*" are read; an explicit
// gzip entry decides over "*". A refusal is never overwritten
// by a later acceptance of the same token, so a repeated
// entry cannot undo q=0. The weight grammar is read exactly
// as stated -- q= followed by a qvalue (0 to 1, at most three
// decimals) -- and an entry carrying anything else (another
// parameter, a repeated q, a malformed weight) is refused as
// an entry, rather than guessing at its meaning: a refused
// gzip entry does not accept gzip, a refused "*" entry does
// not override an explicit gzip acceptance, and entries for
// other codings are ignored. This
// decides gzip only; it does not implement a 406 for a
// request that also refuses identity.
const QVALUE_RE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;
function acceptsGzip(header) {
  if (!header) return false;
  const acceptedBy = {};
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.split(';');
    const name = rawName.trim().toLowerCase();
    if (name !== 'gzip' && name !== '*') continue;
    const match = params.length === 1 ? /^\s*q=([^\s]+)\s*$/i.exec(params[0]) : null;
    const accepted = params.length === 0 ||
      (match !== null && QVALUE_RE.test(match[1]) && Number(match[1]) > 0);
    acceptedBy[name] = (acceptedBy[name] ?? true) && accepted;
  }
  return acceptedBy.gzip ?? acceptedBy['*'] ?? false;
}

// Headers for every generated JSON response, in one place so
// the handler and server.js's raw socket answers cannot drift.
// All four options are stated at the direct call sites.
function jsonResponseHeaders(
  startedAt,
  bodyLength,
  { cached, gzipped, closeConnection, allowGet }
) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    // Expiring URLs: nothing may store and replay this payload.
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Cache': cached ? 'HIT' : 'MISS',
    'Content-Length': bodyLength,
    Vary: 'Accept-Encoding',
  };
  if (gzipped) headers['Content-Encoding'] = 'gzip';
  if (closeConnection) headers.Connection = 'close';
  // The one Allow this API ever states: GET is the only
  // method the endpoint (and the raw CONNECT answer) allows.
  if (allowGet) headers.Allow = 'GET';
  headers['X-Response-Time'] =
    `${(Number(process.hrtime.bigint() - startedAt) / 1_000_000).toFixed(1)}ms`;
  return headers;
}

function createHandler(service, { bodyCacheMaxEntries: maxEntries, bodyCacheMaxCharge: maxCharge }) {
  // Serialized bodies: a hit skips shaping, and skips encoding
  // only for a form already made. The gzipped form is built
  // lazily through one shared promise (gzippedForm below), so
  // the first gzip caller for a stored body may still wait for
  // that one compression, unless admission turns it away or
  // the form was already dropped as over the whole budget, in
  // which case the plain body serves. A fresh body is stored
  // before its gzip wait and compresses through the same
  // gzippedForm, so fresh and hit callers share one retained
  // form. A body that is not stored (no deadline, over the
  // whole budget, or superseded) compresses on the entry its
  // payload carries (serializePayload below), so the coalesced
  // callers sharing that payload share the form and the
  // in-flight promise, retained only while the payload lives.
  // An error body shares its forms by identity instead
  // (the catch below): coalesced callers hold the one error
  // object, and a surfaced failure record's identity is
  // carried on each round's fresh error, so a failure-cache
  // replay shares the forms made for that record.
  // The deadline and round sequence are service.js's, stored
  // exactly as given in cache.js's one cache: the deadline
  // is the entry expiry -- serialization and gzip time count
  // against it -- and the round sequence its order, so only
  // a strictly newer round replaces a stored body. It is
  // charged over the retained forms as one array value
  // (cache.js); that charge is counted size, not a heap
  // measure -- the entry object and a compression still in
  // flight are outside it (admission bounds how many
  // compressions are in flight, not their byte size). A made
  // gzipped form joins the charge when it lands and the entry
  // is still stored (rechargeBody); a form that cannot join
  // it is cleared from the entry, so only a waiter already
  // holding it for its own response retains it, never the
  // cache.
  const bodies = createTtlCache({ maxEntries, maxCharge });
  let gzipActive = 0;
  const retainedForms = (entry) =>
    entry.gzipped ? [entry.plain, entry.gzipped] : [entry.plain];
  const rechargeBody = (id, entry) => {
    if (bodies.recharge(id, entry, retainedForms(entry))) return;
    // Refused: the gzipped form drops either way, so it
    // never stays on the entry as if charged or keeps the
    // buffer alive uncharged. The entry remembers the form
    // does not fit, unconditionally. A still-standing entry
    // was refused for size -- plain plus gzipped over the
    // whole budget, where the plain body alone stands, as
    // an over-budget body is not stored at all -- and its
    // plain body and the budget never
    // change, so a later gzip caller serves the plain body
    // instead of deterministically re-compressing and
    // dropping the form again. A not-standing entry is
    // never drawn again, so the flag on it is
    // unobservable, and no peek re-judges standing here:
    // an expired entry such a peek would have dropped is
    // dropped by the next sweep or get with the same
    // result. A failed compression remembers nothing and
    // is retried.
    entry.gzipped = null;
    entry.gzipDoesNotFit = true;
  };

  // Send one answer and settle when it has flushed
  // ('finish') or the connection has closed under it
  // ('close'), whichever first: the admission slot above is
  // held to that settle, so a body retained in Node's
  // pipeline queue behind a stalled reader still counts.
  // A response already destroyed or ended settles at once,
  // writing nothing. The listeners register before end(), so
  // neither settle can pass unheard.
  async function send(res, startedAt, code, plain, gzipped, { gzipAccepted, closeConnection }, cached) {
    if (res.destroyed || res.writableEnded) return;
    const useGzip = gzipped !== null && gzipAccepted;
    const body = useGzip ? gzipped : plain;
    res.writeHead(code, jsonResponseHeaders(startedAt, body.length, {
      cached,
      gzipped: useGzip,
      closeConnection,
      allowGet: code === 405,
    }));
    await new Promise((resolve) => {
      const done = () => {
        res.removeListener('finish', done);
        res.removeListener('close', done);
        resolve();
      };
      res.once('finish', done);
      res.once('close', done);
      res.end(body);
    });
  }

  // The one entry shape every gzipped form rides on: a
  // stored body, an error body, or an unstored body shared
  // by its payload's callers. gzipDoesNotFit starts false
  // on every entry (a replacement stored body may fit
  // where its predecessor did not) and is set only by
  // rechargeBody; error and unstored entries never set it.
  const formEntry = (plain) => ({
    plain,
    gzipped: null,
    gzippedPromise: null,
    gzipDoesNotFit: false,
  });

  // The gzipped form of an entry, made lazily and shared:
  // concurrent callers await the one promise -- joining it
  // spends no admission slot -- and the landed form is
  // handed to onLanded once, here, whoever started it
  // (rechargeBody for a stored body; nothing for an error
  // or unstored body, whose form the entry itself retains).
  // Returns the form in hand even when onLanded drops it
  // from the entry (a stored form over the whole budget, or
  // evicted, replaced or expired while compressing), so a
  // caller that waited can serve it -- the first caller of
  // an over-budget form included, and a hit subject to its
  // re-check below. Admission turning the work away is a
  // synchronous null: no wait happened, so the caller
  // answers plain at once. Compression failing is a
  // promise resolving null: the caller did wait. Either
  // way the plain body serves, and a later caller retries
  // unless the form does not fit. No successor can stand
  // at the finally -- joiners join, only it clears -- so
  // its clearing of gzippedPromise is unconditional.
  function gzippedForm(entry, onLanded) {
    if (entry.gzipped) return entry.gzipped;
    if (entry.gzippedPromise) return entry.gzippedPromise;
    if (gzipActive >= GZIP_MAX_CONCURRENT) return null;
    gzipActive++;
    return entry.gzippedPromise = (async () => {
      try {
        const landed = await new Promise((resolve) =>
          zlib.gzip(entry.plain, { level: GZIP_LEVEL }, (e, out) => resolve(e ? null : out))
        );
        if (landed) {
          entry.gzipped = landed;
          onLanded?.();
        }
        return landed;
      } finally {
        gzipActive--;
        entry.gzippedPromise = null;
      }
    })();
  }

  // Whether gzip is wanted for an entry: accepted,
  // at/over the threshold, and not known not to fit the
  // whole budget. gzippedIfWanted and the stored hit's
  // wait judgment share this one predicate.
  const wantsGzip = (entry, gzipAccepted) =>
    gzipAccepted && !entry.gzipDoesNotFit && entry.plain.length >= GZIP_MIN_BYTES;
  // The gzipped form when wanted, else a synchronous
  // null, as admission's refusal is. Callers wait only
  // on a promise: awaiting a form in hand or a
  // synchronous null would yield past the state already
  // judged, for no compression at all.
  const gzippedIfWanted = (entry, gzipAccepted, onLanded) =>
    wantsGzip(entry, gzipAccepted) ? gzippedForm(entry, onLanded) : null;

  // Coalesced callers share one payload object; serialize
  // once. Synchronous on purpose: the plain body exists on
  // return, so the handler stores it before any gzip wait
  // and a repeat request hits it instead of starting a
  // second round. The forms are themselves the entry an
  // unstored body's gzipped form rides on: the payload's
  // callers share that form exactly as an error's callers
  // share theirs, and the WeakMap retains both forms only
  // while the payload lives -- a later round builds a
  // fresh payload, so nothing is retained across rounds.
  const serialized = new WeakMap();
  function serializePayload(payload) {
    const forms = serialized.get(payload);
    if (forms) return forms;
    const entry = formEntry(Buffer.from(JSON.stringify(payload)));
    serialized.set(payload, entry);
    return entry;
  }

  // Coalesced callers share one error object, as they share
  // one payload: its plain body is serialized once and its
  // gzipped form made once through gzippedForm, so a caller
  // joining the in-flight compression waits for it without
  // an admission slot, a caller admission turns away
  // answers plain, and a failed compression is recorded
  // nowhere and retried by a later caller. The forms ride
  // in a WeakMap keyed by identity: the failure record
  // service.js states on a surfaced failure's error, else
  // the error itself. A record's forms live as long as the
  // record does, so a failure-cache replay -- a fresh
  // error over the standing record -- answers from the
  // forms made when an answer first surfaced that record;
  // distinct records and distinct recordless errors never
  // share a form. The retained forms stand outside the
  // failure cache's counted-size charge
  // (docs/architecture.md, Failure cache budget). A form
  // key that is not a non-null object -- a non-object
  // error, say -- is not stored in the WeakMap (the catch
  // below): its entry is one-off, rebuilt on every answer
  // and, for a 500, logged on every answer too. X-Cache is
  // read from the error on every answer, outside the
  // shared forms, as a replay's cached judgment is its
  // own round's.
  const errorBodies = new WeakMap();
  let activeHandlers = 0;

  return async function handleRequest(req, res) {
    const startedAt = process.hrtime.bigint();
    // An unread body must not be left for the parser to read as
    // the next request. This is a safety disposition, not a
    // numeric reading: any Transfer-Encoding, and any
    // Content-Length other than absent or all zeros, declares a
    // body and closes the connection after the response. An
    // empty Content-Length on the wire is rejected by the HTTP
    // parser (400, connection closed) before this handler runs;
    // the empty value is still not absent or all zeros here. No
    // spelling is read as a number here.
    const headers = req.headers;
    const closeConnection =
      headers['transfer-encoding'] !== undefined ||
      (headers['content-length'] !== undefined &&
        !/^0+$/.test(headers['content-length']));
    // One gzip judgment for every response this handler
    // sends, routing errors included; their fixed bodies are
    // below the gzip threshold, so they answer plain either
    // way, by size rather than by a separate rule.
    const gzipAccepted = acceptsGzip(headers['accept-encoding']);
    const sendOptions = { gzipAccepted, closeConnection };
    if (closeConnection) res.shouldKeepAlive = false;
    if (activeHandlers >= MAX_CONCURRENT_HANDLERS) {
      // Judged synchronously, before any wait, so server.js
      // marks the connection closing before a pipelined
      // follower is handled. The fixed body is below the
      // gzip threshold and answers plain.
      res.shouldKeepAlive = false;
      const body = Buffer.from(JSON.stringify({ error: 'server busy', code: 'server_busy' }));
      await send(res, startedAt, 503, body, null,
        { gzipAccepted, closeConnection: true }, false);
      return;
    }
    activeHandlers++;
    // One disconnect rejects only its own wait; the shared
    // round aborts only when its last subscriber disconnects.
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    // A gzip wait ends at disconnect like the service wait:
    // the shared compression runs on for its other waiters
    // and its landed form is retained as usual, but this
    // handler's admission slot frees at the disconnect, not
    // at the compression's landing. A form in hand or a
    // synchronous null is not waited on at all.
    const awaitGzipForm = (form) =>
      form instanceof Promise ? raceAbort(form, controller.signal) : form;
    try {
      // Only the plain origin form names the endpoint.
      if (req.url !== '/api/stream' && !req.url.startsWith('/api/stream?')) {
        throw httpError(404, 'not found', { errorCode: 'not_found' });
      }
      if (req.method !== 'GET') throw httpError(405, 'method not allowed', { errorCode: 'method_not_allowed' });

      const query = req.url.slice('/api/stream?'.length);
      const id = videoIdOf(query);
      if (id === null) {
        throw httpError(
          400,
          query === ''
            ? 'usage: GET /api/stream?id=VIDEO_ID'
            : 'invalid video id',
          { errorCode: 'invalid_video_id' }
        );
      }
      const storedEntry = bodies.getEntry(id);
      if (storedEntry) {
        const stored = storedEntry.value;
        if (stored.gzipped || !wantsGzip(stored, gzipAccepted)) {
          await send(res, startedAt, 200, stored.plain, stored.gzipped, sendOptions, true);
          return;
        }
        const form = gzippedForm(stored, () => rechargeBody(id, stored));
        if (form === null) {
          // Admission turned it away: no wait happened,
          // so no re-check -- the plain body answers at
          // once, even at the deadline boundary.
          await send(res, startedAt, 200, stored.plain, null, sendOptions, true);
          return;
        }
        const landed = await raceAbort(form, controller.signal);
        // Re-check what stands after the wait (the lookup
        // itself drops an expired entry, so a held entry
        // is live). A different body standing then answers
        // this hit as a HIT, from its gzipped form if one
        // is already made and otherwise plain, without a
        // second gzip wait: falling through would re-ask
        // the service beside a body already standing. With
        // no different body standing, eviction alone does not
        // divert -- the deadline is the freshness
        // judgment -- and only a passed deadline falls
        // through to the service rather than answer with
        // an expired body. The landed form in hand is
        // served even when the cache did not retain it; a
        // failed compression serves the plain body.
        const held = bodies.getEntry(id)?.value;
        if (held !== undefined && held !== stored) {
          await send(res, startedAt, 200, held.plain, held.gzipped, sendOptions, true);
          return;
        }
        if (nowMs() < storedEntry.expiresAt) {
          await send(res, startedAt, 200, stored.plain, landed, sendOptions, true);
          return;
        }
      }

      const { payload, cached, bodyCacheUntilAt, roundSeq } =
        await service.getStreams(id, { signal: controller.signal });
      const forms = serializePayload(payload);
      const plain = forms.plain;
      // Stored before the gzip wait, which does not extend
      // the deadline; a null deadline stores nothing. A
      // caller whose plain body already stands stored -- a
      // coalesced caller of the round that stored it,
      // sharing its plain Buffer by identity -- skips the
      // store attempt and serves from the standing entry,
      // without extending its deadline to this round's, so
      // the next request past that deadline re-asks. At the
      // same round sequence it cannot replace that entry
      // either, and the attempt would only sweep expired
      // entries again -- they are swept at the next actual
      // insertion, or at a recharge that passes the
      // standing-value and whole-budget checks; a
      // turned-away recharge sweeps nothing. The peek
      // refreshes no recency, as the turned-away attempt
      // did not either.
      let standing = null;
      if (bodyCacheUntilAt !== null) {
        const peeked = bodies.peekEntry(id)?.value;
        if (peeked && peeked.plain === plain) {
          standing = peeked;
        } else {
          // A body over the whole budget, or not from a
          // strictly newer round than the stored one, is
          // served, not stored (cache.js's disposition).
          const entry = formEntry(plain);
          const { stored } = bodies.set(id, entry, {
            storedAt: nowMs(),
            expiresAt: bodyCacheUntilAt,
            order: roundSeq,
            chargeValue: retainedForms(entry),
          });
          standing = stored ? entry : null;
        }
      }
      // The standing entry holding this same plain body
      // holds this body's retained form too. Otherwise
      // (no deadline, this body over the whole budget, or
      // a different body standing) the payload's shared
      // entry carries the form: joining its in-flight
      // compression spends no admission slot, a caller
      // admission turns away answers plain, and a later
      // caller sharing the payload retries, as on the
      // error path.
      const form = standing
        ? gzippedIfWanted(standing, gzipAccepted, () => rechargeBody(id, standing))
        : gzippedIfWanted(forms, gzipAccepted);
      const gzipped = await awaitGzipForm(form);
      await send(res, startedAt, 200, plain, gzipped, sendOptions, cached);
    } catch (e) {
      if (controller.signal.aborted) return;
      const code = isHttpError(e) ? e.code : 500;
      // The identity the shared forms key on (above): the
      // stated failure record, else the error itself.
      const formKey = e?.failureRecord ?? e;
      // The fixed 500 answer names no cause, so record the
      // error; the shared entry below suppresses coalesced repeats.
      if (code === 500 && !errorBodies.has(formKey)) console.error(e);
      try {
        let entry = errorBodies.get(formKey);
        if (!entry) {
          entry = formEntry(Buffer.from(JSON.stringify({
            error: code === 500 ? 'internal error' : e.message,
            code: code === 500 ? 'internal_error' : e.errorCode ?? 'upstream_error',
          })));
          if (formKey !== null && typeof formKey === 'object') {
            errorBodies.set(formKey, entry);
          }
        }
        const form = gzippedIfWanted(entry, gzipAccepted);
        const gzipped = await awaitGzipForm(form);
        await send(res, startedAt, code, entry.plain, gzipped, sendOptions,
          e?.cached);
      } catch {
        // A disconnect during the error answer's gzip wait
        // is not a failed answer: the connection is already
        // gone and the slot frees with this return.
        if (controller.signal.aborted) return;
        // No second answer exists; destroy the connection so a
        // half-sent response is not reused. (Gzip failure is
        // not this path: it answers plain.)
        res.destroy();
      }
    } finally {
      activeHandlers--;
    }
  };
}

module.exports = { createHandler, jsonResponseHeaders };
