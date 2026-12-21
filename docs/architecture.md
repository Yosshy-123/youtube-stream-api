# Architecture

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/architecture.md)

This document covers how fetching works, the countermeasures against bot detection, and the details of the caches. For the contract visible to callers, see the [API reference](api.md); for the numbers for internal state, limits, and expiries, see [State and limits](state-and-limits.md).

A request is processed in this order:

1. Validation of the path, the method, and `id`, in that order ([Decision priority](api.md#decision-priority)). A request that fails validation is answered with that error and reaches none of the steps below.
2. Body-cache lookup. A body-cache hit normally bypasses the round and session resolution. The exception is a hit that accepts gzip and waits for the gzipped form of a body stored only uncompressed: if that body's deadline passes, or a newer body replaces it, during the wait, the request falls through to a round instead of being answered from the superseded body. Eviction alone does not divert it.
3. Joining any in-progress round for the same video.
4. Parallel fetching on the main routes; on refusal, a retry, takeover by the fallback route, single-group completion, and the final fallback.
5. Exclusion of expired routes, then merging and shaping of formats.
6. Starting gzip compression when it is accepted and the body is eligible, and storing the uncompressed body in the body cache when it is eligible to be stored. A stored body adopts the gzipped form if it is produced while that entry is still stored and unexpired, unless the counted size of the plain and gzipped forms together exceeds the whole body-cache budget; in that case, later gzip-accepted hits are served the uncompressed body without recompressing it.

The merge priority is VISIONOS, IOS, ANDROID_VR, IOS_PRODUCER ([Terminology](#terminology) is the source of truth for this route priority order); the title and duration take the first valid value in that order, and `expiresInSeconds` takes the smallest value among the routes that were valid.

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

- **Round**: one coalesced handling of a video, shared by simultaneous requests for that video; it may fetch, replay cache or failure-cache answers, or both.
- **Refusal**: an upstream answer refusing the fetch. Specifically, a `LOGIN_REQUIRED` not classified as an age restriction or a region restriction (returned as 403) and upstream HTTP 403/429 (returned as 502). These are subject to session replacement and cooldown counting, but HTTP 429 alone is not subject to the short-interval retry ([Retry on refusal](#retry-on-refusal)). An unknown playability status (including a missing status) is not a refusal; unless its reason matches restriction wording (age wording makes it a 403 restriction, region wording a 404 restriction), it is an ordinary fetch failure returned as 502, and it does not count toward confirming that the video is gone.
- **Restriction**: the collective term for age restrictions and region restrictions. These are not refusals and, as a rule, do not trigger session replacement or the fallback route and are excluded from cooldown counting ([Fetch routes](#fetch-routes)).
- **Adaptive routes**: VISIONOS, IOS, and ANDROID_VR. IOS_PRODUCER is not an adaptive route.
- **Main routes**: VISIONOS and ANDROID_VR. The **fallback route** is IOS, and the **final fallback** is IOS_PRODUCER.
- **Route priority order**: VISIONOS, IOS, ANDROID_VR, IOS_PRODUCER. This document is the source of truth for the order; other documents link here or restate it where the caller-facing contract needs it.
- **Track-complete route**: a route that returns a format set including language tracks: VISIONOS, and IOS when VISIONOS fails or for single-group completion. Even on success, not all language tracks are guaranteed to be present.
- **Track source**: for complete-set purposes, whichever of VISIONOS and IOS, among the routes tried in that round, is still valid at assembly time with both groups. A VISIONOS valid with only one group does not block a whole IOS from taking that role.
- **Leading group**: the group placed at the head of the audio ordering. Entries marked `isDefault: true` come first, followed by audio with no track information, so when there is no `isDefault: true` entry the best audio with no track information heads the list, and when the leading group is empty the best non-default-track entry does ([Response](api.md#the-two-streams-groups)).
- **Partial result**: a 200 response returned despite a tried route failing or being excluded as expired, so formats or tracks only that route would have returned may be missing. It is not the same distinction as a partial set.
- **Complete set / partial set**: the distinction that determines body-cache retention periods ([Body cache retention](#body-cache-retention)).
- **Confirmed gone**: both main routes and IOS all returned 404. The final fallback is not tried, and apart from a region restriction, the video itself gets a 404 in this case and when every failed route returned 404 when a success excluded as expired is also present; a mix of failures with no usable response is a 502, apart from an internal error with no known status other than 404 also present, which is returned as a 500, and a `LOGIN_REQUIRED` refusal mixed in, which makes it a 403, unless a restriction answer is also present, which takes priority over both exceptions ([Decision priority](api.md#decision-priority)).
- **Foreground / background**: foreground work happens before the response and the request waits for it (initial session resolution when it waits, the retry on refusal and its session replacement); background work does not hold the response (background replacement, expiry or empty-slot session refresh).
- **Fetch-result cache / failure cache / body cache**: the three caches holding per-route fetch results, per-route failures, and shaped response bodies, respectively.
- **Responded / usable response**: a route responded if it returned a successful response, even if that response is then excluded as expired at assembly time. A usable response is a successful response still valid at assembly time, after that exclusion.
- **Route**: one of the four client identities used for a player fetch: VISIONOS, IOS, ANDROID_VR, and IOS_PRODUCER.
- **Assembly time**: the moment a round's per-route results are assembled into the response; expiry exclusion is judged at that moment, and body-cache deadlines are computed from the moment just after it.
- **Fetch time**: the time that fetch's session resolution returned inside its limiter job; for an already-resolved shared session, that is when the job reaches resolution, not when the session was first resolved.
- **Failure moment**: the time a fetch attempt completed with that failure.
- **New refusal**: a refusal reached in that round, not one replayed from the failure cache.
- **Generation**: the identity of an installed session. A replacement that returns the same visitor identifier is still a new generation.
- **New adaptive-route success**: a success from a new fetch on an adaptive route (VISIONOS, IOS, or ANDROID_VR), not a fetch-result cache hit, not a success of only IOS_PRODUCER, and not expired when judged (at assembly time, or at the round-end judgment for a round ending in disconnect or internal error). Clearing and recording it have the further conditions in [Cooldown on refusal](#cooldown-on-refusal).
- **Refusal-dominated**: a round whose per-route final results include two or more new refusals.
- **Standing / surviving**: a standing entry or record is the one currently held for that key or route, whether or not it has expired but not yet been swept; a surviving route is one still valid at assembly time, after expired routes are excluded.
- **Landing**: a session replacement landing means a new generation has been installed in a slot, even if its visitor identifier is the same as before.
- **Cooldown exemption**: the rule under which the round that started a cooldown window may keep retrying during that window ([Cooldown on refusal](#cooldown-on-refusal)).

## Upstream connections and state

There are two kinds of upstream connection: player fetches and session fetches (the YouTube homepage), both HTTP/1.1 over HTTPS. Redirects are not followed. A 3xx on a player fetch is a fetch failure for that route, and a 3xx on a session fetch is a session-fetch failure. A 101 response is also a failure.
When `HTTPS_PROXY` is set, connections to YouTube (player fetches and session fetches) go through a CONNECT tunnel to the proxy.
The combined CONNECT/TLS deadline, and the shorter request-side deadline that can cut it off, are listed in [State and limits](state-and-limits.md).
If the final response to CONNECT is non-2xx, or is 101, that socket is not reused and the connection fails (a 1xx other than 101 is an interim response and does not by itself cause failure). The CONNECT response headers have a cumulative limit including interim responses, and a response with a malformed status line also fails the connection.
Upstream response headers (for both player fetches and session fetches) also have a limit; a response exceeding it is a fetch failure for that route in a player fetch, and a session-fetch failure in a session fetch.
Decoding of the upstream `Content-Encoding` supports a single gzip only. No header, an empty value (including Unicode whitespace only), and `identity` are read as-is; `br`, `deflate`, `x-gzip`, multi-stage encodings, and unknown encodings are unsupported (the case of the encoding name and surrounding Unicode whitespace do not matter). An unsupported encoding makes a player fetch a fetch failure for that route, and a session fetch a session-fetch failure (because the player fetch then proceeds with whatever session resolution returns — the chosen slot's session, a substitute session, an existing session returned past its expiry while a refresh is attempted, and kept in use if that refresh fails, or no session — it does not by itself become a route fetch failure). The encoding is checked only for a 200 response; for a non-200 response it is not checked, and handling by status takes priority.
Response body limits are as follows: a player response is capped at the limit both raw and after decoding, with a further limit on the total decoded bytes during fetching (a fetch exceeding the total fails); the homepage is capped at the scan limit both raw and after decoding ([Fetching with a session](#fetching-with-a-session)). See [State and limits](state-and-limits.md) for the numbers.
The bodies of non-200 upstream responses (excluding 101) for player fetches and session fetches are drained in the background for socket reuse. Draining has a limit; a connection exceeding it is discarded and not reused. The fetch's failure is settled without waiting for the drain. The only upstream response header read is `Content-Encoding`.
Stream URLs themselves are not fetched by the server; they are only validated and returned to the caller.

Player fetches and session fetches share one keep-alive HTTPS agent. There is a limit on the number of sockets; see [State and limits](state-and-limits.md) for the idle-socket retention time and the delay before TCP keep-alive probing starts.

All state is held in memory in a single process. [State and limits](state-and-limits.md) is the source of truth for the main state and its limits and eviction methods.
For the operational impact, see [State and scaling](deployment.md#state-and-scaling); for logs and monitoring, see [Monitoring](deployment.md#monitoring).

### Upstream requests

Player fetches are `POST` requests to the fixed upstream hostname
`www.youtube.com`, path `/youtubei/v1/player`, with `prettyPrint=false` and
the public Innertube client key held in code (see
[Connecting upstream](security-notes.md#connecting-upstream)). The JSON body
contains the client context from `src/clients.js`, the requested `videoId`,
and the fixed fields `racyCheckOk: true` and `contentCheckOk: true`. The headers this code sets carry `Content-Type: application/json`, `Content-Length`, the
client user agent, the numeric client ID in `X-Youtube-Client-Name`, the
client version in `X-Youtube-Client-Version`, `Accept-Encoding: gzip`, and,
when a session is present, `X-Goog-Visitor-Id`.

Session fetches are `GET /` on the same fixed hostname, with headers this code sets: a fixed browser
user agent, `Accept-Language: en-US,en;q=0.9`, and
`Accept-Encoding: gzip`. The visitor identifier is not sent on the homepage
fetch. Stream URLs returned to callers are not fetched by this server.

## Fetch routes

Adaptive streams are fetched by combining several fetch routes (Innertube clients). The locale at fetch time is fixed as described in the [API reference](api.md#request-validation).

`src/clients.js` is the source of truth for the Innertube client definitions (including versions). Each route plays the following role (the format set upstream returns is up to upstream and is not guaranteed by the code).

| Route | Role |
|---|---|
| VISIONOS | Main route. Track-complete route (a route returning a format set including language tracks; even on success not all language tracks are guaranteed to be present, and formats the upstream does not return, or that are dropped by validation, deduplication, or DRC exclusion, or that are present only on a route excluded as expired at assembly time, are not included) |
| ANDROID_VR | Main route. Fetched in parallel with VISIONOS and merged. In current upstream responses it is the source of surround audio, and its audio is the default track only; neither property is enforced by code |
| IOS | Fallback route. Takes over VISIONOS's role when VISIONOS fails. Also used for completion when the merged adaptive-route set is missing one of the video/audio groups. Track-complete route (with the same qualification as VISIONOS) |
| IOS_PRODUCER | Final fallback. Used when no adaptive route responds, or when the merged adaptive-route set is still missing one group after IOS, provided the video is not confirmed gone and there is no restriction answer. The narrowest format set in current upstream responses (usually H.264/mp4, up to 1080p, default track only, and not necessarily a subset of the main routes) |

- Normally VISIONOS and ANDROID_VR are fetched in parallel and merged, so that formats present on only one side (such as surround audio) are picked up too; for some videos, neither one alone provides all formats.
- For surround audio or non-default language tracks to be included, a fetch on a route that returns them must succeed, but that alone is not sufficient (formats upstream does not return, or that are dropped by validation, deduplication, or DRC exclusion, or that are present only on a route excluded as expired at assembly time, are not included).
- The fallback route IOS takes over when the VISIONOS side of the main routes fails. It does not take over when only ANDROID_VR fails. It does not take over when there is an age-restriction or region-restriction answer (for the exception when both main routes return 404, see below).
- When the merged adaptive-route set is missing one of the video/audio groups, a completion fetch is made. If IOS has not run yet, IOS is tried; if one group is still missing, the final fallback IOS_PRODUCER is tried. Whether IOS ran as a takeover or for completion, this is decided solely from the merged set. No completion is done when the video is confirmed gone or when there is an age-restriction or region-restriction answer. A route excluded as expired at assembly time does not trigger completion ([Excluding expired routes](#excluding-expired-routes)).
- Age restrictions and region restrictions are treated as properties of the video itself. That answer alone never triggers session replacement (foreground or background), takeover by the fallback route IOS, single-group completion, or the final fallback IOS_PRODUCER, and in cooldown counting it is not counted as a refusal. However, if the other main route in the same round has a new refusal, the restriction also suppresses the foreground session-replacement retry of that sibling refusal and IOS takeover for it; background replacement is still attempted for that sibling refusal ([Background replacement](#background-replacement)), and the single refusal does not start the cooldown. The sole exception is that, because a region restriction becomes a 404, when both main routes return 404 the fallback route IOS is tried exactly once (see below). If the final fallback itself returns a restriction, that failure record is treated as a restriction ([Failure cache](#failure-cache)).
  - Restriction wording has one activation rule for both kinds: on any playability status other than `OK`, each part of the reason text is matched case-insensitively as a substring, and age is judged first. An age restriction is a 403: it applies when the status is `AGE_VERIFICATION_REQUIRED` or `CONTENT_CHECK_REQUIRED` (regardless of the reason), or when either part contains any of `confirm your age`, `age-restricted`, or `inappropriate`. A region restriction is a 404: it applies when either part contains any of `in your country`, `in your region`, or `region-restricted` and the answer is not an age restriction.
  - Classification is per part: `reason` and `subreason` are judged separately, so a phrase split across the boundary between them does not match. The two parts are joined — with empty, Unicode-whitespace-only, and non-string parts dropped — only for the message: that joined text goes into the error message returned to the caller and the message recorded in the failure cache.
  - Failure records for age-restriction and region-restriction answers are retained longer than usual ([Failure cache](#failure-cache)).
- Even when both main routes return 404, the fallback route IOS is tried once before the video is confirmed gone. If IOS also returns 404, the video is confirmed gone and the final fallback IOS_PRODUCER is not called. The long failure window applies not only when the video is confirmed gone, but whenever both main routes return 404 — and then only to adaptive routes that returned 404, so an IOS success, refusal, or restriction does not join it on that ground ([Failure cache](#failure-cache)).
- Because the main routes are fetched in parallel, normally the slower main route determines the wait. Queueing or session resolution can also dominate. When the fallback route, the final fallback, or a retry runs, that time is added serially.

## Bot-detection countermeasures

The following layered measures deal with refusals ([Terminology](#terminology)).

### Fetching with a session

A visitor session is just a visitor identifier. The identifier is attached only to the player fetch request header `X-Goog-Visitor-Id`. It is not attached to the homepage fetch, the player request body, or stream URLs. When there is no session, the header itself is not sent. A fetch that is refused without a session may succeed with one. The identifier is read only from the first occurrence of the literal text `"VISITOR_DATA":"..."` (with no whitespace around the colon) in the YouTube homepage; if that value is unusable, later occurrences are not searched and it counts as a session-fetch failure. Usable means a non-empty identifier with no backslash and no character that cannot be sent in a request header value. Tab, ASCII spaces including leading and trailing ones, printable ASCII, and U+0080–U+00FF are accepted as read; a backslash, a C0 control character other than tab, DEL, or a character above U+00FF makes the identifier unusable. An unusable identifier is not sent; it counts as a session-fetch failure, and the player fetch proceeds with whatever session resolution returns: the chosen slot's session, a substitute session, an existing session returned past its expiry while a refresh is attempted, and kept in use if that refresh fails, or no session. There is no length limit specific to the identifier, but it is effectively bounded by the homepage scan limit. Because only the literal text is read, escape sequences inside the token are not decoded; the value is either cut off at a quote or taken literally. A U+0080–U+00FF character split across homepage chunks decodes to a replacement character and makes the identifier unusable.

#### Pool and replacement

- Sessions are chosen from a pool, taking the next slot in rotation for each round that needs session resolution (rounds answered from cache alone do not resolve a session). If the chosen slot is empty and a substitute is returned, the session actually used is the substitute slot's (see below). Within that round's fetches, the same session is shared until a foreground session replacement is adopted for the retry, after which the replacement session is shared by the later fetches in that round; a resolution that returned no session is likewise shared, so later fetches in that round also proceed without a session. A pool replacement by another round, including background replacement, does not change a session this round has already resolved.
- Once the server is listening, it tries to fetch both slots' sessions in advance (startup warm-up; on failure they remain empty).
- When both slots hold the same identifier, a single homepage fetch replaces each of those slots that still holds the same generation it held when the replacement began, in the foreground and the background alike, if a fetch actually runs. A slot with a fetch of its own already in progress is not exempt: whichever fetch lands first wins for that slot, and the later fetch's result is discarded for it, so the outcome depends on landing order. A slot that has moved on to a different generation in the meantime keeps what it holds, even if the identifier is the same. The conditions for a fetch to run differ between foreground and background.
  - The foreground (retry on refusal) has no throttle. A fetch is made if the refused generation is still in the pool and either an in-progress fetch can be joined or there is a matching slot (one holding the same identifier) outside its fetch-failure cooldown. If all matching slots are in cooldown and there is nothing to join, no fetch is made and there is no retry; if replacement has already happened, no fetch is made, and the retry uses the replacement session if it is still in the history and still in the pool, and otherwise there is no retry.
  - Background replacement is subject to throttling ([Background replacement](#background-replacement)). Even while throttled, an in-progress fetch can be joined, and its completion completes the replacement only if it lands a different generation. If there is nothing to join and it is throttled, if replacement has already happened, or if all matching slots are in cooldown and there is nothing to join, no fetch is made.

#### Expiry and empty slots

- Session expiries are staggered per slot, so the slots expire at different times and the whole pool does not expire at once (for the pool size and the lengths, see [State and limits](state-and-limits.md)).
  - On expiry, the old session is returned while it is refreshed in the background, unless that slot is in fetch-failure cooldown, in which case no re-fetch is made; if re-fetching fails, the old session continues to be used.
  - A slot whose own fetch failed does not start its own re-fetch during its fetch-failure cooldown, but a shared replacement started from another slot holding the same visitor ID can still replace it during that cooldown ([State and limits](state-and-limits.md)).
- The other slot's session is substituted only when the chosen slot is empty. A substituted session is returned even if it has expired, and that does not start a background refresh of the substitute's slot; it is refreshed when that slot is next chosen.
  - If the other slot holds a session, that substitute is returned immediately without waiting for the empty slot's fetch, and the empty slot is filled in the background unless it is in fetch-failure cooldown.
  - A slot that still holds a session, even an expired one, returns the old session while refreshing in the background, unless that slot is in fetch-failure cooldown.
  - Only when no slot holds a session does the request wait for a fetch. Every empty slot not in fetch-failure cooldown is fetched in parallel, and the first session obtained is used; the other fills still install what they obtain. Fetching proceeds with no session (no visitor identifier attached) only in that state: when every empty slot is in fetch-failure cooldown, so nothing can be fetched and the request does not wait, or when every fetch that ran failed and no slot has gained a session in the meantime. A homepage fetch failure itself does not become a route fetch failure, and a failure while refreshing a slot that still holds a session, or while filling an empty slot whose substitute was already returned, does not make the fetch session-less.
- One session fetch has an overall limit and a socket inactivity limit ([State and limits](state-and-limits.md)). When no slot holds a session, and during foreground replacement, the request waits up to that long (during background replacement the response does not wait; even when no slot holds a session, fetching is parallel, so the wait is at most one fetch's worth).
- A token that completes within the homepage scan limit, which caps both the raw and the decoded bytes ([State and limits](state-and-limits.md)), is accepted even if the chunk containing it straddles the limit. A token that straddles the limit itself, or lies beyond it, is not accepted.
- Even if replacement returns the same identifier again, it counts as a successful replacement, as a new generation.
- The history of replacement destinations has a count limit, and entries are discarded oldest first by insertion and lookup order (a lookup refreshes an entry's position; re-pointing an entry at a newer session does not) ([State and limits](state-and-limits.md)). For a replaced session not in the history, an unrelated slot's session is not substituted.

### Retry on refusal

Only when no adaptive route responded is the session of a main route that newly refused replaced and the fetch retried. HTTP 429, however, is not retried. A refusal that is only a failure-cache hit is not retried (the response comes from that record).

- If another request has already replaced the session, the retry uses that replacement session, and an unrelated slot's session is not used. If the replacement destination is not in the history or has disappeared from the pool, there is no retry.
- Retries are spaced by backoff (for the numbers, see [State and limits](state-and-limits.md); the spacing avoids adding pressure on upstream during a refusal).
- The order is: main-route retries first, then the first attempt of the fallback route IOS, then the final fallback. The fallback route and the final fallback are not retried.
- A retry bypasses that route's failure cache but checks the fetch-result cache first. If another round put a fetch result into the cache during the backoff, the retry succeeds from that result without an upstream fetch. On success, the failure record is deleted if it is from before or at the same moment as that success's fetch time; a cache-hit success fetched before the first attempt's failure can leave that newer failure record standing.
- If one main route responded, there is no retry. If the VISIONOS side failed, the fallback route takes over (it does not take over for an age restriction or region restriction; [Fetch routes](#fetch-routes)); if VISIONOS responded and ANDROID_VR failed, a completion fetch is made if the merged set is missing one group, and if not, the response is returned as is (for the complete/partial distinction, see [Body cache retention](#body-cache-retention)).
- The same replacement also triggers on an HTTP-level 403. HTTP 429 counts as a refusal for cooldown counting and background replacement, but is not retried at a short interval. If one main route returns 403 and the other 429, only the 403 route is retried.
- If one main route returns a restriction and the other a new refusal, there is no foreground session-replacement retry of the sibling refusal and no IOS takeover; background replacement is still attempted for that sibling refusal ([Background replacement](#background-replacement)), and the single refusal does not start the cooldown. For how age restrictions and region restrictions are handled, and the exception, see [Fetch routes](#fetch-routes).
- An unknown playability status (including a missing status) is not a refusal but an ordinary fetch failure. It is not subject to retry or session replacement, and in cooldown counting it does not count as a refusal. The trigger conditions for takeover by the fallback route IOS, single-group completion, and the final fallback are the same as for an ordinary failure. The failure is cached ([Failure cache](#failure-cache)). It does not count toward confirming that the video is gone, and the status returned is the equivalent of 502.
- Even if a route fetched without a session gets a refusal that would otherwise be retried, there is no session to replace, so no foreground session replacement occurs, no retry fetch is made, and no backoff wait is inserted either. Background replacement does not run either.
- Failures other than refusal (a known-unplayable 404, an unknown playability status, a connection error, invalid JSON, a different video, no usable formats, an invalid or non-positive `expiresInSeconds` on a route that is not for a different video, whose playability status is `OK`, and that has at least one usable format (on any other route the earlier classification decides and the value is not judged), an unsupported content encoding, a non-200 upstream HTTP status other than 403/429, and so on) are not subject to session-replacement retry. If one main route has a refusal subject to retry and the other has one of these failures, only the refusing route is retried.
- The status returned when no route that was tried produced a usable response follows [Decision priority](api.md#decision-priority).

### Cooldown on refusal

The cooldown is a window that stops session-replacement retries while refusals continue (for the length, see [State and limits](state-and-limits.md)). A round started inside the window without a cooldown exemption does not retry if the window is still in effect when the retry decision is made. Each route's first attempt (main routes, fallback route, final fallback), initial session resolution, and background replacement do not stop; the session fetch for a foreground replacement is not started while the window is in effect at the retry decision. Retries already done before the window started are not undone. If the window expired or was cleared before that round's retry decision, it retries even without an exemption.

#### Starting and counting

It starts at the round's cooldown judgment when the per-route final results include 2 or more new refusals, except that both main routes newly refusing arms it provisionally earlier as described below (the start check is made even in a round where every responding route was excluded as expired at assembly time; in such a round no new adaptive-route success is left to clear it or record, because the excluded successes are expired). The same check can start it not only when no route that was tried produced a usable response, but also when only the final fallback succeeded and responded, when the adaptive routes' success was only a fetch-result cache hit, and when a new adaptive-route success — IOS succeeding while both main routes refuse, say — still leaves the round dominated by new refusals.

- The count is new refusals among the round's per-route final results (not the number of retries), including HTTP 429 and a new refusal of the final fallback. Failure-cache hits and restriction answers are never new refusals, so a cached success cannot dilute the count. A disconnect during a retry fetch, however, makes that route's final result a disconnection rather than the refusal it first returned, so the count can fall below the starting threshold and a provisionally started window is then cleared at the round's end; background replacement likewise keys on the final result, so that route's first refusal does not trigger it. A disconnect during the retry backoff or the foreground session replacement leaves the first refusals as the final results, so they still count and still trigger background replacement. A single refusal does not start it.
- It also starts provisionally as soon as both main routes newly refuse (including when both are HTTP 429), unless the round started before the last recorded new adaptive-route success, that record has changed since the round started, or a window is already running. If that round's final results are not refusal-dominated — a retry turned a refusal into a restriction or another failure — a window that round itself provisionally started is cleared at the round's end; a window already running from another round is not cleared this way; a new adaptive-route success in a round still dominated by new refusals does not clear it, and neither does a success of only the final fallback.
- In the counting for a round that started before another round recorded a new adaptive-route success, the window is not started. That success is recorded at the recording round's cooldown judgment, not at fetch time, and a refusal-dominated round does not record its own success. A success of only the final fallback does not count as such a success.

#### Exemptions and clearing

- Only the round that started the window when no window was running gets a cooldown exemption, and its retries can continue to the end. When a new window starts, the starter of the old window is not exempt in the new window.
- A window is fixed once started and is never extended. Meeting the conditions again while it is running changes nothing and grants no exemption, so steady refusal traffic cannot postpone session replacement past the window's end.
- The window is cleared, regardless of exemption, when some round succeeds at a new fetch on an adaptive route (VISIONOS, IOS, ANDROID_VR) and that success is not expired — including a round that then ends in disconnection or an internal error, not only one that returns a response. A success of only the final fallback does not clear it, and neither does a new adaptive-route success in a round dominated by new refusals — two or more new refusals, as in the starting tally above. Such a round arms or keeps the window instead, and does not record a new success for the starting check.
  - There is, however, a freshness condition: it is not cleared by a success from cache alone, nor by an adaptive-route success fetched before the window started. Such a success is still recorded as the last new adaptive-route success at its round's cooldown judgment, unless that round is refusal-dominated, so rounds that started before that record do not start or provisionally start a window.
  - If there is no new adaptive-route success, the window remains, except that a provisionally started window is cleared when its own round's final count did not meet the conditions, as above.
- A round without an exemption abandons its retry at the retry decision, before the retry job is queued, even if the window started during the retry backoff or during session replacement. Once the retry job is queued, it runs even if a window starts while it waits for a concurrency slot.

### Background replacement

Whenever a route's final result in a round is a new refusal (including HTTP 429) — a refusal a foreground retry then replaced with a success is not one — replacement of the refused session is attempted in the background, however the round ends: a response (including a success of only the final fallback), an error with no usable response from any route that was tried, a 502 because every responding route was excluded as expired, disconnection, or an internal error. It applies the same way whether the refusal is on a main route, the fallback route, or the final fallback. A restriction answer itself and an unknown playability status do not trigger it, but a new refusal alongside a restriction answer still does.

It runs only when the refusal is new, the fetch used a session, the replacement target has not already been replaced, and the throttle conditions are met. It does not run for a failure-cache hit, no session, or a restriction, and while throttled it only joins an in-progress fetch (for details of the combinations, see below).

#### Throttling and completion

- Background replacement starts are rate-limited per slot (for the interval, see [State and limits](state-and-limits.md)). A shared replacement, where both slots hold the same identifier, counts for both slots.
- The starter is the slot a background replacement attempt starts from. If a matching slot (one holding the same identifier) has a fetch in progress, the attempt joins that fetch. Otherwise the starter is a matching slot whose throttle interval has elapsed and that is outside its fetch-failure cooldown, so one such slot is enough to start even if the other matching slot is still throttled, and the shared replacement then stamps and replaces both matching slots. If every throttle-eligible matching slot is in fetch-failure cooldown, the first of them is the starter, nothing is fetched, and the throttle stamps are rolled back as below. If there is nothing to join and no throttle-eligible matching slot, no fetch is made.
- The response does not wait for replacement to complete. Joining an in-progress fetch does not make the response wait either; only the failure-cache deletion after completion waits for it. If an in-progress fetch is joined while throttled, replacement counts as completed only if that fetch lands a different generation (joining itself does not cause a new homepage fetch).
- If it ends without a fetch actually running for it — it joined another fetch and that fetch failed to land a replacement, or its starter was in fetch-failure cooldown and fetched nothing — the throttle stamps this attempt made are rolled back to their previous values, so the next background replacement can happen that much sooner. A stamp an earlier joiner of the same joined fetch already made is not this attempt's to roll back (that joiner alone rolls it back, on the same conditions), and a stamp a later attempt has since overwritten is left as the later attempt set it. If a fetch it started itself failed, the stamps are not rolled back.
- The failure-cache entry is deleted only if replacement actually completed and the refusing route's failure record is still the one recorded by that round.
  - On the next round that route is re-fetched, but a body already stored is answered from until its deadline, except for the gzip-wait case in step 2 above (see [Body cache retention](#body-cache-retention)); which session is used depends on the pool rotation and is not necessarily the replacement session.

#### When it does not run

- Background replacement does not run in the following cases.
  - A refusal due to a failure-cache hit
  - A refusal on a route fetched without a session
  - An age restriction or region restriction ([Fetch routes](#fetch-routes))
  - An unknown playability status
  - When the replacement target has already been replaced (the throttle is not consumed either)
- Even while throttled, if a replacement is in progress, that fetch is joined and its completion is awaited separately from the response, and it is used for failure-cache deletion only if replacement actually happened. If there is no in-progress fetch, then while throttled neither replacement nor failure-cache deletion is performed. The cooldown window does not stop background replacement.

## Failure cache

A failed route fetch is generally cached per video for the usual period in [Caching and state](api.md#caching-and-state) from the time of failure, and while that record stands and has not been deleted or evicted, the same route is not re-fetched for a request that no stored body answers. A failure whose counted size exceeds the entire failure-cache counted-size budget, however, is not recorded ([Failure cache budget](#failure-cache-budget)): with no entry recorded for that route and video, the route is re-fetched on the next request, while an entry already recorded is left in place by the over-budget attempt and can still be replayed until it expires, is evicted, or is deleted. The same applies to restriction answers. Internal errors with no status of their own are not recorded in the failure cache; whether they are returned to the caller follows [Decision priority](api.md#decision-priority): below every known status, as a 500 only when no known status other than 404 is present, and hidden when another route produces a usable response. A local-resource failure (a fetch failing on the in-flight decoded-byte budget) is not recorded either: it says nothing about the route, and if no earlier failure record stands and no stored body answers the request, the route is re-fetched on the next request; an earlier failure record or a stored body that still stands applies as usual. A failure also does not land over a fetch result for the same route, fetched at or after the failure moment, that is still live when the failure would be recorded; if that fetch result has already expired by then, the failure is recorded. An unknown playability status and HTTP 429 also use the usual period unless an exception applies. For repeated requests for the same video, there are no upstream fetches to the failed route while the record stands and has not been deleted or evicted, except that a stored body may still answer the request until its deadline. A refusal that is only a failure-cache hit triggers neither session-replacement retry nor background replacement.

The long failure window in [Caching and state](api.md#caching-and-state) applies in two cases.

- To an adaptive route that returned 404 when both main routes returned 404. An adaptive route whose failure in that round was not a 404, and the final fallback IOS_PRODUCER's failure record, do not take the long window on that ground.
- For an age-restriction or region-restriction answer. That answer's failure record is retained for the long window. The same applies when the final fallback itself returned a restriction. Other routes' failure records in the same round use the usual period, except where the 404 case above applies.

- The expiry is counted from the time of failure and is not pushed back to the round's end time or to another route's expiry.
- Even a partially successful round returning 200 records its failed routes.
- When a route fetch succeeds, that route's failure record from before that success's fetch time, or at the same moment, is deleted; a newer record for the route is not deleted by that success. For a fetch-result cache hit, the fetch time is the cached result's fetch time, not the hit time. A route excluded as expired at assembly time has likewise had its earlier failure record deleted at the point of success, and no new failure record is left for the exclusion itself.
- The exceptions are as follows.
  - A session-replacement retry for a new refusal bypasses that route's failure cache and re-attempts the route, checking the fetch-result cache first (a failure-cache hit alone never starts a retry in the first place).
  - If the failure-cache entry is evicted before expiry under the count or counted-size budget after the recording round's final recording, the route is re-fetched (for the limits, see [State and limits](state-and-limits.md)). Eviction of the insertion made when the attempt completed, before that final recording, does not by itself cause a re-fetch, because the final recording can insert the same failure again.
  - Only if background session replacement actually completed and that route's failure record is still the one recorded by that round is the record deleted, so the route is re-fetched on the next round (a body already stored stands until its deadline; see [Body cache retention](#body-cache-retention)).
  - The record remains if background replacement was throttled and did not run and no replacement was in progress to join, if the replacement fetch failed, or if the replacement-target session had already been replaced by another request.
- When both main routes return 404, the main routes' failure records use the long window regardless of IOS's outcome, and IOS's record does too only if IOS itself returned 404. An IOS failure that is not a 404 keeps its own period, as does the final fallback's failure record, unless either is a restriction answer. Each record expires after its own window from its own time of failure.
  - If one side is a failure-cache hit and the other is a new 404, the hit side takes the same long window from its own failure time while a record for that route and video with the same failure moment is still standing and unexpired, and may still lapse first, so a later request can re-fetch that side alone while the other routes replay. If no such record stands, none is recreated or revived.
  - Hits outside a round where both main routes return 404 do not extend the expiry.
- Re-recording the same failure with a changed expiry replaces the standing entry and refreshes its LRU position, even at the same failure moment: both main routes returning 404 are first recorded with the usual period and replaced at the round's end with the long window. Re-recording it unchanged does not.

## Concurrency limit

- There is a limit on the number of concurrent player fetches (for the number, see [Concurrency and wait time](api.md#concurrency-and-wait-time)). The excess queues in an unbounded queue and is not turned away.
  - Fetches for the fallback route, the final fallback, and session-replacement retries take priority over the main routes of a new round.
  - However, if priority jobs keep running while a main route is waiting, the waiting main route runs next, so main routes do not starve (for the limit on consecutive priority runs, see [State and limits](state-and-limits.md); priority runs while no main route is waiting do not count toward it).
  - It is not a per-caller rate limit.
  - A job whose joined requests all disconnected while it was waiting in the queue is discarded without being executed.
- Session fetches are not counted separately. Initial session resolution happens inside the first player job that actually fetches, and that job's concurrency slot is held during it; when both main routes are new fetches, both main-route jobs can hold slots while sharing that resolution.
- The overall deadline per player fetch does not include queueing time or session resolution time (session resolution has a separate limit; for the numbers, see [State and limits](state-and-limits.md)).
- Simultaneous requests for the same video normally share one fetch round.
  - After a round interrupted by disconnection, no new fetch for the same video is started until cleanup completes and a grace period from the disconnection has elapsed, unless that video's wait record was evicted at the count limit and no round is already waiting on it (see below); arriving requests that enter a fetch round join and wait, while a body-cache hit is normally answered without entering a round, apart from the gzip-wait exception in step 2 above (for the grace period, see [State and limits](state-and-limits.md)).
  - When the wait ends, handling proceeds as usual; the request may be answered by a cache hit, a new fetch may start, or the usual failure-cache judgment may replay a recorded failure (the wait itself is not that replay).
  - These post-disconnection wait records have a count limit, and when it is exceeded they are discarded oldest first (discarding affects only requests arriving later; a round already waiting is not released. A request arriving after its record was discarded starts a new fetch with no wait, unless a round already waiting on that record is still in flight, which it joins and waits with).

## Caches

For where state is held and the impact on scaling, see [State and scaling](deployment.md#state-and-scaling). This section explains how entries are counted against the budgets and how long they are retained. See [State and limits](state-and-limits.md) for the count and budget numbers.

### Counts and counted-size budgets

The fetch-result cache, failure cache, and body cache are all evicted by LRU, and all have a counted-size budget separate from the count limit. The budgets are separate per cache and are not shared between them. One counted-size definition applies to all three: the entry charge (`entryCharge`) is the key's length plus the retained value charged per node occurrence — a fixed charge of 128 for each container, scalar, string, and Buffer node, plus string lengths in UTF-16 code units and a Buffer's actual byte length; object keys are charged by length only, with no node charge. The subsections below state what each cache retains, together with cache-specific expiry, charge, and disposition rules; the charge definition, the budgets' separation, and the shared disposition are in this section. One disposition also applies to all three: expired entries are cleaned up at insertion, and an expired entry is also deleted when it is looked up or hit (except that storing an already-expired body returns before any cleanup, so that attempt sweeps no other expired body), an entry already expired at insertion or charged over the whole budget is not retained and evicts no live entry (a standing entry for the same key stays), and otherwise entries are evicted oldest first until both bounds hold. Two exceptions apply. The body cache's gzipped form: when the entry holding only the uncompressed form fits but the counted size of the two forms together exceeds the whole budget, only the gzipped form is dropped. And a late-landing older round never overwrites a newer standing entry in any of the three caches: the fetch-result cache judges by fetch time, the failure cache by failure time, and the body cache by round sequence (taken at round start, so a round that started earlier is the older one however late it builds). An equal time or sequence does not replace either, except that re-recording the same failure with a changed expiry does replace it and refreshes its LRU position (see [Failure cache](#failure-cache)), and deletions are likewise conditioned: dropping an expired source deletes only that exact fetch-result entry, and a success deletes only a failure record from before its fetch time or at the same moment (for a cache hit, the cached result's fetch time).

#### Fetch-result cache budget

- The retained value is an object graph, charged per node occurrence as above, plus the lengths of the strings in the value. String length is the number of UTF-16 code units (`String.length`), not bytes, and the budget figure is counted in the same unit. The estimate is not a guarantee that actual retained memory (heap use) matches the budget. Shared references are charged per occurrence.
- Even when an entry is not retained under the shared disposition above, that fetch result's expiry is used in computing the body-cache expiry.
- Only the fields used for shaping and validation are retained (the title and duration, `expiresInSeconds`, the relevant fields of formats, and the relevant fields of audio tracks). The rest of the upstream response is not retained.

#### Failure cache budget

- The retained entry holds the error itself (its status, message including the full reason, and, when present, the upstream status and restriction kind) with its failure and expiry times. It is charged as the key's length plus the shared definition applied to an array holding the message and, when present, the restriction kind: the fixed node charges for that array and each string, and the strings' lengths in UTF-16 code units. There is no guarantee that actual retained memory matches the budget.

#### Body cache budget

- The retained value is an array holding the uncompressed body and, when retained, the gzipped form. It is charged under the shared definition above: the key's length, the fixed node charges for the array and each form, and each form's actual byte length. The gzipped form is created when needed (except on later hits in the over-budget case below, which are served uncompressed without recompressing); when it is retained, it is added to the counted size, and eviction may occur at that point. An entry holding both forms is counted for both, so fewer entries can be retained.
- A body whose counted size holding only the uncompressed form is larger than the entire budget is not retained, and that storage attempt does not evict other unexpired entries (expired entries are cleaned up at storage time and at budget enforcement time, including when the counted size is recalculated as the gzipped form arrives). Even if storage fails (over budget, expired, or an older-or-same round), an unexpired existing body entry is not displaced; an expired existing entry may be removed by the expired-entry cleanup above, except on an already-expired storage attempt, which returns before cleanup and sweeps nothing. If the counted size holding only the uncompressed form is within budget but the counted size of the two forms together exceeds the entire budget, the gzipped form is not retained: the uncompressed form stays cached, later gzip-accepted hits are served the uncompressed form without recompressing it, and no other unexpired entries are evicted for that gzipped form (expired entries may still be cleaned up as above). If the counted size of the two forms together fits within the entire budget, recalculating the counted size when the gzipped form is retained may still evict the oldest entry (including itself) to bring the total within budget.

Memory for state outside the cache budgets, such as upstream responses being fetched, working data for shaping and compression, and queued requests, is not included in the above budgets ([State and limits](state-and-limits.md)).

### Body cache retention

What the body cache holds, and for how long, depends on set completeness. For the table of how expiries are decided, see [How cache expiries are decided](state-and-limits.md#how-cache-expiries-are-decided).

#### Complete set

A complete set is one where a track source (VISIONOS or IOS, whichever of the routes tried in that round is still valid at assembly time with both the video and audio groups) and ANDROID_VR are each still valid at assembly time with both groups (including sets assembled from the fetch-result cache). A VISIONOS valid with only one group does not block a whole IOS from counting as the track source.
A case where one side is still valid at assembly with both video and audio groups and the other side is a 404 is also treated as a complete set, but when the ANDROID_VR side is complete, only when both VISIONOS and IOS are 404. When IOS is still valid at assembly with both groups and ANDROID_VR is 404, it is a complete set even if VISIONOS failed by refusal or the like. When VISIONOS is 404 but IOS is still valid at assembly without both groups, was excluded as expired at assembly, or failed with something other than 404, it is a partial set. A response from only the final fallback is a partial set even if it has both groups.

- Retention does not exceed the earliest of the remaining fetch-result cache periods (capped by the remaining URL validity period) of all surviving routes (including the final fallback). When a failed route is also present, the earliest expiry among the failure records, including the final fallback's, is also an upper bound. A complete set accompanied by a failed route (one side is 404, or a failure by refusal or the like alongside a complete takeover route) is retained, like a partial set, only for that failure record's remaining period. A complete set accompanied by a failure with no failure record is not body-cached.
  - Even if the source was not retained due to the counted-size budget or LRU eviction, the expiry calculation uses the same upper bounds, and the body alone may remain until that expiry.
- A stored body is discarded only on expiry, eviction by LRU or counted-size budget, or replacement by a newer body. Deletion of a failure record (including on completion of background replacement) does not drop it before its deadline.

#### Partial set

A partial set is also body-cached, but only for a short period.

- It is retained for the failure cache's remaining period at assembly time (see [Caching and state](api.md#caching-and-state) for the period lengths).
  - A partial set with no failed route is likewise kept for the failure cache's usual period.
  - In all cases it does not exceed the remaining fetch-result cache period.
- Deletion of that video's failure-cache entry, including on completion of background session replacement, does not discard a stored body; the body stands until its deadline, eviction, or replacement by a newer body.
- The following partial sets are not body-cached.
  - Those whose failed routes include one with no failure-cache record standing at assembly time (the same applies when recorded and unrecorded failures are mixed). What counts is a record standing at assembly time, whether it records the final failure or an earlier failure of that route that still stands. There is no record in cases such as LRU eviction or a background deletion completing before assembly, expiry cleanup, and so on. A route excluded as expired is not a failed route for this purpose; it bounds the body as below instead.
- The following bodies are not stored, whether complete or partial.
  - Those whose computed expiry has already passed at storage time
  - Those whose counted size holding only the uncompressed form is larger than the entire body-cache counted-size budget
  - When the already-stored body is from a round that started later, or the same round (it is not replaced by an earlier-started round's body)

#### Excluding expired routes

A route excluded because its URL validity period had elapsed by the time the response was assembled does not enter the failure cache, and the exclusion itself leaves no record. A body assembled when a route was excluded is held no longer than the failure cache's usual period from assembly, as a partial set is — and no longer than a standing failure record for that route, when one lapses sooner — and while that body stands, the next request is answered from it and the excluded route is not re-fetched, apart from the gzip-wait exception in step 2 above, in which the request falls through to a round. Once no stored body answers, a route with no standing failure record is re-fetched as usual; a standing failure record governs the next request as usual. In that round, the trigger conditions for takeover by a fallback route (IOS / IOS_PRODUCER), single-group completion, and the final fallback are evaluated as if the excluded route had responded, and they never trigger because of the exclusion.
If every responding route is excluded and no route failed, the result is a 502. If a failed route is also present, that route's answer is returned by the usual priority, so a restriction or refusal is not masked by the exclusion. If there is a new refusal, the cooldown start check and background replacement are performed; the excluded successes are expired, so they neither clear the window nor record a new success. A window that round itself provisionally started is cleared when its final tally is not refusal-dominated.

## Module layout

The table covers the server code only (`server.js` and everything under `src/`). Development and CI scripts are not part of it; see [Development](development.md#scripts).

| File | Role |
|---|---|
| `server.js` | Wiring, HTTP server startup, warm-up, graceful shutdown, 405 response to CONNECT, tracking of sockets and response count |
| `src/app.js` | Routing, input validation, JSON responses, gzip, body cache, disconnection detection |
| `src/service.js` | Route selection, parallel fetching, joining, retries, cooldown, failure cache, complete/partial classification, body expiry, post-disconnection wait, triggering background replacement |
| `src/streams.js` | Merging adaptive formats, deduplication, DRC exclusion, sorting, URL/MIME validation, reading numbers, payload assembly, trimming the retained copy |
| `src/player.js` | Innertube player requests, response limits ([Upstream connections and state](#upstream-connections-and-state)) |
| `src/session.js` | The visitor session pool, homepage fetching and token scanning/validation, background replacement throttling and history |
| `src/agent.js` | Shared keep-alive HTTPS agent, HTTP CONNECT proxy tunnel, validation of `HTTPS_PROXY` |
| `src/limit.js` | Concurrency limit and priority lane for upstream fetch jobs |
| `src/cache.js` | Generic TTL/LRU/counted-size-budget cache (used for the fetch-result cache) and the counted-size accounting shared by all three caches |
| `src/config.js` | Environment variables and configuration constants (the server code reads environment variables only here) |
| `src/clients.js` | Innertube client definitions |
| `src/decode.js` | Content-Encoding decoding of upstream responses (decodes a single gzip only, passes through no header, an empty value, and `identity`, ignoring the case of the encoding name and surrounding Unicode whitespace, anything else unsupported; byte limits both raw and after decoding) |
| `src/drain.js` | Background draining of non-200 upstream responses (keep-alive socket reuse) |
| `src/errors.js` | Errors with HTTP status, and detecting disconnection aborts |
| `src/hostname.js` | Format validation of parsed URL hostnames |
