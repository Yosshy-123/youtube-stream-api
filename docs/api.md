# API reference

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/api.md)

Given a video ID, this API returns the URLs of the adaptive streams it was able to fetch for that video, as JSON.

| Item | Details |
|---|---|
| Base URL | Substitute your deployment's URL (for example, `http://localhost:8080`) |
| Authentication | None (`Authorization` and other authentication headers are ignored. There is also no per-caller rate limiting) |
| Protocol | HTTP/1.x (HTTP/2 and HTTP/3 are not supported) |
| Response format | JSON (`Content-Type: application/json; charset=utf-8`) |

> **Warning — exposing it publicly**: there is no authentication and no per-caller rate limiting. Before exposing it publicly, read [Before exposing it publicly](deployment.md#before-exposing-it-publicly).

## Contents

- [Endpoint](#endpoint)
- [Response](#response)
- [Usage examples](#usage-examples)
- [Response headers](#response-headers)
- [Errors](#errors)
- [Concurrency and wait time](#concurrency-and-wait-time)
- [URL expiry and where to use URLs](#url-expiry-and-where-to-use-urls)
- [Quality and format availability](#quality-and-format-availability)
- [When fields are null](#when-fields-are-null)
- [Compatibility and retries](#compatibility-and-retries)
- [Caching and state](#caching-and-state)
- [Terms of use](#terms-of-use)
- [Format selection rules](format-selection.md)

For terminology (route, round, refusal, restriction, complete set / partial set, and so on), see [Terminology](architecture.md#terminology) in the architecture document.

## Endpoint

### GET /api/stream

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | Yes | Video ID (11 characters: alphanumeric, `-`, `_`). Example: `aqz-KE-bpKQ` |

```bash
curl "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
```

This is the only endpoint.

#### Request validation

- Only the usual path form, `/api/stream?id=...`, is accepted as the request target. A request to an unknown path gets a 404 regardless of method (this includes a trailing slash, the absolute form (`http://host/api/stream?id=...`), and the asterisk form (`*`); CONNECT is the only exception and always gets a 405, whatever the path).
- The query is accepted only as `id=<11-character video ID>`. Extra query parameters, a duplicated `id`, and a percent-encoded `id` result in a 400.
- A method other than GET on the correct path (including HEAD and OPTIONS) gets a 405. A method other than GET on an unknown path gets a 404, not a 405 (CONNECT always gets a 405, as above).
- Anything the HTTP parser cannot interpret as a request, such as an unrecognized method name, gets a 400; the connection is closed and the body is not JSON.
- For `Expect: 100-continue`, the server does not send a 100 response; it sends the final response (405, 200, etc.) directly and does not read the request body.

The locale used when fetching is fixed to `hl=en` / `gl=US`. Values that can vary by locale, such as the title and audio track display names, come from this locale.

## Response

The following is an excerpt. An actual response contains the formats that were fetched and passed validation, and the values may change between fetches. As a rule, a field with an unexpected type becomes `null` or falls back to another route's value. The exceptions are: a numeric track ID is converted to a string; a numeric string is converted to a number; the container name is lowercased; `track` is `null` when `audioTrack` is not an object; a wrongly typed video ID fails the whole route as a different-video error; a wrongly typed playability status fails the whole route as an unknown-status error; and a non-array list of adaptive formats fails the whole route as a no-usable-formats error (each section states whether individual formats are excluded or the whole route fails). No top-level, video, audio, or track key is omitted; a missing value is `null` (a group is an empty array).

```json
{
  "id": "aqz-KE-bpKQ",
  "title": "Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film",
  "duration": 635,
  "expiresInSeconds": 21600,
  "streams": {
    "video": [
      { "itag": 315, "quality": "2160p60", "container": "webm", "codecs": "vp9",
        "width": 3840, "height": 2160, "fps": 60, "bitrate": 26523399,
        "size": 2105248415, "url": "https://...googlevideo.com/videoplayback?..." },
      { "itag": 299, "quality": "1080p60", "container": "mp4", "codecs": "avc1.64002A",
        "width": 1920, "height": 1080, "fps": 60, "bitrate": 6933529,
        "size": 550286292, "url": "https://...googlevideo.com/videoplayback?..." }
    ],
    "audio": [
      { "itag": 258, "container": "mp4", "codecs": "mp4a.40.2", "bitrate": 389665,
        "sampleRate": 48000, "size": 30767611, "track": null,
        "url": "https://...googlevideo.com/videoplayback?..." },
      { "itag": 251, "container": "webm", "codecs": "opus", "bitrate": 143452,
        "sampleRate": 48000, "size": 10202210, "track": null,
        "url": "https://...googlevideo.com/videoplayback?..." }
    ]
  }
}
```

### Top-level fields

| Field | Type | Description |
|---|---|---|
| `id` | string | Video ID |
| `title` | string \| null | Video title. Taken in route priority order (VISIONOS → IOS → ANDROID_VR → IOS_PRODUCER): among the routes still valid at assembly time, the first non-empty string is used unchanged (a missing, empty, or non-string value falls back to the next route; if all are missing, it is `null`. A whitespace-only string is also used unchanged). It is not truncated |
| `duration` | number \| null | Length in seconds. Falls back in the same route priority order as `title`; the first value that reads as a finite number is used unchanged (negative values and fractions included. An empty or whitespace-only string, a value that does not read as a number, and a form that overflows to a non-finite value count as missing, so the next route's value is used instead. If all are missing, it is `null`) |
| `expiresInSeconds` | number | How long the URLs remain valid, in seconds, as reported by upstream at fetch time. Always a number in a successful response. See below for details |
| `streams` | object | Stream list (the two groups below) |

#### expiresInSeconds

- When multiple fetch routes are merged, this is the smallest value reported by the routes still valid at assembly time.
- A route whose value is missing, has the wrong type, does not read as a number, is an empty or whitespace-only string, uses a form that overflows to a non-finite value, or is less than 1 second counts as a fetch failure for that route (equivalent to a 502), and that route's formats are not included. A numeric string is accepted in any form that reads as a number, including surrounding whitespace and hexadecimal. It is never `null` in a successful response.
- In a cached response, the value from fetch time is returned and the elapsed time is not subtracted, so it is not the remaining time.
- A route whose validity window (fetch time plus this value) had already ended by assembly time is excluded rather than counted as a fetch failure, and that route's formats are not included. If the remaining routes can produce a response, a partial result is returned; if every route that responded is excluded, the result is a 502 (for how exclusion affects fallback-route triggering and the next request, see [Excluding expired routes](architecture.md#excluding-expired-routes)).

### The two streams groups

Video and audio are returned separately. Combine `video` and `audio` for playback or saving. Both the `video` and `audio` keys are present even when the corresponding group is empty, returned as an empty array (a response in which both are empty is never returned; it is an error. See [Errors](#errors)).

| Group | Contents | Order |
|---|---|---|
| `video` | Video only. Combine with `audio` for playback | Best quality first (height → fps → bitrate). A `null` height, fps, or bitrate counts as 0, so such entries rank alongside 0 values: after positive values and before negative ones. **The first entry is the best by this criterion** |
| `audio` | Audio only (including language tracks and surround audio, as far as they could be fetched) | The **leading group** comes first, followed by the non-default tracks, track by track. Within the leading group, the default track's audio comes first in descending bitrate order, followed by audio with no track information in descending bitrate order. Tracks are ordered by their highest bitrate, descending; ties keep first-appearance order. Within a track, entries are in descending bitrate order. A `null` bitrate counts as 0, and a negative bitrate comes after 0. For both video and audio, ties keep route priority order, then order of appearance in the upstream response. **If there is default-track audio, the first entry is the best of it**; if not, it is the best audio with no track information, and if the leading group is empty, it is the best of the non-default tracks |

A **track-complete route** is a route that returns a set of formats including language tracks (VISIONOS, or IOS when VISIONOS fails or when filling in a missing group; for complete-set purposes, a responding VISIONOS takes that role and an IOS used only for completion does not). Even on success, not all language tracks are guaranteed to be present. Tracks upstream does not return, formats excluded by deduplication, DRC exclusion, or the format URL / MIME type conditions, and tracks present only on a route that could not be fetched are missing. Surround audio, when obtained, has no track information in current upstream responses and therefore comes after the default track's audio; grouping follows the upstream adaptive list and MIME type, and the code does not separately verify that a `video/*` entry has no audio or an `audio/*` entry has no video. For details of deduplication and track grouping, see [Deduplication and audio tracks](format-selection.md#deduplication-and-audio-tracks).

### Video fields (video)

| Field | Type | Description |
|---|---|---|
| `itag` | number \| null | Number identifying the format |
| `quality` | string \| null | Quality label (for example, `1080p60`, `720p`). It is `null` when upstream does not provide it or it is an empty string, and it is not derived from the height or anything else. A whitespace-only string is returned as-is |
| `container` | string | Container format (for example, `mp4`, `webm`). This is the MIME subtype, lowercased, so other values are possible |
| `codecs` | string \| null | Codec (for example, `avc1.64002A`, `vp9`). For how `codecs=` is read from the MIME type, see [Format URL conditions](format-selection.md#format-url-conditions) |
| `width` | number \| null | Width (px) |
| `height` | number \| null | Height (px) |
| `fps` | number \| null | Frame rate |
| `bitrate` | number \| null | Bitrate (bps) |
| `size` | number \| null | File size (bytes) |
| `url` | string | Stream URL (with an expiry) |

There is no dedicated field indicating whether a format is HDR. If `codecs` is a 10-bit profile of vp09.02 or av01, it is likely to be HDR, but no color-space information is returned, so `codecs` alone cannot establish that it is HDR.

### Audio fields (audio)

| Field | Type | Description |
|---|---|---|
| `itag` | number \| null | Number identifying the format |
| `container` | string | Container format (for example, `mp4`, `webm`). This is the MIME subtype, lowercased, so other values are possible |
| `codecs` | string \| null | Codec (for example, `mp4a.40.2`, `opus`). For how `codecs=` is read from the MIME type, see [Format URL conditions](format-selection.md#format-url-conditions) |
| `bitrate` | number \| null | Bitrate (bps) |
| `sampleRate` | number \| null | Sample rate (Hz) |
| `size` | number \| null | File size (bytes) |
| `track` | object \| null | Audio track information. See below for details |
| `url` | string | Stream URL (with an expiry) |

#### track

- For a video with multiple tracks, this holds the track ID, display name, and whether it is the default, in the form `{ "id": "en.4", "label": "English original", "isDefault": true }`.
- It is `null` for entries to which upstream attached no track information (such as a single-track video or surround audio).
- Even when `track` is present, any of `id` / `label` / `isDefault` that upstream did not provide is `null`. A numeric `id` is returned converted to a string. Even if `id` is missing, an entry with `isDefault: true` still counts as the default track and is placed at the front of the leading group. An entry whose upstream `audioTrack` is not an object (a string, number, array, `null`, etc.) is treated as having no track information, with `track: null`, and goes in the leading group after the default track. For details of how missing values, whitespace, and wrong types are handled, see [Missing and blank track information](format-selection.md#missing-and-blank-track-information).

## Usage examples

### Save as MP4 (no re-encoding)

Passing the first MP4 video and the first MP4 audio to ffmpeg combines them
into a single file with no re-encoding. This requires `curl`, `jq`, and an
ffmpeg build that can fetch the returned URLs with Range requests; if your
ffmpeg cannot, download each stream with a Range-capable downloader first
(see [Download one stream with a Range GET](#download-one-stream-with-a-range-get)).

- MP4 video usually tops out around 1080p, and the highest quality, such
  as 2160p, is often WebM, so this example does not save the highest quality.
- If you want the highest quality, use `streams.video[0]` and the best audio
  of the track you want (if there is no default-track audio, the first entry
  may be audio with no track information, such as surround, or a non-default
  track, so `streams.audio[0]` is not necessarily the track you want), and
  re-encode if the combination of codecs and output container requires it.
- This example works only when **both** MP4 video and MP4 audio with no track
  information or from the default track are present. It stops with an error
  when either one is missing.

```bash
set -eu
curl --fail -sS "http://localhost:8080/api/stream?id=aqz-KE-bpKQ" > stream.json
V=$(jq -er '[.streams.video[] | select(.container == "mp4")][0].url // empty' stream.json)
A=$(jq -er '[.streams.audio[] | select(.container == "mp4" and (.track == null or .track.isDefault == true))][0].url // empty' stream.json)
ffmpeg -i "$V" -i "$A" -c copy movie.mp4
```

### Get a specific quality

Pick from `streams.video` the entry whose `height` is the value you want. If
there are several with the same height, the earlier one in height → fps →
bitrate order is the higher quality. If you want MP4, pick the one whose
`container` is
`mp4`. The `-e` flag makes `jq` fail instead of printing `null` when no
entry matches.

```bash
# URL of the first (best) 1080p entry
curl --fail -sS "http://localhost:8080/api/stream?id=aqz-KE-bpKQ" |
  jq -er '[.streams.video[] | select(.height == 1080)][0].url // empty'
```

### Select a language track

Audio entries carry `track.id`, `track.label`, and `track.isDefault` when
upstream provides track information. Select by the ID or label you want;
entries are already ordered within a track by descending bitrate, so the
first match is that track's best entry. Replace `en.4` with a track ID from
the response.

```bash
curl --fail -sS "http://localhost:8080/api/stream?id=aqz-KE-bpKQ" |
  jq -er '[.streams.audio[] | select(.track.id == "en.4")][0].url // empty'
```

### Download one stream with a Range GET

Returned URLs are meant to be fetched with a Range request from the same
egress as at fetch time, before they expire. For example, with the URL of
one entry in `URL`:

```bash
curl --fail -L -H 'Range: bytes=0-' "$URL" -o stream.part
```

A `206` response (possibly after a redirect) is what to expect. A plain
GET without the `Range` header is not guaranteed to work.

## Response headers

The main headers on responses generated by this server are listed below. A header that depends on a condition is present only when that condition, stated in its description, is met. For responses from the HTTP parser (400, 408, 417, 431), the headers in this table are not guaranteed.

| Header | Description |
|---|---|
| `Content-Type` | Always `application/json; charset=utf-8` |
| `Content-Length` | Always present (when compressed, the byte count after compression) |
| `Cache-Control` | Always `no-store` (so that intermediaries and browsers do not store the response, which contains expiring URLs) |
| `X-Cache` | `HIT` / `MISS`. See below for details |
| `X-Response-Time` | Server-side processing time (for example, `212.4ms`. Shown to one decimal place) |
| `Date` | Response date and time (set by the HTTP server) |
| `Connection` | The HTTP server sets `keep-alive` or `close` depending on whether the connection can be reused (always `close` in responses to requests with a body and in responses to CONNECT). When reuse is possible, `Keep-Alive: timeout=75` is also present |
| `Content-Encoding` | `gzip` when gzip-compressed. See below for details |
| `Vary` | Always `Accept-Encoding` |
| `X-Content-Type-Options` | Always `nosniff` |
| `Allow` | `GET` in 405 responses |

### X-Cache

- `HIT`: no route was fetched anew for this request.
  - This covers not only the fetch-result cache but also responses from the failure cache (see [Caching and state](#caching-and-state)). A body-cache hit is also a `HIT`.
  - Whether a session was fetched does not affect this. A round in which a new player fetch occurred is a `MISS` even if fetching the home page failed and the fetch was attempted without a session (a round answered from cache alone does not resolve a session at all and is a `HIT`).
- `MISS`: at least one new fetch occurred. If only part came from cache and the rest was fetched anew, it is a `MISS`.
  - Input errors (400, unknown-path 404, 405) are always a `MISS` (in responses from the HTTP parser, this header itself is absent).
  - For a 500, it is a `HIT` if the response could be decided from cache alone, and a `MISS` otherwise. The same applies to a response returned uncompressed because gzip generation failed.

### Content-Encoding (gzip)

- Only responses that passed path, method, and `id` validation are eligible for compression (a 400, 404, or 405 rejected by validation is not compressed).
- If the request's `Accept-Encoding` accepts gzip, an eligible response of 1,024 bytes or more is returned as `gzip`.
- With `gzip;q=0`, it is not compressed.
- `*` is treated as accepting gzip (with `*;q=0`, it is not compressed), but if `gzip` is specified explicitly, that takes precedence over `*` (for example, `gzip;q=0, *` does not compress, and `gzip, *;q=0` does).
- If the same token is repeated, the last specification takes precedence.
- Token names and the q parameter name are case-insensitive (`GZIP;Q=0` is the same as `gzip;q=0`).
- A q value is read only if it consists solely of digits and decimal points (`0`, `0.5`, `.5`, `1.`, etc.); a positive value means acceptance and 0 means refusal. A value above 1 (`q=1.5`) is also accepted as a positive value. A value containing a sign or exponent notation, or enclosed in quotes, is not parsed as q, so that entry counts as having no q value (acceptance). A value consisting solely of digits and decimal points but not forming a number (`q=..`, etc.) counts as refusal. Parameters other than q are ignored, and if there are multiple q parameters, the last readable one takes precedence.
- If gzip generation fails, the original body is returned uncompressed. This applies alike to a successful response, a body-cache hit, and an error response, and the `X-Cache` value does not change. Gzip generation for the body cache is retried on the next hit.

## Errors

On error, `{"error": "message"}` is returned together with the status code (for HEAD, the body is not sent, per the HTTP specification).

**The wording of error messages is not part of the contract.** Go by the status code. Only when a playability error is the one returned to the caller does the message carry the upstream reason: the non-empty string reason and subreason joined with a single space (a whitespace-only value is included as-is; an empty or non-string value is omitted), or, if neither is present, `playability: <status>` (`playability: unknown` if the status is an empty string or not a string; a whitespace-only status is included as-is). Other errors carry this server's own wording. The 500 message is fixed.

| Status | Meaning |
|---|---|
| 400 | `id` is missing or malformed. Anything that cannot be interpreted as a request, such as a method name the HTTP parser does not recognize, is also a 400 and the connection is closed (in that case the body is not in `{"error": ...}` form) |
| 403 | Upstream refused the fetch due to bot detection or similar (a `LOGIN_REQUIRED` not classified as an age restriction; this does not mean logging in would make it fetchable), or the video cannot be fetched due to an age restriction. Returned only when all routes fail. See below for details |
| 404 | Unknown path (404 regardless of method; CONNECT is a 405), or the video does not exist / cannot be played. See below for details |
| 405 | A method other than GET on the correct path, and CONNECT (405 regardless of the path) |
| 408 | The request was not fully received before the receive timeout (the body is not in `{"error": ...}` form) |
| 417 | An `Expect` header other than `Expect: 100-continue` was sent (a response from the HTTP parser; the body is not in `{"error": ...}` form) |
| 431 | The request line and headers together exceeded the limit of 16 KiB (16,384 bytes) (a response from the HTTP parser; there is no body) |
| 500 | Internal server error |
| 502 | An upstream connection error, etc. See below for details |

If anything could be fetched, even partially, the response is a 200 (except when all routes that responded were excluded as expired at assembly time).

### When you get 404

- An unknown path (404 even for methods other than GET. Only CONNECT is always a 405).
- The video does not exist / cannot be played (private, region-restricted, etc.).
  - If the upstream playability status is one of the three known unplayable statuses (`UNPLAYABLE`, `ERROR`, `LIVE_STREAM_OFFLINE`), or the video is classified as region-restricted, it is treated as gone and gets a 404 (see [Fetch routes](architecture.md#fetch-routes) for the exact conditions).
  - Even if both main routes return 404, the fallback route IOS is tried once before the video is confirmed gone. It is confirmed gone only if IOS also returns 404 (the final fallback IOS_PRODUCER is not tried). The longer failure-cache period applies not only when the video is confirmed gone but whenever both main routes return 404, regardless of whether IOS succeeds (see [Caching and state](#caching-and-state)).
  - An unknown playability status is not itself a 404 but an ordinary fetch failure equivalent to a 502 (if the reason contains region-restriction wording, the region-restriction 404 takes precedence). Because it is not a refusal, it is not subject to session replacement, and in cooldown counting it does not count as a refusal (it does count in the denominator); but the conditions for triggering fallback routes, single-group completion, and the final fallback are the same as for an ordinary failure (see [Terminology](architecture.md#terminology)). When all routes fail, which status is returned to the caller follows [Decision priority](#decision-priority).

### When you get 403

- Upstream refused the fetch due to bot detection or similar (a `LOGIN_REQUIRED` not determined to be an age restriction).
- The video was classified as age-restricted (see [Fetch routes](architecture.md#fetch-routes) for the exact conditions).
  - A 403 due to an age restriction is not a refusal: it does not trigger session replacement, fallback routes, single-group completion, or the final fallback, and it is excluded from cooldown counting. The same applies to a region restriction (404), with the single exception of the one IOS attempt when both main routes return 404. For the failure-cache period, see [Caching and state](#caching-and-state).

### When you get 502

- An upstream connection error (a transient failure, a timeout, etc.).
- An upstream HTTP error. Redirects (3xx) are not followed and count as a fetch failure for that route. (A redirect during session fetching is a session-fetch failure; it does not itself become a 502, and a player fetch is attempted with an alternative session or with no session.) A 101 response is also a fetch failure.
- The upstream response cannot be read as JSON, or is JSON but not an object.
- Upstream says the video is playable, but the response is for a different video than the one requested (if the playability status is not `OK`, the video ID is not checked and the playability outcome takes precedence. If the video ID is missing from the response or is `null`, it is not treated as a mismatch).
- A refusal via upstream HTTP 403/429 that ultimately fails is returned as a 502 (if a `LOGIN_REQUIRED` refusal also occurred, see [Decision priority](#decision-priority) for which one wins).
  - HTTP 403 and 429 are both refusals and are subject to cooldown counting and background session replacement. The short-interval session-replacement retry applies to new refusals (`LOGIN_REQUIRED` and upstream HTTP 403); upstream HTTP 429 is not retried. For the full retry conditions, see [Retry on refusal](architecture.md#retry-on-refusal). The `Retry-After` of an HTTP 429 is not read.
- The following are also treated as a fetch failure for that route (equivalent to a 502).
  - Upstream said the video is playable but there is not a single usable format
  - `expiresInSeconds` is missing, has the wrong type, is less than 1 second, or uses an overflowing form
  - In a 200 response to a player fetch, the upstream content encoding is neither a single gzip nor absent / `identity` (decoding supports a single gzip only; anything else is unsupported. In a non-200 response, status handling takes precedence, and during session fetching this counts as a session-fetch failure. See [Upstream connections and state](architecture.md#upstream-connections-and-state))
  - An unknown playability status (an ordinary fetch failure, not a refusal; the status returned is 502)
  - The upstream response headers or body exceed an internal limit, or the total decoded bytes during fetching exceed the limit (see [State and limits](state-and-limits.md) for the values)
- A route whose validity period had elapsed by the time the response was assembled is excluded rather than counted as a fetch failure (the conditions for triggering fallback routes, single-group completion, and the final fallback do not change); if the remaining routes can produce a response, a partial result is returned, and a 502 is returned only if every route that responded is excluded.

### Decision priority

1. A response from the HTTP parser (400, 408, 417, 431), if one is returned, takes top priority. Input validation runs in this order: invalid path (404) → invalid method (405) → missing or malformed `id` (400). For example, a POST to an invalid path gets a 404, not a 405 (CONNECT is the exception and gets a 405 regardless of the path).
2. When upstream fetching fails on all routes, the status returned to the caller is chosen in the following priority order. However, if every route that responded was excluded as expired at assembly time, the resulting 502 takes precedence over errors from other routes, including restrictions and 403s.
   - An age-restriction or region-restriction answer takes top priority. Because a restriction is a property of the video itself, it is not hidden by another route's refusal or ordinary failure. If there are multiple restrictions, the first in route priority order (VISIONOS → IOS → ANDROID_VR → IOS_PRODUCER) is returned.
   - Next is the 403 returned for a `LOGIN_REQUIRED` refusal.
   - Next is a 502 originating from upstream HTTP 403/429. If 403-derived and 429-derived results are mixed, route priority order decides.
   - Otherwise, the first error in the same route priority order is returned.
   - Even if one route returns 404, if another route has a restriction, a `LOGIN_REQUIRED` 403, or a 502 originating from upstream HTTP 403/429, that one is returned.
   - If an unknown playability status (equivalent to a 502) and a 404 are mixed and neither of the prioritized errors above is present, the error from the route earlier in route priority order is returned.
     - If VISIONOS returns 404 and another route has an unknown status, it is a 404.
     - If VISIONOS has an unknown status and another route returns 404, it is a 502.

## Concurrency and wait time

- At most 12 player fetches run at once across the whole server; any excess waits its turn in an unbounded queue. A concurrency slot is held even during session resolution; background session fetching is separate from this limit.
  - The server itself imposes no queue-full rejection (such as a 503) and no upper bound on how long a fully received request may wait.
  - There is also no upper limit on the number of inbound connections (the limit depends on the OS and memory).
  - This is not per-caller rate limiting; it is a server-wide limit.
- The time limits around connections are as follows. An idle connection waiting for reuse is closed after 75 seconds, but because no request is being received on it, no 408 response is returned. A connection whose headers and body are not fully received within the limit is disconnected with a 408. The receive timeout applies to receiving itself and does not cut off queue waiting once reception is complete. Deadlines are checked at 5-second intervals, so disconnection can lag the deadline by up to that interval.

  | Target | Limit |
  |---|---|
  | Idle connection waiting for reuse | 75 seconds |
  | Header reception (both new and reused connections) | 80 seconds |
  | Reception overall, headers and body combined | 90 seconds |

- As long as other requests remain joined to the same round, a disconnecting request simply stops waiting and the round continues. A queued or in-progress upstream fetch is abandoned only when the last joined request disconnects.
- During cleanup of a disconnected round and the grace period, no new fetch for the same video is started and arriving requests wait (see [Concurrency limit](architecture.md#concurrency-limit)). Concurrent requests for the same video share one fetch round and receive the same payload (or the same error outcome) and the same `X-Cache` value. Compression and `X-Response-Time` are decided per request, and a request for which gzip generation fails is returned uncompressed. A request arriving after the round completes is normally answered from cache (it is fetched again in cases such as when a failure was not recorded), so its `X-Cache` can differ.
- For how priority execution and session resolution occupy slots, see [Concurrency limit](architecture.md#concurrency-limit).

## URL expiry and where to use URLs

- **Expiry**: the period given by the response's `expiresInSeconds` (always a number in a successful response). In a cached response, the value is from fetch time and the elapsed time is not subtracted, so it is not the remaining time. Once it has expired, call the API again.
- **Where to use them**: a URL is tied to the network used to fetch it (if fetched via a proxy, that proxy's egress IP). Trying to fetch it from a different network can result in a 403. Download from the same egress as at fetch time.
- **How to download**: fetch stream URLs with a **Range GET**
  (for example, `Range: bytes=0-`; this includes cases where a `206` is returned at the redirect destination).
  Some URLs can be fetched with a plain GET, but that is not guaranteed.
  Use a player / downloader that supports Range (ffmpeg, mpv, aria2, etc.).

## Quality and format availability

- The available qualities vary by video; a quality the source does not have will not appear in `streams`.
- Depending on the upstream response, only one of `video` / `audio` may be returned. If one group is missing, a completion fetch is attempted (see [Fetch routes](architecture.md#fetch-routes)), but if the group still cannot be completed, the result is returned as-is. That is not an error either, and the missing group is returned as an empty array (the key itself is not omitted). Callers should allow for either group being empty. A response in which both are empty is never returned; it is an error (see [Errors](#errors)).
- Only entries from upstream's adaptive-format list are returned, grouped by MIME type; combined formats are not separately fetched or included.

## When fields are null

- A field upstream did not provide is returned as `null`, rather than the key being omitted. `url` is always present.
- For numeric fields, a finite number, and a string that reads as a finite number, are returned as-is. Negative values and fractions are also returned as-is. Any form that reads as a number is accepted, including signs, fractions, exponent notation, leading zeros, surrounding whitespace, and hexadecimal, binary, and octal forms. Underscores are not accepted. An empty or whitespace-only string, a value that does not read as a number, a form that overflows to a non-finite value (`1e999`, etc.), and a non-finite number supplied by upstream as a numeric type all become `null`.
  - In ordering, a `null` height, fps, or bitrate is treated as 0, and negative values come after 0 (see [The two streams groups](#the-two-streams-groups)).

## Compatibility and retries

- The only fields returned are those listed in this document. Upstream information such as subtitles, chapters, thumbnails, and color space is not returned. Request headers other than the ones the server acts on (`Accept-Encoding`, `Expect`, those concerning the presence of a body or connection reuse, etc.) are ignored. Upstream fetching uses no cookies and no PO token, only a visitor identifier (see [Fetching with a session](architecture.md#fetching-with-a-session)).
- Unknown fields and unknown headers may be added to responses. Callers should ignore unknown fields and headers. Go by the status code for errors, not by the message wording (see [Errors](#errors)).
- Because failures are cached for a short period (see [Caching and state](#caching-and-state)), retrying the same video immediately after a 403, 404, or 502 may return the same error while the failure cache is in effect (`X-Cache: HIT` is an indication. The failure cache is per route, and the next result changes if it has expired, been discarded or deleted, or was not recorded). Leave some time before retrying. A 404 is also returned when the video does not exist or cannot be played, so retrying does not necessarily resolve it.

## Caching and state

For where state is kept and its effect on scaling, see [State and scaling](deployment.md#state-and-scaling); for details of the mechanism, see [Caches](architecture.md#caches). There are three caches: the **fetch-result cache**, which holds per-route fetch results; the **failure cache**, which holds per-route failures; and the **body cache**, which holds formatted response bodies. The points affecting callers are as follows.

- Fetch results are retained for the shorter of `CACHE_TTL_MS` in [Configuration](configuration.md) (see that document for the default) and the URL validity period reported by upstream. During that period, a repeat request for the same video skips upstream fetching, and a partially missing result may be returned as-is. The fetch-result cache and the body cache are kept separately, and either may be evicted before its expiry under the LRU and byte budgets. In that case, the response is reassembled or refetched even within the period (for the budget breakdown, see [State and limits](state-and-limits.md)).
- The **complete set** / **partial set** distinction in [Body cache retention](architecture.md#body-cache-retention) governs retention. The body of a complete set with no failed route is kept for the remaining URL and fetch-result cache period; the body of a complete set with a failed route, and of a partial set, is kept until the earlier of the fetch-result expiry and the end of the failure cache's remaining period. If there is a failed route but no failure record, the body is not stored, and a partial set with no failed route is kept from assembly time for the failure cache's usual period.
- A failure is generally cached for 15 seconds from the time it failed. The exceptions are the following two, both 60 seconds.
  - When both main routes return 404. Regardless of whether IOS succeeds, the main routes' failure records become 60 seconds, and if IOS fails, its record is also 60 seconds, with the expiries aligned to the latest one (because of this alignment, a record may be kept for more than 60 seconds from that route's own failure time. If the record that was hit had disappeared, it is recreated with the aligned expiry). The final fallback IOS_PRODUCER's failure record is not part of this alignment and is 15 seconds. However, if the final fallback itself returns an age restriction or region restriction, it is 60 seconds as below.
  - An age-restriction or region-restriction answer. That answer's failure record is 60 seconds (including an answer from the final fallback).
  A failure-cache entry may be evicted before its expiry under the LRU / byte budgets (for counts and budgets, see [State and limits](state-and-limits.md)). A failure whose full reason is larger than the entire budget is not recorded. A refusal that only hit the failure cache triggers neither a session-replacement retry nor background replacement (only new refusals do).
- When a route's fetch succeeds, that route's failure cache entry is deleted (including when it succeeds via a fetch-result cache hit).
- When background session replacement on a partial refusal completes, the failure-cache entry may be deleted and the next request may refetch. However, while a complete-set body is cached, responses come from that body and no refetch occurs. A complete-set body is discarded only on expiry, LRU / byte-budget eviction, or replacement by a newer body; completion of background replacement does not discard it (see [Body cache retention](architecture.md#body-cache-retention)).

## Terms of use

This API is not an official YouTube API. For the terms of use, see the [top-level README](../README.md#notes).

## Format selection rules

For details of which formats are returned, such as deduplication, DRC exclusion, and the format URL and MIME type conditions, see [Format selection rules](format-selection.md).
