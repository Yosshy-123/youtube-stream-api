# FAQ

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/faq.md)

## Contents

- [I get a 403](#i-get-a-403)
- [Whether I get a 404 or a 502](#whether-i-get-a-404-or-a-502)
- [Qualities or audio tracks are missing](#qualities-or-audio-tracks-are-missing)
- [A GET on a stream URL returns 403](#a-get-on-a-stream-url-returns-403)
- [Responses are slow](#responses-are-slow)
- [I get an error at startup](#i-get-an-error-at-startup)

## I get a 403

This happens when upstream refuses the fetch due to bot detection or similar (a `LOGIN_REQUIRED` that is not classified as an age or region restriction; it does not mean that logging in would make the fetch succeed), or when the video cannot be fetched due to an age restriction. It is a 403 only when no route that was tried produced a usable response: an age-restriction answer takes top priority among the failures in that case, and when both main routes answer with an age restriction, IOS and IOS_PRODUCER are not tried at all. If even a partial fetch succeeds, the result is 200, and a route-level internal error is hidden in that partial result when another route produced a usable response. If every fetched route has expired by assembly time and no tried route failed, the result is 502; if a failed route is also present, that route's answer is returned instead. An internal error while assembling or serializing the response is a 500.

For the automatic handling of refusals, see [Bot-detection countermeasures](architecture.md#bot-detection-countermeasures); for the conditions used to classify age restrictions and region restrictions, see [Fetch routes](architecture.md#fetch-routes). Exposing the API to the general public makes refusal more likely, so apply authentication, rate limiting, and access restrictions (see [Before exposing it publicly](deployment.md#before-exposing-it-publicly)).

## Whether I get a 404 or a 502

A 404 means an unknown path, a region restriction, a video confirmed gone (both main routes and IOS all returned 404), or every failed route returning 404 when a success excluded as expired is also present. A mix of failures with no usable response is a 502, not a 404: upstream connection errors, upstream HTTP errors including redirects, unusable upstream responses (not JSON, a different video, every responding route expired by assembly time with no failed route also present, and so on), unknown playability statuses, and upstream HTTP 403/429 refusals. Two mixes are not a 502: an internal error with no known status other than 404 also present is a 500, and a `LOGIN_REQUIRED` refusal mixed in makes it a 403 (an age restriction, which is also a 403, and a region restriction, which is a 404, take priority over both). First check the spelling of the path and the video ID. For the full list, see [When you get 404](api.md#when-you-get-404) and [When you get 502](api.md#when-you-get-502); for retry guidance, see [Compatibility and retries](api.md#compatibility-and-retries).

## Qualities or audio tracks are missing

The available qualities vary by video, and a quality the source does not have is not included. Formats that upstream does not return, or that could only be fetched partially, are also missing. Language tracks and surround audio are included only when upstream returns them, they are still valid at assembly time, and they pass validation, deduplication, and DRC exclusion (success of a track-complete route does not by itself guarantee that all language tracks are present). A response may also contain entries in only one of the two groups, with the other group empty. When one group is missing, a completion fetch is attempted — except when there is a restriction answer, the video is confirmed gone, or the only reason a group is missing is that a route that responded had expired by assembly time. If the group still cannot be completed, the result is returned as-is without an error, and the missing group is an empty array.

For how long a partial set is retained in the body cache, see [Caching and state](api.md#caching-and-state).

## A GET on a stream URL returns 403

Check three things: that you are using a Range GET, that you are downloading from the same egress as at fetch time, and that the URL has not expired. For details, see [URL expiry and where to use URLs](api.md#url-expiry-and-where-to-use-urls).

## Responses are slow

On a cache miss, the upstream fetch dominates, and elapsed time varies with the network, proxy, session resolution, and upstream conditions. When a retry on refusal, a fallback route, queueing for a concurrency slot, or waiting after a disconnect runs, that time is added serially (when the request merely hits the failure cache, there is no retry and the response comes from that record). Waiting for body-cache gzip generation can add time on a cache-miss response as well as on a later hit.

Check server-side processing time in `X-Response-Time`, and whether it was a cache hit in `X-Cache`. For the list of measures, see [Performance](deployment.md#performance).

## I get an error at startup

An invalid environment variable value is an error at startup, rather than the server silently running with a different setting (an empty string is treated as unset). For the accepted form of each variable, see [Configuration](configuration.md). A listen failure, such as the port being in use, also exits with an error (see [Starting and stopping](deployment.md#starting-and-stopping)).
