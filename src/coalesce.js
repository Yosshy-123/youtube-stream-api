'use strict';
// Concurrent callers for one video share a round; it aborts
// only when the last subscriber disconnects. A started
// round aborted that way leaves a tombstone: unless the
// cap evicts it, the next round waits for both the grace
// and the unwinding, so a disconnect-and-retry cannot
// spend a second upstream round beside the first. A round
// aborted while still waiting out an earlier tombstone
// adds none; that tombstone stands until the cap evicts
// it, its cleanup deletes it, or a round that waited it
// out does. Either grace timer (cleanup, or a waiting
// round's sleep, which does not re-check readyAt) can
// fire about a millisecond before the grace ends, so a
// wait can end that early, and a disconnect after an
// early cleanup deletion likewise adds no tombstone.

const { abortError } = require('./errors');
const { nowMs } = require('./clock');
const { raceAbort, sleep } = require('./async');

// Tombstone grace/cap (design choices); past the cap the
// oldest tombstone leaves the map, so no later round waits
// on it -- a round already waiting keeps the object it
// captured and still waits it out. Leaving the map also
// cancels its cleanup timer (or keeps it from being armed),
// so cleanup timers stay within the cap too instead of
// holding evicted tombstones for the rest of the grace.
const TOMBSTONE_GRACE_MS = 1_000;
const TOMBSTONE_MAX_ENTRIES = 1_000;

function createCoalescer(runOnce) {
  const inflight = new Map();
  const tombstones = new Map();
  const dropTombstone = (tid, tombstone) => {
    if (tombstones.get(tid) !== tombstone) return;
    tombstones.delete(tid);
    clearTimeout(tombstone.cleanupTimer);
  };

  return function getCoalesced(id, { signal }) {
    if (signal.aborted) return Promise.reject(abortError());
    let entry = inflight.get(id);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, subscribers: 0, started: false, promise: null };
      const tombstone = tombstones.get(id);
      const run = async () => {
        if (tombstone) {
          const waitMs = tombstone.readyAt - nowMs();
          if (waitMs > 0) await sleep(waitMs, controller.signal);
          await raceAbort(tombstone.settledPromise, controller.signal);
          dropTombstone(id, tombstone);
        }
        entry.started = true;
        return runOnce(id, controller.signal);
      };
      // Settlement removes the entry from the map before
      // any subscriber's release runs: a release is a
      // finally on raceAbort(entry.promise), and this
      // finally is what settles entry.promise. So at a
      // release, the entry standing in the map is exactly
      // a round that has not settled and whose last
      // subscriber is leaving, and no settled flag is
      // needed to tell the two apart.
      entry.promise = run().finally(() => {
        if (inflight.get(id) === entry) inflight.delete(id);
      });
      inflight.set(id, entry);
    }
    entry.subscribers++;
    const release = () => {
      entry.subscribers--;
      if (entry.subscribers === 0 && inflight.get(id) === entry) {
        // Still the standing entry: it leaves the map only
        // here or at settlement, and a successor is created
        // only once it has left, so deleting by id removes
        // this entry, never a successor.
        inflight.delete(id);
        if (entry.started) {
          // No tombstone for this id stands here: a started
          // round waited out any earlier one, which was
          // deleted before it started -- by the round
          // itself or by that tombstone's cleanup -- and no
          // other round for the id runs beside this one, so
          // the set lands as the newest entry.
          const tombstone = {
            readyAt: nowMs() + TOMBSTONE_GRACE_MS,
            // The waiter reads no value from it, so the
            // settled payload is dropped rather than held
            // for the grace.
            settledPromise: entry.promise.then(
              () => undefined,
              () => undefined
            ),
            cleanupTimer: null,
          };
          tombstones.set(id, tombstone);
          if (tombstones.size > TOMBSTONE_MAX_ENTRIES) {
            const [[oldestId, evicted]] = tombstones;
            // Null while the evicted round is still
            // unwinding: its settlement then arms no timer
            // (below), so either way no cleanup timer
            // outlives the eviction.
            dropTombstone(oldestId, evicted);
          }
          // Drop once grace has elapsed and the round has
          // settled, waiting round or not: a waiter captured
          // this tombstone and waits out readyAt and
          // settledPromise itself, so this deletion landing
          // before its sleep ends does not shorten its wait.
          // Unref'd: cleanup need not keep the process alive
          // for a tombstone nobody waits on. A round still
          // sleeping out the grace holds the process with
          // its own ref'd sleep timer; this timer arms only
          // once the unwinding settles, which also ends a
          // waiter's settledPromise wait -- and that wait,
          // after the sleep and before settlement, stands
          // with no timer armed on either side.
          const cleanup = () => dropTombstone(id, tombstone);
          tombstone.settledPromise.then(() => {
            // Evicted while unwinding: no map entry stands
            // for this timer to drop, and arming one would
            // hold the tombstone past the cap.
            if (tombstones.get(id) !== tombstone) return;
            const remaining = tombstone.readyAt - nowMs();
            if (remaining <= 0) cleanup();
            else tombstone.cleanupTimer = setTimeout(cleanup, remaining).unref();
          });
        }
        entry.controller.abort();
      }
    };
    // Release rides raceAbort's settlement, not the
    // round's: on disconnect raceAbort rejects while the
    // round still runs, so the last subscriber's release
    // aborts it and leaves the tombstone; on the round's
    // own settlement, entry.promise's finally above has
    // already removed the entry, so release finds no
    // standing entry and adds no tombstone.
    return raceAbort(entry.promise, signal).finally(release);
  };
}

module.exports = { createCoalescer };
