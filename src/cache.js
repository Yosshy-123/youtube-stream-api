'use strict';
// Minimal in-memory TTL cache, least-recently-used (a Map
// keeps insertion order; a get re-inserts as newest).
//
// Bounded by entry count and by an estimated byte budget: the
// count alone cannot bound memory when one entry dwarfs a
// normal one. The budget bounds the estimate below, not
// actual retained heap. An entry estimated over the whole
// budget is not stored and evicts nothing; set() still reports
// its would-be expiry. An entry estimated at Infinity (past
// the walk's node cap) is never stored, whatever the budget:
// charging it would poison the byte total.
//
// Eviction runs only inside set(), when an insert leaves the
// cache over a bound: expired entries sweep first, then the
// coldest live entries go until both bounds hold. The sweep is
// gated by the earliest stored expiry (a watermark), so a full
// cache of live entries does not re-scan every entry on every
// insert. A get expires only its own entry; nothing sweeps on
// a timer.
//
// A per-entry TTL can only shorten the cache-wide TTL. An
// explicit store time ages the entry from that moment.

// Retained-size estimate: strings at two bytes per code unit
// (the UTF-16 worst case) plus fixed allowances per string,
// array, object and field. It is an estimate, not a heap
// guarantee: internal storage the walk cannot see (a Map's,
// Set's or Buffer's backing store, say) is charged only as a
// plain object. The walk is iterative and node-capped; past
// the cap the value is charged Infinity (over-budget).
// Shared references are charged per occurrence, and a cycle
// walks until the cap, so both over-count toward Infinity.
// Only a property-value read is guarded below: key, length or
// iterator access, including Proxy traps, can throw to the caller.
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
    } else if (Array.isArray(v)) {
      // Length judged against the remaining node budget before
      // pushing, so one huge array is over-budget by length alone
      // instead of growing the stack to hold every element.
      if (v.length > ESTIMATE_NODE_CAP - nodes - stack.length) return Infinity;
      // Header plus a slot per element: many near-empty objects
      // retain far more than their field values suggest.
      total += 64 + v.length * 16;
      for (const item of v) stack.push(item);
    } else if (v !== null && typeof v === 'object') {
      total += 192;
      const keys = Object.keys(v);
      // Key count judged the same way before any value is read.
      // Object.keys itself is unguarded: a Proxy trap can throw.
      if (keys.length > ESTIMATE_NODE_CAP - nodes - stack.length) return Infinity;
      for (const key of keys) {
        total += 32 + key.length * 2;
        try {
          stack.push(v[key]);
        } catch {
          // A throwing value accessor charges a nominal amount; this
          // read is the one guarded step in the walk.
          total += 40;
        }
      }
    } else {
      total += 16; // number, boolean, null, undefined
    }
  }
  return total;
}

function createTtlCache({ ttlMs: configuredTtlMs, maxEntries: configuredMaxEntries, maxBytes: configuredMaxBytes = Infinity }) {
  // Invalid bounds fail closed: a NaN or non-positive TTL
  // expires entries at once, a bad count cap stores nothing, a
  // bad byte budget is zero. Infinity is asymmetric by design:
  // an infinite byte budget is unlimited, while an infinite TTL
  // or count cap fails closed like any other invalid value.
  const ttlMs =
    typeof configuredTtlMs === 'number' && Number.isFinite(configuredTtlMs) && configuredTtlMs > 0
      ? configuredTtlMs
      : 0;
  const maxEntries =
    typeof configuredMaxEntries === 'number' && Number.isFinite(configuredMaxEntries) && configuredMaxEntries > 0
      ? Math.floor(configuredMaxEntries)
      : 0;
  const maxBytes =
    configuredMaxBytes === Infinity
      ? Infinity
      : typeof configuredMaxBytes === 'number' && Number.isFinite(configuredMaxBytes) && configuredMaxBytes > 0
        ? configuredMaxBytes
        : 0;
  const entries = new Map(); // key -> { at, ttlMs, value, bytes }
  let totalBytes = 0;
  // Earliest entry expiry, gating the expired-entry sweep.
  // Deletions and evictions never raise it, so a sweep can run
  // early, never late.
  let nextExpiry = Infinity;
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
    // Live entries only, with store time and expiry (at + ttlMs).
    getEntry(key) {
      const hit = lookup(key);
      return hit ? { value: hit.value, at: hit.at, expiresAt: hit.at + hit.ttlMs } : undefined;
    },
    // Stores the entry and reports its expiry. The report is the
    // would-be expiry even when the entry is not retained
    // (over-budget, or evicted by its own insert). A per-entry TTL
    // above the cache-wide one is capped at it; a non-finite or
    // non-number per-entry TTL means the cache-wide one, a
    // negative one means zero.
    set(key, value, { ttlMs: entryTtlMs, at } = {}) {
      // A non-finite store time is judged as now; a finite one is
      // taken as given, past or future, and expiry is at + ttlMs.
      const storedAt =
        typeof at === 'number' && Number.isFinite(at) ? at : Date.now();
      const effectiveTtlMs =
        typeof entryTtlMs === 'number' && Number.isFinite(entryTtlMs)
          ? Math.max(0, Math.min(ttlMs, entryTtlMs))
          : ttlMs;
      const bytes = estimateBytes(value);
      // Over-budget (or estimated at Infinity, which no budget
      // admits): not stored, evicts nothing -- a live
      // predecessor under the same key remains until its own expiry.
      if (Number.isFinite(bytes) && bytes <= maxBytes) {
        remove(key); // re-insert as the newest entry
        entries.set(key, { at: storedAt, ttlMs: effectiveTtlMs, value, bytes });
        totalBytes += bytes;
        if (storedAt + effectiveTtlMs < nextExpiry) {
          nextExpiry = storedAt + effectiveTtlMs;
        }
        // Over a bound after this insert: sweep expired entries
        // first (only once the earliest expiry has passed, then
        // recompute the watermark), then evict coldest live
        // entries until both hold.
        if (entries.size > maxEntries || totalBytes > maxBytes) {
          const now = Date.now();
          if (now >= nextExpiry) {
            nextExpiry = Infinity;
            for (const [k, entry] of entries) {
              if (now - entry.at >= entry.ttlMs) remove(k);
              else if (entry.at + entry.ttlMs < nextExpiry) {
                nextExpiry = entry.at + entry.ttlMs;
              }
            }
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
