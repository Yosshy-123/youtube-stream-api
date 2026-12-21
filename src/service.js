'use strict';
// Stream service: fetch/cache player responses, shape payload.
// Invariants (details at each site below):
// - VISIONOS + ANDROID_VR in parallel, unioned. IOS replaces
//   VISIONOS only as specified at its call sites; ANDROID_VR
//   failure alone is not compensated by IOS (it adds no
//   surround), but a merged adaptive set missing a whole
//   group (video or audio) is complemented by IOS if it has
//   not run, and then by IOS_PRODUCER if a whole group is
//   still missing — whether IOS ran as the replacement or
//   as the complement does not decide the producer.
// - A restriction is the video's: no fallback, retry, producer
//   or cooldown tally, and the restricted answer itself earns
//   no background replacement — except the both-main-routes-404
//   IOS attempt, which a region restriction (404) rides. A
//   fresh refusal beside it still earns background replacement,
//   on success, total failure and abort alike. Unknown status
//   is a plain 502 failure, never gone and never a refusal.
// - Retry only with no adaptive answer, on fresh refusal
//   other than HTTP 429 (rate limiting: no short-interval
//   retry; the failure cache and cooldown receive it, and
//   Retry-After is not read).
// - IOS_PRODUCER only when no adaptive source answered, or
//   IOS already ran and the merged adaptive set is still
//   missing a whole group, and the video is neither
//   confirmed gone nor restricted.
// - Empty, wrong-video, expired or invalid-lifetime answers
//   are failures, never cached successes. A source expiring
//   mid-round is dropped with its cache entry and leaves no
//   failure entry.
// - Concurrent callers share a round; it aborts only when the
//   last disconnects.

const CLIENTS = require('./clients');
const { httpError, abortError, isAbortError, isHttpError } = require('./errors');
const { sameSession } = require('./session');
const { entryCharge } = require('./cache');
const {
  buildPayload,
  hasUsableStreams,
  hasVideoAndAudio,
  streamGroups,
  expiresInSecondsOf,
  cacheablePlayerResponse,
} = require('./streams');

// IOS is not a main route (see its call sites). The adaptive
// clients in route priority order (IOS in VISIONOS's slot); the
// producer merges last and is not adaptive. Fallbacks and
// retries take the limiter's priority lane, ahead of new main
// routes; that lane is not the route priority order.
const MAIN_CLIENTS = ['visionos', 'android_vr'];
const ADAPTIVE_CLIENTS = ['visionos', 'ios', 'android_vr'];
const ROUTE_PRIORITY_ORDER = [...ADAPTIVE_CLIENTS, 'ios_producer'];
const PRIORITY_LANE_CLIENTS = new Set(['ios', 'ios_producer']);
// One key spelling for success and failure caches.
const cacheKey = (name, id) => `${name}:${id}`;
// The tombstone cap below is a design choice, for a map with
// a different lifetime from failure entries. The failure
// cache's own entry cap and counted-size budget are wiring
// values (config.js), like the other two caches' budgets.
// Tombstone grace/cap (getStreams); past the cap the oldest
// tombstone's delay is dropped.
const TOMBSTONE_GRACE_MS = 1_000;
const TOMBSTONE_MAX_ENTRIES = 1_000;
// Fresh refusals needed to arm the refusal cooldown
// (design choice).
const MIN_REFUSALS_TO_ARM_COOLDOWN = 2;
const evictOldest = (map, maxEntries) => {
  while (map.size > maxEntries) map.delete(map.keys().next().value);
};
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

const settled = (p) =>
  p.then(
    (value) => ({ status: 'fulfilled', value }),
    (reason) => ({ status: 'rejected', reason })
  );

const throwIfAborted = (signal) => {
  if (signal.aborted) throw abortError();
};

// A disconnect does not wait; shared work continues for others.
function raceAbort(promise, signal) {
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

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    // Ref'd: an awaited wait must settle even if nothing else
    // holds the process (contrast the unref'd background timers).
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

function createStreamService({
  fetchPlayer,
  cache,
  session: sessionProvider,
  retryDelaysMs,
  refusalCooldownMs,
  failureCacheMs,
  longFailureCacheMs,
  failureCacheMaxEntries,
  failureCacheMaxCharge,
}) {
  // When the refusal cooldown ends (0 = none).
  let cooldownUntilAt = 0;
  // Only an adaptive success fetched at/after arming is
  // evidence against the window.
  let cooldownArmedAt = 0;
  // Window starters, exempt for their own retries. The
  // generation stops an exemption carrying into a later window.
  const cooldownExempt = new Map();
  let cooldownGeneration = 0;
  const cooldownBlocks = (round) =>
    Date.now() < cooldownUntilAt && cooldownExempt.get(round) !== cooldownGeneration;
  // A window is fixed once started and never extended:
  // extending it on every refusal-dominated round would let
  // steady traffic (a fresh refusal each failure-window)
  // postpone session replacement forever. The starter is
  // exempt for its own retries; a round meeting the
  // conditions inside a running window changes nothing.
  const armRefusalCooldown = (round) => {
    const now = Date.now();
    if (now < cooldownUntilAt) return null;
    cooldownGeneration++;
    cooldownExempt.set(round, cooldownGeneration);
    cooldownUntilAt = now + refusalCooldownMs;
    cooldownArmedAt = now;
    return cooldownGeneration;
  };
  // Last fresh adaptive success (producer-only is not evidence
  // of recovery). A round predating it must not arm cooldown;
  // the sequence orders a success in its starting millisecond.
  let lastSuccessAt = 0;
  let lastSuccessSeq = 0;
  // Taken once at round start; coalesced subscribers share
  // it, so a late-landing older round never looks newer than
  // a later round that built and stored first (app.js body
  // cache, the same disposition as the success and failure
  // caches' late-landing guards).
  let nextRoundSeq = 0;
  const failures = new Map();
  // Counted size by cache.js's one definition (entryCharge)
  // over the retained strings (message, restriction kind).
  // Every deletion goes through deleteFailure so the charge
  // cannot drift. The reason itself is never truncated.
  let failureCharge = 0;
  const failureChargeOf = (key, error) =>
    entryCharge(key, error.restricted ? [error.message, error.restricted] : [error.message]);
  const deleteFailure = (key) => {
    const entry = failures.get(key);
    if (entry) {
      failureCharge -= entry.charge;
      failures.delete(key);
    }
  };
  // A success deletes a failure that does not postdate it: a
  // late-landing older round must not delete a newer standing
  // failure. At an equal moment the success wins, as it does
  // when a failure insert judges against a standing success.
  const deleteFailureUpTo = (key, time) => {
    const entry = failures.get(key);
    if (entry && entry.failedAt <= time) deleteFailure(key);
  };
  const evictFailures = () => {
    while (
      failures.size > failureCacheMaxEntries ||
      failureCharge > failureCacheMaxCharge
    ) {
      deleteFailure(failures.keys().next().value);
    }
  };
  // Earliest failure expiry; deletions never raise it, so a
  // sweep can run early, never late.
  let nextFailureExpiryAt = Infinity;
  const noteFailureExpiry = (untilAt) => {
    if (untilAt < nextFailureExpiryAt) nextFailureExpiryAt = untilAt;
  };
  // Inserts sweep before evicting.
  const sweepExpiredFailures = (now) => {
    if (now < nextFailureExpiryAt) return;
    nextFailureExpiryAt = Infinity;
    for (const [key, entry] of failures) {
      if (now >= entry.untilAt) deleteFailure(key);
      else noteFailureExpiry(entry.untilAt);
    }
  };
  // One cached player fetch. Non-OK, OK-but-unusable and
  // wrong-video (missing videoId is not a mismatch) answers
  // are errors, never cached successes; the
  // session used rides on the error for background replacement.
  // Only validated answers enter the success cache.
  // bypassFailureCache is set only by the retry, which would
  // otherwise re-read its own first attempt's entry.
  async function getPlayer(
    id,
    clientKey,
    ensureSession,
    signal,
    { bypassFailureCache = false, priorityLane = false } = {}
  ) {
    throwIfAborted(signal);
    const key = cacheKey(clientKey, id);
    const hit = cache.getEntry(key);
    if (hit) {
      deleteFailureUpTo(key, hit.storedAt);
      return {
        data: hit.value,
        cached: true,
        fetchedAt: hit.storedAt,
        cacheExpiresAt: hit.expiresAt,
      };
    }
    if (!bypassFailureCache) {
      const failed = failures.get(key);
      if (failed) {
        if (Date.now() < failed.untilAt) {
          failures.delete(key);
          failures.set(key, failed);
          const err = httpError(failed.error.code, failed.error.message);
          if (failed.error.upstreamStatusCode) err.upstreamStatusCode = failed.error.upstreamStatusCode;
          // No sessionUsed on a hit (stripped when recorded);
          // a hit earns no background replacement.
          if (failed.error.restricted) err.restricted = failed.error.restricted;
          // Original failure moment, kept for the late-landing
          // guard and the round-end pass.
          err.failedAt = failed.failedAt;
          err.fromFailureCache = true;
          throw err;
        }
        deleteFailure(key);
      }
    }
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
      fetchedAt = Date.now();
      return session;
    };
    let data;
    try {
      data = await fetchPlayer(id, CLIENTS[clientKey], resolveSession, { signal, priorityLane });
    } catch (e) {
      if (session) e.sessionUsed = session;
      throw e;
    }
    const sessionFailure = (code, message) => {
      const err = httpError(code, message);
      err.sessionUsed = session;
      return err;
    };
    // Identity before content: only a non-empty stated string
    // id can name a different video (a non-string or empty id
    // is missing, as with every other string field's identity),
    // and another video's
    // playability outcome must not be read as this video's —
    // its restriction, refusal or gone answer would otherwise
    // drive this video's retry, fallback and failure cache.
    const statedId = data.videoDetails?.videoId;
    if (typeof statedId === 'string' && statedId !== '' && statedId !== id) {
      throw sessionFailure(502, 'upstream returned a different video');
    }
    const { status, reason, subreason } = data.playabilityStatus ?? {};
    if (status !== 'OK') {
      // Reason text for classification and the error message:
      // a part with no text in it contributes nothing, so the
      // message is never blank.
      const detailParts = [reason, subreason].filter(
        (v) => typeof v === 'string' && v.trim() !== ''
      );
      const detailText = detailParts.join(' ');
      // Each part is classified on its own: a phrase split
      // across reason and subreason is not a stated phrase.
      const restricted =
        AGE_STATUSES.has(status) || detailParts.some((v) => AGE_REASON_RE.test(v))
          ? 'age'
          : detailParts.some((v) => REGION_REASON_RE.test(v))
            ? 'region'
            : null;
      const unknown =
        !restricted && status !== 'LOGIN_REQUIRED' && !KNOWN_UNPLAYABLE_STATUSES.has(status);
      const err = sessionFailure(
        restricted === 'region' ? 404 : restricted === 'age' || status === 'LOGIN_REQUIRED' ? 403 : unknown ? 502 : 404,
        detailText ||
          `playability: ${
            typeof status === 'string' && status.trim() !== '' ? status : 'unknown'
          }`
      );
      if (restricted) err.restricted = restricted;
      throw err;
    }
    if (!hasUsableStreams(data)) {
      throw sessionFailure(502, 'upstream returned no usable streams');
    }
    // Invalid or too-short lifetime: failed fetch, never
    // response-cached or completing a set.
    const expiresInSeconds = expiresInSecondsOf(data);
    if (Number.isNaN(expiresInSeconds)) {
      throw sessionFailure(502, 'upstream returned an invalid stream lifetime');
    }
    if (expiresInSeconds <= 0) {
      throw sessionFailure(502, 'upstream returned already-expired streams');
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
    return { data, cached: false, fetchedAt, cacheExpiresAt };
  }

  // Refusal: LOGIN_REQUIRED or HTTP-level 403/429. Restricted
  // answers and unknown statuses are never refusals. A 429
  // still tallies for the cooldown and earns background
  // replacement, but is never retried at a short interval:
  // it is rate limiting, and Retry-After is not read.
  const isRefusal = (r) =>
    r?.status === 'rejected' &&
    !r.reason.restricted &&
    (r.reason.code === 403 ||
      r.reason.upstreamStatusCode === 403 ||
      r.reason.upstreamStatusCode === 429);
  // Reached upstream this round, not a failure-cache replay.
  const isFreshRefusal = (r) => isRefusal(r) && !r.reason.fromFailureCache;
  const isFreshRetryableRefusal = (r) =>
    isFreshRefusal(r) && r.reason.upstreamStatusCode !== 429;
  // Refusal: replace freshly refused sessions in the
  // background; the response never waits, nothing is retried.
  // Only a landed different session deletes the exact failure
  // entries this round recorded. No landing, an
  // already-replaced target, or a newer entry deletes nothing.
  function refreshRefusalSessionsInBackground(id, entries) {
    const bySession = new Map();
    for (const [name, r] of entries) {
      if (!isFreshRefusal(r)) continue;
      const session = r.reason.sessionUsed;
      if (!session) continue;
      const groupKey = session.generation;
      let group = bySession.get(groupKey);
      if (!group) {
        group = { session, entries: [] };
        bySession.set(groupKey, group);
      }
      group.entries.push({ key: cacheKey(name, id), error: r.reason });
    }
    for (const { session, entries } of bySession.values()) {
      sessionProvider.refresh(session, { background: true }).then((fresh) => {
        if (!fresh || sameSession(fresh, session)) return;
        for (const { key, error } of entries) {
          const entry = failures.get(key);
          if (entry?.error !== error) continue;
          deleteFailure(key);
        }
      });
    }
  }

  const inflight = new Map();
  // Aborted rounds' tombstones: the next round waits for both
  // grace and unwinding. Past the cap the oldest delay drops;
  // a round already waiting holds the object and keeps waiting.
  const tombstones = new Map();

  function getStreams(id, { signal }) {
    if (signal.aborted) return Promise.reject(abortError());
    let entry = inflight.get(id);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, subscribers: 0, settled: false, started: false, promise: null };
      const tombstone = tombstones.get(id);
      const run = async () => {
        if (tombstone) {
          // Disconnecting during the wait abandons this round;
          // the tombstone stands.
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
        // A started round leaves a tombstone; one still waiting
        // out an earlier tombstone leaves it standing.
        if (inflight.get(id) === entry) inflight.delete(id);
        if (entry.started) {
          const tombstone = {
            readyAt: Date.now() + TOMBSTONE_GRACE_MS,
            settled: entry.promise.then(
              () => {},
              () => {}
            ),
          };
          tombstones.delete(id);
          tombstones.set(id, tombstone);
          evictOldest(tombstones, TOMBSTONE_MAX_ENTRIES);
          // Drop once it can delay nobody; if a round is in
          // flight, reschedule for after its wait/disconnect.
          // Unref'd: cleanup is background maintenance, and a
          // waiting round holds the process itself.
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
    const roundSeq = ++nextRoundSeq;
    const roundStartedAt = Date.now();
    const successSeqAtStart = lastSuccessSeq;
    // Lazy session resolution, shared until adoptSession swaps
    // in a replacement for later fetches. A cache-only round may
    // never resolve one.
    let session = null;
    let sessionPromise = null;
    const ensureSession = () => {
      if (!sessionPromise) {
        sessionPromise = sessionProvider.get().then((resolved) => {
          session = resolved;
          return resolved;
        });
      }
      return sessionPromise;
    };
    const adoptSession = (fresh) => {
      session = fresh;
      sessionPromise = Promise.resolve(fresh);
    };

    // X-Cache HIT only when every answer came from cache.
    let allCached = true;
    // The one failure insert: expired entries sweep at the real
    // now before either cap evicts anything live, so a lapsed
    // round-end entry does not push a live one out.
    const insertFailure = (name, error, untilAt, failedAt) => {
      // Only an HTTP-shaped failure is recorded. An internal
      // error (no outward status: a session-provider failure,
      // say) surfaces as itself and must not poison the window
      // for a repeat that could succeed. A local-resource
      // failure (player.js's in-flight decoded budget) says
      // nothing about the route, so it is not recorded either.
      if (!isHttpError(error) || error.localResourceFailure) return;
      const key = cacheKey(name, id);
      // The one cache disposition (cache.js), in its order:
      // expired entries sweep at insertion, then an entry
      // already expired at insertion is not stored and evicts
      // no live entry.
      const now = Date.now();
      sweepExpiredFailures(now);
      if (untilAt <= now) return;
      const standing = failures.get(key);
      // Re-recording the standing entry unchanged (the
      // round-end pass over an attempt's own insert) must not
      // churn LRU order: only a changed entry is deleted and
      // re-inserted. The same error with a changed window
      // (the round-end long-window judgment) still replaces.
      if (
        standing &&
        standing.error === error &&
        standing.untilAt === untilAt &&
        standing.failedAt === failedAt
      ) {
        return;
      }
      // A late-landing older round (its coalescing tombstone
      // evicted under a disconnect flood) must not overwrite a
      // newer standing entry with its older failure; an equal
      // failure moment does not replace either (the body
      // cache's disposition).
      if (standing && standing.error !== error && standing.failedAt >= failedAt) return;
      // Nor does a failure land over a success fetched at or
      // after it: that standing success is the newer answer
      // for the route.
      const successStoredAt = cache.liveStoredAt(key);
      if (successStoredAt !== undefined && successStoredAt >= failedAt) return;
      const charge = failureChargeOf(key, error);
      // An entry over the whole budget is not stored and evicts
      // no live entry, leaving a standing entry for this key
      // (a retry's first attempt, say) in place.
      if (charge > failureCacheMaxCharge) return;
      deleteFailure(key);
      failures.set(key, { error, untilAt, failedAt, charge });
      failureCharge += charge;
      noteFailureExpiry(untilAt);
      evictFailures();
    };
    // Every attempt error, including ones a retry replaces:
    // a replaced main route's error can still be the object the
    // failure cache holds if the retry aborts.
    const attemptErrors = [];
    const attempt = (name, options = {}) => {
      // Fallbacks/retries queue ahead of new mainResults.
      const priorityLane =
        PRIORITY_LANE_CLIENTS.has(name) || options.bypassFailureCache === true;
      return getPlayer(id, name, ensureSession, signal, { ...options, priorityLane }).then(
        (r) => {
          if (!r.cached) allCached = false;
          return r;
        },
        (e) => {
          attemptErrors.push(e);
          // Failure-cache hits keep their original moment.
          e.failedAt = e.fromFailureCache ? e.failedAt : Date.now();
          if (!e.fromFailureCache) allCached = false;
          // Record as it completes: a disconnect or racing
          // repeat must not re-spend a failed fetch.
          if (!e.fromFailureCache && !isAbortError(e)) {
            // Restricted takes the long window from the start.
            const ttlMs = e.restricted ? longFailureCacheMs : failureCacheMs;
            insertFailure(name, e, e.failedAt + ttlMs, e.failedAt);
          }
          throw e;
        }
      );
    };

    // Results by client, in surfacing/route-priority order (the
    // clients.js table): IOS sits in VISIONOS's slot.
    const byName = {
      visionos: null,
      ios: null,
      android_vr: null,
      ios_producer: null,
    };
    const namedResults = () =>
      ROUTE_PRIORITY_ORDER.map((name) => [name, byName[name]]);

    // Cooldown tally, shared by arming and by the clearing /
    // last-success judgment: a round is refusal-dominated at
    // two or more fresh refusals among its per-route final
    // results. Failure-cache hits and restricted answers are
    // never fresh refusals, so a lone refusal never dominates
    // and a cached success cannot dilute fresh refusals. A
    // round predating the last fresh adaptive success arms
    // nothing. A running window is never shortened or extended.
    const refusalDominated = (attempted) =>
      attempted.filter(isFreshRefusal).length >= MIN_REFUSALS_TO_ARM_COOLDOWN;
    const maybeArmCooldown = (attempted) => {
      if (roundStartedAt < lastSuccessAt || lastSuccessSeq !== successSeqAtStart) return;
      if (!refusalDominated(attempted)) return;
      armRefusalCooldown(round);
    };
    // The clearing / last-success judgment, once however the
    // round ends (payload, total failure, abort or internal
    // error): a fresh adaptive success that is not expired
    // clears and records, unless the final tally is still
    // refusal-dominated — both main routes refusing fresh
    // through their retries beside a fresh IOS success is the
    // refusal pattern continuing, not recovery, so the window
    // is armed or kept and the last success does not move. An
    // exempt round whose retry succeeds leaves final refusals
    // below the tally and clears as usual. Cache-only and
    // producer-only successes prove nothing; they arm on the
    // usual tally. The once flag keeps a throw after the
    // payload-path judgment from judging twice.
    let cooldownJudged = false;
    // Generation this round armed provisionally before its
    // retry (below), if it started that window itself.
    let provisionalGeneration = null;
    const judgeCooldown = (freshResults, attempted) => {
      if (cooldownJudged) return;
      cooldownJudged = true;
      // A provisional window whose final tally is not
      // refusal-dominated has no root left: the retry turned
      // a refusal into a restriction or another failure, and
      // the final result, not the path to it, decides. Only
      // the generation this round started is cleared.
      if (
        provisionalGeneration !== null &&
        provisionalGeneration === cooldownGeneration &&
        !refusalDominated(attempted)
      ) {
        cooldownUntilAt = 0;
      }
      if (freshResults.length > 0 && !refusalDominated(attempted)) {
        const freshFetchedAt = Math.max(...freshResults.map((r) => r.value.fetchedAt));
        if (freshFetchedAt >= cooldownArmedAt) cooldownUntilAt = 0;
        lastSuccessAt = Date.now();
        lastSuccessSeq++;
      } else {
        maybeArmCooldown(attempted);
      }
    };

    // Background replacement for this round's fresh refusals,
    // asked once whichever way the round ends — payload, total
    // failure or abort. Grouping reads sessionUsed, so this
    // runs before stripRecordedSessions on every path; the
    // grouping itself skips restricted answers and
    // failure-cache hits, so a round of only those asks
    // nothing.
    let refusalSessionsRefreshed = false;
    const refreshRefusalsOnce = () => {
      if (refusalSessionsRefreshed) return;
      refusalSessionsRefreshed = true;
      refreshRefusalSessionsInBackground(id, namedResults());
    };

    // Strip sessionUsed once grouping is done, so the failure
    // cache (the same objects) does not retain it. Identity is
    // untouched, so the landing check still matches.
    const stripRecordedSessions = () => {
      for (const reason of attemptErrors) delete reason.sessionUsed;
    };

    const rejected404 = (r) => r?.status === 'rejected' && r.reason.code === 404;
    const restrictedResult = (r) => r?.status === 'rejected' && Boolean(r.reason.restricted);
    // OK-but-empty is 502 and never counts here.
    const videoGone = () => rejected404(byName.visionos) && rejected404(byName.android_vr);
    const goneConfirmed = () => videoGone() && rejected404(byName.ios);

    // Record final failures from their failure moments, once:
    // the round-end call and the catch both reach here, and a
    // second pass would only churn cache order.
    let failuresRecorded = false;
    const recordFailures = () => {
      if (failuresRecorded) return;
      failuresRecorded = true;
      for (const [name, r] of namedResults()) {
        if (r?.status !== 'rejected') continue;
        if (r.reason.fromFailureCache) {
          // A replayed adaptive 404 in a gone round takes the
          // same long window a fresh one does: the window
          // follows the result, not how it was observed.
          if (
            videoGone() &&
            ADAPTIVE_CLIENTS.includes(name) &&
            r.reason.code === 404
          ) {
            const entry = failures.get(cacheKey(name, id));
            if (
              entry &&
              entry.failedAt === r.reason.failedAt &&
              entry.untilAt > Date.now()
            ) {
              entry.untilAt = Math.max(
                entry.untilAt,
                r.reason.failedAt + longFailureCacheMs
              );
              noteFailureExpiry(entry.untilAt);
            }
          }
          continue;
        }
        if (isAbortError(r.reason)) continue;
        const ttlMs =
          r.reason.restricted ||
          (videoGone() && ADAPTIVE_CLIENTS.includes(name) && r.reason.code === 404)
            ? longFailureCacheMs
            : failureCacheMs;
        // Later retry/fallback time does not push the window
        // out; each route's record expires from its own
        // failure moment.
        const failedAt = r.reason.failedAt;
        insertFailure(name, r.reason, failedAt + ttlMs, failedAt);
      }
      sweepExpiredFailures(Date.now());
    };

    // The catch records completed failures on the way out too.
    try {
      let mainResults = await Promise.allSettled(MAIN_CLIENTS.map((name) => attempt(name)));
      // Assign before the abort check, so recordFailures sees
      // the pair on the way out.
      [byName.visionos, byName.android_vr] = mainResults;
      throwIfAborted(signal);

      const anyRestricted = () => restrictedResult(byName.visionos) || restrictedResult(byName.android_vr);
      if (byName.visionos.status === 'rejected' && byName.android_vr.status === 'fulfilled') {
        // ANDROID_VR answered: IOS replaces VISIONOS at once on
        // the same session; no retry waits. Restricted: none.
        if (!anyRestricted()) {
          byName.ios = await settled(attempt('ios'));
          throwIfAborted(signal);
        }
      } else if (byName.visionos.status === 'rejected' && byName.android_vr.status === 'rejected') {
        if (videoGone()) {
          // Both 404: IOS once. A region restriction rides this
          // attempt; age restriction (403) never reaches it.
          // IOS 404 too confirms gone.
          byName.ios = await settled(attempt('ios'));
          throwIfAborted(signal);
        } else {
          // Both freshly refused: arm provisionally so rounds
          // starting now do not each spend a retry loop. If the
          // final tally is not refusal-dominated, judgeCooldown
          // clears the generation this round started.
          const freshRefusals = mainResults.filter(isFreshRefusal);
          if (
            freshRefusals.length === mainResults.length &&
            roundStartedAt >= lastSuccessAt &&
            lastSuccessSeq === successSeqAtStart
          ) {
            provisionalGeneration = armRefusalCooldown(round);
          }
          // Back off, replace session, retry refused mainResults.
          for (const delay of retryDelaysMs) {
            // Re-judged each iteration: a retry can itself turn
            // restricted.
            if (anyRestricted()) break;
            if (cooldownBlocks(round)) break;
            // A failure-cache hit brings no new answer.
            const freshRefused = mainResults.filter(isFreshRetryableRefusal);
            if (!freshRefused.length) break;
            // No session was ever resolved (or the provider
            // resolved none): there is nothing to replace, so
            // the backoff would be dead time before the same
            // break. Stop before sleeping.
            if (!session) break;
            await sleep(delay, signal);
            // A window armed during backoff stops a non-exempt
            // round before it spends a replacement.
            if (cooldownBlocks(round)) break;
            const fresh = await raceAbort(sessionProvider.refresh(session), signal);
            if (!fresh || sameSession(fresh, session)) break;
            adoptSession(fresh);
            // And once more before spending the retry.
            if (cooldownBlocks(round)) break;
            mainResults = await Promise.all(
              mainResults.map((r, i) =>
                isFreshRetryableRefusal(r)
                  ? settled(attempt(MAIN_CLIENTS[i], { bypassFailureCache: true }))
                  : r
              )
            );
            [byName.visionos, byName.android_vr] = mainResults;
            throwIfAborted(signal);
            if (byName.visionos.status === 'fulfilled' || byName.android_vr.status === 'fulfilled') break;
          }
          if (byName.visionos.status === 'rejected' && !anyRestricted()) {
            byName.ios = await settled(attempt('ios'));
            throwIfAborted(signal);
          }
        }
      }

      // Complement a merged adaptive set missing a whole
      // group: IOS if it has not run, then the producer if a
      // whole group is still missing (the producer also keeps
      // its standing case, no adaptive source answered at
      // all). Judged on the merged set alone, so an IOS that
      // ran as the complement and still left a group missing
      // reaches the producer exactly as one that ran as the
      // replacement does. Gone confirmed or any restriction
      // stops both; a source expiring at assembly does not
      // retrigger either.
      const missingGroup = () => {
        const groups = { video: false, audio: false };
        let answered = false;
        for (const name of ADAPTIVE_CLIENTS) {
          const r = byName[name];
          if (r?.status !== 'fulfilled') continue;
          answered = true;
          const own = streamGroups(r.value.data);
          groups.video ||= own.video;
          groups.audio ||= own.audio;
        }
        return answered && groups.video !== groups.audio;
      };
      const complementAllowed = () =>
        !goneConfirmed() && !anyRestricted() && !restrictedResult(byName.ios);
      if (byName.ios === null && complementAllowed() && missingGroup()) {
        byName.ios = await settled(attempt('ios'));
        throwIfAborted(signal);
      }
      const noAdaptiveAnswered = () =>
        ADAPTIVE_CLIENTS.every(
          (name) => byName[name]?.status !== 'fulfilled'
        );
      if (
        complementAllowed() &&
        (noAdaptiveAnswered() || missingGroup())
      ) {
        byName.ios_producer = await settled(attempt('ios_producer'));
        throwIfAborted(signal);
      }

      const entries = namedResults();
      const results = entries.map(([, r]) => r);

      recordFailures();

      // Drop sources expiring mid-round, with their cache
      // entries; nothing replaces them this round, and no
      // failure entry is left.
      const payloadNow = Date.now();
      const droppedExpiredNames = [];
      const liveByName = new Map();
      for (const [name, r] of entries) {
        if (r?.status !== 'fulfilled') continue;
        const urlBoundUntilAt =
          r.value.fetchedAt + expiresInSecondsOf(r.value.data) * 1_000;
        if (urlBoundUntilAt <= payloadNow) {
          droppedExpiredNames.push(name);
          cache.delete(cacheKey(name, id), r.value.fetchedAt);
        } else {
          liveByName.set(name, r);
        }
      }
      const liveResults = [...liveByName.values()];
      if (liveResults.length === 0) {
        // Dropped expired sources alone surface as expired;
        // beside a rejected route, that route's answer surfaces
        // by the usual priority, so a restriction or refusal is
        // not masked by an assembly-time expiry.
        if (!results.some((r) => r?.status === 'rejected')) {
          throw httpError(502, 'upstream returned already-expired streams');
        }
        const attempted = results.filter((r) => r?.status === 'rejected');
        // Surface a restriction first: it is a property of the
        // video, and the other answers must not mask it. Then
        // refusal, so it is not masked by a 404. After that,
        // 404 only when gone is confirmed or every attempted
        // route answered 404; a 404/502 mix is a 502 whichever
        // route said what, never the first route's answer.
        let surfaced =
          attempted.find((r) => r.reason.restricted) ??
          attempted.find((r) => r.reason.code === 403) ??
          attempted.find((r) => r.reason.upstreamStatusCode === 403 || r.reason.upstreamStatusCode === 429);
        if (!surfaced) {
          surfaced =
            goneConfirmed() || attempted.every((r) => r.reason.code === 404)
              ? attempted.find((r) => r.reason.code === 404)
              : attempted.find((r) => r.reason.code === 502) ??
                attempted.find((r) => r.reason.code !== 404);
        }
        throw surfaced.reason;
      }

      refreshRefusalsOnce();
      stripRecordedSessions();
      const freshResults = [...liveByName.entries()]
        .filter(([name, r]) => name !== 'ios_producer' && !r.value.cached)
        .map(([, r]) => r);
      judgeCooldown(freshResults, results.filter(Boolean));
      // After arming: leave no exemption behind.
      cooldownExempt.delete(round);

      {
        const payload = buildPayload(id, liveResults.map((r) => r.value.data));
        const liveAndroidVr = liveByName.get('android_vr');
        // Complete: a track source (VISIONOS or IOS, whichever
        // answered whole) and ANDROID_VR each answered with
        // both groups, or one side did and the other stably
        // answers 404 (for VR-complete, both VISIONOS and IOS).
        // Cached sources count; the deadline bounds URL life.
        const trackComplete = ['visionos', 'ios'].some((name) => {
          const r = liveByName.get(name);
          return r !== undefined && hasVideoAndAudio(r.value.data);
        });
        const vrComplete =
          liveAndroidVr !== undefined && hasVideoAndAudio(liveAndroidVr.value.data);
        const complete =
          (trackComplete && (vrComplete || rejected404(byName.android_vr))) ||
          (vrComplete && rejected404(byName.visionos) && rejected404(byName.ios));
        // Fixed once per round: the earliest reported cache
        // expiry. That expiry already caps each source at its
        // URL lifetime and the cache-wide TTL from its fetch
        // time, so aged sources cannot restart the clock.
        const now = Date.now();
        let sourceBoundUntilAt = Infinity;
        for (const r of liveByName.values()) {
          sourceBoundUntilAt = Math.min(sourceBoundUntilAt, r.value.cacheExpiresAt);
        }
        // The body is held no longer than its premises are
        // believed: with a failed source — a partial set, or a
        // complete set one side of which answered 404 or was
        // refused beside a whole replacement — only until that
        // source would be re-asked, so the failure window and
        // the body deadline lapse together. A failed source
        // with no failure entry cannot be bounded, so no body
        // cache. A partial set with none failed takes the
        // plain failure window, never full remaining lifetime;
        // only a complete set with nothing failed is held for
        // the sources' span. An expiry-dropped source leaves no
        // failure entry; it bounds the body by the plain
        // failure window, like a partial set.
        const failedNames = entries
          .filter(([, r]) => r?.status === 'rejected')
          .map(([name]) => name);
        let failureBoundUntilAt = null;
        if (failedNames.length === 0 && droppedExpiredNames.length === 0) {
          failureBoundUntilAt = complete
            ? Infinity
            : now + failureCacheMs;
        } else if (failedNames.every((name) => failures.has(cacheKey(name, id)))) {
          // No shorter cap: inside a gone/restricted window a
          // re-run would only replay the failure.
          failureBoundUntilAt = Math.min(
            ...failedNames.map((name) => failures.get(cacheKey(name, id)).untilAt),
            // A dropped source with a standing failure record
            // is re-asked when that record lapses, earlier than
            // the plain window when the record is older.
            ...droppedExpiredNames.map((name) =>
              Math.min(
                now + failureCacheMs,
                failures.get(cacheKey(name, id))?.untilAt ?? Infinity
              )
            )
          );
        }
        const bodyDeadlineAt =
          failureBoundUntilAt !== null
            ? Math.min(sourceBoundUntilAt, failureBoundUntilAt)
            : null;
        // A past deadline normalizes to null; no token issued.
        const bodyCacheUntilAt =
          bodyDeadlineAt !== null && bodyDeadlineAt > now ? bodyDeadlineAt : null;
        return {
          payload,
          cached: allCached,
          bodyCacheUntilAt,
          roundSeq,
        };
      }
    } catch (e) {
      recordFailures();
      // Abort and every other throw out of the round earn the
      // same background replacement as a payload or a total
      // failure; grouping precedes stripping, and the once
      // flag keeps a throw after an earlier call from asking
      // twice.
      refreshRefusalsOnce();
      // The judgment runs however the round ends, abort
      // included: a refusal-dominated round that disconnects
      // mid-flight arms the same window as one that completes
      // (abort rejections are not refusals), and a
      // fresh adaptive success that is not expired clears and
      // records the same way as on the payload path.
      const catchNow = Date.now();
      const catchEntries = namedResults();
      judgeCooldown(
        catchEntries
          .filter(
            ([name, r]) =>
              name !== 'ios_producer' &&
              r?.status === 'fulfilled' &&
              !r.value.cached &&
              r.value.fetchedAt + expiresInSecondsOf(r.value.data) * 1_000 > catchNow
          )
          .map(([, r]) => r),
        catchEntries.map(([, r]) => r).filter(Boolean)
      );
      stripRecordedSessions();
      cooldownExempt.delete(round);
      if (e.cached === undefined && !isAbortError(e)) {
        e.cached = allCached;
      }
      throw e;
    }
  }

  return { getStreams };
}

module.exports = { createStreamService };
