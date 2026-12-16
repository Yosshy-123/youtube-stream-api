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
//     path, and the suppression covers the whole provider, not
//     just the binding that failed: a dead provider must not be
//     re-asked by every new session the pool rotates to. A token
//     that arrives already expired counts as a failure for this
//     purpose. An expired token is handed to nobody — not even a
//     refresh caller that waited for the mint: it is discarded
//     with the mint, never cached and never served, and the
//     caller falls back to a still-valid cached token or none. A
//     successful mint clears the suppression — provider-wide and
//     per-binding — only when the mint started after the failure
//     was recorded: a mint already in flight when the failure
//     landed proves nothing about the provider after that failure,
//     so its success is cached for its own binding but leaves the
//     suppression standing for everyone else.
//   - get() never waits: a slow (cold) provider must not stall the
//     request path. The request proceeds without a token while the
//     mint finishes in the background and lands in the cache for the
//     next request. Only the refusal-retry path waits, and only up
//     to a soft deadline; a forced re-mint that fails, expires on
//     arrival, or outlasts that deadline never discards a cached
//     token that is still valid — the cached token is served
//     instead of none. Concurrent forced refreshes for one
//     binding share one mint — including a background mint a
//     forced refresh joins, whose landing then counts as the
//     forced mint — and a forced mint that just landed answers
//     further forced refreshes for the same binding for 30s
//     instead of minting again per slot (both pool slots can
//     carry the same visitor id). A cached token inside its last
//     five minutes (with a longer total life) is still served
//     while its replacement is minted in the background, so
//     expiry never lands on the request path either. Mints in flight are capped across
//     bindings: past the cap a new binding is answered from its
//     cache (or none) instead of queueing another mint behind a
//     slow provider.
// The provider's Rust build can work through an egress proxy
// (token in ~50ms once warm); the Node.js build may not reach
// BotGuard through a proxy, depending on the environment.

const { isWellFormedHostname } = require('./hostname');

const FAILURE_SUPPRESS_MS = 30_000;
// A token is a short credential, not a document: anything longer is
// a misbehaving provider, treated as a failed mint. And however far
// out a provider claims the expiry is, a token is never cached
// beyond the ~6h lifetime tokens actually have.
const MAX_TOKEN_LENGTH = 8_192;
const MAX_TOKEN_LIFETIME_MS = 6 * 3_600_000;
const EXPIRY_MARGIN_MS = 300_000; // stop serving a token this long before its expiry
// Bindings rotate with the session pool, so both per-binding maps
// are capped: expired entries are swept first, then the
// least-recently-used entries go. Mints in flight are capped at
// the same count across bindings (see request()).
const MAX_CACHE_ENTRIES = 32;

// Validate a POT_PROVIDER_URL value and return the base URL the
// /get_pot endpoint hangs off. A malformed value is a startup
// error, not a silently token-less deployment.
function parsePotProviderUrl(raw) {
  const invalid = () =>
    new Error('POT_PROVIDER_URL must be a valid http(s) URL, e.g. http://127.0.0.1:4416');
  if (typeof raw !== 'string') throw invalid();
  const text = raw.trim();
  // The raw text is checked, not only the parsed URL: the parser
  // silently strips control characters, and an empty query or hash
  // (".../?", ".../#") parses to empty search/hash fields, so both
  // spellings would otherwise pass here and fail or misbehave at
  // fetch time. A base URL never carries a query, a hash, control
  // characters, or credentials (an "@" in the authority — including
  // a password with no username, ":pass@" — is credentials).
  if (/[\x00-\x1f\x7f]/.test(text) || text.includes('?') || text.includes('#')) {
    throw invalid();
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw invalid();
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !isWellFormedHostname(url.hostname, { allowUnderscore: true })
  ) {
    throw invalid();
  }
  // Plain http only to a loopback provider: the binding (the
  // visitor id) and the minted token cross this connection, and
  // neither may travel a network in cleartext. A provider
  // anywhere else must be https. The parser has already
  // normalized exotic IPv4 spellings ("0x7f.1") to dotted
  // decimal, so the loopback test sees the real address.
  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
    const loopback =
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      /^127\.\d+\.\d+\.\d+$/.test(host) ||
      // IPv4-mapped loopback, in the parser's hex spelling.
      /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host);
    if (!loopback) throw invalid();
  }
  // Port 0 is never a provider: it would only fail per mint, as a
  // silently token-less deployment, instead of at startup.
  if (url.port === '0') throw invalid();
  if (url.search || url.hash || url.username || url.password) throw invalid();
  const afterScheme = text.slice(text.indexOf('://') + 3);
  const authority = afterScheme.split('/', 1)[0];
  if (authority.includes('@')) throw invalid();
  // The raw path, not only the parsed one: a path prefix is
  // allowed, but dot segments are not — the parser normalizes
  // them away ("/a/../b", "/%2e%2e/b" parse to "/b"), so the
  // endpoint would silently hang off a different prefix than the
  // one spelled. A backslash is a path delimiter to the parser
  // for http(s) URLs, so it is refused in the raw path outright
  // rather than letting it smuggle a segment boundary (or a dot
  // segment) past this check.
  const rawPathAt = afterScheme.search(/[/\\]/);
  const rawPath = rawPathAt === -1 ? '' : afterScheme.slice(rawPathAt);
  if (rawPath.includes('\\')) throw invalid();
  for (const segment of rawPath.split('/')) {
    // Encoded dots and encoded delimiters count too: "..%2f" is a
    // dot segment to anything that decodes before routing.
    const decoded = segment
      .replace(/%2e/gi, '.')
      .replace(/%2f/gi, '/')
      .replace(/%5c/gi, '\\');
    for (const part of decoded.split(/[/\\]/)) {
      if (part === '.' || part === '..') throw invalid();
    }
  }
  // The normalized href, not the raw text, is what fetches use.
  return url.href.replace(/\/+$/, '');
}

function createPotProvider({ url, timeoutMs, softTimeoutMs }) {
  if (!url) return null;
  const endpoint = `${parsePotProviderUrl(url)}/get_pot`;
  // Tokens are cached PER BINDING: the session pool rotates between
  // sessions, and a single-slot cache would thrash — every request
  // would miss and re-mint on every request. A Map keeps one
  // token per live session instead.
  // binding -> { token, until, refreshAt }: until is the hard
  // expiry the token stops being served at; refreshAt (five
  // minutes earlier, when the token lived long enough to have
  // one) is when a background replacement mint starts while the
  // cached token keeps being served.
  const cache = new Map();
  const failedUntil = new Map(); // binding -> { until, at }; a dead provider is not retried inside the window
  let providerFailedUntil = 0; // the same suppression, provider-wide (see the header)
  let providerFailedAt = 0; // when that failure was recorded, for the clearing rule above
  const inflight = new Map(); // binding -> { promise, mint } (see request())
  // When a foreground forced mint last landed per binding. Both
  // session-pool slots can carry the same visitor id, so two
  // refusal retries can force a re-mint for one binding moments
  // apart; the token the first mint just produced answers the
  // second instead of a second mint for the same binding.
  const forcedMintAt = new Map(); // binding -> timestamp
  const FORCED_MINT_DEDUPE_MS = 30_000;

  // Bindings rotate with the session pool; expired tokens and lapsed
  // failure suppressions are swept on access, and each map is
  // capped at MAX_CACHE_ENTRIES with least-recently-used eviction
  // (a hit re-inserts its entry as the newest), so neither map
  // grows without bound over uptime. Expired entries always go
  // before any live one is evicted.
  function prune() {
    const now = Date.now();
    for (const [k, v] of cache) if (now >= v.until) cache.delete(k);
    for (const [k, v] of failedUntil) if (now >= v.until) failedUntil.delete(k);
    while (cache.size > MAX_CACHE_ENTRIES) {
      cache.delete(cache.keys().next().value); // oldest first
    }
    while (failedUntil.size > MAX_CACHE_ENTRIES) {
      failedUntil.delete(failedUntil.keys().next().value);
    }
    for (const [k, at] of forcedMintAt) {
      if (now - at >= FORCED_MINT_DEDUPE_MS) forcedMintAt.delete(k);
    }
    while (forcedMintAt.size > MAX_CACHE_ENTRIES) {
      forcedMintAt.delete(forcedMintAt.keys().next().value);
    }
  }

  const touch = (binding) => {
    const hit = cache.get(binding);
    if (hit) {
      cache.delete(binding); // re-insert as the newest entry
      cache.set(binding, hit);
    }
    return hit;
  };

  const suppressFailure = (binding) => {
    const now = Date.now();
    const until = now + FAILURE_SUPPRESS_MS;
    failedUntil.delete(binding);
    failedUntil.set(binding, { until, at: now });
    if (until >= providerFailedUntil) {
      providerFailedUntil = until;
      providerFailedAt = now;
    }
    prune();
  };
  const isSuppressed = (binding) =>
    Date.now() < Math.max(failedUntil.get(binding)?.until ?? 0, providerFailedUntil);

  // A mint that started after a failure was recorded and succeeded
  // proves the provider recovered after that failure: clear the
  // provider-wide suppression and every per-binding suppression
  // recorded before the mint started (including its own binding's).
  // A mint that started before the failure clears nothing.
  const clearSuppressionForSuccess = (startedAt) => {
    if (providerFailedAt && startedAt > providerFailedAt) {
      providerFailedUntil = 0;
      providerFailedAt = 0;
    }
    for (const [binding, failure] of failedUntil) {
      if (startedAt > failure.at) failedUntil.delete(binding);
    }
  };

  // mint is the shared state of one in-flight mint: a foreground
  // forced refresh that joins a background mint marks it, so the
  // landing stamps the dedupe window whoever started the mint.
  async function fetchToken(binding, mint) {
    const startedAt = Date.now();
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content_binding: binding }),
        // The endpoint is exactly the configured one: a redirect is
        // a misconfigured or impersonating provider, not a token
        // source to follow.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        try {
          const cancelling = res.body?.cancel();
          if (cancelling) cancelling.catch(() => {});
        } catch {
          // Body already gone; the failure suppression below is what matters.
        }
        suppressFailure(binding);
        return null;
      }
      // Read with the cap enforced as bytes arrive: checking the
      // length after a full text() would buffer an unbounded body
      // first and cap nothing.
      if (!res.body) throw new Error('PO provider response has no body');
      const chunks = [];
      let total = 0;
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > 65_536) {
          try {
            const cancelling = res.body.cancel();
            if (cancelling) cancelling.catch(() => {});
          } catch {
            // Already gone; the size error below is what matters.
          }
          throw new Error('PO provider response too large');
        }
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString('utf8');
      const { poToken, expiresAt } = JSON.parse(text);
      if (typeof poToken !== 'string' || poToken === '' || poToken.length > MAX_TOKEN_LENGTH) {
        suppressFailure(binding);
        return null;
      }
      const now = Date.now();
      const expiry = Date.parse(expiresAt);
      let until;
      let refreshAt = null;
      if (Number.isFinite(expiry)) {
        until = Math.min(expiry, now + MAX_TOKEN_LIFETIME_MS);
      } else {
        // No usable expiry stated: cache for one hour. The margin
        // rule below applies to this fallback lifetime too, so the
        // replacement mint still starts before the token lapses.
        until = now + 3_600_000;
      }
      // A token that lived past the margin gets a background
      // replacement mint starting five minutes before expiry,
      // while it keeps being served. A short-lived token (expiry
      // already inside the margin) gets none: it is cached until
      // its actual expiry, and leaving it uncached — or
      // re-minting inside the margin — would make every request
      // start another background mint for the same binding.
      if (until - EXPIRY_MARGIN_MS > now) refreshAt = until - EXPIRY_MARGIN_MS;
      prune();
      if (until > now) {
        cache.delete(binding); // re-insert as the newest entry
        cache.set(binding, { token: poToken, until, refreshAt });
        if (mint.foregroundForce) {
          forcedMintAt.delete(binding);
          forcedMintAt.set(binding, now);
        }
        clearSuppressionForSuccess(startedAt);
        prune(); // enforce the cap after the insert
        return poToken;
      }
      // Already expired on arrival: not cached, never handed to
      // any caller (an expired token proves nothing upstream),
      // and re-minting is suppressed like any other failure, or
      // every request would start another mint that returns
      // another dead token. request() falls back to a still-valid
      // cached token for the binding when one exists.
      suppressFailure(binding);
      return null;
    } catch {
      suppressFailure(binding);
      return null;
    }
  }

  // One mint per binding at a time, whoever asks: a refresh that
  // arrives while a background mint is already running joins it
  // instead of starting a second mint for the same binding.
  // The still-valid cached token for a binding, or null. Judged
  // at call time: a token that expired while a mint ran is not
  // a fallback.
  const validCached = (binding) => {
    const hit = cache.get(binding);
    return hit && Date.now() < hit.until ? hit.token : null;
  };

  function request(binding, force, foregroundForce = false) {
    prune();
    const hit = touch(binding);
    const suppressed = isSuppressed(binding);
    if (hit && (!force || suppressed)) return Promise.resolve(hit.token);
    if (suppressed) return Promise.resolve(null);
    // A foreground forced mint for this binding landed moments
    // ago: its token is the fresh proof a second forced refresh
    // (the other pool slot carrying the same visitor id) is
    // asking for, so it answers without a second mint.
    if (
      foregroundForce &&
      hit &&
      Date.now() - (forcedMintAt.get(binding) ?? -Infinity) < FORCED_MINT_DEDUPE_MS
    ) {
      return Promise.resolve(hit.token);
    }
    let entry = inflight.get(binding);
    if (entry) {
      // Joining a mint already in flight — a background mint
      // included: its landing is this forced refresh's mint, so
      // it stamps the dedupe window exactly as a mint this
      // refresh started itself would. Without the mark, the
      // next forced refresh inside the window would mint again
      // for the same binding.
      if (foregroundForce) entry.mint.foregroundForce = true;
      return entry.promise;
    }
    if (inflight.size >= MAX_CACHE_ENTRIES) {
      // Mints in flight are capped across bindings: a slow
      // provider must not accumulate one pending mint per
      // binding the pool rotates through. The cached token (or
      // none) answers, exactly as under failure suppression;
      // joining a mint already running is never capped.
      return Promise.resolve(hit ? hit.token : null);
    }
    const mint = { foregroundForce };
    entry = { mint, promise: null };
    entry.promise = fetchToken(binding, mint)
      .then((token) => token ?? validCached(binding))
      .finally(() => {
        if (inflight.get(binding) === entry) inflight.delete(binding);
      });
    inflight.set(binding, entry);
    return entry.promise;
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
      const hit = touch(binding);
      if (hit) {
        // Inside the expiry margin: serve the cached token and
        // mint its replacement in the background (request() still
        // honours the failure suppression and joins an in-flight
        // mint instead of starting a second one).
        if (hit.refreshAt !== null && Date.now() >= hit.refreshAt) request(binding, true);
        return Promise.resolve(hit.token);
      }
      request(binding, false);
      return Promise.resolve(null);
    },
    // refresh() runs on the refusal-retry path, where a fresh token
    // may be what rescues the request; there the soft deadline
    // applies (the mint still lands in cache either way). The
    // failure suppression applies here too: force means "ignore the
    // cached token", never "retry a provider that just failed".
    // A mint that outlasts the deadline falls back to the cached
    // token when it is still valid, instead of discarding it for
    // none.
    refresh: (binding) =>
      withSoftDeadline(request(binding, true, true)).then(
        (token) => token ?? validCached(binding)
      ),
  };
}

module.exports = { createPotProvider, parsePotProviderUrl };
