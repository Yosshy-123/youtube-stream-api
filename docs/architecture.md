# Architecture

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/architecture.md)

A request is processed in this order: pre-routing answers, handler admission (a request past the 128-handler cap is answered 503 before input validation), and input validation ([Decision priority](api.md#decision-priority)); body-cache lookup; joining any in-progress round for the same video; parallel fetching on the main routes, with retry, fallback, completion, and the final fallback as needed; exclusion of expired routes, then merging and shaping; and storing the body and compressing it when accepted ([Content-Encoding (gzip)](api.md#content-encoding-gzip)).

## Contents

- [Terminology](#terminology)
- [Upstream connections and state](#upstream-connections-and-state)
  - [Upstream requests](#upstream-requests)
- [Fetch routes](#fetch-routes)
- [Bot-detection countermeasures](#bot-detection-countermeasures)
  - [Fetching with a session](#fetching-with-a-session)
  - [Retry on refusal](#retry-on-refusal)
  - [Cooldown on refusal](#cooldown-on-refusal)
  - [Background replacement](#background-replacement)
- [Failure cache](#failure-cache)
- [Concurrency limit](#concurrency-limit)
- [Caches](#caches)
  - [Counts and counted-size budgets](#counts-and-counted-size-budgets)
  - [Body cache retention](#body-cache-retention)
- [Module layout](#module-layout)

## Terminology

- **Round**: one coalesced handling of a video, shared by simultaneous requests for it.
- **Refusal**: a `LOGIN_REQUIRED` not classified as an age or region restriction (403), and upstream HTTP 403/429 (502). Subject to session replacement and cooldown counting; an HTTP 429 route is not retried, and a standing HTTP 429 stops that round's IOS takeover/completion sends, and on an adaptive route also the final-fallback send; a known IOS/final-fallback answer (a fetch-result cache hit or a failure replay) is still read where that route is the candidate; background replacement still runs ([Retry on refusal](#retry-on-refusal)). An unknown playability status is an ordinary 502 failure, not a refusal, unless restriction wording applies.
- **Restriction**: age and region restrictions collectively. Not refusals; as a rule they trigger neither session replacement nor the fallback route and are excluded from cooldown counting ([Fetch routes](#fetch-routes)).
- **Adaptive routes**: VISIONOS, IOS, and ANDROID_VR. IOS_PRODUCER is not an adaptive route.
- **Main routes**: VISIONOS and ANDROID_VR. The **fallback route** is IOS, and the **final fallback** is IOS_PRODUCER.
- **Route priority order**: VISIONOS, IOS, ANDROID_VR, IOS_PRODUCER. This document is the source of truth for the order.
- **Track-complete route**: a route returning a set including language tracks: VISIONOS, and IOS when tried for VISIONOS failure or single-group completion.
- **Track source**: whichever of VISIONOS and IOS tried in that round is still valid at assembly time with both groups.
- **Partial result**: a 200 despite a tried route failing or being excluded as expired; some formats or tracks may be missing.
- **Complete set / partial set**: the distinction determining body-cache retention ([Body cache retention](#body-cache-retention)).
- **Confirmed gone**: both main routes and IOS all returned 404; the final fallback is not sent. A known final-fallback answer is still read — a standing region restriction surfaces as itself, and a cached success still serves. Reading a known answer is not trying the route.

## Upstream connections and state

There are two kinds of upstream connection: player fetches and session fetches (the YouTube homepage), both HTTP/1.1 over HTTPS, through a CONNECT tunnel when `HTTPS_PROXY` is set. Redirects are not followed, and a 101 response is a failure. Upstream headers and bodies have limits, and decoding of the upstream `Content-Encoding` supports a single gzip only (no header, an empty value, and `identity` pass through); see [State and limits](state-and-limits.md) for the numbers. Non-200 bodies are drained in the background for socket reuse, up to a limit. Stream URLs themselves are not fetched by the server; they are only validated and returned.

Player and session fetches share one keep-alive HTTPS agent with a socket limit ([State and limits](state-and-limits.md)). All state is held in memory in a single process; for the operational impact, see [State and scaling](deployment.md#state-and-scaling).

### Upstream requests

Player fetches are `POST` requests to the fixed upstream hostname `www.youtube.com`, path `/youtubei/v1/player`, with `prettyPrint=false` and the public Innertube client key held in code (see [Connecting upstream](security-notes.md#connecting-upstream)). The JSON body contains the client context from `src/clients.js`, the requested `videoId`, and the fixed fields `racyCheckOk: true` and `contentCheckOk: true`. Headers carry `Content-Type: application/json`, `Content-Length`, the client user agent, client ID and version, `Accept-Encoding: gzip`, and, when a session is present, `X-Goog-Visitor-Id`.

Session fetches are `GET /` on the same fixed hostname, with a fixed browser user agent, `Accept-Language: en-US,en;q=0.9`, and `Accept-Encoding: gzip`. The visitor identifier is not sent on the homepage fetch.

## Fetch routes

Adaptive streams are fetched by combining several fetch routes (Innertube clients), at the fixed locale in the [API reference](api.md#request-validation). `src/clients.js` is the source of truth for the client definitions, including versions. The format set upstream returns is up to upstream and is not guaranteed by the code.

| Route | Role |
|---|---|
| VISIONOS | Main route. Track-complete route, with no guarantee that all language tracks are present |
| ANDROID_VR | Main route, fetched in parallel with VISIONOS and merged. In current upstream responses it is the source of surround audio, and its audio is the default track only; neither property is enforced by code |
| IOS | Fallback route: takes over when VISIONOS fails, and completes a missing video/audio group when it has not run yet, subject to the provisos below. Track-complete route |
| IOS_PRODUCER | Final fallback: used when no adaptive route responds, or a group is still missing after IOS, subject to the provisos below. The narrowest format set in current upstream responses |

- IOS takes over only for VISIONOS failure — not ANDROID_VR-only failure, a successful VISIONOS retry, a restriction (except both main routes returning 404, which still gets one IOS attempt unless a standing age restriction or HTTP 429 on the final fallback stops that send; a standing region restriction there does not), a local-resource failure, or a standing HTTP 429. A missing group triggers completion (IOS if untried, then IOS_PRODUCER); confirmed-gone, restriction, local-resource failure, a standing HTTP 429, and expiry exclusion do not. Every gate here stops sending only: where IOS or IOS_PRODUCER is the takeover/completion/final-fallback candidate, its known answer is still read, so a cached success beside a restriction, a standing HTTP 429, a local-resource failure or a confirmed-gone result still joins the payload, and a standing failure replay still surfaces by the usual priority.
- A local-resource failure stops all further foreground fetches in the round and is unrecorded and uncounted for cooldown ([Failure cache](#failure-cache)). A session-resolution timeout is likewise unrecorded and uncounted, but does not stop further fetches. That failure is the decoded-byte reservation bound: a player fetch fails when its next retained decoded chunk would cross the total for in-flight player fetches ([State and limits](state-and-limits.md)); only retained decoded chunks are charged.
- A restriction alone triggers no replacement, takeover, completion, or final-fallback send and is not cooldown-counted; beside a sibling new refusal it suppresses that refusal's foreground retry and IOS takeover send, while background replacement still runs; a restriction standing on IOS or the final fallback likewise suppresses foreground retry and the other routes' sends in later rounds while it stands, its own known answer still read — a success cache standing beside the restriction entry is served, and the entry, which can only postdate that success, still stops the other sends. Restriction wording: on a non-`OK` status, `reason` and `subreason` are matched separately, case-insensitively, age first — age (403) for `AGE_VERIFICATION_REQUIRED` / `CONTENT_CHECK_REQUIRED` or `confirm your age` / `age-restricted` / `inappropriate`; region (404) for `in your country` / `in your region` / `region-restricted`. Without a restriction classification, `UNPLAYABLE`, `ERROR`, and `LIVE_STREAM_OFFLINE` are known-unplayable and classify that route as 404; any other non-`OK` status, `LOGIN_REQUIRED` aside, is an unknown-status 502 for that route.

## Bot-detection countermeasures

### Fetching with a session

A visitor session is just a visitor identifier, attached only to the player fetch header `X-Goog-Visitor-Id`; with no session, the header is not sent. A fetch refused without a session may succeed with one. The identifier is read only from the first `"VISITOR_DATA":"..."` in the YouTube homepage; an unusable value (empty, containing a backslash, leading or trailing tab/space, or containing a character that cannot be sent in a header value) is not sent, and fetching proceeds with whatever session resolution returns.

#### Pool and replacement

Sessions are taken from a pool in rotation, one slot per round that needs resolution except when no slot holds a session (see below), and both slots are warmed up once, when listening starts. A replacement fetch that lands installs its session into every slot then holding the refused identifier; a failed fetch replaces nothing. Foreground replacement (for a retry) is not throttled; background replacement is ([Background replacement](#background-replacement)). A bounded replacement history ([State and limits](state-and-limits.md)) remembers each replacement so a late retry, or a fill landing the replaced identifier, can be handed the recorded replacement instead of the refused session; after eviction, that handoff no longer happens.

#### Expiry and empty slots

Slot expiries are staggered ([State and limits](state-and-limits.md)). On expiry the old session is returned, and it is refreshed in the background unless that slot is in fetch-failure cooldown. An empty slot borrows the other slot's session; only when no slot holds a session does the request wait, starting fills for both slots in parallel and using the first session to land. If session resolution runs past the player fetch deadline, that fetch can end as an unrecorded 502. A homepage failure alone is not a route failure.

### Retry on refusal

Only when no adaptive route responded is a newly refusing main route's session replaced and the fetch retried, with backoff. HTTP 429 and failure-cache-hit refusals are not retried, and neither are IOS and IOS_PRODUCER. The foreground replacement wait sits outside the player-fetch deadline and the concurrency slots and is bounded per replacement by the limit in [State and limits](state-and-limits.md); a replacement not landed by then is not waited for (its fetch runs on; if it lands before an unstarted IOS or IOS_PRODUCER fetch in the same round resolves its session, that fetch uses the new session, and it can also land for later rounds), and if no replacement lands, there is no retry. A retry checks the fetch-result cache first, so it can succeed without an upstream fetch. If a main route responded there is no retry; IOS takeover and completion follow [Fetch routes](#fetch-routes). Other failures, including unknown statuses and restrictions, are not retried.

### Cooldown on refusal

The cooldown stops session-replacement retries while refusals continue ([State and limits](state-and-limits.md) for the length). First attempts, initial resolution, and background replacement never stop.

#### Starting and counting

It starts when a round's adaptive final results include two or more new refusals (cache hits, restrictions, and the final fallback do not count), and provisionally as soon as both main routes newly refuse — in either case only if no other round has recorded a fresh adaptive success since this round started. A provisional window is cleared at round end if the final tally is not refusal-dominated, unless another round's refusal-dominated final tally during the window stands as later evidence, in which case the window keeps running without the provisional round's exemption. One refusal never starts it.

#### Exemptions and clearing

Only the round that provisionally started the window is exempt, for that window only. The window is fixed and never extended. It is cleared by a new-fetch success on an adaptive route that is not expired and was fetched at or after both the window start and the latest refusal-dominated evidence during the window, except in a refusal-dominated round; a final-fallback-only success does not clear it.

### Background replacement

Whenever a route's final result in a round is a new refusal, replacement of the refused session is attempted in the background, however the round ends. The response never waits for it.

#### Throttling and completion

Starts are rate-limited per slot ([State and limits](state-and-limits.md)); while throttled, an in-progress replacement that can still land is joined instead, and joining stamps every matching slot that no other attempt owns with the join time, so the next start can wait past the stated interval from the previous start (a joined fill that lands nothing refunds the stamp). If no fill can be joined and every matching slot is throttled or otherwise blocked, the attempt is given up with no later retry. The round's exact failure entries are deleted only if a different session actually landed, except an HTTP 429 entry, which always stands for its full failure window; otherwise they stand, and a stored body answers until its deadline either way.

#### When it does not run

It does not run for a failure-cache-hit refusal, a refusal on a route fetched without a session, a restriction, or an unknown playability status. The cooldown window does not stop it.

## Failure cache

A failed route fetch is generally cached per video for the period in [Caching and state](api.md#caching-and-state); while it stands, that route is not re-fetched for a request no stored body answers, except by the session-replacement retry, which bypasses its own entry. Internal errors, disconnect aborts, session-resolution timeouts, and local-resource failures are not recorded, and a failure-cache-hit refusal triggers neither retry nor background replacement. A success deletes that route's failure record if it does not postdate the success's fetch time.

## Concurrency limit

Concurrent player fetches are capped ([Concurrency and wait time](api.md#concurrency-and-wait-time)); excess queues with no separate queue cap. The queue is bounded indirectly by handler admission: each of at most 128 rounds can submit its 2 main-route jobs at once while 12 jobs run, so up to about 244 live jobs can be waiting (128 × 2 − 12); a request past the handler cap is turned away with 503 ([Concurrency and wait time](api.md#concurrency-and-wait-time)). Fallback, final-fallback, and retry jobs take priority over new main routes, bounded so a waiting main route does not starve ([State and limits](state-and-limits.md)). Each player job waiting on initial session resolution holds its concurrency slot while it waits. Simultaneous requests for one video share a round; after a disconnect-interrupted round, arriving requests wait for cleanup and a grace period before a new fetch starts, unless that wait record has been evicted at its cap.

## Caches

### Counts and counted-size budgets

All three caches are LRU-evicted, each with a count limit and a counted-size budget. The counted size is the entry key length plus the retained value charged per node occurrence — 128 per node for each container, scalar, string, and Buffer node, plus string lengths in UTF-16 code units, Buffer byte lengths, and object key lengths within the value. It is an accounting unit, not a guarantee that retained memory matches the budget. Expired entries are cleaned up at insertion and deleted on lookup; an entry over the whole budget is not retained and evicts no live entry.

#### Fetch-result cache budget

Only the fields used for shaping and validation are retained; the rest of the upstream response is not. Even when an entry is not retained, its expiry is used in computing the body-cache expiry.

#### Failure cache budget

The retained entry holds the failure record with its failure and expiry times, but the charged value under the shared definition above is only the array holding its retained strings — the message, and the restriction kind when present — so the array node itself is charged as one container node; the other record fields and the times are not charged.

#### Body cache budget

The retained forms are the uncompressed body and, when retained, the gzipped form, charged at their actual byte lengths plus the fixed node charges. If the charged size of the two forms together exceeds the budget, the gzipped form is not retained and later gzip-accepted hits are served uncompressed without recompressing.

Memory outside the cache budgets — upstream responses being fetched, shaping and compression working data, queued requests — is not included ([State and limits](state-and-limits.md)).

### Body cache retention

#### Complete set

A complete set has a track source and ANDROID_VR each valid at assembly with both groups; anything else is partial. With no failed or expired-excluded route, retention runs to the earliest surviving route's remaining fetch-result period and URL validity. A failed route bounds it by its failure window; a local-resource failure, which records no failure entry, bounds it by the usual failure-cache period from its failure moment; and a no-record failure means the body is not stored.

#### Partial set

A partial set beside a fresh refusal whose background session replacement may delete its failure entry is not body-cached; the next request re-asks, and re-fetches the refused route once the replacement has landed. A source that does not carry both groups in a partial set is kept in the fetch-result cache only to that bound — the plain failure-cache period where the body is not cached — so re-asks inside the bound hit the fetch cache and only past it does the next round re-fetch that source. Otherwise a partial set is cached briefly under the same bounds: until a failed route's window lapses, or, with nothing failed or excluded, for the usual failure-cache period ([Caching and state](api.md#caching-and-state)) from assembly, always capped by fetch-result expiry; a local-resource failure likewise bounds it by the usual failure-cache period from its failure moment, and a no-record failure means the body is not stored.

#### Excluding expired routes

An expired-excluded route leaves no failure record, bounds the body to at most the usual failure-cache period ([Caching and state](api.md#caching-and-state)) from assembly, and never triggers takeover, completion, or the final fallback. If every responding route is excluded with no failure, the answer is a 502; with a failure present, that answer wins by priority.

## Module layout

The table covers the server code only (`server.js` and everything under `src/`). Development and CI scripts are not part of it; see [Development](development.md#scripts).

| File | Role |
|---|---|
| `server.js` | Wiring, HTTP server startup, warm-up, graceful shutdown, pre-routing JSON answers, socket tracking |
| `src/app.js` | Handler admission, routing, input validation, JSON responses, gzip, body cache, disconnection detection |
| `src/service.js` | Route selection, parallel fetching, joining, retries, complete/partial classification, body expiry, triggering background replacement |
| `src/route.js` | One route's fetch outcome, playability classification, fetch-result and failure cache interaction |
| `src/cooldown.js` | The refusal cooldown window, its exemption slot, and the fresh-success sequence |
| `src/coalesce.js` | Sharing one round among concurrent callers, disconnect handling, and the post-disconnection wait |
| `src/async.js` | Abort-aware waits shared by `app.js`, the service, route fetcher and coalescing |
| `src/clock.js` | The internal monotonic clock every duration and ordering reads |
| `src/streams.js` | Merging adaptive formats, deduplication, DRC exclusion, sorting, URL/MIME validation, reading numbers, payload assembly, trimming the retained copy |
| `src/player.js` | Innertube player requests, response limits ([Upstream connections and state](#upstream-connections-and-state)) |
| `src/session.js` | The visitor session pool, homepage fetching and token scanning/validation, background replacement throttling and history |
| `src/agent.js` | Shared keep-alive HTTPS agent, HTTP CONNECT proxy tunnel, validation of `HTTPS_PROXY` |
| `src/limit.js` | Concurrency limit and priority lane for upstream fetch jobs |
| `src/cache.js` | The one TTL/LRU/counted-size-budget cache behind all three caches, and their shared counted-size accounting |
| `src/config.js` | Environment variables and configuration constants (the server code reads environment variables only here) |
| `src/clients.js` | Innertube client definitions |
| `src/decode.js` | `Content-Encoding` decoding of upstream responses (a single gzip only), with byte limits |
| `src/drain.js` | Background draining of non-200 upstream responses (keep-alive socket reuse) |
| `src/errors.js` | Failure records, errors with HTTP status, and detecting disconnection aborts |
| `src/hostname.js` | Format validation of parsed URL hostnames |
