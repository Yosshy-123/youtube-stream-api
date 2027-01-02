'use strict';
// One route's player fetch, with the fetch-result and
// failure caches. Attempts resolve to one outcome record
// for success and for every failure caught at the fetch
// boundary below, created whole here and never extended
// afterwards:
//
//   { ok: true, data, cached, fetchedAt, cacheExpiresAt,
//     urlBoundUntilAt, groups }
//   { ok: false, record, error, sessionUsed, failedAt,
//     fromFailureCache }
//
// The fetch boundary is the fetchPlayer call: a throw from
// it stating an outward status becomes that status's record
// (errors.js's failure record; a session-resolution timeout
// excepted, below), and any other throw
// from it — an abort, a session-provider failure, a
// session-resolution timeout (errors.js), or a route-level
// internal error inside the player fetch —
// becomes a no-status failure: record null, with error
// carrying the thrown value itself. service.js ranks a
// no-status failure below every known status other than
// 404, and a usable sibling can hide it in a partial
// result; the original error throws there only if that
// outcome is the one selected to surface. An internal
// error outside the boundary — in the cache lookups, or in
// judging or storing a returned answer — throws out of
// fetchRoute; service.js lands it as the same no-status
// outcome, so where in the attempt it happened does not
// decide between a partial result and a 500. sessionUsed rides
// beside the record, for background replacement, so the
// failure cache retains the record alone. A failure-cache
// hit replays the stored record with its original failure
// moment; it earns no background replacement.
//
// Non-OK, OK-but-unusable and wrong-video (missing videoId
// is not a mismatch) answers are failures, never cached
// successes. Only validated answers enter the fetch-result
// cache. Both caches are cache.js's one cache; the failure
// cache is charged over the record's retained strings
// (message, restriction kind, error code), never truncated.
//
// A known-only attempt (service.js's send gates) reads the
// two caches in the same order and resolves to null where
// neither stands: it never resolves a session and never
// sends, so an entry lapsing between a gate judgment and
// the attempt cannot turn the read into a send.

const CLIENTS = require('./clients');
const { nowMs } = require('./clock');
const { failureRecord, failureRecordOf } = require('./errors');
const { raceAbort } = require('./async');
const {
  streamGroups,
  expiresInSecondsOf,
  cacheablePlayerResponse,
} = require('./streams');

const cacheKey = (clientKey, id) => `${clientKey}:${id}`;

// Restriction classification is uniform: on any non-OK
// status, an age-restriction status or age wording in the
// reason is an age restriction (403), and region wording is
// a region restriction (404); age is judged first. Without
// restriction wording, known-unplayable is 404 and
// LOGIN_REQUIRED is a refusal (403). Any other/missing
// status is unknown: a plain 502 failure, never counts
// toward gone and earns no session replacement or cooldown
// tally.
const KNOWN_UNPLAYABLE_STATUSES = new Set([
  'UNPLAYABLE',
  'ERROR',
  'LIVE_STREAM_OFFLINE',
]);
const AGE_STATUSES = new Set(['AGE_VERIFICATION_REQUIRED', 'CONTENT_CHECK_REQUIRED']);
// Matched as stated: lower-casing a copy would allocate and
// scan the whole text first. The wording is English because
// clients.js sends hl=en; changing that locale without
// changing these patterns silently unclassifies restrictions.
const AGE_REASON_RE = /confirm your age|age-restricted|inappropriate/i;
const REGION_REASON_RE = /in your country|in your region|region-restricted/i;
// The stated bot-check wording, as measured on a
// LOGIN_REQUIRED answer; no other spelling of it is read,
// and on any other status it does not name the error code
// (the outward status there is that status's own, so a
// bot_check code would not carry the documented 403).
const BOT_REASON_RE = /confirm you’re not a bot/i;

// One server-log line per fresh upstream failure answer of
// the two kinds below: the route, the playability status
// and reason (quoted and capped below), or the HTTP
// status of a 403/429 answer. The outward answer does
// not carry this; it is the observation record
// classification wording is judged from.
// Status and reason are quoted, so a stated newline
// cannot forge a second log line, but each quote carries
// at most the first LOG_QUOTE_CAP UTF-16 code units of
// the stated value (design choice), capped before
// escaping: a stated value can run to the upstream
// response byte cap, and one multi-megabyte log line
// stalls log ingestion. Measured statuses and reasons are
// under 100 characters, so the cap leaves every measured
// value whole; a longer value is quoted only to the cap
// and its full stated length follows the quote, so the
// truncation is stated, never silent, and the escaped
// quote itself can run past the cap. JSON.stringify
// alone leaves DEL, the C1 controls, the line/paragraph
// separators and format characters (bidi controls
// included) raw, so those
// are escaped too, as in scripts/check-version-bump.js's
// log sanitizer: the quoted text stays on one line, with
// no terminal control or format-character reordering in
// it.
const LOG_QUOTE_CAP = 256;
const quoteForLog = (value) =>
  JSON.stringify(value.slice(0, LOG_QUOTE_CAP)).replace(
    /[\u007f-\u009f\u034f\u2028\u2029\p{Cf}]/gu,
    (ch) => {
      const cp = ch.codePointAt(0);
      return cp > 0xffff
        ? `\\u{${cp.toString(16)}}`
        : `\\u${cp.toString(16).padStart(4, '0')}`;
    }
  );
const quotedFieldForLog = (name, value) =>
  `${name}=${quoteForLog(value)}` +
  (value.length > LOG_QUOTE_CAP ? ` ${name}Chars=${value.length}` : '');
const logUpstreamFailure = (clientKey, fields) =>
  console.error(`upstream failure route=${clientKey} ${fields}`);

function createRouteFetcher({ fetchPlayer, cache, failures }) {
  // A success deletes a failure that does not postdate it: a
  // late-landing older round must not delete a newer standing
  // failure. At an equal moment the success wins, as it does
  // when a failure insert judges against a standing success.
  const deleteFailureUpTo = (key, time) => {
    const entry = failures.peekEntry(key);
    if (entry && entry.storedAt <= time) failures.deleteIf(key, entry.value);
  };

  const failed = (record, error, sessionUsed, failedAt, fromFailureCache) => ({
    ok: false,
    record,
    error,
    sessionUsed,
    failedAt,
    fromFailureCache,
  });
  const succeeded = (data, cached, fetchedAt, cacheExpiresAt, expiresInSeconds, groups) => ({
    ok: true, data, cached, fetchedAt, cacheExpiresAt,
    urlBoundUntilAt: fetchedAt + expiresInSeconds * 1_000, groups,
  });

  async function fetchRoute(
    id,
    clientKey,
    ensureSession,
    { signal, bypassFailureCache, priorityLane, knownOnly = false }
  ) {
    const key = cacheKey(clientKey, id);
    const hit = cache.getEntry(key);
    if (hit) {
      deleteFailureUpTo(key, hit.storedAt);
      return succeeded(hit.value, true, hit.storedAt, hit.expiresAt,
        expiresInSecondsOf(hit.value), streamGroups(hit.value));
    }
    const entry = bypassFailureCache ? undefined : failures.getEntry(key);
    if (entry) return failed(entry.value, null, null, entry.storedAt, true);
    if (knownOnly) return null;
    // Resolves inside the limiter job, not at queue time, so a
    // queued round runs on the session current at its start. A
    // queue-dropped job resolves nothing; disconnect does not
    // cancel a shared resolution.
    let session = null;
    let fetchedAt = null;
    const resolveSession = async () => {
      session = await raceAbort(ensureSession(), signal);
      // No URL is minted during resolution, so that wait counts
      // against neither URL lifetime nor cooldown freshness.
      fetchedAt = nowMs();
      return session;
    };
    let data;
    try {
      data = await fetchPlayer(id, CLIENTS[clientKey], resolveSession, { signal, priorityLane });
    } catch (e) {
      const record = failureRecordOf(e);
      if (record?.upstreamStatusCode) {
        logUpstreamFailure(clientKey, `http=${record.upstreamStatusCode}`);
      }
      return failed(record, record ? null : e, session, nowMs(), false);
    }
    const statedFailure = (code, message, details) =>
      failed(failureRecord(code, message, details), null, session, nowMs(), false);
    // Identity before content: only a non-empty stated string
    // id can name a different video (a non-string or empty id
    // is missing, as with every other string field's identity),
    // and another video's playability outcome must not be read
    // as this video's — its restriction, refusal or gone
    // answer would otherwise drive this video's retry,
    // fallback and failure cache.
    const statedId = data.videoDetails?.videoId;
    if (typeof statedId === 'string' && statedId !== '' && statedId !== id) {
      return statedFailure(502, 'upstream returned a different video');
    }
    const { status, reason, subreason } = data.playabilityStatus ?? {};
    if (status !== 'OK') {
      // Reason text for classification and the error message:
      // a part with no text in it contributes nothing, so the
      // message is never blank.
      const detailParts = [reason, subreason].filter(
        (v) => typeof v === 'string' && v.trim() !== ''
      );
      // Each part is classified on its own: a phrase split
      // across reason and subreason is not a stated phrase.
      const restricted =
        AGE_STATUSES.has(status) || detailParts.some((v) => AGE_REASON_RE.test(v))
          ? 'age'
          : detailParts.some((v) => REGION_REASON_RE.test(v))
            ? 'region'
            : null;
      const botCheck =
        status === 'LOGIN_REQUIRED' &&
        detailParts.some((v) => BOT_REASON_RE.test(v));
      logUpstreamFailure(
        clientKey,
        `${quotedFieldForLog('status', typeof status === 'string' ? status : 'unknown')} ` +
          quotedFieldForLog('reason', detailParts.join(' '))
      );
      return statedFailure(
        restricted === 'region' ? 404 : restricted === 'age' || status === 'LOGIN_REQUIRED' ? 403 : KNOWN_UNPLAYABLE_STATUSES.has(status) ? 404 : 502,
        detailParts.join(' ') ||
          `playability: ${
            typeof status === 'string' && status.trim() !== '' ? status : 'unknown'
          }`,
        {
          restricted,
          errorCode:
            restricted === 'age'
              ? 'age_restricted'
              : restricted === 'region'
                ? 'region_restricted'
                : botCheck
                  ? 'bot_check'
                  : status === 'LOGIN_REQUIRED'
                    ? 'login_required'
                    : KNOWN_UNPLAYABLE_STATUSES.has(status)
                      ? 'video_unavailable'
                      : 'upstream_error',
        }
      );
    }
    const groups = streamGroups(data);
    if (!groups.video && !groups.audio) {
      return statedFailure(502, 'upstream returned no usable streams');
    }
    // Invalid or too-short lifetime: failed fetch, never
    // response-cached or completing a set.
    const expiresInSeconds = expiresInSecondsOf(data);
    if (!(expiresInSeconds > 0)) {
      return statedFailure(502, Number.isNaN(expiresInSeconds)
        ? 'upstream returned an invalid stream lifetime'
        : 'upstream returned already-expired streams');
    }
    deleteFailureUpTo(key, fetchedAt);
    data = cacheablePlayerResponse(data);
    // TTL capped at stated lifetime (and the cache-wide TTL in
    // cache.js). The reported expiry bounds the body even if an
    // over-budget copy is not retained.
    const cacheExpiresAt = cache.set(key, data, {
      storedAt: fetchedAt,
      ttlMs: expiresInSeconds * 1_000,
    }).expiresAt;
    return succeeded(data, false, fetchedAt, cacheExpiresAt, expiresInSeconds, groups);
  }

  // The one failure insert. Only a record with an outward
  // status is recorded. A no-status failure (an abort, a
  // session-provider failure, a session-resolution timeout
  // or a route-level internal error) states no status to
  // replay and must not poison
  // the window for a repeat that could succeed. A local-
  // resource failure (player.js's in-flight decoded budget)
  // says nothing about the route, so it is not recorded
  // either (service.js also spends no additional fetch
  // after one). Insertion follows the
  // cache disposition in cache.js.
  function insertFailure(clientKey, id, outcome, untilAt) {
    const { record, failedAt } = outcome;
    if (!record || record.localResourceFailure) return;
    const key = cacheKey(clientKey, id);
    // Nor does a failure land over a success fetched at or
    // after it: that standing success is the newer answer
    // for the route.
    const success = cache.peekEntry(key);
    if (success && success.storedAt >= failedAt) return;
    failures.set(key, record, {
      storedAt: failedAt,
      expiresAt: untilAt,
      chargeValue: record.restricted
        ? [record.message, record.restricted, record.errorCode]
        : [record.message, record.errorCode],
    });
  }

  return {
    fetchRoute,
    insertFailure,
    // The standing failure record for a route this round has
    // not attempted, read without replaying it: an expired
    // entry reads as absent, and the peek moves no recency,
    // so judging by it keeps nothing alive against eviction.
    peekFailureRecord: (clientKey, id) =>
      failures.peekEntry(cacheKey(clientKey, id))?.value ?? null,
    // A landed background replacement deletes the exact
    // failure entry its round recorded, never a newer one.
    deleteFailureRecord: (clientKey, id, record) =>
      failures.deleteIf(cacheKey(clientKey, id), record),
    // Drop an expired source's fetch-result entry, only the
    // exact value that round read or stored.
    deleteSource: (clientKey, id, data) => cache.deleteIf(cacheKey(clientKey, id), data),
    // Keep a partial set's non-whole source only to the
    // stated bound, only the exact value that round read or
    // stored (cache.js's capExpiryIf).
    capSourceExpiry: (clientKey, id, data, expiresAt) =>
      cache.capExpiryIf(cacheKey(clientKey, id), data, expiresAt),
  };
}

module.exports = { createRouteFetcher };
