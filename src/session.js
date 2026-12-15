'use strict';
// Visitor sessions: a small pool of homepage sessions, each = the
// homepage's visitorData token PLUS the cookies set alongside it
// (VISITOR_INFO1_LIVE and friends), kept as one unit so every player
// request presents the same session a browser would.
//
// Why a pool: if one session gets flagged, only the requests carrying
// it fail — the others keep working, and refresh() replaces just the
// flagged one. Sessions also carry a max age; a browser session does
// not live forever, and neither should ours.
//
// The homepage is ~1MB, but the token sits near the top: the download
// is aborted as soon as it has been scanned out of the stream (the
// cookies arrive with the response headers, so they are already in
// hand by then). One fetch gets a 15s total cap, headers and body
// together, and a slot whose fetch just failed is not retried for
// 30s — a homepage that is refusing or unreachable must not be
// re-asked by every request that lands on that slot.

const https = require('https');
const zlib = require('zlib');

const VISITOR_RE = /"VISITOR_DATA":"([^"]+)"/;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SESSION_FETCH_TIMEOUT_MS = 15_000;
const SESSION_FAILURE_COOLDOWN_MS = 30_000;

// Content-Encoding tokens are case-insensitive.
const isGzipEncoded = (header) =>
  typeof header === 'string' && header.split(',').some((t) => t.trim().toLowerCase() === 'gzip');

function fetchSession(agent) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (visitorId, cookie) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const ok = typeof visitorId === 'string' && /^[\x21-\x7e]+$/.test(visitorId);
      resolve(ok ? { visitorId, cookie } : null);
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
          res.on('error', () => {});
          req.destroy();
          done(null);
          return;
        }
        const cookie =
          (res.headers['set-cookie'] || [])
            .map((c) => c.split(';')[0].trim())
            .filter((c) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[\x21-\x7e]*$/.test(c))
            .join('; ') || null;
        const decoded = isGzipEncoded(res.headers['content-encoding']) ? res.pipe(zlib.createGunzip()) : res;
        // A piped response's own error does not reach the gunzip
        // stream, and an unlistened error event would crash the
        // process; treat it as a failed fetch.
        if (decoded !== res) res.on('error', () => done(null));
        let text = '';
        let scanned = 0;
        decoded.on('data', (chunk) => {
          text += chunk.toString('utf8');
          const m = text.match(VISITOR_RE);
          if (m) {
            req.destroy();
            done(m[1], cookie);
          } else if ((scanned += chunk.length) > 512_000) {
            req.destroy();
            done(null);
          } else if (text.length > 4_096) {
            // Only the tail can still complete a match that spans
            // chunks; dropping the rest keeps the scan linear.
            text = text.slice(-512);
          }
        });
        decoded.on('end', () => done(text.match(VISITOR_RE)?.[1] ?? null, cookie));
        decoded.on('error', () => done(null));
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

  const isFresh = (slot) => slot.value && Date.now() - slot.bornAt < slot.maxAgeMs;

  // One fetch per slot at a time, whoever asks: concurrent refreshes
  // of a refused session share the replacement instead of each
  // fetching the homepage. A failed fetch arms the slot's cooldown:
  // inside it, fill() hands back whatever the slot already holds
  // (a stale session, or null) without touching the homepage.
  function fill(slot) {
    if (slot.inflight) return slot.inflight;
    if (Date.now() < slot.failedUntil) return Promise.resolve(slot.value);
    let tracked;
    tracked = Promise.resolve()
      .then(() => fetchImpl(agent))
      .then((v) => {
        if (v?.visitorId) {
          slot.value = v;
          slot.bornAt = Date.now();
          slot.failedUntil = 0;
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
  // never lands on the request path; only an empty slot waits.
  function get() {
    const slot = slots[cursor++ % slots.length];
    if (isFresh(slot)) return Promise.resolve(slot.value);
    if (slot.value) {
      fill(slot);
      return Promise.resolve(slot.value);
    }
    return fill(slot);
  }

  // Replace the refused session (matched by identity) with a fresh
  // one. If it is no longer in the pool, another request already
  // replaced it: hand back a current session instead of churning
  // a healthy slot.
  // Background replacements (partial-refusal layer) are throttled
  // per slot, not per visitor id: a successful replacement changes
  // the id, so an id-keyed throttle would let a persistently
  // refusing egress churn a homepage fetch per video. The
  // refusal-retry path (no background flag) is never throttled.
  function refresh(old, { background = false } = {}) {
    if (!old?.visitorId) return get();
    const slot = slots.find((s) => s.value && s.value.visitorId === old.visitorId);
    if (!slot) return get();
    if (background) {
      const now = Date.now();
      if (now - slot.backgroundRefreshAt < 60_000) return Promise.resolve(slot.value);
      slot.backgroundRefreshAt = now;
    }
    return fill(slot);
  }

  return { get, refresh };
}

module.exports = { createSessionProvider };
