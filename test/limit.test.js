'use strict';
// Concurrency limiter tests: the cap, queueing, abort of queued
// jobs, and the priority lane.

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
  const results = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => limited([n])));
  assert.deepEqual(results, [2, 4, 6, 8, 10, 12, 14]);
  assert.equal(maxActive, 3);
});

test('rejections propagate and free the slot', async () => {
  const limited = limitConcurrency(async (n) => {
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
  const limited = limitConcurrency(async (name) => {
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
  await assert.rejects(() => limited(['never'], { signal: dead.signal }), (e) => e.name === 'AbortError');
  assert.deepEqual(calls, ['first']);
});

test('many cancelled queued jobs neither run nor block the job behind them', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = limitConcurrency(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const first = limited(['first']);
  const controllers = [];
  const cancelled = [];
  for (let i = 0; i < 50; i++) {
    const controller = new AbortController();
    controllers.push(controller);
    const job = limited([`cancelled-${i}`], { signal: controller.signal });
    job.catch(() => {});
    cancelled.push(job);
  }
  const last = limited(['last']);
  for (const controller of controllers) controller.abort();
  release();
  assert.equal(await first, 'first');
  assert.equal(await last, 'last');
  assert.deepEqual(calls, ['first', 'last'], 'cancelled jobs never ran');
  const outcomes = await Promise.allSettled(cancelled);
  assert.ok(outcomes.every((o) => o.status === 'rejected' && o.reason.name === 'AbortError'));
});

test('priority jobs run ahead of queued normal jobs, inside the same cap', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = limitConcurrency(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const jobs = [
    limited(['first']),
    limited(['normal-1']),
    limited(['normal-2']),
    limited(['fallback'], { priority: true }),
  ];
  release();
  await Promise.all(jobs);
  assert.deepEqual(calls, ['first', 'fallback', 'normal-1', 'normal-2']);
});

test('priority lane cannot starve normal jobs: four priority, then the oldest normal', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = limitConcurrency(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const jobs = [limited(['first']), limited(['normal'])];
  for (let i = 1; i <= 6; i++) jobs.push(limited([`priority-${i}`], { priority: true }));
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

test('a queued priority job whose signal aborts is discarded like any other', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = limitConcurrency(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const first = limited(['first']);
  const controller = new AbortController();
  const queued = limited(['fallback'], { signal: controller.signal, priority: true });
  queued.catch(() => {});
  const normal = limited(['normal']);
  controller.abort();
  release();
  assert.equal(await first, 'first');
  assert.equal(await normal, 'normal');
  await assert.rejects(queued, (e) => e.name === 'AbortError');
  assert.deepEqual(calls, ['first', 'normal']);
});

test('priority jobs that ran with no normal job waiting do not count toward starvation', async () => {
  const calls = [];
  const gates = new Map();
  const limited = limitConcurrency(async (name) => {
    calls.push(name);
    if (gates.has(name)) await gates.get(name);
    return name;
  }, 1);
  const hold = (name) => {
    let release;
    gates.set(name, new Promise((r) => (release = r)));
    return release;
  };
  // Four priority jobs jump nobody: the normal lane is empty.
  const release1 = hold('gate-1');
  const early = [limited(['gate-1'])];
  for (let i = 1; i <= 4; i++) early.push(limited([`early-priority-${i}`], { priority: true }));
  release1();
  await Promise.all(early);
  // A normal job arriving afterwards must not jump the next
  // priority job on the early jobs' account.
  const release2 = hold('gate-2');
  const round = [limited(['gate-2']), limited(['normal']), limited(['priority-next'], { priority: true })];
  release2();
  await Promise.all(round);
  assert.deepEqual(calls.slice(-3), ['gate-2', 'priority-next', 'normal']);
});

test('the starvation count resets when the waiting normal job cancels', async () => {
  const calls = [];
  const gates = new Map();
  const limited = limitConcurrency(async (name) => {
    calls.push(name);
    if (gates.has(name)) await gates.get(name);
    return name;
  }, 1);
  const hold = (name) => {
    let release;
    gates.set(name, new Promise((r) => (release = r)));
    return release;
  };
  const release1 = hold('gate-1');
  const releaseP4 = hold('priority-4');
  const controller = new AbortController();
  const jobs = [limited(['gate-1']), limited(['normal-gone'], { signal: controller.signal })];
  for (let i = 1; i <= 4; i++) jobs.push(limited([`priority-${i}`], { priority: true }));
  jobs.forEach((j) => j.catch(() => {}));
  release1();
  // Wait until the fourth priority job is running (the count is
  // at four), then cancel the normal job it was jumping.
  const deadline = Date.now() + 10_000;
  while (!calls.includes('priority-4') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1));
  }
  assert.ok(calls.includes('priority-4'));
  controller.abort();
  releaseP4();
  await Promise.allSettled(jobs);
  // The count built up against the cancelled job must not make
  // the next normal job jump the next priority job.
  const release2 = hold('gate-2');
  const round = [limited(['gate-2']), limited(['normal-next']), limited(['priority-next'], { priority: true })];
  release2();
  await Promise.all(round);
  assert.deepEqual(calls.slice(-3), ['gate-2', 'priority-next', 'normal-next']);
});

test('a queue past the compaction threshold keeps order and keeps working', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = limitConcurrency(async (n) => {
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

test('a burst of cancelled queued jobs is swept, and live work behind them still runs', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = limitConcurrency(async (n) => {
    calls.push(n);
    if (n === 0) await gate;
    return n;
  }, 1);
  const blocker = limited([0]);
  // Far past the husk-compaction threshold, all cancelled while
  // the cap is saturated: their husks must not pile up behind
  // the running job or delay the live job queued after them.
  const controllers = [];
  const cancelled = [];
  for (let i = 1; i <= 3_000; i++) {
    const controller = new AbortController();
    controllers.push(controller);
    cancelled.push(
      limited([i], { signal: controller.signal }).then(
        () => 'ran',
        (e) => e.name
      )
    );
  }
  const live = limited([9_999]);
  for (const controller of controllers) controller.abort();
  assert.deepEqual(await Promise.all(cancelled), Array(3_000).fill('AbortError'));
  release();
  assert.equal(await blocker, 0);
  assert.equal(await live, 9_999);
  assert.deepEqual(calls, [0, 9_999], 'cancelled jobs never executed');
  assert.equal(await limited([10_000]), 10_000, 'the lane keeps working after the sweep');
});

test('an invalid cap falls back to one at a time instead of wedging', async () => {
  for (const max of [NaN, 0, -3, '12', undefined]) {
    let active = 0;
    let maxActive = 0;
    const limited = limitConcurrency(async (n) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return n;
    }, max);
    assert.deepEqual(await Promise.all([limited([1]), limited([2])]), [1, 2], String(max));
    assert.equal(maxActive, 1, String(max));
  }
});

test('a priority getter that aborts the signal while options are read rejects instead of wedging the lane', async () => {
  const calls = [];
  const limited = limitConcurrency(async (name) => {
    calls.push(name);
    return name;
  }, 1);
  const controller = new AbortController();
  // Destructuring the options is unguarded: the priority getter
  // aborts the queue signal while it is read, and the
  // already-aborted check after that read must refuse the job
  // instead of queueing it behind a listener that never fires.
  const options = {
    signal: controller.signal,
    get priority() {
      controller.abort();
      return true;
    },
  };
  await assert.rejects(
    () => limited(['never'], options),
    (e) => e.name === 'AbortError'
  );
  assert.deepEqual(calls, [], 'the aborted job never ran');
  // The lane is not wedged by a phantom live job.
  assert.equal(await limited(['after']), 'after');
  assert.deepEqual(calls, ['after']);
});

test('a job queued already-aborted is settled by selection, not spun on', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const limited = limitConcurrency(async (name) => {
    calls.push(name);
    if (name === 'first') await gate;
    return name;
  }, 1);
  const first = limited(['first']);
  const controller = new AbortController();
  // The queue-drop listener never registers and the signal is
  // aborted before the job reaches the lane: selection itself
  // must settle it and stop counting it as live.
  controller.signal.addEventListener = () => controller.abort();
  const queued = limited(['queued'], { signal: controller.signal });
  queued.catch(() => {});
  const behind = limited(['behind']);
  release();
  assert.equal(await first, 'first');
  assert.equal(await behind, 'behind');
  await assert.rejects(queued, (e) => e.name === 'AbortError');
  assert.deepEqual(calls, ['first', 'behind']);
  assert.equal(await limited(['after']), 'after', 'the lane keeps working');
});
