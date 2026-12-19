'use strict';
// TTL cache tests: expiry and least-recently-used eviction under
// the entry-count and byte budgets (overflow evicts the oldest
// entries only, expired ones first).

const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../test-helpers/common');
const { createTtlCache } = require('../src/cache');

const get = (cache, key) => cache.getEntry(key)?.value;

// set() requires the per-entry TTL and store time stated;
// the harness states the cache-wide TTL and now unless a test
// overrides either.
const makeCache = (options) => {
  const cache = createTtlCache(options);
  return {
    ...cache,
    set: (key, value, entry = {}) =>
      cache.set(key, value, { ttlMs: options.ttlMs, storedAt: Date.now(), ...entry }),
  };
};

// Wait until a stored entry's own expiry has passed, judged by
// the expiry set() reported -- condition polling, not a fixed
// sleep that must land inside a window between two expiries.
const waitPastExpiry = async (stored) => {
  await waitFor(() => Date.now() >= stored.expiresAt, 'the stored entry to expire');
  assert.ok(Date.now() >= stored.expiresAt, 'entry expiry reached');
};

test('set/getEntry round-trip and TTL expiry', async () => {
  const cache = makeCache({ ttlMs: 20, maxEntries: 10, maxBytes: 192 * 1024 * 1024 });
  cache.set('a', 1);
  assert.equal(get(cache, 'a'), 1);
  await waitFor(() => get(cache, 'a') === undefined, 'the entry to expire');
  assert.equal(get(cache, 'a'), undefined);
});

test('overflow evicts the oldest entries only', () => {
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 3, maxBytes: 192 * 1024 * 1024 });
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
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 2, maxBytes: 192 * 1024 * 1024 });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(get(cache, 'a'), 1); // 'a' is now the most recently used
  cache.set('c', 3); // evicts 'b', not 'a'
  assert.equal(get(cache, 'a'), 1);
  assert.equal(get(cache, 'b'), undefined);
  assert.equal(get(cache, 'c'), 3);
  cache.delete('c'); // explicit invalidation
  assert.equal(get(cache, 'c'), undefined);
  cache.delete('c'); // deleting an absent key is a no-op, not an error
});

test('re-setting a key makes it the newest entry', () => {
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 2, maxBytes: 192 * 1024 * 1024 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('a', 10); // 'a' is newest now; 'b' is the oldest
  cache.set('c', 3); // evicts 'b'
  assert.equal(get(cache, 'a'), 10);
  assert.equal(get(cache, 'b'), undefined);
  assert.equal(get(cache, 'c'), 3);
});

test('a per-entry TTL can only shorten the cache TTL; getEntry reports store time', async () => {
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 10, maxBytes: 192 * 1024 * 1024 });
  const before = Date.now();
  cache.set('short', 1, { ttlMs: 20 });
  cache.set('long', 2, { ttlMs: 999_999_999 }); // capped at the cache TTL, never extended
  cache.set('plain', 3);
  assert.equal(get(cache, 'short'), 1);
  const entry = cache.getEntry('plain');
  assert.equal(entry.value, 3);
  assert.ok(entry.storedAt >= before && entry.storedAt <= Date.now());
  assert.equal(cache.getEntry('missing'), undefined);
  await waitFor(() => get(cache, 'short') === undefined, 'the short entry to expire');
  assert.equal(get(cache, 'short'), undefined, 'short per-entry TTL expires first');
  assert.equal(get(cache, 'long'), 2);
  assert.equal(get(cache, 'plain'), 3);
});

test('getEntry and set report the entry expiry', () => {
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 10, maxBytes: 192 * 1024 * 1024 });
  const before = Date.now();
  const stored = cache.set('a', 1, { ttlMs: 5_000 });
  assert.ok(stored.storedAt >= before && stored.storedAt <= Date.now());
  assert.equal(stored.expiresAt, stored.storedAt + 5_000);
  const entry = cache.getEntry('a');
  assert.equal(entry.storedAt, stored.storedAt);
  assert.equal(entry.expiresAt, stored.expiresAt);
  // A per-entry TTL above the cache TTL reports the capped expiry.
  const capped = cache.set('b', 2, { ttlMs: 999_999_999 });
  assert.equal(capped.expiresAt, capped.storedAt + 60_000);
});

test('overflow sweeps expired entries before evicting live ones', async () => {
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 3, maxBytes: 192 * 1024 * 1024 });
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
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 1_000 });
  const big = 'x'.repeat(400); // charged its string length, 400 each
  cache.set('a', big);
  cache.set('b', big);
  cache.set('c', big); // over a 1000 budget once charged by length: 'a' goes
  assert.equal(get(cache, 'a'), undefined);
  assert.equal(get(cache, 'b'), big);
  assert.equal(get(cache, 'c'), big);
});

test('an entry larger than the whole byte budget is not stored', () => {
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 1_000 });
  cache.set('small', 'x'.repeat(100));
  const stored = cache.set('huge', 'x'.repeat(1_001)); // over the whole budget alone
  assert.equal(get(cache, 'huge'), undefined, 'not stored');
  assert.equal(
    get(cache, 'small'),
    'x'.repeat(100),
    'the over-budget insert evicts nothing else'
  );
  // A standing entry for the same key survives too, as in
  // the failure and body caches.
  cache.set('small', 'x'.repeat(1_001));
  assert.equal(get(cache, 'small'), 'x'.repeat(100), 'standing entry kept');
  assert.ok(stored.expiresAt > stored.storedAt, 'expiry is still reported');
  // The estimate is string length, keys included: a value whose
  // strings total past the budget is over it however few fields
  // it carries, and scalars add nothing.
  cache.set('nested', { ab: 'x'.repeat(999) }); // 2 + 999 > 1000
  assert.equal(get(cache, 'nested'), undefined);
  cache.set('scalars', { n: 12345, ok: true }); // key lengths only
  assert.deepEqual(get(cache, 'scalars'), { n: 12345, ok: true });
});

test('re-setting a key replaces its byte charge', () => {
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 1_000 });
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
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 1_000 });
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
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 1_000, maxBytes: 192 * 1024 * 1024 });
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

test('staged expiries sweep in turn at a full cache, live entries untouched', () => {
  // Expiries are staged with explicit store times in the past,
  // so each sweep is judged deterministically: no fixed sleep
  // has to land between one entry expiring and the next.
  const now = Date.now();
  const cache = makeCache({ ttlMs: 60_000, maxEntries: 3, maxBytes: 192 * 1024 * 1024 });
  cache.set('live-oldest', 1);
  cache.set('short-lived', 2, { ttlMs: 20, storedAt: now - 1_000 }); // already expired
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
  cache.set('mid-lived', 3, { ttlMs: 20, storedAt: Date.now() - 1_000 });
  cache.set('last', 6);
  assert.equal(get(cache, 'mid-lived'), undefined);
  assert.equal(get(cache, 'incoming'), 4);
  assert.equal(get(cache, 'next'), 5);
  assert.equal(get(cache, 'last'), 6);
});

