'use strict';
// The Innertube player request.
// fetchPlayer(videoId, client, resolveSession, { signal, priorityLane })
// returns the parsed response — the same call shape service.js
// uses, so the limiter in server.js passes it through.
// resolveSession is called when this fetch
// actually starts (inside the limiter), not when it queued;
// service.js owns what it resolves to, including swapping in a
// replacement session for a round's later fetches
// (adoptSession there) — this client neither memoizes nor
// replaces sessions. A resolver failure propagates untouched.
//
// The session may be absent; when present its visitorId goes
// in X-Goog-Visitor-Id. The signal is client disconnect: firing
// destroys the upstream request. One fetch gets a total
// deadline (headers and body; session resolution is outside
// it) and a decoded-body cap. Exactly one attempt is made;
// retry and session replacement are service.js/session.js
// decisions.

const { httpError, abortError, isAbortError } = require('./errors');
const { decodeResponse } = require('./decode');
const { drainErrorBody } = require('./drain');

// Per-fetch cap on raw and decoded bytes alike (decode.js
// enforces both); design choice.
const MAX_RESPONSE_BYTES = 8 * 1_024 * 1_024;
// The in-flight decoded budget (config.js, injected) bounds
// the decoded chunks all fetches retain together: the
// per-fetch cap does not bound that total, and the fetch
// whose next chunk would cross the budget fails instead of
// growing it. That failure is local (localResourceFailure,
// errors.js): it says nothing about the route, so service.js
// neither records it in the failure cache nor counts it in
// the cooldown denominator; the outward answer stays 502.
// Only retained chunks are charged — the
// concatenated body, its string form, the parsed object and
// decoder-internal buffers are not — so it bounds one named
// retention, not total heap.

// Body prefix is static per client; built once.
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

function createPlayerClient({
  agent,
  apiKey,
  timeoutMs,
  requestImpl,
  maxInFlightDecodedBytes,
  maxHeaderSizeBytes,
}) {
  let inFlightDecodedBytes = 0;
  return async function fetchPlayer(id, client, resolveSession, { signal }) {
    if (signal.aborted) throw abortError();
    const session = await resolveSession();
    if (signal.aborted) throw abortError();
    // racyCheckOk/contentCheckOk are fixed values sent upstream
    // as-is; this code does not judge their effect.
    const body =
      bodyPrefix(client) +
      JSON.stringify(id) +
      ',"racyCheckOk":true,"contentCheckOk":true}';

    let req = null;
    let resRef = null;
    let decodedStages = null;
    let timedOut = false;
    // Charged per retained chunk only (see the budget above),
    // released when the fetch itself settles — not when the
    // race below settles the caller, because chunks are held
    // until the fetch unwinds.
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
    const destroyUpstream = (err) => {
      // Every stage: a middle decoder left undestroyed would
      // linger on a body nobody reads.
      for (const stage of decodedStages ?? []) stage.destroy(err);
      if (!decodedStages) resRef?.destroy(err);
      req?.destroy(err);
    };
    // Destroying the request does not settle it while the agent
    // is still connecting (a stalled CONNECT delivers neither
    // response nor error), so deadline and disconnect also race
    // the fetch: the caller settles on time, freeing its slot,
    // and whatever arrives late is destroyed unread.
    let abandon;
    const abandoned = new Promise((_, reject) => {
      abandon = reject;
    });
    abandoned.catch(() => {});
    // One signal for disconnect and deadline alike, handed to
    // the proxy agent as proxyConnectSignal: a fetch abandoned
    // by either must not start a CONNECT when the agent queue
    // later reaches it.
    const connectController = new AbortController();
    const onAbort = () => {
      connectController.abort();
      destroyUpstream(abortError());
      abandon(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      connectController.abort();
      destroyUpstream(new Error('upstream timeout'));
      abandon(httpError(502, 'upstream timeout'));
    }, timeoutMs);
    // Ref'd, unlike the background timers elsewhere: it
    // guarantees this awaited fetch settles even if nothing
    // else holds the process.

    const run = async () => {
      const res = await new Promise((resolve, reject) => {
        req = requestImpl(
          {
            hostname: 'www.youtube.com',
            path: `/youtubei/v1/player?key=${apiKey}&prettyPrint=false`,
            method: 'POST',
            agent,
            timeout: timeoutMs,
            maxHeaderSize: maxHeaderSizeBytes,
            // Node's agent does not forward `signal` to
            // createConnection but forwards other options, so
            // the combined disconnect/deadline signal also rides
            // as proxyConnectSignal for the proxy agent: either
            // tears a pending CONNECT down instead of leaving
            // it outside the socket limit, and an abandoned
            // fetch queued in the agent starts no CONNECT.
            signal,
            proxyConnectSignal: connectController.signal,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              'Accept-Encoding': 'gzip',
              'User-Agent': client.context.userAgent,
              'X-Youtube-Client-Name': client.clientIdHeader,
              'X-Youtube-Client-Version': client.context.clientVersion,
              ...(session?.visitorId ? { 'X-Goog-Visitor-Id': session.visitorId } : {}),
            },
          },
          resolve
        );
        // No 'timeout' handler: the deadline timer above is
        // armed first with the same timeoutMs, so socket
        // inactivity cannot fire before it. The timeout option
        // itself stays — the proxy agent reads it as its
        // CONNECT cap.
        req.on('error', reject);
        // A 101 arrives as 'upgrade'; unlistened, the fetch
        // would sit out its deadline. Fail now.
        req.on('upgrade', (upgradeRes, socket) => {
          socket.destroy();
          reject(new Error('upstream switching protocols'));
        });
        // Abort may have fired during creation. An aborted
        // request is not ended: nothing is sent.
        if (signal.aborted) onAbort();
        else req.end(body);
      }).catch((e) => {
        if (signal.aborted || isAbortError(e)) throw abortError();
        if (timedOut) throw httpError(502, 'upstream timeout');
        throw httpError(502, 'upstream request failed');
      });
      resRef = res;

      if (signal.aborted) {
        destroyUpstream(abortError());
        throw abortError();
      }
      if (timedOut) {
        destroyUpstream(new Error('upstream timeout'));
        throw httpError(502, 'upstream timeout');
      }
      if (res.statusCode !== 200) {
        drainErrorBody(res, req);
        // An HTTP-level 403/429 is a refusal like
        // LOGIN_REQUIRED; service.js treats it as one (a 429
        // is not retried, and Retry-After is not read). The
        // outward answer stays 502.
        const err = httpError(502, `upstream HTTP ${res.statusCode}`);
        if (res.statusCode === 403 || res.statusCode === 429) err.upstreamStatusCode = res.statusCode;
        throw err;
      }
      let decoded;
      try {
        const decodedResponse = decodeResponse(res, res.headers['content-encoding'], MAX_RESPONSE_BYTES);
        decoded = decodedResponse.stream;
        decodedStages = decodedResponse.stages;
      } catch {
        // Destroy the socket rather than leave it streaming a
        // body nobody will read.
        res.on('error', () => {});
        destroyUpstream(new Error('upstream response could not be decoded'));
        throw httpError(502, 'upstream response could not be decoded');
      }
      const chunks = [];
      let total = 0;
      try {
        for await (const chunk of decoded) {
          total += chunk.length;
          if (!reserveDecodedBytes(chunk.length)) {
            destroyUpstream(new Error('upstream response too large'));
            const err = httpError(502, 'upstream response too large');
            err.localResourceFailure = true;
            throw err;
          }
          chunks.push(chunk);
        }
      } catch (e) {
        if (e.code === 502) throw e;
        if (e.code === 'DECODE_TOO_LARGE') {
          destroyUpstream(e);
          throw httpError(502, 'upstream response too large');
        }
        if (signal.aborted || isAbortError(e)) throw abortError();
        if (timedOut) throw httpError(502, 'upstream timeout');
        // Do not return a mid-stream socket to the pool.
        destroyUpstream(e);
        throw httpError(502, 'upstream response could not be decoded');
      }
      const rawBody = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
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
    // Released on the fetch's own settle, whichever way the
    // race went.
    running.then(releaseDecodedBytes, releaseDecodedBytes);
    try {
      return await Promise.race([running, abandoned]);
    } finally {
      clearTimeout(deadlineTimer);
      signal.removeEventListener('abort', onAbort);
    }
  };
}

module.exports = { createPlayerClient };
