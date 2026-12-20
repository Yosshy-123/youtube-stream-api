'use strict';
// TTL cache tests: expiry and least-recently-used eviction under
// the entry-count and counted-size budgets (overflow evicts the oldest
// entries only, expired ones first).

const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../test-helpers/common');
const { createTtlCache, estimateCharge, entryCharge } = require('../src/cache');
const config = require('../src/config');

const get = (cache, key) => cache.getEntry(key)?.value;

// set() requires the per-entry TTL and store time stated;
// the harness states the cache-wide TTL and now unless a test
// overrides either.
const wrapCache = (options) => {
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
  const cache = wrapCache({ ttlMs: 20, maxEntries: 10, maxCharge: config.cacheMaxCharge });
  cache.set('a', 1);
  assert.equal(get(cache, 'a'), 1);
  await waitFor(() => get(cache, 'a') === undefined, 'the entry to expire');
  assert.equal(get(cache, 'a'), undefined);
});

test('overflow evicts the oldest entries only', () => {
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 3, maxCharge: config.cacheMaxCharge });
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
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 2, maxCharge: config.cacheMaxCharge });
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
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 2, maxCharge: config.cacheMaxCharge });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('a', 10); // 'a' is newest now; 'b' is the oldest
  cache.set('c', 3); // evicts 'b'
  assert.equal(get(cache, 'a'), 10);
  assert.equal(get(cache, 'b'), undefined);
  assert.equal(get(cache, 'c'), 3);
});

test('a per-entry TTL can only shorten the cache TTL; getEntry reports store time', async () => {
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 10, maxCharge: config.cacheMaxCharge });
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

test('getEntry reports store time and expiry; set reports expiry only', () => {
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 10, maxCharge: config.cacheMaxCharge });
  const storedAt = Date.now();
  const stored = cache.set('a', 1, { ttlMs: 5_000, storedAt });
  assert.deepEqual(stored, { expiresAt: storedAt + 5_000 });
  const entry = cache.getEntry('a');
  assert.equal(entry.storedAt, storedAt);
  assert.equal(entry.expiresAt, stored.expiresAt);
  // A per-entry TTL above the cache TTL reports the capped expiry.
  const capped = cache.set('b', 2, { ttlMs: 999_999_999, storedAt });
  assert.deepEqual(capped, { expiresAt: storedAt + 60_000 });
});

test('overflow sweeps expired entries before evicting live ones', async () => {
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 3, maxCharge: config.cacheMaxCharge });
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

test('counted-size budget evicts oldest entries even under the count cap', () => {
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 100, maxCharge: 800 });
  const big = 'x'.repeat(250); // each entry charges key 1 + node 128 + 250 string units
  cache.set('a', big);
  cache.set('b', big);
  cache.set('c', big); // two charges fit the 800 budget, three do not: 'a' goes
  assert.equal(get(cache, 'a'), undefined);
  assert.equal(get(cache, 'b'), big);
  assert.equal(get(cache, 'c'), big);
});

test('container- and scalar-heavy values are charged per node, not by string text alone', () => {
  // Almost no string text, but a thousand nodes: charged by
  // string length alone this would cost nearly nothing while
  // retaining a thousand heap objects (and any per-object
  // memo). The per-node charge puts it over a 20,000 budget
  // on its own, so it is not stored and evicts nothing.
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 100, maxCharge: 20_000 });
  const normal = { formats: [{ itag: 137, url: 'https://x.example.com/v' }] };
  cache.set('normal', normal);
  cache.set('nulls', Array.from({ length: 1_000 }, () => null));
  cache.set('objects', Array.from({ length: 1_000 }, () => ({})));
  assert.equal(get(cache, 'nulls'), undefined, 'scalar-heavy value is over the budget');
  assert.equal(get(cache, 'objects'), undefined, 'container-heavy value is over the budget');
  assert.equal(get(cache, 'normal'), normal, 'a normal value is still stored');
  // Entries that each fit are bounded together: two arrays of
  // a hundred nulls each charge over half the budget apiece,
  // so the second evicts the first.
  const bounded = wrapCache({ ttlMs: 60_000, maxEntries: 100, maxCharge: 20_000 });
  const first = Array.from({ length: 100 }, () => null);
  const second = Array.from({ length: 100 }, () => null);
  bounded.set('first', first);
  bounded.set('second', second);
  assert.equal(get(bounded, 'first'), undefined, 'the older node-heavy entry was evicted');
  assert.equal(get(bounded, 'second'), second);
});

test('an entry larger than the whole counted-size budget is not stored', () => {
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 100, maxCharge: 1_000 });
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
  assert.ok(stored.expiresAt > Date.now(), 'expiry is still reported');
  // The charge is key length plus estimateCharge(value): a
  // value whose strings
  // total past the budget is over it however few fields it
  // carries, and a few scalars still fit easily.
  cache.set('nested', { ab: 'x'.repeat(999) }); // 2 + 999 > 1000
  assert.equal(get(cache, 'nested'), undefined);
  cache.set('scalars', { n: 12345, ok: true }); // three nodes plus key lengths
  assert.deepEqual(get(cache, 'scalars'), { n: 12345, ok: true });
});

test('re-setting a key replaces its counted-size charge', () => {
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 100, maxCharge: 1_000 });
  const big = 'x'.repeat(250);
  cache.set('a', big);
  cache.set('b', big);
  cache.set('a', 'y'); // 'a' shrinks: room for 'c' without evicting 'b'
  cache.set('c', big);
  assert.equal(get(cache, 'a'), 'y');
  assert.equal(get(cache, 'b'), big);
  assert.equal(get(cache, 'c'), big);
});

test('counted-size overflow sweeps expired entries before evicting live ones', async () => {
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 100, maxCharge: 800 });
  const big = 'x'.repeat(250);
  cache.set('live', big);
  const shortLived = cache.set('short-lived', big, { ttlMs: 20 });
  await waitPastExpiry(shortLived);
  cache.set('incoming', big); // over budget only with the expired entry counted
  assert.equal(get(cache, 'live'), big);
  assert.equal(get(cache, 'short-lived'), undefined);
  assert.equal(get(cache, 'incoming'), big);
});

test('normal-sized entries are unaffected by the production counted-size budget', () => {
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: config.cacheMaxEntries, maxCharge: config.cacheMaxCharge });
  const normal = {
    streamingData: {
      adaptiveFormats: Array.from({ length: 40 }, () => ({
        itag: 137,
        url: `https://rr.example.com/videoplayback?${'x'.repeat(500)}`,
        mimeType: 'video/mp4',
      })),
    },
  };
  for (let i = 0; i < config.cacheMaxEntries; i++) cache.set(`k${i}`, normal);
  assert.equal(get(cache, 'k0'), normal, 'the count cap binds first at normal sizes');
  assert.equal(get(cache, `k${config.cacheMaxEntries - 1}`), normal);
});

test('staged expiries sweep in turn at a full cache, live entries untouched', async () => {
  // Expiries are staged with explicit store times in the past,
  // so each sweep is judged deterministically: no fixed sleep
  // has to land between one entry expiring and the next.
  const now = Date.now();
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 3, maxCharge: config.cacheMaxCharge });
  cache.set('live-oldest', 1);
  cache.set('short-lived', 2, { ttlMs: 20, storedAt: now - 1_000 }); // already expired
  const midLived = cache.set('mid-lived', 3, { ttlMs: 30 });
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
  // Mid-lived now expires: its expiry is swept on the next
  // overflow, live entries stay.
  await waitPastExpiry(midLived);
  cache.set('last', 6);
  assert.equal(get(cache, 'mid-lived'), undefined);
  assert.equal(get(cache, 'incoming'), 4);
  assert.equal(get(cache, 'next'), 5);
  assert.equal(get(cache, 'last'), 6);
});

test('estimateCharge and entryCharge state the one counted-size definition', () => {
  // Every node occurrence charges 128: scalars and containers
  // alike, shared references per occurrence.
  assert.equal(estimateCharge(null), 128);
  assert.equal(estimateCharge([null, null]), 128 + 2 * 128);
  const shared = { ab: 'x' };
  assert.equal(estimateCharge(shared), 128 + 2 + (128 + 1));
  assert.equal(estimateCharge([shared, shared]), 128 + 2 * estimateCharge(shared));
  // Strings charge UTF-16 length, Buffers actual byte length,
  // each on top of its node charge; object keys by length only.
  assert.equal(estimateCharge('abc'), 128 + 3);
  assert.equal(estimateCharge(Buffer.alloc(3)), 128 + 3);
  assert.equal(estimateCharge({ ab: Buffer.alloc(3) }), 128 + 2 + (128 + 3));
  // An entry is its key length plus the value's charge: the
  // root node is charged once, not once per layer.
  assert.equal(entryCharge('key', 'abc'), 3 + 128 + 3);
  assert.equal(entryCharge('ABCDEFGHIJK', [Buffer.alloc(10)]), 11 + 128 + (128 + 10));
});

test('an older store time never overwrites a newer standing entry', () => {
  const cache = wrapCache({ ttlMs: 60_000, maxEntries: 10, maxCharge: config.cacheMaxCharge });
  const now = Date.now();
  cache.set('a', 'newer', { storedAt: now });
  const older = cache.set('a', 'older', { storedAt: now - 1_000 });
  assert.equal(get(cache, 'a'), 'newer');
  // The unstored older entry still reports its would-be expiry.
  assert.equal(older.expiresAt, now - 1_000 + 60_000);
  cache.set('a', 'newest', { storedAt: now + 1_000 });
  assert.equal(get(cache, 'a'), 'newest');
});
