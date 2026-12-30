'use strict';
// The one in-memory TTL cache behind all three stores: the
// fetch-result cache and the failure cache (service.js) and
// the serialized-body cache (app.js). Least-recently-used
// (Map insertion order), bounded by entry count and a
// counted-size budget; the budget bounds the charge below,
// not retained heap. Nothing sweeps on a timer.
//
// One disposition in every store: expired entries sweep at
// every insertion, and at a recharge that passes the
// standing-value and whole-budget checks below. The sweep
// is whole-store, bounded by the entry-count cap; no expiry
// index is kept beside the entries. An entry
// already expired at insertion, or charged over the whole
// budget, is not stored and evicts no live entry, not even a
// standing entry for its own key; otherwise coldest live
// entries go until both bounds hold. set() still reports
// an unstored entry's would-be expiry, and whether it was
// stored.
//
// An entry states its store time and one of the two expiry
// forms the stores use: a per-entry TTL under a cache-wide
// TTL, which caps it and never extends it (the fetch-result
// cache), or an absolute expiry (the failure and body
// caches, which have no cache-wide TTL). The order
// value (the store time unless the caller states a sequence)
// is the late-landing guard: an entry whose order does not
// pass the standing entry's does not replace it — a
// late-landing older round must not overwrite a newer
// standing entry, and an equal order does not replace either.
// The one exception is the standing value itself restated
// with a different expiry (the failure cache's gone-window
// judgment): it replaces, and moves to newest. A
// restatement never lowers the standing order: restated
// at an older order, the entry keeps the order it already
// passed with, so a different value ordered between the
// two still does not replace it. The same
// value restated at the same expiry with an order that does
// not pass the standing entry's is reported as standing,
// without churning recency; a charge stated with that
// restatement is not re-read — a changed retained form
// recharges through recharge() below. A passing order
// replaces as a newer store.
//
// Counted size, one definition for every store: an entry
// charges its key's length plus the charge of chargeValue,
// where chargeValue defaults to the value and a caller whose
// retained form differs from its value states it (the failure
// cache charges its retained strings, the body cache its
// retained buffers). The charge counts every node
// occurrence — string, Buffer, container or scalar, shared
// references per occurrence — at the same fixed charge, plus
// a string's length in UTF-16 code units (String.length, not
// bytes) or a Buffer's actual byte length; object keys charge
// by length only. The fixed charge is a design choice: it
// keeps a container- or scalar-heavy value with almost no
// string text from being charged near zero. It is an
// estimate, not a heap measurement — a long two-byte string
// retains about twice its charged length — and not a heap
// guarantee; budgets are in these counted units, never
// called bytes. Values are acyclic: internal producers build
// JSON-shaped data and arrays of retained forms, so no cycle
// detection is paid for here.
const { nowMs } = require('./clock');

const NODE_CHARGE = 128;
function entryCharge(key, value) {
  let total = key.length;
  const stack = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    total += NODE_CHARGE;
    if (typeof v === 'string' || Buffer.isBuffer(v)) {
      total += v.length;
    } else if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
    } else if (v !== null && typeof v === 'object') {
      for (const field in v) {
        total += field.length;
        stack.push(v[field]);
      }
    }
  }
  return total;
}
function createTtlCache({ ttlMs, maxEntries, maxCharge }) {
  const entries = new Map(); // key -> { storedAt, expiresAt, order, value, charge }
  let totalCharge = 0;
  const remove = (key) => {
    const hit = entries.get(key);
    if (hit) {
      totalCharge -= hit.charge;
      entries.delete(key);
    }
  };
  const sweep = (now) => {
    entries.forEach((entry, key) => {
      if (now >= entry.expiresAt) remove(key);
    });
  };
  const enforceBounds = () => {
    while (entries.size > maxEntries || totalCharge > maxCharge) {
      remove(entries.keys().next().value);
    }
  };
  const live = (key) => {
    const hit = entries.get(key);
    if (!hit) return undefined;
    if (nowMs() >= hit.expiresAt) {
      remove(key);
      return undefined;
    }
    return hit;
  };
  const view = (hit) => ({
    value: hit.value,
    storedAt: hit.storedAt,
    expiresAt: hit.expiresAt,
  });
  return {
    getEntry(key) {
      const hit = live(key);
      if (!hit) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return view(hit);
    },
    peekEntry(key) {
      const hit = live(key);
      return hit ? view(hit) : undefined;
    },
    set(key, value, { storedAt, ttlMs: entryTtlMs, expiresAt: statedExpiry, order, chargeValue }) {
      const expiresAt = statedExpiry ?? storedAt + Math.min(ttlMs, entryTtlMs);
      const entryOrder = order ?? storedAt;
      const now = nowMs();
      sweep(now);
      if (expiresAt <= now) return { expiresAt, stored: false };
      const standing = entries.get(key);
      if (standing && standing.order >= entryOrder) {
        if (standing.value !== value) return { expiresAt, stored: false };
        if (standing.expiresAt === expiresAt) return { expiresAt, stored: true };
      }
      const charge = entryCharge(key, chargeValue ?? value);
      if (charge > maxCharge) return { expiresAt, stored: false };
      remove(key);
      entries.set(key, {
        storedAt,
        expiresAt,
        order: Math.max(standing?.order ?? entryOrder, entryOrder),
        value,
        charge,
      });
      totalCharge += charge;
      enforceBounds();
      return { expiresAt, stored: entries.get(key)?.value === value };
    },
    // Recharge the standing entry for a changed retained
    // form (the body cache's lazily made gzipped form).
    // Reports false, changing nothing (and sweeping
    // nothing), when the entry is not the standing value
    // or the new charge exceeds the whole budget.
    // Otherwise expired entries sweep before bounds evict,
    // so an expired entry's charge cannot evict a live
    // one — and the report is whether this entry is still
    // standing afterwards: the sweep may take it as
    // expired, and bounds may evict it as the coldest, in
    // which case the caller must not keep the new form as
    // charged.
    recharge(key, value, chargeValue) {
      const hit = entries.get(key);
      if (!hit || hit.value !== value) return false;
      const charge = entryCharge(key, chargeValue);
      if (charge > maxCharge) return false;
      totalCharge += charge - hit.charge;
      hit.charge = charge;
      sweep(nowMs());
      enforceBounds();
      return entries.get(key)?.value === value;
    },
    // Only the stated value goes: a landed background
    // replacement deletes the exact failure entries its round
    // recorded, and an expiry drop deletes the exact source
    // value its round read, never a newer entry for the key.
    deleteIf(key, value) {
      if (entries.get(key)?.value === value) remove(key);
    },
    // Shorten the standing entry's expiry, only where the
    // stated value is the standing one and the stated expiry
    // is earlier: a partial set's non-whole source is kept
    // to its round's failure bound (service.js), never
    // resurrected where it no longer stands, never extended,
    // and a newer standing entry is untouched. An expiry
    // already passed removes it, as the next lookup would.
    // Recency and charge do not move: the retained form is
    // unchanged, only how long it stands.
    capExpiryIf(key, value, expiresAt) {
      const hit = entries.get(key);
      if (!hit || hit.value !== value || expiresAt >= hit.expiresAt) return;
      if (expiresAt <= nowMs()) remove(key);
      else hit.expiresAt = expiresAt;
    },
  };
}

module.exports = { createTtlCache };
