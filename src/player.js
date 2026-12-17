'use strict';
// The Innertube player request itself.
//
// fetchPlayer(videoId, client, session?, signal?) -> parsed player
// response. The session may also be a resolver function returning
// it (or a promise of it). service.js memoizes one resolution per
// round, taken when the round's first fetch job actually starts
// inside the concurrency limiter — not when the round queued — so
// a queued round does not run on a session replaced or flagged
// while it waited; later fetches in the round share that same
// resolution. A resolver failure propagates untouched: it is a
// session failure, not an upstream answer.
//
// The session (see session.js) may be absent entirely, and each
// proof it carries may be missing: visitorId (X-Goog-Visitor-Id;
// datacenter IPs get LOGIN_REQUIRED for many videos without one),
// cookie (the homepage cookies of that session), and poToken
// (serviceIntegrityDimensions.poToken, only when a PO token
// provider is configured and a token is in hand; see pot.js).
// The signal is the client-disconnect signal from the HTTP layer:
// when it fires, the upstream request is destroyed instead of
// finishing a fetch nobody is waiting for.
//
// One fetch gets a total deadline (timeoutMs, headers and body
// together; session resolution before it is bounded separately)
// and the decoded body is capped, so a misbehaving upstream cannot
// grow memory without bound.

const https = require('https');
const { httpError, abortError, isAbortError, MAX_RETRY_AFTER_MS } = require('./errors');
const { decodeResponse } = require('./decode');
const { drainErrorBody } = require('./drain');

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
// Decoded bytes held by all fetches in flight together. The
// per-fetch cap does not bound the total across concurrent
// fetches; a normal response is a few hundred KB, so this budget
// is reached only by a run of abnormally large bodies, and the
// fetch that crosses it fails instead of growing the total.
const MAX_IN_FLIGHT_DECODED_BYTES = 32 * 1024 * 1024;

// Structural caps checked before JSON.parse. The byte cap alone
// does not bound what parse builds: a body of nothing but nesting
// brackets or tiny tokens expands into far more heap and parse
// time than its size suggests, inside one concurrency slot. A real
// player response nests a few levels and carries thousands of
// structural tokens, a handful of escaped quotes inside strings
// (the scan's slow path: one native search per escape), and a few
// KB of non-structural bytes outside strings (whitespace, digits,
// literal letters) — so every cap sits far above a real response
// while rejecting junk structure before it is built, and the scan
// itself cannot become the CPU amplification it exists to
// prevent. The scan is a single pass that skips string contents
// with a native search (URLs are most of the bytes).
const MAX_JSON_DEPTH = 64;
const MAX_JSON_TOKENS = 250_000;
const MAX_JSON_ESCAPED_QUOTES = 20_000;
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
const MONTHS = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const WEEKDAYS_LONG = {
  Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3,
  Thursday: 4, Friday: 5, Saturday: 6,
};
const MONTH_PATTERN = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';
const IMF_FIXDATE_RE = new RegExp(
  `^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\\d{2}) (${MONTH_PATTERN}) (\\d{4}) (\\d{2}:\\d{2}:\\d{2}) GMT$`
);
const RFC_850_RE = new RegExp(
  '^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), ' +
    `(\\d{2})-(${MONTH_PATTERN})-(\\d{2}) (\\d{2}:\\d{2}:\\d{2}) GMT$`
);
const ASCTIME_RE = new RegExp(
  `^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (${MONTH_PATTERN}) ([ \\d]\\d) (\\d{2}:\\d{2}:\\d{2}) (\\d{4})$`
);
function parseHttpDate(text) {
  let weekday;
  let day;
  let month;
  let year;
  let time;
  let m = IMF_FIXDATE_RE.exec(text);
  if (m) {
    weekday = WEEKDAYS[m[1]];
    day = Number(m[2]);
    month = MONTHS[m[3]];
    year = Number(m[4]);
    time = m[5];
  } else if (
    (m = RFC_850_RE.exec(text))
  ) {
    weekday = WEEKDAYS_LONG[m[1]];
    day = Number(m[2]);
    month = MONTHS[m[3]];
    year = 2000 + Number(m[4]);
    if (year > new Date().getUTCFullYear() + 50) year -= 100;
    time = m[5];
  } else if (
    (m = ASCTIME_RE.exec(text))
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
// maxInFlightDecodedBytes likewise, so the budget above can be
// exercised without staging tens of megabytes.
function createPlayerClient({
  agent,
  apiKey,
  timeoutMs,
  requestImpl = https.request,
  maxInFlightDecodedBytes = MAX_IN_FLIGHT_DECODED_BYTES,
}) {
  let inFlightDecodedBytes = 0;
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
    // This fetch's share of the in-flight decoded-byte budget
    // (see MAX_IN_FLIGHT_DECODED_BYTES). Charged per chunk as it
    // is retained, released when the fetch itself settles — not
    // when the deadline/abort race below settles the caller,
    // because the chunks are held until the fetch unwinds.
    let reservedDecodedBytes = 0;
    const reserveDecodedBytes = (n) => {
      if (inFlightDecodedBytes + n > maxInFlightDecodedBytes) return false;
      inFlightDecodedBytes += n;
      reservedDecodedBytes += n;
      return true;
    };
    const releaseDecodedBytes = () => {
      inFlightDecodedBytes -= reservedDecodedBytes;
      reservedDecodedBytes = 0;
    };
    // Destroying something already gone is not a failure: the
    // error that matters is the one being raised.
    const tryDestroy = (target, err) => {
      try {
        target?.destroy(err);
      } catch {
        // Already gone.
      }
    };
    const destroyUpstream = (err) => {
      // Every decode stage, not just the ends: a middle decoder
      // left undestroyed would linger on a body nobody reads.
      for (const stage of decodedStages ?? []) tryDestroy(stage, err);
      if (!decodedStages) tryDestroy(resRef, err);
      tryDestroy(req, err);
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
        const resolveResponse = (v) => {
          if (!settled) {
            settled = true;
            resolve(v);
          }
        };
        const rejectResponse = (e) => {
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
            // Pinned to Node's documented default so NODE_OPTIONS
            // cannot move the header-size bound (see session.js).
            maxHeaderSize: 16_384,
            // Node's agent does not forward `signal` to
            // createConnection, but it does forward other request
            // options, so the disconnect signal also rides as
            // proxyConnectSignal, which the proxy agent reads
            // (agent.js connectSignalOf): a disconnect then tears
            // a still-pending CONNECT down instead of leaving it
            // outside the agent's socket limit. The deadline is
            // separate — it bounds a pending CONNECT through the
            // request timeout above, not through this signal.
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
          resolveResponse
        );
        req.on('timeout', () => {
          timedOut = true;
          destroyUpstream(new Error('upstream timeout'));
        });
        req.on('error', rejectResponse);
        // A 101 answer arrives as 'upgrade', not the response
        // callback; unlistened, neither response nor error
        // follows and the fetch would sit out its deadline. An
        // upgrade is not a player answer: fail now (session.js
        // does the same for the homepage fetch).
        req.on('upgrade', (upgradeRes, socket) => {
          socket.destroy();
          rejectResponse(new Error('upstream switching protocols'));
        });
        // The signal may have fired while the request was being
        // created, before destroyUpstream had anything to destroy.
        // An aborted request is not ended: nothing is sent for a
        // fetch nobody is waiting for.
        if (signal?.aborted) onAbort();
        else req.end(body);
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
        // Bounded background drain for socket reuse (drain.js);
        // the caller never waits for it.
        drainErrorBody(res, req);
        // The upstream status rides along on the error: an HTTP-level 403
        // or 429 is a refusal just like LOGIN_REQUIRED, and service.js treats it
        // as one (session replacement + retry). The outward answer stays
        // 502 either way — only the retry behaviour changes.
        const err = httpError(502, `upstream HTTP ${res.statusCode}`);
        if (res.statusCode === 403 || res.statusCode === 429) err.upstreamStatusCode = res.statusCode;
        // A 503's Retry-After is honoured the same way (the
        // failure entry is held for the named wait), but a 503 is
        // not a refusal: it earns no upstreamStatusCode, so no
        // session replacement or retry loop treats it as one.
        if (res.statusCode === 403 || res.statusCode === 429 || res.statusCode === 503) {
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
          if (ms > 0) err.retryAfterMs = Math.min(ms, MAX_RETRY_AFTER_MS);
        }
        throw err;
      }
      // Decoding and stage-error forwarding: decode.js.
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
          if (total > MAX_RESPONSE_BYTES || !reserveDecodedBytes(chunk.length)) {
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
      // A single chunk needs no concat copy. The body stays bytes
      // until parse: the structural scan works on bytes, so also
      // holding a decoded string form would retain more, not less.
      let rawBody = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
      // A UTF-8 BOM is an encoding artifact, not JSON content:
      // JSON.parse would refuse the whole body over it, so the one
      // leading BOM is dropped before the structure scan, and the
      // scan's caps judge the same bytes parse will see.
      if (
        rawBody.length >= 3 &&
        rawBody[0] === 0xef &&
        rawBody[1] === 0xbb &&
        rawBody[2] === 0xbf
      ) {
        rawBody = rawBody.subarray(3);
      }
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
    const running = run();
    // Released on the fetch's own settle, whichever way the race
    // below went (see reservedDecodedBytes above).
    running.then(releaseDecodedBytes, releaseDecodedBytes);
    try {
      return await Promise.race([running, abandoned]);
    } finally {
      clearTimeout(deadline);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  };
}

module.exports = { createPlayerClient };
