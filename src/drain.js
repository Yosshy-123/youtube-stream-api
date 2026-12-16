'use strict';
// Draining a non-200 upstream response body so its keep-alive
// socket can be reused instead of destroyed. The error itself is
// reported to the caller at once; the drain runs behind it, under
// two bounds: at most MAX_ERROR_BODY_BYTES are read, and the whole
// drain gets a short grace period. A body that ends inside both
// bounds leaves the socket clean for the agent's pool (Node returns
// it there itself once the response ends); a body past either
// bound destroys the request, so a trickling or unbounded error
// body never holds a pooled socket hostage.

const MAX_ERROR_BODY_BYTES = 65_536; // 64KiB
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
    // Nobody reads this response any more, and destroying the
    // request (or a late socket reset after a clean drain) can
    // surface as an error on it: swallow it rather than crash on
    // an unlistened error event.
    res.on('error', () => {});
    if (destroy) {
      try {
        req.destroy(new Error('upstream error body not drained'));
      } catch {
        // Already gone; there is no socket left to protect.
      }
    }
  };
  const onData = (chunk) => {
    total += chunk.length;
    if (total > MAX_ERROR_BODY_BYTES) finish(true);
  };
  const onEnd = () => finish(false);
  const onError = () => finish(true);
  const timer = setTimeout(() => finish(true), DRAIN_GRACE_MS);
  timer.unref();
  res.on('data', onData);
  res.on('end', onEnd);
  res.on('error', onError);
  res.resume();
}

module.exports = { drainErrorBody };
