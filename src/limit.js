'use strict';
// Concurrency limiter for upstream fetches: one shared egress
// and upstream make unbounded parallelism slower per fetch,
// while too low a cap serializes bursts. The cap is
// config.upstreamConcurrency.
//
// Two lanes share the cap. A job is priority when any argument
// is a non-null, non-AbortSignal object with priority === true
// (top-level arguments only; reading priority is unguarded.
// service.js marks fallbacks and retries finishing a round);
// priority jobs are selected ahead of queued normal jobs.
// Starvation bound: the counter increments per priority
// selection made while a normal job waits, and resets when a
// normal job is selected or a selection finds the normal lane
// empty. At MAX_CONSECUTIVE_PRIORITY with both lanes waiting,
// the next selection takes the oldest live normal job instead;
// running jobs are never
// preempted, and selections, not completions, are counted.
//
// Arguments pass to the wrapped function as given. The first
// AbortSignal argument is the queue-drop signal: aborting
// before pump() selects the job drops it unrun. Selection is
// the boundary -- pump() removes the listener and invokes the
// function on the next microtask, so an abort landing between
// selection and invocation does not stop the call; the
// function receives the signal and owns abort from there.

const { abortError } = require('./errors');

const MAX_CONSECUTIVE_PRIORITY = 4;
// Cancelled queued jobs leave husks pump() skips. A lane is
// compacted at cancellation time only once husks reach
// HUSK_COMPACT_THRESHOLD and outnumber its live jobs; below
// that, or behind many live jobs, husks are retained until
// pump() reaches them. The scan is amortized against the
// cancellations that made the husks.
const HUSK_COMPACT_THRESHOLD = 1_024;

// Live jobs beyond the cap queue without bound, oldest first per lane.
function limitConcurrency(fn, configuredMax) {
  // An invalid cap falls back to one job at a time rather than
  // wedging the queue; Infinity alone is unbounded.
  const max =
    configuredMax === Infinity
      ? Infinity
      : typeof configuredMax === 'number' && Number.isFinite(configuredMax) && configuredMax >= 1
        ? Math.floor(configuredMax)
        : 1;
  let active = 0;
  let consecutivePriority = 0;
  const lanes = {
    priority: { queue: [], head: 0, live: 0, husks: 0 },
    normal: { queue: [], head: 0, live: 0, husks: 0 },
  };

  const compactLane = (lane) => {
    lane.queue = lane.queue.slice(lane.head).filter((job) => job && !job.cancelled);
    lane.head = 0;
    lane.husks = 0;
  };

  const laneHasLive = (lane) => lane.live > 0;

  const takeNext = (lane) => {
    while (lane.head < lane.queue.length) {
      const job = lane.queue[lane.head];
      lane.queue[lane.head++] = null; // release the consumed slot at once
      if (lane.head > 1024 && lane.head * 2 >= lane.queue.length) {
        lane.queue.splice(0, lane.head);
        lane.head = 0;
      }
      if (job.cancelled || job.signal?.aborted) {
        if (job.cancelled) {
          if (lane.husks > 0) lane.husks--;
        } else {
          // Aborted without the queue-drop listener ever firing
          // (the signal was already aborted when it was added):
          // the job still counts as live, so settle it here or
          // pump() would spin on a lane that looks non-empty.
          lane.live--;
          if (job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
          job.reject(abortError());
        }
        continue;
      }
      lane.live--;
      return job;
    }
    // Fully drained: drop the consumed prefix instead of
    // retaining completed jobs and their arguments.
    if (lane.head === lane.queue.length && lane.head > 0) {
      lane.queue.length = 0;
      lane.head = 0;
    }
    return null;
  };

  const pump = () => {
    while (active < max) {
      const priorityWaiting = laneHasLive(lanes.priority);
      const normalWaiting = laneHasLive(lanes.normal);
      // No normal job waiting: nobody is being jumped, so the
      // starvation counter resets before this selection.
      if (!normalWaiting) consecutivePriority = 0;
      if (!priorityWaiting && !normalWaiting) {
        // Both lanes empty of live jobs: drain their husks now.
        takeNext(lanes.priority);
        takeNext(lanes.normal);
        return;
      }
      const usePriority =
        priorityWaiting &&
        (!normalWaiting || consecutivePriority < MAX_CONSECUTIVE_PRIORITY);
      const job = takeNext(usePriority ? lanes.priority : lanes.normal);
      if (!job) continue;
      consecutivePriority = usePriority && normalWaiting ? consecutivePriority + 1 : 0;
      // Selected: queue-drop ends here; fn runs next microtask even
      // if the signal aborts meanwhile, and owns abort from there.
      if (job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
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

  return (...args) =>
    new Promise((resolve, reject) => {
      const signal = args.find((a) => a instanceof AbortSignal) ?? null;
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const priority = args.some(
        (a) =>
          a !== null &&
          typeof a === 'object' &&
          !(a instanceof AbortSignal) &&
          a.priority === true
      );
      // Reading priority is unguarded, so a getter can abort the
      // signal mid-scan; re-check before queueing, or the job
      // would enter the lane already aborted with a listener
      // that never fires.
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const lane = priority ? lanes.priority : lanes.normal;
      const job = { args, resolve, reject, signal, onAbort: null, cancelled: false, lane };
      if (signal) {
        job.onAbort = () => {
          if (job.cancelled) return;
          job.cancelled = true;
          job.lane.live--;
          // The husk remains in its lane until pump() reaches it or the
          // lane compacts (removing it here would be a linear scan), but
          // retains only the job shell and its lane: arguments, signal
          // and callbacks are dropped now.
          job.args = null;
          job.signal = null;
          job.onAbort = null;
          const rejectJob = job.reject;
          job.resolve = null;
          job.reject = null;
          job.lane.husks++;
          if (
            job.lane.husks >= HUSK_COMPACT_THRESHOLD &&
            job.lane.husks > job.lane.live
          ) {
            compactLane(job.lane);
          }
          rejectJob(abortError());
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      lane.live++;
      lane.queue.push(job);
      pump();
    });
}

module.exports = { limitConcurrency };
