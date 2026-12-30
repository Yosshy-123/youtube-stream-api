'use strict';
// Concurrency limiter tests: the cap, queueing, abort of queued
// jobs, and the priority lane.

const test = require('node:test');
const assert = require('node:assert/strict');
const { raceTimeout, realSleep, waitFor } = require('../test-helpers/common');
const { limitConcurrency } = require('../src/limit');

// The limiter requires a signal and lane; tests that do not
// exercise either pass neither, so the harness supplies a live
// signal and the normal lane.
const makeLimited = (fn, max) => {
  const limited = limitConcurrency(fn, max);
  // A stalled limiter must fail by name at once, not burn
  // the per-test timeout: every job here settles in well
  // under the bound when the limiter works.
  return (value, { signal = new AbortController().signal, priorityLane = false } = {}) =>
    raceTimeout(limited(value, { signal, priorityLane }), 5_000, () => {
      throw new Error(`limited job stalled: ${value}`);
    });
};

// A cap-1 limiter whose gated jobs ('first' by default,
// or the stated values) block until release() lets each
// through (release() alone: the first gated job); every
// job records its argument in calls and returns it. The
// stated values must be distinct -- each names one gate,
// so a repeat would share it -- and each gate is released
// once: releasing an unstated name throws instead of
// silently letting nothing through.
const gatedLimited = (...gated) => {
  if (gated.length === 0) gated = ['first'];
  const calls = [];
  const gates = new Map(gated.map((name) => [name, Promise.withResolvers()]));
  const limited = makeLimited(async (name) => {
    calls.push(name);
    if (gates.has(name)) await gates.get(name).promise;
    return name;
  }, 1);
  return { calls, limited, release: (name = gated[0]) => gates.get(name).resolve() };
};

// Queue count jobs to be canceled; abort() cancels them all
// when the caller chooses, relative to jobs queued behind them.
const queueCanceled = (limited, count) => {
  const controllers = Array.from({ length: count }, () => new AbortController());
  const canceled = controllers.map((controller, i) => {
    const job = limited(`canceled-${i}`, { signal: controller.signal });
    job.catch(() => {});
    return job;
  });
  return { canceled, abort: () => controllers.forEach((controller) => controller.abort()) };
};

test('never exceeds the cap, runs everything, preserves results', async () => {
  let active = 0;
  let maxActive = 0;
  const limited = makeLimited(async (n) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await realSleep(10);
    active--;
    return n * 2;
  }, 3);
  const results = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => limited(n)));
  assert.deepEqual(results, [2, 4, 6, 8, 10, 12, 14]);
  assert.equal(maxActive, 3);
});

test('rejections propagate and free the slot', async () => {
  const limited = makeLimited(async (n) => {
    if (n === 1) throw new Error('boom');
    return n;
  }, 1);
  await assert.rejects(() => limited(1), /boom/);
  assert.equal(await limited(2), 2);
});

test('a queued job whose signal aborts before it runs is discarded, never executed', async () => {
  const { calls, limited, release } = gatedLimited();
  const first = limited('first');
  const controller = new AbortController();
  // The queue-drop signal is named explicitly in the options
  // object, the last argument.
  const queued = limited('queued', { signal: controller.signal });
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
  await assert.rejects(() => limited('never', { signal: dead.signal }), { name: 'AbortError' });
  assert.deepEqual(calls, ['first']);
});

test('aborting a running job does not drop it or the job behind it', async () => {
  // Selection is the queue-drop boundary: once a job runs,
  // its signal aborting must not reject its caller (the job
  // itself owns abort from there) or corrupt the lane count
  // so the queued job behind it never runs.
  const { calls, limited, release } = gatedLimited();
  const controller = new AbortController();
  const first = limited('first', { signal: controller.signal });
  const second = limited('second');
  await waitFor(() => calls.length === 1, 'the first job to start');
  controller.abort();
  release();
  assert.equal(await first, 'first', 'the running job answers its caller');
  assert.equal(await second, 'second', 'the queued job still runs');
  assert.deepEqual(calls, ['first', 'second']);
});

test('many canceled queued jobs neither run nor block the job behind them', async () => {
  const { calls, limited, release } = gatedLimited();
  const first = limited('first');
  const { canceled, abort } = queueCanceled(limited, 50);
  const last = limited('last');
  abort();
  release();
  assert.equal(await first, 'first');
  assert.equal(await last, 'last');
  assert.deepEqual(calls, ['first', 'last'], 'canceled jobs never ran');
  const outcomes = await Promise.allSettled(canceled);
  assert.ok(outcomes.every((o) => o.status === 'rejected' && o.reason.name === 'AbortError'));
});

test('priority-lane jobs run ahead of queued normal jobs, inside the same cap', async () => {
  const { calls, limited, release } = gatedLimited();
  const jobs = [
    limited('first'),
    limited('normal-1'),
    limited('normal-2'),
    limited('fallback', { priorityLane: true }),
  ];
  release();
  await Promise.all(jobs);
  assert.deepEqual(calls, ['first', 'fallback', 'normal-1', 'normal-2']);
});

test('priority lane cannot starve normal jobs: four priority, then the oldest normal', async () => {
  const { calls, limited, release } = gatedLimited();
  const jobs = [limited('first'), limited('normal'), limited('normal-2')];
  for (let i = 1; i <= 10; i++) jobs.push(limited(`priority-${i}`, { priorityLane: true }));
  release();
  await Promise.all(jobs);
  // Selecting a normal job resets the count, so four more
  // priority jobs run before normal-2; without the reset
  // normal-2 would run at once and the priority lane
  // would starve behind the normal queue instead.
  assert.deepEqual(calls, [
    'first',
    'priority-1',
    'priority-2',
    'priority-3',
    'priority-4',
    'normal',
    'priority-5',
    'priority-6',
    'priority-7',
    'priority-8',
    'normal-2',
    'priority-9',
    'priority-10',
  ]);
});

test('priority selections with no normal job waiting do not count against a later normal job', async () => {
  const { calls, limited, release } = gatedLimited('first', 'priority-1');
  const jobs = [limited('first'), limited('priority-1', { priorityLane: true })];
  release();
  // priority-1 is selected with no normal job waiting, so
  // that selection does not count against the normal job
  // arriving while it runs: four more priority jobs run
  // ahead of it, not three.
  await waitFor(() => calls.includes('priority-1'), 'priority-1 to start');
  jobs.push(limited('normal'));
  for (let i = 2; i <= 6; i++) jobs.push(limited(`priority-${i}`, { priorityLane: true }));
  release('priority-1');
  await Promise.all(jobs);
  assert.deepEqual(calls, [
    'first', 'priority-1', 'priority-2', 'priority-3',
    'priority-4', 'priority-5', 'normal', 'priority-6',
  ]);
});

test('cancelling the last waiting normal job resets the priority counter', async () => {
  const { calls, limited, release } = gatedLimited('first', 'priority-1');
  const first = limited('first');
  const controller = new AbortController();
  const oldNormal = limited('old-normal', { signal: controller.signal });
  oldNormal.catch(() => {}); // asserted by its absence below
  const jobs = [first];
  for (let i = 1; i <= 5; i++) jobs.push(limited(`priority-${i}`, { priorityLane: true }));
  release();
  // priority-1 is selected while old-normal waits: the counter
  // stands at one when old-normal leaves by cancellation.
  await waitFor(() => calls.includes('priority-1'), 'priority-1 to start');
  controller.abort();
  jobs.push(limited('new-normal'));
  release('priority-1');
  await Promise.all(jobs);
  // new-normal does not inherit that selection: four more
  // priority jobs run ahead of it, not three.
  assert.deepEqual(calls, [
    'first',
    'priority-1',
    'priority-2',
    'priority-3',
    'priority-4',
    'priority-5',
    'new-normal',
  ]);
});

test('cancelling a priority job, or one normal job among others, keeps the priority counter', async () => {
  // The counter resets only when the last waiting normal
  // job leaves: a priority cancellation, and a normal
  // cancellation with another normal job still waiting,
  // both leave the selections already made counted against
  // the normal job that waits on.
  const run = async (cancelLane) => {
    const { calls, limited, release } = gatedLimited('first', 'priority-1');
    const controller = new AbortController();
    const jobs = [limited('first')];
    if (cancelLane === 'normal') {
      const canceled = limited('canceled-normal', { signal: controller.signal });
      canceled.catch(() => {}); // asserted by its absence below
    }
    jobs.push(limited('waiting-normal'));
    jobs.push(limited('priority-1', { priorityLane: true }));
    release();
    // priority-1 is selected while a normal job waits: the
    // counter stands at one when the cancellation lands.
    await waitFor(() => calls.includes('priority-1'), 'priority-1 to start');
    if (cancelLane === 'priority') {
      const canceled = limited('canceled-priority', {
        signal: controller.signal,
        priorityLane: true,
      });
      canceled.catch(() => {}); // asserted by its absence below
    }
    controller.abort();
    for (let i = 2; i <= 5; i++) jobs.push(limited(`priority-${i}`, { priorityLane: true }));
    release('priority-1');
    await Promise.all(jobs);
    return calls;
  };
  // Three more priority jobs run ahead of the waiting
  // normal job, not four: the selection made before the
  // cancellation still counts.
  const expected = [
    'first',
    'priority-1',
    'priority-2',
    'priority-3',
    'priority-4',
    'waiting-normal',
    'priority-5',
  ];
  assert.deepEqual(await run('priority'), expected, 'priority cancellation keeps the counter');
  assert.deepEqual(await run('normal'), expected, 'normal cancellation among others keeps the counter');
});

test('a queue past the compaction threshold keeps order and keeps working', async () => {
  const { calls, limited, release } = gatedLimited(0);
  const jobs = [limited(0)];
  for (let i = 1; i <= 1_100; i++) jobs.push(limited(i));
  release();
  const results = await Promise.all(jobs);
  assert.deepEqual(results, Array.from({ length: 1_101 }, (_, i) => i));
  assert.deepEqual(calls, results);
  // After the consumed prefix was compacted away, the lane still
  // accepts and runs new work.
  assert.equal(await limited(2_000), 2_000);
});

test('draining canceled husks past the threshold compacts the lane without losing live jobs', async () => {
  const { calls, limited, release } = gatedLimited();
  const first = limited('first');
  // Past the 1,024 husk threshold, with husks outnumbering the
  // live jobs behind them: draining the husks in pruneLane
  // compacts the consumed prefix away.
  const { canceled, abort } = queueCanceled(limited, 1_100);
  const last = limited('last');
  abort();
  release();
  assert.equal(await first, 'first');
  assert.equal(await last, 'last', 'the live job behind the husks still runs');
  assert.deepEqual(calls, ['first', 'last'], 'no canceled job ran');
  const outcomes = await Promise.allSettled(canceled);
  assert.ok(outcomes.every((o) => o.status === 'rejected' && o.reason.name === 'AbortError'));
  // The compacted lane still accepts and runs new work.
  assert.equal(await limited('after'), 'after');
});

test('canceled husks in one lane do not block the other lane staying busy', async () => {
  const { calls, limited, release } = gatedLimited();
  const first = limited('first', { priorityLane: true });
  const { canceled, abort } = queueCanceled(limited, 1_100);
  abort();
  const jobs = [first];
  for (let i = 1; i <= 3; i++) jobs.push(limited(`priority-${i}`, { priorityLane: true }));
  jobs.push(limited('normal'));
  release();
  await Promise.all(jobs);
  assert.deepEqual(calls, ['first', 'priority-1', 'priority-2', 'priority-3', 'normal']);
  const outcomes = await Promise.allSettled(canceled);
  assert.ok(outcomes.every((o) => o.status === 'rejected' && o.reason.name === 'AbortError'));
});
