'use strict';
// The abort-aware waits app.js, service.js, route.js and
// coalesce.js share.
// Callers synchronously guarantee raceAbort/raceAbortTimeout/sleep
// a live signal.

const { abortError } = require('./errors');

// A disconnect does not wait; shared work continues for others.
function raceAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    const done = (settle) => (value) => {
      signal.removeEventListener('abort', onAbort);
      settle(value);
    };
    promise.then(done(resolve), done(reject));
  });
}

// raceAbort with a wait bound: null when the bound passes
// first, the promise's own settlement otherwise, abort as
// raceAbort. The bound abandons only the wait; the promise
// itself runs on for whoever else holds it.
function raceAbortTimeout(promise, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    // Ref'd, as sleep's timer is: an awaited wait must
    // settle even if nothing else holds the process.
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(null);
    }, timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    const done = (settle) => (value) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      settle(value);
    };
    promise.then(done(resolve), done(reject));
  });
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    // Ref'd: an awaited wait must settle even if nothing else
    // holds the process (contrast the unref'd background timers).
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

module.exports = { raceAbort, raceAbortTimeout, sleep };
