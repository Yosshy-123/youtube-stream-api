'use strict';
// The Innertube player request.
// fetchPlayer(videoId, client, resolveSession, { signal, priorityLane })
// returns the parsed response. priorityLane is the
// limiter's (server.js wraps this client in it and
// passes the same options through); this client reads
// only the signal. resolveSession is called when this
// fetch actually starts (inside the limiter), not when
// it queued; service.js owns what it resolves to,
// including swapping in a replacement session for a
// round's later fetches — this client neither memoizes nor
// replaces sessions. A resolver failure propagates untouched,
// unless the deadline or a disconnect settles the fetch first.
// A deadline that passes while the session is still unresolved
// spent no player request, so that timeout alone states
// sessionResolutionTimeout (errors.js: no failure record, the
// no-status disposition); a deadline after resolution — a
// stalled CONNECT or body included — is an ordinary recorded
// upstream timeout.
//
// The session may be absent; when present its visitorId goes
// in X-Goog-Visitor-Id. The signal is client disconnect: firing
// destroys the upstream request. One fetch gets a total
// deadline covering session resolution, headers and body,
// and a cap on raw and decoded bytes alike. Exactly one
// attempt is made; retry and session replacement are
// service.js/session.js decisions.

const { httpError, abortError, isAbortError } = require('./errors');
const { decodeCapped } = require('./decode');
const { drainErrorBody } = require('./drain');

// Per-fetch cap on raw and decoded bytes alike (decode.js
// enforces both); design choice.
const MAX_RESPONSE_BYTES = 8 * 1_024 * 1_024;
// Fatal decoding: a lossy UTF-8 decode would replace invalid
// bytes with U+FFFD and hand back stated values (stream URLs
// included) upstream never sent, so invalid UTF-8 is invalid
// JSON. ignoreBOM keeps a BOM as U+FEFF, which JSON.parse
// refuses, instead of silently stripping it. Decoding without
// the stream option resets the decoder, so one instance
// serves every fetch.
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// The in-flight decoded budget (config.js, injected) bounds
// the decoded chunks all fetches retain together: the
// per-fetch cap does not bound that total, and the fetch
// whose next chunk would cross the budget fails instead of
// growing it. That failure is local (localResourceFailure,
// errors.js): it says nothing about the route, so
// service.js neither records it in the failure cache
// nor counts it in the cooldown count; the outward
// answer stays 502. Only retained chunks are charged —
// the concatenated body, its string form, the parsed
// object and decoder-internal buffers are not — so it
// bounds one named retention, not total heap.

const timeoutError = (details) => httpError(502, 'upstream timeout', details);
const decodeFailure = () => httpError(502, 'upstream response could not be decoded');
const tooLargeFailure = (details) => httpError(502, 'upstream response too large', details);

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
    let req = null;
    let abortBody = null;
    let timedOut = false;
    let sessionResolved = false;
    // Charged per retained chunk only (see the budget above),
    // released when the fetch itself settles — not when the
    // race below settles the caller, because chunks are held
    // until the fetch unwinds.
    let reservedDecodedBytes = 0;
    const releaseDecodedBytes = () => {
      inFlightDecodedBytes -= reservedDecodedBytes;
      reservedDecodedBytes = 0;
    };
    const destroyUpstream = (err) => {
      // Abort settles the decode with this error and destroys
      // the response and decoder; once the outcome is decided
      // the decode abort does nothing, but the request below
      // is still destroyed.
      abortBody?.(err);
      req?.destroy(err);
    };
    const throwIfAbandoned = () => {
      const error = signal.aborted ? abortError() : timedOut ? timeoutError() : null;
      if (!error) return;
      destroyUpstream(error);
      throw error;
    };
    // Destroying the request does not settle it while the agent
    // is still connecting (a stalled CONNECT delivers neither
    // response nor error), so deadline and disconnect also race
    // the fetch: the caller settles on time, freeing its slot,
    // and whatever arrives late is destroyed unread.
    const { promise: abandoned, reject: abandon } = Promise.withResolvers();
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
      destroyUpstream(timeoutError());
      abandon(
        timeoutError(sessionResolved ? {} : { sessionResolutionTimeout: true })
      );
    }, timeoutMs);
    // Ref'd, unlike the background timers elsewhere: it
    // guarantees this awaited fetch settles even if nothing
    // else holds the process.

    const run = async () => {
      // Inside the deadline/disconnect race above: a resolver
      // that never settles cannot hold the caller past either,
      // and one that settles late spends no request.
      const session = await resolveSession();
      sessionResolved = true;
      throwIfAbandoned();
      // racyCheckOk/contentCheckOk are fixed values sent
      // upstream as-is; this code does not judge their effect.
      const body =
        `{"context":{"client":${JSON.stringify(client.context)}},"videoId":${JSON.stringify(id)},"racyCheckOk":true,"contentCheckOk":true}`;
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
        req.on('upgrade', (_upgradeRes, socket) => {
          socket.destroy();
          reject(new Error('upstream switching protocols'));
        });
        // Abort may have fired during creation. An aborted
        // request is not ended: nothing is sent.
        if (signal.aborted) onAbort();
        else req.end(body);
      }).catch((e) => {
        if (signal.aborted || isAbortError(e)) throw abortError();
        throw httpError(502, 'upstream request failed');
      });
      abortBody = (err) => res.destroy(err);

      throwIfAbandoned();
      if (res.statusCode !== 200) {
        drainErrorBody(res, req);
        // An HTTP-level 403/429 is marked as a refusal, the
        // same class service.js gives a LOGIN_REQUIRED
        // playability answer (a 429 is not retried, and
        // Retry-After is not read). It is not a restriction:
        // that classification is route.js's, from a 200
        // body's playability status, and this body is drained
        // unread. The outward answer stays 502.
        throw httpError(502, `upstream HTTP ${res.statusCode}`,
          res.statusCode === 403 || res.statusCode === 429
            ? { upstreamStatusCode: res.statusCode }
            : {});
      }
      const chunks = [];
      // The budget failure the chunk callback itself raises,
      // rethrown as-is below; judged by identity, not by its
      // outward code, which a stream error could also carry.
      let budgetFailure = null;
      let decoded;
      try {
        decoded = decodeCapped(
          res,
          res.headers['content-encoding'],
          MAX_RESPONSE_BYTES,
          (chunk) => {
            if (inFlightDecodedBytes + chunk.length > maxInFlightDecodedBytes) {
              budgetFailure = tooLargeFailure({ localResourceFailure: true });
              // Throwing settles the decode with this error
              // and destroys the upstream body (decode.js).
              throw budgetFailure;
            }
            inFlightDecodedBytes += chunk.length;
            reservedDecodedBytes += chunk.length;
            chunks.push(chunk);
          }
        );
        abortBody = decoded.abort;
      } catch {
        // Destroy the socket rather than leave it streaming a
        // body nobody will read.
        const failure = decodeFailure();
        destroyUpstream(failure);
        throw failure;
      }
      try {
        await decoded.promise;
      } catch (e) {
        // Abort and deadline first, as on the connection and
        // non-200 paths: a cap failure standing beside either
        // does not surface as its plain or local 502. Below
        // them, the budget failure's identity still decides
        // the local failure over the plain too-large one.
        if (signal.aborted || isAbortError(e)) throw abortError();
        if (timedOut) throw timeoutError();
        if (e === budgetFailure || e.code === 'DECODE_TOO_LARGE') {
          destroyUpstream(e);
          throw e === budgetFailure
            ? e
            : tooLargeFailure();
        }
        // Do not return a mid-stream socket to the pool.
        destroyUpstream(e);
        throw decodeFailure();
      }
      const rawBody = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      // The assembled body is the retained copy now; drop the
      // chunk references instead of holding both through the
      // parse. The budget charge stands until the fetch
      // settles (see the budget note above).
      chunks.length = 0;
      let parsed;
      try {
        parsed = JSON.parse(UTF8_DECODER.decode(rawBody));
      } catch {
        // Parse failure joins the shape refusal below.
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
