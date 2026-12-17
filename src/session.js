'use strict';
// Visitor sessions: a small pool of homepage sessions, each = the
// homepage's visitorData token plus the cookies set alongside it
// (VISITOR_INFO1_LIVE and friends), kept as one unit so every
// player request presents the same session a browser would.
//
// Why a pool: if one session gets flagged, only the requests
// carrying it fail, and refresh() replaces just that one — unless
// both slots carry the same visitor id, in which case both are
// poisoned and both are replaced together. An empty slot hands
// back another slot's session instead of alternating between a
// session and none; only when no slot holds a session at all does
// a request go out session-less. Sessions carry a staggered max
// age; an expired one keeps being served while its replacement is
// fetched in the background, and stays in use indefinitely if
// re-fetching keeps failing.
//
// Session identity is a generation number stamped on each minted
// session, not the visitor id: a replacement homepage fetch can
// mint the same visitor id with fresh cookies, and that is still a
// successful replacement. (The PO token binding stays the visitor
// id; only identity comparisons use the generation.) A caller
// handing back a session without a generation is matched by
// visitor id, as a fallback.
//
// The token is scanned out of the homepage stream and the
// download is aborted as soon as it has been found, instead of
// reading the whole page (the cookies arrive with the response
// headers). One fetch gets a 15s total cap, and a slot whose
// fetch just failed is not retried for 30s.

const https = require('https');
const { decodeResponse } = require('./decode');
const { drainErrorBody } = require('./drain');

const VISITOR_KEY = '"VISITOR_DATA"';
// The token is a JSON string: capture it escape-aware (an escaped
// quote does not end it) and decode the escapes before judging or
// using it — a token spelled with \uXXXX or \/ sequences is the
// decoded value, not the raw spelling. The \s around the colon is
// JavaScript's whitespace class, broader than JSON whitespace (it
// also matches form feed, vertical tab and Unicode spaces): the
// homepage's spelling of the pair is not ours to dictate, and the
// keep-overlap scan below accepts the same class.
const VISITOR_RE = /"VISITOR_DATA"\s*:\s*"((?:\\.|[^"\\])+)"/g;
const decodeVisitorToken = (raw) => {
  try {
    const decoded = JSON.parse(`"${raw}"`);
    return typeof decoded === 'string' ? decoded : null;
  } catch {
    return null; // not a well-formed JSON string spelling
  }
};
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SESSION_FETCH_TIMEOUT_MS = 15_000;
const SESSION_FAILURE_COOLDOWN_MS = 30_000;
// A visitor token is a short credential (tens of characters in
// practice); anything longer than a few hundred is not one, and
// accepting it would only put an unbounded value into request
// headers.
const MAX_VISITOR_ID_LENGTH = 512;
// Cap on replaced-session mapping keys refresh() remembers (see
// the provider below). One replacement stores up to two keys
// (generation and visitor id), so this holds roughly eight recent
// replacements — all a racing retry can still be asking about.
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
    const done = (visitorId, cookie, { destroyDecoded = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (scanTimer !== null) clearTimeout(scanTimer);
      scanTimer = null;
      if (destroyDecoded) destroyDecodedStages();
      resolve(isUsableVisitorId(visitorId) ? { visitorId, cookie } : null);
    };
    // Declared before the timer and the request alike: the
    // timer must never reference a request binding that a
    // synchronous throw from https.request left uninitialized.
    let req = null;
    const timer = setTimeout(() => {
      req?.destroy();
      done(null, null, { destroyDecoded: true });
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
          // Duplicate cookie names collapse to one entry, the last
          // value winning, as a browser's cookie jar would keep them.
          const cookieByName = new Map();
          for (const raw of res.headers['set-cookie'] || []) {
            const pair = raw.split(';')[0].trim();
            if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[\x21-\x7e]*$/.test(pair)) continue;
            cookieByName.set(pair.slice(0, pair.indexOf('=')), pair);
          }
          const cookie = [...cookieByName.values()].join('; ') || null;
          // Decoding: decode.js, with a smaller stage cap. More
          // decoder stages than the cap is a failed fetch.
          let decoded;
          try {
            const decodedResponse = decodeResponse(res, res.headers['content-encoding'], 512_000);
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
          // Incremental scan: scanFrom is the earliest index a match
          // could still start at; everything before it is dropped, so
          // each chunk is searched once plus the small overlap a
          // boundary-spanning match could still need.
          let scanFrom = 0;
          // Inside an over-long token whose closing quote has not
          // arrived: everything up to that quote is discarded as
          // it comes, however it is fragmented, so an escaped
          // VISITOR_DATA spelled inside the token can never be
          // picked up by a chunk boundary cutting its backslash
          // off -- and nothing of the token is retained while
          // waiting for its end. overlongEscaped carries the
          // escape state across the discard boundary.
          let insideOverlongToken = false;
          let overlongEscaped = false;
          // The page can carry several VISITOR_DATA values; matches
          // are verified in order and the first usable one wins. An
          // unusable match (over-long, bad characters) is skipped,
          // not treated as the answer, and scanning continues after
          // it — including into later chunks.
          const scan = () => {
            if (insideOverlongToken) {
              for (let i = 0; i < text.length; i++) {
                const ch = text[i];
                if (overlongEscaped) {
                  overlongEscaped = false;
                } else if (ch === '\\') {
                  overlongEscaped = true;
                } else if (ch === '"') {
                  // The closing quote itself is kept, as after any
                  // unusable match: it can open a nested key.
                  insideOverlongToken = false;
                  text = text.slice(i);
                  scanFrom = 0;
                  break;
                }
              }
              if (insideOverlongToken) {
                text = '';
                scanFrom = 0;
                return null;
              }
            }
            for (;;) {
              VISITOR_RE.lastIndex = scanFrom;
              const m = VISITOR_RE.exec(text);
              if (m) {
                const decoded = decodeVisitorToken(m[1]);
                if (decoded !== null && isUsableVisitorId(decoded)) return decoded;
                // Skip to the closing quote itself, not past it:
                // that quote can be the opening quote of a nested
                // VISITOR_DATA spelled inside the unusable token
                // ("...":"bad "VISITOR_DATA":"good"), and consuming
                // it would lose the nested match — while a chunk
                // boundary landing there would keep it, making the
                // result depend on how the page was fragmented.
                scanFrom = m.index + m[0].length - 1;
                continue;
              }
              // No complete match in hand. The first key whose
              // string value has started but not ended governs
              // everything after it: that text is inside its token,
              // nested spellings included, however the page was
              // fragmented. Within the still-usable raw bound the
              // token is kept from its key; past it the token is
              // certainly over-long (raw spelling runs to six
              // characters per decoded character), so the scan
              // enters the discard state above instead of dropping
              // the token's head and later mistaking its insides
              // for a fresh key.
              const valueStartRe = /"VISITOR_DATA"\s*:\s*"/g;
              valueStartRe.lastIndex = scanFrom;
              const started = valueStartRe.exec(text);
              if (started) {
                const tokenRest = text.slice(started.index + started[0].length);
                // Only an unescaped quote terminates the token.
                const terminated = /(?:^|[^\\])(?:\\\\)*"/.test(tokenRest);
                if (!terminated) {
                  if (tokenRest.length > MAX_VISITOR_ID_LENGTH * 6) {
                    insideOverlongToken = true;
                    let trailing = 0;
                    while (
                      trailing < tokenRest.length &&
                      tokenRest[tokenRest.length - 1 - trailing] === '\\'
                    ) {
                      trailing++;
                    }
                    overlongEscaped = trailing % 2 === 1;
                    text = '';
                  } else {
                    text = text.slice(started.index);
                  }
                  scanFrom = 0;
                  return null;
                }
              }
              // Otherwise a future match can only start at the last
              // key occurrence whose value is still arriving, or
              // inside the last key-length-minus-one characters,
              // where a split key could still complete. Drop the rest.
              let keepFrom = Math.max(scanFrom, text.length - (VISITOR_KEY.length - 1));
              const lastKey = text.lastIndexOf(VISITOR_KEY);
              if (lastKey >= scanFrom) {
                // What follows the key may still be arriving: the
                // whitespace and colon before the value, or the
                // token itself. Either way the key is kept while
                // what has arrived could still complete into a
                // match whose token is short enough to be usable.
                const rest = text.slice(lastKey + VISITOR_KEY.length);
                const valueStart = /^\s*:\s*"/.exec(rest); // same \s class as VISITOR_RE
                if (!valueStart) {
                  if (/^\s*(?::\s*)?$/.test(rest)) {
                    keepFrom = Math.min(keepFrom, lastKey);
                  }
                } else {
                  const tokenRest = rest.slice(valueStart[0].length);
                  // Raw spelling runs to six characters per decoded
                  // character (\uXXXX), so the still-usable bound is
                  // on raw length at that ratio. Only an unescaped
                  // quote terminates the token.
                  const terminated = /(?:^|[^\\])(?:\\\\)*"/.test(tokenRest);
                  if (tokenRest.length <= MAX_VISITOR_ID_LENGTH * 6 && !terminated) {
                    keepFrom = Math.min(keepFrom, lastKey);
                  }
                }
              }
              text = text.slice(keepFrom);
              scanFrom = 0;
              return null;
            }
          };
          let unscanned = 0;
          const scanNow = () => {
            if (scanTimer !== null) clearTimeout(scanTimer);
            scanTimer = null;
            unscanned = 0;
            const found = scan();
            if (found) {
              req.destroy();
              done(found, cookie, { destroyDecoded: true });
            }
            return found;
          };
          decoded.on('data', (chunk) => {
            text += chunk.toString('utf8');
            // Scanning re-walks the kept overlap, so a body delivered
            // in tiny chunks would pay that walk per chunk. Defer
            // until a few KB have accumulated, but no longer than a
            // short idle gap: a page that stalls after a small flush
            // may already carry the token, and waiting for more
            // bytes would stall the fetch until its timeout.
            unscanned += chunk.length;
            scanned += chunk.length;
            if (scanned > 512_000) {
              if (!scanNow()) {
                req.destroy();
                done(null, null, { destroyDecoded: true });
              }
              return;
            }
            // Discarding an over-long token needs no accumulation:
            // scan each chunk as it arrives so none of it is held.
            if (insideOverlongToken) {
              scanNow();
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
            done(scan(), cookie);
          });
          // A corrupt body errors here while the socket may still be
          // open and streaming; destroy the request instead of
          // leaving it to drain a body nobody reads. Whatever
          // arrived before the error is scanned first: the token
          // sits near the top of the page, and a body that corrupts
          // after delivering it (a truncated gzip tail, say) has
          // still delivered the session — the cookies arrived with
          // the headers either way.
          decoded.on('error', () => {
            const found = settled ? null : scan();
            req.destroy();
            done(found, cookie, { destroyDecoded: true });
          });
        }
      );
    } catch {
      // A synchronous throw creating the request is a failed
      // fetch like any other, with the timer cleared by done().
      done(null, null, { destroyDecoded: true });
      return;
    }
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(null, null, { destroyDecoded: true }));
    // A 101 answer arrives as 'upgrade' (see player.js); it is not
    // a homepage, so fail now instead of sitting out the cap.
    req.on('upgrade', (upgradeRes, socket) => {
      socket.destroy();
      done(null, null, { destroyDecoded: true });
    });
    try {
      req.end();
    } catch {
      done(null, null, { destroyDecoded: true });
    }
  });
}

const generationOf = (sess) =>
  typeof sess?.generation === 'number' ? sess.generation : null;
// Same session? Generations decide when both sides carry one —
// the same visitor id with fresh cookies is a different session.
// The PO binding is the visitor id either way. Exported for
// service.js, which judges replacements by the same identity.
const sameSession = (a, b) => {
  if (!a || !b) return false;
  const ga = generationOf(a);
  const gb = generationOf(b);
  if (ga !== null && gb !== null) return ga === gb;
  return a.visitorId !== undefined && a.visitorId === b.visitorId;
};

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
  // Replaced session -> its replacement, keyed by generation and by
  // visitor id (the fallback for generation-less callers). A late
  // refresh hands back that replacement chain, never a different
  // slot's session: the other slot may itself be the refused one
  // in a concurrent round.
  const replacements = new Map();

  const rememberReplacement = (previous, fresh) => {
    if (!previous?.visitorId || !fresh?.visitorId) return;
    if (sameSession(previous, fresh)) return;
    const keys = [];
    if (generationOf(previous) !== null) keys.push(`g:${generationOf(previous)}`);
    keys.push(`v:${previous.visitorId}`);
    for (const key of keys) {
      replacements.delete(key);
      replacements.set(key, fresh);
    }
    while (replacements.size > REPLACEMENT_MEMORY) {
      replacements.delete(replacements.keys().next().value); // oldest first
    }
  };

  // Install a landed session into a slot, recording what it
  // replaced for the chain below.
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

  // Follow the replacement chain from a session that is no longer
  // in the pool to the session that currently stands in for it.
  // Null when the chain is unknown or its end has left the pool
  // without a recorded successor: the caller then has nowhere
  // better to go, which is safer than guessing another slot.
  const replacementFor = (old) => {
    const seen = new Set();
    let current = old;
    for (;;) {
      const key =
        generationOf(current) !== null
          ? `g:${generationOf(current)}`
          : `v:${current.visitorId}`;
      if (seen.has(key)) return null;
      seen.add(key);
      const fresh = replacements.get(key) ?? replacements.get(`v:${current.visitorId}`);
      if (!fresh) return null;
      if (slots.some((s) => sameSession(s.value, fresh))) return fresh;
      current = fresh;
    }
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
          // identity is the provider's to assign. The same visitor
          // id with new cookies is a new generation, and a
          // successful replacement.
          const fresh = { ...v, generation: ++nextGeneration };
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
    // No slot holds a session: try each empty slot that is not
    // cooling down, in turn, before answering session-less. The
    // picked slot cooling down — or its fill failing — must not
    // waste the other slot's chance to mint one; the extra
    // homepage fetch is spent only on this already-failing path.
    const candidates = [slot, ...slots.filter((s) => s !== slot && !s.value)].filter(
      (s) => Date.now() >= s.failedUntil
    );
    const attempt = (index) => {
      if (index >= candidates.length) return Promise.resolve(otherValue());
      return fill(candidates[index]).then((v) => v ?? attempt(index + 1));
    };
    return attempt(0);
  }

  // Replace the refused session (matched by generation, falling
  // back to visitor id). While that generation is still in the
  // pool, every slot carrying the same visitor id is replaced
  // together — two slots can carry it, and leaving one copy would
  // keep handing the refused session out. When a fetch actually
  // runs it is one homepage fetch for all matching slots,
  // foreground and background alike, and the fresh session (same
  // visitor id with fresh cookies counts; the changed generation
  // is the landing) is installed into every matching slot still
  // holding its refused copy. Throttled, cooling-down, or
  // already-replaced cases fetch zero times: the refused session
  // itself, or the recorded replacement, comes back instead.
  //
  // If the refused session is no longer in the pool, another
  // request already replaced it: the replacement chain answers,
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
    if (!old?.visitorId) return Promise.resolve(null);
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
