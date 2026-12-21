# State and limits

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/state-and-limits.md)

This document is the source of truth for the numbers for internal state, limits, and expiries. Numbers that are part of the caller-facing contract live in the [API reference](api.md), environment variable defaults in [Configuration](configuration.md), and numbers for public exposure and operations in [Deployment and operations](deployment.md); they are referenced here rather than duplicated. For an explanation of the mechanisms, see [Architecture](architecture.md). Cache budgets below are stated in MiB of counted units under the one definition in [Counts and counted-size budgets](architecture.md#counts-and-counted-size-budgets) (key length plus the retained value at 128 per node occurrence, with string and Buffer lengths as defined there), not as measurements of retained heap; only the body forms inside that charge and the decoded-byte figure are actual byte lengths.

## Main state inventory

| State | Limit | Eviction / lifetime |
|---|---|---|
| Fetch-result cache | 1,000 entries, 192 MiB of counted size (key length and the retained graph at 128 per node plus string lengths counted in UTF-16 code units, with object keys charged by length only and no node charge; [Fetch-result cache budget](architecture.md#fetch-result-cache-budget)) | LRU. A hit refreshes recency. Expired entries are cleaned up at insertion, and an expired entry is also deleted when it is looked up, then entries are evicted oldest first until both bounds hold. There is no timer cleanup |
| Failure cache | 1,000 entries, 8 MiB of counted size (key length, the fixed node charges, and the retained strings counted in UTF-16 code units; [Failure cache budget](architecture.md#failure-cache-budget)) | LRU. A hit and a re-recording that replaces the standing entry refresh recency; a re-recording that does not replace it (unchanged, older or same-moment with a different error, behind a standing success, already expired, or over the whole budget) refreshes nothing; re-recording the same error with a changed expiry replaces it and refreshes recency even at the same failure moment. Expired entries are cleaned up at insertion, and an expired entry is also deleted when it is hit; an over-budget re-recording leaves any live standing entry in place. Deleted by a success whose fetch time is at or after the record's failure moment (for a cache hit, the cached result's fetch time), and on background replacement only when a different session actually lands and the standing record is still that round's exact error |
| Body cache | 1,000 entries, 64 MiB of counted size (key length, the fixed node charges, and the uncompressed and gzipped forms at actual byte length) | LRU. A hit refreshes recency. Expired entries are cleaned up at storage time and at budget enforcement time, and an expired entry is also deleted when it is hit, except that storing an already-expired body returns before cleanup and sweeps nothing. The counted size is recalculated when a gzipped form is retained, which may cause eviction; if the counted size of the uncompressed and gzipped forms together exceeds the entire budget, the gzipped form is not retained, no other unexpired entries are evicted for it, and later gzip-accepted hits are served the uncompressed form without recompressing it |
| In-progress rounds | No limit (one coalescing entry per video; a disconnected round still unwinding and a new round started after its wait record was evicted can overlap) | Deleted on completion, or when all joining requests disconnect |
| Post-disconnection wait records | 1,000 entries | Evicted oldest first (re-recording makes them newest). Deleted when the grace period has elapsed and cleanup has completed, unless evicted at the count limit first; while a round is waiting on it, cleanup is rescheduled and the record can remain |
| Cooldown exemption records | No limit (for the rounds that started a window) | Deleted at the end of the round |
| Cooldown window | 1 | Updated by expiry and by clearing as described below |
| Session pool | 2 slots | Selected in rotation. On expiry, the old session is returned while it is refreshed in the background, unless that slot is in fetch-failure cooldown; a shared replacement started from another slot holding the same visitor ID can still replace a cooling slot. Returning an expired substitute does not start that substitute slot's background refresh |
| Replacement history | 16 entries | Evicted oldest first by insertion and lookup order; a lookup refreshes position, re-pointing a reference at the new session does not |
| Fetch wait queue (priority and normal lanes) | No limit | FIFO. The priority lane goes first, and after 4 consecutive priority runs while a normal job is waiting, the next job executed is a normal job |
| Upstream socket pool | 16 | Idle retention 120 seconds; TCP keep-alive probing starts after 30 seconds |
| Records of received connections and in-progress responses | No limit | The in-progress response count is deleted when the response closes; a keep-alive socket itself can remain |
| Decoded-byte reservations during fetching (player fetches only) | 32 MiB of actual bytes in total | Released when the fetch itself ends, including after the caller has abandoned it at a deadline or disconnect. A fetch exceeding it fails |

## Fetch and connection limits

| Target | Limit |
|---|---|
| Concurrent player fetches | See [Concurrency and wait time](api.md#concurrency-and-wait-time) for the number. The excess queues in an unbounded queue |
| Overall deadline for one player fetch | 3 seconds (excluding queueing and session resolution) |
| Session-replacement retry | At most 2 times, backoff of 250 ms → 750 ms |
| Cooldown window length | 20 seconds |
| Minimum interval between background session replacement starts | 60 seconds per slot. Joining a replacement fetch already in progress starts nothing new and can complete sooner, and when a joined fetch fails to land a replacement or a cooling-down starter fetches nothing, the throttle stamps that attempt made are rolled back (a stamp an earlier joiner made, or one a later attempt overwrote, is not), so the next background replacement can start sooner than this interval after the joined attempt. When both slots hold the same visitor ID, they are replaced together by one shared fetch, which can start as soon as either slot is outside its interval, so that shared start can be less than 60 seconds after the other slot's previous background replacement start. If a joined fetch lands a replacement, the joining attempt's throttle stamps remain |
| Session expiry | 6 hours for one slot and 4.5 hours for the other |
| Overall deadline for one session fetch / socket inactivity | 15 seconds / 10 seconds |
| No re-fetch after a session fetch failure | 30 seconds per slot for a re-fetch that slot itself starts; a shared replacement started from another slot holding the same visitor ID can still replace it during that period |
| Homepage scan | 512 KiB (both raw and after decoding) |
| Player response body | 8 MiB (both raw and after decoding). The total reservation for decoded chunks during fetching is as in the table above (the joined body, parsed objects, and so on are outside its scope) |
| Header portion of upstream responses (player and homepage) | 16 KiB |
| Total of received request line and headers | The same header-size limit as the upstream row above; see [Errors](api.md#errors) for the number (exceeding it gives 431) |
| CONNECT response headers | Cumulative 128 KiB including interim responses |
| CONNECT + TLS handshake | 10 seconds (or a shorter request deadline if there is one) |
| Formats per route | No limit (bounded by the player response body limit) |
| Draining of non-200 response bodies | Up to 64 KiB / 100 ms. A connection exceeding it is discarded and not reused |
| `expiresInSeconds` | See the [API reference](api.md#expiresinseconds) for the condition under which it is judged |
| Response gzip | See [Content-Encoding (gzip)](api.md#content-encoding-gzip) for the lower bound for eligibility |
| Time limits for received connections | See [Concurrency and wait time](api.md#concurrency-and-wait-time) for the numbers |
| Shutdown grace period | See [Starting and stopping](deployment.md#starting-and-stopping) for the number |
| Failure cache | See [Caching and state](api.md#caching-and-state) for the periods (for the mechanism, see [Failure cache](architecture.md#failure-cache)) |
| `CACHE_TTL_MS` | See [Configuration](configuration.md) for the default and accepted format. There is no upper limit |

## How cache expiries are decided

| Target | Expiry |
|---|---|
| Fetch-result cache | Fetch time (the time that fetch's session resolution returned inside its limiter job) plus the shorter of `CACHE_TTL_MS` and `expiresInSeconds`. A hit does not extend the expiry (only LRU recency is refreshed) |
| Failure cache | From the time of failure, for the period in [Caching and state](api.md#caching-and-state) |
| Body cache (complete set) | The earliest of each surviving route's fetch-result cache expiry (capped by the shorter of the URL expiry and `CACHE_TTL_MS`). When a failed route is also present, the failure records' expiries are also an upper bound. When accompanied by a failure with no failure record, it is not stored. A route excluded as expired bounds it by the failure cache's usual period from assembly, or a standing failure record for that route when that lapses sooner |
| Body cache (partial set) | The same upper bounds as a complete set, and no later than the earliest of the failure records' expiries. When there is no failed route, the failure cache's usual period from assembly time, still capped by the fetch-result cache expiry above. When it includes a failure with no failure record, it is not stored. A route excluded as expired bounds it the same way as a complete set |
| Session | Installation time plus the slot's expiry. Returned even when expired, and refreshed in the background unless that slot is in fetch-failure cooldown; a shared replacement started from another slot holding the same visitor ID can still replace a cooling slot. Returning an expired substitute does not start that substitute slot's background refresh |
| Cooldown | From the time it starts, for the window length in the table above. It is never extended. Cleared by a new adaptive-route success that is not expired and was fetched at or after the window started, except a new adaptive-route success in a round dominated by new refusals; a success of only IOS_PRODUCER does not clear it, and cleared at its own round's end when provisionally started by that round and the final tally is not refusal-dominated ([Exemptions and clearing](architecture.md#exemptions-and-clearing)) |
| Post-disconnection wait | Until the later of 1 second after disconnection and completion of cleanup of the disconnected round, unless the wait record is evicted at the count limit first |
