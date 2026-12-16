'use strict';
// Stream service: fetch the player responses for one video (cached),
// shape them into the payload. Owns the bot-wall resilience strategy:
//
//   1. Requests carry a visitor session (visitorData + its cookies as
//      one unit, from session.js). Without one, datacenter IPs get
//      LOGIN_REQUIRED ("bot") refusals even for public videos.
//   2. Adaptive tracks are merged from two co-primaries fetched in
//      parallel: VISIONOS (every quality, every audio track) and
//      ANDROID_VR (the only source of surround audio). Neither alone
//      is the full set; the union is. When VISIONOS fails, IOS takes
//      its place in the merge — immediately, on the same session,
//      whenever ANDROID_VR answered: a usable payload is never held
//      back for session-refresh retries, and a refusing egress is
//      not hammered to complete a set that is already usable.
//   3. Session-refresh retries run only when no adaptive source
//      answered at all: the refused primaries are retried on a fresh
//      session, with backoff (250ms, then 750ms, +jitter) —
//      hammering a refusing IP makes the flag worse, not better.
//      The backoff sleep comes before the session replacement, so
//      the fresh session is minted as late as possible and the
//      retry fires immediately on it. A retry attempt bypasses the
//      negative cache its own first attempt just wrote — otherwise
//      the retry would re-read that failure instead of fetching —
//      and a retry that succeeds deletes the failure entry. IOS
//      then gets its attempt on the freshest session.
//   4. If the whole adaptive side still failed (VISIONOS, VR and IOS
//      all rejected), IOS_PRODUCER is fetched as the final fallback.
//      Its set is a strict subset (H.264 only, <=1080p, default
//      track), so it is never fetched on any other path — it exists
//      to keep a usable payload when every primary adaptive source
//      fails at once.
//   5. A round in which every source failed and refusals dominate
//      the fresh fetches arms a short cross-request cooldown
//      (config.refusalCooldownMs; an upstream Retry-After extends
//      it). Both primaries refusing arms it provisionally, so a
//      burst of rounds does not each spend a retry loop. Only a
//      round that started the window is exempt from it (held as a
//      set, so several starters can be exempt at once); a round
//      that merely extends a window already running — a longer
//      Retry-After, say — gains no exemption and stays subject to
//      it like any other round inside the window, and an
//      extension moves the window only when its end is later
//      than the current one. Any round's fresh success clears
//      the refusal window — exempt or not, in whatever order
//      exempt rounds finish — because the egress demonstrably
//      answers again; a success served entirely from cache, and
//      one fetched before the window was last armed, clear
//      nothing. An explicit Retry-After floor inside the window
//      is never shortened by success. A provisional window stays
//      armed even when the round's final tally does not meet the
//      arming condition — only fresh success clears it early.
//      While it runs, each request still tries every client at
//      most once — cached answers are served as usual, and a
//      recovered egress is picked up on the very next request —
//      but the session-refresh retry loop (layer 3) is skipped,
//      so a flagged egress is not hammered while it is refusing.
//      Negative-cache hits never arm or extend it. A Retry-After
//      also holds the refusing client/video's failure entry
//      until its window lapses (the plain failure window never
//      lets a repeat request re-ask inside it) and suppresses
//      the layer-6 background replacement for that refusal; the
//      IOS / IOS_PRODUCER first attempts are different clients'
//      first tries and still run inside the window.
//   6. A partial refusal — some source answered, another refused —
//      is answered immediately from what arrived, and the refused
//      session is replaced in the background (at most once a minute
//      per slot) so the next request is likelier to get the full
//      set. Only a fresh refusal carrying a session earns this: a
//      negative-cache hit already had its round, and a session-less
//      refusal has no session to replace. When the replacement
//      actually lands, the refused clients' negative-cache entries
//      for this video are deleted, so the next request re-fetches
//      them (on whichever session the pool hands out, not
//      necessarily the replacement) instead of replaying it;
//      a throttled or failed replacement, and one whose target was
//      already replaced by another round, deletes nothing. The
//      response never waits for the replacement, and no player
//      fetch is retried to complete a usable payload.
//
// A playability of OK with zero usable formats is a failed fetch,
// not an empty success: it counts toward the IOS / IOS_PRODUCER
// fallback decisions, is never response-cached, never makes a
// payload complete, and is not a 404 for the gone-video judgement
// (which stays "both primaries 404").
//
// Failed client fetches are negative-cached per video for a short
// window measured from the moment the fetch failed (the round
// ending later does not push the window out; only the gone-video
// judgement aligns the two primaries' windows), so repeat requests
// for a refused or gone video spend no upstream fetch; recovery is
// picked up when the window lapses, or sooner when a session
// replacement (layer 3 or 6) deletes the entry. A source stating
// an expiresInSeconds under one second is a failed fetch like any other:
// its URLs are already dead, so it is never cached, never counts
// toward a complete set and never reaches the body cache. Successful responses are cached per client with a TTL
// capped at the stream URLs' stated lifetime, so a source whose
// URLs expire sooner than the configured TTL is never replayed
// past that expiry. An OK answer for a different video than the
// one requested, and a source stating an absurd number of formats,
// are failed fetches like any other, never cached successes.
//
// The session is resolved lazily, when the first upstream fetch
// job actually starts inside the concurrency limiter: a request
// served entirely from cache never touches the session provider
// — and, with a PO provider configured, never waits on a token's
// soft deadline for nothing — and a round that waited in the
// limiter queue runs on the session current at its start, not
// the one current when it queued. If every client still refuses,
// the caller gets the refusal (403); if only some do, the payload is
// built from the rest (the API spec documents that groups may be
// missing entries).
//
// Client disconnects arrive as an AbortSignal. Concurrent requests
// for the same video share one fetch round; each caller is a
// subscriber, and the shared round is aborted only when its last
// subscriber disconnects. The signal continues through the
// concurrency limiter (queued jobs are dropped before they run) to
// the player fetch itself. An aborted round leaves a short
// tombstone for its video: a new round for the same video does not
// start upstream fetches until the aborted round has finished
// unwinding and a one-second grace from the disconnect has passed
// (new callers coalesce onto the delayed round and wait, they are
// not answered from the failure cache). Without it, a client
// disconnecting and reconnecting in a loop could spend a fresh
// upstream round per cycle; with it, churn costs at most one round
// per second per video, and a genuine reconnect waits at most that
// second instead of replaying a failure.

const CLIENTS = require('./clients');
const { httpError, abortError, isAbortError } = require('./errors');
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

// The primaries fetched in parallel for every cold request; IOS joins
// only as VISIONOS's replacement (layer 2).
const PRIMARY_CLIENTS = ['visionos', 'vr'];
const FAILURE_CACHE_MAX_ENTRIES = 1_000;
// Playability statuses that mean the video itself is not
// playable (gone, private, age- or region-restricted, not yet
// live): a 404, and both primaries answering one is the
// gone-video judgement. LOGIN_REQUIRED is the refusal (403).
// Any other status is unknown — a future upstream state this
// code has never seen — and is treated as a refusal-like failed
// fetch (502), never as proof the video is gone: the fallbacks
// and the session-refresh retry still run for it, and it never
// counts toward the gone-video judgement.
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
// surrogate pair: a cap landing between the halves drops the
// dangling high surrogate instead of emitting half a character.
// A truncated result is a flat copy that does not retain the
// original string: the JSON round-trip copies the code units
// (lone surrogates included) into a string of its own, so a
// short result kept in the failure cache never holds the whole
// upstream text it was cut from.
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

function createStreamService({ fetchPlayer, cache, session, pot, retryDelaysMs, refusalCooldownMs, negativeCacheMs, goneCacheMs, bodyCacheTtlMs = 0 }) {
  // Layer 5 state: the moment the current refusal cooldown ends
  // (0 = not cooling down). Armed by a refusal-dominated round,
  // below.
  let cooldownUntil = 0;
  // The part of the window an explicit upstream Retry-After
  // named. A fresh success clears the refusal cooldown (the
  // egress demonstrably answers again) but never shortens this
  // floor: the upstream asked for that wait by name.
  let cooldownRetryAfterUntil = 0;
  // When the running window was last armed or extended. A fresh
  // success clears the window only when its fetch started at or
  // after that moment; a success fetched before a later refusal
  // armed the window is stale evidence about it.
  let cooldownArmedAt = 0;
  // Rounds that started the cooldown window; their own retry
  // loops are exempt from that window only. Merely extending a
  // running window earns no exemption, and an exemption does not
  // carry into a later window: each fresh window (and each
  // success clearing one) bumps the generation, and only an
  // exemption recorded for the current generation counts. A map,
  // not a single owner: several rounds can have started
  // (provisionally or finally) windows that overlap.
  const cooldownExempt = new Map(); // round -> generation
  let cooldownGeneration = 0;
  const cooldownBlocks = (round) =>
    Date.now() < cooldownUntil && cooldownExempt.get(round) !== cooldownGeneration;
  // Arm or extend the window. Arming a fresh window exempts the
  // round; merely extending a running one does not. The
  // Retry-After floor only ever moves later.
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
  // When a round last succeeded. A refusal tally from a round that
  // started before that success must not arm or extend the
  // cooldown: the egress has answered since that round began, so
  // its refusals are stale evidence. The sequence counts fresh
  // successes, so a round can tell whether one landed while it
  // ran even inside the same millisecond it started.
  let lastSuccessAt = 0;
  let lastSuccessSeq = 0;
  // Sequence of successful payload rounds, handed to app.js with
  // the body-cache deadline below. Taken once, when the round's
  // payload is built, so every coalesced subscriber of the round
  // shares the same sequence (and deadline): a subscriber that
  // finishes storing late can never look newer than a round that
  // completed after its own.
  let nextRoundSeq = 0;
  // Negative cache: a client fetch that failed for a video is not
  // repeated inside its window (see recordFailures). Without it, a
  // refused or gone video costs a full upstream round on every
  // repeat request. LRU-ordered like the response cache: a hit
  // re-inserts its entry as newest, so eviction drops the coldest
  // failures first.
  const failures = new Map(); // client:id -> { error, until }
  // Earliest failure expiry, so the expired-entry sweep in
  // recordFailures runs only once something can actually have
  // expired, not as a full scan on every round. Deletions do not
  // raise it (the next sweep recomputes it), so it can only ever
  // trigger a sweep early, never skip one that was due.
  let nextFailureExpiry = Infinity;
  const noteFailureExpiry = (until) => {
    if (until < nextFailureExpiry) nextFailureExpiry = until;
  };
  // Sweep expired failure entries, but only once the earliest
  // expiry has passed; the sweep recomputes the watermark for
  // next time. Every path that inserts into the failure cache
  // runs this before evicting, so an expired entry never pushes
  // a live one out.
  const sweepExpiredFailures = (now) => {
    if (now < nextFailureExpiry) return;
    nextFailureExpiry = Infinity;
    for (const [key, entry] of failures) {
      if (now >= entry.until) failures.delete(key);
      else noteFailureExpiry(entry.until);
    }
  };
  // Per-video generation record, replaced whenever a background
  // session replacement deletes that video's failure entries.
  // app.js stores partial bodies against the token they were
  // built with; a replacement for that video — and only that
  // video — is how it learns the stored partial set may now be
  // completable and must be dropped. The token carries the record
  // object itself and currency is object identity, never a
  // compared value: a token whose record was evicted from the
  // capped map (or replaced by a bump) can never match again, so
  // an evicted generation cannot revive when the id is re-created.
  const failureDeletionGenerations = new Map(); // id -> record object
  const generationRecordFor = (id) => {
    let record = failureDeletionGenerations.get(id);
    if (record) {
      // Touch: a video whose partial body keeps being served
      // must not lose its record to a thousand colder videos.
      failureDeletionGenerations.delete(id);
      failureDeletionGenerations.set(id, record);
    }
    if (!record) {
      record = {};
      failureDeletionGenerations.set(id, record);
      while (failureDeletionGenerations.size > FAILURE_CACHE_MAX_ENTRIES) {
        failureDeletionGenerations.delete(failureDeletionGenerations.keys().next().value);
      }
    }
    return record;
  };
  const partialTokenFor = (id) => ({ id, record: generationRecordFor(id) });
  const bumpFailureDeletion = (id) => {
    failureDeletionGenerations.delete(id); // re-insert as the newest entry
    failureDeletionGenerations.set(id, {});
    while (failureDeletionGenerations.size > FAILURE_CACHE_MAX_ENTRIES) {
      failureDeletionGenerations.delete(failureDeletionGenerations.keys().next().value);
    }
  };
  // One player fetch for (video, client), cached. A non-OK
  // playability, and an OK playability with no usable format, both
  // become errors and are never cached. The session the fetch ran
  // on rides along on the error for layer 6. The result carries
  // when the fetch started, so the caller can compute how much of
  // the URLs' lifetime remains.
  //
  // bypassNegativeCache is set only by the session-refresh retry
  // (layer 3): the retry exists because the first attempt just
  // failed and was negative-cached, so reading that entry back
  // would spin the retry loop without a single upstream fetch.
  // An OK answer is only this video's answer when it does not name
  // a different video (a missing videoId is not a mismatch: the
  // field's absence must not fail every fetch) and does not state
  // an absurd number of formats. Both checks apply to fresh and
  // cached answers alike.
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
    { bypassNegativeCache = false, priority = false } = {}
  ) {
    throwIfAborted(signal);
    const key = `${clientName}:${id}`;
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
    if (!bypassNegativeCache) {
      const failed = failures.get(key);
      if (failed) {
        if (Date.now() < failed.until) {
          failures.delete(key); // re-insert as the newest entry
          failures.set(key, failed);
          const err = httpError(failed.error.code, failed.error.message, failed.error.headers);
          if (failed.error.upstreamStatusCode) err.upstreamStatusCode = failed.error.upstreamStatusCode;
          if (failed.error.retryAfterMs) err.retryAfterMs = failed.error.retryAfterMs;
          if (failed.error.sessionUsed) err.sessionUsed = failed.error.sessionUsed;
          if (failed.error.unknownPlayability) err.unknownPlayability = true;
          err.fromNegativeCache = true;
          throw err;
        }
        failures.delete(key); // expired: do not leave it behind
      }
    }
    // The session is resolved when the fetch job actually starts,
    // not when this round queued it: fetchPlayer receives a
    // resolver and calls it inside the concurrency limiter's job
    // (player.js). A round that waited in the queue therefore
    // runs on the session current at its start — never on one
    // another round had replaced, or that was flagged, while it
    // waited, which would fail every queued round on the same
    // stale session at once. The round's session is still
    // memoized (ensureSession), so both primaries share the one
    // resolution, taken at the first job's start. A job dropped
    // from the queue never resolves a session at all.
    let sess = null;
    let sessionError = null;
    let fetchedAt = null;
    const resolveSession = async () => {
      // The URLs are minted upstream during this fetch, so their
      // lifetime starts no later than the fetch itself; ageing
      // the cache entry from the job start keeps every TTL
      // derived from it inside the URLs' actual lifetime.
      if (fetchedAt === null) fetchedAt = Date.now();
      try {
        sess = await raceAbort(ensureSession(), signal);
      } catch (e) {
        sessionError = e;
        throw e;
      }
      return sess;
    };
    let data;
    try {
      // The priority marker rides as a trailing argument for the
      // concurrency limiter (limit.js): fallbacks and retries that
      // finish a round already in progress queue ahead of new
      // rounds' primaries, inside the same concurrency cap.
      data = await fetchPlayer(id, CLIENTS[clientName], resolveSession, signal, { priority });
    } catch (e) {
      if (sessionError !== null && e === sessionError) {
        // Session resolution failed before any player fetch: not
        // an upstream answer, never negative-cached.
        if (e && typeof e === 'object' && !isAbortError(e)) e.fromSession = true;
      } else if (e && typeof e === 'object' && sess) {
        e.sessionUsed = sess;
      }
      throw e;
    }
    if (fetchedAt === null) fetchedAt = Date.now();
    const { status, reason } = data.playabilityStatus ?? {};
    if (status !== 'OK') {
      const detail =
        typeof reason === 'string' && reason ? truncateUtf16(reason, 512) : null;
      // Known unplayable statuses are a 404 (the video); an
      // unknown status is a refusal-like failure (502), never a
      // gone-video verdict (see KNOWN_UNPLAYABLE_STATUSES).
      const unknown = status !== 'LOGIN_REQUIRED' && !KNOWN_UNPLAYABLE_STATUSES.has(status);
      const err = httpError(
        status === 'LOGIN_REQUIRED' ? 403 : unknown ? 502 : 404,
        detail || `playability: ${typeof status === 'string' && status ? truncateUtf16(status, 64) : 'unknown'}`
      );
      if (unknown) err.unknownPlayability = true;
      err.sessionUsed = sess;
      throw err;
    }
    if (!isThisVideosAnswer(id, data)) {
      const err = httpError(
        502,
        adaptiveFormats(data).length > MAX_FORMATS_PER_SOURCE
          ? 'upstream returned too many formats'
          : 'upstream returned a different video'
      );
      err.sessionUsed = sess;
      throw err;
    }
    if (!hasUsableStreams(data)) {
      const err = httpError(502, 'upstream returned no usable streams');
      err.sessionUsed = sess;
      throw err;
    }
    // A stated URL lifetime under one second means the URLs are
    // already dead by the time they could be used: this source
    // failed, exactly like an empty answer. It is
    // negative-cached by the caller, never response-cached, and
    // can never make a set complete or reach the body cache.
    // (Other numeric fields keep a stated 0; only the expiry is
    // a failure this small.)
    const expiresInSeconds = expiresInSecondsOf(data);
    if (expiresInSeconds !== null && expiresInSeconds < MIN_EXPIRES_IN_SECONDS) {
      const err = httpError(502, 'upstream returned already-expired streams');
      err.sessionUsed = sess;
      throw err;
    }
    failures.delete(key); // success: the failure it replaces is gone
    // Keep only the fields shaping and validation read: the
    // cached copy (and this round's shaping) never retains the
    // rest of the player response (see trimPlayerResponse).
    // Trimming is a memory measure, never a failure mode: if it
    // somehow throws, the original answer is kept and shaping
    // judges it as before.
    try {
      data = trimPlayerResponse(data);
    } catch {
      // Keep the original data.
    }
    // Cap the entry's TTL at the URLs' stated lifetime: a source
    // whose URLs expire sooner than the configured cache TTL must
    // not be replayed past that expiry. cacheExpiresAt is when
    // this copy stops being replayable, for the body-cache
    // deadline computed by the caller.
    const cacheExpiresAt = cache.set(key, data, {
      at: fetchedAt,
      ...(expiresInSeconds !== null ? { ttlMs: expiresInSeconds * 1_000 } : {}),
    }).expiresAt;
    return { data, cached: false, fetchedAt, cacheExpiresAt };
  }

  // A refusal is either playability LOGIN_REQUIRED (mapped to 403 by
  // getPlayer) or an HTTP-level 403/429 from the player endpoint (a
  // 502 carrying upstreamStatusCode, attached in player.js). Both
  // mean "this egress was refused" and earn a session replacement +
  // retry when nothing answered, and arm the cooldown when they
  // dominate; the outward answer stays 502 when the refusal persists.
  const refused = (r) =>
    r?.status === 'rejected' &&
    (r.reason?.code === 403 ||
      r.reason?.upstreamStatusCode === 403 ||
      r.reason?.upstreamStatusCode === 429 ||
      // An unknown playability status may be a renamed bot wall:
      // it earns the same session replacement, retry and
      // cooldown treatment as a refusal, while its outward
      // answer stays 502.
      r.reason?.unknownPlayability === true);

  // Session identity is the generation when both sides carry one
  // (session.js): the same visitor id with fresh cookies is a
  // different, successfully replaced session. The PO binding below
  // stays the visitor id either way.
  const sameSession = (a, b) => {
    if (!a || !b) return false;
    if (typeof a.generation === 'number' && typeof b.generation === 'number') {
      return a.generation === b.generation;
    }
    return a.visitorId !== undefined && a.visitorId === b.visitorId;
  };

  // The current session (optionally refreshing from a refused one),
  // with a PO token attached when a provider is configured.
  async function currentSession(refreshFrom, forcePotRefresh = false) {
    const sess = refreshFrom ? await session.refresh(refreshFrom) : await session.get();
    if (!sess) return null;
    if (!pot) return sess;
    // A refresh that handed back the same session (replacement
    // failed or was throttled) must not spend a token mint or the
    // soft-deadline wait: the retry loop is about to give up on it.
    if (refreshFrom && sameSession(sess, refreshFrom)) return sess;
    // forcePotRefresh covers the retry after a session-less
    // refusal: going from no session to a session is a
    // replacement in effect, so the retry waits for a token the
    // same way a replaced session's retry does.
    const poToken =
      refreshFrom || forcePotRefresh
        ? await pot.refresh(sess.visitorId)
        : await pot.get(sess.visitorId);
    return { ...sess, poToken };
  }

  // Layer 6: replace each refused session in the background. The
  // per-slot throttle lives in session.js. Fire-and-forget — the
  // payload is answered without waiting, and no player fetch is
  // retried. When a replacement actually lands (a different
  // session comes back), the refused clients' negative-cache
  // entries for this video are deleted so the next request
  // re-fetches them (on whichever session the pool hands out,
  // not necessarily the replacement); a throttled or failed
  // replacement hands the same session back and deletes nothing.
  // Only the exact failure entries this round recorded are
  // deleted, never a newer failure another round wrote since.
  function refreshRefusedSessionsInBackground(id, namedResults) {
    const bySession = new Map(); // generation (or visitor id) -> { sess, entries }
    for (const [name, r] of namedResults) {
      if (!refused(r) || r.reason.fromNegativeCache) continue;
      // A refusal carrying an explicit Retry-After is not
      // background-replaced inside the window it named: the
      // replacement exists to delete the failure entry and let
      // the next request re-fetch, which is exactly what the
      // upstream asked to wait on. The failure entry itself is
      // held until the window lapses (see attempt/recordFailures).
      if (
        r.reason.retryAfterMs &&
        Date.now() < (r.reason.failedAt ?? 0) + r.reason.retryAfterMs
      ) {
        continue;
      }
      const sess = r.reason?.sessionUsed;
      if (!sess?.visitorId) continue;
      const groupKey =
        typeof sess.generation === 'number' ? `g:${sess.generation}` : `v:${sess.visitorId}`;
      let group = bySession.get(groupKey);
      if (!group) {
        group = { sess, entries: [] };
        bySession.set(groupKey, group);
      }
      group.entries.push({ key: `${name}:${id}`, error: r.reason });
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
                // Never delete an entry still inside its
                // Retry-After window, even when a shared session
                // replacement landed for another client's refusal.
                if (error.retryAfterMs && Date.now() < entry.until) continue;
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

  // In-flight coalescing: concurrent requests for the same uncached
  // video share one upstream fetch round instead of each firing
  // their own — fewer upstream requests (ipban surface) and no
  // duplicated latency. The entry is dropped as soon as the round
  // settles; the response cache takes over from there. Subscribers
  // are counted: one caller disconnecting rejects only its own
  // wait, and the shared round is aborted only when the last
  // subscriber is gone.
  const inflight = new Map(); // id -> { controller, subscribers, settled, started, promise }
  // Aborted rounds' tombstones (see the header): id -> { readyAt,
  // settled } where settled resolves when the aborted round has
  // finished unwinding. A new round waits for both. The map is
  // capped like the failure cache: a burst of disconnects across
  // many videos must not grow it without bound inside the grace
  // window, so past the cap the oldest tombstone is evicted (its
  // video simply loses the churn delay; a round already waiting
  // on it holds the object and still waits).
  const tombstones = new Map();
  const TOMBSTONE_GRACE_MS = 1_000;
  const TOMBSTONE_MAX_ENTRIES = 1_000;

  function getStreams(id, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortError());
    let entry = inflight.get(id);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, subscribers: 0, settled: false, started: false, promise: null };
      const tombstone = tombstones.get(id);
      const run = async () => {
        if (tombstone) {
          // Wait out the aborted round's unwinding plus the grace
          // from its disconnect, without starting any upstream
          // fetch. A disconnect during the wait abandons this
          // round before it starts; the tombstone itself stands.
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
        // Nobody is waiting any more: drop the entry so the next
        // request starts a fresh round, and abort this one. A
        // round that had started upstream leaves a tombstone; a
        // round still waiting out an earlier tombstone leaves that
        // tombstone standing instead of extending it.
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
          // Drop the tombstone once it can no longer delay anyone,
          // so aborted videos do not accumulate. If a round is in
          // flight for the video when the grace ends, cleanup is
          // rescheduled instead of abandoned: that round either
          // deletes the tombstone itself once its wait ends, or
          // disconnects during the wait and leaves the tombstone
          // standing — and in the second case only a later cleanup
          // pass ever removes it.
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
    // Lazy session resolution (see the header). ensureSession()
    // memoizes; adoptSession() swaps in a refreshed session after a
    // refusal so later fetches in this request use the fresh one.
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

    // X-Cache is HIT only when no upstream player fetch happened
    // for this request: every needed answer — including failed
    // ones — came from cache, or no fetch could start at all
    // (session resolution failed before any player fetch). Any
    // fresh upstream fetch makes it a MISS.
    let allCached = true;
    // The one way a failure entry enters the cache, from attempt()
    // the moment a fetch fails and from recordFailures() at round
    // end alike: re-inserted as the newest entry, expired entries
    // swept before the cap evicts anything live, and the cap
    // itself enforced here so neither caller carries its own
    // eviction branch. The sweep is judged at the real now, not
    // at the failure moment: a round-end re-insertion can carry a
    // window that has already lapsed (the round spent longer on
    // fallbacks than the window), and that expired entry — like
    // every other expired one — must be swept here instead of
    // pushing a live entry out at the cap. (A gone primary whose
    // window the alignment is about to extend is aligned before
    // it reaches this insert; see recordFailures.)
    const insertFailure = (name, error, until, failedAt) => {
      const key = `${name}:${id}`;
      failures.delete(key);
      failures.set(key, { error, until, failedAt });
      noteFailureExpiry(until);
      sweepExpiredFailures(Date.now());
      while (failures.size > FAILURE_CACHE_MAX_ENTRIES) {
        failures.delete(failures.keys().next().value); // oldest first
      }
    };
    const attempt = (name, options = {}) => {
      // Fallbacks and retries finish a round already in progress,
      // so they queue ahead of new rounds' primaries in the
      // concurrency limiter (same cap; see limit.js).
      const priority =
        name === 'ios' || name === 'producer' || options.bypassNegativeCache === true;
      return getPlayer(id, name, ensureSession, signal, { ...options, priority }).then(
        (r) => {
          if (!r.cached) allCached = false;
          return r;
        },
        (e) => {
          if (e && typeof e === 'object') e.failedAt = Date.now();
          if (!e.fromNegativeCache && !e.fromSession) allCached = false;
          // Record the failure the moment it completes, not only
          // at the end of the round: a disconnect (or a repeat
          // request racing the round's teardown) must not be able
          // to re-spend a fetch that already failed. The window is
          // measured from this failure moment; the round-end pass
          // below only re-derives it from the same moment (with
          // the longer gone-video window when that applies), never
          // from the round's end. A later success for the same
          // client deletes this entry (getPlayer), so it never
          // outlives the failure it records once the client
          // answers again.
          if (
            !e.fromNegativeCache &&
            !isAbortError(e) &&
            !e.fromSession &&
            (negativeCacheMs > 0 || e.retryAfterMs > 0)
          ) {
            // An explicit Retry-After holds this client/video's
            // failure entry until the window it named lapses:
            // the plain failure window must not let a repeat
            // request re-ask upstream inside it.
            const windowMs = Math.max(negativeCacheMs, e.retryAfterMs || 0);
            insertFailure(name, e, e.failedAt + windowMs, e.failedAt);
          }
          throw e;
        }
      );
    };

    let visionos = null;
    let vr = null;
    let ios = null;
    let producer = null;

    // Both primaries 404'd: the video is gone or unplayable, and
    // spending another fetch changes nothing. An OK-but-empty
    // answer is a 502, so it never counts toward this judgement.
    const videoGone = () =>
      visionos?.status === 'rejected' &&
      visionos.reason?.code === 404 &&
      vr?.status === 'rejected' &&
      vr.reason?.code === 404;

    // Record this round's final failures so repeat requests inside
    // the window spend no upstream fetch on them. A gone video gets
    // the longer window; everything else the shorter one.
    const recordFailures = () => {
      const now = Date.now();
      const names = [['visionos', visionos], ['ios', ios], ['vr', vr], ['producer', producer]];
      const planned = [];
      for (const [name, r] of names) {
        if (r?.status !== 'rejected' || r.reason.fromNegativeCache) continue;
        if (isAbortError(r.reason) || r.reason.fromSession) continue;
        // As in attempt(): a Retry-After window outranks the
        // plain failure window for this client/video.
        const ttl = Math.max(
          videoGone() ? goneCacheMs : negativeCacheMs,
          r.reason.retryAfterMs || 0
        );
        if (ttl > 0) {
          // From the failure moment, not from now: a round that
          // spent time on retries or fallbacks after this failure
          // must not push its window out. (The gone-video
          // alignment below is the one exception.)
          const failedAt =
            typeof r.reason.failedAt === 'number' ? r.reason.failedAt : now;
          planned.push({ name, error: r.reason, until: failedAt + ttl, failedAt });
        }
      }
      if (videoGone()) {
        // Align both primaries' entries to the later expiry: a
        // negative-cache hit that just proved the video gone
        // alongside a fresh 404 must not lapse first and spend a
        // lone re-fetch (then the other, alternately). Aligning to
        // the later of the two — never sliding both to now+gone on
        // a pure cache hit — keeps the pair expiring together
        // without extending the window under steady traffic. The
        // alignment is applied before anything is swept or
        // inserted: the hit side's window may already have lapsed
        // while the fresh side was still fetching, and sweeping
        // first would delete the very entry the alignment exists
        // to extend (likewise, a planned primary entry is aligned
        // before its insert, so the insert's expired-entry sweep
        // cannot drop it ahead of the extension).
        const primaryPlanned = planned.filter(
          (p) => p.name === 'visionos' || p.name === 'vr'
        );
        const primaryEntries = ['visionos', 'vr']
          .map((name) => failures.get(`${name}:${id}`))
          .filter(Boolean);
        const candidates = [
          ...primaryPlanned.map((p) => p.until),
          ...primaryEntries.map((e) => e.until),
        ];
        if (candidates.length) {
          const target = Math.max(...candidates);
          for (const p of primaryPlanned) p.until = target;
          for (const entry of primaryEntries) entry.until = target;
          // The hit side's entry may already be gone by now: the
          // fresh side's immediate failure recording sweeps
          // expired entries, and the hit window can lapse during
          // that fetch. Re-create the missing side at the aligned
          // expiry instead of leaving the pair split.
          for (const [name, r] of [['visionos', visionos], ['vr', vr]]) {
            if (
              r?.status === 'rejected' &&
              r.reason.fromNegativeCache &&
              !failures.has(`${name}:${id}`) &&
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
      for (const p of planned) insertFailure(p.name, p.error, p.until, p.failedAt);
      // Expired entries the inserts did not already sweep (a round
      // that planned no insert at all) do not linger either. The
      // aligned gone pair carries its extended expiry by now, so
      // this cannot undo the alignment.
      sweepExpiredFailures(Date.now());
    };

    // A disconnect mid-round must not discard the failures that
    // already completed: record them on the way out too, or a
    // client could re-spend the same upstream fetches by
    // disconnecting at the right moment, every time.
    try {
      let primaries = await Promise.allSettled(PRIMARY_CLIENTS.map((name) => attempt(name)));
      // Assign before the abort check: a disconnect that lands
      // after both primaries settled must still let recordFailures
      // see the pair (and apply the gone-video window) on the way
      // out, instead of the shorter per-failure window attempt()
      // already recorded.
      [visionos, vr] = primaries;
      throwIfAborted(signal);

      if (visionos.status === 'rejected' && vr.status === 'fulfilled') {
        // Layer 2: VR answered, so a payload exists either way. IOS
        // takes VISIONOS's place right away on the same session; no
        // session-refresh retry is spent completing the set.
        ios = await settled(attempt('ios'));
        throwIfAborted(signal);
      } else if (visionos.status === 'rejected' && vr.status === 'rejected' && !videoGone()) {
        // Both primaries refused: arm the cooldown provisionally so
        // rounds starting now do not each spend their own retry loop
        // against a refusing egress. This round is exempt; success
        // below clears the window. The provisional window stays
        // armed even if this round's final tally does not meet the
        // layer-5 arming condition.
        const freshRefusals = primaries.filter(
          (r) => refused(r) && !r.reason.fromNegativeCache
        );
        // A round that started before the last success is stale
        // evidence (see lastSuccessAt): it neither arms nor extends
        // the provisional window. The sequence check catches a
        // success that landed in the very millisecond this round
        // started, which the timestamps alone cannot order. An
        // upstream Retry-After extends the provisional window just
        // like the final one.
        if (
          freshRefusals.length === primaries.length &&
          roundStartedAt >= lastSuccessAt &&
          lastSuccessSeq === successSeqAtStart
        ) {
          const retryAfterUntil = Math.max(
            0,
            ...freshRefusals.map(
              (r) => (r.reason.failedAt ?? Date.now()) + (r.reason.retryAfterMs || 0)
            )
          );
          armCooldown(
            round,
            Math.max(Date.now() + refusalCooldownMs, retryAfterUntil),
            retryAfterUntil
          );
        }
        // Layer 3: nothing answered. Back off first, then replace the
        // session and retry only the refused primaries. Skipped
        // entirely while a refusal cooldown (layer 5) runs, unless
        // this round is one of the exempt rounds that armed it.
        for (const delay of retryDelaysMs) {
          if (cooldownBlocks(round)) break;
          // Only a fresh refusal earns a retry: a negative-cache
          // hit already had its round, and retrying it would spend
          // a session replacement (and the backoff) on every repeat
          // request without a single new upstream answer.
          const freshRefused = primaries.filter(
            (r) => refused(r) && !r.reason.fromNegativeCache
          );
          if (!freshRefused.length) break;
          // An explicit upstream Retry-After outranks the fixed
          // backoff: wait it out when it fits the backoff schedule,
          // otherwise do not retry inside the window it named.
          const retryAfterMs = Math.max(
            0,
            ...freshRefused.map((r) => r.reason.retryAfterMs || 0)
          );
          if (retryAfterMs > retryDelaysMs[retryDelaysMs.length - 1]) break;
          // A Retry-After window another round armed binds this
          // round's retry too, exempt or not: wait it out when it
          // fits the backoff schedule, otherwise do not retry
          // inside the window it named.
          const retryAfterRemainingMs = cooldownRetryAfterUntil - Date.now();
          if (retryAfterRemainingMs > retryDelaysMs[retryDelaysMs.length - 1]) break;
          await sleep(
            Math.max(delay, retryAfterMs, retryAfterRemainingMs) + Math.random() * 100,
            signal
          );
          if (Date.now() < cooldownRetryAfterUntil) break;
          // The cooldown is re-judged after the backoff, before the
          // session is replaced: a window another round armed while
          // this round slept stops a non-exempt round's retry here,
          // instead of only at the next iteration's head. An exempt
          // round (one that armed the window) continues as before.
          if (cooldownBlocks(round)) break;
          const fresh = await raceAbort(currentSession(sess, sess === null), signal);
          if (!fresh || sameSession(fresh, sess)) break; // nowhere better to go
          adoptSession(fresh);
          primaries = await Promise.all(
            primaries.map((r, i) =>
              refused(r) && !r.reason.fromNegativeCache
                ? settled(attempt(PRIMARY_CLIENTS[i], { bypassNegativeCache: true }))
                : r
            )
          );
          [visionos, vr] = primaries;
          throwIfAborted(signal);
          if (visionos.status === 'fulfilled' || vr.status === 'fulfilled') break;
        }
        if (visionos.status === 'rejected' && !videoGone()) {
          ios = await settled(attempt('ios'));
          throwIfAborted(signal);
        }
      }

      // Layer 4: the final fallback (see the header). Only when no
      // adaptive source answered at all — and never for a gone video,
      // where IOS_PRODUCER would 404 just the same.
      if (!videoGone() && [visionos, ios, vr].every((r) => r?.status !== 'fulfilled')) {
        producer = await settled(attempt('producer'));
        throwIfAborted(signal);
      }

      const results = [visionos, ios, vr, producer];

      recordFailures();

      const adaptiveResults = results.filter((r) => r?.status === 'fulfilled');
      if (adaptiveResults.length === 0) {
        const attempted = results.filter(Boolean);
        // Layer 5: the cooldown arms when refusals dominate the round
        // — every client refused, or all but one (e.g. VISIONOS 404
        // while VR, IOS and IOS_PRODUCER all refuse: the egress is
        // refusing even though one answer was not a refusal). A lone
        // refusal among other failures never arms it.
        // Only a round that started at or after the last success
        // counts as evidence (see lastSuccessAt); a tally from a
        // round that predates a success neither arms nor extends
        // the window. The sequence check catches a success that
        // landed in the very millisecond this round started,
        // which the timestamps alone cannot order.
        const fresh =
          roundStartedAt >= lastSuccessAt && lastSuccessSeq === successSeqAtStart
            ? attempted.filter((r) => !r.reason.fromNegativeCache)
            : [];
        if (fresh.length && fresh.filter(refused).length * 2 > fresh.length) {
          const retryAfterUntil = Math.max(
            0,
            ...fresh.map(
              (r) => (r.reason.failedAt ?? Date.now()) + (r.reason.retryAfterMs || 0)
            )
          );
          // Never shorten a cooldown already running (a long
          // Retry-After window outranks this round's plain 20s):
          // the window moves only when this round's end is later,
          // and extending it earns this round no exemption.
          armCooldown(
            round,
            Math.max(Date.now() + refusalCooldownMs, retryAfterUntil),
            retryAfterUntil
          );
        }
        // Surface a refusal first (LOGIN_REQUIRED's 403, then an
        // HTTP-level 403's 502), so a refused egress is not masked
        // by another client's 404; otherwise the first rejection in
        // client-priority order.
        const surfaced =
          attempted.find((r) => r.reason?.code === 403) ??
          attempted.find((r) => r.reason?.upstreamStatusCode === 403 || r.reason?.upstreamStatusCode === 429) ??
          attempted[0];
        surfaced.reason.cached = allCached;
        throw surfaced.reason;
      }

      // Layer 6: a usable payload exists and some source refused —
      // replace the refused session in the background. The
      // producer is not listed: it is fetched only when every
      // adaptive source failed, so beside a usable payload it was
      // either never fetched or is the source that answered —
      // never a refused one.
      if (results.some(refused)) {
        refreshRefusedSessionsInBackground(id, [
          ['visionos', visionos],
          ['ios', ios],
          ['vr', vr],
        ]);
      }
      // A fresh success clears the refusal cooldown, whichever
      // round produced it — exempt or not, and regardless of any
      // other exempt round still working inside the window: the
      // egress demonstrably answers again, so recovery does not
      // wait on the arming round's own outcome or on the order
      // exempt rounds finish in. Two bounds stand: a payload
      // served entirely from cache proves nothing and clears
      // nothing, a success fetched before the window was last
      // armed is stale evidence about it, and an explicit
      // Retry-After floor is never shortened by success.
      const freshResults = adaptiveResults.filter((r) => !r.value.cached);
      const freshSuccess = freshResults.length > 0;
      cooldownExempt.delete(round);
      if (freshSuccess) {
        const freshFetchedAt = Math.max(...freshResults.map((r) => r.value.fetchedAt));
        if (freshFetchedAt >= cooldownArmedAt) {
          const clearedTo = Math.min(cooldownUntil, cooldownRetryAfterUntil);
          if (clearedTo < cooldownUntil) {
            cooldownUntil = clearedTo;
            cooldownGeneration++;
          }
        }
      }
      // Only a success that actually reached upstream is evidence
      // the egress answers; a fully cached payload proves nothing.
      if (freshSuccess) {
        lastSuccessAt = Date.now();
        lastSuccessSeq++;
      }

      try {
        const payload = buildPayload(id, adaptiveResults.map((r) => r.value.data));
        const trackSource = visionos.status === 'fulfilled' ? visionos : ios;
        // Complete = the track-complete source and VR each answered
        // with both groups of their own. A video-only source merged
        // with an audio-only source fills both payload groups
        // without being the full set, and such a partial set must
        // never count as complete. Freshness does not matter: a
        // complete set assembled from cached sources is complete,
        // and bodyCacheUntil (below) keeps its body inside the
        // URLs' remaining lifetime.
        const complete =
          vr.status === 'fulfilled' &&
          hasVideoAndAudio(vr.value.data) &&
          trackSource?.status === 'fulfilled' &&
          hasVideoAndAudio(trackSource.value.data);
        // The absolute moment until which a body built from these
        // sources may be kept, fixed here — once per round, so
        // coalesced subscribers share it and time spent handing
        // the payload over or serializing it counts against the
        // window instead of extending it. The bound is the
        // earliest across the sources used, where a source's bound
        // is the sooner of its URLs' expiry (aged from its fetch
        // start; a source that stated no expiry contributes no URL
        // bound) and its source-cache expiry, and never past the
        // configured body-cache span from now. The cache bound is
        // what stops a body assembled from aged sources — above
        // all from a source that stated no expiry, whose URLs' age
        // is otherwise unbounded — from restarting the clock.
        const now = Date.now();
        let sourceBoundUntil = Infinity;
        for (const r of adaptiveResults) {
          const expiresInSeconds = expiresInSecondsOf(r.value.data);
          const urlBoundUntil =
            expiresInSeconds === null
              ? Infinity
              : r.value.fetchedAt + expiresInSeconds * 1_000;
          sourceBoundUntil = Math.min(sourceBoundUntil, urlBoundUntil, r.value.cacheExpiresAt);
        }
        // A partial set may be body-cached only for a short
        // window: until the failed sources would be re-asked
        // anyway (the earliest failure expiry among them). A
        // failed source with no failure entry (session failure,
        // negative cache disabled) cannot be bounded that way, so
        // the set is not body-cached at all. With no failed source
        // at all — every source answered, but a group is missing —
        // the window is the same short failure-cache span, never
        // the sources' full remaining lifetime: the set is
        // partial, and a later round may complete it.
        let partialBoundUntil = null;
        if (!complete) {
          // As in layer 6 above, the producer cannot be a failed
          // source beside a usable payload.
          const failedNames = [
            ['visionos', visionos],
            ['ios', ios],
            ['vr', vr],
          ]
            .filter(([, r]) => r?.status === 'rejected')
            .map(([name]) => name);
          if (failedNames.length === 0) {
            partialBoundUntil = negativeCacheMs > 0 ? now + negativeCacheMs : null;
          } else if (failedNames.every((name) => failures.has(`${name}:${id}`))) {
            // Capped at the plain failure span: a failure entry
            // held longer by a Retry-After window must not keep
            // a partial body standing for that whole window.
            partialBoundUntil = Math.min(
              ...failedNames.map((name) => failures.get(`${name}:${id}`).until),
              now + negativeCacheMs
            );
          }
        }
        const bodyCacheUntil =
          bodyCacheTtlMs > 0 && (complete || partialBoundUntil !== null)
            ? Math.min(
                sourceBoundUntil,
                now + bodyCacheTtlMs,
                complete ? Infinity : partialBoundUntil
              )
            : null;
        return {
          payload,
          cached: allCached,
          complete,
          bodyCacheUntil,
          roundSeq: ++nextRoundSeq,
          partialToken: complete ? null : partialTokenFor(id),
        };
      } catch (e) {
        e.cached = allCached;
        throw e;
      }
    } catch (e) {
      recordFailures();
      cooldownExempt.delete(round); // this round is done; the window itself stays
      if (e && typeof e === 'object' && e.cached === undefined && !isAbortError(e)) {
        e.cached = allCached;
      }
      throw e;
    }
  }

  return {
    getStreams,
    // Whether a partial body stored against this token is still
    // the set a fresh round would build: false once a background
    // session replacement has deleted a failure entry for that
    // video since. Deletions for other videos do not invalidate it.
    isPartialCacheCurrent: (token) => {
      if (
        token === null ||
        typeof token !== 'object' ||
        token.record === undefined ||
        failureDeletionGenerations.get(token.id) !== token.record
      ) {
        return false;
      }
      // Touch on hits as well as on partial rounds: a body that
      // keeps being served must not lose its record to colder
      // videos and force a needless re-round.
      failureDeletionGenerations.delete(token.id);
      failureDeletionGenerations.set(token.id, token.record);
      return true;
    },
  };
}

module.exports = { createStreamService };
