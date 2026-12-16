'use strict';
// Concurrency limiter for upstream fetches. Bursts of parallel videos
// share one egress proxy and one upstream; firing every player fetch at
// once makes each of them slower (handshake + proxy contention), while
// too low a cap serializes the burst. The cap itself is configured in
// config.js (upstreamConcurrency).
//
// Two queue lanes share the same cap. A job whose arguments carry a
// { priority: true } marker (service.js marks the IOS /
// IOS_PRODUCER fallbacks and session-refresh retries, which finish a
// round already in progress) runs ahead of queued normal jobs (new
// rounds' primaries). Starvation is bounded: once four priority jobs
// have run in a row while a normal job waits, the oldest normal job
// runs next, so a stream of fallbacks can delay a new round but
// never starve it. Only priority jobs that actually jumped a
// waiting normal job count toward the four: priority work that ran
// while the normal lane was empty delayed nobody, and the count
// resets whenever that lane is empty.
//
// The wrapped function receives its arguments unchanged. When an
// argument is an AbortSignal (the player fetch's client-disconnect
// signal), a job still waiting in the queue is dropped the moment
// the signal fires — it never runs, so a disconnected client spends
// no upstream fetch. A running job is the wrapped function's own
// responsibility to abort.

const { abortError } = require('./errors');

const MAX_CONSECUTIVE_PRIORITY = 4;
// Cancelled queued jobs leave husks pump() skips when it reaches
// them. While the cap is saturated pump() may not reach them for
// a long time, so a burst of disconnects could pile husks up
// without bound behind running jobs. Once a lane holds this many
// husks and they outnumber its live jobs, the lane is compacted
// on the spot; the scan is amortized against the cancellations
// that created the husks.
const HUSK_COMPACT_THRESHOLD = 1_024;

// Jobs beyond the cap wait in unbounded queues, oldest first per lane.
function limitConcurrency(fn, max) {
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
        if (job.cancelled && lane.husks > 0) lane.husks--;
        continue;
      }
      lane.live--;
      return job;
    }
    // Fully drained: drop the consumed prefix at once instead of
    // retaining completed jobs (and their arguments).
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
      // Nobody is being jumped while the normal lane is empty
      // (including a waiting normal job that cancelled): the
      // starvation count starts over.
      if (!normalWaiting) consecutivePriority = 0;
      if (!priorityWaiting && !normalWaiting) {
        // Drain husks so cancelled jobs do not accumulate.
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
      // Running now: queue-drop no longer applies.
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
      const lane = priority ? lanes.priority : lanes.normal;
      const job = { args, resolve, reject, signal, onAbort: null, cancelled: false, lane };
      if (signal) {
        job.onAbort = () => {
          if (job.cancelled) return;
          job.cancelled = true;
          job.lane.live--;
          // The job stays in its lane until pump() reaches it
          // (removing it here would be a linear scan), but it must
          // not retain anything meanwhile: drop the arguments (the
          // session/cookie they carried), the signal and the
          // promise callbacks, leaving an empty husk pump() skips.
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
