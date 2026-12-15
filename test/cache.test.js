'use strict';
// TTL cache tests: expiry, and least-recently-used eviction (a full
// cache must never wipe live entries).

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTtlCache } = require('../src/cache');

test('set/get round-trip and TTL expiry', async () => {
  const cache = createTtlCache({ ttlMs: 20, maxEntries: 10 });
  cache.set('a', 1);
  assert.equal(cache.get('a'), 1);
  const deadline = Date.now() + 2_000;
  while (cache.get('a') !== undefined && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(cache.get('a'), undefined);
});

test('overflow evicts the oldest entries only', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 3 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);
  cache.set('d', 4); // evicts 'a', keeps the rest
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('b'), 2);
  assert.equal(cache.get('c'), 3);
  assert.equal(cache.get('d'), 4);
});

test('a get refreshes recency: the untouched entry is evicted first', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // 'a' is now the most recently used
  cache.set('c', 3); // evicts 'b', not 'a'
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), 3);
  cache.delete('c'); // explicit invalidation (service evicts empty answers this way)
  assert.equal(cache.get('c'), undefined);
  cache.delete('c'); // deleting an absent key is a no-op, not an error
});

test('re-setting a key makes it the newest entry', () => {
  const cache = createTtlCache({ ttlMs: 60_000, maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('a', 10); // 'a' is newest now; 'b' is the oldest
  cache.set('c', 3); // evicts 'b'
  assert.equal(cache.get('a'), 10);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), 3);
});
