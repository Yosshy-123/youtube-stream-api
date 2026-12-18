'use strict';
// Visitor sessions: a small pool of homepage sessions, each the
// homepage's visitorData token.
//
// Why a pool: if one session gets flagged, only the requests
// carrying it fail, and refresh() replaces just that one — unless
// several slots carry the same visitor id, in which case every
// copy is poisoned and all are replaced together. An empty slot
// hands back another slot's session at once, filling itself in
// the background, instead of alternating between a session and
// none. Only when no slot holds a session at all does get() wait
// on a fill (below), and a request goes out session-less only
// when no empty slot could fetch or every fill failed. Sessions
// carry a staggered max age; an expired one keeps being served
// while its replacement is fetched in the background, and stays
// in use indefinitely if re-fetching keeps failing.
//
// Session identity is a generation number stamped on each minted
// session, not the visitor id: a replacement homepage fetch can
// mint the same visitor id again, and that is still a successful
// replacement.
//
// The token is scanned out of the homepage stream and the
// download is aborted as soon as it has been found, instead of
// reading the whole page. One fetch gets a 15s total cap, and a
// slot whose fetch just failed is not retried for 30s. When no
// slot holds a session at all — the cold start included — the
// empty slots that can fetch fill in parallel and the first
// session to land answers, so that wait is one fetch cap, not
// one per slot; concurrent first get() calls join those same
// fills and are answered by that same first session.

const https = require('node:https');
const { decodeResponse } = require('./decode');
const { drainErrorBody } = require('./drain');

// Only the plain spelling the homepage carries is read:
// "VISITOR_DATA":"<token>", with no whitespace around the colon
// and no escapes in the token. The first such pair decides; a
// token that is not usable is a failed fetch, not a reason to
// keep scanning for another pair.
const VISITOR_PAIR = '"VISITOR_DATA":"';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SESSION_FETCH_TIMEOUT_MS = 15_000;
const SESSION_FAILURE_COOLDOWN_MS = 30_000;
// Homepage bytes scanned for the token, decoded: the token sits
// near the top of the page, and a page that has not yielded one
// inside this span is a failed fetch, not a download to finish.
// The boundary is chunk-shaped, not byte-exact: on the plain
// path the chunk that crosses the cap is scanned up to the
// decode input cap (this cap plus framing allowance), so a
// token inside that range is accepted past the cap;
// on the gzip path decode.js delivers only up to the cap
// before erroring, so a token past it is not complete there.
const MAX_HOMEPAGE_SCAN_BYTES = 512_000;
// A visitor token is a short credential (tens of characters in
// practice); anything longer than a few hundred is not one, and
// accepting it would only put an unbounded value into request
// headers.
const MAX_VISITOR_ID_LENGTH = 512;
// Cap on replaced sessions refresh() remembers (see the provider
// below): the recent replacements a racing retry can still be
// asking about.
const REPLACEMENT_MEMORY = 16;

const isUsableVisitorId = (v) =>
  typeof v === 'string' && v.length <= MAX_VISITOR_ID_LENGTH && /^[\x21-\x7e]+$/.test(v);

function fetchSession(agent) {
  return new Promise((resolve) => {
    let settled = false;
    // Held here, not inside the response callback, so every exit
    // path below can clean them up: a scan timer left armed after
    // the fetch settled would fire into a dead fetch, and decoder
    // stages left undestroyed would linger on a body nobody reads.
    let scanTimer = null;
    let decodedStages = null;
    const destroyDecodedStages = () => {
      for (const stage of decodedStages ?? []) {
        try {
          stage.destroy();
        } catch {
          // Already gone; settling is what matters here.
        }
      }
      decodedStages = null;
    };
    // destroyDecoded is set on every exit that abandons the body
    // (token found early, cap exceeded, decode error, timeout,
    // request error, upgrade). On the upgrade path no decoder
    // stages exist yet, so it destroys nothing; it is set so every
    // abandoning exit reads the same. A body read to its end is
    // not destroyed: its socket returns to the keep-alive pool.
    const done = (visitorId, { destroyDecoded = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (scanTimer !== null) clearTimeout(scanTimer);
      scanTimer = null;
      if (destroyDecoded) destroyDecodedStages();
      resolve(isUsableVisitorId(visitorId) ? { visitorId } : null);
    };
    // Declared before the timer and the request alike: the
    // timer must never reference a request binding that a
    // synchronous throw from https.request left uninitialized.
    let req = null;
    const timer = setTimeout(() => {
      req?.destroy();
      done(null, { destroyDecoded: true });
    }, SESSION_FETCH_TIMEOUT_MS);
    timer.unref();

    try {
      req = https.request(
        {
          hostname: 'www.youtube.com',
          path: '/',
          method: 'GET',
          agent,
          timeout: 10_000,
          maxHeaderSize: 16_384, // pinned default; see player.js
          headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9', 'Accept-Encoding': 'gzip' },
        },
        (res) => {
          if (res.statusCode !== 200) {
            drainErrorBody(res, req); // bounded background drain; see drain.js
            done(null);
            return;
          }
          // Decoding: decode.js (gzip only), with a smaller byte cap.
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
          let scanned = 0;
          // The accumulated text is scanned for the first plain
          // pair (see VISITOR_PAIR). Returns the token, false
          // when that pair is complete but its token is unusable
          // (over-long, bad characters, a backslash), or null
          // when the pair has not arrived whole yet.
          const scan = () => {
            const at = text.indexOf(VISITOR_PAIR);
            if (at === -1) return null;
            const start = at + VISITOR_PAIR.length;
            const end = text.indexOf('"', start);
            if (end === -1) return null;
            const token = text.slice(start, end);
            // The JSON round-trip makes the result a flat copy:
            // a slice would retain the whole accumulated page
            // text for the session's lifetime.
            return isUsableVisitorId(token) && !token.includes('\\')
              ? JSON.parse(JSON.stringify(token))
              : false;
          };
          let unscanned = 0;
          const scanNow = () => {
            if (scanTimer !== null) clearTimeout(scanTimer);
            scanTimer = null;
            unscanned = 0;
            const found = scan();
            if (found !== null) {
              req.destroy();
              done(found || null, { destroyDecoded: true });
            }
            return found;
          };
          decoded.on('data', (chunk) => {
            text += chunk.toString('utf8');
            // Scanning re-walks the accumulated text, so a body
            // delivered in tiny chunks would pay that walk per
            // chunk. Defer until a few KB have accumulated, but
            // no longer than a short idle gap: a page that stalls
            // after a small flush may already carry the token,
            // and waiting for more bytes would stall the fetch
            // until its timeout.
            unscanned += chunk.length;
            scanned += chunk.length;
            if (scanned > MAX_HOMEPAGE_SCAN_BYTES) {
              if (scanNow() === null) {
                req.destroy();
                done(null, { destroyDecoded: true });
              }
              return;
            }
            if (unscanned < 8192) {
              // Armed once per unscanned run, not reset per chunk:
              // a trickle below the size threshold still gets
              // scanned within the idle bound.
              if (scanTimer === null) {
                scanTimer = setTimeout(scanNow, 250);
                scanTimer.unref?.();
              }
              return;
            }
            scanNow();
          });
          decoded.on('end', () => {
            const found = scan();
            done(typeof found === 'string' ? found : null);
          });
          // A corrupt body errors here while the socket may still be
          // open and streaming; destroy the request instead of
          // leaving it to drain a body nobody reads. Whatever
          // arrived before the error is scanned first: the token
          // sits near the top of the page, and a body that corrupts
          // after delivering it (a truncated gzip tail, say) has
          // still delivered the session.
          decoded.on('error', () => {
            const found = settled ? null : scan();
            req.destroy();
            done(typeof found === 'string' ? found : null, { destroyDecoded: true });
          });
        }
      );
    } catch {
      // A synchronous throw creating the request is a failed
      // fetch like any other, with the timer cleared by done().
      done(null, { destroyDecoded: true });
      return;
    }
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(null, { destroyDecoded: true }));
    // A 101 answer arrives as 'upgrade' (see player.js); it is not
    // a homepage, so fail now instead of sitting out the cap.
    req.on('upgrade', (upgradeRes, socket) => {
      socket.destroy();
      done(null, { destroyDecoded: true });
    });
    try {
      req.end();
    } catch {
      done(null, { destroyDecoded: true });
    }
  });
}

// Same session? The generation decides — a re-fetched session
// is a different session even when it carries the same visitor
// id. Exported for service.js, which judges replacements by the
// same identity.
const sameSession = (a, b) =>
  a?.generation !== undefined && a.generation === b?.generation;

// fetchImpl is injectable for tests; production uses the real homepage fetch.
function createSessionProvider({ agent, poolSize, maxAgeMs, fetchImpl = fetchSession }) {
  // Slot ages are staggered so the pool does not expire all at once.
  const slots = Array.from({ length: poolSize }, (_, i) => ({
    value: null,
    bornAt: 0,
    inflight: null,
    failedUntil: 0,
    backgroundRefreshAt: 0,
    // The in-flight fill whose first background joiner stamped
    // backgroundRefreshAt, while that join is still landing:
    // later joiners of the same fill must not overwrite the
    // stamp (see refresh()).
    backgroundJoin: null,
    maxAgeMs: maxAgeMs * (1 - i / (poolSize * 2)),
  }));
  let cursor = 0;
  let nextGeneration = 0;
  // Replaced generation -> its replacement. A late refresh hands
  // back that replacement, never a different slot's session: the
  // other slot may itself be the refused one in a concurrent
  // round. Entries pointing at the session being replaced are
  // repointed at the fresh one, so one lookup answers however
  // many replacements intervened.
  const replacements = new Map();

  const rememberReplacement = (previous, fresh) => {
    if (!previous || sameSession(previous, fresh)) return;
    for (const [generation, replacement] of replacements) {
      if (sameSession(replacement, previous)) replacements.set(generation, fresh);
    }
    replacements.delete(previous.generation);
    replacements.set(previous.generation, fresh);
    while (replacements.size > REPLACEMENT_MEMORY) {
      replacements.delete(replacements.keys().next().value); // oldest first
    }
  };

  // Install a landed session into a slot, recording what it
  // replaced for the lookup below.
  const installReplacement = (slot, fresh, previous) => {
    slot.value = fresh;
    slot.bornAt = Date.now();
    slot.failedUntil = 0;
    rememberReplacement(previous, fresh);
  };
  // Install the one landed replacement into every other matching
  // slot still holding its refused copy; a slot that moved on
  // meanwhile keeps what it holds.
  const installIntoMatching = (matching, previousValues, starter, fresh) => {
    matching.forEach((slot, i) => {
      if (slot === starter) return;
      if (!sameSession(slot.value, previousValues[i])) return;
      installReplacement(slot, fresh, previousValues[i]);
    });
  };

  // The session that currently stands in for one no longer in
  // the pool. Null when it is unknown, or its replacement has
  // left the pool without a recorded successor: the caller then
  // has nowhere better to go, which is safer than guessing
  // another slot.
  const replacementFor = (old) => {
    const fresh = replacements.get(old.generation);
    return fresh && slots.some((s) => sameSession(s.value, fresh)) ? fresh : null;
  };

  const isFresh = (slot) => slot.value && Date.now() - slot.bornAt < slot.maxAgeMs;

  // One fetch per slot at a time, whoever asks. A failed fetch arms
  // the slot's cooldown: inside it, fill() hands back whatever the
  // slot already holds (an expired session, or null) without
  // touching the homepage.
  function fill(slot) {
    if (slot.inflight) return slot.inflight;
    if (Date.now() < slot.failedUntil) return Promise.resolve(slot.value);
    const previous = slot.value;
    let tracked;
    tracked = Promise.resolve()
      .then(() => fetchImpl(agent))
      .then((v) => {
        if (isUsableVisitorId(v?.visitorId)) {
          // Stamp the generation here, whatever the fetch returned:
          // identity is the provider's to assign, and the session
          // is the visitor id plus that generation. Re-fetching
          // the same visitor id is a new generation, and a
          // successful replacement.
          const fresh = { visitorId: v.visitorId, generation: ++nextGeneration };
          installReplacement(slot, fresh, previous);
        } else {
          slot.failedUntil = Date.now() + SESSION_FAILURE_COOLDOWN_MS;
        }
        return slot.value;
      })
      .catch(() => {
        slot.failedUntil = Date.now() + SESSION_FAILURE_COOLDOWN_MS;
        return slot.value;
      })
      .finally(() => {
        if (slot.inflight === tracked) slot.inflight = null;
      });
    slot.inflight = tracked;
    return slot.inflight;
  }

  // Next session in round-robin order. An expired session is served
  // while its replacement is fetched in the background, so expiry
  // never lands on the request path; if re-fetching keeps failing
  // it stays in use indefinitely. An empty slot hands back another
  // slot's session at once when one exists — even if that
  // substitute is itself expired, and without triggering its
  // refresh; its own slot refreshes it when picked — filling
  // itself in the background rather than stalling on its homepage
  // fetch or alternating session-less. Only when no slot holds a
  // session at all does get() wait for a fill; when that fails,
  // null is the answer and the fetch goes out session-less.
  function get() {
    const slot = slots[cursor++ % slots.length];
    if (isFresh(slot)) return Promise.resolve(slot.value);
    if (slot.value) {
      fill(slot);
      return Promise.resolve(slot.value);
    }
    const otherValue = () => slots.find((s) => s !== slot && s.value)?.value ?? null;
    const other = otherValue();
    if (other) {
      fill(slot); // background: the substitute answers now
      return Promise.resolve(other);
    }
    // No slot holds a session — the cold start, or every fill
    // so far failed: fill every empty slot that is not cooling
    // down, in parallel, before answering session-less. The
    // picked slot cooling down — or its fill failing or
    // hanging — must not waste the other slot's chance to mint
    // one, and trying them in turn would stack one fetch cap
    // on the next on a path that has no session to serve yet.
    // The first session to land answers; the other fill runs on
    // and installs into its slot either way. A concurrent get()
    // in the same state joins the same in-flight fills through
    // fill(), so simultaneous first calls are answered by that
    // same first session rather than one session each.
    // Session-less is the answer only when every candidate
    // failed (each such slot is then in its failure cooldown,
    // as fill() leaves it) or none could fetch at all.
    const candidates = [slot, ...slots.filter((s) => s !== slot && !s.value)].filter(
      (s) => Date.now() >= s.failedUntil
    );
    if (candidates.length === 0) return Promise.resolve(otherValue());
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

  // Replace the refused session (matched by generation). While
  // that generation is still in the pool, every slot carrying
  // the same visitor id is replaced
  // together — two slots can carry it, and leaving one copy would
  // keep handing the refused session out. When a fetch actually
  // runs it is one homepage fetch for all matching slots,
  // foreground and background alike, and the fresh session
  // (re-fetching the same visitor id counts; the changed
  // generation is the landing) is installed into every matching
  // slot still holding its refused copy. Throttled, cooling-down, or
  // already-replaced cases fetch zero times: the refused session
  // itself, or the recorded replacement, comes back instead.
  //
  // If the refused session is no longer in the pool, another
  // request already replaced it: the recorded replacement answers,
  // never an unrelated slot. A background replacement whose target
  // is already gone does nothing — no throttle consumed, no
  // replacement reported, no failure-cache entry deleted on its
  // behalf.
  //
  // Background replacements (partial refusal) are throttled per
  // slot, not per visitor id: a successful replacement changes the
  // session, so an id-keyed throttle would let a persistently
  // refusing egress churn a homepage fetch per video. The
  // refusal-retry path is never throttled. A throttled background
  // refresh still joins a replacement already in flight, so its
  // caller can act on the landing instead of being told "nothing
  // changed" while a change is under way.
  function refresh(old, { background = false } = {}) {
    if (!old) return Promise.resolve(null);
    // The refused generation must still be in the pool; if it is
    // gone, it was already replaced (even if the replacement
    // carries the same visitor id). While it is present, every
    // slot carrying that visitor id is replaced with it: the id
    // is what was refused, and a second copy in another slot would
    // keep handing it out.
    const present = slots.some((s) => sameSession(s.value, old));
    const matching = present
      ? slots.filter((s) => s.value?.visitorId === old.visitorId)
      : [];
    if (matching.length === 0) {
      return background ? Promise.resolve(null) : Promise.resolve(replacementFor(old));
    }
    if (!background) {
      const previousValues = matching.map((slot) => slot.value);
      // The one fetch runs on a slot that can actually fetch:
      // join a fill already in flight when there is one, else a
      // slot outside its failure cooldown — a cooling slot would
      // hand its standing value back without fetching, wasting
      // the shared replacement while another matching slot could
      // have run it.
      const starter =
        matching.find((slot) => slot.inflight) ??
        matching.find((slot) => Date.now() >= slot.failedUntil) ??
        matching[0];
      const starterPrevious = previousValues[matching.indexOf(starter)];
      return fill(starter).then((fresh) => {
        // A landing is a value that changed over the starter
        // slot's standing session. Comparing against the refused
        // session alone would mistake another slot's pre-existing
        // copy — same visitor id, different generation — for a
        // success when the fetch failed; the refused session
        // itself comes back instead.
        if (!fresh?.visitorId || sameSession(fresh, starterPrevious)) return old;
        // Install into every other matching slot, or the pool
        // keeps handing the refused session out from that slot.
        installIntoMatching(matching, previousValues, starter, fresh);
        return fresh;
      });
    }
    const now = Date.now();
    // One fetch for every matching slot: prefer joining a fill
    // already in flight, else a slot outside its throttle window
    // that can actually fetch — a slot inside its failure
    // cooldown would hand its standing value back without
    // fetching, wasting the shared replacement while another
    // matching slot could have run it. Every matching slot's
    // throttle is stamped with this moment — including a slot
    // already inside its window, whose earlier stamp would
    // otherwise lapse first and let the next background
    // replacement run inside the minute this shared one counts
    // for — so the shared replacement counts once per slot for
    // the minute, from the same moment. The one exception is a
    // slot an earlier joiner of this same in-flight fill already
    // stamped: that stamp stands, and the earlier joiner alone
    // owns its refund below. Overwriting it here would leave
    // the refund restoring the earlier joiner's stamp instead
    // of the throttle as it was before either join, locking the
    // next background replacement out for a minute over a fill
    // neither joiner caused.
    const joined = matching.find((slot) => slot.inflight);
    const joinedFill = joined ? joined.inflight : null;
    const eligible = matching.filter(
      (slot) => now - slot.backgroundRefreshAt >= 60_000
    );
    const starter =
      joined ?? eligible.find((slot) => now >= slot.failedUntil) ?? eligible[0];
    // No fetch will run when the only eligible starter is inside
    // its failure cooldown: fill() hands the standing value back
    // without touching the homepage.
    const coolingStarter = !joined && starter && now < starter.failedUntil;
    // Throttled: the refused session itself comes back, never a
    // matching slot's value. Another slot can hold a different
    // generation of the same visitor id, and handing that back
    // would read as a landed replacement to the caller (which
    // deletes failure-cache entries on that signal) when no
    // replacement ran at all.
    if (!starter) return Promise.resolve(old);
    const previousThrottles = matching.map((slot) => slot.backgroundRefreshAt);
    // Which slots this refresh stamps (and so may refund): all
    // of them, except a slot already stamped by an earlier
    // joiner of the fill being joined.
    const stampOwners = matching.map(
      (slot) => !(joinedFill && slot.backgroundJoin === joinedFill)
    );
    matching.forEach((slot, i) => {
      if (!stampOwners[i]) return;
      slot.backgroundRefreshAt = now;
      // The marker names the fill this stamp belongs to, or
      // none when this refresh starts (or cannot start) its
      // own: a stale marker from an earlier join must not
      // outlive the stamp it belonged to.
      slot.backgroundJoin = joinedFill;
    });
    const previousValues = matching.map((slot) => slot.value);
    const starterPrevious = previousValues[matching.indexOf(starter)];
    const landing = joined ? starter.inflight : fill(starter);
    return landing.then((fresh) => {
      // The join has landed, however it landed: the marker that
      // kept later joiners from overwriting the stamp has done
      // its work. Only the slots this refresh stamped are its
      // to clear — a later joiner may have stamped another slot
      // against the same fill, and its marker is not this one's.
      if (joinedFill) {
        matching.forEach((slot, i) => {
          if (stampOwners[i] && slot.backgroundJoin === joinedFill) {
            slot.backgroundJoin = null;
          }
        });
      }
      // A landing is a session the fill actually minted: a new
      // generation over the starter slot's standing value. A
      // failed (or cooling-down) fill hands that standing value
      // back, and it can be a different generation of the same
      // visitor id than the refused session — comparing against
      // the refused session alone would read it as a replacement
      // that landed when none did.
      if (!fresh?.visitorId || sameSession(fresh, starterPrevious)) {
        // No replacement landed. The throttle stamps are refunded
        // to what they were before this refresh when the
        // background replacement never actually fetched: it only
        // joined a fill somebody else started (an expiry refresh,
        // say) and that fill failed, or its starter was inside
        // the failure cooldown and no fetch ran at all. The next
        // background replacement is then not locked out for a
        // minute by a failure it did not cause. A fill this
        // refresh started that fetched and failed keeps its
        // stamps. The refund touches only a slot whose stamp is
        // still the exact moment this refresh set: a later
        // background refresh may have stamped the throttle again
        // meanwhile, and its stamp is not this one's to undo.
        if (joined || coolingStarter) {
          matching.forEach((slot, i) => {
            if (stampOwners[i] && slot.backgroundRefreshAt === now) {
              slot.backgroundRefreshAt = previousThrottles[i];
            }
          });
        }
        // The refused session itself, as in the throttled case
        // above: the starter slot's standing value can be a
        // different generation of the same visitor id, and
        // handing it back would read as a landed replacement.
        return old;
      }
      installIntoMatching(matching, previousValues, starter, fresh);
      return fresh;
    });
  }

  return { get, refresh };
}

module.exports = { createSessionProvider, sameSession };
