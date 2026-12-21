# Configuration

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/configuration.md)

This API's own settings are the three environment variables in the table below. Node.js runtime environment variables are not application settings and are not restored by this server (see [Security](security-notes.md)). Values are read at startup, so changing them requires a restart. Values are read exactly as written; leading and trailing whitespace is not stripped (for `HTTPS_PROXY`, everything from the first `/`, `?`, or `#` after the authority onward is ignored, so whitespace there is not checked; whitespace before any such delimiter is part of the authority and is checked as described below). An unset variable and an empty string both mean the default value (the default for `HTTPS_PROXY` is "no proxy"). The server listens on all interfaces (see [Before exposing it publicly](deployment.md#before-exposing-it-publicly)).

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

- Digits only (leading zeros are allowed), from 1 to 65,535. A sign, decimal point, exponent notation, surrounding whitespace of any kind, or any other form causes an error at startup. Example: `PORT=18080 node server.js`.
- For which addresses the server listens on, and the note about plaintext HTTP/1.x, see [Before exposing it publicly](deployment.md#before-exposing-it-publicly).

### CACHE_TTL_MS

- Digits only (leading zeros are allowed), 1 or more. **0, a sign, a decimal point, exponent notation, surrounding whitespace of any kind, or any other form causes an error at startup**, as does a value that overflows to a non-finite number.
- There is no upper bound.
- The actual retention period is counted from the fetch time, and if the URL validity period reported by upstream (`expiresInSeconds`) is shorter than this, it is capped at that. A cache hit does not extend the expiry. The failure-cache period is not affected by this setting (see [Caching and state](api.md#caching-and-state)).
- The body cache's expiry (for the shaped response body) is likewise capped at the fetch-result cache's remaining period (see [How cache expiries are decided](state-and-limits.md#how-cache-expiries-are-decided) for how it is worked out).

### HTTPS_PROXY

When set, connections to YouTube go through that proxy.

- The form is `http://[username[:password]@]host:port`; the `http` scheme and an explicit port are required; the number of slashes after the scheme does not matter (`http:host:port` reads the same authority). An IPv6 literal uses brackets (`http://[::1]:8080`). An explicit `:80` is also valid. An uppercase scheme, `HTTP://`, and a single-label hostname or a hostname containing underscores are also valid. Anything from the first `/`, `?`, or `#` after the authority onward is ignored, including any whitespace, control characters, or backslashes in that part. A backslash inside the authority causes an error wherever it appears, including one delimiting a path (`http://host:port\path`).
- How spaces and tabs are handled depends on their position. In this section, "control character" means a C0 control character (U+0000–U+001F) or DEL (U+007F). A space or tab at the start of the value, a space immediately after the port, and control characters (tabs and newlines included) inside the authority, in the hostname and the credentials alike, cause an error. Spaces and non-ASCII characters inside the credentials are accepted, and Basic authentication is sent in UTF-8. Whitespace in the ignored part after the authority (from the first `/`, `?`, or `#` onward, as above) is ignored.
- The following cause an error at startup.
  - A scheme other than `http` (including `https://`)
  - A malformed hostname (empty; longer than the hostname and label length limits in [Format URL conditions](format-selection.md#format-url-conditions), measured excluding a single trailing dot; a label starting or ending with a hyphen; two trailing dots; and so on. Length is measured on the name after normalization by the URL parser (after punycode conversion for internationalized domain names). A single label, underscores (even at the edge of a label or on their own), and a single trailing dot are valid. IPv4 forms that the URL parser normalizes, such as `010.0.0.1`, and percent-encoded hostnames are accepted in their parser-normalized form; a backslash before the authority, and a space inside the hostname or port, are errors)
  - A missing port, a non-numeric port, or a port outside 1 to 65,535 (a port with leading zeros is accepted)
  - Credentials without a username (`:pass@`, or `@` alone)
  - Credentials that fail percent-decoding, or whose decoded username contains `:` (`a%3Ab@`, and so on). Unlike the username, the password may contain a `:` after decoding, and control characters in either decoded credential are accepted as stated, since Basic authentication carries them base64-encoded. A raw `@` or `:` in the password is also accepted, and the last `@` is the delimiter. With an empty password (`user@`, `user:@`), Basic authentication is sent as `user:`
- Only the uppercase `HTTPS_PROXY` is read as the setting. If `HTTPS_PROXY` is unset or empty and the lowercase `https_proxy` is set to a non-empty value, startup fails with an error instead of silently connecting directly. In an environment where environment variable names are case-insensitive (Windows), a value set in lowercase is the same variable as `HTTPS_PROXY` and is read as such, so this error cannot arise there.

> **Warning**: Proxy credentials are sent to the proxy as plaintext HTTP. For details, see [Proxy authentication](security-notes.md#proxy-authentication).
