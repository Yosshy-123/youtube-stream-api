'use strict';
// Visitor sessions: a pool of homepage visitorData tokens.
//
// Contract: get() and refresh() never reject. get() resolves
// to a session or null (session-less); refresh() resolves to
// the replacement, the refused session, or null, per its rules
// below. Callers rely on this and attach no rejection handler.
//
// A flagged session is replaced by refresh(); slots carrying
// the same visitor id are replaced together. An empty slot
// hands back another slot's session at once, filling itself in
// the background; only when no slot holds a session does get()
// wait on a fill. Expired sessions keep being served while
// re-minting in the background, and stay in use if that keeps
// failing.
//
// Identity is a generation number, not the visitor id: a
// re-fetch minting the same id is still a successful
// replacement.
//
// The token is scanned from the homepage stream; a scan that
// finds it aborts the download instead of reading the rest.
// When no slot holds a session,
// fetchable empty slots fill in parallel and the first to land
// answers; concurrent get() calls join those same fills.

const https = require('node:https');
const { decodeResponse } = require('./decode');
const { drainErrorBody } = require('./drain');

// Only the plain spelling is read, no whitespace around the
// colon and no escapes: a token containing a backslash is
// unusable rather than decoded. The first pair decides; an
// unusable token is a failed fetch, not a reason to scan
// further.
const VISITOR_PAIR = '"VISITOR_DATA":"';
// Fixed user agent sent upstream as-is; changing it requires
// verifying the homepage still yields a usable token.
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Fetch total cap and per-slot failure cooldown; design choices.
const SESSION_FETCH_TIMEOUT_MS = 15_000;
const SESSION_FAILURE_COOLDOWN_MS = 30_000;
// Homepage bytes scanned for the token, raw and decoded
// alike capped here (design choice):
// no token inside this span is a failed fetch. decode.js
// delivers bytes up to the cap before erroring, so a token
// complete inside it is accepted even if its chunk crossed it.
const MAX_HOMEPAGE_SCAN_BYTES = 512 * 1_024;
// Replaced sessions refresh() remembers for racing retries.
// Design choice.
const MAX_REMEMBERED_REPLACEMENT_ENTRIES = 16;
// Background replacements are throttled per slot (refresh()):
// a refusing egress must not churn a homepage fetch per video.
// Design choice.
const BACKGROUND_REFRESH_THROTTLE_MS = 60_000;
// Socket inactivity bound, inside the total cap. Design choice.
const SESSION_SOCKET_INACTIVITY_TIMEOUT_MS = 10_000;

// The token goes into a header. Empty tokens and tokens
// containing a character Node cannot send in a header value
// (a C0 control other than tab, DEL, or a character above
// U+00FF) are dropped here; tab, spaces including leading
// and trailing spaces, printable ASCII, and U+0080-U+00FF
// are used as read. A backslash is dropped for the separate
// reason above: escapes are not decoded, so the literal text
// is not the stated token. The fetch then proceeds
// session-less (or on the standing session). There is no
// length cap of its own: a fetched token already lies inside
// the capped homepage scan above, so a separate limit would
// be an invented restriction that could only reject a token
// upstream actually issued.
const isUsableVisitorId = (v) =>
  typeof v === 'string' &&
  v !== '' &&
  !v.includes('\\') &&
  /^[\t -~\u0080-\u00ff]+$/.test(v);

function fetchSession(agent, maxHeaderSizeBytes) {
  return new Promise((resolve) => {
    let settled = false;
    // Held here so every exit path can clean up: an
    // undestroyed decoder would linger past settle.
    let decodedStages = null;
    const destroyDecodedStages = () => {
      for (const stage of decodedStages ?? []) stage.destroy();
      decodedStages = null;
    };
    // destroyDecoded marks exits that abandon the body. A body
    // read to its end is not destroyed: its socket returns to
    // the pool.
    const done = (visitorId, { destroyDecoded = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (destroyDecoded) destroyDecodedStages();
      resolve(isUsableVisitorId(visitorId) ? { visitorId } : null);
    };
    // Declared first: the timer must not reference a binding a
    // synchronous https.request throw left uninitialized.
    let req = null;
    // Aborted at the cap so a fetch abandoned while queued in
    // the agent starts no CONNECT when the queue reaches it.
    const connectController = new AbortController();
    const timer = setTimeout(() => {
      connectController.abort();
      req?.destroy();
      done(null, { destroyDecoded: true });
    }, SESSION_FETCH_TIMEOUT_MS);
    // Unref'd: the request socket holds the process; this only
    // bounds a wait something else keeps alive.
    timer.unref();

    try {
      req = https.request(
        {
          hostname: 'www.youtube.com',
          path: '/',
          method: 'GET',
          agent,
          timeout: SESSION_SOCKET_INACTIVITY_TIMEOUT_MS,
          maxHeaderSize: maxHeaderSizeBytes,
          proxyConnectSignal: connectController.signal,
          headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9', 'Accept-Encoding': 'gzip' },
        },
        (res) => {
          if (res.statusCode !== 200) {
            drainErrorBody(res, req);
            done(null);
            return;
          }
          let decoded;
          try {
            const decodedResponse = decodeResponse(res, res.headers['content-encoding'], MAX_HOMEPAGE_SCAN_BYTES);
            decoded = decodedResponse.stream;
            decodedStages = decodedResponse.stages;
          } catch {
            res.on('error', () => {});
            req.destroy();
            done(null);
            return;
          }
          let text = '';
          // Scan offsets, so re-scanning as chunks land is not
          // quadratic: pairSearchFrom resumes the pair search
          // (holding back a tail shorter than the pair, which a
          // split pair could still complete), and once the pair
          // is found quoteSearchFrom resumes the closing-quote
          // search inside the token. Scanned prefix before the
          // pair is dropped, so only the tail/token is retained.
          let pairSearchFrom = 0;
          let tokenStart = -1;
          let quoteSearchFrom = 0;
          // First plain pair's token (done() judges usability),
          // or null if it has not arrived whole.
          const scan = () => {
            if (tokenStart === -1) {
              const at = text.indexOf(VISITOR_PAIR, pairSearchFrom);
              if (at === -1) {
                pairSearchFrom = Math.max(
                  pairSearchFrom,
                  text.length - (VISITOR_PAIR.length - 1)
                );
                if (pairSearchFrom > 0) {
                  text = text.slice(pairSearchFrom);
                  pairSearchFrom = 0;
                }
                return null;
              }
              tokenStart = at + VISITOR_PAIR.length;
              quoteSearchFrom = tokenStart;
              if (at > 0) {
                text = text.slice(at);
                tokenStart -= at;
                quoteSearchFrom -= at;
              }
            }
            const end = text.indexOf('"', quoteSearchFrom);
            if (end === -1) {
              quoteSearchFrom = text.length;
              return null;
            }
            // Flat copy: a slice would retain the whole page.
            return JSON.parse(JSON.stringify(text.slice(tokenStart, end)));
          };
          // Scan every chunk as it lands: the offsets above
          // keep that from re-walking the page, and no batching
          // wait delays a token already arrived.
          decoded.on('data', (chunk) => {
            text += chunk.toString('utf8');
            const found = scan();
            if (found !== null) {
              req.destroy();
              done(found, { destroyDecoded: true });
            }
          });
          // Every chunk was scanned as it landed, so end and
          // error add nothing to scan. Destroy the request on
          // error rather than drain a body nobody reads.
          decoded.on('end', () => done(null));
          decoded.on('error', () => {
            req.destroy();
            done(null, { destroyDecoded: true });
          });
        }
      );
    } catch {
      done(null, { destroyDecoded: true });
      return;
    }
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(null, { destroyDecoded: true }));
    // A 101 is not a homepage: fail now, not at the cap.
    req.on('upgrade', (upgradeRes, socket) => {
      socket.destroy();
      done(null, { destroyDecoded: true });
    });
    req.end();
  });
}

// Identity is the generation (see header).
const sameSession = (a, b) => a != null && a.generation === b?.generation;

function createSessionProvider({ agent, poolSize, maxAgeMs, fetchImpl }) {
  // Slot ages staggered so the pool does not expire at once.
  const slots = Array.from({ length: poolSize }, (_, i) => ({
    value: null,
    bornAt: 0,
    inflight: null,
    failedUntilAt: 0,
    backgroundRefreshAt: 0,
    // Fill whose first background joiner stamped the throttle;
    // later joiners must not overwrite it (refresh()).
    backgroundJoin: null,
    maxAgeMs: maxAgeMs * (1 - i / (poolSize * 2)),
  }));
  let cursor = 0;
  let nextGeneration = 0;
  // Replaced generation -> replacement, least-recently-used
  // (Map insertion order; a lookup touches its entry). A late
  // refresh hands back that replacement, never another slot's
  // session (it may itself be refused). Entries are repointed
  // at the fresh session, so one lookup answers across
  // replacements.
  const replacements = new Map();

  const rememberReplacement = (previous, fresh) => {
    if (!previous || sameSession(previous, fresh)) return;
    for (const [generation, replacement] of replacements) {
      if (sameSession(replacement, previous)) replacements.set(generation, fresh);
    }
    replacements.delete(previous.generation);
    replacements.set(previous.generation, fresh);
    while (replacements.size > MAX_REMEMBERED_REPLACEMENT_ENTRIES) {
      replacements.delete(replacements.keys().next().value);
    }
  };

  const installReplacement = (slot, fresh, previous) => {
    slot.value = fresh;
    slot.bornAt = Date.now();
    slot.failedUntilAt = 0;
    rememberReplacement(previous, fresh);
  };
  // A slot that moved on meanwhile keeps what it holds.
  const installIntoMatching = (matching, previousValues, starter, fresh) => {
    matching.forEach((slot, i) => {
      if (slot === starter) return;
      if (!sameSession(slot.value, previousValues[i])) return;
      installReplacement(slot, fresh, previousValues[i]);
    });
  };

  // A landing changed over the starter's standing value.
  // Comparing against the refused session alone would mistake
  // another slot's copy (same id, different generation) for
  // success when the fetch failed.
  const isLanding = (fresh, starterPrevious) =>
    Boolean(fresh?.visitorId) && !sameSession(fresh, starterPrevious);
  const finishLanding = (matching, previousValues, starter, fresh, old) => {
    if (!isLanding(fresh, previousValues[matching.indexOf(starter)])) return old;
    installIntoMatching(matching, previousValues, starter, fresh);
    return fresh;
  };

  // Null when unknown or its replacement left the pool without
  // a successor: safer than guessing another slot.
  const replacementFor = (old) => {
    const fresh = replacements.get(old.generation);
    if (!fresh) return null;
    replacements.delete(old.generation);
    replacements.set(old.generation, fresh);
    return slots.some((s) => sameSession(s.value, fresh)) ? fresh : null;
  };

  const isFresh = (slot) => slot.value && Date.now() - slot.bornAt < slot.maxAgeMs;

  // One fetch per slot at a time. Inside the failure cooldown,
  // fill() hands back what the slot holds without fetching.
  function fill(slot) {
    if (slot.inflight) return slot.inflight;
    if (Date.now() < slot.failedUntilAt) return Promise.resolve(slot.value);
    const previous = slot.value;
    // The slot can be swapped mid-fill by another slot's
    // refresh. A landing fill must not overwrite that newer
    // session or arm cooldown against it.
    const slotSwapped = () =>
      previous ? !sameSession(slot.value, previous) : slot.value !== null;
    let tracked;
    tracked = Promise.resolve()
      .then(() => fetchImpl(agent))
      .then((v) => {
        if (slotSwapped()) return slot.value;
        if (v?.visitorId) {
          // Identity is the provider's to assign.
          const fresh = { visitorId: v.visitorId, generation: ++nextGeneration };
          installReplacement(slot, fresh, previous);
        } else {
          slot.failedUntilAt = Date.now() + SESSION_FAILURE_COOLDOWN_MS;
        }
        return slot.value;
      })
      .catch(() => {
        if (!slotSwapped()) {
          slot.failedUntilAt = Date.now() + SESSION_FAILURE_COOLDOWN_MS;
        }
        return slot.value;
      })
      .finally(() => {
        if (slot.inflight === tracked) slot.inflight = null;
      });
    slot.inflight = tracked;
    return slot.inflight;
  }

  // Round-robin. An empty slot's substitute is served even if
  // expired, without triggering its refresh; its own slot
  // refreshes it when picked. Only when no slot holds a session
  // does get() wait; failure there answers null.
  function get() {
    const slot = slots[cursor];
    cursor = (cursor + 1) % slots.length;
    if (isFresh(slot)) return Promise.resolve(slot.value);
    if (slot.value) {
      fill(slot);
      return Promise.resolve(slot.value);
    }
    const otherValue = () => slots.find((s) => s !== slot && s.value)?.value ?? null;
    const other = otherValue();
    if (other) {
      fill(slot);
      return Promise.resolve(other);
    }
    // Fill every fetchable empty slot in parallel: trying them
    // in turn would stack fetch caps on a path with nothing to
    // serve. First to land answers; the other fill still
    // installs. Session-less only when every candidate failed
    // or none could fetch.
    const candidates = [slot, ...slots.filter((s) => s !== slot && !s.value)].filter(
      (s) => Date.now() >= s.failedUntilAt
    );
    if (candidates.length === 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = 0;
      let answered = false;
      for (const candidate of candidates) {
        fill(candidate).then((v) => {
          settled++;
          if (answered) return;
          if (v) {
            answered = true;
            resolve(v);
          } else if (settled === candidates.length) {
            answered = true;
            resolve(otherValue());
          }
        });
      }
    });
  }

  // Replace the refused session. While its generation is in
  // the pool, every slot with the same visitor id is replaced
  // together, by one homepage fetch installed into each slot
  // still holding its refused copy. Throttled, cooling-down or
  // already-replaced cases fetch zero times.
  //
  // If it is no longer in the pool, the recorded replacement
  // answers, never an unrelated slot. A background replacement
  // whose target is gone does nothing: no throttle consumed, no
  // replacement reported.
  //
  // Background throttling is per slot, not per visitor id: a
  // successful replacement changes the id, so an id-keyed
  // throttle would churn a fetch per video. The refusal-retry
  // path is never throttled. A throttled background refresh
  // still joins an in-flight replacement.
  function refresh(old, { background = false } = {}) {
    if (!old) return Promise.resolve(null);
    const present = slots.some((s) => sameSession(s.value, old));
    const matching = present
      ? slots.filter((s) => s.value?.visitorId === old.visitorId)
      : [];
    if (matching.length === 0) {
      return background ? Promise.resolve(null) : Promise.resolve(replacementFor(old));
    }
    if (!background) {
      const previousValues = matching.map((slot) => slot.value);
      // Join an in-flight fill, else pick a slot outside its
      // failure cooldown: a cooling slot would hand its standing
      // value back, wasting the shared replacement.
      const starter =
        matching.find((slot) => slot.inflight) ??
        matching.find((slot) => Date.now() >= slot.failedUntilAt) ??
        matching[0];
      return fill(starter).then((fresh) =>
        finishLanding(matching, previousValues, starter, fresh, old)
      );
    }
    const now = Date.now();
    // Prefer joining an in-flight fill, else a slot outside its
    // throttle that can fetch. Every matching slot's throttle is
    // stamped now — including one already inside its window,
    // whose earlier stamp would lapse first — except a slot an
    // earlier joiner of this fill already stamped: that stamp
    // stands and that joiner alone owns its refund. Overwriting
    // it would make the refund restore the wrong moment and
    // lock the next replacement out over a fill neither caused.
    const joined = matching.find((slot) => slot.inflight);
    const joinedFill = joined ? joined.inflight : null;
    const eligible = matching.filter(
      (slot) => now - slot.backgroundRefreshAt >= BACKGROUND_REFRESH_THROTTLE_MS
    );
    const starter =
      joined ?? eligible.find((slot) => now >= slot.failedUntilAt) ?? eligible[0];
    // A cooling starter fetches nothing (fill() hands back).
    const coolingStarter = !joined && starter && now < starter.failedUntilAt;
    // Throttled: return the refused session itself, never a
    // matching slot's value — another generation of the same id
    // would read as a landed replacement to the caller.
    if (!starter) return Promise.resolve(old);
    const previousThrottles = matching.map((slot) => slot.backgroundRefreshAt);
    // Slots this refresh stamps (and so may refund).
    const stampOwners = matching.map(
      (slot) => !(joinedFill && slot.backgroundJoin === joinedFill)
    );
    matching.forEach((slot, i) => {
      if (!stampOwners[i]) return;
      slot.backgroundRefreshAt = now;
      // A stale marker must not outlive its stamp.
      slot.backgroundJoin = joinedFill;
    });
    const previousValues = matching.map((slot) => slot.value);
    const starterPrevious = previousValues[matching.indexOf(starter)];
    const landing = joined ? starter.inflight : fill(starter);
    return landing.then((fresh) => {
      // Clear only markers this refresh stamped; a later
      // joiner's marker against the same fill is not its own.
      if (joinedFill) {
        matching.forEach((slot, i) => {
          if (stampOwners[i] && slot.backgroundJoin === joinedFill) {
            slot.backgroundJoin = null;
          }
        });
      }
      if (!isLanding(fresh, starterPrevious)) {
        // Refund stamps when this refresh never actually fetched
        // (joined another's failed fill, or cooling starter), so
        // the next replacement is not locked out by a failure it
        // did not cause. A fill it started that failed keeps its
        // stamps. Refund only a stamp still exactly this moment:
        // a later refresh's stamp is not this one's to undo.
        if (joined || coolingStarter) {
          matching.forEach((slot, i) => {
            if (stampOwners[i] && slot.backgroundRefreshAt === now) {
              slot.backgroundRefreshAt = previousThrottles[i];
            }
          });
        }
        // As throttled above: the starter's standing value
        // could read as a landed replacement.
        return old;
      }
      return finishLanding(matching, previousValues, starter, fresh, old);
    });
  }

  return { get, refresh };
}

module.exports = { createSessionProvider, sameSession, fetchSession };
