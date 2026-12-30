'use strict';
// Visitor sessions: a pool of homepage visitorData tokens.
//
// Contract: get() and refresh() never reject. get() resolves
// to a session or null (session-less); refresh() resolves to
// the replacement, the refused session, or null, per its rules
// below. Callers rely on this and attach no rejection handler.
//
// A flagged session is replaced by refresh(); every slot
// carrying the same visitor id when the replacement lands
// is replaced together, and a fill landing an id the
// replacement history records as replaced is diverted to
// the recorded replacement, with the exceptions stated
// at divertedReplacement below. An empty slot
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
// When no slot holds a session, empty slots fill in
// parallel and the first to land answers; concurrent
// get() calls join those same fills. A slot in its failure
// cooldown fetches nothing; fill() hands back what it
// holds, which is empty only when it holds nothing.

const https = require('node:https');
const { StringDecoder } = require('node:string_decoder');
const { decodeCapped } = require('./decode');
const { drainErrorBody } = require('./drain');
const { nowMs } = require('./clock');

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
// complete inside it is accepted even if its chunk crossed
// it -- unless corruption in that same chunk (garbage or a
// bad CRC after the gzip member holding it, or a cap
// crossing overlapping the corruption) loses the decoder
// output before the scan sees it (decode.js).
const MAX_HOMEPAGE_SCAN_BYTES = 512 * 1_024;
// Replaced sessions refresh() remembers for racing retries
// and for background rounds finalizing after the landing.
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
// U+00FF) are dropped here; printable ASCII, U+0080-U+00FF
// and interior tab/space are used as read. Leading or
// trailing tab/space is dropped too: header parsing trims
// that edge whitespace, so the value a receiver reads is
// not the stated token, and sending the trimmed remainder
// would state a token upstream never issued -- the same
// ground as the backslash drop above (escapes are not
// decoded, so the literal text is not the stated token).
// The fetch then proceeds session-less (or on the standing
// session). There is no length cap of its own: a fetched
// token already lies inside the capped homepage scan
// above, so a separate limit would be an invented
// restriction that could only reject a token upstream
// actually issued.
// v is a scanned token or null; the edge classes drop the
// empty token and an all-whitespace one with it.
const isUsableVisitorId = (v) =>
  v !== null &&
  !v.includes('\\') &&
  /^[!-~\u0080-\u00ff](?:[\t -~\u0080-\u00ff]*[!-~\u0080-\u00ff])?$/.test(v);

function fetchSession(agent, maxHeaderSizeBytes) {
  return new Promise((resolve) => {
    // Held here so every exit path can abandon the body: an
    // undestroyed decoder would linger past settle. Aborting
    // a decode that already ended cleanly does nothing, so
    // that socket returns to the pool.
    let abortDecode = null;
    const done = (visitorId) => {
      clearTimeout(timer);
      abortDecode?.();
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
      done(null);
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
          // Before the pair, only a tail shorter than the
          // pair is retained, which a split pair could still
          // complete; each chunk is searched once, with that
          // tail in front of it. Once the pair is found, token
          // chunks are held in an array and only the newly
          // landed chunk is searched for the closing quote
          // (a single character, so no boundary span is
          // needed): concatenating the token so far onto
          // every chunk and searching the result would flatten
          // the whole token per chunk, quadratic in its
          // length for small chunks. The parts are joined
          // once, when the token is complete.
          let tail = '';
          let tokenParts = null;
          // First plain pair's token (done() judges usability),
          // or null if it has not arrived whole.
          const scan = (piece) => {
            if (tokenParts === null) {
              const text = tail + piece;
              const at = text.indexOf(VISITOR_PAIR);
              if (at === -1) {
                tail = text.slice(-(VISITOR_PAIR.length - 1));
                return null;
              }
              tokenParts = [];
              piece = text.slice(at + VISITOR_PAIR.length);
            }
            const end = piece.indexOf('"');
            if (end === -1) {
              tokenParts.push(piece);
              return null;
            }
            tokenParts.push(piece.slice(0, end));
            // Flat copy: a lone part could be a slice
            // retaining the chunk it was cut from.
            return JSON.parse(JSON.stringify(tokenParts.join('')));
          };
          // Scan every chunk as it lands: the scan above
          // searches each chunk once, and no batching wait
          // delays a token already arrived. The decoder
          // holds a multi-byte character split across chunks
          // whole instead of corrupting it into a replacement
          // character.
          const decoder = new StringDecoder('utf8');
          const fail = () => {
            req.destroy();
            done(null);
          };
          try {
            const decoded = decodeCapped(
              res,
              res.headers['content-encoding'],
              MAX_HOMEPAGE_SCAN_BYTES,
              (chunk) => {
                const found = scan(decoder.write(chunk));
                if (found !== null) {
                  // Token in hand: stop the download instead
                  // of reading the rest of the page. done()
                  // aborts the decode; the promise rejection
                  // below then finds the fetch already settled.
                  req.destroy();
                  done(found);
                }
              }
            );
            abortDecode = decoded.abort;
            // Every chunk was scanned as it landed, so the end
            // and any error add nothing to scan. Destroy the
            // request on error rather than drain a body nobody
            // reads.
            decoded.promise.then(() => done(null), fail);
          } catch {
            fail();
          }
        }
      );
    } catch {
      done(null);
      return;
    }
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(null));
    // A 101 is not a homepage: fail now, not at the cap.
    req.on('upgrade', (upgradeRes, socket) => {
      socket.destroy();
      done(null);
    });
    req.end();
  });
}

// Identity is the generation (see header). A session this
// provider minted always carries a numeric generation; two
// objects without one are not thereby the same session.
const sameSession = (a, b) =>
  typeof a?.generation === 'number' && a.generation === b?.generation;

function createSessionProvider({ poolSize, maxAgeMs, fetchImpl }) {
  // Slot ages staggered so the pool does not expire at once.
  const slots = Array.from({ length: poolSize }, (_, i) => ({
    value: null,
    bornAt: 0,
    // The in-flight fill, { promise, previous, replacing }:
    // previous is the session it started from (null if
    // empty), and the landing installs only while the slot
    // holds it. replacing is set when a refresh attempt
    // starts or joins the fill: previous is then a refused
    // session being replaced, which the landing must not
    // divert back to (fill()).
    inflight: null,
    failedUntilAt: 0,
    // The throttle time: the moment the background-refresh
    // interval runs from for this slot. Stamping a slot
    // sets this time and the stamp token below together;
    // the two then end separately. The one tokenless
    // recording is a background landing's sweep of a slot
    // that came to hold the refused id after the attempt
    // began (installIntoRefusedIdSlots): the landing has
    // happened, so there is no ownership to refund. The
    // time stays until a later stamp replaces it or the
    // stamping refresh refunds it (refresh()).
    backgroundRefreshAt: 0,
    // The stamp token: the identity of the background
    // refresh that stamped the throttle time above, while
    // its ownership of this slot is still pending -- that
    // is, while this token stands. While it stands, no
    // later background refresh stamps this slot again,
    // and a refund of the throttle time is judged by this
    // identity, never by throttle times, which two
    // refreshes in one millisecond would share (refresh()).
    // Ownership ends in either of two ways, and in both
    // the token is cleared while the throttle time stays
    // unless it is refunded: installing a different
    // generation (installReplacement), after which that
    // throttle time is no longer refundable and a later
    // attempt matching the new session may stamp again;
    // or the stamping refresh itself completing -- a
    // landing, a joined fill completing with no different
    // generation standing in its slot (the one refund), or
    // a fill it started failing -- for every slot it still
    // owns then, after which a later attempt may stamp
    // again even though an unrefunded throttle time
    // remains.
    backgroundStamp: null,
    maxAgeMs: maxAgeMs * (1 - i / (poolSize * 2)),
  }));
  let cursor = 0;
  let nextGeneration = 0;
  // Replaced generation -> { visitorId, replacement },
  // least-recently-used (Map insertion order; a lookup or
  // a repoint touches its entry). visitorId is the replaced
  // session's id, so a fill landing that id finds its
  // record too (divertedReplacement below). A late refresh
  // hands back that replacement, never another slot's
  // session (it may itself be refused). Entries are
  // repointed at the fresh session, so one lookup answers
  // across replacements: every entry naming the previous
  // or the fresh id, on either side, is repointed, so the
  // records for one id never diverge onto different
  // replacements and no record keeps pointing at a
  // superseded generation of an id whose newer generation
  // (or its successor) is the standing lineage.
  const replacements = new Map();

  const rememberReplacement = (previous, fresh) => {
    // Only an empty slot has nothing to remember, and a
    // diverted landing that keeps the standing session
    // (fill()) records no replacement of it by itself.
    if (!previous || sameSession(previous, fresh)) return;
    const ids = [previous.visitorId, fresh.visitorId];
    for (const [generation, entry] of [...replacements]) {
      if (ids.includes(entry.visitorId) || ids.includes(entry.replacement.visitorId)) {
        entry.replacement = fresh;
        // A repoint is a use: without the touch, the entry
        // just rewritten could be the eviction victim of
        // this same call.
        replacements.delete(generation);
        replacements.set(generation, entry);
      }
    }
    replacements.delete(previous.generation);
    replacements.set(previous.generation, {
      visitorId: previous.visitorId,
      replacement: fresh,
    });
    if (replacements.size > MAX_REMEMBERED_REPLACEMENT_ENTRIES) {
      replacements.delete(replacements.keys().next().value);
    }
  };

  // bornAt is the installed session's age origin in this
  // slot, stated by the caller: the landing moment for a
  // newly minted session, the standing slot's origin for a
  // diverted landing, the starter slot's origin for a
  // swept slot (below). A divert or a sweep therefore does
  // not renew the session's age, however often a replaced
  // id keeps landing. An install whose inherited age is
  // already expired in this slot arms the same failure
  // cooldown a failed fill arms, so get() does not spend a
  // homepage fetch on every pick until one can succeed;
  // within the slot's age there is no cooldown. Every slot
  // holding one generation shares its origin, since each
  // install of it copies the origin from a slot already
  // holding it.
  // An install that changes the slot to a different
  // generation ends any pending stamp token's ownership
  // of the slot: the token is cleared and the throttle
  // time itself stays, so the next background replacement
  // is still throttled from it, but that time can no
  // longer be refunded over the session that replaced
  // the stamped one -- the starter's own landing, a swept
  // slot, and a foreground install alike. (The other way
  // ownership ends is the stamping refresh completing;
  // see the slot fields and refresh().) Reinstalling the
  // standing generation (a divert that keeps it) changes
  // nothing and keeps the token pending.
  const installReplacement = (slot, fresh, previous, bornAt) => {
    if (!sameSession(slot.value, fresh)) slot.backgroundStamp = null;
    slot.value = fresh;
    slot.bornAt = bornAt;
    const now = nowMs();
    slot.failedUntilAt =
      now - bornAt >= slot.maxAgeMs ? now + SESSION_FAILURE_COOLDOWN_MS : 0;
    rememberReplacement(previous, fresh);
  };
  // Every slot holding the refused visitor id at landing
  // is replaced, whatever generation it holds and whether
  // or not it held that id when the attempt began: a slot
  // that was empty or held a different id then can have
  // landed a newer copy of the refused id meanwhile, and
  // leaving it standing would keep serving that id after
  // the landing deleted its failure records. A slot
  // holding a different id keeps what it holds. The
  // standing value is the remembered previous, so a late
  // refresh of that generation answers with fresh too. A
  // duplicate landing handler for the same fill finds
  // fresh already installed (its id can be the refused id
  // re-minted) and installs nothing again. At landing the
  // starter held fresh: its fill installed it, diverted
  // to it, or was discarded for the standing fresh. A
  // swept slot inherits the starter's current age origin,
  // so no renewal there unless the starter was replaced.
  // A background landing also records its attempt's
  // throttle time on every slot it sweeps, without a
  // stamp token: a swept slot that held a different id
  // (or nothing) when the attempt began was not stamped
  // then, and leaving its throttle time standing would
  // let the next background refresh start on it at once,
  // bypassing the throttle the starter is under. An
  // existing later throttle time is never moved back.
  // A foreground landing records nothing, as it stamps
  // no slot at its start either.
  const installIntoRefusedIdSlots = (
    starter, fresh, refusedVisitorId, backgroundRefreshAt = null
  ) => {
    for (const slot of slots) {
      if (slot === starter) continue;
      if (slot.value?.visitorId !== refusedVisitorId) continue;
      if (sameSession(slot.value, fresh)) continue;
      installReplacement(slot, fresh, slot.value, starter.bornAt);
      if (backgroundRefreshAt !== null) {
        slot.backgroundRefreshAt = Math.max(
          slot.backgroundRefreshAt, backgroundRefreshAt
        );
      }
    }
  };

  // A landing changed over the starter's standing value.
  // Comparing against the refused session alone would mistake
  // another slot's copy (same id, different generation) for
  // success when the fetch failed.
  const isLanding = (fresh, starterPrevious) =>
    fresh !== null && !sameSession(fresh, starterPrevious);
  const finishLanding = (
    starter, starterPrevious, fresh, old, backgroundRefreshAt = null
  ) => {
    if (!isLanding(fresh, starterPrevious)) return old;
    installIntoRefusedIdSlots(
      starter, fresh, old.visitorId, backgroundRefreshAt
    );
    return fresh;
  };

  // Null when unknown: safer than guessing another slot. A
  // recorded replacement is always in the pool:
  // installReplacement puts it in a slot before recording it,
  // and a session leaves the pool only by being replaced,
  // which repoints its entries at the successor.
  const replacementFor = (old) => {
    const entry = replacements.get(old.generation);
    if (!entry) return null;
    replacements.delete(old.generation);
    replacements.set(old.generation, entry);
    return entry.replacement;
  };

  // The recorded replacement a fill landing visitorId
  // installs instead of the landed session, or null to
  // install the landed session itself. While a record for
  // that id stands, every landing of it diverts to the
  // recorded replacement -- which is in the pool, per
  // replacementFor above -- even one fetched after the
  // replacement landed, not only a fill that raced it:
  // the id was already replaced once, and re-entering it
  // would serve it again after its failure records were
  // deleted. Once every record for the id is evicted,
  // there is no record to divert to and the landed
  // session installs as usual. Two landings are not
  // diverted. A replacement carrying the landed id
  // itself is that id's standing lineage (a re-mint
  // counted as the replacement), so a fresh generation
  // of it installs normally. And a replacement attempt
  // waiting on this fill is replacing previous: diverting
  // to a generation of previous itself, when the landed
  // id's record points back at that id, would hand the
  // refused session
  // back as a failed landing despite the fetch having
  // minted a usable session, so the landed session
  // installs and becomes the lineage instead. An
  // ordinary fill in that same shape keeps previous:
  // nothing refused it, and the landed id is the one
  // already replaced by it. A diverting lookup touches
  // its entry, as replacementFor does.
  const divertedReplacement = (visitorId, previous, replacing) => {
    for (const [generation, entry] of replacements) {
      if (entry.visitorId !== visitorId) continue;
      const replacement = entry.replacement;
      if (replacement.visitorId === visitorId) return null;
      if (replacing && replacement.visitorId === previous.visitorId) return null;
      replacements.delete(generation);
      replacements.set(generation, entry);
      return replacement;
    }
    return null;
  };

  const isFresh = (slot) => slot.value !== null && nowMs() - slot.bornAt < slot.maxAgeMs;

  const stillHolds = (slot, previous) =>
    previous ? sameSession(slot.value, previous) : slot.value === null;

  // One fetch per slot at a time: a standing inflight is
  // joined, and only its finally clears it, so that
  // clearing is unconditional. Inside the failure
  // cooldown, fill() hands back what the slot holds
  // without fetching.
  function fill(slot) {
    if (slot.inflight) return slot.inflight.promise;
    if (nowMs() < slot.failedUntilAt) return Promise.resolve(slot.value);
    const previous = slot.value;
    // The slot can be swapped mid-fill by another slot's
    // refresh. A landing fill must not overwrite that newer
    // session or arm cooldown against it.
    const tracked = Promise.resolve()
      .then(() => fetchImpl())
      .then((v) => {
        if (!stillHolds(slot, previous)) return slot.value;
        if (v?.visitorId) {
          const diverted = divertedReplacement(
            v.visitorId,
            previous,
            inflight.replacing
          );
          if (diverted) {
            // The diverted session is in the pool
            // (divertedReplacement above); the slot holding
            // it states its age origin, which this install
            // inherits instead of renewing it.
            const holder = slots.find((s) => sameSession(s.value, diverted));
            installReplacement(slot, diverted, previous, holder.bornAt);
          } else {
            const fresh = { visitorId: v.visitorId, generation: ++nextGeneration };
            installReplacement(slot, fresh, previous, nowMs());
          }
        } else {
          slot.failedUntilAt = nowMs() + SESSION_FAILURE_COOLDOWN_MS;
        }
        return slot.value;
      })
      .catch(() => {
        if (stillHolds(slot, previous)) {
          slot.failedUntilAt = nowMs() + SESSION_FAILURE_COOLDOWN_MS;
        }
        return slot.value;
      })
      .finally(() => {
        slot.inflight = null;
      });
    const inflight = { promise: tracked, previous, replacing: false };
    slot.inflight = inflight;
    return tracked;
  }

  // A fill whose slot was swapped to a newer session
  // mid-fill discards its landing (fill()), so joining it
  // cannot replace anything: only a fill whose slot still
  // holds the session it started from can be joined. The
  // get() paths need no such check: they either hand back
  // the standing session without waiting, or wait only
  // when every slot is empty, where a fill started from
  // empty and its slot is still empty.
  const canJoinFill = (slot) =>
    slot.inflight !== null && stillHolds(slot, slot.inflight.previous);

  // Round-robin. An empty slot's substitute is served even if
  // expired, without triggering its refresh; its own slot
  // refreshes it when picked. Only when no slot holds a session
  // does get() wait; failure there answers null.
  function get() {
    const slot = slots[cursor];
    cursor = (cursor + 1) % slots.length;
    if (isFresh(slot)) return Promise.resolve(slot.value);
    // Own (expired) session, else another slot's substitute:
    // the find runs only when this slot is empty.
    const serve = slot.value ?? slots.find((s) => s.value)?.value;
    if (serve) {
      fill(slot);
      return Promise.resolve(serve);
    }
    // No slot holds a session, so every slot is a candidate.
    // Fill them all in parallel: trying them in turn would
    // stack fetch caps on a path with nothing to serve. First
    // to land answers; the other fills still install.
    // Session-less only when every candidate settled empty;
    // fill() itself settles a cooling-down slot empty without
    // fetching, and joins an in-flight fill. An empty
    // candidate rejects here so the first session to land
    // answers; only when every candidate settled empty does
    // null answer. fill() itself never rejects (its catch
    // hands back what the slot holds), so that rejection is
    // only this empty signal.
    return Promise.any(slots.map((candidate) =>
      fill(candidate).then((v) => v ?? Promise.reject())))
      .catch(() => null);
  }

  // Replace the refused session. While its generation is in
  // the pool, every slot holding the same visitor id when a
  // different generation lands in the slot this attempt
  // started or joined is replaced together -- by that
  // homepage fetch, by a diverted landing installing a
  // recorded replacement there, or by another attempt while
  // it waits, whose standing generation then replaces this
  // fetch's own result -- including a slot that was empty
  // or held a different id when the attempt began and came
  // to hold the refused id meanwhile, at whatever
  // generation; a fetch completing with no such landing
  // replaces no slot by this attempt, and a slot holding a
  // different id at landing keeps what it holds. A slot's
  // throttle or cooldown bars
  // only starting a fetch on it, not joining a fill that
  // can still land or starting on another matching slot;
  // a session already replaced before the attempt begins
  // fetches zero times.
  //
  // If it is no longer in the pool when this attempt begins,
  // the recorded replacement answers, foreground and
  // background alike, never an unrelated slot: the
  // background caller then deletes its round's exact
  // failure entries just as if it had joined the landing,
  // so deletion does not depend on whether that earlier
  // landing beat the round's finalization. A landing while
  // an attempt waits into a slot other than the one it
  // started or joined does not answer that attempt, even
  // if it records a replacement for the refused session:
  // if the fill it started completes with no different
  // generation standing in its slot -- or, for a
  // background attempt, a joined fill does, or for a
  // foreground attempt no matching slot can then fetch
  // or be joined after a joined fill does (below) -- the
  // refused session is handed back, and only a later
  // attempt is answered from that record. In the
  // earlier-landing case no fetch is made and no slot is
  // stamped. A session evicted from the replacement
  // history answers null instead, and its round's
  // failure entries stand for their window: no
  // replacement can be stated for it.
  //
  // Background throttling is per slot, not per visitor id: a
  // successful replacement can change the id, so an id-keyed
  // throttle would churn a fetch per video. The refusal-retry
  // path is never throttled. A throttled background refresh
  // still joins an in-flight fill that can still land.
  function refresh(old, { background = false } = {}) {
    // The slots sharing the visitor id; an empty slot shares
    // no visitor id, not even an absent one.
    const matching = slots.filter(
      (slot) => slot.value && slot.value.visitorId === old.visitorId
    );
    if (!matching.some((slot) => sameSession(slot.value, old))) {
      return Promise.resolve(replacementFor(old));
    }
    // Join an in-flight fill that can still land in its
    // slot, else pick a slot with no fill in flight that
    // can fetch -- outside its failure cooldown, and for a
    // background attempt outside its throttle too: a slot
    // busy with a fill that will discard its landing can
    // neither be joined nor start a second fetch. With
    // neither, nothing would fetch: hand the refused
    // session itself back at once, never a matching slot's
    // value (another generation of the same id would read
    // as a landed replacement to the caller), and stamp no
    // slot: no throttle time moves and no stamp token is
    // left pending. The clock is read once for the whole
    // selection and the stamp below.
    const now = nowMs();
    const joined = matching.find(canJoinFill);
    const starter =
      joined ??
      matching.find(
        (slot) =>
          !slot.inflight &&
          (!background ||
            now - slot.backgroundRefreshAt >= BACKGROUND_REFRESH_THROTTLE_MS) &&
          now >= slot.failedUntilAt
      );
    if (!starter) return Promise.resolve(old);
    const starterPrevious = starter.value;
    // fill() hands back the joined fill's promise, or
    // starts the starter's fill.
    const landing = fill(starter);
    starter.inflight.replacing = true;
    if (!background) {
      // A foreground attempt spends at most one homepage
      // fetch it starts itself. A fill it started failing
      // ends the attempt: the failure is the
      // egress/homepage's, not the slot's, and a second
      // immediate fetch is the load the cooldowns bound.
      // A joined fill failing spends none of that fetch,
      // so the attempt then starts its one fetch on a
      // matching slot that can fetch, or joins another
      // fill that can still land when none can start --
      // free first, so concurrent attempts that joined
      // the same failed fill coalesce onto the first
      // one's retry fill instead of each starting its
      // own. Each joined failure leaves its slot in its
      // failure cooldown (fill()), so no slot is rejoined
      // or restarted inside that window, and the loop
      // ends at a landing, at the attempt's own started
      // fill, or when no matching slot can fetch or be
      // joined -- handing the refused session back then,
      // never a replacement recorded meanwhile, as the
      // header states. A background attempt does not
      // retry this way: its joined failure refunds the
      // throttle below, so the next background attempt
      // can start at once.
      return (async () => {
        let slot = starter;
        let previous = starterPrevious;
        let wait = landing;
        let wasJoined = joined !== undefined;
        for (;;) {
          const fresh = await wait;
          if (isLanding(fresh, previous) || !wasJoined) {
            return finishLanding(slot, previous, fresh, old);
          }
          const retryMatching = slots.filter(
            (candidate) =>
              candidate.value && candidate.value.visitorId === old.visitorId
          );
          const retryNow = nowMs();
          const free = retryMatching.find(
            (candidate) =>
              !candidate.inflight && retryNow >= candidate.failedUntilAt
          );
          const next = free ?? retryMatching.find(canJoinFill);
          if (!next) return old;
          slot = next;
          previous = next.value;
          wasJoined = free === undefined;
          wait = fill(next);
          next.inflight.replacing = true;
        }
      })();
    }
    // Every matching slot with no stamp token still
    // pending is stamped now -- its throttle time set to
    // now and this refresh's token left pending on it --
    // including one already inside its throttle window,
    // whose earlier throttle time would lapse first; that
    // is how an attempt joining a fill can stamp again
    // once an earlier attempt has completed and cleared
    // its token, even inside the earlier time's window. A
    // slot whose token is still pending is not stamped
    // again, whatever fill this attempt joins or starts:
    // the earlier token keeps its ownership and the
    // earlier throttle time its moment, so the refresh
    // that stamped it alone may refund that time, back to
    // the throttle time before it. Overwriting either
    // would lose that refund and lock the next
    // replacement out over a fill neither refresh caused,
    // just because a later refresh joined a different
    // fill. The cost: if this attempt's fill lands a
    // replacement while the earlier fill fails, the
    // throttle still runs from the earlier throttle time,
    // not from this landing. A slot that comes to hold
    // the same id after this attempt begins is not in
    // this stamp set; at landing the sweep records this
    // attempt's throttle time on it without a token
    // (installIntoRefusedIdSlots), so it cannot bypass
    // the throttle either. A slot an ordinary fill later
    // brings to the replacement id is not swept and
    // records nothing.
    // This refresh's stamp token: ownership is this
    // identity, not the throttle time it sets.
    const stamp = {};
    const stamped = [];
    for (const slot of matching) {
      if (slot.backgroundStamp) continue;
      stamped.push({ slot, previous: slot.backgroundRefreshAt });
      slot.backgroundRefreshAt = now;
      slot.backgroundStamp = stamp;
    }
    return landing.then((fresh) => {
      const landed = isLanding(fresh, starterPrevious);
      // This refresh completing ends its stamp token's
      // ownership of every slot it still owns, however it
      // completes: the token is cleared below on a
      // landing, on a joined fill failing, and on a fill
      // it started failing alike, so a later attempt may
      // stamp those slots again. The throttle time is
      // refunded only when it joined the fill and that
      // fill completes with no different generation
      // standing in its slot -- a joined fill failing
      // while another attempt landed a different
      // generation there is not refunded. This refresh
      // never actually fetched, so the next
      // replacement is not locked out by a failure it did
      // not cause; on a landing, and when a fill it
      // started failed, the throttle time stands and only
      // the token goes. A slot this refresh no longer owns
      // is left alone: a token stamped since is not this
      // one's to clear or refund, even one stamped in the
      // same millisecond, and a slot replaced since it was
      // stamped has already lost the token
      // (installReplacement), so its throttle time stands
      // over the session now in it.
      for (const { slot, previous } of stamped) {
        if (slot.backgroundStamp !== stamp) continue;
        if (!landed && joined) {
          slot.backgroundRefreshAt = previous;
        }
        slot.backgroundStamp = null;
      }
      return finishLanding(starter, starterPrevious, fresh, old, now);
    });
  }

  return { get, refresh };
}

module.exports = { createSessionProvider, sameSession, fetchSession };
