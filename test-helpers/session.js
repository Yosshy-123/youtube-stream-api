'use strict';
// Shared harness for the session tests.

const stubFetch = () => {
  let n = 0;
  return async () => ({ visitorId: `s${++n}`, cookie: `c${n}` });
};

const flush = () => new Promise((r) => setImmediate(r));
// Fill both slots of a 2-slot pool and hand back their sessions.
// The second get() answers with the first slot's session at once
// (the substitute) while the empty slot fills in the background,
// so the second slot's own session is read after a flush and a
// full rotation.
const fillBothSlots = async (provider) => {
  const first = await provider.get();
  await provider.get(); // substitute answer; slot 1 fills behind it
  await flush();
  await provider.get();
  const second = await provider.get();
  return [first, second];
};


module.exports = { stubFetch, flush, fillBothSlots };
