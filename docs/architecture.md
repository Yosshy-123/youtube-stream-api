# Architecture

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/architecture.md)

This document covers how fetching works, the countermeasures against bot detection, and the details of the caches. For the contract visible to callers, see the [API reference](api.md); for the numbers for internal state, limits, and expiries, see [State and limits](state-and-limits.md).

A request is processed in this order: body-cache lookup; joining any in-progress round for the same video; parallel fetching on the main routes; on refusal, a retry, a switch to the fallback route, single-group completion, and the final fallback; then exclusion of expired routes, merging and shaping of formats, storing in the body cache, and gzip compression. A body-cache hit bypasses the round and session resolution entirely. The merge priority is VISIONOS, IOS, ANDROID_VR, IOS_PRODUCER; the title and duration take the first valid value in that order, and `expiresInSeconds` takes the smallest value among the routes that were valid.

## Contents

- [Terminology](#terminology)
- [Upstream connections and state](#upstream-connections-and-state)
  - [Upstream requests](#upstream-requests)
- [Fetch routes](#fetch-routes)
- [Bot-detection countermeasures](#bot-detection-countermeasures)
  - [Fetching with a session](#fetching-with-a-session)
  - [Retry on refusal](#retry-on-refusal)
  - [Cooldown on refusal](#cooldown-on-refusal)
  - [Background replacement on partial refusal](#background-replacement-on-partial-refusal)
- [Failure cache](#failure-cache)
- [Concurrency limit](#concurrency-limit)
- [Caches](#caches)
  - [Counts and byte budgets](#counts-and-byte-budgets)
  - [Body cache retention](#body-cache-retention)
- [Module layout](#module-layout)

## Terminology

- **Round**: one fetch shared by simultaneous requests for the same video.
- **Refusal**: an upstream answer refusing the fetch. Specifically, a `LOGIN_REQUIRED` not classified as an age restriction or a region restriction (returned as 403) and upstream HTTP 403/429 (returned as 502). These are subject to session replacement and cooldown counting, but HTTP 429 alone is not subject to the short-interval retry ([Retry on refusal](#retry-on-refusal)). An unknown playability status (including a missing status) is not a refusal; unless its reason matches the region-restriction wording (which makes it a 404 restriction), it is an ordinary fetch failure returned as 502, and it does not count toward confirming that the video is gone.
- **Restriction**: the collective term for age restrictions and region restrictions. These are not refusals and, as a rule, do not trigger session replacement or the fallback route and are excluded from cooldown counting ([Fetch routes](#fetch-routes)).
- **Adaptive routes**: VISIONOS, IOS, and ANDROID_VR. IOS_PRODUCER is not an adaptive route.
- **Main routes**: VISIONOS and ANDROID_VR. The **fallback route** is IOS, and the **final fallback** is IOS_PRODUCER.
- **Track-complete route**: a route that returns a format set including language tracks: VISIONOS, and IOS when VISIONOS fails or for single-group completion. For complete-set purposes, if VISIONOS responded it takes that role, and an IOS used for completion does not. Even on success, not all language tracks are guaranteed to be present.
- **Leading group**: the group placed at the head of the audio ordering. Audio from the default track comes first, followed by audio with no track information ([Response](api.md#the-two-streams-groups)).
- **Complete set / partial set**: the distinction that determines body-cache retention periods ([Body cache retention](#body-cache-retention)).
- **Fetch-result cache / failure cache / body cache**: the three caches holding per-route fetch results, per-route failures, and shaped response bodies, respectively.
- **Cooldown exemption**: the rule under which the round that started a cooldown window may keep retrying during that window ([Cooldown on refusal](#cooldown-on-refusal)).

## Upstream connections and state

There are two kinds of upstream connection: player fetches and session fetches (the YouTube homepage), both HTTP/1.1 over HTTPS (HTTP/2 is not used). Redirects are not followed. A 3xx on a player fetch is a fetch failure for that route, and a 3xx on a session fetch is a session-fetch failure. A 101 response is also a failure.
When `HTTPS_PROXY` is set, connections to YouTube (player fetches and session fetches) go through a CONNECT tunnel to the proxy.
The combined CONNECT/TLS deadline, and the shorter request-side deadline that can cut it off, are listed in [State and limits](state-and-limits.md).
If the final response to CONNECT is non-2xx, or is 101, that socket is not reused and the connection fails (a 1xx other than 101 is an interim response and does not by itself cause failure). The CONNECT response headers have a cumulative limit including interim responses, and a response with a malformed status line also fails the connection.
Upstream response headers (for both player fetches and session fetches) also have a limit; a response exceeding it is a fetch failure for that route in a player fetch, and a session-fetch failure in a session fetch.
Decoding of the upstream `Content-Encoding` supports a single gzip only. No header and `identity` are read as-is; `br`, `deflate`, `x-gzip`, multi-stage encodings, unknown encodings, and an empty value (including whitespace only) are unsupported (the case of the encoding name and surrounding whitespace do not matter). An unsupported encoding makes a player fetch a fetch failure for that route, and a session fetch a session-fetch failure (because the player fetch is then attempted with a substitute session or with no session, it does not by itself become a route fetch failure). The encoding is checked only for a 200 response; for a non-200 response it is not checked, and handling by status takes priority.
Response body limits are as follows: a player response is capped at the limit both raw and after decoding, with a further limit on the total decoded bytes during fetching (a fetch exceeding the total fails); the homepage is capped at the scan limit both raw and after decoding ([Fetching with a session](#fetching-with-a-session)). See [State and limits](state-and-limits.md) for the numbers.
The bodies of non-200 upstream responses (excluding 101) for player fetches and session fetches are drained in the background for socket reuse. Draining has a limit; a connection exceeding it is discarded and not reused. The fetch's failure is settled without waiting for the drain. The only upstream response header read is `Content-Encoding`; the `Retry-After` of an HTTP 429 is not read either.
Stream URLs themselves are not fetched by the server; they are only validated and returned to the caller.

Player fetches and session fetches share one keep-alive HTTPS agent. There is a limit on the number of sockets; see [State and limits](state-and-limits.md) for the idle-socket retention time and the delay before TCP keep-alive probing starts.

All state is held in memory in a single process. [State and limits](state-and-limits.md) is the source of truth for the main state and its limits and eviction methods (its inventory covers the main state, not every piece of internal state).
There is no DB, file persistence, request log, metrics, or health-check endpoint. For the operational impact, see [State and scaling](deployment.md#state-and-scaling); for logs and monitoring, see [Monitoring](deployment.md#monitoring).

### Upstream requests

Player fetches are `POST` requests to the fixed upstream hostname
`www.youtube.com`, path `/youtubei/v1/player`, with `prettyPrint=false` and
the public Innertube client key held in code (see
[Connecting upstream](security.md#connecting-upstream)). The JSON body
contains the client context from `src/clients.js`, the requested `videoId`,
and the fixed fields `racyCheckOk: true` and `contentCheckOk: true`; this
code does not evaluate the effect of those two flags. Headers carry the
client user agent, client name and version, `Accept-Encoding: gzip`, and,
when a session is present, `X-Goog-Visitor-Id`. No cookies and no PO token
are sent.

Session fetches are `GET /` on the same fixed hostname, with a fixed browser
user agent, `Accept-Language: en-US,en;q=0.9`, and
`Accept-Encoding: gzip`. The visitor identifier is not sent on the homepage
fetch. Stream URLs returned to callers are not fetched by this server.

## Fetch routes

Adaptive streams are fetched by combining several fetch routes (Innertube clients). The locale at fetch time is fixed as described in the [API reference](api.md#request-validation).

`src/clients.js` is the source of truth for the Innertube client definitions (including versions). Each route plays the following role (the format set upstream returns is up to upstream and is not guaranteed by the code).

| Route | Role |
|---|---|
| VISIONOS | Main route. Track-complete route (a route returning a format set including language tracks; even on success not all language tracks are guaranteed to be present, and formats the upstream does not return or that are dropped by validation, deduplication, or DRC exclusion are not included) |
| ANDROID_VR | Main route. Fetched in parallel with VISIONOS and merged. In current upstream responses it is the source of surround audio, and its audio is the default track only; neither property is enforced by code |
| IOS | Fallback route. Takes over VISIONOS's role when VISIONOS fails. Also used for completion when the merged adaptive-route set is missing one of the video/audio groups. Track-complete route (with the same qualification as VISIONOS) |
| IOS_PRODUCER | Final fallback. Used when no adaptive route responds, or when the merged adaptive-route set is still missing one group after IOS, provided the video is not confirmed gone and there is no restriction answer. The narrowest format set in current upstream responses (usually H.264/mp4, up to 1080p, default track only, and not necessarily a subset of the main routes) |

- Normally VISIONOS and ANDROID_VR are fetched in parallel and merged, so that formats present on only one side (such as surround audio) are picked up too; for some videos, neither one alone provides all formats.
- For surround audio or non-default language tracks to be included, the fetch on the route that returns them must succeed, but that alone is not sufficient (formats upstream does not return, or that are dropped by validation, deduplication, or DRC exclusion, are not included).
- The fallback route IOS takes over when the VISIONOS side of the main routes fails. It does not take over when only ANDROID_VR fails. It does not take over when there is an age-restriction or region-restriction answer (for the exception when both main routes return 404, see below).
- When the merged adaptive-route set is missing one of the video/audio groups, an additional fetch is made to complete it. If IOS has not run yet, IOS is tried; if one group is still missing, the final fallback IOS_PRODUCER is tried. Whether IOS ran as a takeover or for completion, this is decided solely from the merged set. No completion is done when the video is confirmed gone or when there is an age-restriction or region-restriction answer. A route excluded as expired at assembly time does not trigger completion ([Excluding expired routes](#excluding-expired-routes)).
- Age restrictions and region restrictions are treated as properties of the video itself. That answer alone never triggers session replacement (foreground or background), takeover by the fallback route IOS, single-group completion, or the final fallback IOS_PRODUCER, and in cooldown counting it is not counted as a refusal and is also removed from the denominator. However, if another route in the same round has a new refusal, background replacement and cooldown counting for that refusal proceed as usual. The sole exception is that, because a region restriction becomes a 404, when both main routes return 404 the fallback route IOS is tried exactly once (see below). If the final fallback itself returns a restriction, that failure record is treated as a restriction ([Failure cache](#failure-cache)).
  - An age restriction is a 403. It applies when the playability status is `AGE_VERIFICATION_REQUIRED` or `CONTENT_CHECK_REQUIRED` (regardless of the reason), and when the reason of a `LOGIN_REQUIRED` (the non-empty string reason and subreason joined with a single space, matched as a case-insensitive substring) contains any of `confirm your age`, `age-restricted`, or `inappropriate`.
  - A region restriction is a 404. It applies when the playability status is other than `OK` and the reason (the non-empty string reason and subreason joined with a single space, matched as a case-insensitive substring) contains any of `in your country`, `in your region`, or `region-restricted`. Age restriction is checked first, and if its conditions are met the answer is treated as an age restriction. A status other than `LOGIN_REQUIRED` (excluding the age-restriction statuses) containing both age and region phrases does not meet the age-restriction conditions, so it becomes a region restriction.
  - Classification uses the full reason text. The full reason also goes into the error message returned to the caller and the message recorded in the failure cache (see [Errors](api.md#errors) for how it is joined).
  - Failure records for age-restriction and region-restriction answers are retained longer than usual ([Failure cache](#failure-cache)). A status other than `LOGIN_REQUIRED` (excluding the age-restriction statuses) containing only an age phrase is not an age restriction; if it also has no region phrase, the usual handling applies (404 if known unplayable, otherwise the usual 502).
- Even when both main routes return 404, the fallback route IOS is tried once before the video is confirmed gone. If IOS also returns 404, the video is confirmed gone and the final fallback IOS_PRODUCER is not called. The long failure cache applies not only when the video is confirmed gone, but whenever both main routes return 404, regardless of IOS's outcome (success, refusal, or restriction) ([Failure cache](#failure-cache)).
- Because the main routes are fetched in parallel, normally the slower main route determines the wait. Queueing or session resolution can also dominate. When the fallback route, the final fallback, or a retry runs, that time is added serially.

## Bot-detection countermeasures

Fetches from datacenter IPs can be refused by "bot detection". The following layered defenses deal with refusals ([Terminology](#terminology)).

### Fetching with a session

A visitor session is just a visitor identifier. The identifier is attached only to the player fetch request header `X-Goog-Visitor-Id`. It is not attached to the homepage fetch, the player request body, or stream URLs. When there is no session, the header itself is not sent. A video refused without a session may be fetchable with one. The identifier is read only from the first occurrence of the literal text `"VISITOR_DATA":"..."` (with no whitespace around the colon) in the YouTube homepage; if that value is unusable, later occurrences are not searched and it counts as a session-fetch failure. Usable means a non-empty identifier consisting only of characters that can be sent as a request header value. An identifier containing control characters, DEL, or characters beyond the Latin-1 range is not sent; it counts as a session-fetch failure, and the player fetch is attempted with a substitute session or with no session. There is no length limit specific to the identifier, but it is effectively bounded by the homepage scan limit. Because only the literal text is read, escape sequences inside the token are not decoded; the value is either cut off at a quote or taken literally.

#### Pool and replacement

- Sessions are chosen from a pool of 2, taking the next slot in rotation for each round that needs session resolution (rounds answered from cache alone do not resolve a session). If the chosen slot is empty and a substitute is returned, the session actually used is the substitute slot's (see below). Within that round's fetches, the same session is shared until a session replacement occurs.
- Once the server is listening, it tries to fetch both slots' sessions in advance (startup warm-up; on failure they remain empty).
- When both slots hold the same identifier, a single homepage fetch replaces both slots, in the foreground and the background alike, if a fetch actually runs. The conditions for a fetch to run differ between foreground and background.
  - The foreground (retry on refusal) has no throttle. A fetch is made if the refused generation is still in the pool and either an in-progress fetch can be joined or there is a slot outside its fetch-failure cooldown. If all slots are in cooldown and there is nothing to join, no fetch is made and there is no retry; if replacement has already happened, no fetch is made, and the retry uses the replacement session if it is still in the history and still in the pool, and otherwise there is no retry.
  - The background (on partial refusal) is subject to throttling ([Background replacement on partial refusal](#background-replacement-on-partial-refusal)). Even while throttled, an in-progress fetch can be joined, and its completion completes the replacement. If there is nothing to join and it is throttled, if replacement has already happened, or if all slots are in cooldown and there is nothing to join, no fetch is made.

#### Expiry and empty slots

- Session expiries are staggered per slot, so the 2 slots expire at different times and the whole pool does not expire at once (for the lengths, see [State and limits](state-and-limits.md)).
  - On expiry, the old session is returned while it is refreshed in the background, and if re-fetching fails, the old session continues to be used.
  - A slot whose fetch failed is not re-fetched during its fetch-failure cooldown ([State and limits](state-and-limits.md)).
- The other slot's session is substituted only when the chosen slot is empty.
  - If a substitute is available, it is returned immediately without waiting for the empty slot's fetch, and the empty slot is filled in the background.
  - A slot that still holds a session, even an expired one, returns the old session while refreshing in the background.
  - Only when both slots are empty does the request wait for a fetch. All empty slots not in fetch-failure cooldown are fetched in parallel, and the first session obtained is used. If all fail, or all slots are in cooldown, the fetch is attempted with no session (no visitor identifier attached). A homepage fetch failure itself does not become a route fetch failure.
- One session fetch has an overall limit and a socket inactivity limit ([State and limits](state-and-limits.md)). When both slots are empty, and during foreground replacement, the request waits up to that long (during background replacement the response does not wait; even when both slots are empty, fetching is parallel, so the wait is at most one fetch's worth).
- A token that completes within the homepage scan limit ([State and limits](state-and-limits.md)) is accepted even if the chunk containing it straddles the limit. A token that straddles the limit itself, or lies beyond it, is not accepted.
- Even if replacement returns the same identifier again, it counts as a successful replacement, as a new generation.
- The history of replacement destinations has a count limit, and entries are discarded oldest first ([State and limits](state-and-limits.md)). For a replaced session not in the history, an unrelated slot's session is not substituted.

### Retry on refusal

Only when no adaptive route responded is the session of a main route that newly refused replaced and the fetch retried. HTTP 429, however, is not retried (`Retry-After` is not read). Replacement sometimes restores fetching. A refusal that is only a failure-cache hit is not retried (the response comes from that record).

- If another request has already replaced the session, the retry uses that replacement session, and an unrelated slot's session is not used. If the replacement destination is not in the history or has disappeared from the pool, there is no retry.
- At most 2 retries, spaced by backoff plus jitter (for the numbers, see [State and limits](state-and-limits.md); the spacing avoids adding pressure on upstream during a refusal).
- The order is: main-route retries first, then the first attempt of the fallback route IOS, then the final fallback. The fallback route and the final fallback are not retried.
- A retry bypasses that route's failure cache. If another round put a fetch result into the cache during the backoff, the retry may succeed from that result without an upstream fetch. On success, the failure record is deleted.
- If one main route responded, there is no retry. If the VISIONOS side failed, the fallback route takes over (it does not take over for an age restriction or region restriction; [Fetch routes](#fetch-routes)); if VISIONOS responded and ANDROID_VR failed, a completion fetch is made if the merged set is missing one group, and if not, the response is returned as is (for the complete/partial distinction, see [Body cache retention](#body-cache-retention)).
- The same replacement also triggers on an HTTP-level 403. HTTP 429 counts as a refusal for cooldown counting and background replacement, but is not retried at a short interval. If one main route returns 403 and the other 429, only the 403 route is retried.
- For how age restrictions and region restrictions are handled, and the exception, see [Fetch routes](#fetch-routes).
- An unknown playability status (including a missing status) is not a refusal but an ordinary fetch failure. It is not subject to retry or session replacement, and in cooldown counting it does not count as a refusal (it is included in the denominator). The trigger conditions for takeover by the fallback route IOS, single-group completion, and the final fallback are the same as for an ordinary failure. The failure is cached ([Failure cache](#failure-cache)). It does not count toward confirming that the video is gone, and the status returned is the equivalent of 502.
- Even if a route fetched without a session gets a refusal that would otherwise be retried, there is no session to replace, so no foreground session replacement occurs and no retry fetch is made (only the first backoff wait is inserted). Background replacement does not run either. If it is HTTP 429 only, not even the backoff wait is inserted.
- Failures other than refusal (a known-unplayable 404, an unknown playability status, a connection error, invalid JSON, a different video, no usable formats, an invalid `expiresInSeconds` or one under 1 second, an unsupported content encoding, a non-200 upstream HTTP status other than 403/429, and so on) are not subject to session-replacement retry. If one main route has a refusal subject to retry and the other has one of these failures, only the refusing route is retried.
- The status returned when all routes fail follows [Decision priority](api.md#decision-priority).

### Cooldown on refusal

The cooldown is a window that stops session-replacement retries while refusals continue (for the length, see [State and limits](state-and-limits.md)). It exists so as not to amplify requests to a refusing IP. A round started inside the window without a cooldown exemption does not retry if the window is still in effect when the retry decision is made. Each route's first attempt (main routes, fallback route, final fallback), session fetches, and background replacement on partial refusal do not stop. Retries already done before the window started are not undone. If the window expired or was cleared before that round's retry decision, it retries even without an exemption.

#### Starting and counting

It starts as soon as the per-route final results include 2 or more new refusals amounting to at least half of the denominator (the start check is made even in a round where every responding route was excluded as expired at assembly time; the clearing check and the recording of a new success are not). The same check can start it not only when all routes failed, but also when only the final fallback succeeded and responded, and when the adaptive routes' success was only a fetch-result cache hit, as long as there is no new adaptive-route success.

- The denominator is all per-route final results (not the number of retries), excluding failure-cache hits and age restrictions and region restrictions. The final fallback IOS_PRODUCER's final result is also included, as are fetch-result cache hits and new failures other than refusal (including unknown playability statuses). Because counting itself is not performed in a round with a new adaptive-route success, a new success enters the denominator only in the cases of a final-fallback success and a success excluded as expired. The numerator is new refusals only (including HTTP 429 and a new refusal of the final fallback). A single refusal does not start it.
- It also starts provisionally as soon as both main routes newly refuse (including when both are HTTP 429). Even if a later route produces a response, the window remains until a new adaptive-route success clears it (a success of only the final fallback does not clear it).
- In the counting for a round that started before a new adaptive-route success, the window is neither started nor extended. A success of only the final fallback does not count as such a success.

#### Exemptions and clearing

- Only the round that started the window when no window was running gets a cooldown exemption, and its retries can continue to the end. When a new window starts, the starter of the old window is not exempt in the new window.
- A round that merely extended the window by meeting the conditions while it was already running is not exempt. The window is extended only if the new end time is later than the current one; a long window is never overwritten by a short one.
- The window is cleared, regardless of exemption, when some round succeeds at a new fetch on an adaptive route (VISIONOS, IOS, ANDROID_VR) and that route is not excluded as expired at assembly time. A success of only the final fallback does not clear it.
  - There is, however, a freshness condition: it is not cleared by a success from cache alone, nor by an adaptive-route success fetched before the window was last started or extended.
  - If there is no new adaptive-route success, the window remains, and a provisionally started window is not cleared merely because that round's final count did not meet the conditions.
- A round without an exemption abandons its retry before starting the retry fetch even if the window started during the retry backoff or during session replacement.
- If the conditions are met again, the window is extended from that point, but that round gets no exemption.

### Background replacement on partial refusal

In a round that was able to respond (including a success of only the final fallback), and in a round that becomes a 502 because every responding route was excluded as expired, a new refusal (including HTTP 429) causes the refused session to be replaced in the background. Background replacement does not run for an unknown playability status. It applies the same way whether the refusal is on a main route, the fallback route, or the final fallback. In a round where all routes fail and the result is an error, background replacement does not run (the foreground retry handles it). This raises the chance that all formats are present on the next request.

It runs only when the refusal is new, the fetch used a session, the replacement target has not already been replaced, and the throttle conditions are met. It does not run for a failure-cache hit, no session, or a restriction, and while throttled it only joins an in-progress fetch (for details of the combinations, see below).

#### Throttling and completion

- Background replacement starts are rate-limited per slot (for the interval, see [State and limits](state-and-limits.md)). A shared replacement, where both slots hold the same identifier, counts for both slots.
- The response does not wait for replacement to complete. Joining an in-progress fetch does not make the response wait either; only the failure-cache deletion after completion waits for it. If an in-progress fetch is joined while throttled, replacement counts as completed when that fetch completes (joining itself does not cause a new homepage fetch).
- If it ends without a fetch actually running (the joined fetch failed, or no fetch ran because of fetch-failure cooldown), the throttle record is rolled back, so the next background replacement can happen that much sooner. If a fetch it started itself failed, the record is not rolled back.
- The failure-cache entry is deleted only if replacement actually completed and the refusing route's failure record is still the one recorded by that round.
  - On the next request that route is re-fetched (while a complete-set body is cached, the response comes from that body and it is not re-fetched; for the discard conditions, see [Complete set](#complete-set)), but which session is used depends on the pool rotation and is not necessarily the replacement session.

#### When it does not run

- Background replacement does not run in the following cases.
  - A refusal due to a failure-cache hit
  - A refusal on a route fetched without a session
  - An age restriction or region restriction ([Fetch routes](#fetch-routes))
  - An unknown playability status
  - When the replacement target has already been replaced (the throttle is not consumed either)
- Even while throttled, if a replacement is in progress, that fetch is joined and its completion is awaited separately from the response, and it is used for failure-cache deletion only if replacement actually happened. If there is no in-progress fetch, then while throttled neither replacement nor failure-cache deletion is performed. The cooldown window does not stop background replacement.

## Failure cache

A failed route fetch is generally cached per video for the usual period in [Caching and state](api.md#caching-and-state) from the time of failure, and during that time the same route is not re-fetched. A failure whose counted size exceeds the entire failure-cache byte budget, however, is not recorded and is re-fetched repeatedly ([Failure cache budget](#failure-cache-budget)). The same applies to restriction answers. Internal errors with no status of their own are not recorded in the failure cache; whether they surface to the caller depends on the decision priority. An unknown playability status and HTTP 429 also use the usual period unless an exception applies. For repeated requests for the same video, there are no upstream fetches to the failed route during the window. A refusal that is only a failure-cache hit triggers neither session-replacement retry nor background replacement.

There are two exceptions where the longer period in [Caching and state](api.md#caching-and-state) applies.

- When both main routes return 404 (including the expiry alignment below). The final fallback IOS_PRODUCER's failure record does not enter the alignment.
- For an age-restriction or region-restriction answer. That answer's failure record is retained for the longer period. The same applies when the final fallback itself returned a restriction. Other routes' failure records in the same round use the usual period, except where the both-main-routes-404 alignment applies.

- The expiry is counted from the time of failure and is not pushed back to the round's end time (except for the both-main-routes-404 alignment).
- Even a partially successful round returning 200 records its failed routes.
- When a route fetch succeeds, that route's failure record is deleted. The same applies when it succeeds via a fetch-result cache hit. A route excluded as expired at assembly time has likewise had its failure record deleted at the point of success, and no new failure record remains.
- The exceptions are as follows.
  - A session-replacement retry for a new refusal bypasses the failure-cache entry it recorded itself and re-fetches (a failure-cache hit alone never starts a retry in the first place).
  - If the failure-cache entry is evicted before expiry under the count or byte budget, the route is re-fetched (for the limits, see [State and limits](state-and-limits.md)).
  - Only if background session replacement on partial refusal actually completed and that route's failure record is still the one recorded by that round is the record deleted, so the route is re-fetched on the next request (however, while a complete-set body is cached, the response comes from that body and it is not re-fetched; for the discard conditions for a complete-set body, see [Complete set](#complete-set)).
  - If it completed while throttled with no replacement in progress, if replacement failed, or if the replacement-target session had already been replaced by another request, the record remains.
- When both main routes return 404, regardless of IOS's outcome, the main routes' failure records use the longer period. If IOS failed by refusal, restriction, or the like, that record also uses the longer period. The final fallback's failure record uses the usual period unless it is a restriction answer. Because the expiry is aligned to the latest expiry among the main routes and IOS, a route that failed earlier may be retained for longer than the longer period from its own time of failure.
  - If one side is a failure-cache hit and the other is a new 404, the hit side's expiry is also aligned to the new side (so they are not re-fetched alternately; the aligned side may be retained for longer than the longer period counted from its own time of failure). If the hit side's record had expired and disappeared during the new fetch, it is recreated with the aligned expiry.
  - Repeated hits alone do not keep extending the expiry (it may extend once, by alignment when the IOS record's expiry is later).

## Concurrency limit

- There is a limit on the number of concurrent player fetches ([State and limits](state-and-limits.md)). The excess queues in an unbounded queue and is not refused.
  - Fetches for the fallback route, the final fallback, and session-replacement retries take priority over the main routes of a new round.
  - However, if priority jobs keep running while a main route is waiting, the waiting main route runs next, so main routes do not starve (for the limit on consecutive priority runs, see [State and limits](state-and-limits.md); priority runs while no main route is waiting do not count toward it).
  - It is not a per-caller rate limit.
  - A job whose joined requests all disconnected while it was waiting in the queue is discarded without being executed.
- Session fetches are not counted separately. Initial session resolution happens inside the fetch round, and a slot is held per job during it (at most 2 slots if both main routes are new fetches).
- The overall deadline per player fetch does not include queueing time or session resolution time (session resolution has a separate limit; for the numbers, see [State and limits](state-and-limits.md)).
- Simultaneous requests for the same video share one fetch round.
  - After a round interrupted by disconnection, no new fetch for the same video is started until cleanup completes and a grace period from the disconnection has elapsed; arriving requests join and wait (for the grace period, see [State and limits](state-and-limits.md)).
  - When the wait ends, handling proceeds as usual; the request may be answered by a cache hit or a new fetch may start (the wait itself never turns into a replay of the failure cache).
  - These post-disconnection wait records have a count limit, and when it is exceeded they are discarded oldest first (discarding affects only requests arriving later; a round already waiting is not released. A request arriving after its record was discarded starts a new fetch with no wait).

## Caches

For where state is held and the impact on scaling, see [State and scaling](deployment.md#state-and-scaling). This section explains how entries are counted against the budgets and how long they are retained. See [State and limits](state-and-limits.md) for the count and budget numbers.

### Counts and byte budgets

The fetch-result cache, failure cache, and body cache are all evicted by LRU, and all have a byte budget separate from the count limit. The budgets are separate per cache and are not shared between them.

#### Fetch-result cache budget

- There is a byte budget separate from the count limit, and entries are evicted oldest first so that the total counted size fits within the budget.
- An entry's counted size is the sum of the lengths of the strings in the retained value (including object keys). Length is the number of UTF-16 code units (`String.length`), not bytes, and the budget figure is counted in the same unit. There is no guarantee that actual retained memory matches the budget. Containers, numbers, booleans, and `null` are not counted, and shared references are counted per occurrence.
- A single entry whose counted size is larger than the entire budget is not retained, and that insertion neither evicts other entries nor deletes an existing entry with the same key. Even when not retained, that fetch result's expiry is used in computing the body-cache expiry.
- Only the fields used for shaping and validation are retained (the title and duration, `expiresInSeconds`, the relevant fields of formats, and the relevant fields of audio tracks). The rest of the upstream response is not retained.

#### Failure cache budget

- There is a byte budget separate from the count limit, and entries are evicted oldest first so that the total counted size fits within the budget.
- An entry's counted size is the sum of the string lengths of the key (route name and video ID), the error message (including the full reason), and the restriction kind. Length is the number of UTF-16 code units, as with the fetch-result cache, and there is no guarantee that actual retained memory matches the budget. The reason is not truncated.
- A single entry whose counted size is larger than the entire budget is not retained, and that insertion neither evicts other entries nor deletes an existing entry with the same key.
- The budget figure in [State and limits](state-and-limits.md), and the choice not to store a single entry larger than the entire budget, are design choices.

#### Body cache budget

- There is a byte budget separate from the count limit, and entries are evicted oldest first so that the total counted size fits within the budget.
- An entry's counted size is the actual byte length of the uncompressed body and the gzipped form. The gzipped form is created when needed and added to the counted size, and eviction may occur at that point. An entry holding both forms is counted for both, so fewer entries can be retained.
- A body whose uncompressed form alone is larger than the entire budget is not retained, and that storage attempt does not evict other unexpired entries (expired entries are cleaned up at storage time and at budget enforcement time, including when the counted size is recalculated as the gzipped form arrives). Even if storage fails (over budget, expired, an old round, generation mismatch), the existing body entry does not disappear. Even if the uncompressed form is within budget, if the sum of the two forms exceeds the budget, recalculating the counted size may evict the oldest entry (including itself).

Memory for state outside the cache budgets, such as upstream responses being fetched, working data for shaping and compression, and queued requests, is not included in the above budgets ([State and limits](state-and-limits.md)).

### Body cache retention

What the body cache holds, and for how long, depends on set completeness. For the table of how expiries are decided, see [How cache expiries are decided](state-and-limits.md#how-cache-expiries-are-decided).

#### Complete set

A complete set is one where each of the track-complete route (VISIONOS, or IOS on its failure or for single-group completion) and ANDROID_VR responded with both the video and audio groups (including sets assembled from the fetch-result cache).
A case where one side has both video and audio groups and the other side is a 404 is also treated as a complete set, but when the ANDROID_VR side is complete, only when both VISIONOS and IOS are 404. When IOS is complete and ANDROID_VR is 404, it is a complete set even if VISIONOS failed by refusal or the like. When VISIONOS is 404 but IOS responded without both groups, or IOS failed with something other than 404, it is a partial set. A response from only the final fallback is a partial set even if it has both groups.

- Retention does not exceed the earliest of the remaining fetch-result cache periods (capped by the remaining URL validity period) of all surviving routes (including the final fallback). When a failed route is also present, the earliest expiry among the failure records, including the final fallback's, is also an upper bound. A complete set accompanied by a failed route (one side is 404, or a failure by refusal or the like alongside a complete takeover route) is retained, like a partial set, only for that failure record's remaining period. A complete set accompanied by a failure with no failure record is not body-cached.
  - Even if the source was not retained due to the byte budget or LRU eviction, the expiry calculation uses the same upper bounds, and the body alone may remain until that expiry.
- While a complete-set body is cached, even if a failure record is deleted on completion of background replacement, the body is not discarded, and the next request is answered from cache rather than re-fetched. A complete-set body is discarded only on expiry, eviction by LRU or byte budget, or replacement by a newer body. The refusing route is not re-fetched until the body is gone by one of those means.

#### Partial set

A partial set is also body-cached, but only for a short period.

- It is retained for the failure cache's remaining period at assembly time (see [Caching and state](api.md#caching-and-state) for the period lengths).
  - Even if the failure record is evicted first, the body remains until that expiry.
  - A partial set with no failed route is likewise kept for the failure cache's usual period.
  - In all cases it does not exceed the remaining fetch-result cache period.
- When that video's failure-cache entry is deleted on completion of background session replacement, the retained partial-set body is discarded at the next hit and the video is re-fetched (until then the body entry keeps occupying the budget; deletion on expiry or on discarding of the generation record is likewise lazy) (a stored body is not discarded by a deletion for another video; however, before storage, if there was no generation record, the body may fail to be stored even because of a deletion for another video).
  - When the body expires, or the generation record used for the discard check is itself discarded under the count limit, the partial-set body is also discarded.
- The following partial sets are not body-cached.
  - Those whose failed routes include one not recorded in the failure cache (the same applies when recorded and unrecorded failures are mixed). There is no record in cases such as expiry exclusion, LRU eviction or a background deletion completing before assembly, expiry cleanup, and so on.
  - Those including a route excluded because its URL validity period had elapsed by the time the response was assembled
- The following bodies are not stored, whether complete or partial.
  - Those whose computed expiry has already passed at storage time
  - Those whose uncompressed form is larger than the entire body-cache byte budget
  - When the already-stored body is from a newer round (it is not replaced by an old round's body)
  - For a partial set, when the generation record at storage time does not match the one at assembly time (such as when a background deletion has completed)

#### Excluding expired routes

A route excluded because its URL validity period had elapsed by the time the response was assembled does not enter the failure cache and leaves no record, so it is re-fetched as usual on the next request. In that round, the trigger conditions for takeover by a fallback route (IOS / IOS_PRODUCER), single-group completion, and the final fallback are evaluated as if the excluded route had responded, and they never trigger because of the exclusion. A partial set including an exclusion is not body-cached.
If every responding route is excluded and the remaining routes also could not respond, the result is a 502. Even if another route returned 403 (a refusal or an age restriction), this 502 takes priority. If there is a new refusal, the cooldown start check and background replacement are performed, but the clearing check and the recording of a new success are not (a provisionally started window remains unless extended by the start check).

## Module layout

The table covers the server code only (`server.js` and everything under `src/`). Development and CI scripts are not part of it; see [Development](development.md#scripts).

| File | Role |
|---|---|
| `server.js` | Wiring, HTTP server startup, warm-up, graceful shutdown, 405 response to CONNECT, tracking of sockets and response count |
| `src/app.js` | Routing, input validation, JSON responses, gzip, body cache, disconnection detection |
| `src/service.js` | Route selection, parallel fetching, joining, retries, cooldown, failure cache, complete/partial classification, body expiry and generation records, post-disconnection wait, triggering background replacement |
| `src/streams.js` | Merging adaptive formats, deduplication, DRC exclusion, sorting, URL/MIME validation, reading numbers, payload assembly, trimming the retained copy |
| `src/player.js` | Innertube player requests, response limits ([Upstream connections and state](#upstream-connections-and-state)) |
| `src/session.js` | The visitor session pool, homepage fetching and token scanning/validation, background replacement throttling and history |
| `src/agent.js` | Shared keep-alive HTTPS agent, HTTP CONNECT proxy tunnel, validation of `HTTPS_PROXY` |
| `src/limit.js` | Concurrency limit and priority lane for upstream fetch jobs |
| `src/cache.js` | Generic TTL/LRU/byte-budget cache (used for the fetch-result cache; the failure and body caches are not here) |
| `src/config.js` | Environment variables and configuration constants (the server code reads environment variables only here) |
| `src/clients.js` | Innertube client definitions |
| `src/decode.js` | Content-Encoding decoding of upstream responses (decodes a single gzip only, passes through no header and `identity`, anything else unsupported; byte limits both raw and after decoding) |
| `src/drain.js` | Background draining of non-200 upstream responses (keep-alive socket reuse) |
| `src/errors.js` | Errors with HTTP status, and detecting disconnection aborts |
| `src/hostname.js` | Format validation of parsed URL hostnames |
| `src/numeric.js` | Format validation of numeric text in environment variables |
