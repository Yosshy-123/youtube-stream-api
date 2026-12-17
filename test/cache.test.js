'use strict';
// TTL cache tests: expiry, least-recently-used eviction under the
// entry-count and byte budgets (overflow evicts the oldest entries
// only, expired ones first), and invalid bounds failing closed.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTtlCache } = require('../src/cache');

const get = (cache, key) => cache.getEntry(key)?.value;

// Wait until a stored entry's own expiry has passed, judged by
// the expiry set() reported -- condition polling, not a fixed
// sleep that must land inside a window between two expiries.
const waitPastExpiry = async (stored) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < stored.expiresAt && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(Date.now() >= stored.expiresAt, 'entry expiry reached');
};

test('set/getEntry round-trip and TTL expiry', async () => {
  const cache = createTtlCache({ ttlMs: 20, maxEntries: 10 });
  cache.set('a', 1);
  assert.equal(get(cache, 'a'), 1);
  const deadline = Date.now() + 10_000;
  while (get(cache, 'a') !== undefined && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(get(cache, 'a'), undefined);
});

test('overflow evicts the oldest entries only', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 3 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);
  cache.set('d', 4); // evicts 'a', keeps the rest
  assert.equal(get(cache, 'a'), undefined);
  assert.equal(get(cache, 'b'), 2);
  assert.equal(get(cache, 'c'), 3);
  assert.equal(get(cache, 'd'), 4);
});

test('a lookup refreshes recency: the untouched entry is evicted first', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(get(cache, 'a'), 1); // 'a' is now the most recently used
  cache.set('c', 3); // evicts 'b', not 'a'
  assert.equal(get(cache, 'a'), 1);
  assert.equal(get(cache, 'b'), undefined);
  assert.equal(get(cache, 'c'), 3);
  cache.delete('c'); // explicit invalidation (service evicts empty answers this way)
  assert.equal(get(cache, 'c'), undefined);
  cache.delete('c'); // deleting an absent key is a no-op, not an error
});

test('re-setting a key makes it the newest entry', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('a', 10); // 'a' is newest now; 'b' is the oldest
  cache.set('c', 3); // evicts 'b'
  assert.equal(get(cache, 'a'), 10);
  assert.equal(get(cache, 'b'), undefined);
  assert.equal(get(cache, 'c'), 3);
});

test('a per-entry TTL can only shorten the cache TTL; getEntry reports store time', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 10 });
  const before = Date.now();
  cache.set('short', 1, { ttlMs: 20 });
  cache.set('long', 2, { ttlMs: 999_999_999 }); // capped at the cache TTL, never extended
  cache.set('plain', 3);
  assert.equal(get(cache, 'short'), 1);
  const entry = cache.getEntry('plain');
  assert.equal(entry.value, 3);
  assert.ok(entry.at >= before && entry.at <= Date.now());
  assert.equal(cache.getEntry('missing'), undefined);
  const deadline = Date.now() + 10_000;
  while (get(cache, 'short') !== undefined && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(get(cache, 'short'), undefined, 'short per-entry TTL expires first');
  assert.equal(get(cache, 'long'), 2);
  assert.equal(get(cache, 'plain'), 3);
});

test('getEntry and set report the entry expiry', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 10 });
  const before = Date.now();
  const stored = cache.set('a', 1, { ttlMs: 5_000 });
  assert.ok(stored.at >= before && stored.at <= Date.now());
  assert.equal(stored.expiresAt, stored.at + 5_000);
  const entry = cache.getEntry('a');
  assert.equal(entry.at, stored.at);
  assert.equal(entry.expiresAt, stored.expiresAt);
  // A per-entry TTL above the cache TTL reports the capped expiry.
  const capped = cache.set('b', 2, { ttlMs: 999_999_999 });
  assert.equal(capped.expiresAt, capped.at + 60_000);
});

test('overflow sweeps expired entries before evicting live ones', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 3 });
  cache.set('live-oldest', 1);
  const shortLived = cache.set('short-lived', 2, { ttlMs: 20 });
  cache.set('live-newest', 3);
  await waitPastExpiry(shortLived);
  cache.set('incoming', 4); // overflow: the expired entry goes, not the oldest live one
  assert.equal(get(cache, 'live-oldest'), 1);
  assert.equal(get(cache, 'short-lived'), undefined);
  assert.equal(get(cache, 'live-newest'), 3);
  assert.equal(get(cache, 'incoming'), 4);
});

test('byte budget evicts oldest entries even under the count cap', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 2_000 });
  const big = 'x'.repeat(400); // charged 40 + 800 = 840 bytes each
  cache.set('a', big);
  cache.set('b', big);
  cache.set('c', big); // 2520 > 2000: 'a' goes, count cap never binds
  assert.equal(get(cache, 'a'), undefined);
  assert.equal(get(cache, 'b'), big);
  assert.equal(get(cache, 'c'), big);
});

test('an entry larger than the whole byte budget is not stored', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 1_000 });
  cache.set('small', 'x'.repeat(100));
  const stored = cache.set('huge', 'x'.repeat(1_000)); // charged over budget
  assert.equal(get(cache, 'huge'), undefined);
  assert.equal(get(cache, 'small'), 'x'.repeat(100), 'the oversized entry evicts nothing');
  assert.ok(stored.expiresAt > stored.at, 'expiry is still reported');
});

test('re-setting a key replaces its byte charge', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 2_000 });
  const big = 'x'.repeat(400);
  cache.set('a', big);
  cache.set('b', big);
  cache.set('a', 'y'); // 'a' shrinks: room for 'c' without evicting 'b'
  cache.set('c', big);
  assert.equal(get(cache, 'a'), 'y');
  assert.equal(get(cache, 'b'), big);
  assert.equal(get(cache, 'c'), big);
});

test('byte-budget overflow sweeps expired entries before evicting live ones', async () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 2_000 });
  const big = 'x'.repeat(400);
  cache.set('live', big);
  const shortLived = cache.set('short-lived', big, { ttlMs: 20 });
  await waitPastExpiry(shortLived);
  cache.set('incoming', big); // over budget only with the expired entry counted
  assert.equal(get(cache, 'live'), big);
  assert.equal(get(cache, 'short-lived'), undefined);
  assert.equal(get(cache, 'incoming'), big);
});

test('normal-sized entries are unaffected by the production byte budget', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 1_000, maxBytes: 192 * 1024 * 1024 });
  const normal = {
    streamingData: {
      adaptiveFormats: Array.from({ length: 40 }, () => ({
        itag: 137,
        url: `https://rr.example.com/videoplayback?${'x'.repeat(500)}`,
        mimeType: 'video/mp4',
      })),
    },
  };
  for (let i = 0; i < 1_000; i++) cache.set(`k${i}`, normal);
  assert.equal(get(cache, 'k0'), normal, 'the count cap binds first at normal sizes');
  assert.equal(get(cache, 'k999'), normal);
});

test('invalid cache bounds fail closed instead of storing forever', () => {
  // A NaN TTL: the entry expires at once, never immortal.
  const nanTtl = createTtlCache({ ttlMs: NaN, maxEntries: 10 });
  const stored = nanTtl.set('a', 1);
  assert.equal(stored.expiresAt, stored.at);
  assert.equal(get(nanTtl, 'a'), undefined);
  // A NaN entry cap stores nothing; a NaN byte budget likewise.
  const nanEntries = createTtlCache({ ttlMs: 60_000, maxEntries: NaN });
  nanEntries.set('a', 1);
  assert.equal(get(nanEntries, 'a'), undefined);
  const nanBytes = createTtlCache({ ttlMs: 60_000, maxEntries: 10, maxBytes: NaN });
  nanBytes.set('a', 1);
  assert.equal(get(nanBytes, 'a'), undefined);
  // A non-finite store time is judged as now, not as immortal.
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 10 });
  const at = cache.set('a', 1, { at: NaN });
  assert.ok(Number.isFinite(at.at) && at.expiresAt > at.at);
  assert.equal(get(cache, 'a'), 1);
});

test('a value wider than the estimate node cap is over-budget by length alone', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 1024 * 1024 * 1024 });
  // One array past the node cap: not stored, and judged without
  // walking (or retaining) its elements.
  cache.set('huge-array', new Array(100_001).fill(0));
  assert.equal(get(cache, 'huge-array'), undefined);
  // Just inside the cap it stores: the root plus 99,999 elements
  // is exactly the cap, not past it.
  const atCap = new Array(99_999).fill(0);
  cache.set('at-cap', atCap);
  assert.equal(get(cache, 'at-cap'), atCap);
  // An object wider than the cap is refused before its values
  // are read: the getter must never run.
  let reads = 0;
  const wide = {};
  for (let i = 0; i < 100_001; i++) {
    Object.defineProperty(wide, `k${i}`, {
      enumerable: true,
      get() {
        reads++;
        return 1;
      },
    });
  }
  cache.set('wide', wide);
  assert.equal(get(cache, 'wide'), undefined);
  assert.equal(reads, 0, 'over-wide object judged by key count, values untouched');
  // Nested width counts against the same budget: two arrays
  // that each fit alone do not fit together past the cap.
  cache.set('nested', [new Array(60_000).fill(0), new Array(60_000).fill(0)]);
  assert.equal(get(cache, 'nested'), undefined);
});

test('staged expiries sweep in turn at a full cache, live entries untouched', () => {
  // Expiries are staged with explicit store times in the past,
  // so each sweep is judged deterministically: no fixed sleep
  // has to land between one entry expiring and the next.
  const now = Date.now();
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 3 });
  cache.set('live-oldest', 1);
  cache.set('short-lived', 2, { ttlMs: 20, at: now - 1_000 }); // already expired
  cache.set('mid-lived', 3, { ttlMs: 60_000 });
  cache.set('incoming', 4); // sweep takes the expired entry, no live eviction
  assert.equal(get(cache, 'live-oldest'), 1);
  assert.equal(get(cache, 'short-lived'), undefined);
  assert.equal(get(cache, 'mid-lived'), 3);
  assert.equal(get(cache, 'incoming'), 4);
  // Nothing else has expired yet: the next overflow evicts the
  // coldest live entry, as before.
  cache.set('next', 5);
  assert.equal(get(cache, 'live-oldest'), undefined);
  assert.equal(get(cache, 'mid-lived'), 3);
  // Mid-lived now expires (staged the same way, in place): its
  // expiry is swept on the next overflow, live entries stay.
  // The re-set itself fits the cache, so nothing is evicted yet.
  cache.set('mid-lived', 3, { ttlMs: 20, at: Date.now() - 1_000 });
  cache.set('last', 6);
  assert.equal(get(cache, 'mid-lived'), undefined);
  assert.equal(get(cache, 'incoming'), 4);
  assert.equal(get(cache, 'next'), 5);
  assert.equal(get(cache, 'last'), 6);
});

test('an Infinity estimate is never stored, even with an unlimited byte budget', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 2, maxBytes: Infinity });
  cache.set('small', 'x'.repeat(100));
  // Past the estimate node cap: charged Infinity. Storing it
  // would poison the byte total (Infinity, then NaN on removal).
  const stored = cache.set('huge', new Array(100_001).fill(0));
  assert.equal(get(cache, 'huge'), undefined);
  assert.equal(get(cache, 'small'), 'x'.repeat(100), 'the refused entry evicts nothing');
  assert.ok(stored.expiresAt > stored.at, 'expiry is still reported');
  // A live predecessor under the same key remains.
  cache.set('small', new Array(100_001).fill(0));
  assert.equal(get(cache, 'small'), 'x'.repeat(100));
  // The cache still bounds by count afterwards.
  cache.set('b', 2);
  cache.set('c', 3); // evicts 'small', the oldest
  assert.equal(get(cache, 'small'), undefined);
  assert.equal(get(cache, 'b'), 2);
  assert.equal(get(cache, 'c'), 3);
});
