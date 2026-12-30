'use strict';
// Stream service: one round of route fetches (route.js),
// unioned and shaped into the payload. Concurrent callers
// share a round (coalesce.js); the refusal cooldown is
// cooldown.js's. Invariants (details at each site below):
// - VISIONOS + ANDROID_VR in parallel, unioned. IOS replaces
//   VISIONOS only as specified at its call sites; ANDROID_VR
//   failure alone is not compensated by IOS (in current
//   upstream responses it adds no surround), but a merged
//   adaptive set missing a whole group (video or audio) is
//   complemented by IOS if it has not run, and then by
//   IOS_PRODUCER if a whole group is still missing —
//   whether IOS ran as the replacement or as the complement
//   does not decide the producer.
// - A restriction is the video's: no additional send
//   (fallback, retry or producer) and no cooldown tally,
//   and the restricted answer itself earns no background
//   replacement — except the both-main-routes-404 IOS send,
//   which a region restriction (404) rides. Every send gate
//   below gates sending only: where a route is the
//   fallback/complement candidate, its known answer — a
//   fetch-result cache hit or a failure replay — is still
//   read, so a cached IOS/producer success beside a
//   restriction, a standing 429 or a local-resource failure
//   still joins the payload, and a standing failure replay
//   still surfaces by the usual priority, exactly as a main
//   route's known answer does beside the same outcomes. A
//   restriction standing from an earlier round on IOS or
//   the producer is the same restriction: its long window
//   outlasts an adaptive plain failure, and in the offset
//   round it stops the other routes' sends and the retry
//   alike, a producer age restriction stopping the both-404
//   IOS send too while a producer region restriction still
//   rides it. That route's own attempt is no send while its
//   entry stands — it replays the entry, or serves a
//   success cache standing beside it — so it is not stopped
//   by its own standing entry; the entry beside a success
//   cache can only postdate that success's fetch (route.js's
//   insert/delete guards), so it is the later evidence and
//   still stops the other routes' sends, while the route's
//   own known answer served is the success cache. A fresh
//   refusal beside a restriction still earns background
//   replacement, on success, total failure and abort alike.
//   Unknown status is a plain 502 failure, never gone and
//   never a refusal.
// - Retry only with both main routes failed, on fresh
//   refusal other than HTTP 429 (rate limiting: no
//   short-interval retry; the failure cache and cooldown
//   receive it, and Retry-After is not read). A standing
//   429 on any adaptive route, fresh or replayed, also
//   stops the immediate additional sends -- the IOS
//   replacement/complement and the producer -- for that
//   round, and a producer 429 standing from an earlier
//   round stops the IOS sends the same way (its own
//   attempt, when made, replays the entry and sends
//   nothing; a known IOS/producer answer is still read
//   either way, above):
//   rate limiting is answered with fewer sends, not
//   different-client ones on the same session. The sibling
//   retry above is not immediate (backoff, then a replaced
//   session) and still runs; background replacement still
//   runs, throttled per slot, so a session-flagged 429 is
//   not a dead end. No adaptive 429 stands beside the
//   both-main-routes-404 IOS send; a producer 429 standing
//   stops that send too.
// - IOS_PRODUCER is the candidate only when no adaptive
//   source answered, or the merged adaptive set is still
//   missing a whole group after the IOS complement
//   judgment; it is sent only when the video is neither
//   confirmed gone nor restricted, and a known producer
//   answer is read even then — a standing region
//   restriction surfaces as itself beside a confirmed-gone
//   round, not as the gone message, and a cached producer
//   success still serves. A local-resource failure stops
//   every additional foreground send (retry, IOS
//   replacement/complement and the producer alike), known
//   answers still read; background replacement for a fresh
//   refusal beside it still runs: spending more local
//   resource in the foreground is the failure itself.
//   Producer outcomes are not cooldown evidence either way:
//   neither its success nor its refusal tallies.
// - Empty, wrong-video, expired or invalid-lifetime answers
//   are failures, never cached successes. A source expiring
//   mid-round is dropped with its cache entry and leaves no
//   failure entry.
// - Concurrent callers share a round; it aborts only when the
//   last disconnects.

const { httpError, isAbortError } = require('./errors');
const { sameSession } = require('./session');
const { createTtlCache } = require('./cache');
const { createRouteFetcher } = require('./route');
const { createRefusalCooldown } = require('./cooldown');
const { createCoalescer } = require('./coalesce');
const { raceAbortTimeout, sleep } = require('./async');
const { buildPayload } = require('./streams');
const { nowMs } = require('./clock');

// IOS is not a main route (see its call sites). The adaptive
// clients in route priority order (IOS in VISIONOS's slot); the
// producer merges last and is not adaptive. Fallbacks and
// retries take the limiter's priority lane, ahead of new main
// routes; that lane is not the route priority order.
const MAIN_CLIENTS = ['visionos', 'android_vr'];
const ADAPTIVE_CLIENTS = ['visionos', 'ios', 'android_vr'];
const ROUTE_PRIORITY_ORDER = [...ADAPTIVE_CLIENTS, 'ios_producer'];
// Fresh refusals needed to arm the refusal cooldown
// (design choice).
const MIN_REFUSALS_TO_ARM_COOLDOWN = 2;

// Refusal: LOGIN_REQUIRED or HTTP-level 403/429. Restricted
// answers and unknown statuses are never refusals. A 429
// still tallies for the cooldown and earns background
// replacement, but is never retried at a short interval:
// it is rate limiting, and Retry-After is not read.
// Reached upstream this round, not a failure-cache replay.
const isHttpLevelRefusal = (r) =>
  r.record?.upstreamStatusCode === 403 || r.record?.upstreamStatusCode === 429;
const isFreshRefusal = (r) =>
  r !== null &&
  !r.fromFailureCache &&
  !r.ok &&
  r.record !== null &&
  !r.record.restricted &&
  (r.record.code === 403 || isHttpLevelRefusal(r));
const isFreshRetryableRefusal = (r) =>
  isFreshRefusal(r) && r.record.upstreamStatusCode !== 429;
const rejected404 = (r) => r !== null && !r.ok && r.record?.code === 404;
const isRestricted = (r) =>
  r !== null && !r.ok && r.record?.restricted;

// A merged adaptive set missing a whole group, with at
// least one adaptive source answered.
const mergedMissingGroup = (byClientKey) => {
  let video = false;
  let audio = false;
  for (const clientKey of ADAPTIVE_CLIENTS) {
    const r = byClientKey[clientKey];
    if (r === null || !r.ok) continue;
    video ||= r.groups.video;
    audio ||= r.groups.audio;
    if (video && audio) break;
  }
  return video !== audio;
};
const noAdaptiveAnswered = (byClientKey) =>
  ADAPTIVE_CLIENTS.every((clientKey) => !byClientKey[clientKey]?.ok);

// Complete: a track source (VISIONOS or IOS, whichever
// answered whole) and ANDROID_VR each answered with both
// groups. This is the whole judgment: one video and one
// audio format per side already counts, however much more
// a fuller answer would carry.
const isCompleteSet = (liveByClientKey) => {
  // One source carries both groups (a video-only plus
  // audio-only merge fills the payload without either
  // source being whole).
  const whole = (clientKey) => {
    const r = liveByClientKey.get(clientKey);
    return r !== undefined && r.groups.video && r.groups.audio;
  };
  return (whole('visionos') || whole('ios')) && whole('android_vr');
};

// The failure that surfaces when no live source remains: a
// restriction first (a property of the video; age before
// region, as route.js classifies a single answer), then refusal
// (403, then HTTP-level 403/429), then a plain 502, then a
// no-status failure (record null), then 404. So a
// non-restricted 404 surfaces only when every attempted
// route answered 404:
// a 502 beside it is the mix's answer whichever route said
// what, and a no-status failure beside it is picked over
// it — the mix is not gone — while losing to a plain 502
// record. The record-null find names it directly: every
// record a producer states carries 403, 404 or 502, and
// restricted and refusal 403s already surfaced above, so
// beside 404s, once no 502 stands, only a no-status
// failure remains. A future outward code would fall
// through to the 404 find, so adding one means revisiting
// this order.
const surfacedFailure = (attempted) =>
  attempted.find((r) => r.record?.restricted === 'age') ??
  attempted.find(isRestricted) ??
  attempted.find((r) => r.record?.code === 403) ??
  attempted.find(isHttpLevelRefusal) ??
  attempted.find((r) => r.record?.code === 502) ??
  attempted.find((r) => r.record === null) ??
  attempted.find(rejected404);

// One failure-window judgment for every place a window is
// stated: the long window for a restriction and for an
// adaptive 404 in a gone round, the plain window otherwise
// (a local-resource failure included: it records no entry,
// but bounds the body by the plain window from its failure
// moment, since re-asking at once would spend the fallback
// fetch again under the same resource pressure).
const failureWindowMs = (record, goneAdaptive404, failureCacheMs, longFailureCacheMs) =>
  record?.restricted || (goneAdaptive404 && record?.code === 404)
    ? longFailureCacheMs
    : failureCacheMs;

// The body-cache bound from this round's own outcomes, not
// from whatever failure entries happen to stand at round
// end (evicted, swept or deleted entries must not change
// the deadline for the same result): a failed route bounds
// the body until its failure window lapses from its failure
// moment — the long window for a restriction and for an
// adaptive 404 in a gone round, the plain window otherwise
// — an expiry-dropped source bounds it by the plain window
// from now, and a partial set with nothing failed or
// dropped likewise. Only a complete set with nothing failed
// or dropped is unbounded here (the sources' own span
// bounds it). A local-resource failure records no failure
// entry, but still bounds the body by the plain window from
// its failure moment: re-asking at once would spend the
// fallback fetch again under the same resource pressure. A
// failure with no record has no window to bound by: no body
// cache, so the next request re-asks at once.
function failureBoundUntilAt(
  entries,
  droppedExpiredCount,
  liveByClientKey,
  { gone, now, failureCacheMs, longFailureCacheMs }
) {
  let bound = droppedExpiredCount ? now + failureCacheMs : Infinity;
  let anyFailed = false;
  for (const [clientKey, r] of entries) {
    if (r === null || r.ok) continue;
    anyFailed = true;
    if (!r.record) return null;
    bound = Math.min(
      bound,
      r.failedAt + failureWindowMs(
        r.record,
        gone && ADAPTIVE_CLIENTS.includes(clientKey),
        failureCacheMs,
        longFailureCacheMs
      )
    );
  }
  // A partial set beside a fresh refusal whose background
  // session replacement may delete its failure entry is not
  // body-cached at all: holding it would answer the partial
  // set past the landing that makes the refused route
  // re-fetchable. The next request re-asks (failure replay
  // and fetch hits until the landing, the refused route
  // after it). A complete set keeps its bound: the landing
  // cannot improve it. A 429 entry is never deleted by a
  // landing, so it does not trigger this.
  const backgroundMayImprove = entries.some(
    ([, r]) =>
      isFreshRefusal(r) && r.sessionUsed &&
      r.record.upstreamStatusCode !== 429
  );
  if (backgroundMayImprove && !isCompleteSet(liveByClientKey)) return null;
  if (!anyFailed && droppedExpiredCount === 0) {
    return isCompleteSet(liveByClientKey) ? Infinity : now + failureCacheMs;
  }
  return bound;
}

// Main routes settle together: finalization must see both
// outcomes, so a throw out of an attempt (an abort, or
// recording its outcome) does not finalize the round
// before its sibling lands. The first rejection in
// MAIN_CLIENTS order then surfaces as itself. Abort outcomes
// are fulfilled outcomes, so a disconnect still ends the wait
// as soon as both fetches answer it.
const settleMainRoutes = async (attempts) => {
  const settled = await Promise.allSettled(attempts);
  const rejected = settled.find((s) => s.status === 'rejected');
  if (rejected) throw rejected.reason;
  return settled.map((s) => s.value);
};

function createStreamService({
  fetchPlayer,
  cache,
  session: sessionProvider,
  retryDelaysMs,
  // How long one foreground session-replacement wait may
  // hold the round: server.js injects the player fetch's
  // own deadline span (config.js upstreamTimeoutMs), so
  // the two waits share one stated value. The homepage
  // fetch behind it is capped far longer for background
  // use, but no other foreground upstream wait runs past
  // that span, and a replacement that has not landed by
  // then is not waited for -- the fill runs on, lands in
  // the pool, and the round's background ask joins it,
  // while this round falls through to IOS/producer
  // without waiting. A fallthrough fetch resolving its
  // session after that landing adopts the replacement;
  // one already resolved keeps the standing session it
  // took (the retry loop below).
  foregroundRefreshWaitMs,
  refusalCooldownMs,
  failureCacheMs,
  longFailureCacheMs,
  failureCacheMaxEntries: maxEntries,
  failureCacheMaxCharge: maxCharge,
}) {
  const cooldown = createRefusalCooldown(refusalCooldownMs);
  const route = createRouteFetcher({
    fetchPlayer,
    cache,
    failures: createTtlCache({ maxEntries, maxCharge }),
  });
  // Taken once at round start; coalesced subscribers share
  // it, so a late-landing older round never looks newer than
  // a later round that built and stored first (app.js body
  // cache, the same disposition as the fetch-result and
  // failure caches' late-landing guards).
  let nextRoundSeq = 0;

  // Refusal: replace freshly refused sessions in the
  // background; the response never waits, nothing is retried.
  // This is per session, so a producer refusal earns it too,
  // unlike the cooldown tally. Only a landed different
  // session -- landed by this attempt, by a fetch it joined,
  // by another attempt that landed a different generation
  // into the slot it started or joined while it waited, or
  // by a landing that had already happened before this
  // attempt began and is still recorded in the replacement
  // history -- deletes the exact failure entries this round
  // recorded, except a 429 entry: rate limiting is not
  // session-specific evidence, so its failure window runs
  // in full. A landing while it waits into another slot
  // does not count for this attempt, even if the history
  // then records a replacement for the refused session: if
  // the started or joined fetch completes with no different
  // generation standing in its slot, nothing is deleted
  // here, and a later attempt can be answered from that
  // record. No landing, a target evicted from that
  // history, or a newer entry deletes nothing.
  function refreshRefusalSessionsInBackground(id, entries) {
    const refusals = entries.filter(([, r]) => isFreshRefusal(r) && r.sessionUsed);
    const bySession = Map.groupBy(refusals, ([, r]) => r.sessionUsed.generation);
    for (const groupEntries of bySession.values()) {
      const session = groupEntries[0][1].sessionUsed;
      sessionProvider.refresh(session, { background: true }).then((fresh) => {
        if (!fresh || sameSession(fresh, session)) return;
        for (const [clientKey, r] of groupEntries) {
          if (r.record.upstreamStatusCode === 429) continue;
          route.deleteFailureRecord(clientKey, id, r.record);
        }
      }).catch((e) => {
        // Nobody awaits this chain, so a throw in the
        // landing or the deletion must not surface as an
        // unhandled rejection and end the process; the
        // standing failure records simply stay.
        console.error(e);
      });
    }
  }

  async function getStreamsOnce(id, signal) {
    const roundSeq = ++nextRoundSeq;
    const successSeqAtStart = cooldown.successSeq();
    // Lazy session resolution, shared until a replacement is
    // adopted for later fetches. A cache-only round may
    // never resolve one.
    let session = null;
    let sessionPromise = null;
    const ensureSession = () => {
      if (!sessionPromise) {
        sessionPromise = sessionProvider.get().then((resolved) => (session = resolved));
      }
      return sessionPromise;
    };
    // Outcomes by client, in surfacing/route-priority order
    // (the clients.js table): IOS sits in VISIONOS's slot.
    // Each attempt records its own outcome as it completes
    // (below), so a sibling's internal error cannot hide a
    // completed outcome from finalization.
    const byClientKey = Object.fromEntries(
      ROUTE_PRIORITY_ORDER.map((clientKey) => [clientKey, null])
    );
    // X-Cache HIT only when every answer came from cache.
    let allCached = true;
    // Internal errors recorded once per round, however the
    // round ends: an outcome that cannot surface is logged
    // where that is known (attempt below, for one a completed
    // outcome already stands over; at the abort, for one
    // recorded beside it -- an aborted round surfaces the
    // abort alone, so none of them can surface, and recording
    // then does not wait for an unwinding a shutdown racing
    // the disconnect could cut off; finalizeRound, for the
    // rest), and the error that does surface is recorded by
    // app.js, never here. An abort and a session-resolution
    // timeout are stated dispositions, not internal errors,
    // and stay unrecorded.
    const loggedInternalErrors = new Set();
    const logInternalError = (e) => {
      if (isAbortError(e) || e?.sessionResolutionTimeout === true) return;
      if (loggedInternalErrors.has(e)) return;
      loggedInternalErrors.add(e);
      console.error(e);
    };
    // The recorded no-status outcomes' internal errors,
    // beside the one excluded (the surfaced error at
    // finalization; none at the abort, where none can
    // surface). The set above keeps every call after the
    // first from recording any of them again.
    const logHiddenInternalErrors = (exclude = null) => {
      for (const r of Object.values(byClientKey)) {
        if (r !== null && !r.ok && r.record === null && r.error !== exclude) {
          logInternalError(r.error);
        }
      }
    };
    const logHiddenOnAbort = () => logHiddenInternalErrors();
    signal.addEventListener('abort', logHiddenOnAbort, { once: true });
    // bypassFailureCache is set only by the retry, which would
    // otherwise re-read its own first attempt's entry.
    // knownOnly is set where a send gate stops the send: the
    // route's known answer is still read (header), and where
    // none stands the attempt resolves to null and records
    // nothing — no outcome, no allCached change, no failure
    // insert — exactly as a route that never ran.
    const attempt = async (clientKey, bypassFailureCache = false, knownOnly = false) => {
      // Fallbacks (the non-main routes) and retries queue
      // ahead of new main routes. The route fetch resolves to
      // an outcome for every failure caught at its fetch
      // boundary — upstream, abort, session-provider and
      // route-level internal failures alike, the last three
      // as no-status outcomes ranked below every known status
      // other than 404, which a usable sibling can hide in a
      // partial result. An internal error outside that
      // boundary -- in the cache lookups, or in judging or
      // storing the returned answer -- is the same route
      // failure, not a whole-round one: where in the route
      // attempt it happened does not decide between a
      // partial result and a 500, so it lands as the same
      // no-status outcome here, logged where it hides
      // (finalizeRound below) and surfacing as itself only
      // when that outcome is the one selected.
      // Payload assembly is the remaining whole-round
      // internal error: no payload can be shaped past it.
      // An abort still throws as itself.
      let outcome;
      try {
        outcome = await route.fetchRoute(id, clientKey, ensureSession, {
          signal,
          bypassFailureCache,
          priorityLane: !MAIN_CLIENTS.includes(clientKey) || bypassFailureCache,
          knownOnly,
        });
      } catch (e) {
        if (isAbortError(e)) throw e;
        outcome = {
          ok: false,
          record: null,
          error: e,
          sessionUsed: null,
          failedAt: nowMs(),
          fromFailureCache: false,
        };
      }
      if (outcome === null) return null;
      // A no-status failure (record null: an abort, a
      // session-provider failure, a session-resolution
      // timeout or a route-level internal error) is not a
      // stated answer from the route, so it
      // does not overwrite a completed outcome: a retry cut
      // short by disconnect must not erase the refusal it was
      // retrying from finalization's tally and background
      // replacement. It still returns as itself to the caller.
      if (outcome.ok || outcome.record || byClientKey[clientKey] === null) {
        byClientKey[clientKey] = outcome;
      } else {
        // Not recorded over the completed outcome, so this
        // no-status outcome can never be the one selected to
        // surface (selection reads byClientKey alone): log
        // its internal error now, or it hides for good.
        logInternalError(outcome.error);
      }
      // Completing after the abort, a recorded no-status
      // outcome can no longer surface -- the round surfaces
      // the abort alone -- so record it now, not at the
      // finalization behind an unwinding a held sibling may
      // delay past a shutdown.
      if (signal.aborted) logHiddenInternalErrors();
      if (outcome.ok ? !outcome.cached : !outcome.fromFailureCache) allCached = false;
      if (!outcome.ok && !outcome.fromFailureCache) {
        // Record as it completes: a disconnect or racing
        // repeat must not re-spend a failed fetch. Restricted
        // takes the long window from the start. A no-status
        // failure states no record and records nothing
        // (route.js's insert judgment).
        route.insertFailure(
          clientKey, id, outcome,
          outcome.failedAt + failureWindowMs(outcome.record, false, failureCacheMs, longFailureCacheMs)
        );
      }
      return outcome;
    };

    // The clearing / last-success judgment, once however the
    // round ends (payload, total failure, abort or internal
    // error): a fresh adaptive success that is not expired
    // records, and clears a window armed at or before it
    // was fetched, unless the final tally is still
    // refusal-dominated — both main routes refusing fresh
    // through their retries beside a fresh IOS success is the
    // refusal pattern continuing, not recovery, so the window
    // is armed or kept and no success is recorded. An exempt
    // round whose retry succeeds leaves final refusals below
    // the tally and clears as usual. Cache-only and
    // producer-only successes prove nothing; they arm on the
    // usual tally unless a success was recorded meanwhile.
    // finalizeRound runs this once.
    // clearProvisional judges the exemption slot
    // itself: this round holds it only where its own
    // provisional arming below started the window, so
    // the call stands whether that arming happened,
    // failed against a running window, or never ran.
    const judgeCooldown = (freshFetchedAt, dominated) => {
      cooldown.clearProvisional(roundSeq, dominated);
      if (freshFetchedAt !== null && !dominated) {
        cooldown.recordSuccess(freshFetchedAt);
      } else if (dominated) {
        // Arming at the round's end: no exemption is
        // registered. A success recorded during the round
        // bars a new window but not the evidence record
        // inside a running one (cooldown.js).
        cooldown.arm(null, successSeqAtStart);
      }
    };

    const videoGone = () =>
      rejected404(byClientKey.visionos) && rejected404(byClientKey.android_vr);
    const goneConfirmed = () => videoGone() && rejected404(byClientKey.ios);

    // Failures are recorded once, as each attempt completes
    // (attempt above), with the restricted long window from
    // the start. The one judgment only the finished round can
    // make is gone: both main routes 404 puts every attempted
    // adaptive 404 on the long window from its own failure
    // moment, fresh or replayed alike, restating the record
    // either way — the window follows the result, not how it
    // was observed or whether its entry was swept, evicted or
    // lapsed meanwhile. A newer standing entry or success is
    // never overwritten (route.js / cache.js guards), and an
    // entry already past the long window is not stored.
    const recordGoneWindow = () => {
      if (!videoGone()) return;
      for (const clientKey of ADAPTIVE_CLIENTS) {
        const r = byClientKey[clientKey];
        if (!rejected404(r)) continue;
        route.insertFailure(clientKey, id, r, r.failedAt + failureWindowMs(r.record, true, failureCacheMs, longFailureCacheMs));
      }
    };

    // Round-end processing, once however the round ends —
    // payload, total failure, abort or internal error — in
    // this order: record the gone window, ask background
    // replacement for the fresh refusals, judge the
    // cooldown. The fresh
    // adaptive successes and the adaptive refusal tally the
    // cooldown judges are read here, once, the same way on
    // every path: not the producer either way, not from
    // cache, and not expired at finalization — a source
    // dropped as expired at assembly is exactly an expired
    // one here. The once flag keeps a throw after the
    // payload-path call (building the payload, say) from
    // running any of this twice in the finally.
    let roundFinalized = false;
    // The error the round surfaces with, set by the catch
    // around the round body below; finalizeRound's logging
    // excludes it (app.js records it). On the payload path
    // finalizeRound runs before shaping with nothing
    // surfaced, so every hidden internal error logs there.
    let surfacedError = null;
    const finalizeRound = () => {
      if (roundFinalized) return;
      roundFinalized = true;
      // A route attempt's internal error that does not
      // surface in the answer is recorded here, the one
      // place that runs however the round ends -- payload,
      // total failure, abort or internal error alike.
      // Beside a usable sibling and beside the surfaced
      // known-status answer alike; the surfaced error
      // itself is app.js's to record. An aborted round
      // already recorded them at the abort (above); the
      // once-per-round set keeps this from repeating it.
      logHiddenInternalErrors(surfacedError);
      recordGoneWindow();
      const entries = Object.entries(byClientKey);
      refreshRefusalSessionsInBackground(id, entries);
      const now = nowMs();
      let refusals = 0;
      let freshFetchedAt = null;
      for (const [clientKey, r] of entries) {
        if (!ADAPTIVE_CLIENTS.includes(clientKey) || r === null) continue;
        if (isFreshRefusal(r)) refusals++;
        if (r.ok && !r.cached && r.urlBoundUntilAt > now) {
          freshFetchedAt = Math.max(freshFetchedAt ?? -Infinity, r.fetchedAt);
        }
      }
      judgeCooldown(freshFetchedAt, refusals >= MIN_REFUSALS_TO_ARM_COOLDOWN);
    };

    try {
      let mainResults = await settleMainRoutes(
        MAIN_CLIENTS.map((clientKey) => attempt(clientKey))
      );
      signal.throwIfAborted();

      // The send gates (header): each decides only whether
      // the candidate route may send; a known answer is read
      // either way (attemptFallback below). Every adaptive
      // route that has run: IOS is null at the call sites
      // before it runs, so including it changes no judgment
      // there and covers the complement judgment below once
      // it has run. A restriction or a local-resource failure
      // stops any additional send (replacement, retry,
      // complement).
      const moreSendingAllowed = () =>
        !ADAPTIVE_CLIENTS.some((clientKey) => {
          const r = byClientKey[clientKey];
          return isRestricted(r) ||
            (r !== null && !r.ok && r.record?.localResourceFailure);
        });
      // A standing failure entry from an earlier round, read
      // by peek (route.js): no state beside the failure
      // cache, and no recency moved. A restriction window is
      // the long one, outlasting an adaptive plain failure,
      // and a producer 429 entry can likewise outlast the
      // adaptive entries recorded before it in its round.
      // IOS and the producer are read this way where their
      // standing answer must stop another route's send
      // before they run (the retry, the IOS send) or where
      // their recorded outcome would mask it (an IOS success
      // cache served beside a newer restriction entry, the
      // producer send below).
      const standingRecord = (clientKey) =>
        route.peekFailureRecord(clientKey, id);
      const producerStandingRecord = () => standingRecord('ios_producer');
      // The immediate additional sends (IOS replacement or
      // complement, the producer) additionally stop on a
      // standing adaptive 429, fresh or replayed alike: the
      // result standing in the round decides, not how it was
      // observed, and a replayed 429 is still inside its
      // failure window; and on an IOS restriction standing
      // from an earlier round, the same no-additional-send
      // judgment an adaptive restriction outcome states
      // above. This judgment gates the producer send, which
      // its own standing entry does not stop: while the
      // entry stands the attempt replays it (or serves the
      // success cache beside it) and sends nothing, and once
      // it lapses the send is outside the window either way.
      const fallbackSendAllowed = () =>
        moreSendingAllowed() &&
        !ADAPTIVE_CLIENTS.some(
          (clientKey) => byClientKey[clientKey]?.record?.upstreamStatusCode === 429
        ) &&
        !standingRecord('ios')?.restricted;
      // An IOS send additionally stops on a producer
      // restriction or 429 standing from an earlier round
      // (header): the same no-additional-send judgment the
      // adaptive outcomes above state, read where the
      // producer's answer stands before it runs.
      const iosSendAllowed = () => {
        if (!fallbackSendAllowed()) return false;
        const standing = producerStandingRecord();
        return !standing?.restricted &&
          standing?.upstreamStatusCode !== 429;
      };
      // The retry stops on an IOS or producer restriction
      // standing the same way; a standing 429 on either does
      // not stop it, as an adaptive 429 does not (header).
      // IOS has not run yet at this judgment, so its standing
      // restriction is read by peek exactly as the
      // producer's is; the IOS attempt after the loop then
      // replays it (or serves the success cache beside it).
      const retrySendAllowed = () =>
        moreSendingAllowed() &&
        !standingRecord('ios')?.restricted &&
        !producerStandingRecord()?.restricted;
      // The candidate route always attempts; the gate decides
      // only whether that attempt may send or reads the
      // known answer alone.
      const attemptFallback = async (clientKey, sendAllowed) => {
        await attempt(clientKey, false, !sendAllowed);
        signal.throwIfAborted();
      };
      if (!byClientKey.visionos.ok && byClientKey.android_vr.ok) {
        // ANDROID_VR answered: IOS replaces VISIONOS at once on
        // the same session; no retry waits. Restricted, a
        // local-resource failure or a standing 429, adaptive
        // or producer: no IOS send, and a known IOS answer is
        // read instead.
        await attemptFallback('ios', iosSendAllowed());
      } else if (!byClientKey.visionos.ok && !byClientKey.android_vr.ok) {
        if (videoGone()) {
          // Both 404: IOS once. A region restriction rides this
          // send, the producer's standing one included; an
          // adaptive age restriction (403) never reaches it,
          // and a producer age restriction or 429 standing
          // from an earlier round stops the send (header), a
          // known IOS answer still read. IOS 404 too confirms
          // gone.
          const standing = producerStandingRecord();
          await attemptFallback(
            'ios',
            standing?.restricted !== 'age' &&
              standing?.upstreamStatusCode !== 429
          );
        } else {
          // Both freshly refused: arm provisionally so rounds
          // starting now do not each spend a retry loop. If the
          // final tally is not refusal-dominated, judgeCooldown
          // clears the window this round started.
          if (
            mainResults.every(isFreshRefusal) &&
            cooldown.successSeq() === successSeqAtStart
          ) {
            cooldown.arm(roundSeq);
          }
          // Back off, replace session, retry refused main routes.
          for (const delay of retryDelaysMs) {
            // Re-judged each iteration: a retry can itself turn
            // restricted, and a local-resource failure beside
            // the refusal stops the additional retry send, as
            // an IOS or producer restriction standing does.
            if (!retrySendAllowed() || cooldown.blocks(roundSeq)) break;
            // A failure-cache hit brings no new answer.
            if (!mainResults.some(isFreshRetryableRefusal)) break;
            // No session was ever resolved (or the provider
            // resolved none): there is nothing to replace, so
            // the backoff would be dead time before the same
            // break. Stop before sleeping.
            if (!session) break;
            await sleep(delay, signal);
            // A window armed during backoff stops a non-exempt
            // round before it spends a replacement.
            if (cooldown.blocks(roundSeq)) break;
            // Bounded wait (foregroundRefreshWaitMs): a
            // replacement not landed by then answers null
            // here and breaks the loop below exactly as a
            // landed-nowhere refresh does; the fill itself
            // runs on in the background. Its landing is
            // still adopted for fetches that have not yet
            // resolved their session -- the IOS/producer
            // fallthrough, queued or not yet started -- so
            // no later send goes out on the refused session
            // once its replacement stands; a fetch that
            // already resolved keeps the session it took.
            // Adoption spends no fetch: the replacement was
            // already asked for, and the fallthrough sends
            // the same count either way.
            const adoptReplacement = (landed) => {
              if (!landed || sameSession(landed, session)) return false;
              session = landed;
              sessionPromise = Promise.resolve(landed);
              return true;
            };
            const refreshPromise = sessionProvider.refresh(session);
            const fresh = await raceAbortTimeout(
              refreshPromise,
              signal,
              foregroundRefreshWaitMs
            );
            if (!fresh) {
              // The wait was abandoned, or the refresh
              // landed nowhere in time (adoption reads
              // that as no replacement): adopt a late
              // landing when it comes. A late rejection
              // lands nowhere; the round already fell
              // through, and its background ask re-asks
              // the replacement.
              refreshPromise.then(adoptReplacement, () => {});
              break;
            }
            if (!adoptReplacement(fresh)) break;
            if (cooldown.blocks(roundSeq)) break;
            const refusedBeforeRetry = mainResults;
            mainResults = await settleMainRoutes(
              mainResults.map((r, i) =>
                isFreshRetryableRefusal(r)
                  ? attempt(MAIN_CLIENTS[i], true)
                  : r
              )
            );
            // A retry ending in a local-resource failure
            // records nothing, but the landed replacement
            // ends the refused session's failure window:
            // the old refusal must not stand to replay
            // next round while only fallbacks go upstream.
            mainResults.forEach((r, i) => {
              if (r.record?.localResourceFailure) {
                route.deleteFailureRecord(
                  MAIN_CLIENTS[i], id, refusedBeforeRetry[i].record
                );
              }
            });
            signal.throwIfAborted();
            if (byClientKey.visionos.ok || byClientKey.android_vr.ok) break;
          }
          if (!byClientKey.visionos.ok) {
            await attemptFallback('ios', iosSendAllowed());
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
      // replacement does. Gone confirmed stops the producer
      // send, any adaptive restriction, a local-resource
      // failure or a standing adaptive 429 stops both sends,
      // and a producer restriction or 429 standing stops the
      // IOS complement send (the producer attempt then
      // replays its own entry); a known answer is read
      // wherever the send stops, and a source expiring at
      // assembly does not retrigger either.
      const producerSendAllowed = () => !goneConfirmed() && fallbackSendAllowed();
      if (byClientKey.ios === null && mergedMissingGroup(byClientKey)) {
        await attemptFallback('ios', iosSendAllowed());
      }
      if (noAdaptiveAnswered(byClientKey) || mergedMissingGroup(byClientKey)) {
        await attemptFallback('ios_producer', producerSendAllowed());
      }

      const entries = Object.entries(byClientKey);

      // Drop sources expiring mid-round, with their cache
      // entries; nothing replaces them this round, and no
      // failure entry is left.
      const payloadNow = nowMs();
      let droppedExpiredCount = 0;
      const liveByClientKey = new Map();
      for (const [clientKey, r] of entries) {
        if (r === null || !r.ok) continue;
        if (r.urlBoundUntilAt <= payloadNow) {
          droppedExpiredCount += 1;
          route.deleteSource(clientKey, id, r.data);
        } else {
          liveByClientKey.set(clientKey, r);
        }
      }
      const liveResults = [...liveByClientKey.values()];
      if (liveResults.length === 0) {
        // Dropped expired sources alone surface as expired;
        // beside a rejected route, that route's answer surfaces
        // by the usual priority, so a restriction or refusal is
        // not masked by an assembly-time expiry.
        const attempted = entries.map(([, r]) => r).filter((r) => r !== null && !r.ok);
        if (attempted.length === 0) {
          throw httpError(502, 'upstream returned already-expired streams', {
            cached: allCached,
          });
        }
        const surfaced = surfacedFailure(attempted);
        throw surfaced.record
          ? httpError(surfaced.record.code, surfaced.record.message, { cached: allCached })
          : surfaced.error;
      }

      // Round-end judgments before shaping; the body bound
      // below is computed from this round's outcomes alone.
      finalizeRound();

      const now = nowMs();
      // Fixed once per round: the earliest reported cache
      // expiry. That expiry already caps each source at its
      // URL lifetime and the cache-wide TTL from its fetch
      // time, so aged sources cannot restart the clock.
      const sourceBoundUntilAt =
        Math.min(...liveResults.map((r) => r.cacheExpiresAt));
      const failureBound = failureBoundUntilAt(
        entries,
        droppedExpiredCount,
        liveByClientKey,
        {
          gone: videoGone(),
          now,
          failureCacheMs,
          longFailureCacheMs,
        }
      );
      // A partial set's non-whole sources are kept in the
      // fetch-result cache only to this round's failure
      // bound: kept to the fetch TTL, a fetch-cache hit
      // would reproduce the same partial set at every body
      // bound, with no re-fetch of the side missing a
      // group; dropped at assembly, every re-ask the body
      // cache does not absorb -- an evicted or unstored
      // body, a no-deadline partial beside a fresh refusal
      // or a no-record failure -- would re-fetch that side
      // upstream at once, however often it is asked. Capped
      // at the bound, re-asks inside it hit the fetch cache
      // (the refused or failed side still re-asks on its
      // own terms) and only past it does the non-whole
      // route fetch again. Where no bound stands (the
      // no-deadline cases above), the plain failure window
      // from now is the cap, the span a partial body with
      // nothing failed would carry. Whole sources stay, and
      // a complete set caps nothing, so complete answers
      // never re-fetch; a source capped in an earlier
      // partial round keeps that earlier expiry even if a
      // later round completes beside it, and re-fetches
      // once when it lapses.
      if (!isCompleteSet(liveByClientKey)) {
        const capUntilAt = failureBound ?? now + failureCacheMs;
        for (const [clientKey, r] of liveByClientKey) {
          if (!(r.groups.video && r.groups.audio)) {
            route.capSourceExpiry(clientKey, id, r.data, capUntilAt);
          }
        }
      }
      // A past deadline normalizes to null; the body is not cached.
      const bodyCacheUntilAt =
        failureBound !== null && failureBound > now && sourceBoundUntilAt > now
          ? Math.min(sourceBoundUntilAt, failureBound)
          : null;
      // Shaping validated sources states no outward status
      // of its own; a throw here is internal and surfaces as
      // itself through the catch below, carrying the round's
      // cached judgment for X-Cache (app.js reads it there).
      try {
        return {
          payload: buildPayload(id, liveResults.map((r) => r.data)),
          cached: allCached,
          bodyCacheUntilAt,
          roundSeq,
        };
      } catch (e) {
        if (e !== null && typeof e === 'object') e.cached = allCached;
        throw e;
      }
    } catch (e) {
      // What surfaces is app.js's to record; finalizeRound
      // logs every other hidden internal error.
      surfacedError = e;
      throw e;
    } finally {
      finalizeRound();
      signal.removeEventListener('abort', logHiddenOnAbort);
    }
  }

  return { getStreams: createCoalescer(getStreamsOnce) };
}

module.exports = { createStreamService };
