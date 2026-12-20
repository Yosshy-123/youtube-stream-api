'use strict';
// In-memory TTL cache, least-recently-used (Map insertion
// order), and the counted-size accounting all three caches
// share. Bounded by entry count and a counted-size budget;
// the budget bounds the charge below, not retained heap.
//
// The shared disposition in every cache: expired entries sweep at
// insertion (gated by the earliest stored expiry, so a full
// cache of live entries is not re-scanned per insert); an
// entry already expired at insertion, or charged over the
// whole budget, is not stored and evicts no live entry, not
// even a standing entry for its own key; otherwise coldest
// live entries go until both bounds hold. Nothing sweeps on
// a timer. set() still reports an unstored entry's would-be
// expiry.
//
// A per-entry TTL can only shorten the cache-wide TTL. Bounds
// and per-entry values are the caller's validated numbers.

// Counted size, one definition for every cache: an entry
// charges its key's length plus estimateCharge(value).
// estimateCharge charges every node occurrence — string,
// Buffer, container or scalar, shared references per
// occurrence — at the same fixed charge, plus a string's
// length in UTF-16 code units (String.length, not bytes) or
// a Buffer's actual byte length; object keys charge by
// length only. The fixed charge is a design choice: it keeps
// a container- or scalar-heavy value with almost no string
// text from being charged near zero. It is an estimate, not
// a heap measurement — a long two-byte string retains about
// twice its charged length — and not a heap guarantee;
// budgets are in these counted units, never called bytes.
// Values are acyclic: internal producers build JSON-shaped
// data and arrays of retained forms, so no cycle detection
// is paid for here.
const NODE_CHARGE = 128;
function estimateCharge(value) {
  let total = 0;
  const stack = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    total += NODE_CHARGE;
    if (typeof v === 'string' || Buffer.isBuffer(v)) {
      total += v.length;
    } else if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
    } else if (v !== null && typeof v === 'object') {
      for (const key of Object.keys(v)) {
        total += key.length;
        stack.push(v[key]);
      }
    }
  }
  return total;
}
const entryCharge = (key, value) => key.length + estimateCharge(value);

function createTtlCache({ ttlMs, maxEntries, maxCharge }) {
  const entries = new Map(); // key -> { storedAt, ttlMs, value, charge }
  let totalCharge = 0;
  // Earliest entry expiry. Deletions/evictions never raise it,
  // so a sweep can run early, never late.
  let nextExpiryAt = Infinity;
  const remove = (key) => {
    const hit = entries.get(key);
    if (hit) {
      totalCharge -= hit.charge;
      entries.delete(key);
    }
  };
  const lookup = (key) => {
    const hit = entries.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.storedAt >= hit.ttlMs) {
      remove(key);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, hit);
    return hit;
  };
  return {
    getEntry(key) {
      const hit = lookup(key);
      return hit
        ? { value: hit.value, storedAt: hit.storedAt, expiresAt: hit.storedAt + hit.ttlMs }
        : undefined;
    },
    // Reports the would-be expiry even when the entry is not
    // retained (already expired, or over the whole budget,
    // above).
    set(key, value, { ttlMs: entryTtlMs, storedAt }) {
      const effectiveTtlMs = Math.min(ttlMs, entryTtlMs);
      const now = Date.now();
      if (now >= nextExpiryAt) {
        nextExpiryAt = Infinity;
        for (const [k, entry] of entries) {
          if (now - entry.storedAt >= entry.ttlMs) remove(k);
          else if (entry.storedAt + entry.ttlMs < nextExpiryAt) {
            nextExpiryAt = entry.storedAt + entry.ttlMs;
          }
        }
      }
      // Already expired at insertion (the body cache's
      // disposition): not stored, and no live entry is evicted
      // for it.
      if (storedAt + effectiveTtlMs <= now) {
        return { expiresAt: storedAt + effectiveTtlMs };
      }
      // A late-landing older round (its coalescing tombstone
      // evicted under a disconnect flood) must not overwrite a
      // newer standing entry; an equal store time does not
      // replace either (the body cache's disposition). Like an
      // over-budget entry, it is not stored and its would-be
      // expiry is reported.
      const standing = entries.get(key);
      if (standing && standing.storedAt >= storedAt) {
        return { expiresAt: storedAt + effectiveTtlMs };
      }
      const charge = entryCharge(key, value);
      if (charge > maxCharge) {
        return { expiresAt: storedAt + effectiveTtlMs };
      }
      remove(key);
      entries.set(key, { storedAt, ttlMs: effectiveTtlMs, value, charge });
      totalCharge += charge;
      if (storedAt + effectiveTtlMs < nextExpiryAt) {
        nextExpiryAt = storedAt + effectiveTtlMs;
      }
      while (entries.size > maxEntries || totalCharge > maxCharge) {
        remove(entries.keys().next().value);
      }
      return { expiresAt: storedAt + effectiveTtlMs };
    },
    // With a store time stated, only that exact entry goes: a
    // late-landing round dropping its own expired source must
    // not delete a newer standing entry for the key.
    delete(key, storedAt) {
      if (storedAt !== undefined && entries.get(key)?.storedAt !== storedAt) return;
      remove(key);
    },
    // The live standing entry's store time, without refreshing
    // recency (service.js's failure insertion judges against
    // it). An expired entry reads as absent and is left for
    // the next sweep or lookup to remove.
    liveStoredAt(key) {
      const hit = entries.get(key);
      return hit && Date.now() - hit.storedAt < hit.ttlMs ? hit.storedAt : undefined;
    },
  };
}

module.exports = { createTtlCache, entryCharge };
