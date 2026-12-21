# Deployment and operations

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/deployment.md)

## Contents

- [Runtime environment](#runtime-environment)
- [Starting and stopping](#starting-and-stopping)
- [Before exposing it publicly](#before-exposing-it-publicly)
- [State and scaling](#state-and-scaling)
- [Monitoring](#monitoring)
- [Upgrading](#upgrading)
- [Performance](#performance)

## Runtime environment

- Node.js 22 or later (the `engines` floor in `package.json`)
- No dependencies (no installation step is needed)
- [Development](development.md#ci) is the source of truth for the combinations tested in CI. The minor/patch release within a tested major line and the runner image float, so the exact versions tested are not fixed. Running on Node.js below 22.8 (where the coverage-gate flags are unavailable), odd-numbered releases, and other operating systems has not been verified, even though `engines` does not block them. On Windows, `SIGTERM` is not delivered, so graceful shutdown does not work (see below)

## Starting and stopping

For how to start the server, see [Quick start](../README.md#quick-start); for settings, see [Configuration](configuration.md).

If listening fails (the port is in use, insufficient permissions, and so on), an error is printed and the process exits with a non-zero status. In that case, session warm-up is not performed. A server error after listening has started is only logged; the process does not exit. An invalid environment variable value also causes an error exit at startup (see [Configuration](configuration.md)). When the process exits at startup because of an exception, such as invalid configuration, a stack trace is printed.

To keep it running, start `node server.js` under any process manager or service manager (for example, `PORT=18080 node server.js`).

Stop it with `SIGTERM` / `SIGINT`.

- It stops accepting new connections and finishes in-flight responses before exiting (forced exit after at most 10 seconds; the exit code is 0). New connections during shutdown are disconnected immediately, and existing sockets with incomplete headers or in an idle state are disconnected without waiting.
- Sending another signal exits immediately (the exit code is 0).
- On Windows, `SIGTERM` is not delivered and process termination is forced, so this graceful shutdown does not work (`SIGINT` is delivered by Ctrl+C).

## Before exposing it publicly

> **Warning**: This API has no authentication and no per-caller rate limiting. If you expose it to the internet as-is, anyone can use it, and the increased upstream requests can lead to the IP address being blocked upstream (bot detection). This server does not proxy stream bytes: its own bandwidth is API JSON plus upstream player/homepage fetches, while callers download stream bytes directly from the returned URLs.

When exposing it publicly, add authentication, rate limiting, access restrictions (such as an IP allowlist), or a combination of these, using a reverse proxy or similar. Restrict methods and paths at the reverse proxy as well. There is also no limit on the number of inbound connections or on the wait queue for upstream fetches, so limit connections and rate at the reverse proxy or similar too. The server listens on all interfaces, so even with a restricted proxy in front, it can be bypassed if the port can be reached directly. Block direct access.

Also note the following.

- The server listens on all interfaces over plaintext HTTP/1.x. If TLS termination is needed, do it at a reverse proxy or similar.
- Download the returned stream URLs from the same egress as at fetch time (see [URL expiry and where to use URLs](api.md#url-expiry-and-where-to-use-urls)).
- Proxy authentication has its own caveats (see [Proxy authentication](security-notes.md#proxy-authentication)).
- The license is AGPL-3.0-only: if you modify this program and let users interact with the modified version over a network, section 13 of AGPL-3.0 requires you to offer those users an opportunity to receive its corresponding source code at no charge through some standard or customary means (see [License](../README.md#license)).

## State and scaling

All state is kept in process memory, is lost on restart, and is not shared across multiple processes or instances (for a list of the main state kept, see [State and limits](state-and-limits.md)). Adding instances makes the state independent per instance, and upstream fetches increase accordingly. Right after a restart the cache is empty, so the first valid request for a video starts an upstream fetch unless every joined request disconnects before that fetch begins, including while queued or during initial session resolution.

For limits on how much is retained and the eviction mechanism, see [State and limits](state-and-limits.md).

## Monitoring

The normal logs cover only successful startup, listen failure, server errors after listening has started, and the stack trace printed when the process exits at startup because of an exception such as invalid configuration; video IDs and sessions are not logged.

Monitor it with a combination of the following.

- Process liveness and connectivity to the listen port (checked with your own operational tooling)
- Access logs of the front reverse proxy or similar (status code distribution and response times)
- The response headers `X-Cache` (whether it was a cache hit) and `X-Response-Time` (server-side processing time). They are not present on responses produced by the HTTP parser (see [Response headers](api.md#response-headers))

A server that has started listening has not necessarily completed session warm-up. Tune the reverse proxy timeout together with the receiving-side time limit, and allow for the unbounded queue wait and serial retry/fallback time after receipt (see [Concurrency and wait time](api.md#concurrency-and-wait-time)).

## Upgrading

Fetch a pinned version by tag from the [Releases page](https://github.com/Yosshy-123/youtube-stream-api/releases) (for example, `git clone --branch vX.Y.Z https://github.com/Yosshy-123/youtube-stream-api.git`; replace X.Y.Z with the version you use). To update an existing deployment, fetch the target tag and switch to it. Once the new version's code is in place, restart the process. Settings are read at startup, so environment variable changes also take effect on restart. Restarting clears in-process state (cache, sessions, and so on). If there is a problem, go back to the previous tag and restart. Check the version in the `version` field of the deployed code's `package.json`.

## Performance

On a cache miss, response time is dominated by the upstream fetch; on a cache hit, the upstream fetch itself is skipped. Actual elapsed time varies with the network, proxy, session, and upstream conditions (server-side processing time can be checked in the `X-Response-Time` header).

The measures in place, and where each is documented, are as follows.

| Measure | Details |
|---|---|
| Parallel fetching on the main routes | [Fetch routes](architecture.md#fetch-routes) |
| Requesting gzip on upstream fetches and decoding only a single gzip | [Upstream connections and state](architecture.md#upstream-connections-and-state) |
| Sharing a keep-alive HTTPS agent (socket limit and idle retention) | [Upstream connections and state](architecture.md#upstream-connections-and-state) |
| Limiting concurrency and queueing | [Concurrency limit](architecture.md#concurrency-limit); the caller-facing contract is [Concurrency and wait time](api.md#concurrency-and-wait-time) |
| Warm-up at startup | [Fetching with a session](architecture.md#fetching-with-a-session) |
| gzip compression of responses | [Content-Encoding (gzip)](api.md#content-encoding-gzip) |
| Fetch-result cache and body cache | [Caching and state](api.md#caching-and-state); entry counts and counted-size budgets are in [State and limits](state-and-limits.md) |
| Retry on refusal and fallback routes | [Bot-detection countermeasures](architecture.md#bot-detection-countermeasures); [Fetch routes](architecture.md#fetch-routes) for the fallback routes' roles and triggering conditions |

When a retry, a fallback route, or queueing runs, that time is added serially. Upstream fetches, session fetching, and connections each have their own deadline, but there is no overall deadline for processing after receipt completes, and queue waiting is unlimited (a queued job is discarded only when every request joined to it has disconnected; an in-progress player fetch is also abandoned when its overall deadline passes). There is no upper bound on wait time under congestion.
