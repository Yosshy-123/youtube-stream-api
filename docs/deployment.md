# Deployment and operations

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/deployment.md)

## Runtime environment

- Node.js 22 or later (the `engines` floor in `package.json`)
- No dependencies (no installation step is needed)
- CI tests the Node.js 22, 24 and 26 lines; [Development](development.md#ci) is the source of truth for the combinations tested. The minor/patch release within a line and the runner image float, so no exact version within a line is fixed. Odd-numbered releases and other operating systems have not been verified, even though `engines` does not block them. `server.keepAliveTimeoutBuffer` was added in Node.js 22.19 on the 22 line and 24.6 on the 24 line; on earlier releases of those lines the assignment this server makes has no effect, so an idle socket closes at the announced keep-alive timeout, without the extra buffer second.

## Starting and stopping

For how to start the server, see [Quick start](../README.md#quick-start); for settings, see [Configuration](configuration.md).

If listening fails (the port is in use, insufficient permissions, and so on), an error is printed and the process exits with status 1. In that case, session warm-up is not performed. A server error after listening has started is logged; serving continues while the server is still listening, but an error that leaves it not listening, or a close nobody asked for, exits with status 1 instead of leaving a process that serves nothing. An invalid environment variable value also exits with status 1 at startup (see [Configuration](configuration.md)). When the process exits at startup because of an exception, such as invalid configuration, a stack trace is printed.

To keep it running, start `node server.js` under any process manager or service manager (for example, `PORT=18080 node server.js`).

Stop it with `SIGTERM` / `SIGINT`.

- It stops accepting new connections and finishes in-flight responses before exiting with status 0. After at most 10 seconds, the remaining sockets are destroyed and the process exits with status 1: work was cut off, and a clean exit code would report a shutdown that did not finish. New connections during shutdown are disconnected immediately. Existing sockets with no in-flight response that are idle or have incomplete headers are disconnected without waiting. An incomplete header behind an in-flight response is disconnected once that response settles and no in-flight response remains. A normal request pipelined on an existing connection during the grace period is processed normally unless it follows a closing response, and may consume an upstream round and hold shutdown until its response settles.
- Sending another signal destroys the remaining sockets and exits with status 1.
- On Windows, `SIGTERM` is not delivered and process termination is forced, so this graceful shutdown does not work (`SIGINT` is delivered by Ctrl+C).

## Before exposing it publicly

> **Warning**: This API has no authentication and no per-caller rate limiting. If you expose it to the internet as-is, anyone can use it, and the increased upstream requests can lead to the IP address being blocked upstream (bot detection). This server does not proxy stream bytes: its own bandwidth is API JSON plus upstream player/homepage fetches, while callers download stream bytes directly from the returned URLs.

When exposing it publicly, add authentication, rate limiting, access restrictions (such as an IP allowlist), or a combination of these, using a reverse proxy or similar. Restrict methods and paths at the reverse proxy as well. Inbound connections, handler executions and response settling are bounded in the server itself (see [State and limits](state-and-limits.md)), but there is no per-caller rate limiting, so limit rate at the reverse proxy or similar too. The server listens on all interfaces, so even with a restricted proxy in front, it can be bypassed if the port can be reached directly. Block direct access.

- Plaintext HTTP/1.x; if TLS termination is needed, do it at a reverse proxy or similar.
- Download the returned stream URLs from the same egress as at fetch time (see [URL expiry and where to use URLs](api.md#url-expiry-and-where-to-use-urls)).
- Proxy authentication has its own caveats (see [Proxy authentication](security-notes.md#proxy-authentication)).
- The license is AGPL-3.0-only; modifying the program and offering it over a network triggers the source-offer duty in section 13 (see [License](../README.md#license)).

## State and scaling

All state is kept in process memory, is lost on restart, and is not shared across multiple processes or instances (for a list of the main state kept, see [State and limits](state-and-limits.md)). Adding instances makes the state independent per instance, and upstream fetches increase accordingly. Right after a restart the cache is empty, so the first valid request for a video starts an upstream fetch unless every joined request disconnects before that fetch begins, including while queued or during initial session resolution.

## Monitoring

The normal logs cover only successful startup, the usage error for a command-line argument, listen failure, server errors after listening has started, an unexpected server close, a shutdown that did not finish and was forced, internal errors answered with 500 (the same coalesced error is logged once), internal errors on a route that do not surface in the answer (beside a usable result from another route, beside a known-status answer or a surfaced 500 in a total failure, or in a round ended by a disconnect abort), an internal error in background session replacement, and the stack trace printed when the process exits at startup because of an exception such as invalid configuration; fresh upstream playability-failure answers and HTTP 403/429 answers are logged as one line each (`upstream failure route=<route> status="<playability status>" reason="<stated reason>"`, with the status quoted as stated when it is a string and as `unknown` otherwise, and the reason the usable reason and subreason text joined, quoted as stated; each quote carries at most the first 256 UTF-16 code units of the stated value, escaped for the log line — the escaped text can run longer than 256 — and a longer stated value is followed by `statusChars=<full length>` or `reasonChars=<full length>`, the full length in UTF-16 code units; or `http=<status>` for the HTTP answer); no log line adds a video ID or a session as a field of its own; the quoted upstream status and reason above, and an internal error's own text, stand as stated. Node.js runtime warnings and the stack trace of an uncaught exception after startup can also appear on stderr. Successful startup is printed to stdout; the usage error, listen failure, server errors, an unexpected server close, a forced shutdown, internal errors, the upstream-failure lines, and the startup stack trace are printed to stderr.

There is no health-check endpoint. A request to an unknown path returns 404 when a handler slot is free, and 503 when all 128 handler slots are taken, because admission is judged before the path; the pre-routing answers (CONNECT 405, an upgrade request 501, an unmet `Expect` 417, and a parser failure 400, 408, or 431) bypass admission and come first (see [Decision priority](api.md#decision-priority)). The 404 and the 503 each confirm only that the server is listening (a 503 also says it is busy), and neither guarantees upstream connectivity. Do not read a 503 on such a probe as the server being down.

Monitor it with a combination of process liveness and connectivity to the listen port, the front reverse proxy's access logs, and the `X-Cache` and `X-Response-Time` response headers (see [Response headers](api.md#response-headers)). A server that has started listening has not necessarily completed session warm-up. Tune the reverse proxy timeout together with the receiving-side time limit, and allow for queue wait within the response settle bound and serial retry/fallback time after receipt (see [Concurrency and wait time](api.md#concurrency-and-wait-time)).

## Upgrading

Fetch a pinned version by tag from the [Releases page](https://github.com/Yosshy-123/youtube-stream-api/releases) into a place where no `youtube-stream-api` directory exists yet (for example, `git clone --branch v<version> https://github.com/Yosshy-123/youtube-stream-api.git`; replace <version> with the version you use, including its prerelease suffix when it has one). If the clone fails because the directory already exists, do not just enter it and run what is there: that code is whatever was there before, not the version you asked for. To update an existing deployment, fetch the target tag and switch to it. Once the new version's code is in place, restart the process. Settings are read at startup, so environment variable changes also take effect on restart. Restarting clears in-process state (cache, sessions, and so on). If there is a problem, go back to the previous tag and restart. Check the version in the `version` field of the deployed code's `package.json`.
