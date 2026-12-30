# FAQ

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/faq.md)

## I get a 400

The `id` parameter is missing, duplicated, or not an 11-character video ID — passing a whole YouTube URL as `id` is the common case. A request that cannot be interpreted, such as an unrecognized method name, is also a 400. Pass only the ID itself; how to take it out of a URL is in [GET /api/stream](api.md#get-apistream). One exception to the 400: when 128 requests are already being handled, handler admission answers 503 before the `id` is judged, so a missing or malformed `id` can get a 503 instead (the pre-routing answers — CONNECT, upgrade, an unmet `Expect`, a parser failure — still come first; see [Decision priority](api.md#decision-priority)).

## I get a 403

Upstream refused the fetch (bot detection or similar; logging in would not necessarily make it succeed), or the video is age-restricted. A 403 is returned only when no usable response remains at assembly; a partial success is a 200, unless assembling that response itself fails with an internal error, which is a 500. See [Errors](api.md#errors) for the status contract and [Bot-detection countermeasures](architecture.md#bot-detection-countermeasures) for the automatic handling. Exposing the API publicly makes refusal more likely, so apply authentication, rate limiting, access restrictions, or a combination of these (see [Before exposing it publicly](deployment.md#before-exposing-it-publicly)).

## Whether I get a 404 or a 502

A 404 is an unknown path, a region restriction, or a video confirmed gone, in the last two cases only when no response valid at assembly remains: a region restriction beside a successful route is a 200, and an age restriction beside a region restriction is a 403. An unknown path is a 503 instead when handler admission is full (128 requests already being handled), because admission is judged before the path. Most other fetch failures are a 502, with the exceptions in the priority order in [Decision priority](api.md#decision-priority). First check the spelling of the path and the video ID. For retry guidance, see [Compatibility and retries](api.md#compatibility-and-retries).

## Qualities or audio tracks are missing

The available qualities vary by video, and only formats that were fetched and passed the [format selection rules](format-selection.md) are returned, so language tracks and surround audio appear only when a route returning them succeeded. One group can be empty even after a completion fetch is attempted; that is not an error. For how long a partial set is retained, see [Caching and state](api.md#caching-and-state).

## A GET on a stream URL returns 403

Check three things: that you are using a Range GET, that you are downloading from the same egress as at fetch time, and that the URL has not expired. For details, see [URL expiry and where to use URLs](api.md#url-expiry-and-where-to-use-urls).

## Responses are slow

On a cache miss the upstream fetch dominates, and queueing adds wait, and retries and fallback routes add time serially. Check server-side processing time in `X-Response-Time` and cache hits in `X-Cache`; see [Concurrency and wait time](api.md#concurrency-and-wait-time).

## I get an error at startup

An invalid environment variable value is an error at startup rather than the server silently running with a different setting (an empty string is treated as unset). For the accepted form of each variable, see [Configuration](configuration.md). A listen failure, such as the port being in use, also exits with an error (see [Starting and stopping](deployment.md#starting-and-stopping)). Passing a command-line argument also fails at startup with a usage error.
