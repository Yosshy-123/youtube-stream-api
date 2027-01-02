# Security

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/security-notes.md)

To report a vulnerability, follow the [security policy](../SECURITY.md). This document states the operational trust boundaries.

## Authentication and rate limiting

- There is no authentication and no per-caller rate limiting, and the server listens on all interfaces over plaintext HTTP/1.x. [Before exposing it publicly](deployment.md#before-exposing-it-publicly) is the source of truth for the countermeasures to apply.
- Every generated response carries `Cache-Control: no-store`, along with `X-Content-Type-Options: nosniff` (see [Response headers](api.md#response-headers)).

## Proxy authentication

If `HTTPS_PROXY` contains credentials, that username and password are sent to the proxy in plaintext HTTP inside the CONNECT request (Basic authentication). Use an authenticated proxy only if the proxy is trusted and the path to it cannot be eavesdropped on. When going through a proxy, the CONNECT destination, the proxy credentials, the TLS SNI, and the timing and size of the traffic are visible to the proxy.

## Validating upstream responses and format URLs

- A returned format URL, and the `hlsManifestUrl` manifest URL, must meet [Format URL conditions](format-selection.md#format-url-conditions). Format URLs are fetched by the caller, so those risks fall on the caller; the conditions do not verify what the host resolves to or where a redirect leads. When handing a format URL to ffmpeg, `-protocol_whitelist https,tls,tcp,httpproxy` before each `-i` limits that input, including redirects, to HTTPS (and the `http_proxy` proxy when that is set); it does not limit which HTTPS host is contacted.
- A field with an unexpected type generally becomes `null` or falls back to another route's value (see [Response](api.md#response)). Upstream headers and bodies have internal limits ([State and limits](state-and-limits.md)); there is no limit on the number of formats per route beyond the player response body limit.
- Decoding of the upstream `Content-Encoding` supports only a single gzip; no header, an empty value, and `identity` pass through, and anything else is unsupported (see [Upstream connections and state](architecture.md#upstream-connections-and-state)).

## Connecting upstream

- Upstream connections use HTTP/1.1 over HTTPS, to fixed destinations; caller input never makes the server connect to an arbitrary destination.
- The Innertube API key is a key for public Innertube clients, held in the code (`src/config.js`) and sent upstream in player requests.
- In the default runtime environment, TLS certificate verification and hostname matching follow the Node.js / TLS defaults, directly and via a proxy. Runtime settings that weaken those defaults are the operator's, and this server does not restore them.

## Other notes

- A visitor identifier from the homepage is adopted only when it is non-empty, contains no backslash, has no leading or trailing tab/space, and can be sent in a request header value; otherwise it is not sent (see [Fetching with a session](architecture.md#fetching-with-a-session)).
- The visitor session and caches are shared across all callers, so one caller's usage can affect everyone through session replacement, cooldown, and replayed partial results and failures.
