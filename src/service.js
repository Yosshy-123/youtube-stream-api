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
// producer merges last and is not adaptive. Fallbacks queue
// ahead of new main routes in the limiter.
const MAIN_CLIENTS = ['visionos', 'android_vr'];
const ADAPTIVE_CLIENTS = ['visionos', 'ios', 'android_vr'];
const ROUTE_PRIORITY_ORDER = [...ADAPTIVE_CLIENTS, 'ios_producer'];
const PRIORITY_CLIENTS = new Set(['ios', 'ios_producer']);
// One key spelling for success and failure caches.
const cacheKey = (name, id) => `${name}:${id}`;
// The tombstone cap below is a design choice, for a map with
// a different lifetime from failure entries. The failure
// cache's own entry cap and counted-size budget are wiring
// values (config.js), like the other two caches' budgets;
// the failure-deletion generation cap is the body cache's
// entry cap, injected for the same reason (one record per
// body that can stand).
// Tombstone grace/cap (getStreams); past the cap the oldest
// tombstone's delay is dropped.
const TOMBSTONE_GRACE_MS = 1_000;
const TOMBSTONE_MAX_ENTRIES = 1_000;
// Retry jitter, so rounds refused together do not retry in
// lockstep (design choice).
const RETRY_JITTER_MS = 100;
// Fresh refusals needed, with at least half the denominator,
// to arm the refusal cooldown (design choice).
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
// scan the whole text first.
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
  generationMaxEntries,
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
    if (now < cooldownUntilAt) return;
    cooldownGeneration++;
    cooldownExempt.set(round, cooldownGeneration);
    cooldownUntilAt = now + refusalCooldownMs;
    cooldownArmedAt = now;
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
  // Body-token currency is record identity: a replaced or
  // evicted record can never match again. It proves only that
  // no failure-entry deletion bumped this video since the body
  // was built — not that sources are the same. Every deletion
  // route (background replacement, a success deleting the
  // entry, eviction, expiry sweep, an insert replacing the
  // entry) goes through deleteFailure, which bumps; a bump
  // happens only when a deletion actually removes an entry.
  const failureDeletionGenerations = new Map();
  const evictOldestGenerations = () =>
    evictOldest(failureDeletionGenerations, generationMaxEntries);
  // A served body must not lose its record to colder videos.
  const touchGeneration = (id, record) => {
    failureDeletionGenerations.delete(id);
    failureDeletionGenerations.set(id, record);
  };
  const generationRecordFor = (id) => {
    let record = failureDeletionGenerations.get(id);
    if (record) {
      touchGeneration(id, record);
    } else {
      record = {};
      failureDeletionGenerations.set(id, record);
      evictOldestGenerations();
    }
    return record;
  };
  const bodyTokenFor = (id) => ({ id, record: generationRecordFor(id) });
  // Tokens issue lazily at store time, possibly after a bump
  // landed since build; the sequence tells that apart from a
  // record another round merely issued against.
  let failureDeletionBumpSeq = 0;
  const bumpFailureDeletion = (id) => {
    const bumpSeq = ++failureDeletionBumpSeq;
    // With no standing record there is no issued token to
    // stale and no record to adopt later: the sequence alone
    // makes a token built before this bump born stale, and
    // creating a record here would only spend the record cap
    // on videos with no served body.
    if (failureDeletionGenerations.has(id)) {
      touchGeneration(id, {});
      evictOldestGenerations();
    }
  };
  // A record existing at build is carried as-is; issuing
  // creates/touches nothing. With none at build, any bump since
  // makes the token born stale rather than adopting the
  // standing record, which cannot prove the bump was not this
  // video's. The sequence is global, so another video's bump
  // also costs the store — a lost entry, never a stale one.
  // Deletions before build are already in the captured
  // sequence/record, so a round's own recordFailures or
  // insertFailure deletions never stale the token it issues.
  const issueBodyToken = (id, generationAtBuild, bumpSeqAtBuild) => {
    if (generationAtBuild) return { id, record: generationAtBuild };
    if (failureDeletionBumpSeq !== bumpSeqAtBuild) {
      return { id, record: {} };
    }
    return bodyTokenFor(id);
  };
  const deleteFailure = (key) => {
    const entry = failures.get(key);
    if (entry) {
      // Stamp the deletion moment on the entry itself: a
      // failure-cache hit carrying it (getPlayer) can then tell
      // an expiry sweep (at/after untilAt) from a deletion
      // while live — background replacement, eviction — which
      // gone alignment must not undo.
      entry.deletedAt = Date.now();
      failureCharge -= entry.charge;
      failures.delete(key);
      // The key is cacheKey(clientKey, id) and client keys
      // carry no colon, so the id is the rest of the key.
      bumpFailureDeletion(key.slice(key.indexOf(':') + 1));
    }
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
    { bypassFailureCache = false, priority = false } = {}
  ) {
    throwIfAborted(signal);
    const key = cacheKey(clientKey, id);
    const hit = cache.getEntry(key);
    if (hit) {
      deleteFailure(key);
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
          // Original failure moment: the entry may be swept
          // before the round-end pass reads it. The entry
          // itself rides along so gone alignment can re-create
          // a swept hit side with the original stored error
          // (the identity a background replacement deletes by)
          // and can tell that from a deletion while live.
          err.failedAt = failed.failedAt;
          err.fromFailureCache = true;
          err.failureCacheEntry = failed;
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
      data = await fetchPlayer(id, CLIENTS[clientKey], resolveSession, { signal, priority });
    } catch (e) {
      if (session) e.sessionUsed = session;
      throw e;
    }
    const sessionFailure = (code, message) => {
      const err = httpError(code, message);
      err.sessionUsed = session;
      return err;
    };
    // Identity before content: only a stated string id can
    // name a different video (a non-string is missing, as with
    // every other string field), and another video's
    // playability outcome must not be read as this video's —
    // its restriction, refusal or gone answer would otherwise
    // drive this video's retry, fallback and failure cache.
    const statedId = data.videoDetails?.videoId;
    if (typeof statedId === 'string' && statedId !== id) {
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
    deleteFailure(key);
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
      if (!isRefusal(r) || r.reason.fromFailureCache) continue;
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
          // deleteFailure bumps the body-token generation.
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
      // for a repeat that could succeed.
      if (!isHttpError(error)) return;
      const key = cacheKey(name, id);
      // Re-recording the standing entry unchanged (the
      // round-end pass over an attempt's own insert) must not
      // churn LRU order or bump the body-token generation:
      // only a changed entry — alignment moving untilAt, say —
      // is deleted and re-inserted.
      const standing = failures.get(key);
      // A late-landing older round (its coalescing tombstone
      // evicted under a disconnect flood) must not overwrite a
      // newer standing entry with its older failure.
      if (standing && standing.failedAt > failedAt) return;
      if (
        standing &&
        standing.error === error &&
        standing.untilAt === untilAt &&
        standing.failedAt === failedAt
      ) {
        return;
      }
      const charge = failureChargeOf(key, error);
      // The one cache disposition (cache.js): expired entries
      // sweep at insertion; an entry over the whole budget is
      // not stored and evicts no live entry, leaving a standing
      // entry for this key (a retry's first attempt, say) in
      // place.
      sweepExpiredFailures(Date.now());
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
      const priority =
        PRIORITY_CLIENTS.has(name) || options.bypassFailureCache === true;
      return getPlayer(id, name, ensureSession, signal, { ...options, priority }).then(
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

    let visionos = null;
    let androidVr = null;
    let ios = null;
    let iosProducer = null;
    // Results by client, in surfacing/route-priority order (the
    // clients.js table): IOS sits in VISIONOS's slot.
    const resultsByName = () => ({
      visionos,
      ios,
      android_vr: androidVr,
      ios_producer: iosProducer,
    });
    const namedResults = () => {
      const byName = resultsByName();
      return ROUTE_PRIORITY_ORDER.map((name) => [name, byName[name]]);
    };

    // Cooldown tally, shared by arming and by the clearing /
    // last-success judgment: a round is refusal-dominated at
    // two or more fresh refusals making up at least half the
    // denominator. The denominator is fresh answers only: it
    // excludes failure-cache hits, restricted answers and
    // cached successes, so a lone refusal never dominates and
    // a cached success cannot dilute fresh refusals. A round
    // predating the last fresh adaptive success arms nothing.
    // A running window is never shortened or extended.
    const refusalDominated = (attempted) => {
      const denominator = attempted.filter(
        (r) =>
          (r.status === 'fulfilled' && !r.value.cached) ||
          (r.status === 'rejected' &&
            !isAbortError(r.reason) &&
            !r.reason.fromFailureCache &&
            !r.reason.restricted)
      );
      const refusals = denominator.filter(isFreshRefusal).length;
      return (
        refusals >= MIN_REFUSALS_TO_ARM_COOLDOWN &&
        refusals * 2 >= denominator.length
      );
    };
    const maybeArmCooldown = (attempted) => {
      if (roundStartedAt < lastSuccessAt || lastSuccessSeq !== successSeqAtStart) return;
      if (!refusalDominated(attempted)) return;
      armRefusalCooldown(round);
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
    const videoGone = () => rejected404(visionos) && rejected404(androidVr);
    const goneConfirmed = () => videoGone() && rejected404(ios);

    // Record final failures from their failure moments, once:
    // the round-end call and the catch both reach here, and a
    // second pass would only churn cache order.
    let failuresRecorded = false;
    const recordFailures = () => {
      if (failuresRecorded) return;
      failuresRecorded = true;
      const names = namedResults();
      const planned = [];
      for (const [name, r] of names) {
        if (r?.status !== 'rejected' || r.reason.fromFailureCache) continue;
        if (isAbortError(r.reason)) continue;
        const ttlMs =
          r.reason.restricted ||
          (videoGone() && ADAPTIVE_CLIENTS.includes(name) && r.reason.code === 404)
            ? longFailureCacheMs
            : failureCacheMs;
        // Later retry/fallback time does not push the window
        // out; gone alignment below is the exception.
        const failedAt = r.reason.failedAt;
        planned.push({ name, error: r.reason, untilAt: failedAt + ttlMs, failedAt });
      }
      if (videoGone()) {
        // Align before sweeping/inserting: the hit side must not
        // lapse first into alternating lone re-fetches, steady
        // traffic must not slide the window, and the sweep must
        // not drop the entry being extended.
        // Only adaptive clients this round actually judged
        // 404 (a planned fresh failure or a failure-cache hit)
        // align: an IOS refusal or 502 beside the gone main
        // routes keeps its plain window and neither extends
        // nor sets the target, and a standing entry for a
        // client never attempted this round — a disconnect
        // before IOS, say — is likewise left alone, so an
        // expired-but-unswept entry is not resurrected. A
        // restricted answer keeps the long window above
        // without aligning unless it answered 404.
        const aligned = names.filter(
          ([name, r]) =>
            ADAPTIVE_CLIENTS.includes(name) &&
            r?.status === 'rejected' &&
            r.reason.code === 404 &&
            !isAbortError(r.reason)
        );
        const alignedNames = new Set(aligned.map(([name]) => name));
        const adaptivePlanned = planned.filter((p) => alignedNames.has(p.name));
        const adaptiveEntries = aligned
          .map(([name]) => [name, failures.get(cacheKey(name, id))])
          .filter(([, entry]) => entry);
        // Only entries that will actually be stored set the
        // target: an over-budget planned entry is re-fetched
        // every round, and letting its fresh untilAt align the
        // standing entries would slide their window forever
        // under steady traffic.
        const candidates = [
          ...adaptivePlanned
            .filter(
              (p) =>
                failureChargeOf(cacheKey(p.name, id), p.error) <=
                failureCacheMaxCharge
            )
            .map((p) => p.untilAt),
          ...adaptiveEntries.map(([, entry]) => entry.untilAt),
        ];
        // A hit side already swept as expired has no standing
        // entry to contribute its expiry; its own lapsed
        // moment still counts, or excluding an unattempted
        // client's entry could leave no target to re-create
        // it under. One deleted while live contributes
        // nothing, as it stays deleted below.
        for (const [, r] of aligned) {
          const hitEntry = r.reason.failureCacheEntry;
          if (r.reason.fromFailureCache && hitEntry?.deletedAt >= hitEntry.untilAt) {
            candidates.push(hitEntry.untilAt);
          }
        }
        if (candidates.length) {
          const targetAt = Math.max(...candidates);
          for (const p of adaptivePlanned) p.untilAt = targetAt;
          // A standing hit entry is re-planned at the target
          // rather than mutated in place, so insertFailure
          // re-inserts it exactly when alignment moves its
          // untilAt (and leaves LRU order alone when it does
          // not).
          for (const [name, entry] of adaptiveEntries) {
            if (adaptivePlanned.some((p) => p.name === name)) continue;
            planned.push({
              name,
              error: entry.error,
              untilAt: targetAt,
              failedAt: entry.failedAt,
            });
          }
          // Re-create a hit side already swept during the
          // fetch — only when its entry expired: one deleted
          // while live (an eviction, say) stays deleted, or
          // alignment would undo the deletion. The re-created
          // entry holds the original stored error, not the
          // hit copy with its hit markings.
          for (const [name, r] of aligned) {
            const hitEntry = r?.reason?.failureCacheEntry;
            if (
              r?.status === 'rejected' &&
              r.reason.fromFailureCache &&
              hitEntry &&
              hitEntry.deletedAt >= hitEntry.untilAt &&
              !failures.has(cacheKey(name, id)) &&
              !adaptivePlanned.some((p) => p.name === name)
            ) {
              planned.push({
                name,
                error: hitEntry.error,
                untilAt: targetAt,
                failedAt: hitEntry.failedAt,
              });
            }
          }
        }
      }
      for (const p of planned) {
        insertFailure(p.name, p.error, p.untilAt, p.failedAt);
      }
      sweepExpiredFailures(Date.now());
    };

    // The catch records completed failures on the way out too.
    try {
      let mainResults = await Promise.allSettled(MAIN_CLIENTS.map((name) => attempt(name)));
      // Assign before the abort check, so recordFailures sees
      // the pair on the way out.
      [visionos, androidVr] = mainResults;
      throwIfAborted(signal);

      const anyRestricted = () => restrictedResult(visionos) || restrictedResult(androidVr);
      if (visionos.status === 'rejected' && androidVr.status === 'fulfilled') {
        // ANDROID_VR answered: IOS replaces VISIONOS at once on
        // the same session; no retry waits. Restricted: none.
        if (!anyRestricted()) {
          ios = await settled(attempt('ios'));
          throwIfAborted(signal);
        }
      } else if (visionos.status === 'rejected' && androidVr.status === 'rejected') {
        if (videoGone()) {
          // Both 404: IOS once. A region restriction rides this
          // attempt; age restriction (403) never reaches it.
          // IOS 404 too confirms gone.
          ios = await settled(attempt('ios'));
          throwIfAborted(signal);
        } else {
          // Both freshly refused: arm provisionally so rounds
          // starting now do not each spend a retry loop; it runs
          // even if the final tally misses.
          const freshRefusals = mainResults.filter(isFreshRefusal);
          if (
            freshRefusals.length === mainResults.length &&
            roundStartedAt >= lastSuccessAt &&
            lastSuccessSeq === successSeqAtStart
          ) {
            armRefusalCooldown(round);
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
            await sleep(delay + Math.random() * RETRY_JITTER_MS, signal);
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
            [visionos, androidVr] = mainResults;
            throwIfAborted(signal);
            if (visionos.status === 'fulfilled' || androidVr.status === 'fulfilled') break;
          }
          if (visionos.status === 'rejected' && !anyRestricted()) {
            ios = await settled(attempt('ios'));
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
        const byName = resultsByName();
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
        !goneConfirmed() && !anyRestricted() && !restrictedResult(ios);
      if (ios === null && complementAllowed() && missingGroup()) {
        ios = await settled(attempt('ios'));
        throwIfAborted(signal);
      }
      const noAdaptiveAnswered = () => {
        const byName = resultsByName();
        return ADAPTIVE_CLIENTS.every(
          (name) => byName[name]?.status !== 'fulfilled'
        );
      };
      if (
        complementAllowed() &&
        (noAdaptiveAnswered() || missingGroup())
      ) {
        iosProducer = await settled(attempt('ios_producer'));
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
          cache.delete(cacheKey(name, id));
        } else {
          liveByName.set(name, r);
        }
      }
      const liveResults = [...liveByName.values()];
      if (liveResults.length === 0 && droppedExpiredNames.length > 0) {
        throw httpError(502, 'upstream returned already-expired streams');
      }
      if (liveResults.length === 0) {
        const attempted = results.filter(Boolean);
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
      // A fresh adaptive success at/after arming clears the
      // cooldown and records the last success — unless the
      // final tally is still refusal-dominated: both main
      // routes refusing fresh through their retries beside a
      // fresh IOS success is the refusal pattern continuing,
      // not recovery, so the window is armed or kept and the
      // last success does not move. An exempt round whose
      // retry succeeds leaves final refusals below the tally
      // and clears as usual. Cache-only and producer-only
      // successes prove nothing; they arm on the usual tally.
      const freshResults = [...liveByName.entries()]
        .filter(([name, r]) => name !== 'ios_producer' && !r.value.cached)
        .map(([, r]) => r);
      const freshSuccess = freshResults.length > 0;
      const attempted = results.filter(Boolean);
      if (freshSuccess && !refusalDominated(attempted)) {
        const freshFetchedAt = Math.max(...freshResults.map((r) => r.value.fetchedAt));
        if (freshFetchedAt >= cooldownArmedAt) cooldownUntilAt = 0;
        lastSuccessAt = Date.now();
        lastSuccessSeq++;
      } else {
        maybeArmCooldown(attempted);
      }
      // After arming: leave no exemption behind.
      cooldownExempt.delete(round);

      {
        const payload = buildPayload(id, liveResults.map((r) => r.value.data));
        const trackSource = liveByName.get('visionos') ?? liveByName.get('ios');
        const liveAndroidVr = liveByName.get('android_vr');
        // Complete: track source and ANDROID_VR each answered
        // with both groups, or one side did and the other stably
        // answers 404 (for VR-complete, both VISIONOS and IOS).
        // Cached sources count; the deadline bounds URL life.
        const trackComplete =
          trackSource !== undefined && hasVideoAndAudio(trackSource.value.data);
        const vrComplete =
          liveAndroidVr !== undefined && hasVideoAndAudio(liveAndroidVr.value.data);
        const complete =
          (trackComplete && (vrComplete || rejected404(androidVr))) ||
          (vrComplete && rejected404(visionos) && rejected404(ios));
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
        // the sources' span.
        // An expiry-dropped source counts as failed.
        const failedNames = [
          ...entries
            .filter(([, r]) => r?.status === 'rejected')
            .map(([name]) => name),
          ...droppedExpiredNames,
        ];
        let failureBoundUntilAt = null;
        if (failedNames.length === 0) {
          failureBoundUntilAt = complete
            ? Infinity
            : now + failureCacheMs;
        } else if (failedNames.every((name) => failures.has(cacheKey(name, id)))) {
          // No shorter cap: inside a gone/restricted window a
          // re-run would only replay the failure.
          failureBoundUntilAt = Math.min(
            ...failedNames.map((name) => failures.get(cacheKey(name, id)).untilAt)
          );
        }
        const bodyDeadlineAt =
          failureBoundUntilAt !== null
            ? Math.min(sourceBoundUntilAt, failureBoundUntilAt)
            : null;
        // A past deadline normalizes to null; no token issued.
        const bodyCacheUntilAt =
          bodyDeadlineAt !== null && bodyDeadlineAt > now ? bodyDeadlineAt : null;
        // `complete` is not read by app.js; it stays on the
        // result for tests verifying the classification.
        const result = {
          payload,
          cached: allCached,
          complete,
          bodyCacheUntilAt,
          roundSeq,
        };
        // Token issues on first read (app.js store, after its
        // guards), so an unstored body touches no generation
        // record. Build-time record/sequence are captured so a
        // deletion landing before store still stales it;
        // deletions this round already made are captured, so
        // they do not stale the token issued here. A token
        // issues whenever the held body rests on a failure
        // entry or an incomplete set — a complete set beside
        // a failed route included; only a complete set with
        // nothing failed needs none. Subscribers share this
        // object: issued once.
        const generationAtBuild = failureDeletionGenerations.get(id) ?? null;
        const bumpSeqAtBuild = failureDeletionBumpSeq;
        let bodyToken;
        let bodyTokenIssued = false;
        Object.defineProperty(result, 'bodyToken', {
          enumerable: true,
          get() {
            if (!bodyTokenIssued) {
              bodyTokenIssued = true;
              bodyToken =
                (!complete || failedNames.length > 0) && bodyCacheUntilAt !== null
                  ? issueBodyToken(id, generationAtBuild, bumpSeqAtBuild)
                  : null;
            }
            return bodyToken;
          },
        });
        return result;
      }
    } catch (e) {
      recordFailures();
      // Abort and every other throw out of the round earn the
      // same background replacement as a payload or a total
      // failure; grouping precedes stripping, and the once
      // flag keeps a throw after an earlier call from asking
      // twice.
      refreshRefusalsOnce();
      // The tally runs however the round ends, abort included:
      // a refusal-dominated round that disconnects mid-flight
      // arms the same window as one that completes (abort
      // rejections are outside the denominator).
      maybeArmCooldown(namedResults().map(([, r]) => r).filter(Boolean));
      stripRecordedSessions();
      cooldownExempt.delete(round);
      if (e.cached === undefined && !isAbortError(e)) {
        e.cached = allCached;
      }
      throw e;
    }
  }

  return {
    getStreams,
    // Currency is record identity; other videos' deletions do
    // not invalidate it.
    isBodyCacheCurrent: (token) => {
      if (failureDeletionGenerations.get(token.id) !== token.record) return false;
      // Touch on hits, so a served body keeps its record.
      touchGeneration(token.id, token.record);
      return true;
    },
  };
}

module.exports = { createStreamService };
