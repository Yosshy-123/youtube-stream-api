'use strict';
// Concurrency limiter tests: the cap, queueing, abort of queued
// jobs, and the priority lane.

const test = require('node:test');
const assert = require('node:assert/strict');
const { raceTimeout } = require('../test-helpers/common');
const { limitConcurrency } = require('../src/limit');

// The limiter requires a signal and lane; tests that do not
// exercise either pass neither, so the harness supplies a live
// signal and the normal lane.
const liveSignal = new AbortController().signal;
const makeLimited = (fn, max) => {
  const limited = limitConcurrency(fn, max);
  return (args, { signal = liveSignal, priorityLane = false } = {}) =>
    limited(args, { signal, priorityLane });
};

test('never exceeds the cap, runs everything, preserves results', async () => {
  let active = 0;
  let maxActive = 0;
  const limited = makeLimited(async (n) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    return n * 2;
  }, 3);
  const results = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => limited([n])));
  assert.deepEqual(results, [2, 4, 6, 8, 10, 12, 14]);
  assert.equal(maxActive, 3);
});

test('rejections propagate and free the slot', async () => {
  const limited = makeLimited(async (n) => {
    if (n === 1) throw new Error('boom');
    return n;
  }, 1);
  await assert.rejects(() => limited([1]), /boom/);
  assert.equal(await limited([2]), 2);
});

test('a queued job whose signal aborts before it runs is discarded, never executed', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = makeLimited(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const first = limited(['first']);
  const controller = new AbortController();
  // The queue-drop signal is named explicitly in the options
  // object, beside the argument array.
  const queued = limited(['queued'], { signal: controller.signal });
  queued.catch(() => {}); // asserted below; avoid an unhandled rejection meanwhile
  controller.abort();
  release();
  assert.equal(await first, 'first');
  const outcome = await raceTimeout(
    queued.then(
      () => 'resolved',
      (e) => e
    ),
    5_000,
    'still-pending'
  );
  assert.ok(outcome instanceof Error, `aborted queued job must reject, got ${outcome}`);
  assert.equal(outcome.name, 'AbortError');
  assert.deepEqual(calls, ['first']); // the queued job never ran

  // A signal that is already aborted at enqueue time is refused
  // immediately, without occupying a slot or running the job.
  const dead = new AbortController();
  dead.abort();
  await assert.rejects(() => limited(['never'], { signal: dead.signal }), (e) => e.name === 'AbortError');
  assert.deepEqual(calls, ['first']);
});

test('many canceled queued jobs neither run nor block the job behind them', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = makeLimited(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const first = limited(['first']);
  const controllers = [];
  const canceled = [];
  for (let i = 0; i < 50; i++) {
    const controller = new AbortController();
    controllers.push(controller);
    const job = limited([`canceled-${i}`], { signal: controller.signal });
    job.catch(() => {});
    canceled.push(job);
  }
  const last = limited(['last']);
  for (const controller of controllers) controller.abort();
  release();
  assert.equal(await first, 'first');
  assert.equal(await last, 'last');
  assert.deepEqual(calls, ['first', 'last'], 'canceled jobs never ran');
  const outcomes = await Promise.allSettled(canceled);
  assert.ok(outcomes.every((o) => o.status === 'rejected' && o.reason.name === 'AbortError'));
});

test('priority-lane jobs run ahead of queued normal jobs, inside the same cap', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = makeLimited(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const jobs = [
    limited(['first']),
    limited(['normal-1']),
    limited(['normal-2']),
    limited(['fallback'], { priorityLane: true }),
  ];
  release();
  await Promise.all(jobs);
  assert.deepEqual(calls, ['first', 'fallback', 'normal-1', 'normal-2']);
});

test('priority lane cannot starve normal jobs: four priority, then the oldest normal', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = makeLimited(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const jobs = [limited(['first']), limited(['normal'])];
  for (let i = 1; i <= 6; i++) jobs.push(limited([`priority-${i}`], { priorityLane: true }));
  release();
  await Promise.all(jobs);
  assert.deepEqual(calls, [
    'first',
    'priority-1',
    'priority-2',
    'priority-3',
    'priority-4',
    'normal',
    'priority-5',
    'priority-6',
  ]);
});

test('a queue past the compaction threshold keeps order and keeps working', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = makeLimited(async (n) => {
    calls.push(n);
    if (n === 0) await gate;
    return n;
  }, 1);
  const jobs = [limited([0])];
  for (let i = 1; i <= 1_100; i++) jobs.push(limited([i]));
  release();
  const results = await Promise.all(jobs);
  assert.deepEqual(results, Array.from({ length: 1_101 }, (_, i) => i));
  assert.deepEqual(calls, results);
  // After the consumed prefix was compacted away, the lane still
  // accepts and runs new work.
  assert.equal(await limited([2_000]), 2_000);
});

test('draining canceled husks past the threshold compacts the lane without losing live jobs', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = makeLimited(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const first = limited(['first']);
  const controllers = [];
  const canceled = [];
  // Past the 1,024 husk threshold, with husks outnumbering the
  // live jobs behind them: draining the husks in takeNext
  // compacts the consumed prefix away.
  for (let i = 0; i < 1_100; i++) {
    const controller = new AbortController();
    controllers.push(controller);
    const job = limited([`canceled-${i}`], { signal: controller.signal });
    job.catch(() => {});
    canceled.push(job);
  }
  const last = limited(['last']);
  for (const controller of controllers) controller.abort();
  release();
  assert.equal(await first, 'first');
  assert.equal(await last, 'last', 'the live job behind the husks still runs');
  assert.deepEqual(calls, ['first', 'last'], 'no canceled job ran');
  const outcomes = await Promise.allSettled(canceled);
  assert.ok(outcomes.every((o) => o.status === 'rejected' && o.reason.name === 'AbortError'));
  // The compacted lane still accepts and runs new work.
  assert.equal(await limited(['after']), 'after');
});

test('canceled husks in one lane do not block the other lane staying busy', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = makeLimited(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const first = limited(['first'], { priorityLane: true });
  const controllers = [];
  const canceled = [];
  for (let i = 0; i < 1_100; i++) {
    const controller = new AbortController();
    controllers.push(controller);
    const job = limited([`canceled-${i}`], { signal: controller.signal });
    job.catch(() => {});
    canceled.push(job);
  }
  for (const controller of controllers) controller.abort();
  const jobs = [first];
  for (let i = 1; i <= 3; i++) jobs.push(limited([`priority-${i}`], { priorityLane: true }));
  jobs.push(limited(['normal']));
  release();
  await Promise.all(jobs);
  assert.deepEqual(calls, ['first', 'priority-1', 'priority-2', 'priority-3', 'normal']);
  const outcomes = await Promise.allSettled(canceled);
  assert.ok(outcomes.every((o) => o.status === 'rejected' && o.reason.name === 'AbortError'));
});
