'use strict';
// Drain a non-200 upstream body in the background so its socket
// can return to the keep-alive pool. Past either bound (bytes
// read, grace period) the request is destroyed instead, so a
// trickling body cannot hold a pooled socket. Both bounds are
// design choices.
const MAX_ERROR_BODY_BYTES = 64 * 1_024;
const DRAIN_GRACE_MS = 100;

function drainErrorBody(res, req) {
  let total = 0;
  let settled = false;
  const finish = (destroy) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    res.removeListener('data', onData);
    res.removeListener('end', onEnd);
    res.removeListener('error', onError);
    // Destroying the request, or a late reset after a clean
    // drain, can surface here; swallow it (unlistened 'error'
    // would crash the process).
    res.on('error', () => {});
    if (destroy) req.destroy(new Error('upstream error body not drained'));
  };
  const onData = (chunk) => {
    total += chunk.length;
    if (total > MAX_ERROR_BODY_BYTES) finish(true);
  };
  const onEnd = () => finish(false);
  const onError = () => finish(true);
  const timer = setTimeout(() => finish(true), DRAIN_GRACE_MS);
  // Unref'd: the socket being drained holds the process.
  timer.unref();
  res.on('data', onData);
  res.on('end', onEnd);
  res.on('error', onError);
  res.resume();
}

module.exports = { drainErrorBody };
