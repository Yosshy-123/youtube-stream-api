'use strict';
// PO token provider tests against a local stub server: per-binding
// caching, soft/hard deadlines, failure suppression, provider-URL
// validation, and response/token caps.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createPotProvider, parsePotProviderUrl } = require('../src/pot');
const net = require('net');
const { sleep, waitFor } = require('../test-helpers/common');

// Poll a zero-wait get() until the background mint lands, instead
// of sleeping a fixed span and hoping it was long enough.
const waitForToken = async (pot, binding) => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const token = await pot.get(binding);
    if (token !== null) return token;
    if (Date.now() > deadline) throw new Error(`timed out waiting for token for ${binding}`);
    await sleep(10);
  }
};

// With a gate, replies wait until the test releases it: a call
// that returns while the gate is still closed provably did not
// wait for the mint, with no elapsed-time window to land in.
function stubServer(delayMs = 0, gate = null) {
  const state = { hits: 0 };
  const server = http.createServer((req, res) => {
    state.hits++;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      if (gate) await gate;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ poToken: 'TOK', expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString() }));
      }, delayMs);
    });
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
  assert.equal(await waitForToken(pot, 'visitor-1'), 'TOK');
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
  assert.equal(await waitForToken(pot, 'visitor-A'), 'TOK');
  assert.equal(await waitForToken(pot, 'visitor-B'), 'TOK');
  for (let i = 0; i < 3; i++) {
    assert.equal(await pot.get('visitor-A'), 'TOK');
    assert.equal(await pot.get('visitor-B'), 'TOK');
  }
  assert.equal(state.hits, 2); // one mint per binding, not per request
});

test('zero-wait: a slow provider never stalls the request path', async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { server, state, url } = await stubServer(0, gate);
  t.after(() => {
    release();
    server.close();
  });
  const pot = createPotProvider({ url, timeoutMs: 15_000, softTimeoutMs: 100 });
  // The mint cannot complete while the gate is closed, so a
  // return here is proof get() did not wait for it.
  assert.equal(await pot.get('visitor-1'), null);
  release();
  // The fetch finishes in the background and lands in cache.
  assert.equal(await waitForToken(pot, 'visitor-1'), 'TOK');
  assert.equal(state.hits, 1);
});

test('provider down -> null, never a throw', async () => {
  // A just-closed ephemeral port: nothing listens there, and no
  // fixed port is assumed free (or assumed dead) on this machine.
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const pot = createPotProvider({ url: `http://127.0.0.1:${port}`, timeoutMs: 500, softTimeoutMs: 60_000 });
  assert.equal(await pot.get('visitor-1'), null);
});

test('soft deadline also bounds refresh (the refusal-retry path must not hang)', async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { server, url } = await stubServer(0, gate);
  t.after(() => {
    release();
    server.close();
  });
  const pot = createPotProvider({ url, timeoutMs: 15_000, softTimeoutMs: 100 });
  // Returned while the mint is still gated shut: the soft
  // deadline, not the provider, ended the wait.
  assert.equal(await pot.refresh('visitor-1'), null);
  release();
  assert.equal(await waitForToken(pot, 'visitor-1'), 'TOK', 'the gated mint still lands');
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

  // Failure via refresh suppresses refresh AND get for the window,
  // provider-wide: a different binding (a rotated session) does not
  // re-ask a provider that just failed.
  state.fail = true;
  assert.equal(await pot.refresh('visitor-A'), null);
  const afterFail = state.hits;
  assert.equal(await pot.refresh('visitor-A'), null);
  assert.equal(await pot.get('visitor-A'), null);
  assert.equal(await pot.get('visitor-B'), null);
  assert.equal(await pot.refresh('visitor-B'), null);
  assert.equal(state.hits, afterFail, 'no retry inside the 30s failure-suppression window');

  // After the window lapses the provider is retried and can succeed.
  const realNow = Date.now;
  let offset = 31_000;
  Date.now = () => realNow() + offset;
  try {
    state.fail = false;
    assert.equal(await pot.refresh('visitor-A'), 'TOK');
    assert.equal(state.hits, afterFail + 1, 'exactly the one post-window mint reached the server');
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

  // A short-lived token (expiry inside the 5-minute margin) is
  // cached until its actual expiry, so background gets do not
  // re-mint on every request.
  state.reply = { poToken: 'STALE', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  assert.equal(await pot.refresh('visitor-B'), 'STALE');
  const hitsAfterStale = state.hits;
  assert.equal(await pot.get('visitor-B'), 'STALE');
  // Synchronize on a forced mint for another binding: by the time
  // it completes, any background re-mint the get() above wrongly
  // started would also have reached the server.
  assert.equal(await pot.refresh('visitor-E'), 'STALE');
  assert.equal(state.hits, hitsAfterStale + 1, 'no background re-mint for a short-lived token');

  // A token already past its expiry is never cached and never
  // handed to any caller, the minting refresh included, and
  // re-minting is suppressed for 30s like any other failure:
  // otherwise every request would start another mint that
  // returns another dead token.
  state.reply = { poToken: 'DEAD', expiresAt: new Date(Date.now() - 60_000).toISOString() };
  assert.equal(await pot.refresh('visitor-C'), null);
  const hitsAfterDead = state.hits;
  assert.equal(await pot.get('visitor-C'), null);
  assert.equal(await pot.refresh('visitor-C'), null);
  assert.equal(await pot.get('visitor-D'), null); // provider-wide
  assert.equal(state.hits, hitsAfterDead, 'no re-mint inside the suppression window');
  const realNow2 = Date.now;
  Date.now = () => realNow2() + 31_000;
  try {
    assert.equal(await pot.get('visitor-C'), null); // zero-wait: re-minting in the background
    await waitFor(() => state.hits === hitsAfterDead + 1, 're-mint after the suppression lapses');
    // That mint returned another dead token, so suppression is
    // armed again; once it lapses too, a forced mint synchronizes
    // the count: exactly the two post-window mints reached the
    // server, none from inside a suppression window.
    Date.now = () => realNow2() + 62_000;
    assert.equal(await pot.refresh('visitor-D'), null);
    assert.equal(state.hits, hitsAfterDead + 2);
  } finally {
    Date.now = realNow2;
  }
});

test('provider URL with credentials is rejected at construction', () => {
  assert.throws(() => parsePotProviderUrl('http://user:pass@127.0.0.1:4416'));
  // A password with no username, and a bare "@", are credentials too.
  assert.throws(() => parsePotProviderUrl('http://:pass@127.0.0.1:4416'));
  assert.throws(() => parsePotProviderUrl('http://@127.0.0.1:4416'));
});

test('provider URL with empty query/hash or control characters is rejected', () => {
  for (const url of [
    'http://127.0.0.1:4416/?',
    'http://127.0.0.1:4416/#',
    'http://127.0.0.1:4416/prefix?#',
    'http://127.0.0.1\t:4416', // the URL parser would strip the tab silently
    'http://127.0.0.1:4416/\x01',
    'http:127.0.0.1:4416', // scheme without its slashes
    'https:/example.com:4416',
  ]) {
    assert.throws(() => parsePotProviderUrl(url), /POT_PROVIDER_URL/, url);
  }
  // A path prefix stays valid and is kept.
  assert.equal(parsePotProviderUrl('http://127.0.0.1:4416/prefix/'), 'http://127.0.0.1:4416/prefix');
});

test('an oversized provider response is cut off while streaming', async (t) => {
  let sent = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const chunk = Buffer.alloc(16_384, 'x');
    const timer = setInterval(() => {
      sent += chunk.length;
      if (!res.write(chunk)) return;
      if (sent > 4_000_000) {
        clearInterval(timer);
        res.end();
      }
    }, 1);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 15_000,
    softTimeoutMs: 5_000,
  });
  assert.equal(await pot.refresh('binding'), null, 'oversized response degrades to no token');
  assert.ok(sent < 1_000_000, `stream cut early, server sent ${sent} bytes`);
});

test('the mint request posts the binding to /get_pot under the configured prefix', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, type: req.headers['content-type'], body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ poToken: 'TOK', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}/prefix`,
    timeoutMs: 5_000,
    softTimeoutMs: 5_000,
  });
  assert.equal(await pot.refresh('visitor-XYZ'), 'TOK');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].url, '/prefix/get_pot');
  assert.ok(seen[0].type.includes('application/json'));
  assert.deepEqual(JSON.parse(seen[0].body), { content_binding: 'visitor-XYZ' });
});

test('a redirecting provider is a failed mint, never followed', async (t) => {
  let targetHits = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/elsewhere') {
      targetHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ poToken: 'TOK', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }));
      return;
    }
    res.writeHead(302, { Location: '/elsewhere' });
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 5_000,
  });
  assert.equal(await pot.refresh('visitor-1'), null);
  assert.equal(targetHits, 0, 'the redirect target is never requested');
});

test('token length and cached lifetime are capped', async (t) => {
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
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 5_000,
  });

  // A token at the length cap is accepted.
  state.reply = {
    poToken: 'x'.repeat(8_192),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  assert.equal((await pot.refresh('visitor-B')).length, 8_192);

  // An over-long token is a failed mint, with failure suppression.
  state.reply = {
    poToken: 'x'.repeat(8_193),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  assert.equal(await pot.refresh('visitor-A'), null);
  const hitsAfterOverlong = state.hits;
  assert.equal(await pot.refresh('visitor-A'), null);
  assert.equal(state.hits, hitsAfterOverlong, 'over-long token is not retried inside the window');

  // A provider claiming a far-future expiry is capped at the
  // 6-hour token lifetime: past that cap the cache stops serving it.
  // (The over-long failure above suppresses the provider for 30s,
  // so the clock is shifted past that first.)
  const realNow = Date.now;
  let offset = 31_000;
  Date.now = () => realNow() + offset;
  try {
    state.reply = {
      poToken: 'TOK',
      expiresAt: new Date(Date.now() + 365 * 24 * 3_600_000).toISOString(),
    };
    assert.equal(await pot.refresh('visitor-C'), 'TOK');
    assert.equal(await pot.get('visitor-C'), 'TOK');
    offset = 31_000 + 6 * 3_600_000 + 60_000;
    assert.equal(await pot.get('visitor-C'), null, 'cached token capped at the 6h lifetime');
  } finally {
    Date.now = realNow;
  }
});

test('provider URL with port 0 is a startup error', () => {
  assert.throws(() => parsePotProviderUrl('http://127.0.0.1:0'), /POT_PROVIDER_URL/);
  assert.throws(() => parsePotProviderUrl('http://127.0.0.1:000'), /POT_PROVIDER_URL/);
  assert.throws(
    () => createPotProvider({ url: 'http://127.0.0.1:0', timeoutMs: 1_000, softTimeoutMs: 100 }),
    /POT_PROVIDER_URL/
  );
});

test('inside the expiry margin the cached token is served while a replacement mints', async (t) => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          poToken: `TOK${hits}`,
          expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
        })
      );
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 5_000,
  });
  assert.equal(await pot.refresh('visitor-1'), 'TOK1');
  const realNow = Date.now;
  let offset = 5 * 3_600_000 + 50 * 60_000; // 10 minutes before expiry: outside the margin
  Date.now = () => realNow() + offset;
  try {
    assert.equal(await pot.get('visitor-1'), 'TOK1');
    offset = 5 * 3_600_000 + 58 * 60_000; // 2 minutes before expiry: inside the margin
    assert.equal(await pot.get('visitor-1'), 'TOK1', 'cached token still served inside the margin');
    await waitFor(() => hits === 2, 'background replacement mint inside the margin');
    // Poll until the replacement actually serves; the exact hit
    // count then also proves the outside-margin get minted nothing
    // (that mint would have made this the third).
    const deadline = Date.now() + 10_000;
    while ((await pot.get('visitor-1')) !== 'TOK2' && Date.now() < deadline) {
      await sleep(10);
    }
    assert.equal(await pot.get('visitor-1'), 'TOK2', 'replacement serves afterwards');
    assert.equal(hits, 2, 'exactly one background mint');
  } finally {
    Date.now = realNow;
  }
});

test('token cache is capped at 32 with LRU eviction', async (t) => {
  const { server, state, url } = await stubServer();
  t.after(() => server.close());
  const pot = createPotProvider({ url, timeoutMs: 5_000, softTimeoutMs: 5_000 });
  for (let i = 0; i < 32; i++) assert.equal(await pot.refresh(`binding-${i}`), 'TOK');
  assert.equal(state.hits, 32);
  assert.equal(await pot.get('binding-0'), 'TOK'); // touch: now most-recently-used
  assert.equal(await pot.refresh('binding-32'), 'TOK'); // 33rd: evicts the LRU entry
  assert.equal(state.hits, 33);
  assert.equal(await pot.get('binding-0'), 'TOK', 'touched entry survived');
  assert.equal(state.hits, 33);
  assert.equal(await pot.get('binding-1'), null, 'LRU entry was evicted; re-minting in background');
  await waitFor(() => state.hits === 34, 'evicted binding re-mints');
});

test('expired tokens are swept before live ones are evicted', async (t) => {
  const state = { hits: 0 };
  const server = http.createServer((req, res) => {
    state.hits++;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const binding = JSON.parse(body).content_binding;
      const lifetime = binding === 'short' ? 60 : 6 * 3_600_000;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          poToken: 'TOK',
          expiresAt: new Date(Date.now() + lifetime).toISOString(),
        })
      );
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 5_000,
  });
  assert.equal(await pot.refresh('short'), 'TOK');
  const shortMintedAt = Date.now();
  for (let i = 0; i < 31; i++) assert.equal(await pot.refresh(`binding-${i}`), 'TOK');
  // Wait until the 60ms token is certainly past expiry, however
  // long the mints above took.
  await waitFor(() => Date.now() >= shortMintedAt + 61, "'short' token expiry");
  assert.equal(await pot.refresh('binding-31'), 'TOK'); // overflow sweeps 'short' first
  const hits = state.hits;
  assert.equal(await pot.get('binding-0'), 'TOK', 'oldest live entry was not evicted');
  assert.equal(state.hits, hits);
});

test('a mint started before a failure does not clear the suppression when it succeeds', async (t) => {
  // Behaviour is keyed by content_binding, never by arrival
  // timing: visitor-A always mints slowly, visitor-B fails its
  // first mint and succeeds after, every other binding mints at
  // once.
  const state = { hits: 0, arrived: [] };
  const server = http.createServer((req, res) => {
    state.hits++;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const binding = JSON.parse(body).content_binding;
      state.arrived.push(binding);
      const ok = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            poToken: 'TOK',
            expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
          })
        );
      };
      if (binding === 'visitor-A') setTimeout(ok, 120);
      else if (binding === 'visitor-B' && state.arrived.filter((b) => b === 'visitor-B').length === 1) {
        res.writeHead(500);
        res.end('no');
      } else ok();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 5_000,
  });
  // Mint A starts first and is slow; mint B starts after it and
  // fails fast, recording the suppression. A's later success began
  // before that failure, so the suppression stands for others —
  // while A's own token is cached and served.
  const slow = pot.refresh('visitor-A');
  // Start B only once A's mint has actually reached the server,
  // so A provably started before B's failure was recorded.
  await waitFor(() => state.arrived.includes('visitor-A'), "visitor-A mint arrival");
  assert.equal(await pot.refresh('visitor-B'), null);
  assert.equal(await slow, 'TOK');
  assert.equal(await pot.get('visitor-A'), 'TOK', 'the successful mint is cached for its binding');
  const hits = state.hits;
  assert.equal(await pot.refresh('visitor-C'), null, 'suppression still stands');
  assert.equal(await pot.get('visitor-C'), null);
  assert.equal(state.hits, hits, 'no mint was started inside the suppression');

  // Once the suppression lapses, a fresh successful mint clears it
  // (provider-wide and per-binding): other bindings mint again.
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000;
  try {
    assert.equal(await pot.refresh('visitor-C'), 'TOK');
    assert.equal(await pot.refresh('visitor-B'), 'TOK', 'per-binding suppression cleared too');
    assert.equal(state.hits, hits + 2, 'exactly the two post-window mints reached the server');
  } finally {
    Date.now = realNow;
  }
});

test('provider URL raw path refuses dot segments and backslashes, keeps plain prefixes', () => {
  assert.equal(parsePotProviderUrl('http://127.0.0.1:4416'), 'http://127.0.0.1:4416');
  assert.equal(parsePotProviderUrl('http://127.0.0.1:4416/prefix'), 'http://127.0.0.1:4416/prefix');
  assert.equal(parsePotProviderUrl('http://127.0.0.1:4416/a.b/c'), 'http://127.0.0.1:4416/a.b/c');
  for (const url of [
    'http://127.0.0.1:4416/../prefix',
    'http://127.0.0.1:4416/a/../b',
    'http://127.0.0.1:4416/./prefix',
    'http://127.0.0.1:4416/%2e%2e/prefix',
    'http://127.0.0.1:4416/%2E./prefix',
    'http://127.0.0.1:4416/..%2fprefix',
    'http://127.0.0.1:4416/a\\..\\b',
    'http://127.0.0.1:4416\\prefix',
  ]) {
    assert.throws(() => parsePotProviderUrl(url), /POT_PROVIDER_URL/, url);
  }
});

test('failure suppression stays bounded and provider-wide past the per-binding cap', async (t) => {
  // Forty bindings ask concurrently against a failing provider;
  // the in-flight cap lets 32 mints run and answers the rest
  // with none, and the failures that land arm the provider-wide
  // suppression: no binding is re-asked inside the window, and
  // recovery is picked up once it lapses.
  const state = { hits: 0, failing: true };
  const server = http.createServer((req, res) => {
    state.hits++;
    req.resume();
    req.on('end', () =>
      setTimeout(() => {
        if (state.failing) {
          res.writeHead(500);
          res.end('no');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              poToken: 'TOK',
              expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
            })
          );
        }
      }, 20)
    );
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 5_000,
  });
  const results = await Promise.all(
    Array.from({ length: 40 }, (_, i) => pot.refresh(`binding-${i}`))
  );
  assert.ok(results.every((r) => r === null));
  assert.equal(state.hits, 32, 'mints in flight are capped across bindings');
  assert.equal(await pot.refresh('binding-new'), null, 'suppressed provider-wide');
  assert.equal(await pot.refresh('binding-0'), null, 'oldest failure still suppressed');
  assert.equal(state.hits, 32, 'no re-mint inside the suppression window');
  state.failing = false;
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000;
  try {
    assert.equal(await pot.refresh('binding-0'), 'TOK', 'recovery after the window');
  } finally {
    Date.now = realNow;
  }
});

test('a missing or invalid expiry still gets the pre-expiry background refresh', async (t) => {
  // The one-hour fallback is a real lifetime: inside the margin
  // get() serves the cached token and mints its replacement in
  // the background, as for a stated expiry.
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { content_binding: binding } = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // visitor-A: no expiry stated at all. visitor-B: an expiry
      // that does not parse. Both fall back to one hour.
      const reply =
        binding === 'visitor-B'
          ? { poToken: `TOK${hits}`, expiresAt: 'not-a-date' }
          : { poToken: `TOK${hits}` };
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 5_000,
  });
  assert.equal(await pot.refresh('visitor-A'), 'TOK1');
  assert.equal(await pot.refresh('visitor-B'), 'TOK2');
  const realNow = Date.now;
  let offset = 54 * 60_000; // outside the five-minute margin of the fallback hour
  Date.now = () => realNow() + offset;
  try {
    assert.equal(await pot.get('visitor-A'), 'TOK1');
    assert.equal(await pot.get('visitor-B'), 'TOK2');
    // Synchronization point before counting hits: force a mint
    // for visitor-C, giving any background mint the two get()
    // calls might have started its chance to reach the provider
    // before the count is asserted.
    assert.equal(await pot.refresh('visitor-C'), 'TOK3');
    assert.equal(hits, 3, 'no background mint outside the margin');
    offset = 56 * 60_000; // inside the margin: replacement mints behind the cached token
    assert.equal(await pot.get('visitor-A'), 'TOK1', 'cached token still served inside the margin');
    assert.equal(await pot.get('visitor-B'), 'TOK2', 'cached token still served inside the margin');
    await waitFor(() => hits === 5, 'background replacement mints inside the margin');
    // hits counts requests as they arrive, so either replacement
    // may still be in flight: poll both bindings until each
    // serves its replacement, not just visitor-A.
    let tokenA = await pot.get('visitor-A');
    let tokenB = await pot.get('visitor-B');
    const deadline = Date.now() + 10_000;
    while ((tokenA === 'TOK1' || tokenB === 'TOK2') && Date.now() < deadline) {
      await sleep(10);
      if (tokenA === 'TOK1') tokenA = await pot.get('visitor-A');
      if (tokenB === 'TOK2') tokenB = await pot.get('visitor-B');
    }
    assert.notEqual(tokenA, 'TOK1', 'the replacement serves afterwards');
    assert.notEqual(tokenB, 'TOK2', 'the replacement serves afterwards');
  } finally {
    Date.now = realNow;
  }
});

test('refresh past its soft deadline falls back to the still-valid cached token', async (t) => {
  // The soft deadline bounds the wait: a refresh that outruns it
  // does not wait for the mint, but a cached token that is still
  // valid is served instead of none — the forced re-mint must
  // not discard a usable token. The landed mint still reaches
  // the cache for the next request.
  let hits = 0;
  let gate = null;
  let releaseGate = null;
  const server = http.createServer((req, res) => {
    hits++;
    const token = `TOK${hits}`;
    req.resume();
    req.on('end', async () => {
      if (gate) await gate;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          poToken: token,
          expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
        })
      );
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    releaseGate?.();
    server.close();
  });
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 100,
  });
  // Cache TOK1 via the background path (a foreground forced mint
  // landing here would answer the next forced refresh from its
  // dedupe window instead of minting).
  assert.equal(await pot.get('visitor-1'), null);
  const cacheDeadline = Date.now() + 10_000;
  while ((await pot.get('visitor-1')) !== 'TOK1' && Date.now() < cacheDeadline) {
    await sleep(10);
  }
  assert.equal(await pot.get('visitor-1'), 'TOK1');
  gate = new Promise((r) => (releaseGate = r)); // the forced mint cannot land
  const refreshed = await pot.refresh('visitor-1');
  assert.equal(refreshed, 'TOK1', 'soft deadline reached: the still-valid cached token, not none');
  releaseGate();
  // The mint lands in the background and the cache picks it up,
  // but the already-returned refresh answer does not change.
  const deadline = Date.now() + 10_000;
  while ((await pot.get('visitor-1')) !== 'TOK2' && Date.now() < deadline) {
    await sleep(10);
  }
  assert.equal(await pot.get('visitor-1'), 'TOK2', 'the landed mint serves the next request');
  assert.equal(refreshed, 'TOK1', 'the soft-deadline answer stays the cached token');
});

test('plain http provider URLs are loopback-only; https may be anywhere', () => {
  for (const url of [
    'http://127.0.0.1:4416',
    'http://127.5.0.9:4416',
    'http://localhost:4416',
    'http://[::1]:4416',
    'http://[::ffff:127.0.0.1]:4416',
    'https://provider.example.com:4416',
    'https://192.168.1.5:4416',
  ]) {
    assert.equal(typeof parsePotProviderUrl(url), 'string', `${url} must be accepted`);
  }
  for (const url of [
    'http://provider.example.com:4416',
    // A subdomain of localhost is not the literal loopback name:
    // where it resolves is the resolver's choice.
    'http://provider.localhost:4416',
    'http://a.b.localhost:4416',
    'http://192.168.1.5:4416',
    'http://10.0.0.5:4416',
    'http://0.0.0.0:4416',
    'http://[::ffff:192.168.1.5]:4416',
  ]) {
    assert.throws(() => parsePotProviderUrl(url), /POT_PROVIDER_URL/, `${url} must be rejected`);
  }
});

test('a forced mint that just landed answers the next forced refresh for the same binding', async (t) => {
  // Both session-pool slots can carry the same visitor id, so two
  // refusal retries force a re-mint for one binding moments
  // apart: the second is answered by the first mint's token,
  // not a second mint.
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        poToken: `TOK${hits}`,
        expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 60_000,
  });
  assert.equal(await pot.refresh('visitor-1'), 'TOK1');
  assert.equal(await pot.refresh('visitor-1'), 'TOK1', 'no second mint for the same binding');
  assert.equal(hits, 1);
  // A different binding still mints its own.
  assert.equal(await pot.refresh('visitor-2'), 'TOK2');
  assert.equal(hits, 2);
});

test('a forced mint that fails or expires on arrival keeps the still-valid cached token', async (t) => {
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode === 'fail') {
        res.writeHead(500);
        res.end('no');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        poToken: mode === 'dead' ? 'DEAD' : 'TOK',
        expiresAt: new Date(Date.now() + (mode === 'dead' ? -60_000 : 6 * 3_600_000)).toISOString(),
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 60_000,
  });
  // Cache a valid token through the background path.
  assert.equal(await waitForToken(pot, 'visitor-1'), 'TOK');
  // The forced re-mint returns an already-expired token: the
  // cached valid token is served, never the dead one.
  mode = 'dead';
  assert.equal(await pot.refresh('visitor-1'), 'TOK');
  assert.equal(await pot.get('visitor-1'), 'TOK', 'the valid cache was not discarded');
});

test('a forced refresh joining a background mint stamps the dedupe window', async (t) => {
  // The background mint starts first (zero-wait get); the forced
  // refresh joins it instead of minting again. Its landing is
  // the forced mint, so a second forced refresh inside the 30s
  // dedupe window is answered by that token, not a second mint.
  let hits = 0;
  let delayMs = 300;
  const server = http.createServer((req, res) => {
    hits++;
    const token = `TOK${hits}`;
    req.resume();
    req.on('end', () =>
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          poToken: token,
          expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
        }));
      }, delayMs)
    );
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 60_000,
  });
  assert.equal(await pot.get('visitor-1'), null, 'background mint started, zero wait');
  assert.equal(await pot.refresh('visitor-1'), 'TOK1', 'forced refresh joined the background mint');
  assert.equal(hits, 1);
  delayMs = 0;
  assert.equal(await pot.refresh('visitor-1'), 'TOK1', 'joined landing answers the next forced refresh');
  assert.equal(hits, 1, 'no second mint inside the dedupe window');
});

test('mints in flight are capped across bindings', async (t) => {
  // A slow provider must not accumulate one pending mint per
  // binding: past the cap a new binding is answered with none
  // (its cache is empty) instead of starting another mint, and
  // joining a mint already running is never capped.
  let hits = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const server = http.createServer((req, res) => {
    hits++;
    req.resume();
    req.on('end', async () => {
      await gate;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        poToken: 'TOK',
        expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 5_000,
    softTimeoutMs: 60_000,
  });
  for (let i = 0; i < 40; i++) assert.equal(await pot.get(`visitor-${i}`), null);
  await waitFor(() => hits >= 32, 'the capped mints to reach the provider');
  await new Promise((r) => setTimeout(r, 250)); // a mint past the cap, if started, would land here
  assert.equal(hits, 32, 'no mint past the in-flight cap');
  assert.equal(await pot.refresh('visitor-new'), null, 'a new binding past the cap mints nothing');
  assert.equal(hits, 32);
  release();
  assert.equal(await pot.refresh('visitor-0'), 'TOK', 'joining a running mint is not capped');
  await waitForToken(pot, 'visitor-31');
  assert.equal(hits, 32, 'no mint past the cap was queued behind it either');
});

test('a BOM-prefixed provider response still yields its token', async (t) => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        '\uFEFF' +
          JSON.stringify({
            poToken: 'TOK',
            expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
          })
      );
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const pot = createPotProvider({
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 15_000,
    softTimeoutMs: 60_000,
  });
  assert.equal(await waitForToken(pot, 'visitor-1'), 'TOK');
});
