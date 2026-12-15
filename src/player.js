'use strict';
// The Innertube player request itself.
//
// fetchPlayer(videoId, client, session?, signal?) -> parsed player
// response. The session (see session.js) carries three proofs that
// the request comes from a browsing session, not a bare script:
//   visitorId - sent as X-Goog-Visitor-Id. Datacenter IPs get "confirm
//               you're not a bot" (LOGIN_REQUIRED) for many videos
//               without one, and pass with one.
//   cookie    - the homepage cookies belonging to that same session.
//   poToken   - a Proof-of-Origin token bound to the visitor session,
//               sent as serviceIntegrityDimensions.poToken when a PO
//               token provider is configured (see pot.js).
// The signal is the client-disconnect signal from the HTTP layer:
// when it fires, the upstream request is destroyed instead of
// finishing a fetch nobody is waiting for.
//
// One fetch gets a total deadline (timeoutMs, headers and body
// together — a body that trickles forever is still a hung fetch)
// and the decoded body is capped at 8MiB, far above a real player
// response, so a misbehaving upstream cannot grow memory without
// bound.

const https = require('https');
const zlib = require('zlib');
const { httpError, abortError, isAbortError } = require('./errors');

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

// Content-Encoding tokens are case-insensitive.
const isGzipEncoded = (header) =>
  typeof header === 'string' && header.split(',').some((t) => t.trim().toLowerCase() === 'gzip');

// The request body is static per client except for the video id and
// the optional PO token; the static prefix is built once per client.
const bodyPrefixes = new WeakMap();
function bodyPrefix(client) {
  let prefix = bodyPrefixes.get(client);
  if (!prefix) {
    prefix =
      `{"context":{"client":${JSON.stringify(client.context)}},` +
      '"videoId":';
    bodyPrefixes.set(client, prefix);
  }
  return prefix;
}

// requestImpl is injectable for tests; production uses https.request.
function createPlayerClient({ agent, apiKey, timeoutMs, requestImpl = https.request }) {
  return async function fetchPlayer(id, client, session, signal) {
    if (signal?.aborted) throw abortError();
    const body =
      bodyPrefix(client) +
      JSON.stringify(id) +
      ',"racyCheckOk":true,"contentCheckOk":true' +
      (session?.poToken
        ? `,"serviceIntegrityDimensions":{"poToken":${JSON.stringify(session.poToken)}}`
        : '') +
      '}';

    let req = null;
    let resRef = null;
    let decodedRef = null;
    let timedOut = false;
    const destroyUpstream = (err) => {
      try {
        if (decodedRef && decodedRef !== resRef) decodedRef.destroy(err);
      } catch {
        // Already gone; the error that matters is the one being raised.
      }
      try {
        if (resRef) resRef.destroy(err);
      } catch {
        // Same as above.
      }
      try {
        if (req) req.destroy(err);
      } catch {
        // Same as above.
      }
    };
    const onAbort = () => destroyUpstream(abortError());
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const deadline =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            destroyUpstream(new Error('upstream timeout'));
          }, timeoutMs)
        : null;
    // The deadline timer stays ref'd: it is the guarantee that this
    // fetch settles, so it must outlive a stalled socket.

    try {
      const res = await new Promise((resolve, reject) => {
        let settled = false;
        const ok = (v) => {
          if (!settled) {
            settled = true;
            resolve(v);
          }
        };
        const ng = (e) => {
          if (!settled) {
            settled = true;
            reject(e);
          }
        };
        req = requestImpl(
          {
            hostname: 'www.youtube.com',
            path: `/youtubei/v1/player?key=${apiKey}&prettyPrint=false`,
            method: 'POST',
            agent,
            timeout: timeoutMs,
            ...(signal ? { signal } : {}),
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              'Accept-Encoding': 'gzip', // the player JSON compresses to a fraction of its raw size
              'User-Agent': client.context.userAgent,
              'X-Youtube-Client-Name': client.clientIdHeader,
              'X-Youtube-Client-Version': client.context.clientVersion,
              ...(session?.visitorId ? { 'X-Goog-Visitor-Id': session.visitorId } : {}),
              ...(session?.cookie ? { Cookie: session.cookie } : {}),
            },
          },
          ok
        );
        req.on('timeout', () => {
          timedOut = true;
          destroyUpstream(new Error('upstream timeout'));
        });
        req.on('error', ng);
        // The signal may have fired while the request was being
        // created, before destroyUpstream had anything to destroy.
        if (signal?.aborted) onAbort();
        req.end(body);
      }).catch((e) => {
        if (signal?.aborted || isAbortError(e)) throw abortError();
        if (timedOut) throw httpError(502, 'upstream timeout');
        throw httpError(502, 'upstream request failed');
      });
      resRef = res;

      if (signal?.aborted) {
        destroyUpstream(abortError());
        throw abortError();
      }
      if (res.statusCode !== 200) {
        // The error body is not read: destroy instead of draining
        // an unbounded body on a pooled socket.
        res.on('error', () => {});
        destroyUpstream(new Error(`upstream HTTP ${res.statusCode}`));
        // The upstream status rides along on the error: an HTTP-level 403
        // or 429 is a refusal just like LOGIN_REQUIRED, and service.js treats it
        // as one (session replacement + retry). The outward answer stays
        // 502 either way — only the retry behaviour changes.
        const err = httpError(502, `upstream HTTP ${res.statusCode}`);
        if (res.statusCode === 403 || res.statusCode === 429) err.upstreamStatusCode = res.statusCode;
        if (res.statusCode === 429) {
          const retryAfter = res.headers?.['retry-after'];
          const seconds = Number(retryAfter);
          const ms = Number.isFinite(seconds)
            ? seconds * 1000
            : Date.parse(retryAfter) - Date.now();
          if (Number.isFinite(ms) && ms > 0) err.retryAfterMs = Math.min(ms, 3_600_000);
        }
        throw err;
      }
      const decoded = isGzipEncoded(res.headers?.['content-encoding'])
        ? res.pipe(zlib.createGunzip())
        : res;
      decodedRef = decoded;
      // A piped response's own error does not reach the gunzip
      // stream (and an unlistened error event would crash the
      // process); forward it so the read below fails with it.
      if (decoded !== res) res.on('error', (e) => decoded.destroy(e));
      const chunks = [];
      let total = 0;
      try {
        for await (const chunk of decoded) {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            destroyUpstream(new Error('upstream response too large'));
            throw httpError(502, 'upstream response too large');
          }
          chunks.push(chunk);
        }
      } catch (e) {
        if (e.code === 502) throw e;
        if (signal?.aborted || isAbortError(e)) throw abortError();
        if (timedOut) throw httpError(502, 'upstream timeout');
        throw httpError(502, 'upstream response could not be decoded');
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw httpError(502, 'upstream returned invalid JSON');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw httpError(502, 'upstream returned invalid JSON');
      }
      return parsed;
    } finally {
      if (deadline) clearTimeout(deadline);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  };
}

module.exports = { createPlayerClient };
