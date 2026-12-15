'use strict';
// Concurrency limiter tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const { limitConcurrency } = require('../src/limit');

test('never exceeds the cap, runs everything, preserves results', async () => {
  let active = 0;
  let maxActive = 0;
  const limited = limitConcurrency(async (n) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    return n * 2;
  }, 3);
  const results = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => limited(n)));
  assert.deepEqual(results, [2, 4, 6, 8, 10, 12, 14]);
  assert.equal(maxActive, 3);
});

test('rejections propagate and free the slot', async () => {
  const limited = limitConcurrency(async (n) => {
    if (n === 1) throw new Error('boom');
    return n;
  }, 1);
  await assert.rejects(() => limited(1), /boom/);
  assert.equal(await limited(2), 2);
});

test('queue beyond the cap is refused with 503', async () => {
  const limited = limitConcurrency(
    async () => {
      await new Promise((r) => setTimeout(r, 20));
      return 1;
    },
    1,
    1
  );
  const first = limited();
  const second = limited(); // queued
  await assert.rejects(() => limited(), (e) => e.code === 503);
  assert.equal(await first, 1);
  assert.equal(await second, 1);
});

test('a queued job whose signal aborts before it runs is discarded, never executed', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = limitConcurrency(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const first = limited('first');
  const controller = new AbortController();
  // The AbortSignal rides as the last argument, exactly as it does
  // through the wrapped fetchPlayer(id, client, session, signal).
  const queued = limited('queued', controller.signal);
  queued.catch(() => {}); // asserted below; avoid an unhandled rejection meanwhile
  controller.abort();
  release();
  assert.equal(await first, 'first');
  const outcome = await Promise.race([
    queued.then(
      () => 'resolved',
      (e) => e
    ),
    new Promise((r) => setTimeout(() => r('still-pending'), 1_000)),
  ]);
  assert.ok(outcome instanceof Error, `aborted queued job must reject, got ${outcome}`);
  assert.equal(outcome.name, 'AbortError');
  assert.deepEqual(calls, ['first']); // the queued job never ran

  // A signal that is already aborted at enqueue time is refused
  // immediately, without occupying a slot or running the job.
  const dead = new AbortController();
  dead.abort();
  await assert.rejects(() => limited('never', dead.signal), (e) => e.name === 'AbortError');
  assert.deepEqual(calls, ['first']);
});
