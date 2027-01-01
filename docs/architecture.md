# Architecture

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/architecture.md)

A request is processed in this order: pre-routing answers, handler admission (a request past the 128-handler cap is answered 503 before input validation), and input validation ([Decision priority](api.md#decision-priority)); body-cache lookup; joining any in-progress round for the same video; parallel fetching on the main routes, with retry, the usual fallback, the HLS-missing fallback, and the final fallback as needed; exclusion of expired routes, then merging and shaping; and storing the body and compressing it when accepted ([Content-Encoding (gzip)](api.md#content-encoding-gzip)).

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
- **Refusal**: a `LOGIN_REQUIRED` not classified as an age or region restriction (403), and upstream HTTP 403/429 (502). Subject to session replacement and cooldown counting on the full-format routes; an HTTP 429 route is not retried, and a standing HTTP 429 stops that round's fallback sends; a known fallback answer (a fetch-result cache hit or a failure replay) is still read where that route is the candidate, and IOS's known answer is also read known-only where no main/ANDROID source answered ok and a restriction or HTTP 429 stands on IOS ([Fetch routes](#fetch-routes)); background replacement still runs ([Retry on refusal](#retry-on-refusal)). An unknown playability status is an ordinary 502 failure, not a refusal, unless restriction wording applies.
- **Restriction**: age and region restrictions collectively. Not refusals; as a rule they trigger neither session replacement nor the fallback route and are excluded from cooldown counting ([Fetch routes](#fetch-routes)).
- **Full-format routes**: VISIONOS, ANDROID_VR, ANDROID, and IOS. IOS_PRODUCER is not a full-format route.
- **Main routes**: VISIONOS and ANDROID_VR. The **usual fallback** is ANDROID, the **HLS-missing fallback** is IOS, and the **final fallback** is IOS_PRODUCER.
- **Route priority order**: VISIONOS, ANDROID, ANDROID_VR, IOS, IOS_PRODUCER. This document is the source of truth for the order.
- **Track-complete route**: a route returning a set including language tracks: VISIONOS, ANDROID, and IOS.
- **Track source**: whichever of VISIONOS, ANDROID, and IOS answered ok in that round -- a fresh fetch, a fetch-result cache hit, or a known answer read where a send gate stopped the send (including IOS's known answer read known-only where no main/ANDROID source answered ok and a restriction or HTTP 429 stands on IOS, a confirmed-gone round included) -- and is still valid at assembly time with both groups.
- **Surround source**: whichever of ANDROID_VR and ANDROID answered ok in that round -- a fresh fetch, a fetch-result cache hit, or a known answer read where a send gate stopped the send -- and is still valid at assembly time with both groups.
- **Partial result**: a 200 despite a tried route failing or being excluded as expired; some formats or tracks may be missing.
- **Complete set / partial set**: the distinction determining body-cache retention ([Body cache retention](#body-cache-retention)).
- **Confirmed gone**: both main routes and ANDROID all returned 404; the final fallback is not sent, and IOS is not a candidate (no source answered ok). The known IOS answer is still read known-only, sending nothing, and the final fallback's known answer is still read where it is a candidate: a cached success still serves, and a standing failure -- a restriction or HTTP 429 on IOS included -- surfaces by the usual priority. Reading a known answer is not trying the route.

## Upstream connections and state

There are two kinds of upstream connection: player fetches and session fetches (the YouTube homepage), both HTTP/1.1 over HTTPS, through a CONNECT tunnel when `HTTPS_PROXY` is set. Redirects are not followed, and a 101 response is a failure. Upstream headers and bodies have limits, and decoding of the upstream `Content-Encoding` supports a lone `gzip` value only, matched case-insensitively (no header, an empty value, and `identity` pass through; any other value, several codings and parameters included, fails that fetch); see [State and limits](state-and-limits.md) for the numbers. Non-200 bodies are drained in the background for socket reuse, up to a limit. Stream URLs themselves are not fetched by the server; they are only validated and returned.

Player and session fetches share one keep-alive HTTPS agent with a socket limit ([State and limits](state-and-limits.md)). All state is held in memory in a single process; for the operational impact, see [State and scaling](deployment.md#state-and-scaling).

### Upstream requests

Player fetches are `POST` requests to the fixed upstream hostname `www.youtube.com`, path `/youtubei/v1/player`, with `prettyPrint=false` and the public Innertube client key held in code (see [Connecting upstream](security-notes.md#connecting-upstream)). The JSON body contains the client context from `src/clients.js`, the requested `videoId`, and the fixed fields `racyCheckOk: true` and `contentCheckOk: true`. Headers carry `Content-Type: application/json`, `Content-Length`, the client user agent, client ID and version, `Accept-Encoding: gzip`, and, when a session is present, `X-Goog-Visitor-Id`.

Session fetches are `GET /` on the same fixed hostname, with a fixed browser user agent, `Accept-Language: en-US,en;q=0.9`, and `Accept-Encoding: gzip`. The visitor identifier is not sent on the homepage fetch.

## Fetch routes

Adaptive streams are fetched by combining several fetch routes (Innertube clients), at the fixed locale in the [API reference](api.md#request-validation). `src/clients.js` is the source of truth for the client definitions, including versions. The format set upstream returns is up to upstream and is not guaranteed by the code.

| Route | Role |
|---|---|
| VISIONOS | Main route. Track-complete route, with no guarantee that all language tracks are present |
| ANDROID_VR | Main route, fetched in parallel with VISIONOS and merged. In current upstream responses it is the main routes' source of surround audio, and its audio is the default track only; neither property is enforced by code |
| ANDROID | Usual fallback: a candidate when VISIONOS did not answer ok, when VISIONOS answered ok but not with both groups (no whole track source among the main routes), when the main routes' union misses a whole video/audio group, or when a main route states the broadcast is live and no main route states a usable HLS manifest, subject to the provisos below. Track-complete route; in current upstream responses it also states surround audio, which is not enforced by code |
| IOS | HLS-missing fallback: a candidate after the ANDROID judgment when at least one main/ANDROID route answered ok and none of those answers states a usable HLS manifest, live or not, and when ANDROID_VR answered ok with both groups but neither VISIONOS nor ANDROID did; judged once more after the final fallback where it has not run yet, the final fallback answered ok, gone is not confirmed, and no ok source states a usable HLS manifest. Subject to the provisos below. Track-complete route |
| IOS_PRODUCER | Final fallback: a candidate when no full-format route answered ok -- IOS not being a candidate in that shape is part of the condition, its known-only read beside a standing restriction or HTTP 429, a confirmed-gone round included, aside -- or a group is still missing after ANDROID and IOS, subject to the provisos below. Missing HLS alone does not trigger it. The narrowest format set in current upstream responses |

- ANDROID is a candidate when VISIONOS did not answer ok, when VISIONOS answered ok but not with both groups, when the main routes' union misses a whole group, or when a main route states the broadcast is live and no main route states a usable HLS manifest; both main routes returning 404 (the made-for-kids check) is the first of those, and a region restriction rides that send unless a standing age restriction or HTTP 429 on IOS or the final fallback stops it. A VISIONOS answer with both groups and a usable HLS manifest beside an ANDROID_VR-only failure spends no fallback: the surround loss is accepted. IOS is a candidate after the ANDROID judgment when at least one main/ANDROID route answered ok and none of those answers states a usable HLS manifest, and when ANDROID_VR answered ok with both groups but neither VISIONOS nor ANDROID did, so a whole IOS answer is the missing track source beside a whole surround source. IOS is judged once more after IOS_PRODUCER where it has not run yet, IOS_PRODUCER answered ok, gone is not confirmed, and no ok source states a usable HLS manifest: with no ok main/ANDROID source IOS was not a candidate before the final fallback, so that order is the only one that can still pick the manifest up. IOS_PRODUCER is a candidate only when no full-format route answered ok -- IOS not being a candidate in that shape included -- or a group is still missing after ANDROID and IOS. Confirmed-gone (the final fallback), restriction, local-resource failure, a standing HTTP 429, and expiry exclusion trigger none of these sends, the both-404 ANDROID region exception aside. Every gate here stops sending only: where ANDROID, IOS or IOS_PRODUCER is the candidate, its known answer is still read, so a cached success beside a restriction, a standing HTTP 429, a local-resource failure or a confirmed-gone result still joins the payload, and a standing failure replay still surfaces by the usual priority. A restriction or HTTP 429 standing beside an ok main-route answer stops the fallback sends the same way: the entry can only postdate the success it stands beside. A non-candidate route's known answer is not read, except IOS's where no main/ANDROID source answered ok and a restriction or HTTP 429 stands on IOS -- a confirmed-gone round included, where that read runs whether or not such an entry stands -- read known-only once, sending nothing, before the final-fallback judgment: a cached IOS success still joins the payload, and the standing restriction or HTTP 429 surfaces by the usual priority instead of standing masked behind the other routes' answers.
- A local-resource failure stops all further foreground fetches in the round and is unrecorded and uncounted for cooldown ([Failure cache](#failure-cache)). A session-resolution timeout is likewise unrecorded and uncounted, but does not stop further fetches. That failure is the decoded-byte reservation bound: a player fetch fails when its next retained decoded chunk would cross the total for in-flight player fetches ([State and limits](state-and-limits.md)); only retained decoded chunks are charged.
- A restriction alone triggers no replacement or fallback send and is not cooldown-counted, the both-main-routes-404 ANDROID send a region restriction rides aside; beside a sibling new refusal it suppresses that refusal's foreground retry and fallback sends, while background replacement still runs; a restriction standing on ANDROID, IOS or the final fallback likewise suppresses foreground retry and the other routes' sends in later rounds while it stands, its own known answer still read where that route is a candidate, and IOS's also where no main/ANDROID source answered ok (above) — a success cache standing beside the restriction entry is then served, and the entry, which can only postdate that success, still stops the other sends; a restriction or HTTP 429 standing beside an ok main-route success cache likewise stops the fallback sends, the both-main-routes-404 ANDROID exception aside, whose main outcomes are 404s. Restriction wording: on a non-`OK` status, `reason` and `subreason` are matched separately, case-insensitively, age first — age (403) for `AGE_VERIFICATION_REQUIRED` / `CONTENT_CHECK_REQUIRED` or `confirm your age` / `age-restricted` / `inappropriate`; region (404) for `in your country` / `in your region` / `region-restricted`. Without a restriction classification, `UNPLAYABLE`, `ERROR`, and `LIVE_STREAM_OFFLINE` are known-unplayable and classify that route as 404; any other non-`OK` status, `LOGIN_REQUIRED` aside, is an unknown-status 502 for that route.

## Bot-detection countermeasures

### Fetching with a session

A visitor session is just a visitor identifier, attached only to the player fetch header `X-Goog-Visitor-Id`; with no session, the header is not sent. A fetch refused without a session may succeed with one. The identifier is read only from the first `"VISITOR_DATA":"..."` in the YouTube homepage; an unusable value (empty, containing a backslash, leading or trailing tab/space, or containing a character that cannot be sent in a header value) is not sent, and fetching proceeds with whatever session resolution returns.

#### Pool and replacement

Sessions are taken from a pool in rotation, one slot per round that needs resolution except when no slot holds a session (see below), and both slots are warmed up once, when listening starts. A replacement fetch that lands installs its session into every slot then holding the refused identifier; a failed fetch replaces nothing. Foreground replacement (for a retry) is not throttled; background replacement is ([Background replacement](#background-replacement)). A bounded replacement history ([State and limits](state-and-limits.md)) remembers each replacement so a late retry, or a fill landing the replaced identifier, can be handed the recorded replacement instead of the refused session; after eviction, that handoff no longer happens.

#### Expiry and empty slots

Slot expiries are staggered ([State and limits](state-and-limits.md)). A pick of an expired slot returns its old session and starts that slot's background fill, which fetches nothing while the slot is in fetch-failure cooldown. A pick of an empty slot borrows the other slot's session as it stands -- even where that session is expired in its own slot -- and starts the empty slot's fill instead; the borrowed session is refreshed only when its own slot is picked. Only when no slot holds a session does the request wait, starting fills for both slots in parallel and using the first session to land. If session resolution runs past the player fetch deadline, that fetch can end as an unrecorded 502. A homepage failure alone is not a route failure.

### Retry on refusal

Only when both main routes failed and not both returned 404 is a newly refusing main route's session replaced and the fetch retried, with backoff. HTTP 429 and failure-cache-hit refusals are not retried, and neither are IOS, ANDROID and IOS_PRODUCER. The foreground replacement wait sits outside the player-fetch deadline and the concurrency slots and is bounded per replacement by the limit in [State and limits](state-and-limits.md); a replacement not landed by then is not waited for (its fetch runs on; if it lands before an unstarted ANDROID, IOS or IOS_PRODUCER fetch in the same round resolves its session, that fetch uses the new session, and it can also land for later rounds), and if no replacement lands, there is no retry. A retry checks the fetch-result cache first, so it can succeed without an upstream fetch. If a main route responded ok there is no retry; the fallbacks follow [Fetch routes](#fetch-routes). Other failures, including unknown statuses and restrictions, are not retried. The retry send itself stops where a restriction or a local-resource failure stands among the main routes, or a restriction stands on ANDROID, IOS or the final fallback; a standing HTTP 429 does not stop it, as a main-route HTTP 429 does not, and the cooldown can stop it as well ([Cooldown on refusal](#cooldown-on-refusal)).

### Cooldown on refusal

The cooldown stops session-replacement retries while refusals continue ([State and limits](state-and-limits.md) for the length). First attempts, initial resolution, and background replacement never stop.

#### Starting and counting

It starts when a round's full-format-route final results include two or more new refusals (cache hits, restrictions, and the final fallback do not count), and provisionally as soon as both main routes newly refuse — in either case only if no other round has recorded a fresh full-format-route success since this round started. A provisional window is cleared at round end if the final tally is not refusal-dominated, unless another round's refusal-dominated final tally during the window stands as later evidence, in which case the window keeps running without the provisional round's exemption. One refusal never starts it.

#### Exemptions and clearing

Only the round that provisionally started the window is exempt, for that window only. The window is fixed and never extended. It is cleared by a new-fetch success on a full-format route that is not expired and was fetched at or after both the window start and the latest refusal-dominated evidence during the window, except in a refusal-dominated round; a final-fallback-only success does not clear it.

### Background replacement

Whenever a route's final result in a round is a new refusal, replacement of the refused session is attempted in the background, however the round ends. The response never waits for it.

#### Throttling and completion

Starts are rate-limited per slot ([State and limits](state-and-limits.md)); while throttled, an in-progress replacement that can still land is joined instead, and joining stamps every matching slot that no other attempt owns with the join time, so the next start can wait past the stated interval from the previous start (a joined fill that lands nothing refunds the stamp). If no fill can be joined and every matching slot is throttled or otherwise blocked, the attempt is given up with no later retry. The round's exact failure entries are deleted only if a different session actually landed, except an HTTP 429 entry, which a landing never deletes; otherwise they stand, and a stored body answers until its deadline either way — eviction can still drop either early.

#### When it does not run

It does not run for a failure-cache-hit refusal, a refusal on a route fetched without a session, a restriction, or an unknown playability status. The cooldown window does not stop it.

## Failure cache

A failed route fetch is generally cached per video for the period in [Caching and state](api.md#caching-and-state); while it stands, that route is not re-fetched for a request no stored body answers, except by the session-replacement retry, which bypasses its own entry. Internal errors, disconnect aborts, session-resolution timeouts, and local-resource failures are not recorded, and a failure-cache-hit refusal triggers neither retry nor background replacement. A success deletes that route's failure record if it does not postdate the success's fetch time.

## Concurrency limit

Concurrent player fetches are capped ([Concurrency and wait time](api.md#concurrency-and-wait-time)); excess queues with no separate queue cap. The queue is bounded indirectly by handler admission: each of at most 128 rounds can submit its 2 main-route jobs at once while 12 jobs run, so up to about 244 live jobs can be waiting (128 × 2 − 12); a request past the handler cap is turned away with 503 ([Concurrency and wait time](api.md#concurrency-and-wait-time)). Fallback and retry jobs take priority over new main routes, bounded so a waiting main route does not starve ([State and limits](state-and-limits.md)). Each player job waiting on initial session resolution holds its concurrency slot while it waits. Simultaneous requests for one video share a round; after a disconnect-interrupted round, arriving requests wait for cleanup and a grace period of about 1 second before a new fetch starts, unless that wait record has been evicted at its cap.

## Caches

### Counts and counted-size budgets

All three caches are LRU-evicted, each with a count limit and a counted-size budget. The counted size is the entry key length plus the retained value charged per node occurrence — 128 per node for each container, scalar, string, and Buffer node, plus string lengths in UTF-16 code units, Buffer byte lengths, and object key lengths within the value. It is an accounting unit, not a guarantee that retained memory matches the budget. Expired entries are cleaned up at insertion and deleted on lookup; an entry over the whole budget is not retained and evicts no live entry.

#### Fetch-result cache budget

Only the fields used for shaping and validation are retained; the rest of the upstream response is not. Even when an entry is not retained, its expiry is used in computing the body-cache expiry.

#### Failure cache budget

The retained entry holds the failure record with its failure and expiry times, but the charged value under the shared definition above is only the array holding its retained strings — the message, the error code, and the restriction kind when present — so the array node itself is charged as one container node; the other record fields and the times are not charged.

#### Body cache budget

The retained forms are the uncompressed body and, when retained, the gzipped form, charged at their actual byte lengths plus the fixed node charges. If the charged size of the two forms together exceeds the budget, the gzipped form is not retained and later gzip-accepted hits are served uncompressed without recompressing.

Memory outside the cache budgets — upstream responses being fetched, shaping and compression working data, queued requests — is not included ([State and limits](state-and-limits.md)).

### Body cache retention

#### Complete set

A complete set has a track source and a surround source each valid at assembly with both groups, and a usable HLS manifest among the routes valid at assembly; anything else is partial. With no failed or expired-excluded route, retention runs to the earliest surviving route's remaining fetch-result period and URL validity. A failed route bounds it by its failure window; a local-resource failure, which records no failure entry, bounds it by the usual failure-cache period from its failure moment. A no-record failure leaves no body bound standing, and the body is not stored; nor is it stored where the bound, or the fetch-result expiry capping retention, is already past at assembly.

#### Partial set

A partial set's body bound is the earliest of its failed routes' failure windows, each from that route's failure moment (a local-resource failure, which records no entry, bounding by the usual failure-cache period from its failure moment), the usual failure-cache period ([Caching and state](api.md#caching-and-state)) from assembly where a route was excluded as expired, and that same period from assembly where nothing failed or was excluded; retention is always capped by fetch-result expiry as well. Two shapes leave no body bound standing: a no-record failure, and a partial set beside a fresh refusal whose background session replacement may delete its failure entry -- the next request re-asks, and re-fetches the refused route once the replacement has landed. Where a bound does stand but it, or the fetch-result expiry capping retention, is already past at assembly, the body is likewise not stored. A source that does not carry both groups in a partial set is capped in the fetch-result cache at that bound moment -- removed at once where that moment is already past -- and only where no bound stands is it kept to the usual failure-cache period from assembly, so re-asks before that cap hit the fetch cache and only past it does the next round re-fetch that source.

#### Excluding expired routes

An expired-excluded route leaves no failure record, bounds the body to at most the usual failure-cache period ([Caching and state](api.md#caching-and-state)) from assembly, and never triggers a fallback. If every route that answered ok is excluded with no failure, the answer is a 502; with a failure present, that answer wins by priority.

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
