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
  const finish = () => {
    clearTimeout(timer);
    res.removeListener('data', onData);
    res.removeListener('end', finish);
    res.removeListener('error', destroy);
  };
  const destroy = () => {
    finish();
    req.destroy();
  };
  const onData = (chunk) => {
    total += chunk.length;
    if (total > MAX_ERROR_BODY_BYTES) destroy();
  };
  const timer = setTimeout(destroy, DRAIN_GRACE_MS);
  // Unref'd: the socket being drained holds the process.
  timer.unref();
  res.on('data', onData);
  res.on('end', finish);
  // Swallow a late 'error' after finish (destroying the
  // request or a reset after a clean drain would crash).
  res.on('error', () => {});
  res.on('error', destroy);
}

module.exports = { drainErrorBody };
