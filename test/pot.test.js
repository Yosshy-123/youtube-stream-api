'use strict';
// PO token provider tests against a local stub server.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createPotProvider } = require('../src/pot');

const waitFor = async (cond, what) => {
  const deadline = Date.now() + 3_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

function stubServer(delayMs = 0) {
  const state = { hits: 0 };
  const server = http.createServer((req, res) => {
    state.hits++;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () =>
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ poToken: 'TOK', expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString() }));
      }, delayMs)
    );
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` })));
}

test('no provider configured -> null provider', () => {
  assert.equal(createPotProvider({ url: null, timeoutMs: 15_000, softTimeoutMs: 800 }), null);
});

test('get never waits: first call mints in the background, then the cache serves', async (t) => {
  const { server, state, url } = await stubServer();
  t.after(() => server.close());
  const pot = createPotProvider({ url, timeoutMs: 15_000, softTimeoutMs: 60_000 });
  assert.equal(await pot.get('visitor-1'), null); // zero-wait: minting in the background
  const deadline = Date.now() + 3_000;
  while ((await pot.get('visitor-1')) === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(await pot.get('visitor-1'), 'TOK');
  assert.equal(await pot.get('visitor-1'), 'TOK');
  assert.equal(state.hits, 1);
});

test('tokens are cached per binding (a rotating session pool must not thrash)', async (t) => {
  const { server, state, url } = await stubServer();
  t.after(() => server.close());
  const pot = createPotProvider({ url, timeoutMs: 15_000, softTimeoutMs: 60_000 });
  // Alternate between two bindings, like the session pool does.
  await pot.get('visitor-A');
  await pot.get('visitor-B');
  const deadline = Date.now() + 3_000;
  while (
    ((await pot.get('visitor-A')) === null || (await pot.get('visitor-B')) === null) &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }
  for (let i = 0; i < 3; i++) {
    assert.equal(await pot.get('visitor-A'), 'TOK');
    assert.equal(await pot.get('visitor-B'), 'TOK');
  }
  assert.equal(state.hits, 2); // one mint per binding, not per request
});

test('zero-wait: a slow provider never stalls the request path', async (t) => {
  const { server, state, url } = await stubServer(600);
  t.after(() => server.close());
  const pot = createPotProvider({ url, timeoutMs: 15_000, softTimeoutMs: 100 });
  const started = Date.now();
  assert.equal(await pot.get('visitor-1'), null); // gave up waiting...
  assert.ok(Date.now() - started < 400, 'returned without waiting');
  // ...but the fetch finishes in the background and lands in cache
  const deadline = Date.now() + 3_000;
  while ((await pot.get('visitor-1')) === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(await pot.get('visitor-1'), 'TOK');
  assert.equal(state.hits, 1);
});

test('provider down -> null, never a throw', async () => {
  const pot = createPotProvider({ url: 'http://127.0.0.1:9', timeoutMs: 500, softTimeoutMs: 60_000 });
  assert.equal(await pot.get('visitor-1'), null);
});

test('soft deadline also bounds refresh (the refusal-retry path must not hang)', async (t) => {
  const { server, url } = await stubServer(600);
  t.after(() => server.close());
  const pot = createPotProvider({ url, timeoutMs: 15_000, softTimeoutMs: 100 });
  const started = Date.now();
  assert.equal(await pot.refresh('visitor-1'), null);
  assert.ok(Date.now() - started < 400, 'refresh returned within the soft deadline');
});

test('a failed mint suppresses both get and refresh for 30s, then retries; concurrent refreshes coalesce', async (t) => {
  const state = { hits: 0, fail: false, delayMs: 0 };
  const server = http.createServer((req, res) => {
    state.hits++;
    req.resume();
    req.on('end', () =>
      setTimeout(() => {
        if (state.fail) {
          res.writeHead(500);
          res.end('no');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ poToken: 'TOK', expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString() }));
        }
      }, state.delayMs)
    );
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const pot = createPotProvider({ url, timeoutMs: 5_000, softTimeoutMs: 5_000 });

  // Concurrent refreshes for one binding share one mint.
  state.delayMs = 60;
  const tokens = await Promise.all([pot.refresh('visitor-C'), pot.refresh('visitor-C'), pot.refresh('visitor-C')]);
  assert.deepEqual(tokens, ['TOK', 'TOK', 'TOK']);
  assert.equal(state.hits, 1);
  state.delayMs = 0;

  // Failure via refresh suppresses refresh AND get for the window.
  state.fail = true;
  assert.equal(await pot.refresh('visitor-A'), null);
  const afterFail = state.hits;
  assert.equal(await pot.refresh('visitor-A'), null);
  assert.equal(await pot.get('visitor-A'), null);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(state.hits, afterFail, 'no retry inside the 30s failure-suppression window');

  // Failure via the background get path likewise suppresses refresh.
  assert.equal(await pot.get('visitor-B'), null);
  await waitFor(() => state.hits === afterFail + 1, 'background mint attempt for visitor-B');
  await new Promise((r) => setTimeout(r, 50)); // let the failure land
  assert.equal(await pot.refresh('visitor-B'), null);
  assert.equal(state.hits, afterFail + 1, 'refresh is suppressed by a get-path failure too');

  // After the window lapses the provider is retried and can succeed.
  const realNow = Date.now;
  let offset = 31_000;
  Date.now = () => realNow() + offset;
  try {
    state.fail = false;
    assert.equal(await pot.refresh('visitor-A'), 'TOK');
    assert.equal(state.hits, afterFail + 2);
  } finally {
    Date.now = realNow;
  }
});

test('a tokenless 200 suppresses retries; invalid expiry caches, past expiry does not', async (t) => {
  const state = { hits: 0, reply: null };
  const server = http.createServer((req, res) => {
    state.hits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state.reply));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const pot = createPotProvider({ url, timeoutMs: 5_000, softTimeoutMs: 5_000 });

  // 200 but no poToken: a failure like any other, with suppression.
  state.reply = { expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  assert.equal(await pot.refresh('visitor-A'), null);
  assert.equal(await pot.refresh('visitor-A'), null);
  assert.equal(state.hits, 1, 'tokenless response is not retried inside the window');

  // An unparseable expiresAt falls back to a one-hour cache: the
  // token is served from cache afterwards.
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000; // let the suppression lapse
  try {
    state.reply = { poToken: 'TOK', expiresAt: 'not-a-date' };
    assert.equal(await pot.refresh('visitor-A'), 'TOK');
    assert.equal(await pot.get('visitor-A'), 'TOK');
    assert.equal(state.hits, 2);
  } finally {
    Date.now = realNow;
  }

  // A token already past its (margin-adjusted) expiry is returned
  // for this request but never cached: the next get re-mints.
  state.reply = { poToken: 'STALE', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  assert.equal(await pot.refresh('visitor-B'), 'STALE');
  const hitsAfterStale = state.hits;
  assert.equal(await pot.get('visitor-B'), null); // zero-wait: re-minting in the background
  await waitFor(() => state.hits === hitsAfterStale + 1, 're-mint of the uncached stale token');
});

test('provider URL with credentials is rejected at construction', () => {
  const { parsePotProviderUrl } = require('../src/pot');
  assert.throws(() => parsePotProviderUrl('http://user:pass@127.0.0.1:4416'));
});
