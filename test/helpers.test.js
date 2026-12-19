'use strict';
// The shared harness's own contract: waitFor's polling rules
// and request's error handling, judged directly so a helper
// change cannot silently weaken every test built on it.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { waitFor, raceTimeout, request, listen } = require('../test-helpers/common');

test('waitFor polls until the condition holds, sync or async', async () => {
  let polls = 0;
  await waitFor(() => ++polls >= 3, 'the third poll');
  assert.equal(polls, 3);
  let asyncPolls = 0;
  await waitFor(async () => ++asyncPolls >= 2, 'the second async poll');
  assert.equal(asyncPolls, 2);
});

test('waitFor fails at once when the condition throws, and names the wait on timeout', async () => {
  // A throwing condition is a broken poll, not a not-yet: the
  // error surfaces immediately instead of being retried away.
  const failure = new Error('poll broke');
  let polls = 0;
  await assert.rejects(
    waitFor(() => {
      polls++;
      throw failure;
    }, 'never reached'),
    (e) => e === failure
  );
  assert.equal(polls, 1, 'no retrying a throwing condition');
  await assert.rejects(
    waitFor(() => false, 'the thing that never happens', 60),
    /timed out waiting for the thing that never happens/
  );
});

test('raceTimeout answers the fallback only when the promise is late', async () => {
  assert.equal(await raceTimeout(Promise.resolve('done'), 1_000, 'late'), 'done');
  // A promise that never settles is late by construction, so
  // the fallback does not depend on two timers racing.
  const never = new Promise(() => {});
  assert.equal(await raceTimeout(never, 30, 'late'), 'late');
  assert.equal(await raceTimeout(never, 30, () => 'made'), 'made');
});

test('request resolves a whole response and rejects on a cut one', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/cut') {
      res.writeHead(200, { 'Content-Length': '100' });
      res.write('partial');
      res.socket.destroy();
      return;
    }
    res.end('whole');
  });
  await listen(server);
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const port = server.address().port;
  const ok = await request(port, 'GET', '/');
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'whole');
  // A response cut mid-body rejects instead of hanging.
  await assert.rejects(request(port, 'GET', '/cut'));
});
