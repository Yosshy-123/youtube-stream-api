'use strict';
// Optional PO (Proof-of-Origin) token provider. When POT_PROVIDER_URL
// points at a bgutil-ytdlp-pot-provider server (the yt-dlp ecosystem's
// BotGuard token minter), tokens bound to the current visitor session
// are minted, cached per binding until their stated expiry (a
// background replacement mint starts shortly before it, while the
// cached token keeps being served), and attached to player requests.
//
// Two failure-proofing rules, detailed at the functions below:
//   - Any provider failure degrades to "no token" (or a still-valid
//     cached token): a token must never become a new way for
//     requests to fail, and a failed mint suppresses re-asking for
//     a while, provider-wide.
//   - The request path never waits for a mint. Only the
//     refusal-retry path waits, and only up to a soft deadline;
//     background mints land in the cache for the next request.
//
// The provider's Rust build can work through an egress proxy; the
// Node.js build may not reach BotGuard through one, depending on
// the environment.

const { isWellFormedHostname, bareHost } = require('./hostname');

const FAILURE_SUPPRESS_MS = 30_000;
// A token is a short credential, not a document: anything longer is
// a misbehaving provider, treated as a failed mint. And however far
// out a provider claims the expiry is, a token is never cached
// beyond the ~6h lifetime tokens actually have.
const MAX_TOKEN_LENGTH = 8_192;
const MAX_TOKEN_LIFETIME_MS = 6 * 3_600_000;
// The provider's whole answer (a token and its expiry) is capped
// as it arrives; a token stating no usable expiry is cached for
// the fallback lifetime, margin rule included.
const MAX_PROVIDER_RESPONSE_BYTES = 65_536;
const FALLBACK_TOKEN_LIFETIME_MS = 3_600_000;
// Background re-mint starts this long before expiry; the cached
// token keeps being served until it actually expires.
const EXPIRY_MARGIN_MS = 300_000;
// Cap for the per-binding maps and for mints in flight across
// bindings (see prune() / request()).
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
  // The scheme must be spelled with its slashes, as in
  // parseProxyUrl: "http:host" parses as the same URL but is
  // not the documented form.
  if (!/^https?:\/\//i.test(text)) throw invalid();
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
  // anywhere else must be https. Only the literal loopback
  // spellings below count: a subdomain of localhost resolves
  // wherever the resolver sends it. The parser has already
  // normalized exotic IPv4 spellings ("0x7f.1") to dotted
  // decimal, so the loopback test sees the real address.
  if (url.protocol === 'http:') {
    const host = bareHost(url.hostname.toLowerCase()).replace(/\.$/, '');
    const loopback =
      host === 'localhost' ||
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
  // Tokens are cached per binding: the session pool rotates between
  // sessions, and a single-slot cache would re-mint on every
  // rotation. binding -> { token, until, refreshAt }: until is the
  // hard expiry; refreshAt (EXPIRY_MARGIN_MS earlier, when the
  // token lived long enough to have one) is when a background
  // replacement mint starts while the cached token keeps serving.
  const cache = new Map();
  const failedUntil = new Map(); // binding -> { until, at }
  let providerFailedUntil = 0; // the same suppression, provider-wide
  let providerFailedAt = 0; // when that failure was recorded (see clearSuppressionForSuccess)
  const inflight = new Map(); // binding -> { promise, mint } (see request())
  // When a foreground forced mint last landed per binding (see the
  // dedupe in request()).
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
    // Sweep expired entries, then evict oldest first past the cap.
    const pruneMap = (map, expired) => {
      for (const [k, v] of map) if (expired(v)) map.delete(k);
      while (map.size > MAX_CACHE_ENTRIES) {
        map.delete(map.keys().next().value); // oldest first
      }
    };
    pruneMap(cache, (v) => now >= v.until);
    pruneMap(failedUntil, (v) => now >= v.until);
    pruneMap(forcedMintAt, (at) => now - at >= FORCED_MINT_DEDUPE_MS);
  }

  const touch = (binding) => {
    const hit = cache.get(binding);
    if (hit) {
      cache.delete(binding); // re-insert as the newest entry
      cache.set(binding, hit);
    }
    return hit;
  };

  // A failed mint (an already-expired token included) is not
  // retried inside the suppression window, on either the zero-wait
  // or the refresh path. The suppression covers the whole provider,
  // not just the binding that failed: a dead provider must not be
  // re-asked by every new session the pool rotates to.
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

  // Abandon a response body unread: cancelling is best-effort,
  // and its failure changes nothing about the mint's outcome.
  const cancelBody = (body) => {
    try {
      body?.cancel()?.catch(() => {});
    } catch {
      // Body already gone.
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
        cancelBody(res.body);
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
        if (total > MAX_PROVIDER_RESPONSE_BYTES) {
          cancelBody(res.body);
          throw new Error('PO provider response too large');
        }
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString('utf8');
      // A UTF-8 BOM is an encoding artifact, not JSON content:
      // JSON.parse would refuse the whole body over it, so the one
      // leading BOM is dropped before parsing (as in player.js).
      const { poToken, expiresAt } = JSON.parse(text.replace(/^\uFEFF/, ''));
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
        until = now + FALLBACK_TOKEN_LIFETIME_MS;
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
        // The dedupe stamp itself is written by request()'s
        // settle handler, not here (see there); this only
        // records that a fresh token landed, and when.
        mint.landedAt = now;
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

  // The still-valid cached token for a binding, or null. Judged at
  // call time: a token that expired while a mint ran is not a
  // fallback.
  const validCached = (binding) => {
    const hit = cache.get(binding);
    return hit && Date.now() < hit.until ? hit.token : null;
  };

  // One mint per binding at a time, whoever asks: a refresh that
  // arrives while a background mint is already running joins it
  // instead of starting a second mint for the same binding.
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
    const mint = { foregroundForce, landedAt: null };
    entry = { mint, promise: null };
    entry.promise = fetchToken(binding, mint).then((token) => {
      // Settle handling, in one place and in this order: the
      // in-flight entry goes first, then the dedupe stamp is
      // written. A forced refresh that joined this mint at
      // any moment before this handler ran -- including the
      // microtask window after fetchToken returned, when a
      // stamp written inside fetchToken would already have
      // been decided without it -- has marked the mint by
      // now, so its landing stamps the window. A refresh
      // arriving after this handler finds no in-flight entry
      // and answers from the stamp instead of minting again.
      if (inflight.get(binding) === entry) inflight.delete(binding);
      if (mint.foregroundForce && mint.landedAt !== null) {
        forcedMintAt.delete(binding);
        forcedMintAt.set(binding, mint.landedAt);
        prune(); // enforce the cap after the insert
      }
      return token ?? validCached(binding);
    });
    inflight.set(binding, entry);
    return entry.promise;
  }

  const withSoftDeadline = (p) => {
    let timer;
    return Promise.race([
      p,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), softTimeoutMs);
        timer.unref();
      }),
    ]).finally(() => clearTimeout(timer));
  };

  return {
    // Zero-wait: a missing token is minted in the background and
    // lands in cache for the next request.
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
    // The refusal-retry path, where a fresh token may be what
    // rescues the request: the soft deadline applies (the mint
    // still lands in cache either way), and a mint that fails or
    // outlasts it falls back to the still-valid cached token
    // instead of discarding it for none. Force means "ignore the
    // cached token", never "retry a provider that just failed".
    refresh: (binding) =>
      withSoftDeadline(request(binding, true, true)).then(
        (token) => token ?? validCached(binding)
      ),
  };
}

module.exports = { createPotProvider, parsePotProviderUrl };
