# State and limits

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/state-and-limits.md)

This document is the source of truth for the numbers for internal state, limits, and expiries. Numbers that are part of the caller-facing contract live in the [API reference](api.md), environment variable defaults in [Configuration](configuration.md), and numbers for public exposure and operations in [Deployment and operations](deployment.md); they are referenced here rather than duplicated. The numbers listed here are design choices, not values optimized by measurement. For an explanation of the mechanisms, see [Architecture](architecture.md). Cache budgets below are stated in MiB of counted units under the one definition in [Counts and counted-size budgets](architecture.md#counts-and-counted-size-budgets) (key length plus the retained value at 128 per node occurrence, with string and Buffer lengths as defined there), not as measurements of retained heap; only the body forms inside that charge and the decoded-byte figure are actual byte lengths.

One principle decides whether a bound exists: retained state and upstream input are bounded by count, counted size, bytes, concurrency, or time, whichever bounds the resource they hold — with three named exceptions. The number of waiters is unbounded: the concurrency bound and the per-fetch deadline bound the work itself, not how many requests wait for it, and excess requests simply queue. Records that exist only while their connection or round exists are likewise unbounded in count. And values derived from already-bounded input carry no separate bound (the format count and the final JSON, bounded by the player response limit; `CACHE_TTL_MS`, bounded in effect by the stream URLs' stated lifetime). Rows below that state no limit name the adjacent bound.

## Main state inventory

| State | Limit | Eviction / lifetime |
|---|---|---|
| Fetch-result cache | 1,000 entries, 192 MiB of counted size (key length and the retained graph at 128 per node plus string lengths counted in UTF-16 code units, with object keys charged by length only and no node charge; [Fetch-result cache budget](architecture.md#fetch-result-cache-budget)) | LRU. A hit refreshes recency. Expired entries are cleaned up at insertion, then entries are evicted oldest first until both bounds hold. There is no timer cleanup |
| Failure cache | 1,000 entries, 8 MiB of counted size (key length, the fixed node charges, and the retained strings counted in UTF-16 code units; [Failure cache budget](architecture.md#failure-cache-budget)) | LRU. A hit and re-recording refresh recency, except that re-recording the standing entry unchanged does not refresh recency, and a re-recording whose counted size exceeds the whole budget is not stored and refreshes nothing. Expired entries are cleaned up at insertion; an over-budget re-recording leaves any live standing entry in place. Deleted on success and on completion of background replacement |
| Body cache | 1,000 entries, 64 MiB of counted size (key length, the fixed node charges, and the uncompressed and gzipped forms at actual byte length) | LRU. A hit refreshes recency. Expired entries are cleaned up at storage time and at budget enforcement time. The counted size is recalculated when a gzipped form is retained, which may cause eviction; if the counted size of the uncompressed and gzipped forms together exceeds the entire budget, the gzipped form is not retained, no other unexpired entries are evicted for it, and later gzip-accepted hits are served the uncompressed form without recompressing it |
| Body generation records | 1,000 entries | LRU. Recency is refreshed by new issuance, a hit, failure deletion, and the check at storage time (also refreshed when a body is stored reusing an existing record). The token-carrying body of an evicted video is discarded at the next hit |
| In-progress rounds | No limit (1 per video) | Deleted on completion, or when all joining requests disconnect |
| Post-disconnection wait records | 1,000 entries | Evicted oldest first (re-recording makes them newest). Deleted when the grace period has elapsed and cleanup has completed |
| Cooldown exemption records | No limit (for the rounds that started a window) | Deleted at the end of the round |
| Cooldown window | 1 | Updated by expiry and by clearing as described below |
| Session pool | 2 slots | Selected in rotation. On expiry, the old session is returned while it is refreshed in the background |
| Replacement history | 16 entries | Evicted least-recently-referenced first. References are re-pointed to the new session |
| Fetch wait queue (priority and normal lanes) | No limit | FIFO. The priority lane goes first, and after 4 consecutive priority runs while a normal job is waiting, the next job executed is a normal job |
| Upstream socket pool | 16 | Idle retention 120 seconds; TCP keep-alive probing starts after 30 seconds |
| Records of received connections and in-progress responses | No limit | Deleted on disconnection |
| Decoded-byte reservations during fetching (player fetches only) | 32 MiB of actual bytes in total | Released at the end of the fetch. A fetch exceeding it fails |

## Fetch and connection limits

| Target | Limit |
|---|---|
| Concurrent player fetches | See [Concurrency and wait time](api.md#concurrency-and-wait-time) for the number. The excess queues in an unbounded queue |
| Overall deadline for one player fetch | 3 seconds (excluding queueing and session resolution) |
| Session-replacement retry | At most 2 times, backoff of 250 ms → 750 ms plus jitter under 100 ms |
| Cooldown window | 20 seconds |
| Minimum interval between background session replacement starts | 60 seconds per slot. Joining a replacement fetch already in progress starts nothing new and can complete sooner, and when a joined fetch fails or a cooling-down starter fetches nothing, the throttle record is rolled back, so the next background replacement can start sooner than this interval after the joined attempt |
| Session expiry | 6 hours and 4.5 hours per slot |
| Overall deadline for one session fetch / socket inactivity | 15 seconds / 10 seconds |
| No re-fetch after a session fetch failure | 30 seconds per slot |
| Homepage scan | 512 KiB (both raw and after decoding) |
| Player response body | 8 MiB (both raw and after decoding). The total reservation for decoded chunks during fetching is as in the table above (the joined body, parsed objects, and so on are outside its scope) |
| Header portion of upstream responses (player and homepage) | 16 KiB |
| Total of received request line and headers | The same header-size limit as the upstream row above; see [Errors](api.md#errors) for the number (exceeding it gives 431) |
| CONNECT response headers | Cumulative 128 KiB including interim responses |
| CONNECT + TLS handshake | 10 seconds (or a shorter request deadline if there is one) |
| Formats per route | No limit (bounded by the player response body limit) |
| Draining of non-200 response bodies | Up to 64 KiB / 100 ms. A connection exceeding it is discarded and not reused |
| `expiresInSeconds` | See the [API reference](api.md#expiresinseconds) for the lower bound |
| Response gzip | See [Content-Encoding (gzip)](api.md#content-encoding-gzip) for the lower bound for eligibility |
| Time limits for received connections | See [Concurrency and wait time](api.md#concurrency-and-wait-time) for the numbers |
| Shutdown grace period | See [Starting and stopping](deployment.md#starting-and-stopping) for the number |
| Failure cache | See [Caching and state](api.md#caching-and-state) for the periods (for the mechanism, see [Failure cache](architecture.md#failure-cache)) |
| `CACHE_TTL_MS` | See [Configuration](configuration.md) for the default and accepted format. There is no upper limit |

## How cache expiries are decided

| Target | Expiry |
|---|---|
| Fetch-result cache | Fetch time (the point session resolution completed) plus the shorter of `CACHE_TTL_MS` and `expiresInSeconds`. A hit does not extend the expiry (only LRU recency is refreshed) |
| Failure cache | From the time of failure, for the period in [Caching and state](api.md#caching-and-state). Alignment of adaptive routes that returned 404 may make it exceed the long failure window counted from its own time of failure |
| Body cache (complete set) | The earliest of each surviving route's fetch-result cache expiry (capped by the shorter of the URL expiry and `CACHE_TTL_MS`). When a failed route is also present, the failure records' expiries are also an upper bound. When accompanied by a failure with no failure record, it is not stored |
| Body cache (partial set) | The same upper bounds as a complete set, and no later than the earliest of the failure records' expiries. When there is no failed route, the failure cache's usual period from assembly time, still capped by the fetch-result cache expiry above. When it includes a failure with no failure record, it is not stored |
| Session | Installation time plus the slot's expiry. Returned even when expired, and refreshed in the background |
| Cooldown | From the time it starts, for the window length in the table above. It is never extended. Cleared by a new adaptive-route success, except a new adaptive-route success in a round dominated by fresh refusals ([Exemptions and clearing](architecture.md#exemptions-and-clearing)) |
| Post-disconnection wait | Until the later of 1 second after disconnection and completion of cleanup of the disconnected round |
