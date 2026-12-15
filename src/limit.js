'use strict';
// Concurrency limiter for upstream fetches. Bursts of parallel videos
// share one egress proxy and one upstream; firing every player fetch at
// once makes each of them slower (handshake + proxy contention), while
// too low a cap serializes the burst. Cap 12 is the measured knee
// for 20-video bursts (8 has a bad tail, 16 is no better, 24 worse).
//
// The wrapped function receives its arguments unchanged. When the
// last argument is an AbortSignal (the player fetch's client-
// disconnect signal), a job still waiting in the queue is dropped
// the moment the signal fires — it never runs, so a disconnected
// client spends no upstream fetch. A running job is the wrapped
// function's own responsibility to abort.

const { abortError } = require('./errors');

// Jobs beyond the cap wait in an unbounded queue, oldest first.
function limitConcurrency(fn, max) {
  let active = 0;
  const queue = []; // waiting jobs, oldest first; consumed via head
  let head = 0;

  const pump = () => {
    while (active < max && head < queue.length) {
      const job = queue[head++];
      if (head > 1024 && head * 2 >= queue.length) {
        queue.splice(0, head);
        head = 0;
      }
      if (job.cancelled || job.signal?.aborted) continue;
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
      const last = args[args.length - 1];
      const signal = last instanceof AbortSignal ? last : null;
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const job = { args, resolve, reject, signal, onAbort: null, cancelled: false };
      if (signal) {
        job.onAbort = () => {
          if (job.cancelled) return;
          job.cancelled = true;
          job.args = null; // release the session/cookie it carried
          reject(abortError());
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      queue.push(job);
      pump();
    });
}

module.exports = { limitConcurrency };
