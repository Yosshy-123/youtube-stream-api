'use strict';
// Optional PO (Proof-of-Origin) token provider. When POT_PROVIDER_URL
// points at a bgutil-ytdlp-pot-provider server (the yt-dlp ecosystem's
// BotGuard token minter), fetch a token bound to the current visitor
// session and attach it to player requests. Tokens live ~6h and are
// cached until shortly before expiry.
//
// Two failure-proofing rules:
//   - Any provider failure degrades to "no token" — a token must never
//     become a new way for requests to fail. A failed mint is not
//     retried for 30s, on either the zero-wait path or the refresh
//     path: a dead provider must not be hammered by every request.
//   - get() never waits: a slow (cold) provider must not stall the
//     request path. The request proceeds without a token while the
//     mint finishes in the background and lands in the cache for the
//     next request. Only the refusal-retry path waits, and only up
//     to a soft deadline.
// The provider's Rust build works through an egress proxy (token in
// ~50ms once warm); the Node.js build cannot reach BotGuard through
// a proxy at all.

const FAILURE_SUPPRESS_MS = 30_000;

// Validate a POT_PROVIDER_URL value and return the base URL the
// /get_pot endpoint hangs off. A malformed value is a startup
// error, not a silently token-less deployment.
function parsePotProviderUrl(raw) {
  const invalid = () =>
    new Error('POT_PROVIDER_URL must be a valid http(s) URL, e.g. http://127.0.0.1:4416');
  if (typeof raw !== 'string') throw invalid();
  const text = raw.trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw invalid();
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) throw invalid();
  if (url.search || url.hash || url.username || url.password) throw invalid();
  return text.replace(/\/+$/, '');
}

function createPotProvider({ url, timeoutMs, softTimeoutMs }) {
  if (!url) return null;
  const endpoint = `${parsePotProviderUrl(url)}/get_pot`;
  // Tokens are cached PER BINDING: the session pool rotates between
  // sessions, and a single-slot cache would thrash — every request
  // would miss and re-mint on every request. A Map keeps one
  // token per live session instead.
  const cache = new Map(); // binding -> { token, until }
  const failedUntil = new Map(); // binding -> timestamp; a dead provider is not retried inside the window
  const inflight = new Map(); // binding -> Promise<token|null>

  // Bindings rotate with the session pool; expired tokens and lapsed
  // failure suppressions are swept on access so neither map grows
  // without bound over uptime.
  function prune() {
    const now = Date.now();
    for (const [k, v] of cache) if (now >= v.until) cache.delete(k);
    for (const [k, until] of failedUntil) if (now >= until) failedUntil.delete(k);
  }

  async function fetchToken(binding) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content_binding: binding }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        try {
          const cancelling = res.body?.cancel();
          if (cancelling) cancelling.catch(() => {});
        } catch {
          // Body already gone; the failure suppression below is what matters.
        }
        failedUntil.set(binding, Date.now() + FAILURE_SUPPRESS_MS);
        return null;
      }
      const text = await res.text();
      if (text.length > 65_536) throw new Error('PO provider response too large');
      const { poToken, expiresAt } = JSON.parse(text);
      if (typeof poToken !== 'string' || poToken === '') {
        failedUntil.set(binding, Date.now() + FAILURE_SUPPRESS_MS);
        return null;
      }
      const expiry = Date.parse(expiresAt);
      const until = Number.isFinite(expiry) ? expiry - 300_000 : Date.now() + 3_600_000;
      prune();
      if (until > Date.now()) cache.set(binding, { token: poToken, until });
      failedUntil.delete(binding);
      return poToken;
    } catch {
      failedUntil.set(binding, Date.now() + FAILURE_SUPPRESS_MS);
      return null;
    }
  }

  // One mint per binding at a time, whoever asks: a refresh that
  // arrives while a background mint is already running joins it
  // instead of starting a second mint for the same binding.
  function request(binding, force) {
    prune();
    const hit = cache.get(binding);
    const suppressed = Date.now() < (failedUntil.get(binding) ?? 0);
    if (hit && (!force || suppressed)) return Promise.resolve(hit.token);
    if (suppressed) return Promise.resolve(null);
    let tracked = inflight.get(binding);
    if (!tracked) {
      tracked = fetchToken(binding).finally(() => {
        if (inflight.get(binding) === tracked) inflight.delete(binding);
      });
      inflight.set(binding, tracked);
    }
    return tracked;
  }

  const withSoftDeadline = (p) =>
    Promise.race([
      p,
      new Promise((resolve) => setTimeout(() => resolve(null), softTimeoutMs).unref()),
    ]);

  return {
    // Zero-wait: a token is optional, so the request path never waits
    // for one. A missing token is minted in the background and lands
    // in cache for the next request; a recently failed mint is not
    // retried inside its suppression window.
    get(binding) {
      prune();
      const hit = cache.get(binding);
      if (hit) return Promise.resolve(hit.token);
      request(binding, false);
      return Promise.resolve(null);
    },
    // refresh() runs on the refusal-retry path, where a fresh token
    // may be what rescues the request; there the soft deadline
    // applies (the mint still lands in cache either way). The
    // failure suppression applies here too: force means "ignore the
    // cached token", never "retry a provider that just failed".
    refresh: (binding) => withSoftDeadline(request(binding, true)),
  };
}

module.exports = { createPotProvider, parsePotProviderUrl };
