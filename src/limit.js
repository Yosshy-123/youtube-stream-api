'use strict';
// Concurrency limiter for upstream fetches (cap:
// config.upstreamConcurrency). Two lanes share it:
// limited(args, { signal, priority }) runs fn(...args);
// priority jobs are selected ahead of queued normal jobs.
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
// Cancelled queued jobs leave husks pump() skips. A lane
// compacts at cancellation only once husks reach the threshold
// and outnumber live jobs; otherwise husks stay until pump()
// reaches them. takeNext splices the consumed prefix only when
// it both passes the threshold and is at least half the queue.
// Threshold is a design choice.
const LANE_COMPACT_THRESHOLD_JOBS = 1_024;

// Live jobs beyond the cap queue without bound, oldest first.
function limitConcurrency(fn, max) {
  let active = 0;
  let consecutivePriority = 0;
  const lanes = {
    priority: { queue: [], head: 0, live: 0, husks: 0 },
    normal: { queue: [], head: 0, live: 0, husks: 0 },
  };

  const compactLane = (lane) => {
    lane.queue = lane.queue.slice(lane.head).filter((job) => !job.canceled);
    lane.head = 0;
    lane.husks = 0;
  };

  const laneHasLive = (lane) => lane.live > 0;

  const takeNext = (lane) => {
    while (lane.head < lane.queue.length) {
      const job = lane.queue[lane.head];
      lane.queue[lane.head++] = null;
      if (lane.head >= LANE_COMPACT_THRESHOLD_JOBS && lane.head * 2 >= lane.queue.length) {
        lane.queue.splice(0, lane.head);
        lane.head = 0;
      }
      if (job.canceled) {
        lane.husks--;
        continue;
      }
      lane.live--;
      return job;
    }
    // Fully drained: do not retain completed jobs/arguments.
    if (lane.head === lane.queue.length) {
      lane.queue.length = 0;
      lane.head = 0;
    }
    return null;
  };

  const pump = () => {
    while (active < max) {
      const priorityWaiting = laneHasLive(lanes.priority);
      const normalWaiting = laneHasLive(lanes.normal);
      if (!normalWaiting) consecutivePriority = 0;
      if (!priorityWaiting && !normalWaiting) {
        takeNext(lanes.priority);
        takeNext(lanes.normal);
        return;
      }
      const usePriority =
        priorityWaiting &&
        (!normalWaiting || consecutivePriority < MAX_CONSECUTIVE_PRIORITY_JOBS);
      const job = takeNext(usePriority ? lanes.priority : lanes.normal);
      if (!job) continue;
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

  return (args, { signal, priority }) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const lane = priority ? lanes.priority : lanes.normal;
      const job = { args, resolve, reject, signal, onAbort: null, canceled: false, lane };
      job.onAbort = () => {
        job.canceled = true;
        job.lane.live--;
        // The husk stays until pump() reaches it or the lane
        // compacts (removing it here would be a linear scan), but
        // retains only the shell and lane.
        job.args = null;
        job.signal = null;
        job.onAbort = null;
        const rejectJob = job.reject;
        job.resolve = null;
        job.reject = null;
        job.lane.husks++;
        if (
          job.lane.husks >= LANE_COMPACT_THRESHOLD_JOBS &&
          job.lane.husks > job.lane.live
        ) {
          compactLane(job.lane);
        }
        rejectJob(abortError());
      };
      signal.addEventListener('abort', job.onAbort, { once: true });
      lane.live++;
      lane.queue.push(job);
      pump();
    });
}

module.exports = { limitConcurrency };
