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
//      retry fires immediately on it. IOS then gets its attempt on
//      the freshest session.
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
//      burst of rounds does not each spend a retry loop; the
//      arming round itself is exempt and clears it on success.
//      While it runs, each request still tries every client at
//      most once — cached answers are served as usual, and a
//      recovered egress is picked up on the very next request —
//      but the session-refresh retry loop (layer 3) is skipped,
//      so a flagged egress is not hammered while it is refusing.
//      Negative-cache hits never arm or extend it.
//   6. A partial refusal — some source answered, another refused —
//      is answered immediately from what arrived, and the refused
//      session is replaced in the background (at most once a minute
//      per session) so the next request is likelier to get the full
//      set. The response never waits for the replacement, and no
//      player fetch is retried to complete a usable payload.
//
// A playability of OK with zero usable formats is a failed fetch,
// not an empty success: it counts toward the IOS / IOS_PRODUCER
// fallback decisions, is never response-cached, never makes a
// payload complete, and is not a 404 for the gone-video judgement
// (which stays "both primaries 404").
//
// Failed client fetches are negative-cached per video for a short
// window, so repeat requests for a refused or gone video spend no
// upstream fetch; recovery is picked up when the window lapses.
//
// The session is resolved lazily, on the first actual upstream fetch:
// a request served entirely from cache never touches the session
// provider — and, with a PO provider configured, never waits on a
// token's soft deadline for nothing. If every client still refuses,
// the caller gets the refusal (403); if only some do, the payload is
// built from the rest (the API spec documents that groups may be
// missing entries).
//
// Client disconnects arrive as an AbortSignal. Concurrent requests
// for the same video share one fetch round; each caller is a
// subscriber, and the shared round is aborted only when its last
// subscriber disconnects. The signal continues through the
// concurrency limiter (queued jobs are dropped before they run) to
// the player fetch itself.

const CLIENTS = require('./clients');
const { httpError, abortError, isAbortError } = require('./errors');
const { buildPayload, hasUsableStreams } = require('./streams');

// The primaries fetched in parallel for every cold request; IOS joins
// only as VISIONOS's replacement (layer 2).
const PRIMARY_CLIENTS = ['visionos', 'vr'];
const FAILURE_CACHE_MAX_ENTRIES = 1_000;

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

function createStreamService({ fetchPlayer, cache, session, pot, retryDelaysMs, refusalCooldownMs, negativeCacheMs, goneCacheMs }) {
  // Layer 5 state: the moment the current refusal cooldown ends
  // (0 = not cooling down). Armed by a refusal-dominated round,
  // below.
  let cooldownUntil = 0;
  let cooldownOwner = null; // round that armed it; its own retry loop is exempt
  // Negative cache: a client fetch that failed for a video is not
  // repeated inside its window (see recordFailures). Without it, a
  // refused or gone video costs a full upstream round on every
  // repeat request. LRU-ordered like the response cache: a hit
  // re-inserts its entry as newest, so eviction drops the coldest
  // failures first.
  const failures = new Map(); // client:id -> { error, until }
  // One player fetch for (video, client), cached. A non-OK
  // playability, and an OK playability with no usable format, both
  // become errors and are never cached. The session the fetch ran
  // on rides along on the error for layer 6.
  async function getPlayer(id, clientName, ensureSession, signal) {
    throwIfAborted(signal);
    const key = `${clientName}:${id}`;
    const hit = cache.get(key);
    if (hit) {
      if (hasUsableStreams(hit)) return { data: hit, cached: true };
      cache.delete(key); // an empty answer must never be served as a success
    }
    const failed = failures.get(key);
    if (failed) {
      if (Date.now() < failed.until) {
        failures.delete(key); // re-insert as the newest entry
        failures.set(key, failed);
        const err = httpError(failed.error.code, failed.error.message, failed.error.headers);
        if (failed.error.upstreamStatusCode) err.upstreamStatusCode = failed.error.upstreamStatusCode;
        if (failed.error.retryAfterMs) err.retryAfterMs = failed.error.retryAfterMs;
        if (failed.error.sessionUsed) err.sessionUsed = failed.error.sessionUsed;
        err.fromNegativeCache = true;
        throw err;
      }
      failures.delete(key); // expired: do not leave it behind
    }
    let sess;
    try {
      sess = await raceAbort(ensureSession(), signal);
    } catch (e) {
      if (e && typeof e === 'object' && !isAbortError(e)) e.fromSession = true;
      throw e;
    }
    throwIfAborted(signal);
    let data;
    try {
      data = await fetchPlayer(id, CLIENTS[clientName], sess, signal);
    } catch (e) {
      if (e && typeof e === 'object') e.sessionUsed = sess;
      throw e;
    }
    const { status, reason } = data.playabilityStatus ?? {};
    if (status !== 'OK') {
      const err = httpError(status === 'LOGIN_REQUIRED' ? 403 : 404, reason || `playability: ${status || 'unknown'}`);
      err.sessionUsed = sess;
      throw err;
    }
    if (!hasUsableStreams(data)) {
      const err = httpError(502, 'upstream returned no usable streams');
      err.sessionUsed = sess;
      throw err;
    }
    cache.set(key, data);
    return { data, cached: false };
  }

  // A refusal is either playability LOGIN_REQUIRED (mapped to 403 by
  // getPlayer) or an HTTP-level 403/429 from the player endpoint (a
  // 502 carrying upstreamStatusCode, attached in player.js). Both
  // mean "this egress was refused" and earn a session replacement +
  // retry when nothing answered, and arm the cooldown when they
  // dominate; the outward answer stays 502 when the refusal persists.
  const refused = (r) =>
    r?.status === 'rejected' &&
    (r.reason?.code === 403 || r.reason?.upstreamStatusCode === 403 || r.reason?.upstreamStatusCode === 429);

  // The current session (optionally refreshing from a refused one),
  // with a PO token attached when a provider is configured.
  async function currentSession(refreshFrom) {
    const sess = refreshFrom ? await session.refresh(refreshFrom) : await session.get();
    if (!sess) return null;
    if (!pot) return sess;
    // A refresh that handed back the same session (replacement
    // failed or was throttled) must not spend a token mint or the
    // soft-deadline wait: the retry loop is about to give up on it.
    if (refreshFrom && sess.visitorId === refreshFrom.visitorId) return sess;
    const poToken = refreshFrom ? await pot.refresh(sess.visitorId) : await pot.get(sess.visitorId);
    return { ...sess, poToken };
  }

  // Layer 6: replace each refused session in the background. The
  // per-slot throttle lives in session.js. Fire-and-forget — the
  // payload is answered without waiting, and no player fetch is
  // retried.
  function refreshRefusedSessionsInBackground(results) {
    const seen = new Set();
    for (const r of results) {
      if (!refused(r) || r.reason.fromNegativeCache) continue;
      const sess = r.reason?.sessionUsed;
      if (!sess?.visitorId || seen.has(sess.visitorId)) continue;
      seen.add(sess.visitorId);
      try {
        const replacing = session.refresh(sess, { background: true });
        if (replacing?.catch) replacing.catch(() => {});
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
  const inflight = new Map(); // id -> { controller, subscribers, settled, promise }
  function getStreams(id, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortError());
    let entry = inflight.get(id);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, subscribers: 0, settled: false, promise: null };
      entry.promise = getStreamsOnce(id, controller.signal).finally(() => {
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
        // request starts a fresh round, and abort this one.
        if (inflight.get(id) === entry) inflight.delete(id);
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

    // X-Cache is HIT only when every fetch this request needed —
    // including failed ones — came from cache; any fresh upstream
    // fetch makes it a MISS.
    let allCached = true;
    const attempt = (name) =>
      getPlayer(id, name, ensureSession, signal).then(
        (r) => {
          if (!r.cached) allCached = false;
          return r;
        },
        (e) => {
          if (!e.fromNegativeCache) allCached = false;
          throw e;
        }
      );

    let primaries = await Promise.allSettled(PRIMARY_CLIENTS.map((name) => attempt(name)));
    throwIfAborted(signal);
    let [visionos, vr] = primaries;

    // Both primaries 404'd: the video is gone or unplayable, and
    // spending another fetch changes nothing. An OK-but-empty
    // answer is a 502, so it never counts toward this judgement.
    const videoGone = () =>
      visionos.status === 'rejected' &&
      visionos.reason?.code === 404 &&
      vr.status === 'rejected' &&
      vr.reason?.code === 404;

    let ios = null;
    if (visionos.status === 'rejected' && vr.status === 'fulfilled') {
      // Layer 2: VR answered, so a payload exists either way. IOS
      // takes VISIONOS's place right away on the same session; no
      // session-refresh retry is spent completing the set.
      ios = await settled(attempt('ios'));
      throwIfAborted(signal);
    } else if (visionos.status === 'rejected' && vr.status === 'rejected' && !videoGone()) {
      // Both primaries refused: arm the cooldown provisionally so
      // rounds starting now do not each spend their own retry loop
      // against a refusing egress. This round is exempt (it owns
      // the cooldown); success below clears it.
      const freshRefusals = primaries.filter(
        (r) => refused(r) && !r.reason.fromNegativeCache
      );
      if (freshRefusals.length === primaries.length && Date.now() >= cooldownUntil) {
        cooldownUntil = Date.now() + refusalCooldownMs;
        cooldownOwner = round;
      }
      // Layer 3: nothing answered. Back off first, then replace the
      // session and retry only the refused primaries. Skipped
      // entirely while a refusal cooldown (layer 5) runs.
      for (const delay of retryDelaysMs) {
        if (Date.now() < cooldownUntil && cooldownOwner !== round) break;
        // An explicit upstream Retry-After outranks the fixed
        // backoff: do not retry inside the window it named.
        if (primaries.some((r) => r.reason?.retryAfterMs > delay)) break;
        if (!primaries.some(refused)) break;
        await sleep(delay + Math.random() * 100, signal);
        const fresh = await raceAbort(currentSession(sess), signal);
        if (!fresh || fresh.visitorId === sess?.visitorId) break; // nowhere better to go
        adoptSession(fresh);
        primaries = await Promise.all(
          primaries.map((r, i) => (refused(r) ? settled(attempt(PRIMARY_CLIENTS[i])) : r))
        );
        throwIfAborted(signal);
        [visionos, vr] = primaries;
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
    let producer = null;
    if (!videoGone() && [visionos, ios, vr].every((r) => r?.status !== 'fulfilled')) {
      producer = await settled(attempt('producer'));
      throwIfAborted(signal);
    }

    const results = [visionos, ios, vr, producer];

    // Record this round's final failures so repeat requests inside
    // the window spend no upstream fetch on them. A gone video gets
    // the longer window; everything else the shorter one.
    const recordFailures = () => {
      const now = Date.now();
      for (const [key, entry] of failures) if (now >= entry.until) failures.delete(key);
      const names = [['visionos', visionos], ['ios', ios], ['vr', vr], ['producer', producer]];
      for (const [name, r] of names) {
        if (r?.status !== 'rejected' || r.reason.fromNegativeCache) continue;
        if (isAbortError(r.reason) || r.reason.fromSession) continue;
        const ttl = videoGone() ? goneCacheMs : negativeCacheMs;
        if (ttl > 0) {
          failures.delete(`${name}:${id}`); // re-insert as the newest entry
          failures.set(`${name}:${id}`, { error: r.reason, until: now + ttl });
        }
      }
      while (failures.size > FAILURE_CACHE_MAX_ENTRIES) {
        failures.delete(failures.keys().next().value); // oldest first
      }
    };
    recordFailures();

    const adaptiveResults = results.filter((r) => r?.status === 'fulfilled');
    if (adaptiveResults.length === 0) {
      const attempted = results.filter(Boolean);
      // Layer 5: the cooldown arms when refusals dominate the round
      // — every client refused, or all but one (e.g. VISIONOS 404
      // while VR, IOS and IOS_PRODUCER all refuse: the egress is
      // refusing even though one answer was not a refusal). A lone
      // refusal among other failures never arms it.
      const fresh = attempted.filter((r) => !r.reason.fromNegativeCache);
      if (fresh.length && fresh.filter(refused).length * 2 > fresh.length) {
        const retryAfterMs = Math.max(0, ...fresh.map((r) => r.reason.retryAfterMs || 0));
        cooldownUntil = Date.now() + Math.max(refusalCooldownMs, retryAfterMs);
        cooldownOwner = round;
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
    // replace the refused session in the background.
    if (results.some(refused)) refreshRefusedSessionsInBackground(results);
    if (cooldownOwner === round) {
      cooldownUntil = 0;
      cooldownOwner = null;
    }

    try {
      const payload = buildPayload(id, adaptiveResults.map((r) => r.value.data));
      const trackSource = visionos.status === 'fulfilled' ? visionos : ios;
      return {
        payload,
        cached: allCached,
        // Complete = a track-complete source and VR both answered
        // with fresh fetches and both groups are present; only
        // complete payloads may be body-cached by the HTTP layer,
        // so a body never outlives the URLs inside it.
        complete:
          vr.status === 'fulfilled' &&
          !vr.value.cached &&
          trackSource?.status === 'fulfilled' &&
          !trackSource.value.cached &&
          payload.streams.video.length > 0 &&
          payload.streams.audio.length > 0,
      };
    } catch (e) {
      e.cached = allCached;
      throw e;
    }
  }

  return { getStreams };
}

module.exports = { createStreamService };
