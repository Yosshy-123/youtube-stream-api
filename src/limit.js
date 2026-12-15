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

const { httpError, abortError } = require('./errors');

// maxQueue is the caller's explicit bound on waiting jobs; omitting
// it means the queue is unbounded.
function limitConcurrency(fn, max, maxQueue) {
  let active = 0;
  const queue = []; // waiting jobs only, oldest first

  const pump = () => {
    while (active < max && queue.length > 0) {
      const job = queue.shift();
      if (job.signal?.aborted) {
        job.reject(abortError());
        continue;
      }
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
      if (active >= max && maxQueue !== undefined && queue.length >= maxQueue) {
        reject(httpError(503, 'upstream queue full', { 'Retry-After': '1' }));
        return;
      }
      const job = { args, resolve, reject, signal, onAbort: null };
      if (signal) {
        job.onAbort = () => {
          const i = queue.indexOf(job);
          if (i === -1) return; // already running or settled
          queue.splice(i, 1);
          reject(abortError());
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      queue.push(job);
      pump();
    });
}

module.exports = { limitConcurrency };
