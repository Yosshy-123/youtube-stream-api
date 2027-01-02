# Configuration

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/configuration.md)

This API's own settings are the three environment variables below, read at startup; changing them requires a restart. Command-line arguments are not accepted: passing any is an error at startup. No `.env` file is read, and Node.js runtime environment variables are not application settings. An unset variable and an empty string both mean the default value (for `HTTPS_PROXY`, "no proxy"), and values are read exactly as written, without trimming whitespace. Only the uppercase `HTTPS_PROXY` is read as the setting: if it is unset or empty and the lowercase `https_proxy` is set to a non-empty value, startup fails with an error (see `HTTPS_PROXY` below). The server listens on all interfaces (see [Before exposing it publicly](deployment.md#before-exposing-it-publicly)).

> **Warning**: Proxy credentials are sent to the proxy as plaintext HTTP. For details, see [Proxy authentication](security-notes.md#proxy-authentication). Do not type real credentials into a command line as in the example below: the command itself is kept in shell history and terminal logs. Set the variable through your service manager or secret store instead.

```bash
# Run one of these; each starts the server. The second line shows
# the shape only: set real credentials through your service
# manager or secret store, not on the command line (see above).
PORT=18080 CACHE_TTL_MS=3600000 node server.js
HTTPS_PROXY=http://user:pass@proxy.example.com:3128 node server.js
```

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `CACHE_TTL_MS` | `7200000` (2 hours) | Upper bound on how long the fetch-result cache is retained (milliseconds) |
| `HTTPS_PROXY` | (none) | Proxy used for connections to YouTube |

### PORT

- Digits only (leading zeros are allowed), from 1 to 65,535. Any other form causes an error at startup.

### CACHE_TTL_MS

- Digits only (leading zeros are allowed), 1 or more, with no upper bound. **0 or any other form causes an error at startup**, as does a value that overflows to a non-finite number.
- Actual retention is capped by the URL validity period reported by upstream, in seconds, when that is shorter (see [URL expiry and where to use URLs](api.md#url-expiry-and-where-to-use-urls) for its starting moment).

### HTTPS_PROXY

An invalid value is an error at startup.

- The form is `http://[username[:password]@]host:port`: the lowercase `http` scheme spelled literally and an explicit port (1 to 65,535) are required, and credentials, when present, need a username. Percent-encoding in the credentials is decoded; malformed percent-encoding, or a decoded username containing a colon, is an error, as is a control character or backslash in the authority. An IPv6 literal uses brackets (`http://[::1]:8080`). A single-label hostname and a hostname containing underscores are valid; an uppercase host and a single trailing dot are accepted, an internationalized name is written in punycode, an IPv4 literal in canonical dotted-decimal form, an IPv6 literal in canonical form, and percent-encoding in the host is not accepted. Anything from the first `/`, `?`, or `#` after the authority onward is ignored by this server, so write only the authority; a backslash before any of those delimiters is an error, not an ignored suffix.
- A malformed hostname is an error: for example, an empty hostname, a hostname longer than 253 characters, or a label longer than 63 characters (measured on the name as written, excluding a single trailing dot). Each label consists of ASCII letters, digits, underscores, and hyphens, and does not start or end with a hyphen; underscores may start or end a label.
- Only the uppercase `HTTPS_PROXY` is read as the setting. If it is unset or empty and the lowercase `https_proxy` is set to a non-empty value, startup fails with an error instead of silently connecting directly. Where environment variable names are case-insensitive (Windows), a value set in lowercase is the same variable, so this error cannot arise there.
