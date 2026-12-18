'use strict';
// Stream service: fetch (and cache) player responses for one video and
// shape them into the payload. Bot-wall strategy:
// 1. Session: requests normally carry a visitor session
//    (visitorData, session.js); without one, datacenter IPs
//    usually get LOGIN_REQUIRED ("bot") refusals for public videos.
// 2. Merge: VISIONOS (usually every quality/track) and ANDROID_VR
//    (usually the only surround source) in parallel, unioned. If
//    VISIONOS fails but ANDROID_VR answered, IOS replaces it at once on the
//    same session; a usable payload never waits for refresh retries.
//    An age- or region-restricted answer earns no fallback: the
//    restriction is a property of the video, not of the route.
//    The one exception is layer 4: a region restriction answers
//    404, so both primaries answering it still try IOS once.
//    Neither restriction earns a retry, an IOS_PRODUCER fetch, a
//    background replacement, or a cooldown tally. An unknown
//    playability status is the opposite: a refusal-like failure
//    earning fallback, retry, background replacement and the
//    cooldown tally alike, never the gone judgement.
// 3. Retry: only when no adaptive source answered, a fresh refusal
//    earns backoff (config.retryDelaysMs + jitter), session
//    replacement, and a retry of the refused primaries bypassing
//    their failure-cache entries. Replacement itself deletes no
//    failure entry; retry success deletes its own, failure records
//    a new one, subject to layer 5. IOS then runs if VISIONOS is
//    rejected and the video is not gone or restricted.
// 4. Both primaries answering 404 is not yet the gone judgement:
//    IOS is tried once, because some videos the primaries cannot
//    play are playable through IOS. IOS answering 404 as well
//    confirms gone; IOS_PRODUCER is not fetched then. Otherwise
//    IOS_PRODUCER runs only when VISIONOS, IOS and ANDROID_VR all
//    failed and the video is not gone or restricted. The longer
//    gone failure window (config.goneCacheMs) applies whenever
//    both primaries answered 404, whatever IOS then did --
//    answered, refused or restricted -- to the primaries' and
//    IOS's failure entries alike (never IOS_PRODUCER's), with
//    their expiries aligned to the latest of the three.
// 5. Cooldown: both primaries freshly refusing arms a provisional
//    window; a round arms one when at least two sources refused
//    and refusals are at least half of the tally's denominator.
//    The denominator is every attempted source except
//    failure-cache hits and restricted answers: fresh and
//    cache-hit successes and other fresh failures all count in
//    it, while only fresh refusals count in the numerator. A
//    round predating the last fresh adaptive success is stale
//    evidence and arms nothing. An IOS_PRODUCER-only payload arms it the
//    same way: IOS_PRODUCER success alone neither clears the
//    window nor counts as that success. Length is
//    config.refusalCooldownMs. Only a round that started the
//    window is exempt for its retries. Other rounds try each
//    client at most once and skip layer 3. A fresh adaptive
//    success fetched at/after the last arming clears the window;
//    cache-only or earlier-fetched success clears nothing, and a
//    provisional window otherwise runs its course.
// 6. Partial refusal: answer from what arrived; replace the refused
//    session in the background (throttled in session.js). Entries
//    are deleted only when a different session actually lands --
//    including a throttled call joining an in-flight landing -- and
//    the exact recorded entry is present. No landing or an
//    already-replaced target deletes nothing for that refusal.
// Failure entries are per client/video from the failure moment
// (config.failureCacheMs; config.goneCacheMs if gone; gone-pair
// alignment is the exception). Success TTL is capped at the URLs'
// stated lifetime. Empty, wrong-video, over-large, already-expired
// or invalid-lifetime answers are failures, never cached
// successes; a source expiring mid-round is dropped with its cache
// entry, leaves no failure entry, and a partial set missing it for
// that reason is not body-cached. With nothing usable, the outward
// error is LOGIN_REQUIRED or age-restricted (403), then an HTTP
// 403/429 refusal (502), then the first attempted source in
// VISIONOS/IOS/ANDROID_VR/IOS_PRODUCER order (known-unplayable and
// region-restricted 404; unknown and other failures 502). The
// session resolves lazily at the first limiter job's start,
// memoized and shared within the round until a replacement is
// adopted, so a cache-only round may never resolve one. Concurrent
// callers share a round as subscribers; it aborts only when the
// last disconnects. An aborted started round leaves a tombstone:
// the next round waits for both its unwinding and
// TOMBSTONE_GRACE_MS from the disconnect, unless the cap evicted
// that delay (a round already waiting keeps waiting).

const CLIENTS = require('./clients');
const { httpError, abortError, isAbortError } = require('./errors');
const { sameSession } = require('./session');
const {
  buildPayload,
  hasUsableStreams,
  hasVideoAndAudio,
  expiresInSecondsOf,
  adaptiveFormats,
  trimPlayerResponse,
  MAX_FORMATS_PER_SOURCE,
  MIN_EXPIRES_IN_SECONDS,
} = require('./streams');

// The primaries fetched in parallel. IOS is not a primary: it
// joins as VISIONOS's replacement, after retries, and once when
// both primaries answer 404 (see the header layers).
const PRIMARY_CLIENTS = ['visionos', 'android_vr'];
// The one spelling of a per-client cache key, for the success
// cache and the failure cache alike.
const cacheKey = (name, id) => `${name}:${id}`;
const FAILURE_CACHE_MAX_ENTRIES = 1_000;
// Failure-deletion generation records have their own cap
// (FAILURE_DELETION_GENERATION_MAX_ENTRIES): a different map
// with a different lifetime from the failure entries.
const FAILURE_DELETION_GENERATION_MAX_ENTRIES = 1_000;
// Aborted rounds' tombstones (see getStreams): the grace a
// repeat waits out, and the cap past which the oldest
// tombstone's delay is dropped.
const TOMBSTONE_GRACE_MS = 1_000;
const TOMBSTONE_MAX_ENTRIES = 1_000;
// Playability statuses meaning the video itself is not playable
// (gone, private, not yet live): 404. LOGIN_REQUIRED is the
// refusal (403), except when its reason names an age restriction:
// that is a property of the video, answered 403 without refusal
// treatment (no session replacement, fallback or cooldown tally).
// A reason or subreason naming a region restriction is answered
// 404 like a gone video. Any other status, including a missing
// one, is unknown: a refusal-like failed fetch (502) that earns
// fallbacks and retries and never counts toward the gone
// judgement.
const KNOWN_UNPLAYABLE_STATUSES = new Set([
  'UNPLAYABLE',
  'ERROR',
  'LIVE_STREAM_OFFLINE',
]);
const AGE_STATUSES = new Set(['AGE_VERIFICATION_REQUIRED', 'CONTENT_CHECK_REQUIRED']);
// One case-insensitive pattern per restriction, matched against
// the reason text as stated: lower-casing a copy first would
// allocate and scan the whole (potentially very long) text
// before the phrases are even looked for.
const AGE_REASON_RE = /confirm your age|age-restricted|inappropriate/i;
const REGION_REASON_RE = /in your country|in your region|region-restricted/i;

const settled = (p) =>
  p.then(
    (value) => ({ status: 'fulfilled', value }),
    (reason) => ({ status: 'rejected', reason })
  );

const throwIfAborted = (signal) => {
  if (signal?.aborted) throw abortError();
};

// Await a shared promise (session resolution) without letting a
// disconnect wait for it; the underlying work continues for whoever
// else needs it.
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

// Truncate to a UTF-16 code-unit cap without splitting a
// surrogate pair. The JSON round-trip makes the result a flat
// copy, so a short string kept in the failure cache does not
// retain the upstream text it was cut from.
const truncateUtf16 = (text, maxLength) => {
  if (text.length <= maxLength) return text;
  let cut = text.slice(0, maxLength);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return JSON.parse(JSON.stringify(cut));
};

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });

function createStreamService({
  fetchPlayer,
  cache,
  session,
  retryDelaysMs,
  refusalCooldownMs,
  failureCacheMs,
  goneCacheMs,
  bodyCacheTtlMs = 0,
}) {
  // A partial body's span: the plain failure window, named for
  // the body cache it bounds here.
  const partialBodyCacheMs = failureCacheMs;
  // Layer 5 state: when the refusal cooldown ends (0 = none).
  let cooldownUntil = 0;
  // When the window was last armed or extended; only an
  // adaptive success fetched at or after this moment is
  // evidence against it.
  let cooldownArmedAt = 0;
  // Rounds that started the current window, exempt from it for
  // their own retries. The generation stops an exemption from
  // carrying into a later window; several starters can overlap.
  const cooldownExempt = new Map(); // round -> generation
  let cooldownGeneration = 0;
  const cooldownBlocks = (round) =>
    Date.now() < cooldownUntil && cooldownExempt.get(round) !== cooldownGeneration;
  // Arm or extend. Starting a fresh window exempts the round;
  // extending a running one does not.
  const armCooldown = (round, until) => {
    if (until > cooldownUntil) {
      const now = Date.now();
      if (now >= cooldownUntil) {
        cooldownGeneration++;
        cooldownExempt.set(round, cooldownGeneration);
      }
      cooldownUntil = until;
      cooldownArmedAt = now;
    }
  };
  // Arm from a set of refused results. Both arming sites (the
  // provisional arm when both primaries freshly refuse, and the
  // round-end tally) go through here so the two cannot drift.
  const armRefusalCooldown = (round) =>
    armCooldown(round, Date.now() + refusalCooldownMs);
  // Last fresh adaptive success (VISIONOS / IOS / ANDROID_VR; a
  // IOS_PRODUCER-only success is not evidence the egress recovered).
  // A round that started before it is stale evidence and must
  // not arm the cooldown; the sequence orders a success landing
  // in the round's starting millisecond.
  let lastSuccessAt = 0;
  let lastSuccessSeq = 0;
  // Round sequence for app.js, taken once at payload build:
  // coalesced subscribers share it, so a late-storing subscriber
  // never looks newer than a round that completed after its own.
  let nextRoundSeq = 0;
  // Failure cache: a failed client fetch is not repeated inside
  // its window. LRU-ordered; a hit re-inserts as newest.
  const failures = new Map(); // cacheKey(name, id) -> { error, until, failedAt }
  // Earliest failure expiry, gating the expired-entry sweep.
  // Deletions never raise it, so a sweep can run early, never late.
  let nextFailureExpiry = Infinity;
  const noteFailureExpiry = (until) => {
    if (until < nextFailureExpiry) nextFailureExpiry = until;
  };
  // Sweep expired failures once the earliest expiry has passed,
  // recomputing the watermark. Inserts sweep before evicting.
  const sweepExpiredFailures = (now) => {
    if (now < nextFailureExpiry) return;
    nextFailureExpiry = Infinity;
    for (const [key, entry] of failures) {
      if (now >= entry.until) failures.delete(key);
      else noteFailureExpiry(entry.until);
    }
  };
  // Per-video generation record. A partial body's token carries
  // the record object; currency is identity, so a replaced or
  // evicted record can never match again. Currency proves only
  // that no background deletion bumped this video since the token
  // was issued -- not that the sources are the same. A bump
  // happens only when such a deletion actually removes an entry.
  const failureDeletionGenerations = new Map(); // id -> record object
  const trimGenerations = () => {
    while (failureDeletionGenerations.size > FAILURE_DELETION_GENERATION_MAX_ENTRIES) {
      failureDeletionGenerations.delete(failureDeletionGenerations.keys().next().value);
    }
  };
  // Touch: a video whose partial body keeps being served must
  // not lose its record to colder videos.
  const touchGeneration = (id, record) => {
    failureDeletionGenerations.delete(id); // re-insert as the newest entry
    failureDeletionGenerations.set(id, record);
  };
  const generationRecordFor = (id) => {
    let record = failureDeletionGenerations.get(id);
    if (record) {
      touchGeneration(id, record);
    } else {
      record = {};
      failureDeletionGenerations.set(id, record);
      trimGenerations();
    }
    return record;
  };
  const partialTokenFor = (id) => ({ id, record: generationRecordFor(id) });
  // Bumps carry a sequence number on the replacement record.
  // A partial token is issued lazily, when app.js actually
  // stores the body (see the result getter in getStreamsOnce),
  // which can be after a bump that landed between payload
  // build and store; the sequence is how that late issuance
  // still tells a bumped record from one another round merely
  // issued a token against.
  let failureDeletionBumpSeq = 0;
  const bumpFailureDeletion = (id) => {
    touchGeneration(id, { bumpSeq: ++failureDeletionBumpSeq });
    trimGenerations();
  };
  // Issue a partial token for a payload built when the video's
  // generation record was generationAtBuild (null when none
  // existed) and the bump sequence was bumpSeqAtBuild. A
  // record that existed at build time is carried as-is:
  // currency is identity, judged by the caller and on hits,
  // and issuing creates and touches nothing. With no record
  // at build time, any bump since the build makes the token
  // born stale (a detached record that can never be current)
  // instead of adopting whatever record now stands and
  // keeping a stale partial body standing: the bump may have
  // been this video's, and its record may since have been
  // evicted or replaced by another round's issuance, so the
  // standing record cannot prove otherwise. The sequence is
  // global, so another video's bump in that window also
  // costs the body its store -- a lost cache entry, never a
  // stale one. With no bump since the build, another
  // round's issuance record, or none yet, is the ordinary
  // issuance path.
  const issuePartialToken = (id, generationAtBuild, bumpSeqAtBuild) => {
    if (generationAtBuild) return { id, record: generationAtBuild };
    if (failureDeletionBumpSeq !== bumpSeqAtBuild) {
      return { id, record: {} };
    }
    return partialTokenFor(id);
  };
  // One player fetch for (video, client), cached. Non-OK
  // playability and OK with no usable format are errors, never
  // cached successes; the session used rides on the error for
  // layer 6, and the result carries the fetch start. An OK answer
  // naming a different video (a missing videoId is not a
  // mismatch) or stating too many formats is likewise a failure.
  // Only validated answers enter the success cache, so a hit is
  // served as stored.
  // bypassFailureCache is set only by layer 3, whose retry
  // would otherwise re-read the entry its first attempt wrote.
  const isThisVideosAnswer = (id, data) => {
    const statedId = data?.videoDetails?.videoId;
    return (statedId === undefined || statedId === null || statedId === id) &&
      adaptiveFormats(data).length <= MAX_FORMATS_PER_SOURCE;
  };

  async function getPlayer(
    id,
    clientName,
    ensureSession,
    signal,
    { bypassFailureCache = false, priority = false } = {}
  ) {
    throwIfAborted(signal);
    const key = cacheKey(clientName, id);
    const hit = cache.getEntry(key);
    if (hit) {
      failures.delete(key); // a live success supersedes any failure entry
      return { data: hit.value, cached: true, fetchedAt: hit.at, cacheExpiresAt: hit.expiresAt };
    }
    if (!bypassFailureCache) {
      const failed = failures.get(key);
      if (failed) {
        if (Date.now() < failed.until) {
          failures.delete(key); // re-insert as the newest entry
          failures.set(key, failed);
          const err = httpError(failed.error.code, failed.error.message);
          if (failed.error.upstreamStatusCode) err.upstreamStatusCode = failed.error.upstreamStatusCode;
          // No sessionUsed on a hit: the recorded error has it
          // stripped (see stripRecordedSessions), and a hit earns
          // no background replacement that would need it.
          if (failed.error.unknownPlayability) err.unknownPlayability = true;
          if (failed.error.restricted) err.restricted = failed.error.restricted;
          // The original failure moment rides along: the entry
          // itself may be swept before the round-end pass reads
          // it back (see recordFailures).
          err.failedAt = failed.failedAt;
          err.fromFailureCache = true;
          throw err;
        }
        failures.delete(key); // expired: do not leave it behind
      }
    }
    // The session resolves inside the limiter job, not at queue
    // time, so a queued round runs on the session current at its
    // start. ensureSession memoizes that one resolution for the
    // round; a job dropped from the queue resolves nothing, and a
    // disconnect does not cancel a resolution others share.
    let sess = null;
    let fetchedAt = null;
    const resolveSession = async () => {
      sess = await raceAbort(ensureSession(), signal);
      // Stamped once the session is in hand: no URL is minted during
      // resolution, so that wait counts against neither the URLs'
      // lifetime nor the success's freshness against the cooldown.
      if (fetchedAt === null) fetchedAt = Date.now();
      return sess;
    };
    let data;
    try {
      // The limiter's queue-drop signal and lane, explicit in
      // one options object: fallbacks and retries finishing a
      // round queue ahead of new primaries, same cap.
      data = await fetchPlayer(id, CLIENTS[clientName], resolveSession, { signal, priority });
    } catch (e) {
      if (sess) e.sessionUsed = sess;
      throw e;
    }
    // Every failure below carries the session it used, for
    // layer 6's background replacement.
    const sessionFailure = (code, message) => {
      const err = httpError(code, message);
      err.sessionUsed = sess;
      return err;
    };
    const { status, reason, subreason } = data.playabilityStatus ?? {};
    if (status !== 'OK') {
      const detailText = [reason, subreason]
        .filter((v) => typeof v === 'string' && v)
        .join(' ');
      const detail = detailText ? truncateUtf16(detailText, 512) : null;
      const restricted = AGE_STATUSES.has(status) ||
        (status === 'LOGIN_REQUIRED' && AGE_REASON_RE.test(detailText))
        ? 'age'
        : REGION_REASON_RE.test(detailText)
          ? 'region'
          : null;
      // Known-unplayable and region-restricted are 404;
      // LOGIN_REQUIRED and age-restricted are 403; unknown is
      // 502 (see the status sets).
      const unknown =
        !restricted && status !== 'LOGIN_REQUIRED' && !KNOWN_UNPLAYABLE_STATUSES.has(status);
      const err = sessionFailure(
        restricted === 'region' ? 404 : restricted === 'age' || status === 'LOGIN_REQUIRED' ? 403 : unknown ? 502 : 404,
        detail || `playability: ${typeof status === 'string' && status ? truncateUtf16(status, 64) : 'unknown'}`
      );
      if (unknown) err.unknownPlayability = true;
      if (restricted) err.restricted = restricted;
      throw err;
    }
    if (!isThisVideosAnswer(id, data)) {
      throw sessionFailure(
        502,
        adaptiveFormats(data).length > MAX_FORMATS_PER_SOURCE
          ? 'upstream returned too many formats'
          : 'upstream returned a different video'
      );
    }
    if (!hasUsableStreams(data)) {
      throw sessionFailure(502, 'upstream returned no usable streams');
    }
    // A missing, malformed or over-long stated lifetime, and a
    // stated lifetime under MIN_EXPIRES_IN_SECONDS, mean the URLs
    // cannot be trusted to live: a failed fetch, failure-cached
    // by the caller, never response-cached, never completing a
    // set or reaching the body cache. expiresInSecondsOf reports
    // the first group as NaN.
    const expiresInSeconds = expiresInSecondsOf(data);
    if (Number.isNaN(expiresInSeconds)) {
      throw sessionFailure(502, 'upstream returned an invalid stream lifetime');
    }
    if (expiresInSeconds < MIN_EXPIRES_IN_SECONDS) {
      throw sessionFailure(502, 'upstream returned already-expired streams');
    }
    failures.delete(key); // success: the failure it replaces is gone
    // Cache only the fields shaping and validation read
    // (trimPlayerResponse).
    data = trimPlayerResponse(data);
    // TTL capped at the URLs' stated lifetime. cacheExpiresAt is
    // the expiry cache.set reports: the moment this copy stops
    // being replayable if retained (an over-budget copy is not
    // stored; the reported expiry bounds the body either way).
    const cacheExpiresAt = cache.set(key, data, {
      at: fetchedAt,
      ttlMs: expiresInSeconds * 1_000,
    }).expiresAt;
    return { data, cached: false, fetchedAt, cacheExpiresAt };
  }

  // A refusal is LOGIN_REQUIRED (403), an HTTP-level 403/429
  // (502 carrying upstreamStatusCode, from player.js), or an
  // unknown playability status (502): all mean the egress may
  // have been refused, earning replacement, retry and cooldown
  // treatment. The outward code is the one each already carries.
  const refused = (r) =>
    r?.status === 'rejected' &&
    !r.reason.restricted &&
    (r.reason.code === 403 ||
      r.reason.upstreamStatusCode === 403 ||
      r.reason.upstreamStatusCode === 429 ||
      // Unknown status: refusal treatment, outward 502.
      r.reason.unknownPlayability === true);
  // A refusal that reached upstream this round, not a
  // failure-cache replay of an earlier one.
  const isFreshRefusal = (r) => refused(r) && !r.reason.fromFailureCache;
  // Layer 6: replace each freshly refused session in the
  // background (throttle in session.js); failure-cache hits
  // and session-less refusals earn none. The response never
  // waits and no fetch is retried. Only a landed replacement -- a different
  // session back, including via joining an in-flight landing
  // while throttled -- deletes the exact failure entries this
  // round recorded, so the next request re-fetches those clients
  // (on whatever session the pool hands out). No landing, an
  // already-replaced target, or a newer entry deletes nothing.
  function refreshRefusedSessionsInBackground(id, namedResults) {
    const bySession = new Map(); // generation -> { sess, entries }
    for (const [name, r] of namedResults) {
      if (!refused(r) || r.reason.fromFailureCache) continue;
      const sess = r.reason.sessionUsed;
      if (!sess) continue;
      const groupKey = sess.generation;
      let group = bySession.get(groupKey);
      if (!group) {
        group = { sess, entries: [] };
        bySession.set(groupKey, group);
      }
      group.entries.push({ key: cacheKey(name, id), error: r.reason });
    }
    for (const { sess, entries } of bySession.values()) {
      session.refresh(sess, { background: true }).then(
        (fresh) => {
          if (!fresh || sameSession(fresh, sess)) return;
          let deleted = false;
          for (const { key, error } of entries) {
            const entry = failures.get(key);
            if (entry?.error !== error) continue;
            failures.delete(key);
            deleted = true;
          }
          if (deleted) bumpFailureDeletion(id);
        },
        () => {} // a background replacement never fails the response
      );
    }
  }

  // In-flight coalescing: concurrent requests for one video
  // share one round as subscribers. One disconnect rejects only
  // its own wait; the round aborts when the last subscriber goes.
  // The entry drops as the round settles.
  const inflight = new Map(); // id -> { controller, subscribers, settled, started, promise }
  // Aborted rounds' tombstones: id -> { readyAt, settled }. The
  // next round waits for both the grace and the unwinding. The
  // cap evicts the oldest tombstone past
  // TOMBSTONE_MAX_ENTRIES, dropping that video's delay; a round
  // already waiting on it holds the object and keeps waiting.
  const tombstones = new Map();

  function getStreams(id, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortError());
    let entry = inflight.get(id);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, subscribers: 0, settled: false, started: false, promise: null };
      const tombstone = tombstones.get(id);
      const run = async () => {
        if (tombstone) {
          // Wait for both the grace from the disconnect and the aborted
          // round's unwinding, starting no upstream fetch. Disconnecting
          // during the wait abandons this round; the tombstone stands.
          const waitMs = tombstone.readyAt - Date.now();
          if (waitMs > 0) await sleep(waitMs, controller.signal);
          await raceAbort(tombstone.settled, controller.signal);
          throwIfAborted(controller.signal);
          if (tombstones.get(id) === tombstone) tombstones.delete(id);
        }
        entry.started = true;
        return getStreamsOnce(id, controller.signal);
      };
      entry.promise = run().finally(() => {
        entry.settled = true;
        if (inflight.get(id) === entry) inflight.delete(id);
      });
      inflight.set(id, entry);
    }
    entry.subscribers++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.subscribers--;
      if (entry.subscribers === 0 && !entry.settled) {
        // Last subscriber gone: drop the entry and abort the round. A
        // started round leaves a tombstone; one waiting out an earlier
        // tombstone leaves that one standing, unextended.
        if (inflight.get(id) === entry) inflight.delete(id);
        if (entry.started) {
          const tombstone = {
            readyAt: Date.now() + TOMBSTONE_GRACE_MS,
            settled: entry.promise.then(
              () => {},
              () => {}
            ),
          };
          tombstones.delete(id); // re-insert as the newest entry
          tombstones.set(id, tombstone);
          while (tombstones.size > TOMBSTONE_MAX_ENTRIES) {
            tombstones.delete(tombstones.keys().next().value);
          }
          // Drop the tombstone once it can delay nobody. If a round is
          // in flight then, reschedule: it either deletes the tombstone
          // after its wait or disconnects and leaves it for this cleanup.
          const cleanup = () => {
            if (tombstones.get(id) !== tombstone) return;
            if (inflight.has(id)) {
              setTimeout(cleanup, TOMBSTONE_GRACE_MS).unref();
              return;
            }
            tombstones.delete(id);
          };
          tombstone.settled.then(() => {
            const remaining = tombstone.readyAt - Date.now();
            if (remaining <= 0) cleanup();
            else setTimeout(cleanup, remaining).unref();
          });
        }
        entry.controller.abort();
      }
    };
    if (!signal) return entry.promise.finally(release);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        release();
        reject(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (v) => {
          signal.removeEventListener('abort', onAbort);
          release();
          resolve(v);
        },
        (e) => {
          signal.removeEventListener('abort', onAbort);
          release();
          reject(e);
        }
      );
    });
  }

  async function getStreamsOnce(id, signal) {
    const round = {};
    const roundStartedAt = Date.now();
    const successSeqAtStart = lastSuccessSeq;
    // Lazy, memoized session resolution; adoptSession swaps in a
    // replacement for the round's later fetches.
    let sess = null;
    let sessPromise = null;
    const ensureSession = () => {
      if (!sessPromise) {
        sessPromise = session.get().then((s) => {
          sess = s;
          return s;
        });
        sessPromise.catch(() => {}); // awaiters still see the rejection; this only marks it handled
      }
      return sessPromise;
    };
    const adoptSession = (fresh) => {
      sess = fresh;
      sessPromise = Promise.resolve(fresh);
    };

    // X-Cache HIT only when no upstream player fetch happened:
    // every answer, failures included, came from cache.
    let allCached = true;
    // The one failure-cache insert, for attempt() and
    // recordFailures() alike: newest position, expired entries
    // swept at the real now before the cap evicts anything live.
    // A round-end entry whose window already lapsed is swept here
    // rather than pushing a live entry out; the gone pair is
    // aligned before it reaches this insert.
    const insertFailure = (name, error, until, failedAt) => {
      const key = cacheKey(name, id);
      failures.delete(key);
      failures.set(key, { error, until, failedAt });
      noteFailureExpiry(until);
      sweepExpiredFailures(Date.now());
      while (failures.size > FAILURE_CACHE_MAX_ENTRIES) {
        failures.delete(failures.keys().next().value); // oldest first
      }
    };
    // Every error an attempt of this round produced, including
    // ones a retry later replaces in the results: their
    // sessionUsed is stripped at round end (see
    // stripRecordedSessions), because a replaced primary's
    // error can still be the object the failure cache holds
    // when the retry itself aborts and records nothing over it.
    const attemptErrors = [];
    const attempt = (name, options = {}) => {
      // Fallbacks and retries finish a round in progress, so they
      // queue ahead of new primaries in the limiter (see limit.js).
      const priority =
        name === 'ios' || name === 'ios_producer' || options.bypassFailureCache === true;
      return getPlayer(id, name, ensureSession, signal, { ...options, priority }).then(
        (r) => {
          if (!r.cached) allCached = false;
          return r;
        },
        (e) => {
          attemptErrors.push(e);
          // A failure-cache hit keeps its original failure
          // moment (getPlayer put it on the error); every other
          // failure is stamped as it completes.
          e.failedAt = e.fromFailureCache ? e.failedAt : Date.now();
          if (!e.fromFailureCache) allCached = false;
          // Record the failure as it completes, not only at round end:
          // a disconnect or racing repeat must not re-spend a fetch that
          // already failed. The window runs from this moment; the
          // round-end pass re-derives it from the same moment. A later
          // success for the client deletes the entry (getPlayer).
          if (!e.fromFailureCache && !isAbortError(e) && failureCacheMs > 0) {
            insertFailure(name, e, e.failedAt + failureCacheMs, e.failedAt);
          }
          throw e;
        }
      );
    };

    let visionos = null;
    let androidVr = null;
    let ios = null;
    let iosProducer = null;
    // The round's results by client name, in surfacing order.
    const namedResults = () => [
      ['visionos', visionos],
      ['ios', ios],
      ['android_vr', androidVr],
      ['ios_producer', iosProducer],
    ];

    // Layer 5 tally: arm when at least two sources freshly
    // refused and refusals are at least half of the tally's
    // denominator. The denominator is every attempted source
    // except failure-cache hits and restricted answers: fresh
    // and cache-hit successes and other fresh failures count in
    // it, while only fresh refusals count in the numerator, so
    // a lone refusal never arms it. A round predating the last
    // fresh adaptive success is stale evidence and arms nothing
    // (sequence check included). Never shorten a running
    // window: it moves only to a later end, and extending earns
    // no exemption.
    const maybeArmCooldown = (attempted) => {
      if (roundStartedAt < lastSuccessAt || lastSuccessSeq !== successSeqAtStart) return;
      const denominator = attempted.filter(
        (r) =>
          r.status !== 'rejected' ||
          (!r.reason.fromFailureCache && !r.reason.restricted)
      );
      const refusals = denominator.filter(refused).length;
      if (refusals < 2 || refusals * 2 < denominator.length) return;
      armRefusalCooldown(round);
    };

    // The session a fetch used is needed only inside the round: layer 6 grouping
    // reads it, and the background landing compares the recorded
    // error by identity. Once the round's failures are recorded
    // and layer 6 has grouped them, strip it from every error
    // this round's attempts produced -- the final results and
    // the ones a retry replaced alike -- so the failure cache
    // -- the same objects -- does not retain it for an entry's
    // whole window. Identity is untouched, so the landing
    // check still matches.
    const stripRecordedSessions = () => {
      for (const reason of attemptErrors) delete reason.sessionUsed;
    };

    const rejected404 = (r) => r?.status === 'rejected' && r.reason.code === 404;
    const restrictedResult = (r) => r?.status === 'rejected' && Boolean(r.reason.restricted);
    // Both primaries 404: gone or unplayable through them, but
    // IOS is still tried once (layer 4). OK-but-empty is 502 and
    // never counts here.
    const videoGone = () => rejected404(visionos) && rejected404(androidVr);
    // Gone is confirmed only when IOS also answers 404.
    const goneConfirmed = () => videoGone() && rejected404(ios);

    // Record the round's final failures from their failure
    // moments; a gone video gets the longer window. Recorded
    // once: the round-end call and the catch below both reach
    // here, and a second pass would only re-insert the same
    // entries (churning the failure cache's order) for nothing.
    let failuresRecorded = false;
    const recordFailures = () => {
      if (failuresRecorded) return;
      failuresRecorded = true;
      const names = namedResults();
      const planned = [];
      for (const [name, r] of names) {
        if (r?.status !== 'rejected' || r.reason.fromFailureCache) continue;
        if (isAbortError(r.reason)) continue;
        const ttl = videoGone() && name !== 'ios_producer' ? goneCacheMs : failureCacheMs;
        if (ttl > 0) {
          // From the failure moment: time spent on retries or fallbacks
          // afterwards does not push the window out. The gone alignment
          // below is the exception.
          const failedAt = r.reason.failedAt;
          planned.push({ name, error: r.reason, until: failedAt + ttl, failedAt });
        }
      }
      if (videoGone()) {
        // Align the primaries and IOS to the later expiry, before sweeping
        // or inserting: the hit side must not lapse first and spend
        // alternating lone re-fetches, and steady traffic must not
        // slide the pair to a fresh window. Aligning first also keeps
        // the insert's sweep from dropping the entry being extended.
        const primaryPlanned = planned.filter(
          (p) => p.name === 'visionos' || p.name === 'android_vr' || p.name === 'ios'
        );
        const primaryEntries = ['visionos', 'android_vr', 'ios']
          .map((name) => failures.get(cacheKey(name, id)))
          .filter(Boolean);
        const candidates = [
          ...primaryPlanned.map((p) => p.until),
          ...primaryEntries.map((e) => e.until),
        ];
        if (candidates.length) {
          const target = Math.max(...candidates);
          for (const p of primaryPlanned) p.until = target;
          for (const entry of primaryEntries) entry.until = target;
          // The hit side may already be swept (its window lapsed during
          // the fresh fetch): re-create it at the aligned expiry.
          for (const [name, r] of [['visionos', visionos], ['android_vr', androidVr], ['ios', ios]]) {
            if (
              r?.status === 'rejected' &&
              r.reason.fromFailureCache &&
              !failures.has(cacheKey(name, id)) &&
              !primaryPlanned.some((p) => p.name === name)
            ) {
              planned.push({
                name,
                error: r.reason,
                until: target,
                failedAt: r.reason.failedAt,
              });
            }
          }
        }
      }
      for (const p of planned) {
        insertFailure(p.name, p.error, p.until, p.failedAt);
      }
      // Sweep expired entries even when nothing was inserted; the
      // aligned pair carries its extended expiry by now.
      sweepExpiredFailures(Date.now());
    };

    // Record completed failures on the way out too: disconnecting
    // at the right moment must not re-spend the same fetches.
    try {
      let primaries = await Promise.allSettled(PRIMARY_CLIENTS.map((name) => attempt(name)));
      // Assign before the abort check, so recordFailures sees the
      // pair and applies the gone window on the way out.
      [visionos, androidVr] = primaries;
      throwIfAborted(signal);

      const anyRestricted = () => restrictedResult(visionos) || restrictedResult(androidVr);
      if (visionos.status === 'rejected' && androidVr.status === 'fulfilled') {
        // Layer 2: ANDROID_VR answered, so IOS replaces VISIONOS at once on
        // the same session; no refresh retry completes the set. A
        // restricted answer earns no fallback.
        if (!anyRestricted()) {
          ios = await settled(attempt('ios'));
          throwIfAborted(signal);
        }
      } else if (visionos.status === 'rejected' && androidVr.status === 'rejected') {
        if (videoGone()) {
          // Layer 4: both primaries 404, but IOS is tried once --
          // some videos the primaries cannot play are playable
          // through IOS. IOS answering 404 too confirms gone.
          ios = await settled(attempt('ios'));
          throwIfAborted(signal);
        } else {
          // Both primaries rejected and not gone. If both freshly
          // refused, arm the cooldown provisionally so rounds
          // starting now do not each spend a retry loop; the window
          // runs its course even if the final tally misses layer 5.
          const freshRefusals = primaries.filter(isFreshRefusal);
          if (
            freshRefusals.length === primaries.length &&
            roundStartedAt >= lastSuccessAt &&
            lastSuccessSeq === successSeqAtStart
          ) {
            armRefusalCooldown(round);
          }
          // Layer 3: back off, replace the session, retry only the
          // refused primaries. A non-exempt round skips this while
          // the cooldown runs.
          for (const delay of retryDelaysMs) {
            // A restricted answer mixed with a refusal earns no
            // retry either: the restriction is the video's, and
            // replacing the session cannot lift it. Re-judged
            // each round, since a retry can itself turn
            // restricted while the other primary still refuses.
            if (anyRestricted()) break;
            if (cooldownBlocks(round)) break;
            // Only a fresh refusal earns a retry: a failure-cache hit
            // already had its round and brings no new upstream answer.
            const freshRefused = primaries.filter(isFreshRefusal);
            if (!freshRefused.length) break;
            await sleep(delay + Math.random() * 100, signal);
            // Re-judge the cooldown after the backoff, before replacing
            // the session: a window armed meanwhile stops a non-exempt
            // round here. An exempt round continues.
            if (cooldownBlocks(round)) break;
            const fresh = await raceAbort(session.refresh(sess), signal);
            if (!fresh || sameSession(fresh, sess)) break; // nowhere better to go
            adoptSession(fresh);
            // Re-judge once more with the replacement in hand,
            // immediately before spending the retry: a window
            // armed while the session was being replaced stops a
            // non-exempt round here too.
            if (cooldownBlocks(round)) break;
            primaries = await Promise.all(
              primaries.map((r, i) =>
                isFreshRefusal(r)
                  ? settled(attempt(PRIMARY_CLIENTS[i], { bypassFailureCache: true }))
                  : r
              )
            );
            [visionos, androidVr] = primaries;
            throwIfAborted(signal);
            if (visionos.status === 'fulfilled' || androidVr.status === 'fulfilled') break;
          }
          if (visionos.status === 'rejected' && !anyRestricted()) {
            ios = await settled(attempt('ios'));
            throwIfAborted(signal);
          }
        }
      }

      // IOS_PRODUCER only when no adaptive source answered, and
      // never for a confirmed-gone or restricted video.
      if (
        !goneConfirmed() &&
        !anyRestricted() &&
        !restrictedResult(ios) &&
        [visionos, ios, androidVr].every((r) => r?.status !== 'fulfilled')
      ) {
        iosProducer = await settled(attempt('ios_producer'));
        throwIfAborted(signal);
      }

      const results = namedResults().map(([, r]) => r);

      recordFailures();

      // Drop sources whose stated lifetime elapsed while the round
      // ran, with their cache entries; no fetch replaces them in
      // this round. A dropped source is not a failed fetch and
      // leaves no failure entry, so it fires no fallback next round.
      const payloadNow = Date.now();
      const isExpiredSource = (r) =>
        r.value.fetchedAt + expiresInSecondsOf(r.value.data) * 1_000 <= payloadNow;
      const droppedExpiredNames = [];
      const liveByName = new Map();
      for (const [name, r] of namedResults()) {
        if (r?.status !== 'fulfilled') continue;
        if (isExpiredSource(r)) {
          droppedExpiredNames.push(name);
          cache.delete(cacheKey(name, id));
        } else {
          liveByName.set(name, r);
        }
      }
      const liveResults = [...liveByName.values()];
      if (liveResults.length === 0 && droppedExpiredNames.length > 0) {
        // Every answered source expired: an already-expired answer
        // (502). This path itself neither arms nor clears a cooldown.
        const err = httpError(502, 'upstream returned already-expired streams');
        err.cached = allCached;
        throw err;
      }
      if (liveResults.length === 0) {
        const attempted = results.filter(Boolean);
        maybeArmCooldown(attempted);
        // Surface LOGIN_REQUIRED (403), then an HTTP refusal (502),
        // then the first attempted source in priority order, so a
        // refused egress is not masked by another client's 404.
        const surfaced =
          attempted.find((r) => r.reason.code === 403) ??
          attempted.find((r) => r.reason.upstreamStatusCode === 403 || r.reason.upstreamStatusCode === 429) ??
          attempted[0];
        surfaced.reason.cached = allCached;
        throw surfaced.reason;
      }

      // Layer 6: a usable payload exists and some source refused.
      if (results.some(refused)) {
        refreshRefusedSessionsInBackground(id, namedResults());
      }
      // Layer 6 has grouped the refused sessions; the recorded
      // errors no longer need to carry them.
      stripRecordedSessions();
      // A fresh adaptive success clears the cooldown, exempt
      // round or not, in any finishing order: the egress answers
      // again. A cache-only payload proves nothing, and a success
      // fetched before the last arming is stale evidence. An
      // IOS_PRODUCER-only success is none of that evidence -- the
      // adaptive sources still refused -- so it clears nothing,
      // does not count as the last success, and the round instead
      // arms the cooldown on the same tally as a failed round.
      const freshResults = [...liveByName.entries()]
        .filter(([name, r]) => name !== 'ios_producer' && !r.value.cached)
        .map(([, r]) => r);
      const freshSuccess = freshResults.length > 0;
      if (freshSuccess) {
        const freshFetchedAt = Math.max(...freshResults.map((r) => r.value.fetchedAt));
        if (freshFetchedAt >= cooldownArmedAt) cooldownUntil = 0;
        // Only an adaptive success that reached upstream
        // evidences recovery.
        lastSuccessAt = Date.now();
        lastSuccessSeq++;
      } else {
        maybeArmCooldown(results.filter(Boolean));
      }
      // After any arming above: a window this round just started
      // must not leave its exemption behind.
      cooldownExempt.delete(round);

      try {
        const payload = buildPayload(id, liveResults.map((r) => r.value.data));
        // Completeness is judged on the sources surviving the drop.
        const trackSource = liveByName.get('visionos') ?? liveByName.get('ios');
        const liveAndroidVr = liveByName.get('android_vr');
        // Complete means the track source and ANDROID_VR each answered with
        // both groups of their own; a video-only plus audio-only merge
        // fills the payload without being the full set. The one
        // exception is a side that stably answers 404 for this
        // video: re-asking it cannot change the set, so the other
        // side answering with both groups is complete on its own
        // (for ANDROID_VR complete, both VISIONOS and IOS must
        // answer 404).
        // Cached sources count: the body deadline bounds the URLs'
        // remaining life.
        const trackComplete =
          trackSource !== undefined && hasVideoAndAudio(trackSource.value.data);
        const vrComplete =
          liveAndroidVr !== undefined && hasVideoAndAudio(liveAndroidVr.value.data);
        const complete =
          (trackComplete && (vrComplete || rejected404(androidVr))) ||
          (vrComplete && rejected404(visionos) && rejected404(ios));
        // Body deadline, fixed once per round so subscribers share it
        // and handover/serialization time counts against it: the
        // earliest source bound -- sooner of URL expiry (from fetch
        // start) and the reported cache expiry -- and never past
        // the bodyCacheTtlMs span. The cache bound stops aged
        // sources from restarting the clock.
        const now = Date.now();
        let sourceBoundUntil = Infinity;
        for (const r of liveResults) {
          const urlBoundUntil =
            r.value.fetchedAt + expiresInSecondsOf(r.value.data) * 1_000;
          sourceBoundUntil = Math.min(sourceBoundUntil, urlBoundUntil, r.value.cacheExpiresAt);
        }
        // A partial set is body-cached only until its failed sources
        // would be re-asked. A failed source with no failure entry
        // cannot be bounded that way, so the set is not body-cached;
        // with no failed source, the span is the partial-body window,
        // never the sources' full remaining lifetime.
        let partialBoundUntil = null;
        if (!complete) {
          // An expiry-dropped source counts as failed here and
          // normally has no failure entry, so such a partial set is not
          // body-cached.
          const failedNames = [
            ...namedResults()
              .filter(([, r]) => r?.status === 'rejected')
              .map(([name]) => name),
            ...droppedExpiredNames,
          ];
          if (failedNames.length === 0) {
            partialBoundUntil = partialBodyCacheMs > 0 ? now + partialBodyCacheMs : null;
          } else if (failedNames.every((name) => failures.has(cacheKey(name, id)))) {
            // Capped at the partial-body span.
            partialBoundUntil = Math.min(
              ...failedNames.map((name) => failures.get(cacheKey(name, id)).until),
              now + partialBodyCacheMs
            );
          }
        }
        const bodyDeadline =
          bodyCacheTtlMs > 0 && (complete || partialBoundUntil !== null)
            ? Math.min(
                sourceBoundUntil,
                now + bodyCacheTtlMs,
                complete ? Infinity : partialBoundUntil
              )
            : null;
        // A deadline already past at build time (an aged source
        // bound, a failure window that lapsed during the round)
        // stores nothing: it normalizes to null, and no partial
        // token is issued for a body that will not be stored.
        const bodyCacheUntil =
          bodyDeadline !== null && bodyDeadline > now ? bodyDeadline : null;
        const result = {
          payload,
          cached: allCached,
          complete,
          bodyCacheUntil,
          roundSeq: ++nextRoundSeq,
        };
        // The partial token is issued on first read, not at
        // build time: app.js reads it only inside its store,
        // after every guard has passed, so a partial body that
        // is never stored (over budget, superseded, deadline
        // passed) creates and touches no generation record and
        // evicts no other video's. The record and bump
        // sequence as of build time are captured now, so a
        // background deletion landing between build and store
        // still makes the token stale instead of being adopted
        // by it (see issuePartialToken). Coalesced subscribers
        // share this object, so the token is issued once.
        const generationAtBuild = failureDeletionGenerations.get(id) ?? null;
        const bumpSeqAtBuild = failureDeletionBumpSeq;
        let partialToken;
        let partialTokenIssued = false;
        Object.defineProperty(result, 'partialToken', {
          enumerable: true,
          get() {
            if (!partialTokenIssued) {
              partialTokenIssued = true;
              partialToken =
                !complete && bodyCacheUntil !== null
                  ? issuePartialToken(id, generationAtBuild, bumpSeqAtBuild)
                  : null;
            }
            return partialToken;
          },
        });
        return result;
      } catch (e) {
        e.cached = allCached;
        throw e;
      }
    } catch (e) {
      recordFailures();
      stripRecordedSessions();
      cooldownExempt.delete(round); // this round is done; the window itself remains
      if (e.cached === undefined && !isAbortError(e)) {
        e.cached = allCached;
      }
      throw e;
    }
  }

  return {
    getStreams,
    // Token currency is record identity: a background-deletion
    // bump for this video, or eviction of its record, ends it.
    // Deletions for other videos do not invalidate it.
    isPartialCacheCurrent: (token) => {
      if (failureDeletionGenerations.get(token.id) !== token.record) return false;
      // Touch on hits too, so a served body keeps its record.
      touchGeneration(token.id, token.record);
      return true;
    },
  };
}

module.exports = { createStreamService };
