'use strict';
// Stream service: one round of route fetches (route.js),
// unioned and shaped into the payload. Concurrent callers
// share a round (coalesce.js); the refusal cooldown is
// cooldown.js's. Invariants (details at each site below):
// - VISIONOS + ANDROID_VR in parallel, unioned. ANDROID is
//   the usual fallback: a candidate when VISIONOS did not
//   answer ok, when the main routes' union misses a whole
//   group (video or audio), when VISIONOS answered ok but
//   not whole (no whole track source among the main
//   routes), or when a main source states the broadcast
//   is live and no main source states a usable HLS
//   manifest; the both-main-routes-404 made-for-kids
//   check is the first of those. IOS is the HLS-missing
//   fallback: a candidate after the ANDROID judgment when
//   at least one main/ANDROID source answered ok and none
//   of those ok sources states a usable HLS manifest,
//   live or not, and when ANDROID_VR answered whole but
//   neither VISIONOS nor ANDROID answered whole (a whole
//   IOS answer is then the missing track source beside a
//   whole surround source). IOS is judged once more after
//   the producer where it has not run yet, the producer
//   answered ok, gone is not confirmed, and no ok source
//   states a usable HLS manifest: with no ok main/ANDROID
//   source it was not a candidate before the producer, so
//   that order is the only one that can still pick the
//   manifest up. IOS_PRODUCER is the final fallback: a
//   candidate only when no main/ANDROID/IOS source
//   answered ok, or their union still misses a whole
//   group; missing HLS alone never spends it. A
//   VISIONOS-ok whole set with HLS beside an ANDROID_VR
//   failure spends no fallback: the surround loss is
//   accepted.
// - Candidate and send are separate judgments. Every send
//   gate below gates sending only: where a route is the
//   candidate, its known answer -- a fetch-result cache
//   hit or a failure replay -- is still read, so a cached
//   success beside a restriction, a standing HTTP 429, a
//   local-resource failure or a confirmed-gone result
//   still joins the payload, and a standing failure replay
//   still surfaces by the usual priority, exactly as a
//   main route's known answer does beside the same
//   outcomes. A non-candidate route's known answer is not
//   read, except IOS's where no main/ANDROID source
//   answered ok and a restriction or HTTP 429 stands on
//   IOS -- a gone-confirmed round included, where the
//   read runs whether or not such an entry stands --
//   which is read known-only once before the producer
//   judgment (below). An ok outcome masks
//   its own route's standing entry, so a restriction or
//   HTTP 429 standing beside an ok main-route outcome --
//   the entry can only postdate the success it stands
//   beside -- stops the fallback sends the same way. A
//   route's own standing entry does not stop its
//   own attempt: while the entry stands the attempt
//   replays it, or serves a success cache standing beside
//   it, and sends nothing; the entry beside a success
//   cache can only postdate that success's fetch
//   (route.js's insert/delete guards), so it is the later
//   evidence and still stops the other routes' sends,
//   while the route's own known answer served is the
//   success cache.
// - A restriction is the video's: no additional send
//   (fallback or retry) and no cooldown tally, and the
//   restricted answer itself earns no background
//   replacement -- except the both-main-routes-404
//   ANDROID send, which a region restriction (404) rides,
//   standing ones included; a standing age restriction or
//   HTTP 429 on IOS or the producer stops even that send.
//   A restriction standing from an earlier round on
//   ANDROID, IOS or the producer is the same restriction:
//   its long window outlasts a plain failure, and in the
//   offset round it stops the other routes' sends and the
//   retry alike. A fresh refusal beside a restriction
//   still earns background replacement, on success, total
//   failure and abort alike. Unknown status is a plain
//   502 failure, never gone and never a refusal.
// - Retry only with both main routes failed and not both
//   404, on fresh refusal other than HTTP 429 (rate
//   limiting: no short-interval retry; the failure cache
//   and cooldown receive it, and Retry-After is not read).
//   A standing HTTP 429 on any route, fresh or replayed,
//   stops the immediate additional sends -- ANDROID, IOS
//   and the producer -- for that round: rate limiting is
//   answered with fewer sends, not different-client ones
//   on the same session. The sibling retry above is not
//   immediate (backoff, then a replaced session) and still
//   runs; background replacement still runs, throttled per
//   slot, so a session-flagged 429 is not a dead end. A
//   local-resource failure stops every additional
//   foreground send (retry and fallbacks alike), known
//   answers still read; background replacement for a fresh
//   refusal beside it still runs: spending more local
//   resource in the foreground is the failure itself.
// - Gone is confirmed only when both main routes and
//   ANDROID all answered 404. It stops the producer send
//   (a known producer answer is still read); IOS is not a
//   candidate there, no source having answered ok, but
//   its known answer is read known-only once before the
//   producer judgment, sending nothing: a success cache
//   joins the payload, and a standing failure -- the
//   restriction or HTTP 429 that stopped the producer
//   send included -- surfaces by the usual priority
//   instead of standing masked behind the gone answer.
//   An ANDROID attempt stopped by a gate with no known
//   answer leaves gone unconfirmed -- a standing IOS age
//   restriction or HTTP 429 stopping the both-404 ANDROID
//   send is that shape -- so the same known-only IOS read
//   runs wherever no main/ANDROID source answered ok,
//   IOS has not run yet, and a restriction or HTTP 429
//   stands on IOS, gone confirmed or not: the entry that
//   stopped the ANDROID and producer sends is not left
//   masked behind the main routes' answers, and a
//   success cache standing beside it still rescues the
//   payload. The read is one: a gone-confirmed round
//   beside such an entry does not read IOS twice.
// - Cooldown evidence is the four full-format routes
//   (VISIONOS, ANDROID_VR, ANDROID, IOS) either way:
//   fresh refusals tally and a fresh success clears,
//   unless the round is refusal-dominated. The producer
//   alone is not evidence either way. Background session
//   replacement is per session, so a producer refusal
//   earns it too.
// - Empty, wrong-video, expired or invalid-lifetime
//   answers are failures, never cached successes. A
//   source expiring mid-round is dropped with its cache
//   entry and leaves no failure entry, and retriggers no
//   fallback.
// - Concurrent callers share a round; it aborts only when
//   the last disconnects.

const { httpError, isAbortError } = require('./errors');
const { sameSession } = require('./session');
const { createTtlCache } = require('./cache');
const { createRouteFetcher } = require('./route');
const { createRefusalCooldown } = require('./cooldown');
const { createCoalescer } = require('./coalesce');
const { raceAbortTimeout, sleep } = require('./async');
const { buildPayload, hlsManifestUrlOf } = require('./streams');
const { nowMs } = require('./clock');

// Route roles (the clients.js table) and the orders they
// appear in. Merge/surfacing priority: VISIONOS, ANDROID
// (in VISIONOS's replacement slot), ANDROID_VR, IOS, then
// the producer. The four full-format routes are the
// cooldown evidence; the producer alone is not. Fallbacks
// and retries take the limiter's priority lane, ahead of
// new main routes; that lane is not the route priority
// order.
const MAIN_CLIENTS = ['visionos', 'android_vr'];
// Main routes first, ANDROID appended: the order they are
// judged in, not merge/surfacing priority (that is
// ROUTE_PRIORITY_ORDER below, where ANDROID stands in
// VISIONOS's replacement slot).
const MAIN_AND_ANDROID_CLIENTS = [...MAIN_CLIENTS, 'android'];
const FULL_CLIENTS = ['visionos', 'android', 'android_vr', 'ios'];
const NON_FINAL_CLIENTS = FULL_CLIENTS;
const ROUTE_PRIORITY_ORDER = [...FULL_CLIENTS, 'ios_producer'];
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

// A merged set over the given routes missing a whole
// group, with at least one of them answered ok.
const mergedMissingGroup = (byClientKey, clientKeys) => {
  let video = false;
  let audio = false;
  for (const clientKey of clientKeys) {
    const r = byClientKey[clientKey];
    if (r === null || !r.ok) continue;
    video ||= r.groups.video;
    audio ||= r.groups.audio;
    if (video && audio) break;
  }
  return video !== audio;
};
const anyAnsweredOk = (byClientKey, clientKeys) =>
  clientKeys.some((clientKey) => byClientKey[clientKey]?.ok);
// Whether any ok source among the given routes states a
// usable HLS manifest, judged as buildPayload judges it.
const anyUsableHls = (byClientKey, clientKeys) =>
  clientKeys.some((clientKey) => {
    const r = byClientKey[clientKey];
    return r !== null && r.ok && hlsManifestUrlOf(r.data) !== null;
  });
const wholeRoute = (byClientKey, clientKey) => {
  const r = byClientKey[clientKey];
  return Boolean(r?.ok && r.groups.video && r.groups.audio);
};
// The ANDROID candidate condition, judged on the main
// routes alone after the retry stage: VISIONOS did not
// answer whole -- it did not answer ok (the both-404
// made-for-kids check included) or answered ok but not
// whole, leaving no whole track source among the main
// routes and, where the union misses a whole group,
// that group missing too (a whole VISIONOS answer
// carries both groups, so no separate union condition
// stands; a whole ANDROID answer is both the track and
// the surround source) -- or a main source states the
// broadcast is live and no main source states a usable
// HLS manifest.
const androidCandidate = (byClientKey) =>
  !wholeRoute(byClientKey, 'visionos') ||
  (MAIN_CLIENTS.some(
    (clientKey) =>
      byClientKey[clientKey]?.ok &&
      byClientKey[clientKey].data.videoDetails?.isLive === true
  ) &&
    !anyUsableHls(byClientKey, MAIN_CLIENTS));
// The IOS candidate condition, judged after the ANDROID
// judgment on the main routes and ANDROID together: at
// least one ok source and no usable HLS among them, or
// ANDROID_VR whole with neither VISIONOS nor ANDROID
// whole (a whole IOS answer then completes the track
// side beside the whole surround source; where the
// surround side is missing too, IOS whole alone cannot
// complete the set and this condition does not spend
// it). Live and non-live alike; there is no
// itag-250-only condition (a non-live VISIONOS failure
// reaches IOS through the HLS condition and picks 250 up
// with the manifest, and a live set has no 250 to pick
// up).
const iosCandidate = (byClientKey) => {
  const clientKeys = MAIN_AND_ANDROID_CLIENTS;
  return (
    (anyAnsweredOk(byClientKey, clientKeys) &&
      !anyUsableHls(byClientKey, clientKeys)) ||
    (wholeRoute(byClientKey, 'android_vr') &&
      !wholeRoute(byClientKey, 'visionos') &&
      !wholeRoute(byClientKey, 'android'))
  );
};
// The producer candidate condition, judged after the IOS
// judgment: no non-final source answered ok, or their
// union still misses a whole group. Missing HLS alone is
// not a condition.
const producerCandidate = (byClientKey) =>
  !anyAnsweredOk(byClientKey, NON_FINAL_CLIENTS) ||
  mergedMissingGroup(byClientKey, NON_FINAL_CLIENTS);

// Complete: a track source (VISIONOS, ANDROID or IOS,
// whichever answered whole), a surround source
// (ANDROID_VR or ANDROID) answered whole, and a usable
// HLS manifest among the sources valid at assembly. This
// is the whole judgment: one video and one audio format
// per side already counts, however much more a fuller
// answer would carry. An ANDROID-only whole set with HLS
// is complete; a VISIONOS+VR whole set without HLS is
// partial, so its body is bounded and a later round can
// pick the manifest up.
const isCompleteSet = (liveByClientKey) => {
  const whole = (clientKey) => {
    const r = liveByClientKey.get(clientKey);
    return r !== undefined && r.groups.video && r.groups.audio;
  };
  return (
    (whole('visionos') || whole('android') || whole('ios')) &&
    (whole('android_vr') || whole('android')) &&
    [...liveByClientKey.values()].some(
      (r) => hlsManifestUrlOf(r.data) !== null
    )
  );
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
// record a route states carries 403, 404 or 502, and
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
// stated: the long window for a restriction and for a
// main/ANDROID 404 in a gone-confirmed round, the plain
// window otherwise
// (a local-resource failure included: it records no entry,
// but bounds the body by the plain window from its failure
// moment, since re-asking at once would spend the fallback
// fetch again under the same resource pressure).
const failureWindowMs = (record, gone404, failureCacheMs, longFailureCacheMs) =>
  record?.restricted || (gone404 && record?.code === 404)
    ? longFailureCacheMs
    : failureCacheMs;

// The body-cache bound from this round's own outcomes, not
// from whatever failure entries happen to stand at round
// end (evicted, swept or deleted entries must not change
// the deadline for the same result): a failed route bounds
// the body until its failure window lapses from its failure
// moment -- the long window for a restriction and for a
// main/ANDROID 404 in a gone-confirmed round, the plain
// window otherwise -- an expiry-dropped source bounds
// it by the plain window from now, and a partial set with nothing failed or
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
        gone && MAIN_AND_ANDROID_CLIENTS.includes(clientKey),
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
  // while this round falls through to ANDROID/IOS/producer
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
  // This is per session, so an ANDROID or producer refusal earns it too,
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
    // (the clients.js table): ANDROID sits in VISIONOS's
    // replacement slot.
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
        // (route.js's insert judgment). A throw out of the
        // recording itself is a whole-round internal error
        // and surfaces as itself: the record it failed to
        // store is this round's own internal value, and
        // hiding the throw would answer past a broken
        // failure cache as if the window stood.
        route.insertFailure(
          clientKey, id, outcome,
          outcome.failedAt + failureWindowMs(outcome.record, false, failureCacheMs, longFailureCacheMs)
        );
      }
      return outcome;
    };

    // The clearing / last-success judgment, once however the
    // round ends (payload, total failure, abort or internal
    // error): a fresh full-format-route success that is not
    // expired records, and clears a window armed at or
    // before it was fetched, unless the final tally is
    // still refusal-dominated -- both main routes refusing
    // fresh through their retries beside a fresh ANDROID or
    // IOS success is the refusal pattern continuing, not
    // recovery, so the window is armed or kept and no
    // success is recorded. An exempt round whose retry
    // succeeds leaves final refusals below the tally and
    // clears as usual. Cache-only and producer-only
    // successes prove nothing; they arm on the usual tally
    // unless a success was recorded meanwhile.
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
    const goneConfirmed = () => videoGone() && rejected404(byClientKey.android);

    // Failures are recorded once, as each attempt completes
    // (attempt above), with the restricted long window from
    // the start. The one judgment only the finished round can
    // make is gone: both main routes and ANDROID 404 puts
    // those three 404s on the long window from each failure
    // moment, fresh or replayed alike, restating the record
    // either way — the window follows the result, not how it
    // was observed or whether its entry was swept, evicted or
    // lapsed meanwhile. A newer standing entry or success is
    // never overwritten (route.js / cache.js guards), and an
    // entry already past the long window is not stored.
    const recordGoneWindow = () => {
      if (!goneConfirmed()) return;
      for (const clientKey of MAIN_AND_ANDROID_CLIENTS) {
        const r = byClientKey[clientKey];
        if (!rejected404(r)) continue;
        route.insertFailure(clientKey, id, r, r.failedAt + failureWindowMs(r.record, true, failureCacheMs, longFailureCacheMs));
      }
    };

    // Round-end processing, once however the round ends —
    // payload, total failure, abort or internal error — in
    // this order: record the gone window, ask background
    // replacement for the fresh refusals, judge the
    // cooldown. The fresh full-format-route successes and
    // refusal tally the cooldown judges are read here,
    // once, the same way on every path: not the producer
    // either way, not from cache, and not expired at
    // finalization -- a source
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
        if (!FULL_CLIENTS.includes(clientKey) || r === null) continue;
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
      // either way (attemptFallback below). The judgment is
      // one: a restriction, a local-resource failure or a
      // standing HTTP 429 among the routes already judged,
      // or a restriction or 429 standing on another fallback
      // route, stops the additional send. The result
      // standing in the round decides, not how it was
      // observed: a replayed 429 is still inside its failure
      // window.
      const outcomeBlocksSend = (r) =>
        isRestricted(r) ||
        (r !== null && !r.ok && r.record?.localResourceFailure) ||
        r?.record?.upstreamStatusCode === 429;
      // A standing failure entry from an earlier round, read
      // by peek (route.js): no state beside the failure
      // cache, and no recency moved. A restriction window is
      // the long one, outlasting a plain failure, and a
      // fallback 429 entry can likewise outlast the entries
      // recorded before it in its round. Fallback routes are
      // read this way where their standing answer must stop
      // another route's send before they run, or where their
      // recorded outcome would mask it (a success cache
      // served beside a newer restriction entry). An ok
      // judged outcome masks its own route's standing entry
      // the same way -- the main routes' included, where no
      // fallback standing read covers them -- so the gate
      // peeks a judged route only where its outcome is ok;
      // a failed outcome states its own gate evidence, and
      // the both-main-404 ANDROID exception, whose main
      // outcomes are 404s, is untouched by that peek.
      const standingRecord = (clientKey) =>
        route.peekFailureRecord(clientKey, id);
      // Standing restriction/429: stops the other sends,
      // not its own route's attempt (header).
      const standingBlocksSend = (standing) =>
        Boolean(standing?.restricted) ||
        standing?.upstreamStatusCode === 429;
      const fallbackSendAllowed = (judgedClients, standingClients) =>
        !judgedClients.some(
          (clientKey) =>
            outcomeBlocksSend(byClientKey[clientKey]) ||
            (byClientKey[clientKey]?.ok &&
              standingBlocksSend(standingRecord(clientKey)))
        ) &&
        !standingClients.some((clientKey) =>
          standingBlocksSend(standingRecord(clientKey))
        );
      // The ANDROID send. Both main routes 404 is the one
      // exception: a region restriction rides this send,
      // standing ones included; a standing age restriction
      // or HTTP 429 on IOS or the producer stops it, and a
      // local-resource failure stops it as any additional
      // send. An age restriction on a main route is a 403,
      // so it never reaches the both-404 shape.
      const androidSendAllowed = () =>
        videoGone()
          ? !MAIN_CLIENTS.some(
              (clientKey) =>
                byClientKey[clientKey]?.record?.localResourceFailure
            ) &&
            ['ios', 'ios_producer'].every((clientKey) => {
              const standing = standingRecord(clientKey);
              return (
                standing?.restricted !== 'age' &&
                standing?.upstreamStatusCode !== 429
              );
            })
          : fallbackSendAllowed(MAIN_CLIENTS, ['ios', 'ios_producer']);
      // The IOS send, judged after ANDROID.
      const iosSendAllowed = () =>
        fallbackSendAllowed(MAIN_AND_ANDROID_CLIENTS, [
          'android',
          'ios_producer',
        ]);
      // The producer send, judged after IOS; gone
      // confirmed stops it as well.
      const producerSendAllowed = () =>
        !goneConfirmed() &&
        fallbackSendAllowed(NON_FINAL_CLIENTS, ['android', 'ios']);
      // The retry stops on a restriction or a local-resource
      // failure among the main routes, and on a restriction
      // standing on ANDROID, IOS or the producer; a standing
      // 429 on any of them does not stop it, as a main-route
      // 429 does not (header). The fallback routes have not
      // run yet at this judgment, so their standing
      // restrictions are read by peek; their attempts later
      // replay them (or serve the success caches beside
      // them).
      const retrySendAllowed = () =>
        !MAIN_CLIENTS.some((clientKey) => {
          const r = byClientKey[clientKey];
          return (
            isRestricted(r) ||
            (r !== null && !r.ok && r.record?.localResourceFailure)
          );
        }) &&
        !['android', 'ios', 'ios_producer'].some(
          (clientKey) => standingRecord(clientKey)?.restricted
        );
      // The candidate route always attempts; the gate decides
      // only whether that attempt may send or reads the
      // known answer alone.
      const attemptFallback = async (clientKey, sendAllowed) => {
        await attempt(clientKey, false, !sendAllowed);
        signal.throwIfAborted();
      };

      // Retry only where both main routes failed and not
      // both 404 (that shape goes straight to the ANDROID
      // judgment, the made-for-kids check). A main route
      // answering ok spends no retry, whichever it is.
      if (
        !byClientKey.visionos.ok &&
        !byClientKey.android_vr.ok &&
        !videoGone()
      ) {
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
        for (const delay of retryDelaysMs) {
          // Re-judged each iteration: a retry can itself turn
          // restricted, and a local-resource failure beside
          // the refusal stops the additional retry send, as
          // an ANDROID, IOS or producer restriction standing
          // does.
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
          // resolved their session -- the ANDROID/IOS/producer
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
      }

      // The fallback judgments in fixed order, each on the
      // results settled by then (the candidate conditions
      // are stated at their definitions above): ANDROID the
      // usual fallback, then IOS, then the producer only
      // where no non-final source answered or a whole group
      // is still missing, then IOS once more where it has
      // not run yet and the producer's ok answer still
      // states no usable HLS manifest (header). Gone
      // confirmed stops the producer send and reads IOS's
      // known answer known-only before that judgment, as
      // does a restriction or HTTP 429 standing on IOS
      // where no main/ANDROID source answered ok (header);
      // a restriction, a local-resource failure or a
      // standing 429 stops the additional sends (the
      // both-404 ANDROID exception above aside), and a
      // known answer is read wherever a candidate's send
      // stops; a source expiring at assembly retriggers
      // none of them.
      // Whether IOS ran is tracked apart from its outcome:
      // a known-only attempt with no known answer records
      // no outcome, and it still ran.
      let iosAttempted = false;
      if (androidCandidate(byClientKey)) {
        await attemptFallback('android', androidSendAllowed());
      }
      if (
        goneConfirmed() ||
        (!anyAnsweredOk(byClientKey, MAIN_AND_ANDROID_CLIENTS) &&
          standingBlocksSend(standingRecord('ios')))
      ) {
        iosAttempted = true;
        await attempt('ios', false, true);
        signal.throwIfAborted();
      } else if (iosCandidate(byClientKey)) {
        iosAttempted = true;
        await attemptFallback('ios', iosSendAllowed());
      }
      if (producerCandidate(byClientKey)) {
        await attemptFallback('ios_producer', producerSendAllowed());
      }
      if (
        !iosAttempted &&
        !goneConfirmed() &&
        byClientKey.ios_producer?.ok &&
        !anyUsableHls(byClientKey, ROUTE_PRIORITY_ORDER)
      ) {
        await attemptFallback('ios', iosSendAllowed());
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
            errorCode: 'upstream_error',
          });
        }
        const surfaced = surfacedFailure(attempted);
        // The record rides on the error (errors.js) so
        // app.js shares this body's forms by record
        // identity: a replay of the standing record in a
        // later round surfaces a fresh error -- its cached
        // judgment is that round's -- over the same forms.
        throw surfaced.record
          ? httpError(surfaced.record.code, surfaced.record.message, {
              cached: allCached,
              errorCode: surfaced.record.errorCode,
              failureRecord: surfaced.record,
            })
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
          gone: goneConfirmed(),
          now,
          failureCacheMs,
          longFailureCacheMs,
        }
      );
      // A partial set's non-whole sources are kept in the
      // fetch-result cache only to this round's failure
      // bound: kept to the fetch TTL, a fetch-result cache
      // hit would reproduce the same partial set at every
      // body bound, with no re-fetch of the side missing a
      // group; dropped at assembly, every re-ask the body
      // cache does not absorb -- an evicted or unstored
      // body, a no-deadline partial beside a fresh refusal
      // or a no-record failure -- would re-fetch that side
      // upstream at once, however often it is asked. Capped
      // at the bound, re-asks inside it hit the fetch-result
      // cache (the refused or failed side still re-asks on
      // its own terms) and only past it does the non-whole
      // route fetch again. Where no bound stands (the
      // no-deadline cases above), the plain failure window
      // from now is the cap, the span a partial body with
      // nothing failed would carry. Whole sources stay, and
      // a complete set caps nothing in this round; a source
      // capped in an earlier partial round keeps that
      // earlier expiry even if a later round completes
      // beside it, and re-fetches once when it lapses.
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
      // itself through the catch below.
      return {
        payload: buildPayload(id, liveResults.map((r) => r.data)),
        cached: allCached,
        bodyCacheUntilAt,
        roundSeq,
      };
    } catch (e) {
      // Every error the round surfaces carries its cached
      // judgment for X-Cache (app.js reads it there): the
      // surfaced failure, a shaping throw and a
      // finalizeRound throw alike, judged the same way.
      if (e !== null && typeof e === 'object') e.cached = allCached;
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
