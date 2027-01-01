'use strict';
// The refusal cooldown: after a refusal-dominated round
// (service.js tallies fresh refusals), session-replacement
// retries pause for a fixed window so rounds starting now do
// not each spend a retry loop. A window is fixed once started
// and never extended: extending it on every refusal-dominated
// round would let steady traffic (a fresh refusal each
// failure-window) postpone session replacement forever. A
// round meeting the conditions inside a running window
// changes nothing.
//
// The one exemption slot: the round that provisionally
// started the running window, exempt for its own retries.
// Only that round can hold it — a window is armed only when
// none is running, so no second round is exempt in the same
// window — and arming a later window replaces the slot (or
// leaves it empty), so the exemption never carries into it.
// A window armed at a round's end registers no exemption:
// that round has no retries left. The slot is also how a
// provisional window is told from a later one: it stands
// with the arming round while that window has been
// neither replaced nor cleared, so no generation number
// beside it is needed. Round numbers are never reused
// and a finished round never retries, so the slot naming
// a finished round exempts nothing.
//
// Fresh full-format-route successes are counted by recording
// sequence: a round during which the sequence moves must
// not arm. Clearing a running
// window additionally requires the success to have been
// fetched at/after the latest refusal-dominated evidence
// (recordSuccess): arming itself, or a later round judged
// refusal-dominated inside the window, whose evidence the
// running window would otherwise swallow. A success fetched
// before that moment still moves the sequence when recorded,
// and a provisional window with such later evidence stands
// (its exemption drops) even when its own final tally is
// not refusal-dominated.
const { nowMs } = require('./clock');

function createRefusalCooldown(cooldownMs) {
  let untilAt = 0; // when the window ends (0 = none)
  let dominatedAt = 0; // latest refusal-dominated evidence in it
  let exemptRound = null;
  let successSeq = 0;
  // Clearing the window drops the exemption with it: the slot
  // exempts its round from this window only.
  const clearWindow = () => {
    untilAt = 0;
    dominatedAt = 0;
    exemptRound = null;
  };
  return {
    blocks(round) {
      return nowMs() < untilAt && exemptRound !== round;
    },
    // round is the provisionally arming round, or null when
    // arming at a round's end; a window already running
    // stands, its slot unchanged. successSeqAtStart is the
    // recording sequence when a round ending now started:
    // a success recorded during it bars arming a new
    // window, but final refusal-dominated evidence inside
    // a running window is recorded either way — the success
    // may predate the window and not clear it, and the
    // evidence must not be swallowed with the arming.
    arm(round, successSeqAtStart = null) {
      const now = nowMs();
      if (now < untilAt) {
        // Arming at a round's end (round null) is final
        // refusal-dominated evidence inside the window; a
        // provisional arming attempt is not yet judged.
        if (round === null) dominatedAt = now;
        return;
      }
      if (round === null && successSeqAtStart !== null &&
          successSeq !== successSeqAtStart) return;
      exemptRound = round;
      dominatedAt = round === null ? now : 0;
      untilAt = now + cooldownMs;
    },
    // A provisional window whose final tally is not
    // refusal-dominated has no root left: the final result,
    // not the path to it, decides. Only the window that
    // round started is cleared (the slot invariant is stated
    // at the top; a merely expired window drops with its
    // slot the same way).
    clearProvisional(round, refusalDominated) {
      if (exemptRound !== round || refusalDominated) return;
      // Later refusal-dominated evidence stands on its own:
      // the window keeps running, without this round's
      // exemption.
      if (dominatedAt !== 0) exemptRound = null;
      else clearWindow();
    },
    // A fresh full-format-route success fetched at/after the latest
    // refusal-dominated evidence clears the window; the
    // recording sequence moves either way.
    // service.js decides whether the round's tally lets it
    // count as recovery at all.
    recordSuccess(freshFetchedAt) {
      // The window was armed at untilAt - cooldownMs. With
      // no window standing (untilAt 0, never armed or
      // already cleared) that moment is not in the future,
      // so the comparison clears an already-clear window:
      // no window, no exemption, nothing changes.
      if (freshFetchedAt >= Math.max(untilAt - cooldownMs, dominatedAt)) {
        clearWindow();
      }
      successSeq++;
    },
    successSeq: () => successSeq,
  };
}

module.exports = { createRefusalCooldown };
