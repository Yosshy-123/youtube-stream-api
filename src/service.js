'use strict';
// Stream service: fetch (and cache) player responses for one video and
// shape them into the payload. Bot-wall strategy:
// 1. Session: requests normally carry a visitor session (visitorData +
//    cookies as one unit, session.js); without one, datacenter IPs
//    usually get LOGIN_REQUIRED ("bot") refusals for public videos.
// 2. Merge: VISIONOS (usually every quality/track) and ANDROID_VR
//    (usually the only surround source) in parallel, unioned. If
//    VISIONOS fails but ANDROID_VR answered, IOS replaces it at once on the
//    same session; a usable payload never waits for refresh retries.
// 3. Retry: only when no adaptive source answered, a fresh refusal
//    earns backoff (config.retryDelaysMs + jitter), session
//    replacement, and a retry of the refused primaries bypassing
//    their failure-cache entries. Replacement itself deletes no
//    failure entry; retry success deletes its own, failure records
//    a new one, subject to layer 5 and any Retry-After. IOS then
//    runs if VISIONOS is rejected and the video is not gone.
// 4. IOS_PRODUCER only when VISIONOS, IOS and ANDROID_VR all failed and the
//    video is not gone; its set is usually a subset, so no other
//    path fetches it.
// 5. Cooldown: both primaries freshly refusing arms a provisional
//    window; a round arms one when at least two freshly attempted
//    sources refused and refusals are at least half of them
//    (failure-cache hits are outside the denominator; a round
//    predating the last fresh adaptive success is stale evidence).
//    An IOS_PRODUCER-only payload arms it the same way: IOS_PRODUCER success
//    alone neither clears the window nor counts as that success.
//    Length is config.refusalCooldownMs, extended by a refused
//    source's Retry-After (a non-refusal's, such as a 503's, only
//    holds its failure entry), whose span is a floor adaptive
//    success never shortens. Only a round that started the
//    window is exempt for its retries
//    (extending earns none; the floor binds exempt rounds too).
//    Other rounds try each client at most once and skip layer 3. A
//    fresh adaptive success fetched at/after the last arming clears
//    down to the floor; cache-only or earlier-fetched success
//    clears nothing, and a provisional window otherwise runs its
//    course.
// 6. Partial refusal: answer from what arrived; replace the refused
//    session in the background (throttled in session.js). Entries
//    are deleted only when a different session actually lands --
//    including a throttled call joining an in-flight landing -- and
//    the exact recorded entry is present outside its Retry-After
//    window; deletion invalidates the partial-body token. No
//    landing, an already-replaced target, or a Retry-After refusal
//    deletes nothing for that refusal.
// Failure entries are per client/video from the failure moment
// (config.failureCacheMs; config.goneCacheMs if gone; a longer
// Retry-After where named; gone-pair alignment is the exception).
// Success TTL is capped at the URLs' stated lifetime. Empty,
// wrong-video, over-large or already-expired answers are failures,
// never cached successes; a source expiring mid-round is dropped
// with its cache entry, leaves no failure entry, and a partial set
// missing it for that reason is not body-cached. With nothing
// usable, the outward error is LOGIN_REQUIRED (403), then an HTTP
// 403/429 refusal (502), then the first attempted source in
// VISIONOS/IOS/ANDROID_VR/IOS_PRODUCER order (known-unplayable 404; unknown and
// other failures 502). Both primaries 404 is the gone judgement:
// no IOS/IOS_PRODUCER fetch. The session resolves lazily at the
// first limiter job's start, memoized and shared within the round
// until a replacement is adopted, so a cache-only round may never
// resolve one. Concurrent callers share a round as subscribers; it
// aborts only when the last disconnects. An aborted started round
// leaves a tombstone: the next round waits for both its unwinding
// and TOMBSTONE_GRACE_MS from the disconnect, unless the cap
// evicted that delay (a round already waiting keeps waiting).

const CLIENTS = require('./clients');
const { httpError, abortError, isAbortError, MAX_RETRY_AFTER_MS } = require('./errors');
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

// The primaries fetched in parallel; IOS joins only as
// VISIONOS's replacement (layer 2).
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
// (gone, private, restricted, not yet live): 404, and both
// primaries answering one is the gone judgement.
// LOGIN_REQUIRED is the refusal (403). Any other status,
// including a missing one, is unknown: a refusal-like failed
// fetch (502) that earns fallbacks and retries and never
// counts toward the gone judgement.
const KNOWN_UNPLAYABLE_STATUSES = new Set([
  'UNPLAYABLE',
  'ERROR',
  'AGE_VERIFICATION_REQUIRED',
  'CONTENT_CHECK_REQUIRED',
  'LIVE_STREAM_OFFLINE',
]);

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
  pot,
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
  // The Retry-After floor inside the window: fresh adaptive
  // success clears the cooldown down to this moment, never
  // before it.
  let cooldownRetryAfterUntil = 0;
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
  // extending a running one does not. The floor only moves later.
  const armCooldown = (round, until, retryAfterUntil = 0) => {
    if (retryAfterUntil > cooldownRetryAfterUntil) {
      cooldownRetryAfterUntil = retryAfterUntil;
    }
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
  // Arm from a set of refused results: the window runs at
  // least refusalCooldownMs and at least to the latest
  // Retry-After deadline among them, which also sets the
  // floor. Both arming sites (the provisional arm when both
  // primaries freshly refuse, and the round-end tally) go
  // through here so the two cannot drift.
  const armRefusalCooldown = (round, retryAfterUntil) =>
    armCooldown(
      round,
      Math.max(Date.now() + refusalCooldownMs, retryAfterUntil),
      retryAfterUntil
    );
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
  const failures = new Map(); // cacheKey(name, id) -> { error, until, failedAt, retryAfterUntil? }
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
  // mismatch) or stating too many formats is likewise a failure;
  // both checks apply to fresh and cached answers.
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
      const hitExpires = expiresInSecondsOf(hit.value);
      if (
        hasUsableStreams(hit.value) &&
        isThisVideosAnswer(id, hit.value) &&
        (hitExpires === null || hitExpires >= MIN_EXPIRES_IN_SECONDS)
      ) {
        failures.delete(key); // a live success supersedes any failure entry
        return { data: hit.value, cached: true, fetchedAt: hit.at, cacheExpiresAt: hit.expiresAt };
      }
      cache.delete(key); // an empty or wrong answer must never be served as a success
    }
    if (!bypassFailureCache) {
      const failed = failures.get(key);
      if (failed) {
        if (Date.now() < failed.until) {
          failures.delete(key); // re-insert as the newest entry
          failures.set(key, failed);
          const err = httpError(failed.error.code, failed.error.message, failed.error.headers);
          if (failed.error.upstreamStatusCode) err.upstreamStatusCode = failed.error.upstreamStatusCode;
          if (failed.error.retryAfterMs) err.retryAfterMs = failed.error.retryAfterMs;
          // No sessionUsed on a hit: the recorded error has it
          // stripped (see stripRecordedSessions), and a hit earns
          // no background replacement that would need it.
          if (failed.error.unknownPlayability) err.unknownPlayability = true;
          // The original failure moment rides along: the
          // Retry-After hold is measured from it, and the entry
          // itself may be swept before the round-end pass reads
          // it back (see recordFailures).
          if (typeof failed.failedAt === 'number') err.failedAt = failed.failedAt;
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
    let sessionError = null;
    let fetchedAt = null;
    const resolveSession = async () => {
      try {
        sess = await raceAbort(ensureSession(), signal);
      } catch (e) {
        sessionError = e;
        throw e;
      }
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
      if (sessionError !== null && e === sessionError) {
        // Session resolution failed before any player fetch: not
        // an upstream answer, never failure-cached.
        if (!isAbortError(e)) e.fromSession = true;
      } else if (sess) {
        e.sessionUsed = sess;
      }
      throw e;
    }
    if (fetchedAt === null) fetchedAt = Date.now();
    // Every failure below carries the session it used, for
    // layer 6's background replacement.
    const sessionFailure = (code, message) => {
      const err = httpError(code, message);
      err.sessionUsed = sess;
      return err;
    };
    const { status, reason } = data.playabilityStatus ?? {};
    if (status !== 'OK') {
      const detail =
        typeof reason === 'string' && reason ? truncateUtf16(reason, 512) : null;
      // Known-unplayable is 404; unknown is 502 (see the status set).
      const unknown = status !== 'LOGIN_REQUIRED' && !KNOWN_UNPLAYABLE_STATUSES.has(status);
      const err = sessionFailure(
        status === 'LOGIN_REQUIRED' ? 403 : unknown ? 502 : 404,
        detail || `playability: ${typeof status === 'string' && status ? truncateUtf16(status, 64) : 'unknown'}`
      );
      if (unknown) err.unknownPlayability = true;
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
    // A stated lifetime under MIN_EXPIRES_IN_SECONDS means dead
    // URLs: a failed fetch, failure-cached by the caller, never
    // response-cached, never completing a set or reaching the
    // body cache.
    const expiresInSeconds = expiresInSecondsOf(data);
    if (expiresInSeconds !== null && expiresInSeconds < MIN_EXPIRES_IN_SECONDS) {
      throw sessionFailure(502, 'upstream returned already-expired streams');
    }
    failures.delete(key); // success: the failure it replaces is gone
    // Cache only the fields shaping and validation read
    // (trimPlayerResponse). Trimming is a memory measure: on any
    // throw the original answer is kept and judged as it stands.
    try {
      data = trimPlayerResponse(data);
    } catch {
      // Keep the original data.
    }
    // TTL capped at the URLs' stated lifetime. cacheExpiresAt is
    // the expiry cache.set reports: the moment this copy stops
    // being replayable if retained (an over-budget copy is not
    // stored; the reported expiry bounds the body either way).
    const cacheExpiresAt = cache.set(key, data, {
      at: fetchedAt,
      ...(expiresInSeconds !== null ? { ttlMs: expiresInSeconds * 1_000 } : {}),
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
    (r.reason.code === 403 ||
      r.reason.upstreamStatusCode === 403 ||
      r.reason.upstreamStatusCode === 429 ||
      // Unknown status: refusal treatment, outward 502.
      r.reason.unknownPlayability === true);
  // A refusal that reached upstream this round, not a
  // failure-cache replay of an earlier one.
  const isFreshRefusal = (r) => refused(r) && !r.reason.fromFailureCache;
  // The latest Retry-After deadline among refused results, from
  // their failure moments; 0 when none named one.
  const retryAfterUntilOf = (results) =>
    Math.max(
      0,
      ...results
        .filter(refused)
        .map((r) => (r.reason.failedAt ?? Date.now()) + (r.reason.retryAfterMs || 0))
    );

  // The current session (optionally refreshing from a refused one),
  // with a PO token attached when a provider is configured.
  async function currentSession(refreshFrom, forcePotRefresh = false) {
    const sess = refreshFrom ? await session.refresh(refreshFrom) : await session.get();
    if (!sess) return null;
    if (!pot) return sess;
    // Same session back (failed or throttled replacement): spend
    // no token mint or soft-deadline wait on it.
    if (refreshFrom && sameSession(sess, refreshFrom)) return sess;
    // forcePotRefresh: no-session to session is a replacement in
    // effect, so its retry waits for a token the same way.
    const poToken =
      refreshFrom || forcePotRefresh
        ? await pot.refresh(sess.visitorId)
        : await pot.get(sess.visitorId);
    return { ...sess, poToken };
  }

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
    const bySession = new Map(); // generation (or visitor id) -> { sess, entries }
    for (const [name, r] of namedResults) {
      if (!refused(r) || r.reason.fromFailureCache) continue;
      // A Retry-After refusal is not background-replaced inside its
      // window: deletion would let the next request re-fetch exactly
      // when the upstream asked for a wait.
      if (
        r.reason.retryAfterMs &&
        Date.now() < (r.reason.failedAt ?? 0) + r.reason.retryAfterMs
      ) {
        continue;
      }
      const sess = r.reason.sessionUsed;
      if (!sess?.visitorId) continue;
      const groupKey =
        typeof sess.generation === 'number' ? `g:${sess.generation}` : `v:${sess.visitorId}`;
      let group = bySession.get(groupKey);
      if (!group) {
        group = { sess, entries: [] };
        bySession.set(groupKey, group);
      }
      group.entries.push({ key: cacheKey(name, id), error: r.reason });
    }
    for (const { sess, entries } of bySession.values()) {
      try {
        const replacing = session.refresh(sess, { background: true });
        if (replacing?.then) {
          replacing.then(
            (fresh) => {
              if (!fresh?.visitorId || sameSession(fresh, sess)) return;
              let deleted = false;
              for (const { key, error } of entries) {
                const entry = failures.get(key);
                if (entry?.error !== error) continue;
                // Never delete an entry inside its Retry-After window, even
                // when a shared session's landing covers another client; a
                // fallback held to another source's window carries that
                // deadline on the entry itself (see recordFailures).
                if (error.retryAfterMs && Date.now() < entry.until) continue;
                if (entry.retryAfterUntil && Date.now() < entry.retryAfterUntil) continue;
                failures.delete(key);
                deleted = true;
              }
              if (deleted) bumpFailureDeletion(id);
            },
            () => {}
          );
        }
      } catch {
        // A background replacement must never fail the response.
      }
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
        sessPromise = currentSession().then((s) => {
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
    // every answer, failures included, came from cache, or no
    // fetch could start (session resolution failed first).
    let allCached = true;
    // The one failure-cache insert, for attempt() and
    // recordFailures() alike: newest position, expired entries
    // swept at the real now before the cap evicts anything live.
    // A round-end entry whose window already lapsed is swept here
    // rather than pushing a live entry out; the gone pair is
    // aligned before it reaches this insert.
    const insertFailure = (name, error, until, failedAt, retryAfterUntil = 0) => {
      const key = cacheKey(name, id);
      failures.delete(key);
      failures.set(key, {
        error,
        until,
        failedAt,
        ...(retryAfterUntil ? { retryAfterUntil } : {}),
      });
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
    // when the retry itself aborts or fails at session
    // resolution and records nothing over it.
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
          e.failedAt =
            e.fromFailureCache && typeof e.failedAt === 'number'
              ? e.failedAt
              : Date.now();
          if (!e.fromFailureCache && !e.fromSession) {
            allCached = false;
          }
          // Record the failure as it completes, not only at round end:
          // a disconnect or racing repeat must not re-spend a fetch that
          // already failed. The window runs from this moment; the
          // round-end pass re-derives it from the same moment. A later
          // success for the client deletes the entry (getPlayer).
          if (
            !e.fromFailureCache &&
            !isAbortError(e) &&
            !e.fromSession &&
            (failureCacheMs > 0 || e.retryAfterMs > 0)
          ) {
            // A Retry-After holds this entry until its window lapses;
            // the plain window must not let a repeat re-ask inside it.
            const windowMs = Math.max(failureCacheMs, e.retryAfterMs || 0);
            insertFailure(name, e, e.failedAt + windowMs, e.failedAt);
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

    // Layer 5 tally: arm when at least two freshly attempted
    // sources refused and refusals are at least half of the
    // fresh attempts -- failure-cache hits are outside the
    // denominator, so a lone refusal never arms it. A round
    // predating the last fresh adaptive success is stale
    // evidence and arms nothing (sequence check included).
    // Never shorten a running window: it moves only to a later
    // end, and extending earns no exemption.
    const maybeArmCooldown = (attempted) => {
      if (roundStartedAt < lastSuccessAt || lastSuccessSeq !== successSeqAtStart) return;
      const fresh = attempted.filter(
        (r) => r.status !== 'rejected' || !r.reason.fromFailureCache
      );
      const refusals = fresh.filter(refused).length;
      if (refusals < 2 || refusals * 2 < fresh.length) return;
      // Only a refused source's Retry-After extends the window
      // and sets its floor. A non-refusal naming one (a 503)
      // holds only its own failure entry; counting it here
      // would let it stretch the floor far past the refusals'.
      armRefusalCooldown(round, retryAfterUntilOf(fresh));
    };

    // The session a fetch used (cookies and any PO token ride
    // on it) is needed only inside the round: layer 6 grouping
    // reads it, and the background landing compares the recorded
    // error by identity. Once the round's failures are recorded
    // and layer 6 has grouped them, strip it from every error
    // this round's attempts produced -- the final results and
    // the ones a retry replaced alike -- so the failure cache
    // -- the same objects -- does not retain it for an entry's
    // whole window. Identity is untouched, so the landing
    // check still matches.
    const stripRecordedSessions = () => {
      for (const reason of attemptErrors) {
        if ('sessionUsed' in reason) {
          try {
            delete reason.sessionUsed;
          } catch {
            // A non-configurable sessionUsed stays; stripping is
            // retention hygiene, never a round failure.
          }
        }
      }
    };

    // Both primaries 404: gone or unplayable; another fetch
    // changes nothing. OK-but-empty is 502 and never counts here.
    const videoGone = () =>
      visionos?.status === 'rejected' &&
      visionos.reason.code === 404 &&
      androidVr?.status === 'rejected' &&
      androidVr.reason.code === 404;

    // Record the round's final failures from their failure
    // moments; a gone video gets the longer window. Recorded
    // once: the round-end call and the catch below both reach
    // here, and a second pass would only re-insert the same
    // entries (churning the failure cache's order) for nothing.
    let failuresRecorded = false;
    const recordFailures = () => {
      if (failuresRecorded) return;
      failuresRecorded = true;
      const now = Date.now();
      const names = namedResults();
      const planned = [];
      for (const [name, r] of names) {
        if (r?.status !== 'rejected' || r.reason.fromFailureCache) continue;
        if (isAbortError(r.reason) || r.reason.fromSession) continue;
        // Retry-After outranks the plain window, as in attempt().
        const ttl = Math.max(
          videoGone() ? goneCacheMs : failureCacheMs,
          r.reason.retryAfterMs || 0
        );
        if (ttl > 0) {
          // From the failure moment: time spent on retries or fallbacks
          // afterwards does not push the window out. The gone alignment
          // below is the exception.
          const failedAt =
            typeof r.reason.failedAt === 'number' ? r.reason.failedAt : now;
          planned.push({ name, error: r.reason, until: failedAt + ttl, failedAt });
        }
      }
      // A Retry-After named by any source also holds the tried
      // fallbacks (IOS / IOS_PRODUCER) until it lapses: their first
      // attempts run, but repeat requests inside the window must
      // not re-spend them as their plain windows lapse. A
      // failure-cache hit's span runs from its entry's original
      // failure moment, so traffic cannot slide the deadline.
      let retryAfterUntil = 0;
      for (const [name, r] of names) {
        if (r?.status !== 'rejected' || !(r.reason.retryAfterMs > 0)) continue;
        // The failure moment the span runs from: a hit carries
        // its entry's original moment on the error itself, so
        // the span survives the entry being swept mid-round;
        // the standing entry is only a fallback for an error
        // that carries none.
        const failedAt =
          typeof r.reason.failedAt === 'number'
            ? r.reason.failedAt
            : failures.get(cacheKey(name, id))?.failedAt;
        if (typeof failedAt !== 'number') continue;
        retryAfterUntil = Math.max(retryAfterUntil, failedAt + r.reason.retryAfterMs);
      }
      // The extension is capped at the same bound player.js puts
      // on a named wait, whatever a failure object claims.
      retryAfterUntil = Math.min(retryAfterUntil, now + MAX_RETRY_AFTER_MS);
      if (retryAfterUntil > now) {
        for (const p of planned) {
          if (p.name === 'ios' || p.name === 'ios_producer') {
            p.until = Math.max(p.until, retryAfterUntil);
            p.retryAfterUntil = retryAfterUntil;
          }
        }
        for (const [name, r] of [['ios', ios], ['ios_producer', iosProducer]]) {
          if (r?.status !== 'rejected') continue;
          if (isAbortError(r.reason) || r.reason.fromSession) continue;
          if (r.reason.fromFailureCache) {
            // Tried in an earlier round: extend the standing
            // entry in place, before any sweep can drop it.
            const entry = failures.get(cacheKey(name, id));
            if (entry) {
              if (entry.until < retryAfterUntil) entry.until = retryAfterUntil;
              entry.retryAfterUntil = Math.max(entry.retryAfterUntil ?? 0, retryAfterUntil);
            } else if (!planned.some((p) => p.name === name)) {
              // The entry was already swept (its plain window
              // lapsed while this round ran): re-create it at
              // the Retry-After expiry, as the gone pair below
              // re-creates its swept side, keeping the original
              // failure moment the hit carried. Without this
              // the hold would reach nothing and the next
              // request would re-spend the fallback inside the
              // window the upstream asked to wait out.
              planned.push({
                name,
                error: r.reason,
                until: retryAfterUntil,
                failedAt:
                  typeof r.reason.failedAt === 'number' ? r.reason.failedAt : now,
                retryAfterUntil,
              });
            }
          } else if (!planned.some((p) => p.name === name)) {
            // No plain window (failure cache disabled): the Retry-After
            // hold alone suppresses the repeat fetch.
            planned.push({
              name,
              error: r.reason,
              until: retryAfterUntil,
              failedAt: typeof r.reason.failedAt === 'number' ? r.reason.failedAt : now,
              retryAfterUntil,
            });
          }
        }
      }
      if (videoGone()) {
        // Align both primaries to the later expiry, before sweeping
        // or inserting: the hit side must not lapse first and spend
        // alternating lone re-fetches, and steady traffic must not
        // slide the pair to a fresh window. Aligning first also keeps
        // the insert's sweep from dropping the entry being extended.
        const primaryPlanned = planned.filter(
          (p) => p.name === 'visionos' || p.name === 'android_vr'
        );
        const primaryEntries = ['visionos', 'android_vr']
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
          for (const [name, r] of [['visionos', visionos], ['android_vr', androidVr]]) {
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
                failedAt: typeof r.reason.failedAt === 'number' ? r.reason.failedAt : now,
              });
            }
          }
        }
      }
      for (const p of planned) {
        insertFailure(p.name, p.error, p.until, p.failedAt, p.retryAfterUntil ?? 0);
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

      if (visionos.status === 'rejected' && androidVr.status === 'fulfilled') {
        // Layer 2: ANDROID_VR answered, so IOS replaces VISIONOS at once on
        // the same session; no refresh retry completes the set.
        ios = await settled(attempt('ios'));
        throwIfAborted(signal);
      } else if (
        visionos.status === 'rejected' &&
        androidVr.status === 'rejected' &&
        !videoGone()
      ) {
        // Both primaries rejected and not gone. If both freshly
        // refused, arm the cooldown provisionally (below) so rounds
        // starting now do not each spend a retry loop; the window
        // runs its course even if the final tally misses layer 5.
        const freshRefusals = primaries.filter(isFreshRefusal);
        // Stale-evidence guard (see lastSuccessAt), sequence included.
        // A Retry-After extends the provisional window as it does
        // the final one.
        if (
          freshRefusals.length === primaries.length &&
          roundStartedAt >= lastSuccessAt &&
          lastSuccessSeq === successSeqAtStart
        ) {
          armRefusalCooldown(round, retryAfterUntilOf(freshRefusals));
        }
        // Layer 3: back off, replace the session, retry only the
        // refused primaries. A non-exempt round skips this while the
        // cooldown runs; an exempt round continues, subject to the
        // Retry-After floor checks below.
        for (const delay of retryDelaysMs) {
          if (cooldownBlocks(round)) break;
          // Only a fresh refusal earns a retry: a failure-cache hit
          // already had its round and brings no new upstream answer.
          const freshRefused = primaries.filter(isFreshRefusal);
          if (!freshRefused.length) break;
          // A Retry-After outranks the backoff: wait out what
          // remains of it -- measured from each refusal's
          // failure moment, so time already spent on the other
          // primary or an earlier retry is not waited twice --
          // if the remainder fits the configured schedule, else
          // do not retry inside it.
          const judgedAt = Date.now();
          const retryAfterRemainingMs = Math.max(
            0,
            ...freshRefused.map(
              (r) =>
                (typeof r.reason.failedAt === 'number' ? r.reason.failedAt : judgedAt) +
                (r.reason.retryAfterMs || 0) -
                judgedAt
            )
          );
          if (retryAfterRemainingMs > retryDelaysMs[retryDelaysMs.length - 1]) break;
          // Another round's Retry-After floor binds this retry too,
          // exempt or not, on the same fit-or-skip rule.
          const floorRemainingMs = cooldownRetryAfterUntil - judgedAt;
          if (floorRemainingMs > retryDelaysMs[retryDelaysMs.length - 1]) break;
          await sleep(
            Math.max(delay, retryAfterRemainingMs, floorRemainingMs) +
              Math.random() * 100,
            signal
          );
          if (Date.now() < cooldownRetryAfterUntil) break;
          // Re-judge the cooldown after the backoff, before replacing
          // the session: a window armed meanwhile stops a non-exempt
          // round here. An exempt round continues.
          if (cooldownBlocks(round)) break;
          const fresh = await raceAbort(currentSession(sess, sess === null), signal);
          if (!fresh || sameSession(fresh, sess)) break; // nowhere better to go
          adoptSession(fresh);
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
        if (visionos.status === 'rejected' && !videoGone()) {
          ios = await settled(attempt('ios'));
          throwIfAborted(signal);
        }
      }

      // Layer 4: only when no adaptive source answered, and never
      // for a gone video.
      if (
        !videoGone() &&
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
      const isExpiredSource = (r) => {
        const expiresInSeconds = expiresInSecondsOf(r.value.data);
        return (
          expiresInSeconds !== null &&
          r.value.fetchedAt + expiresInSeconds * 1_000 <= payloadNow
        );
      };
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
      // A fresh adaptive success clears the cooldown down to the
      // Retry-After floor, exempt round or not, in any finishing
      // order: the egress answers again. Three bounds: a
      // cache-only payload proves nothing, a success fetched
      // before the last arming is stale evidence, and the floor
      // is never shortened. An IOS_PRODUCER-only success is none of
      // that evidence -- the adaptive sources still refused --
      // so it clears nothing, does not count as the last success,
      // and the round instead arms the cooldown on the same
      // tally as a failed round.
      const freshResults = [...liveByName.entries()]
        .filter(([name, r]) => name !== 'ios_producer' && !r.value.cached)
        .map(([, r]) => r);
      const freshSuccess = freshResults.length > 0;
      if (freshSuccess) {
        const freshFetchedAt = Math.max(...freshResults.map((r) => r.value.fetchedAt));
        if (freshFetchedAt >= cooldownArmedAt) {
          // Clearing down to the floor keeps the generation: an
          // exempt round still running keeps its exemption for
          // the floor-bound remainder, so a retry that must wait
          // the floor out is not lost. No exemption carries into
          // a later window either way -- arming a fresh window
          // (armCooldown, once the cleared end has passed) is
          // what advances the generation, and a round's entry is
          // deleted when it ends.
          cooldownUntil = Math.min(cooldownUntil, cooldownRetryAfterUntil);
        }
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
        // fills the payload without being the full set. Cached sources
        // count: the body deadline bounds the URLs' remaining life.
        const complete =
          liveAndroidVr !== undefined &&
          hasVideoAndAudio(liveAndroidVr.value.data) &&
          trackSource !== undefined &&
          hasVideoAndAudio(trackSource.value.data);
        // Body deadline, fixed once per round so subscribers share it
        // and handover/serialization time counts against it: the
        // earliest source bound -- sooner of URL expiry (from fetch
        // start; no stated expiry, no URL bound) and the reported
        // cache expiry -- and never past the bodyCacheTtlMs span.
        // The cache bound stops aged sources, above all one stating
        // no expiry, from restarting the clock.
        const now = Date.now();
        let sourceBoundUntil = Infinity;
        for (const r of liveResults) {
          const expiresInSeconds = expiresInSecondsOf(r.value.data);
          const urlBoundUntil =
            expiresInSeconds === null
              ? Infinity
              : r.value.fetchedAt + expiresInSeconds * 1_000;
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
            // Capped at the partial-body span: a Retry-After-held entry
            // must not keep a partial body standing for its whole window.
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
      if (
        token === null ||
        typeof token !== 'object' ||
        token.record === undefined ||
        failureDeletionGenerations.get(token.id) !== token.record
      ) {
        return false;
      }
      // Touch on hits too, so a served body keeps its record.
      touchGeneration(token.id, token.record);
      return true;
    },
  };
}

module.exports = { createStreamService };
