'use strict';
// Concurrency limiter for upstream fetches (cap:
// config.upstreamConcurrency). Two lanes share it:
// limited(...args) runs fn(...args), reading
// { signal, priorityLane } from the last argument;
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
// Cancelled queued jobs leave husks (arguments and signal
// already dropped) that pump() prunes from both lanes' heads
// before every selection, so head husks in the lane not being
// selected from do not wait for that lane's turn. A husk
// behind a live head stays a shell until the head reaches
// it; removing it where it sits would be a linear scan per
// cancellation. Advancing resets a fully drained lane at
// once; otherwise it splices the consumed prefix only when
// the consumed count is at or past the threshold and at
// least half the queue: below the threshold, or while the
// consumed part is still the smaller half, the prefix
// stays retained.
// Threshold is a design choice.
const LANE_COMPACT_THRESHOLD_JOBS = 1_024;

// Live jobs beyond the cap queue without bound, oldest first
// within each lane (priority lane ahead, per the header):
// this limiter caps execution, not admission.
function limitConcurrency(fn, max) {
  let active = 0;
  let consecutivePriority = 0;
  const newLane = () => ({ queue: [], head: 0, live: 0 });
  const lanes = { priority: newLane(), normal: newLane() };

  const advanceLane = (lane) => {
    lane.queue[lane.head++] = null;
    // Fully drained: do not retain completed jobs/arguments.
    // Not pinned by a test, for the same reason as the
    // splice below: the queue length is internal, and the
    // only pin would be heap measurement.
    if (lane.head === lane.queue.length) {
      lane.queue.length = 0;
      lane.head = 0;
    } else if (lane.head >= LANE_COMPACT_THRESHOLD_JOBS && lane.head * 2 >= lane.queue.length) {
      // Not pinned by a test: the queue length is internal,
      // and the only pin would be heap measurement.
      lane.queue.splice(0, lane.head);
      lane.head = 0;
    }
  };

  const pruneLane = (lane) => {
    while (lane.head < lane.queue.length && lane.queue[lane.head].args === null) {
      advanceLane(lane);
    }
  };

  const pump = () => {
    while (active < max) {
      pruneLane(lanes.priority);
      pruneLane(lanes.normal);
      const priorityWaiting = lanes.priority.live > 0;
      const normalWaiting = lanes.normal.live > 0;
      if (!priorityWaiting && !normalWaiting) return;
      const usePriority =
        priorityWaiting &&
        (!normalWaiting || consecutivePriority < MAX_CONSECUTIVE_PRIORITY_JOBS);
      // Both heads were just pruned, so the head job is live.
      const lane = usePriority ? lanes.priority : lanes.normal;
      const job = lane.queue[lane.head];
      advanceLane(lane);
      lane.live--;
      consecutivePriority = usePriority && normalWaiting ? consecutivePriority + 1 : 0;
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

  return (...args) => {
    const { signal, priorityLane } = args.at(-1);
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const lane = priorityLane ? lanes.priority : lanes.normal;
      const job = { args, resolve, reject, signal, onAbort: () => {
        lane.live--;
        // The last waiting normal job leaving by cancellation
        // resets the starvation counter like none waiting at a
        // selection does: a normal job arriving later does not
        // inherit selections made while its predecessor waited.
        if (lane === lanes.normal && lane.live === 0) consecutivePriority = 0;
        // The husk stays until pump() prunes it from the lane
        // head (removing it here would be a linear scan), but
        // retains only the shell.
        job.reject(abortError());
        job.args = job.signal = job.onAbort = job.resolve = job.reject = null;
      } };
      signal.addEventListener('abort', job.onAbort, { once: true });
      lane.live++;
      lane.queue.push(job);
      pump();
    });
  };
}

module.exports = { limitConcurrency };
