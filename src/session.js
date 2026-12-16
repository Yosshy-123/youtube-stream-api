'use strict';
// Visitor sessions: a small pool of homepage sessions, each = the
// homepage's visitorData token PLUS the cookies set alongside it
// (VISITOR_INFO1_LIVE and friends), kept as one unit so every player
// request presents the same session a browser would.
//
// Why a pool: if one session gets flagged, only the requests carrying
// it fail — the others keep working, and refresh() replaces just the
// flagged one. A slot that cannot be filled hands back another
// slot's session instead of alternating between a session and none;
// only when no slot holds a session at all does a request go out
// session-less. Sessions also carry a max age; a browser session
// does not live forever, and neither should ours.
//
// Session identity is a generation number stamped on each minted
// session, not the visitor id: a replacement homepage fetch can
// mint the same visitor id with fresh cookies, and that is still a
// successful replacement. (The PO token binding stays the visitor
// id; only identity comparisons use the generation.) A caller
// handing back a session without a generation is matched by
// visitor id, as a fallback.
//
// The homepage is ~1MB, but the token sits near the top: the download
// is aborted as soon as it has been scanned out of the stream (the
// cookies arrive with the response headers, so they are already in
// hand by then). One fetch gets a 15s total cap, headers and body
// together, and a slot whose fetch just failed is not retried for
// 30s — a homepage that is refusing or unreachable must not be
// re-asked by every request that lands on that slot.

const https = require('https');
const { decodeResponse } = require('./decode');
const { drainErrorBody } = require('./drain');

const VISITOR_PREFIX = '"VISITOR_DATA":"';
// The token is a JSON string: capture it escape-aware (an escaped
// quote does not end it) and decode the escapes before judging
// or using it — a token spelled with \uXXXX or \/ sequences is
// the decoded value, not the raw spelling.
const VISITOR_RE = /"VISITOR_DATA":"((?:\\.|[^"\\])+)"/g;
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
// How many replaced-session mappings refresh() remembers (see the
// provider below); a handful of recent replacements is all a racing
// retry can still be asking about.
const REPLACEMENT_MEMORY = 16;

const isUsableVisitorId = (v) =>
  typeof v === 'string' && v.length <= MAX_VISITOR_ID_LENGTH && /^[\x21-\x7e]+$/.test(v);

function fetchSession(agent) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (visitorId, cookie) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(isUsableVisitorId(visitorId) ? { visitorId, cookie } : null);
    };
    const timer = setTimeout(() => {
      req.destroy();
      done(null);
    }, SESSION_FETCH_TIMEOUT_MS);
    timer.unref();

    const req = https.request(
      {
        hostname: 'www.youtube.com',
        path: '/',
        method: 'GET',
        agent,
        timeout: 10_000,
        headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9', 'Accept-Encoding': 'gzip' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          // Drain the error body behind the failure, bounded
          // (drain.js), so a small fully-read body returns the
          // socket to the keep-alive pool instead of destroying
          // it; past the cap or grace the request is destroyed.
          drainErrorBody(res, req);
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
        // Same decoding as the player fetch (decode.js): gzip,
        // x-gzip and deflate, several codings in sequence, with
        // stage errors forwarded to the stream read below. More
        // decoder stages than the cap is a failed fetch.
        let decoded;
        try {
          decoded = decodeResponse(res, res.headers['content-encoding'], 512_000).stream;
        } catch {
          res.on('error', () => {});
          req.destroy();
          done(null);
          return;
        }
        let text = '';
        let scanned = 0;
        // Incremental scan state: scanFrom is the earliest index in
        // text a match could still start at. Everything before it
        // has been ruled out and is dropped, so each chunk is
        // searched once — the new bytes plus the small overlap a
        // match spanning the boundary could still need — however
        // finely the page arrives.
        let scanFrom = 0;
        // The page can carry several VISITOR_DATA values; matches
        // are verified in order and the first usable one wins. An
        // unusable match (over-long, bad characters) is skipped,
        // not treated as the answer, and scanning continues after
        // it — including into later chunks.
        const scan = () => {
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
            // No complete match in hand. A future match can only
            // start at the last prefix occurrence whose token is
            // still unterminated and still short enough to be
            // usable (an earlier prefix is already terminated by
            // that occurrence's quotes), or inside the last
            // prefix-length-minus-one characters, where a prefix
            // split across chunks could still complete. Everything
            // before that is dropped; scanFrom restarts at the
            // kept overlap.
            let keepFrom = Math.max(scanFrom, text.length - (VISITOR_PREFIX.length - 1));
            const lastPrefix = text.lastIndexOf(VISITOR_PREFIX);
            if (lastPrefix >= scanFrom) {
              const tokenStart = lastPrefix + VISITOR_PREFIX.length;
              const tokenSoFar = text.length - tokenStart;
              // The raw spelling can run to six characters per
              // decoded character (\uXXXX), so the still-usable
              // bound is on the raw length at that ratio. An
              // escaped quote does not terminate the token: only
              // an unescaped one does.
              const rest = text.slice(tokenStart);
              const terminated = /(?:^|[^\\])(?:\\\\)*"/.test(rest);
              if (tokenSoFar <= MAX_VISITOR_ID_LENGTH * 6 && !terminated) {
                keepFrom = Math.min(keepFrom, lastPrefix);
              }
            }
            text = text.slice(keepFrom);
            scanFrom = 0;
            return null;
          }
        };
        let unscanned = 0;
        let scanTimer = null;
        const scanNow = () => {
          if (scanTimer !== null) clearTimeout(scanTimer);
          scanTimer = null;
          unscanned = 0;
          const found = scan();
          if (found) {
            req.destroy();
            done(found, cookie);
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
              done(null);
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
          if (scanTimer !== null) clearTimeout(scanTimer);
          done(scan(), cookie);
        });
        // A corrupt body errors here while the socket may still be
        // open and streaming; destroy the request instead of
        // leaving it to drain a body nobody reads.
        decoded.on('error', () => {
          if (scanTimer !== null) clearTimeout(scanTimer);
          req.destroy();
          done(null);
        });
      }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(null));
    req.end();
  });
}

// fetchImpl is injectable for tests; production uses the real homepage fetch.
function createSessionProvider({ agent, poolSize, maxAgeMs, fetchImpl = fetchSession }) {
  // Slot ages are staggered so the pool does not expire all at once.
  const slots = Array.from({ length: poolSize }, (_, i) => ({
    value: null,
    bornAt: 0,
    inflight: null,
    failedUntil: 0,
    backgroundRefreshAt: 0,
    maxAgeMs: maxAgeMs * (1 - i / (poolSize * 2)),
  }));
  let cursor = 0;
  let nextGeneration = 0;
  // Replaced session -> the session that replaced it, keyed by
  // generation (and by visitor id as a fallback for callers holding
  // a generation-less session). A refresh that arrives after
  // another request already replaced the refused session must hand
  // back that replacement (or whatever replaced it in turn), never
  // a different slot's session: the other slot may itself be the
  // refused one in a concurrent round, and retrying on it would
  // spend the retry on a known-bad session.
  const replacements = new Map();

  const generationOf = (sess) =>
    typeof sess?.generation === 'number' ? sess.generation : null;
  // Same session? Generations decide when both sides carry one —
  // the same visitor id with fresh cookies is a different session.
  const sameSession = (a, b) => {
    if (!a || !b) return false;
    const ga = generationOf(a);
    const gb = generationOf(b);
    if (ga !== null && gb !== null) return ga === gb;
    return a.visitorId !== undefined && a.visitorId === b.visitorId;
  };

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

  // One fetch per slot at a time, whoever asks: concurrent refreshes
  // of a refused session share the replacement instead of each
  // fetching the homepage. A failed fetch arms the slot's cooldown:
  // inside it, fill() hands back whatever the slot already holds
  // (a stale session, or null) without touching the homepage. An
  // expired session whose re-fetch fails therefore stays in use.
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
          slot.value = fresh;
          slot.bornAt = Date.now();
          slot.failedUntil = 0;
          rememberReplacement(previous, fresh);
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

  // Next session in round-robin order. A stale session is served
  // while its replacement is fetched in the background, so expiry
  // never lands on the request path. An empty slot hands back
  // another slot's session at once when one exists, filling
  // itself in the background: waiting for the empty slot's
  // homepage fetch (up to its 15s cap) while a working session
  // sits in the pool would stall the request for nothing, and
  // alternating between a working session and null would send
  // half the traffic out session-less. Only when no slot holds a
  // session at all does get() wait for the fill, and when that
  // fails null is the answer and the fetch goes out session-less.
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
  // back to visitor id) with a fresh one. Every slot holding that
  // session is replaced: two slots can carry the same session (an
  // empty slot's substitute is the other slot's value, and a
  // homepage fetch can mint the same id twice), and leaving one
  // copy in the pool would keep handing the refused session out.
  // One homepage fetch replaces every matching slot, foreground
  // and background alike: the fresh session — the same visitor
  // id with fresh cookies counts, a changed generation is the
  // landing — is installed into every matching slot still
  // holding its refused copy, so no copy stays in the pool and
  // the same refusal never spends a fetch per slot. When that
  // fetch fails or its slot was cooling down, the refused
  // session itself comes back and the caller knows there is
  // nowhere better to go.
  //
  // If the refused session is no longer in the pool, another
  // request already replaced it: the recorded replacement chain
  // answers (see replacements above), never an unrelated slot. A
  // background replacement whose target is already gone does
  // nothing at all — it consumes no throttle and reports no
  // replacement, so no failure-cache entry is deleted on its
  // behalf; the replacement that did land already had that chance
  // in its own round.
  //
  // Background replacements (partial-refusal layer) are throttled
  // per slot, not per visitor id: a successful replacement changes
  // the session, so an id-keyed throttle would let a persistently
  // refusing egress churn a homepage fetch per video. The
  // refusal-retry path (no background flag) is never throttled.
  // A throttled background refresh still joins a replacement
  // already in flight for the slot, so its caller can act on the
  // landing (failure-cache deletion) instead of being told
  // "nothing changed" while a change is under way.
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
        // Install the one replacement into every other matching
        // slot still holding its refused copy, or the pool keeps
        // handing the refused session out from that slot. A slot
        // that moved on meanwhile keeps what it holds.
        matching.forEach((slot, i) => {
          if (slot === starter) return;
          if (!sameSession(slot.value, previousValues[i])) return;
          slot.value = fresh;
          slot.bornAt = Date.now();
          slot.failedUntil = 0;
          rememberReplacement(previousValues[i], fresh);
        });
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
    // the minute, from the same moment.
    const joined = matching.find((slot) => slot.inflight);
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
    for (const slot of matching) slot.backgroundRefreshAt = now;
    const previousValues = matching.map((slot) => slot.value);
    const starterPrevious = previousValues[matching.indexOf(starter)];
    const landing = joined ? starter.inflight : fill(starter);
    return landing.then((fresh) => {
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
            if (slot.backgroundRefreshAt === now) {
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
      // Install the one fresh session into every other matching
      // slot, recording each slot's own replacement chain.
      matching.forEach((slot, i) => {
        if (slot === starter) return;
        if (!sameSession(slot.value, previousValues[i])) return; // moved on meanwhile
        slot.value = fresh;
        slot.bornAt = Date.now();
        slot.failedUntil = 0;
        rememberReplacement(previousValues[i], fresh);
      });
      return fresh;
    });
  }

  return { get, refresh };
}

module.exports = { createSessionProvider };
