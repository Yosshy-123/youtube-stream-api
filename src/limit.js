'use strict';
// Concurrency limiter for upstream fetches (cap:
// config.upstreamConcurrency). Two lanes share it:
// limited(args, { signal, priorityLane }) runs fn(...args);
// priority-lane jobs are selected ahead of queued normal jobs.
//
// Starvation bound: the counter increments per priority
// selection while a normal job waits, and resets when a normal
// job is selected or none waits. At the bound with both lanes
// waiting, the next selection takes the oldest live normal
// job. Selections, not completions, are counted; running jobs
// are never preempted.
//
// The options signal is the queue-drop signal: aborting before
// selection drops the job unrun. Selection is the boundary —
// pump() removes the listener and invokes fn on the next
// microtask, so an abort in between does not stop the call;
// fn receives the signal among its arguments (the caller puts
// it there) and owns abort from there.

const { abortError } = require('./errors');

// Starvation bound; design choice.
const MAX_CONSECUTIVE_PRIORITY_JOBS = 4;
// Cancelled queued jobs leave husks pump() prunes from both
// lanes' heads before every selection, so husks in the lane
// not being selected from do not accumulate while the other
// lane stays busy. Advancing splices the consumed prefix only
// when it both passes the threshold and is at least half the
// queue, so a long queue does not retain its consumed prefix.
// Threshold is a design choice.
const LANE_COMPACT_THRESHOLD_JOBS = 1_024;

// Live jobs beyond the cap queue without bound, oldest first.
function limitConcurrency(fn, max) {
  let active = 0;
  let consecutivePriority = 0;
  const lanes = {
    priority: { queue: [], head: 0, live: 0 },
    normal: { queue: [], head: 0, live: 0 },
  };

  const laneHasLive = (lane) => lane.live > 0;

  const advanceLane = (lane) => {
    lane.queue[lane.head++] = null;
    if (lane.head >= LANE_COMPACT_THRESHOLD_JOBS && lane.head * 2 >= lane.queue.length) {
      lane.queue.splice(0, lane.head);
      lane.head = 0;
    }
    // Fully drained: do not retain completed jobs/arguments.
    if (lane.head === lane.queue.length) {
      lane.queue.length = 0;
      lane.head = 0;
    }
  };

  const pruneLane = (lane) => {
    while (lane.head < lane.queue.length && lane.queue[lane.head].canceled) {
      advanceLane(lane);
    }
  };

  const takeNext = (lane) => {
    pruneLane(lane);
    const job = lane.queue[lane.head];
    advanceLane(lane);
    lane.live--;
    return job;
  };

  const pump = () => {
    while (active < max) {
      pruneLane(lanes.priority);
      pruneLane(lanes.normal);
      const priorityWaiting = laneHasLive(lanes.priority);
      const normalWaiting = laneHasLive(lanes.normal);
      if (!normalWaiting) consecutivePriority = 0;
      if (!priorityWaiting && !normalWaiting) return;
      const usePriority =
        priorityWaiting &&
        (!normalWaiting || consecutivePriority < MAX_CONSECUTIVE_PRIORITY_JOBS);
      const job = takeNext(usePriority ? lanes.priority : lanes.normal);
      consecutivePriority = usePriority && normalWaiting ? consecutivePriority + 1 : 0;
      // Queue-drop ends at selection (see header).
      job.signal.removeEventListener('abort', job.onAbort);
      active++;
      Promise.resolve()
        .then(() => fn(...job.args))
        .then(job.resolve, job.reject)
        .finally(() => {
          active--;
          pump();
        });
    }
  };

  return (args, { signal, priorityLane }) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const lane = priorityLane ? lanes.priority : lanes.normal;
      const job = { args, resolve, reject, signal, onAbort: null, canceled: false };
      job.onAbort = () => {
        job.canceled = true;
        lane.live--;
        // The husk stays until pump() prunes it from the lane
        // head (removing it here would be a linear scan), but
        // retains only the shell.
        job.args = null;
        job.signal = null;
        job.onAbort = null;
        const rejectJob = job.reject;
        job.resolve = null;
        job.reject = null;
        rejectJob(abortError());
      };
      signal.addEventListener('abort', job.onAbort, { once: true });
      lane.live++;
      lane.queue.push(job);
      pump();
    });
}

module.exports = { limitConcurrency };
