'use strict';
// TTL cache tests: expiry and least-recently-used eviction under
// the entry-count and counted-size budgets (overflow evicts the oldest
// entries only, expired ones first).

const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor, testConfig, withFixedNow } = require('../test-helpers/common');
const { createTtlCache } = require('../src/cache');

const get = (cache, key) => cache.getEntry(key)?.value;

// Store a { plain } entry at an absolute expiry a minute
// out, charging the plain form, unless overridden.
const setPlainEntry = (cache, now, key, value, entry = {}) =>
  cache.set(key, value, {
    storedAt: now,
    expiresAt: now + 60_000,
    chargeValue: [value.plain],
    ...entry,
  });

// set() requires the per-entry TTL and store time stated;
// the harness states the cache-wide TTL and now unless a test
// overrides either. The defaults are a minute's TTL and the
// production charge budget, so the budget binds only where a
// test states a smaller one.
const wrapCache = ({ ttlMs = 60_000, maxCharge = testConfig.cacheMaxCharge, ...rest }) => {
  const cache = createTtlCache({ ttlMs, maxCharge, ...rest });
  return {
    ...cache,
    set: (key, value, entry = {}) =>
      cache.set(key, value, { ttlMs, storedAt: Date.now(), ...entry }),
  };
};

// Wait until a stored entry's own expiry has passed, judged by
// the expiry set() reported -- condition polling, not a fixed
// sleep that must land inside a window between two expiries.
const waitPastExpiry = async (stored) => {
  await waitFor(() => Date.now() >= stored.expiresAt, 'the stored entry to expire');
};

test('set/getEntry round-trip and TTL expiry', async () => {
  const cache = wrapCache({ ttlMs: 500, maxEntries: 10 });
  cache.set('a', 1);
  assert.equal(get(cache, 'a'), 1);
  await waitFor(() => get(cache, 'a') === undefined, 'the entry to expire');
});

test('overflow evicts the oldest entries only', () => {
  const cache = wrapCache({ maxEntries: 3 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);
  cache.set('d', 4); // evicts 'a', keeps the rest
  assert.deepEqual(['a', 'b', 'c', 'd'].map((key) => get(cache, key)), [undefined, 2, 3, 4]);
});

test('a lookup refreshes recency: the untouched entry is evicted first', () => {
  const cache = wrapCache({ maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(get(cache, 'a'), 1); // 'a' is now the most recently used
  const cStoredAt = Date.now();
  cache.set('c', 3, { storedAt: cStoredAt }); // evicts 'b', not 'a'
  assert.deepEqual(['a', 'b', 'c'].map((key) => get(cache, key)), [1, undefined, 3]);
  cache.deleteIf('c', 3); // explicit invalidation of that exact value
  assert.equal(get(cache, 'c'), undefined);
  cache.deleteIf('c', 3); // deleting an absent key is a no-op, not an error
});

test('re-setting a key makes it the newest entry', () => {
  const cache = wrapCache({ maxEntries: 2 });
  const now = Date.now();
  cache.set('a', 1, { storedAt: now });
  cache.set('b', 2, { storedAt: now });
  cache.set('a', 10, { storedAt: now + 1 }); // 'a' is newest now; 'b' is the oldest
  cache.set('c', 3, { storedAt: now + 1 }); // evicts 'b'
  assert.deepEqual(['a', 'b', 'c'].map((key) => get(cache, key)), [10, undefined, 3]);
});

test('a per-entry TTL can only shorten the cache TTL', async () => {
  const cache = wrapCache({ maxEntries: 10 });
  cache.set('short', 1, { ttlMs: 500 });
  cache.set('long', 2, { ttlMs: 999_999_999 }); // capped at the cache TTL, never extended
  cache.set('plain', 3);
  assert.equal(get(cache, 'short'), 1);
  assert.equal(cache.getEntry('missing'), undefined);
  await waitFor(() => get(cache, 'short') === undefined, 'the short entry to expire');
  assert.equal(get(cache, 'long'), 2);
  assert.equal(get(cache, 'plain'), 3);
});

test('getEntry reports store time and expiry; set reports expiry and stored', () => {
  const cache = wrapCache({ maxEntries: 10 });
  const storedAt = Date.now();
  const stored = cache.set('a', 1, { ttlMs: 5_000, storedAt });
  assert.deepEqual(stored, { expiresAt: storedAt + 5_000, stored: true });
  const entry = cache.getEntry('a');
  assert.equal(entry.storedAt, storedAt);
  assert.equal(entry.expiresAt, stored.expiresAt);
  // A per-entry TTL above the cache TTL reports the capped expiry.
  const capped = cache.set('b', 2, { ttlMs: 999_999_999, storedAt });
  assert.deepEqual(capped, { expiresAt: storedAt + 60_000, stored: true });
});

test('expiry equality: at expiresAt an entry is dead to get, sweep and set', async () => {
  // The exact expiry moment, on a fixed clock: live a
  // millisecond before it, dead at it, whichever path asks.
  await withFixedNow(100_000, async (setNow) => {
    const cache = wrapCache({ maxEntries: 2 });
    cache.set('live-oldest', 1, { storedAt: Date.now() });
    cache.set('short', 2, { ttlMs: 1_000, storedAt: Date.now() });
    setNow(100_999);
    assert.equal(get(cache, 'short'), 2, 'live a millisecond before expiry');
    setNow(101_000);
    // The insertion sweep at the expiry moment takes 'short',
    // so the bound evicts no live entry.
    cache.set('incoming', 3, { storedAt: Date.now() });
    assert.equal(get(cache, 'live-oldest'), 1, 'sweep at expiry, not bound eviction');
    assert.equal(get(cache, 'short'), undefined);

    const second = wrapCache({ maxEntries: 10 });
    second.set('a', 1, { ttlMs: 1_000, storedAt: Date.now() });
    setNow(101_999);
    assert.equal(get(second, 'a'), 1, 'live a millisecond before expiry');
    setNow(102_000);
    assert.equal(get(second, 'a'), undefined, 'dead at expiry');
    // An entry expiring at the insertion moment is not
    // stored and replaces no standing entry.
    second.set('b', 1, { storedAt: Date.now() });
    const dead = second.set('b', 2, { storedAt: Date.now() + 1, expiresAt: Date.now() });
    assert.deepEqual(dead, { expiresAt: Date.now(), stored: false });
    assert.equal(get(second, 'b'), 1, 'the standing entry stands');
  });
});

test('overflow sweeps expired entries before evicting live ones', async () => {
  const cache = wrapCache({ maxEntries: 3 });
  cache.set('live-oldest', 1);
  const shortLived = cache.set('short-lived', 2, { ttlMs: 20 });
  cache.set('live-newest', 3);
  await waitPastExpiry(shortLived);
  cache.set('incoming', 4); // overflow: the expired entry goes, not the oldest live one
  assert.deepEqual(['live-oldest', 'short-lived', 'live-newest', 'incoming'].map((key) => get(cache, key)), [1, undefined, 3, 4]);
});

test('counted-size budget evicts oldest entries even under the count cap', () => {
  const cache = wrapCache({ maxEntries: 100, maxCharge: 800 });
  const big = 'x'.repeat(250); // each entry charges key 1 + node 128 + 250 string units
  cache.set('a', big);
  cache.set('b', big);
  cache.set('c', big); // two charges fit the 800 budget, three do not: 'a' goes
  assert.deepEqual(['a', 'b', 'c'].map((key) => get(cache, key)), [undefined, big, big]);
});

test('a deletion subtracts its charge: the budget still evicts on the next overflow', () => {
  // A small entry beside a large one, then the small one is
  // deleted: only its own charge leaves the total, so a
  // second large entry overflows the budget and evicts the
  // standing large entry instead of fitting beside it.
  const cache = wrapCache({ maxEntries: 100, maxCharge: 600 });
  const big = 'x'.repeat(300); // charges 429: key 1 + node 128 + 300
  cache.set('a', ''); // charges 129
  cache.set('b', big);
  cache.deleteIf('a', '');
  cache.set('c', big); // 429 + 429 over the 600 budget: 'b' goes
  assert.equal(get(cache, 'a'), undefined);
  assert.equal(get(cache, 'b'), undefined, 'the standing charge was still counted');
  assert.equal(get(cache, 'c'), big);
});

test('container- and scalar-heavy values are charged per node, not by string text alone', () => {
  // Almost no string text, but a thousand nodes: charged by
  // string length alone this would cost nearly nothing while
  // retaining a thousand heap objects (and any per-object
  // memo). The per-node charge puts it over a 20,000 budget
  // on its own, so it is not stored and evicts nothing.
  const cache = wrapCache({ maxEntries: 100, maxCharge: 20_000 });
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
  const bounded = wrapCache({ maxEntries: 100, maxCharge: 20_000 });
  const first = Array.from({ length: 100 }, () => null);
  const second = Array.from({ length: 100 }, () => null);
  bounded.set('first', first);
  bounded.set('second', second);
  assert.equal(get(bounded, 'first'), undefined, 'the older node-heavy entry was evicted');
  assert.equal(get(bounded, 'second'), second);
});

test('an entry larger than the whole counted-size budget is not stored', () => {
  const cache = wrapCache({ maxEntries: 100, maxCharge: 1_000 });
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
  cache.set('small', 'x'.repeat(1_001), { storedAt: Date.now() + 1_000 });
  assert.equal(get(cache, 'small'), 'x'.repeat(100), 'standing entry kept');
  assert.ok(stored.expiresAt > Date.now(), 'expiry is still reported');
  // The charge is key length plus the value charge: a value
  // whose strings total past the budget is over it however
  // few fields it carries, and a few scalars still fit
  // easily.
  cache.set('nested', { ab: 'x'.repeat(999) }); // 2 + 999 > 1000
  assert.equal(get(cache, 'nested'), undefined);
  cache.set('scalars', { n: 12345, ok: true }); // three nodes plus key lengths
  assert.deepEqual(get(cache, 'scalars'), { n: 12345, ok: true });
});

test('re-setting a key replaces its counted-size charge', () => {
  const cache = wrapCache({ maxEntries: 100, maxCharge: 1_000 });
  const big = 'x'.repeat(250);
  const now = Date.now();
  cache.set('a', big, { storedAt: now });
  cache.set('b', big, { storedAt: now });
  cache.set('a', 'y', { storedAt: now + 1 }); // 'a' shrinks: room for 'c' without evicting 'b'
  cache.set('c', big, { storedAt: now + 1 });
  assert.deepEqual(['a', 'b', 'c'].map((key) => get(cache, key)), ['y', big, big]);
});

test('counted-size overflow sweeps expired entries before evicting live ones', async () => {
  const cache = wrapCache({ maxEntries: 100, maxCharge: 800 });
  const big = 'x'.repeat(250);
  cache.set('live', big);
  const shortLived = cache.set('short-lived', big, { ttlMs: 20 });
  await waitPastExpiry(shortLived);
  cache.set('incoming', big); // over budget only with the expired entry counted
  assert.deepEqual(['live', 'short-lived', 'incoming'].map((key) => get(cache, key)), [big, undefined, big]);
});

test('normal-sized entries are unaffected by the production counted-size budget', () => {
  const cache = wrapCache({ maxEntries: testConfig.cacheMaxEntries });
  const normal = {
    streamingData: {
      adaptiveFormats: Array.from({ length: 40 }, () => ({
        itag: 137,
        url: `https://rr.example.com/videoplayback?${'x'.repeat(500)}`,
        mimeType: 'video/mp4',
      })),
    },
  };
  for (let i = 0; i < testConfig.cacheMaxEntries; i++) cache.set(`k${i}`, normal);
  assert.equal(get(cache, 'k0'), normal, 'the count cap binds first at normal sizes');
  assert.equal(get(cache, `k${testConfig.cacheMaxEntries - 1}`), normal);
});

test('staged expiries sweep in turn at a full cache, live entries untouched', async () => {
  // Expiries are staged with explicit store times in the past,
  // so each sweep is judged deterministically: no fixed sleep
  // has to land between one entry expiring and the next.
  const now = Date.now();
  const cache = wrapCache({ maxEntries: 3 });
  cache.set('live-oldest', 1);
  cache.set('short-lived', 2, { ttlMs: 20, storedAt: now - 1_000 }); // already expired: not stored
  const midLived = cache.set('mid-lived', 3, { ttlMs: 600 });
  cache.set('incoming', 4); // no live eviction for the expired entry
  assert.deepEqual(['live-oldest', 'short-lived', 'mid-lived', 'incoming'].map((key) => get(cache, key)), [1, undefined, 3, 4]);
  // Nothing else has expired yet: the next overflow evicts the
  // coldest live entry, as before.
  cache.set('next', 5);
  assert.equal(get(cache, 'live-oldest'), undefined);
  assert.equal(get(cache, 'mid-lived'), 3);
  // Mid-lived now expires: its expiry is swept on the next
  // overflow, live entries stay.
  await waitPastExpiry(midLived);
  cache.set('last', 6);
  assert.deepEqual(['mid-lived', 'incoming', 'next', 'last'].map((key) => get(cache, key)), [undefined, 4, 5, 6]);
});

test('the counted-size definition, judged at the budget boundary', () => {
  // An entry charges its key length plus its value at 128 per
  // node occurrence. Judged through set(): a charge exactly at
  // the whole budget is stored, one unit over is not.
  const fits = (key, value, budget) =>
    createTtlCache({ maxEntries: 10, maxCharge: budget }).set(key, value, {
      storedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    }).stored;
  const chargeOf = (key, value, expected) => {
    assert.equal(fits(key, value, expected), true, `charge <= ${expected}`);
    assert.equal(fits(key, value, expected - 1), false, `charge > ${expected - 1}`);
  };
  // Every node occurrence charges 128: scalars and containers
  // alike.
  chargeOf('k', null, 1 + 128);
  chargeOf('k', [null, null], 1 + 128 + 2 * 128);
  chargeOf('k', { ab: 'x' }, 1 + 128 + 2 + (128 + 1));
  // Strings charge UTF-16 length, Buffers actual byte length,
  // each on top of its node charge; object keys by length only.
  chargeOf('k', 'abc', 1 + 128 + 3);
  chargeOf('k', 'é😀', 1 + 128 + 3); // 3 UTF-16 units, 6 UTF-8 bytes
  chargeOf('k', Buffer.alloc(3), 1 + 128 + 3);
  chargeOf('k', { ab: Buffer.alloc(3) }, 1 + 128 + 2 + (128 + 3));
  // An entry is its key length plus the value's charge: the
  // root node is charged once, not once per layer.
  chargeOf('key', 'abc', 3 + 128 + 3);
  chargeOf('ABCDEFGHIJK', [Buffer.alloc(10)], 11 + 128 + (128 + 10));
});

test('an older or equal store time never overwrites a standing entry', () => {
  const cache = wrapCache({ maxEntries: 10 });
  const now = Date.now();
  cache.set('a', 'newer', { storedAt: now });
  const older = cache.set('a', 'older', { storedAt: now - 1_000 });
  assert.equal(get(cache, 'a'), 'newer');
  // The unstored older entry still reports its would-be expiry.
  assert.equal(older.expiresAt, now - 1_000 + 60_000);
  cache.set('a', 'equal', { storedAt: now });
  assert.equal(get(cache, 'a'), 'newer', 'an equal store time does not replace');
  cache.set('a', 'newest', { storedAt: now + 1_000 });
  assert.equal(get(cache, 'a'), 'newest');
});

test('an entry already expired at insertion is not stored and evicts no live entry', () => {
  const cache = wrapCache({ maxEntries: 2 });
  const now = Date.now();
  cache.set('live-a', 1, { storedAt: now });
  cache.set('live-b', 2, { storedAt: now });
  // Expired a second ago: at the count cap, storing it would
  // evict the oldest live entry for a dead one.
  const stored = cache.set('dead', 3, { ttlMs: 20, storedAt: now - 1_000 });
  assert.equal(stored.expiresAt, now - 980, 'would-be expiry still reported');
  assert.deepEqual(['dead', 'live-a', 'live-b'].map((key) => get(cache, key)), [undefined, 1, 2]);
});

test('deleteIf removes only the exact standing value', () => {
  const cache = wrapCache({ maxEntries: 10 });
  const now = Date.now();
  const newer = { message: 'newer' };
  cache.set('a', newer, { storedAt: now });
  cache.deleteIf('a', { message: 'newer' }); // a late round dropping its own older value
  assert.equal(get(cache, 'a'), newer);
  cache.deleteIf('a', newer);
  assert.equal(get(cache, 'a'), undefined);
  assert.equal(cache.peekEntry('a'), undefined);
  cache.set('b', 1, { storedAt: now });
  assert.equal(cache.peekEntry('b').storedAt, now);
  cache.set('c', 1, { ttlMs: 20, storedAt: now - 1_000 }); // expired: not stored
  assert.equal(cache.peekEntry('c'), undefined);
});

test('capExpiryIf shortens only the exact standing value, never extends or resurrects', () => {
  const cache = wrapCache({ maxEntries: 10 });
  const now = Date.now();
  const value = { message: 'source' };
  cache.set('a', value, { storedAt: now, expiresAt: now + 60_000 });
  // A value that is not standing caps nothing; a later
  // expiry extends nothing.
  cache.capExpiryIf('a', { message: 'source' }, now + 1_000);
  cache.capExpiryIf('a', value, now + 120_000);
  assert.equal(cache.peekEntry('a').expiresAt, now + 60_000);
  cache.capExpiryIf('a', value, now + 1_000);
  assert.equal(cache.peekEntry('a').expiresAt, now + 1_000, 'the standing expiry shortens');
  assert.equal(cache.peekEntry('a').storedAt, now, 'the store time stands');
  // An expiry already passed removes it; an absent key is
  // not resurrected by a cap naming its old value.
  cache.capExpiryIf('a', value, now - 1);
  assert.equal(get(cache, 'a'), undefined);
  cache.capExpiryIf('a', value, now + 1_000);
  assert.equal(get(cache, 'a'), undefined, 'no resurrection');
  cache.capExpiryIf('missing', value, now + 1_000);
  assert.equal(get(cache, 'missing'), undefined);
});

test('peekEntry does not refresh recency; order guards late landings', () => {
  const cache = wrapCache({ maxEntries: 2 });
  const now = Date.now();
  cache.set('a', 1, { storedAt: now });
  cache.set('b', 2, { storedAt: now });
  assert.equal(cache.peekEntry('a').value, 1);
  cache.set('c', 3, { storedAt: now }); // evicts 'a': the peek did not refresh it
  assert.equal(get(cache, 'a'), undefined);
  // An equal or older order does not replace; a newer one does.
  assert.equal(cache.set('b', 20, { storedAt: now }).stored, false);
  assert.equal(cache.set('b', 20, { storedAt: now - 1 }).stored, false);
  assert.equal(get(cache, 'b'), 2);
  assert.equal(cache.set('b', 20, { storedAt: now + 1 }).stored, true);
  assert.equal(get(cache, 'b'), 20);
});

test('restating the standing value: unchanged is a no-op, changed expiry replaces', () => {
  const cache = wrapCache({ maxEntries: 2 });
  const now = Date.now();
  const record = { message: 'gone' };
  cache.set('a', record, { storedAt: now, ttlMs: 5_000 });
  cache.set('b', 2, { storedAt: now });
  // Unchanged restatement does not churn recency: 'a' is still oldest.
  assert.equal(cache.set('a', record, { storedAt: now, ttlMs: 5_000 }).stored, true);
  cache.set('c', 3, { storedAt: now });
  assert.equal(get(cache, 'a'), undefined);
  // Changed expiry replaces and moves to newest.
  cache.set('a', record, { storedAt: now, ttlMs: 5_000 });
  cache.set('a', record, { storedAt: now, ttlMs: 9_000 });
  assert.equal(cache.peekEntry('a').expiresAt, now + 9_000);
  cache.set('d', 4, { storedAt: now });
  assert.equal(get(cache, 'a'), record);
  // A restatement at an older order does not lower the
  // standing order: a different value ordered between the
  // restatement and the standing entry still does not
  // replace it, and only a passing order does.
  cache.set('e', record, { storedAt: now, ttlMs: 5_000, order: 100 });
  cache.set('e', record, { storedAt: now, ttlMs: 9_000, order: 50 });
  assert.equal(cache.peekEntry('e').expiresAt, now + 9_000, 'the restated expiry stands');
  assert.equal(
    cache.set('e', { message: 'other' }, { storedAt: now, order: 75 }).stored,
    false,
    'order 75 does not pass the standing order 100'
  );
  assert.equal(get(cache, 'e'), record);
  assert.equal(
    cache.set('e', { message: 'other' }, { storedAt: now, order: 101 }).stored,
    true,
    'a passing order replaces as usual'
  );
});

test('recharge and deleteIf act only on the standing value', () => {
  const cache = createTtlCache({ maxEntries: 10, maxCharge: 1_000 });
  const now = Date.now();
  const entry = { plain: Buffer.alloc(10) };
  const other = { plain: Buffer.alloc(10) };
  // Absolute expiry with no cache-wide TTL; chargeValue states
  // the retained form, order states the sequence.
  const stored = setPlainEntry(cache, now, 'a', entry, { order: 7 });
  assert.equal(stored.stored, true);
  // Recharge over the whole budget changes nothing.
  assert.equal(cache.recharge('a', entry, [Buffer.alloc(2_000)]), false);
  // A recharge naming a value that is not standing is
  // refused whole: even at a charge that would evict the
  // standing entry if it were applied, nothing is
  // recharged, swept or evicted, and a missing key is the
  // same refusal, not a throw. (app.js recharges a body
  // entry whose standing form may have been evicted,
  // replaced or expired while its gzip form was made.)
  const neighbor = { plain: Buffer.alloc(10) };
  setPlainEntry(cache, now, 'b', neighbor, { order: 8 });
  assert.equal(
    cache.recharge('a', other, [other.plain, Buffer.alloc(605)]),
    false,
    'a non-standing value is refused'
  );
  assert.equal(cache.recharge('missing', other, [other.plain]), false, 'a missing key is refused');
  assert.equal(get(cache, 'a'), entry, 'the standing entry was not recharged away');
  assert.equal(get(cache, 'b'), neighbor, 'no eviction ran for the refused recharge');
  cache.deleteIf('b', neighbor);
  // Exactly the whole budget stands: key 1 + array 128 +
  // (128 + 10) + (128 + 605) = 1,000.
  assert.equal(
    cache.recharge('a', entry, [entry.plain, Buffer.alloc(605)]),
    true,
    'a recharge landing exactly on the budget is retained'
  );
  assert.equal(cache.recharge('a', entry, [entry.plain, Buffer.alloc(10)]), true);
  cache.deleteIf('a', other);
  assert.equal(get(cache, 'a'), entry);
  cache.deleteIf('a', entry);
  assert.equal(get(cache, 'a'), undefined);
});

test('recharge reports false when the entry does not survive it', async () => {
  // Bounds evict the recharged entry itself as the coldest:
  // it is no longer standing, so the new form is not charged
  // and the report must say so.
  const evicting = createTtlCache({ maxEntries: 10, maxCharge: 600 });
  const now = Date.now();
  const cold = { plain: Buffer.alloc(10) };
  const warm = { plain: Buffer.alloc(10) };
  setPlainEntry(evicting, now, 'cold', cold);
  setPlainEntry(evicting, now, 'warm', warm);
  assert.equal(
    evicting.recharge('cold', cold, [cold.plain, Buffer.alloc(100)]),
    false,
    'evicted by its own recharge'
  );
  assert.equal(get(evicting, 'cold'), undefined);
  assert.equal(get(evicting, 'warm'), warm);
  // The sweep takes the recharged entry as expired: same report.
  const expiring = createTtlCache({ maxEntries: 10, maxCharge: 1_000 });
  const lapsing = { plain: Buffer.alloc(10) };
  setPlainEntry(expiring, now, 'lapsing', lapsing, { expiresAt: now + 20 });
  await waitFor(() => Date.now() > now + 20, 'the entry to lapse');
  assert.equal(
    expiring.recharge('lapsing', lapsing, [lapsing.plain, Buffer.alloc(10)]),
    false,
    'swept as expired by its own recharge'
  );
  assert.equal(get(expiring, 'lapsing'), undefined);
});

test('one recharge evicts as many cold entries as the budget requires', () => {
  // Bounds enforcement is a loop, not a single eviction: a
  // recharge whose charge jumps past several standing
  // entries must evict all of them in that one call, or the
  // store stands over budget until the next insert.
  const cache = createTtlCache({ maxEntries: 10, maxCharge: 1_000 });
  const now = Date.now();
  for (const key of ['a', 'b', 'c']) {
    setPlainEntry(cache, now, key, { plain: Buffer.alloc(10) });
  }
  const warm = { plain: Buffer.alloc(10) };
  setPlainEntry(cache, now, 'warm', warm);
  assert.equal(
    cache.recharge('warm', warm, [warm.plain, Buffer.alloc(400)]),
    true,
    'the recharged entry stands within budget'
  );
  assert.deepEqual(
    ['a', 'b', 'c'].map((key) => get(cache, key)),
    [undefined, undefined, undefined],
    'every cold entry was evicted by the one recharge'
  );
  assert.equal(get(cache, 'warm'), warm);
});
