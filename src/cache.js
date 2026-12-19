'use strict';
// In-memory TTL cache, least-recently-used (Map insertion
// order). Bounded by entry count and an estimated-size budget;
// the budget bounds the estimate below, not retained heap. An
// entry estimated over the whole budget is not stored — as in
// the failure and body caches, it evicts nothing, not even a
// standing entry for its own key — but set() still reports
// its would-be expiry.
//
// Eviction runs only in set(), when an insert leaves the cache
// over a bound: expired entries sweep first (gated by the
// earliest stored expiry, so a full cache of live entries is
// not re-scanned per insert), then coldest live entries go
// until both bounds hold. Nothing sweeps on a timer.
//
// A per-entry TTL can only shorten the cache-wide TTL. Bounds
// and per-entry values are the caller's validated numbers.

// Size estimate: total length of every string in the value,
// keys included, in UTF-16 code units (String.length), not
// bytes. Stored values are player responses reduced to the
// fields shaping needs, whose bulk is URL text. Containers
// and scalars add nothing; shared references are charged per
// occurrence. An estimate, not a heap guarantee.
function estimateBytes(value) {
  let total = 0;
  const stack = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') {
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

function createTtlCache({ ttlMs, maxEntries, maxBytes }) {
  const entries = new Map(); // key -> { storedAt, ttlMs, value, bytes }
  let totalBytes = 0;
  // Earliest entry expiry. Deletions/evictions never raise it,
  // so a sweep can run early, never late.
  let nextExpiryAt = Infinity;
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
    // retained (over the whole budget, above).
    set(key, value, { ttlMs: entryTtlMs, storedAt }) {
      const effectiveTtlMs = Math.min(ttlMs, entryTtlMs);
      const bytes = estimateBytes(value);
      if (bytes > maxBytes) {
        return { storedAt, expiresAt: storedAt + effectiveTtlMs };
      }
      remove(key);
      entries.set(key, { storedAt, ttlMs: effectiveTtlMs, value, bytes });
      totalBytes += bytes;
      if (storedAt + effectiveTtlMs < nextExpiryAt) {
        nextExpiryAt = storedAt + effectiveTtlMs;
      }
      if (entries.size > maxEntries || totalBytes > maxBytes) {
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
        while (entries.size > maxEntries || totalBytes > maxBytes) {
          remove(entries.keys().next().value);
        }
      }
      return { storedAt, expiresAt: storedAt + effectiveTtlMs };
    },
    delete(key) {
      remove(key);
    },
  };
}

module.exports = { createTtlCache };
