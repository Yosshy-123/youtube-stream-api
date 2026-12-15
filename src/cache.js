'use strict';
// Minimal in-memory TTL cache. Eviction is least-recently-used (a
// Map keeps insertion order, and a get re-inserts its entry as the
// newest): when full, only the coldest entries go, so one overflow
// never turns into a burst of cold re-fetches for every live entry.

function createTtlCache({ ttlMs, maxEntries }) {
  const entries = new Map(); // key -> { at, value }
  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit) return undefined;
      if (Date.now() - hit.at >= ttlMs) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key); // re-insert as the newest entry
      entries.set(key, hit);
      return hit.value;
    },
    set(key, value) {
      entries.delete(key); // re-insert as the newest entry
      entries.set(key, { at: Date.now(), value });
      while (entries.size > maxEntries) {
        entries.delete(entries.keys().next().value); // oldest first
      }
    },
    delete(key) {
      entries.delete(key);
    },
  };
}

module.exports = { createTtlCache };
