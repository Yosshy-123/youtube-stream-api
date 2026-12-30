'use strict';
// The internal clock: monotonic milliseconds, anchored at
// performance.timeOrigin so stamps keep the scale they
// have always had. Every stamp this code takes -- cache
// store/expiry, failure and body deadlines, session age,
// failure cooldown and background throttle, refusal
// cooldown and its evidence order, tombstone grace -- is
// a duration or an ordering inside this process, never a
// time stated outside it (the payload's expiresInSeconds
// is upstream's stated duration, returned as stated), so
// none of them reads the wall clock: a wall-clock rollback
// or forward jump neither stretches nor shortens a
// window, an age or a wait, and evidence order is the
// order events actually happened in. Stamps are not wall
// times and are never compared with Date.now().

// Integer milliseconds, as the stamps it replaces were.
const nowMs = () => Math.floor(performance.timeOrigin + performance.now());

module.exports = { nowMs };
