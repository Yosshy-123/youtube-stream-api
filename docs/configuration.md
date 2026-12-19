# Configuration

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/configuration.md)

This API is configured entirely through environment variables, and only the three variables in the table below are read. There is no configuration file. Node.js's own environment variables take effect as part of the runtime environment, but they are not settings of this API. Values are read at startup, so changing them requires a restart. Values are read exactly as written; leading and trailing whitespace is not stripped (for `HTTPS_PROXY`, everything after the authority is ignored, so whitespace there is not checked). An unset variable and an empty string both mean the default value (the default for `HTTPS_PROXY` is "no proxy"). There is no setting for the listen host; the server listens on all interfaces (see [Before exposing it publicly](deployment.md#before-exposing-it-publicly)).

```bash
PORT=18080 CACHE_TTL_MS=3600000 node server.js
HTTPS_PROXY=http://proxy.example.com:3128 node server.js
HTTPS_PROXY=http://user:pass@proxy.example.com:3128 node server.js
```

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `CACHE_TTL_MS` | `7200000` (2 hours) | Upper bound on how long the fetch-result cache is retained (milliseconds) |
| `HTTPS_PROXY` | (none) | Proxy used for connections to YouTube |

### PORT

- An integer from 1 to 65,535. It can be written in ordinary numeric form (including a sign, leading zeros, a decimal point, exponent notation, and forms such as `8080.`), but a non-integer value, an out-of-range value, or a form that does not read as a number (hexadecimal, `NaN`, `1_000`, and so on) causes an error at startup. Example: `PORT=18080 node server.js`.
- For which addresses the server listens on, and the note about plaintext HTTP/1.x, see [Before exposing it publicly](deployment.md#before-exposing-it-publicly).

### CACHE_TTL_MS

- It can be written in ordinary numeric form (including a sign, a decimal point, exponent notation, and leading zeros), but **a value below 1 (0, a negative value, `0.5`, and so on) causes an error at startup**. A form that does not read as a number (`Infinity`, hexadecimal (`0x10`), and so on), or one that overflows to a non-finite value, also causes an error at startup. A decimal value of 1 or more (`1.5`, and so on) is valid. The cache cannot be disabled.
- There is no upper bound.
- The actual retention period is counted from the fetch time, and if the URL validity period reported by upstream (`expiresInSeconds`) is shorter than this, it is capped at that. A cache hit does not extend the expiry. The failure-cache period is not affected by this setting (see [Caching and state](api.md#caching-and-state)).
- The body cache's expiry (for the shaped response body) is likewise capped at the fetch-result cache's remaining period (see [How cache expiries are decided](state-and-limits.md#how-cache-expiries-are-decided) for how it is worked out).

### HTTPS_PROXY

When set, connections to YouTube go through that proxy.

- The form is `http://[username[:password]@]host:port`; the `http://` scheme (with both slashes) and an explicit port are required. An IPv6 literal uses brackets (`http://[::1]:8080`). An explicit `:80` is also valid. An uppercase scheme, `HTTP://`, and a single-label hostname or a hostname containing underscores are also valid. A path, query, or fragment beginning with `/` after the authority is ignored (backslashes within it are also ignored). A backslash inside the authority causes an error wherever it appears, including one delimiting a path (`http://host:port\path`).
- How spaces and tabs are handled depends on their position. A space or tab at the start of the value, a space immediately after the port, and control characters such as tabs and newlines inside the authority (including the hostname and credentials) cause an error. Spaces and non-ASCII characters inside the credentials are accepted, and Basic authentication is sent in UTF-8. Spaces after the authority (in the path, query, or fragment) are ignored.
- The following cause an error at startup.
  - A scheme other than `http://` (including `https://` and `http:host:port`, which is missing the slashes)
  - A malformed hostname (empty; more than 253 characters excluding a single trailing dot; a label of 64 or more characters; a label starting or ending with a hyphen; a host containing percent-encoding; two trailing dots; and so on. Length is measured on the name after normalization by the URL parser (after punycode conversion for internationalized domain names). A single label, underscores (even at the edge of a label or on their own), and a single trailing dot are valid. IPv4 forms that the URL parser normalizes are accepted in their normalized form)
  - A missing port, a non-numeric port, or a port outside 1 to 65,535 (a port with leading zeros is accepted)
  - Credentials without a username (`:pass@`, or `@` alone)
  - Credentials that fail percent-decoding, or whose decoded username contains `:` or a control character (`a%3Ab@`, and so on). On the password side, containing `:` or a control character after decoding is accepted. A raw `@` or `:` in the password is also accepted, and the last `@` is the delimiter. With an empty password (`user@`, `user:@`), Basic authentication is sent as `user:`
- Only the uppercase `HTTPS_PROXY` is read; the lowercase `https_proxy` is not read. However, in an environment where environment variable names are case-insensitive (Windows), a value set in lowercase is also read as the same variable.

> **Warning**: Proxy credentials are sent to the proxy as plaintext HTTP. For details, see [Proxy authentication](security.md#proxy-authentication).
