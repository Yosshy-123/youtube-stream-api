'use strict';
// The Innertube player request itself.
//
// fetchPlayer(videoId, client, session?, signal?) -> parsed player
// response. The session may also be a resolver function returning
// it (or a promise of it): service.js passes one so the session
// is resolved when this fetch actually starts — inside the
// concurrency limiter's job — not when the round queued it. A
// round that waited in the queue therefore runs on the session
// current at its start, never on one that was replaced or
// flagged while it waited. A resolver failure propagates
// untouched: it is a session failure, not an upstream answer.
// The session (see session.js) carries three proofs that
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
// together — a body that trickles forever is still a hung fetch;
// session resolution before it is bounded separately by the
// session provider's own cap)
// and the decoded body is capped at 8MiB, far above a real player
// response, so a misbehaving upstream cannot grow memory without
// bound.

const https = require('https');
const { httpError, abortError, isAbortError } = require('./errors');
const { decodeResponse } = require('./decode');
const { drainErrorBody } = require('./drain');

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

// Structural caps checked before JSON.parse. The byte cap alone
// does not bound what parse builds: an 8MiB body of nothing but
// nesting brackets or tiny tokens expands into hundreds of MB of
// heap and seconds of synchronous parse time inside one
// concurrency slot. A real player response nests a few levels and
// carries thousands of structural tokens, so these caps sit far
// above it while rejecting junk structure before it is built.
// The scan is a single pass that skips string contents with a
// native search (URLs are most of the bytes); on a normal-sized
// response it costs a small fraction of the parse itself.
const MAX_JSON_DEPTH = 64;
const MAX_JSON_TOKENS = 250_000;
// Escaped quotes inside strings are the scan's slow path (one
// native search per escape); a real response carries a handful.
// Past this many the body is junk structure by any measure, and
// rejecting it keeps the scan itself from becoming the CPU
// amplification it exists to prevent.
const MAX_JSON_ESCAPED_QUOTES = 20_000;
// Bytes outside strings that are not structural — whitespace,
// digits, literal letters. A real response carries a few KB of
// them; megabytes of them are junk the byte loop would otherwise
// walk in full before parse rejects or accepts it.
const MAX_JSON_PLAIN_BYTES = 262_144;
function jsonStructureOk(buf) {
  let depth = 0;
  let tokens = 0;
  let escapedQuotes = 0;
  let plainBytes = 0;
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const c = buf[i++];
    if (c === 0x22) {
      // String: skip to its closing quote. A quote preceded by an
      // odd run of backslashes is escaped and does not close it.
      if (++tokens > MAX_JSON_TOKENS) return false;
      for (;;) {
        const q = buf.indexOf(0x22, i);
        if (q === -1) return true; // unterminated: parse judges it
        let backslashes = 0;
        for (let j = q - 1; j >= 0 && buf[j] === 0x5c; j--) backslashes++;
        i = q + 1;
        if (backslashes % 2 === 0) break;
        if (++escapedQuotes > MAX_JSON_ESCAPED_QUOTES) return false;
      }
    } else if (c === 0x7b || c === 0x5b) {
      if (++depth > MAX_JSON_DEPTH) return false;
      if (++tokens > MAX_JSON_TOKENS) return false;
    } else if (c === 0x7d || c === 0x5d) {
      depth--;
      if (++tokens > MAX_JSON_TOKENS) return false;
    } else if (c === 0x2c || c === 0x3a) {
      if (++tokens > MAX_JSON_TOKENS) return false;
    } else if (++plainBytes > MAX_JSON_PLAIN_BYTES) {
      return false;
    }
  }
  return true;
}


// Parse an HTTP-date in any of its three formats (IMF-fixdate,
// RFC 850, asctime), always as GMT, validating the calendar date
// and that the named weekday is the date's actual weekday.
// Date.parse is not used: it reads a missing zone as local time
// and accepts spellings no HTTP-date allows.
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const WEEKDAYS_LONG = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };
function parseHttpDate(text) {
  let weekday;
  let day;
  let month;
  let year;
  let time;
  let m = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(text);
  if (m) {
    weekday = WEEKDAYS[m[1]];
    day = Number(m[2]);
    month = MONTHS[m[3]];
    year = Number(m[4]);
    time = m[5];
  } else if (
    (m = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(text))
  ) {
    weekday = WEEKDAYS_LONG[m[1]];
    day = Number(m[2]);
    month = MONTHS[m[3]];
    year = 2000 + Number(m[4]);
    if (year > new Date().getUTCFullYear() + 50) year -= 100;
    time = m[5];
  } else if (
    (m = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([ \d]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(text))
  ) {
    weekday = WEEKDAYS[m[1]];
    month = MONTHS[m[2]];
    day = Number(m[3]);
    time = m[4];
    year = Number(m[5]);
  } else {
    return NaN;
  }
  const [hour, minute, second] = time.split(':').map(Number);
  if (hour > 23 || minute > 59 || second > 60) return NaN;
  const date = new Date(Date.UTC(year, month, day, hour, minute, Math.min(second, 59)));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCDay() !== weekday
  ) {
    return NaN;
  }
  return date.getTime();
}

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
  return async function fetchPlayer(id, client, sessionArg, signal) {
    if (signal?.aborted) throw abortError();
    const session =
      typeof sessionArg === 'function' ? await sessionArg() : sessionArg;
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
    let decodedStages = null;
    let timedOut = false;
    const destroyUpstream = (err) => {
      // Every decode stage, not just the ends: a middle decoder
      // left undestroyed would linger on a body nobody reads.
      for (const stage of decodedStages ?? []) {
        try {
          stage.destroy(err);
        } catch {
          // Already gone; the error that matters is the one being raised.
        }
      }
      try {
        if (resRef && !decodedStages) resRef.destroy(err);
      } catch {
        // Same as above.
      }
      try {
        if (req) req.destroy(err);
      } catch {
        // Same as above.
      }
    };
    // Destroying the request does not settle it while the agent is
    // still establishing the connection (a stalled proxy CONNECT
    // delivers neither response nor error until it completes), so
    // the deadline and the disconnect signal also race the fetch
    // itself: the caller settles on time and frees its concurrency
    // slot, and whatever arrives late is destroyed unread.
    let abandon;
    const abandoned = new Promise((_, reject) => {
      abandon = reject;
    });
    abandoned.catch(() => {}); // the race below is the real consumer
    const onAbort = () => {
      destroyUpstream(abortError());
      abandon(abortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const deadline = setTimeout(() => {
      timedOut = true;
      destroyUpstream(new Error('upstream timeout'));
      abandon(httpError(502, 'upstream timeout'));
    }, timeoutMs);
    // The deadline timer stays ref'd: it is the guarantee that this
    // fetch settles, so it must outlive a stalled socket.

    const run = async () => {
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
            // The agent does not forward `signal` to its
            // createConnection, so the same signal rides under a
            // second name the proxy agent reads: a disconnect (or
            // the deadline destroying this request) then tears a
            // still-pending proxy CONNECT down instead of leaving
            // it to stall outside the agent's socket limit.
            ...(signal ? { signal, proxyConnectSignal: signal } : {}),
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
      if (timedOut) {
        destroyUpstream(new Error('upstream timeout'));
        throw httpError(502, 'upstream timeout');
      }
      if (res.statusCode !== 200) {
        // The error body is drained behind the error, bounded
        // (drain.js): read to its end inside the cap and grace,
        // the socket returns to the keep-alive pool for reuse;
        // past either bound it is destroyed instead. The caller
        // never waits for the drain.
        drainErrorBody(res, req);
        // The upstream status rides along on the error: an HTTP-level 403
        // or 429 is a refusal just like LOGIN_REQUIRED, and service.js treats it
        // as one (session replacement + retry). The outward answer stays
        // 502 either way — only the retry behaviour changes.
        const err = httpError(502, `upstream HTTP ${res.statusCode}`);
        if (res.statusCode === 403 || res.statusCode === 429) err.upstreamStatusCode = res.statusCode;
        if (res.statusCode === 403 || res.statusCode === 429) {
          // Retry-After is either delay-seconds (a non-negative
          // integer) or an HTTP-date. Anything else — a fraction, a
          // sign, free text Date.parse happens to accept — is not a
          // wait the upstream actually named and is ignored. The
          // wait is capped at one hour either way.
          const retryAfter = res.headers?.['retry-after'];
          let ms = NaN;
          if (typeof retryAfter === 'string') {
            const text = retryAfter.trim();
            if (/^\d+$/.test(text)) ms = Number(text) * 1000;
            else ms = parseHttpDate(text) - Date.now();
          }
          // A delay-seconds value with hundreds of digits overflows
          // to Infinity; that is still a wait the upstream named,
          // so it caps at one hour like any other over-long wait
          // instead of being dropped as unparseable.
          if (ms > 0) err.retryAfterMs = Math.min(ms, 3_600_000);
        }
        throw err;
      }
      // decode.js pipes the response through whatever codings the
      // header names (gzip / x-gzip / deflate, several in sequence)
      // and forwards stage errors to the final stream, so the read
      // below fails with them instead of crashing on an unlistened
      // error event.
      let decoded;
      try {
        const decodedResponse = decodeResponse(res, res.headers?.['content-encoding']);
        decoded = decodedResponse.stream;
        decodedStages = decodedResponse.stages;
      } catch {
        // Too many decoder stages (decode.js cap): a decode failure
        // like any other, and the socket is destroyed rather than
        // left streaming a body nobody will read.
        res.on('error', () => {});
        destroyUpstream(new Error('upstream response could not be decoded'));
        throw httpError(502, 'upstream response could not be decoded');
      }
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
        if (e.code === 'DECODE_TOO_LARGE') {
          destroyUpstream(e);
          throw httpError(502, 'upstream response too large');
        }
        if (signal?.aborted || isAbortError(e)) throw abortError();
        if (timedOut) throw httpError(502, 'upstream timeout');
        // A decode failure leaves the upstream body unread and the
        // socket mid-stream: destroy it instead of returning a
        // poisoned socket to the keep-alive pool.
        destroyUpstream(e);
        throw httpError(502, 'upstream response could not be decoded');
      }
      const rawBody = Buffer.concat(chunks);
      if (!jsonStructureOk(rawBody)) {
        throw httpError(502, 'upstream returned invalid JSON');
      }
      let parsed;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw httpError(502, 'upstream returned invalid JSON');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw httpError(502, 'upstream returned invalid JSON');
      }
      return parsed;
    };
    try {
      return await Promise.race([run(), abandoned]);
    } finally {
      clearTimeout(deadline);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  };
}

module.exports = { createPlayerClient };
