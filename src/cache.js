'use strict';
// Minimal in-memory TTL cache. Eviction is least-recently-used (a
// Map keeps insertion order, and a get re-inserts its entry as the
// newest): when full, only the coldest entries go, so one overflow
// never turns into a burst of cold re-fetches for every live entry.
//
// The cache is bounded twice: by entry count and by an estimated
// byte budget. The count alone cannot bound memory when one entry
// is far larger than a normal one (a player response stating
// thousands of formats with long URLs trims to megabytes, while a
// normal entry is tens of KB), so the byte budget is what keeps
// the retained total inside a fixed envelope however large the
// individual entries grow. An entry larger than the whole budget
// is not stored at all; the caller still gets its expiry report,
// it just cannot be replayed from here.
//
// When the cache is full, expired entries are swept before any
// live entry is evicted: an expired entry must never push a live
// one out.
//
// An entry may carry a shorter TTL than the cache-wide one (the
// player-response cache caps each entry at the stream URLs'
// remaining lifetime) and an explicit store time (the moment the
// fetch started, so the TTL and the URLs age together). A per-entry
// TTL can only shorten the cache-wide TTL, never extend it.

// Conservative retained-size estimate for a cached value: strings
// count at two bytes per code unit (the UTF-16 worst case; one-byte
// strings retain half that), plus a fixed allowance per string,
// array, object and field for the heap objects themselves. The
// walk is iterative with a node cap, so a value nested or branched
// far beyond anything a trimmed player response carries is charged
// as over-budget instead of being walked without bound. Shared
// references are charged per occurrence, which only over-counts.
const ESTIMATE_NODE_CAP = 100_000;
function estimateBytes(value) {
  let total = 0;
  let nodes = 0;
  const stack = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (++nodes > ESTIMATE_NODE_CAP) return Infinity;
    if (typeof v === 'string') {
      total += 40 + v.length * 2;
    } else if (Buffer.isBuffer(v)) {
      total += 64 + v.length;
    } else if (Array.isArray(v)) {
      // Header plus a slot per element, charged even when the
      // elements are small: thousands of near-empty format
      // objects retain far more than their field values suggest,
      // and each also carries a classification memo entry.
      total += 64 + v.length * 16;
      for (const item of v) stack.push(item);
    } else if (v !== null && typeof v === 'object') {
      total += 192;
      for (const key of Object.keys(v)) {
        total += 32 + key.length * 2;
        try {
          stack.push(v[key]);
        } catch {
          // A throwing accessor retains nothing measurable here;
          // sizing must never become a failure mode of its own.
          total += 40;
        }
      }
    } else {
      total += 16; // number, boolean, null, undefined
    }
  }
  return total;
}

function createTtlCache({ ttlMs, maxEntries, maxBytes = Infinity }) {
  const entries = new Map(); // key -> { at, ttlMs, value, bytes }
  let totalBytes = 0;
  const remove = (key) => {
    const hit = entries.get(key);
    if (hit) {
      totalBytes -= hit.bytes;
      entries.delete(key);
    }
  };
  const lookup = (key) => {
    const hit = entries.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at >= hit.ttlMs) {
      remove(key);
      return undefined;
    }
    entries.delete(key); // re-insert as the newest entry
    entries.set(key, hit);
    return hit;
  };
  return {
    // Reports the value with when the entry was stored and when
    // it expires, so the caller can compute how much of the
    // entry's (and the value's own) lifetime is left.
    getEntry(key) {
      const hit = lookup(key);
      return hit ? { value: hit.value, at: hit.at, expiresAt: hit.at + hit.ttlMs } : undefined;
    },
    // Stores the entry and reports its expiry (the per-entry TTL
    // already capped at the cache-wide one), so the caller knows
    // exactly how long this copy may be replayed.
    set(key, value, { ttlMs: entryTtlMs, at } = {}) {
      const storedAt = typeof at === 'number' ? at : Date.now();
      const effectiveTtlMs =
        typeof entryTtlMs === 'number' && Number.isFinite(entryTtlMs)
          ? Math.min(ttlMs, entryTtlMs)
          : ttlMs;
      const bytes = estimateBytes(value);
      // An over-budget entry is not stored and evicts nothing —
      // not even a live predecessor under the same key, which
      // stays replayable until its own expiry.
      if (bytes <= maxBytes) {
        remove(key); // re-insert as the newest entry
        entries.set(key, { at: storedAt, ttlMs: effectiveTtlMs, value, bytes });
        totalBytes += bytes;
        if (entries.size > maxEntries || totalBytes > maxBytes) {
          const now = Date.now();
          for (const [k, entry] of entries) {
            if (now - entry.at >= entry.ttlMs) remove(k);
          }
          while (entries.size > maxEntries || totalBytes > maxBytes) {
            remove(entries.keys().next().value); // oldest first
          }
        }
      }
      return { at: storedAt, expiresAt: storedAt + effectiveTtlMs };
    },
    delete(key) {
      remove(key);
    },
  };
}

module.exports = { createTtlCache };
