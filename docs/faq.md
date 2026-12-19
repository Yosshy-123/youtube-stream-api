# FAQ

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/faq.md)

## I get a 403

This happens when upstream refuses the fetch due to bot detection or similar (a `LOGIN_REQUIRED` that is not classified as an age restriction; it does not mean that logging in would make the fetch succeed), or when the video cannot be fetched due to an age restriction. It is a 403 only when all routes fail. If even a partial fetch succeeds, the result is 200, and if every fetched route has expired by assembly time, the result is 502.

For the automatic handling of refusals, see [Bot-detection countermeasures](architecture.md#bot-detection-countermeasures); for the conditions used to classify age restrictions and region restrictions, see [Fetch routes](architecture.md#fetch-routes). Exposing the API to the general public makes refusal more likely, so apply authentication, rate limiting, and access restrictions (see [Before exposing it publicly](deployment.md#before-exposing-it-publicly)).

## Whether I get a 404 or a 502

A 404 means an unknown path, or a video that does not exist or cannot be played (private, region-restricted, and so on). A 502 means the fetch itself failed: upstream connection errors, upstream HTTP errors including redirects, unusable upstream responses (not JSON, a different video, expired, and so on), unknown playability statuses, and upstream HTTP 403/429 refusals. First check the spelling of the path and the video ID. In short, a 404 reflects the state of the video (including region-restriction classification), while a 502 reflects an upstream-side problem, an internal limit, a different video, expiry exclusion, or an upstream HTTP refusal. For the full list, see [When you get 404](api.md#when-you-get-404) and [When you get 502](api.md#when-you-get-502); for retry guidance, see [Compatibility and retries](api.md#compatibility-and-retries).

## Qualities or audio tracks are missing

The available qualities vary by video, and a quality the source does not have is not included. Formats that upstream does not return, or that could only be fetched partially, are also missing. Language tracks and surround audio are included only when upstream returns them and they pass validation, deduplication, and DRC exclusion (success of a track-complete route does not by itself guarantee that all language tracks are present). Only one of `video` / `audio` may be returned. When one group is missing, a completion fetch is attempted, but if the group still cannot be completed, the result is returned as-is without an error, and the missing group is an empty array.

For how long a partial result is retained by the cache, see [Caching and state](api.md#caching-and-state).

## A GET on a stream URL returns 403

Check three things: that you are using a Range GET, that you are downloading from the same egress as at fetch time, and that the URL has not expired. For details, see [URL expiry and where to use URLs](api.md#url-expiry-and-where-to-use-urls).

## Responses are slow

On a cache miss, the upstream fetch dominates, and elapsed time varies with the network, proxy, session resolution, and upstream conditions. When a retry on refusal, a fallback route, queueing for a concurrency slot, waiting after a disconnect, or waiting for body-cache gzip generation runs, that time is added serially (when the request merely hits the failure cache, there is no retry and the response comes from that record).

Check server-side processing time in `X-Response-Time`, and whether it was a cache hit in `X-Cache`. For the list of measures, see [Performance](deployment.md#performance).

## I get an error at startup

An invalid environment variable value is an error at startup, rather than the server silently running with a different setting (an empty string is treated as unset). For the accepted form of each variable, see [Configuration](configuration.md). A listen failure, such as the port being in use, also exits with an error (see [Starting and stopping](deployment.md#starting-and-stopping)).
