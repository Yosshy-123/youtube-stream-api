# State and limits

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/state-and-limits.md)

Source of truth for documented internal state, limit, and expiry numbers. Caller-facing numbers are in the [API reference](api.md), environment defaults in [Configuration](configuration.md), operations numbers in [Deployment and operations](deployment.md), and mechanisms in [Architecture](architecture.md). Cache budgets are MiB of counted units at 128 per node ([Counts and counted-size budgets](architecture.md#counts-and-counted-size-budgets)), not retained-heap measurements. The fixed caps and deadlines in the tables below are design choices, not values optimized by measurement; values taken from an operator setting, an upstream-stated lifetime, or the parser, and values derived from other values in the tables, are not separate design choices.

## Main state inventory

| State | Limit | Eviction / lifetime |
|---|---|---|
| Fetch-result cache | 1,000 entries, 192 MiB of counted size ([Fetch-result cache budget](architecture.md#fetch-result-cache-budget)) | LRU; expiry per the table below |
| Failure cache | 1,000 entries, 8 MiB of counted size ([Failure cache budget](architecture.md#failure-cache-budget), including the uncharged error-body forms retained beside the charge, within a constant multiple of the charged strings) | LRU; expiry per the table below |
| Body cache | 1,000 entries, 64 MiB of counted size ([Body cache budget](architecture.md#body-cache-budget)) | LRU; expiry per the table below |
| In-progress rounds | At most 128 handler executions server-wide (one coalescing entry per video among them) | Deleted on completion, or when all joining requests disconnect; a request past the execution cap is answered 503 and its connection closes |
| Post-disconnection wait records | 1,000 entries | Evicted oldest first; deleted after the grace period below |
| Cooldown exemption records | 1 | Replaced at the next provisional start, or cleared with the window |
| Cooldown window | 1 | Expiry and clearing per the table below |
| Session pool | 2 slots | Selected in rotation; expiry per the table below |
| Replacement history | 16 entries | Least recently used evicted first |
| Fetch wait queue (priority and normal lanes) | No separate queue cap; bounded indirectly by the handler-execution cap above — at most 128 rounds run at once, a round never has more than 2 live player jobs (the main pair, a retry pair, or one fallback at a time after the main pair settles), and 12 jobs run, so at most 244 live jobs can wait (128 × 2 − 12) | FIFO within each lane; after 4 consecutive priority runs while a normal job waits, the next job is a normal job |
| Upstream socket pool | 16 | Idle retention is at most 120 seconds, and one second less than a leading `timeout=` Keep-Alive advertisement (none at 1 second or below). TCP keep-alive probing starts after 30 seconds of retention, so a socket whose retention is shortened to 30 seconds or less closes before probing |
| Proxy pending-connection queue (only when `HTTPS_PROXY` is set) | No separate limit on the queue length; entries arise only from player and session fetches, themselves bounded by the handler, concurrency and session-pool limits above, and pending CONNECT/TLS attempts and established sockets together at most 16 | FIFO |
| Records of received connections and in-progress responses | 512 connections | One record per socket, removed when the socket closes; excess connections are destroyed unanswered |
| Requests on one received connection | 128 | Further pipelined requests are discarded unanswered; when the cap is reached, the connection closes after the last handled response |
| Decoded-byte reservations during fetching (player fetches only) | 32 MiB of actual bytes in total | Released when the fetch unwinds, which can be after the caller has settled |

## Fetch and connection limits

| Target | Limit |
|---|---|
| Overall deadline for one player fetch | 3 seconds (session resolution, headers, and body; excluding the concurrency-limiter queue) |
| Session-replacement retry | At most 2 times, backoff of 250 ms → 750 ms |
| Foreground session-replacement wait | 3 seconds per replacement; the session fetch itself runs on past it |
| Handler executions at once | 128, counted until the response flushes or the connection closes; past it, 503 and the connection closes |
| Inbound connections at once | 512; excess connections are destroyed unanswered |
| Response settle (queue wait and flush included) | 90 seconds from arrival, then the connection is destroyed |
| Cooldown window length | 20 seconds |
| Background session replacement throttle | 60 seconds per slot, from the standing start-or-join stamp of a background attempt — stamped at join or start on every matching slot with no stamp still pending; a joined fill completing with no different generation standing in its slot refunds the stamp, while a landing or a started fill's failure leaves it standing (see [Throttling and completion](architecture.md#throttling-and-completion)) |
| Session expiry | 6 hours for one slot and 4.5 hours for the other |
| Overall deadline for one session fetch / socket inactivity | 15 seconds / 10 seconds |
| No re-fetch after a session fetch failure, or after storing a session that inherited an expired age | 30 seconds per slot for a re-fetch that slot itself starts |
| Homepage scan | 512 KiB (both raw and after decoding) |
| Player response body | 8 MiB (both raw and after decoding) |
| Header portion of upstream responses (player and homepage) | Counted size below 16 KiB: the status reason phrase length plus each header's name length and value length, in bytes — a value counted from its first byte that is not a space or tab, trailing spaces and tabs included — with the HTTP version, status code, and separators not counted. The bytes on the wire can exceed 16 KiB, with many small headers, or with leading spaces or tabs in a value or empty lines before the response, which have no size bound and are bounded only by the fetch deadlines above. The code sets no header-count limit; the Node.js parser passes at most the first 1,000 headers and silently drops later ones within the counted size, while a response reaching the 16 KiB counted size fails the fetch instead |
| Counted size of a received request's URL and headers | The same header-size bound as the upstream row above, counted over the URL instead of a reason phrase; see [Errors](api.md#errors) for the number and the counted-size definition (reaching the bound gives 431) |
| CONNECT response headers | Cumulative 128 KiB including interim responses |
| CONNECT + TLS handshake | 10 seconds (or a shorter request deadline if there is one) |
| Formats per route | No limit (bounded by the player response body limit). The cost is synchronous shaping time that grows with the stated count, across classification, copying, shaping and serialization, delaying other requests meanwhile. A count cap would instead drop formats upstream stated |
| Draining of non-200 response bodies | Up to 64 KiB / 100 ms |

## How cache expiries are decided

| Target | Expiry |
|---|---|
| Fetch-result cache | The moment session resolution completes, before the upstream request is sent, plus the shorter of `CACHE_TTL_MS` (milliseconds) and the upstream-stated URL validity (seconds, counted from that same moment); a hit does not extend it. Exception: in a partial set, a source that does not carry both groups is capped at that set's body-bound moment, or kept to the usual failure-cache period from assembly where no body bound stands ([Partial set](architecture.md#partial-set)) |
| Failure cache | From the time of failure, for the period in [Caching and state](api.md#caching-and-state) |
| Body cache (complete set) | The earliest surviving route's fetch-result expiry, bounded as in [Body cache retention](architecture.md#body-cache-retention) |
| Body cache (partial set) | The same bounds, including no storage on a no-record failure or beside a new refusal whose background replacement may delete its failure entry and the usual failure-cache period from the failure moment on a local-resource failure; with nothing failed or excluded, the usual failure-cache period from assembly, capped by fetch-result expiry |
| Session | The session's age origin plus the slot's expiry ([Expiry and empty slots](architecture.md#expiry-and-empty-slots)) |
| Cooldown | From when it starts, for the window length above; cleared as described in [Exemptions and clearing](architecture.md#exemptions-and-clearing) |
| Post-disconnection wait | Until the later of about 1 second after disconnection and completion of cleanup of the disconnected round |
