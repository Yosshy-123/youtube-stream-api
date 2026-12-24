# API reference

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/api.md)

Given a video ID, this API returns the URLs of the adaptive streams it was able to fetch for that video, as JSON.

| Item | Details |
|---|---|
| Base URL | Substitute your deployment's URL (for example, `http://localhost:8080`) |
| Authentication | None |
| Protocol | HTTP/1.x |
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

To get the ID from a YouTube URL, take the 11-character ID from the URL
form you have and leave out any other parameters: the `v` parameter of
`https://www.youtube.com/watch?v=<id>`, or the path segment after the
host in `https://youtu.be/<id>`, and after `/shorts/`, `/live/`, or
`/embed/` in `https://www.youtube.com/shorts/<id>` and the like.

#### Request validation

- Only the origin form, `/api/stream?id=...`, is accepted as the request target. A request to an unknown path gets a 404 regardless of method (this includes a trailing slash, the absolute form (`http://host/api/stream?id=...`), and the asterisk form (`*`); CONNECT is the only exception and gets a 405, whatever the path). These outcomes apply to requests the HTTP parser accepts; a request the parser does not accept gets the parser's response instead (see the last two items in this list and [Errors](#errors)).
- Unknown query parameters are ignored. Exactly one `id=<11-character video ID>` parameter is required; a duplicated `id` and a percent-encoded `id` result in a 400.
- A method other than GET on the correct path (including HEAD and OPTIONS) gets a 405. A method other than GET on an unknown path gets a 404, not a 405 (CONNECT gets a 405, as above).
- Anything the HTTP parser cannot interpret as a request, such as an unrecognized method name, gets a 400; the connection is closed and the body is not JSON.
- For an `Expect` header the HTTP parser accepts as a `100-continue` expectation (letter case and following parameters or text do not by themselves cause rejection, and a duplicate header one of whose values is `100-continue` is also accepted), the server does not send a 100 response; it sends the final response (405, 200, etc.) directly and does not read the request body. CONNECT is answered 405 even with another `Expect` value.

The locale used when fetching is fixed to `hl=en` / `gl=US`. Values that can vary by locale, such as the title and audio track display names, come from this locale.

## Response

The following is an excerpt. An actual response contains the formats that were fetched, were still valid at assembly time, passed validation, and were not dropped by deduplication, DRC exclusion, or the format-URL / MIME-type rules, and the values may change between fetches. As a rule, a field with an unexpected type becomes `null` or falls back to another route's value. The exceptions are:

- In `duration`, `expiresInSeconds`, `size`, and `sampleRate`, an integer string is converted to a number.
- The container name is lowercased.
- `track` is `null` when `audioTrack` is not an object.
- A stated string video ID naming a different video fails the whole route as a different-video error, whatever the playability status (a non-string or empty ID is missing, not a mismatch). When the playability status is `OK`, a non-array list of adaptive formats fails the whole route as a no-usable-formats error.
- A wrongly typed playability status fails the whole route as an unknown-status error, unless the reason text classifies it as a restriction: age wording makes it an age restriction (403, judged first), and region wording a region restriction (404).
- Only on a route that is not for a different video, whose playability status is `OK`, and that has at least one usable format does a missing, wrongly typed, overflowing, or non-positive `expiresInSeconds` fail the whole route as a 502; on any other route the earlier classification decides and the value is not judged.
- A format whose URL or MIME type does not meet the conditions in [Format URL conditions](format-selection.md#format-url-conditions) is excluded as a whole.

The list above states whether individual formats are excluded or the whole route fails. No top-level, video, audio, or track key is omitted; a missing value is `null` (a group is an empty array).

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
| `title` | string \| null | Video title. Taken in [route priority order](architecture.md#terminology) (VISIONOS → IOS → ANDROID_VR → IOS_PRODUCER): among the routes still valid at assembly time, the first non-empty string is used unchanged (an empty, missing, or non-string value falls back to the next route; if no route states a non-empty title but one states an empty string, it is `""`; if all are missing or non-string, it is `null`) |
| `duration` | number \| null | Length in seconds. Falls back in the same route priority order as `title`; the first integer string that reads as a finite number is used (negative values included. A value in any other form, and a form that overflows to a non-finite value, count as missing, so the next route's value is used instead. If all are missing, it is `null`) |
| `expiresInSeconds` | number | The smallest validity period, in seconds, reported by the surviving routes, each at its own fetch time. Always a number in a successful response. See below for details |
| `streams` | object | Stream list (the two groups below) |

#### expiresInSeconds

- When multiple fetch routes are merged, this is the smallest value reported by the routes still valid at assembly time.
- Playability is judged first. Only on a route that is not for a different video, whose playability status is `OK`, and that has at least one usable format does a missing, wrongly typed, overflowing, or non-positive `expiresInSeconds` make that route fail as a 502, with that route's formats not included; on any other route the earlier classification decides and the value is not judged. It is never `null` in a successful response.
- In a cached response, the value from fetch time is returned and the elapsed time is not subtracted, so it is not the remaining time, and the remaining time cannot be worked out from the response. Fetch again shortly before using the URLs if they must still be valid at that point.
- A route whose validity window (fetch time plus this value) had already ended by assembly time is excluded rather than counted as a fetch failure, and that route's formats are not included. If the remaining routes can produce a response, a partial result is returned; if every route that responded is excluded and no tried route failed, the result is a 502; if a failed route is also present, that route's answer is returned instead (for how exclusion affects fallback-route triggering and the next request, see [Excluding expired routes](architecture.md#excluding-expired-routes)).

### The two `streams` groups

Video and audio are returned separately. Combine `video` and `audio` for playback or saving. Both the `video` and `audio` keys are present even when the corresponding group is empty, returned as an empty array (a response in which both are empty is never returned; it is an error. See [Errors](#errors)).

| Group | Contents | Order |
|---|---|---|
| `video` | Entries whose MIME type is `video/*`. Combine with `audio` for playback | Best quality first (height → fps → bitrate). A `null` height, fps, or bitrate counts as 0, so such entries rank alongside 0 values: after positive values and before negative ones. **The first entry is the best by this criterion** |
| `audio` | Entries whose MIME type is `audio/*` (including language tracks and surround audio, as far as they could be fetched) | The **leading group** comes first, followed by the non-default tracks, track by track. Within the leading group, entries marked `isDefault: true` come first in descending bitrate order, followed by audio with no track information in descending bitrate order. Tracks are ordered by the highest bitrate among their non-default entries, descending; ties keep the order in which the tracks first appear among the non-default entries. Within a track, entries are in descending bitrate order. A `null` bitrate counts as 0, and a negative bitrate comes after 0. Entries still tied after all of the criteria above (for audio, after the leading-group / track grouping and the bitrate comparison within it) keep route priority order, then order of appearance in the upstream response, except that a regular version replacing a DRC copy keeps the DRC copy's position. **If there is an entry marked `isDefault: true`, the first entry is the best of those**; if not, it is the best audio with no track information, and if the leading group is empty, it is the best of the non-default tracks |

A **track-complete route** is a route that returns a set of formats including language tracks (VISIONOS, or IOS when VISIONOS fails or for single-group completion). For complete-set purposes the **track source** is whichever of VISIONOS and IOS, among the routes tried in that round, is still valid at assembly time with both groups; a VISIONOS valid with only one group does not block a whole IOS ([Terminology](architecture.md#terminology)). Even on success, not all language tracks are guaranteed to be present. Tracks upstream does not return, formats excluded by deduplication, DRC exclusion, or the format URL / MIME type conditions, and tracks present only on a route that was not tried, failed, or was excluded as expired are missing. Surround audio, when obtained, has no track information in current upstream responses and therefore comes after the default track's audio when there is any; when there is no default-track audio, audio with no track information, surround included, can be the first entry (see the ordering in the table above); grouping follows the upstream adaptive list and MIME type, and the code does not separately verify that a `video/*` entry has no audio or an `audio/*` entry has no video. For details of deduplication and track grouping, see [Deduplication and audio tracks](format-selection.md#deduplication-and-audio-tracks).

### Video fields (video)

| Field | Type | Description |
|---|---|---|
| `itag` | number \| null | Number identifying the format |
| `quality` | string \| null | Quality label (for example, `1080p60`, `720p`). It is `null` when upstream does not provide it as a string, and it is not derived from the height or anything else |
| `container` | string | Container format (for example, `mp4`, `webm`). This is the MIME subtype, lowercased, so other values are possible |
| `codecs` | string \| null | Codec (for example, `avc1.64002A`, `vp9`). For how `codecs=` is read from the MIME type, see [Format URL conditions](format-selection.md#format-url-conditions) |
| `width` | number \| null | Width (px) |
| `height` | number \| null | Height (px) |
| `fps` | number \| null | Frame rate |
| `bitrate` | number \| null | Bitrate (bps) |
| `size` | number \| null | File size (bytes) |
| `url` | string | Stream URL (with an expiry) |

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
- Even when `track` is present, any of `id` / `label` / `isDefault` whose upstream value is missing or of the wrong type (`id` and `label` are strings, `isDefault` is a boolean) is `null`. Even if `id` is missing, an entry with `isDefault: true` still counts as the default track and is placed at the front of the leading group. An entry whose upstream `audioTrack` is not an object (a string, number, array, `null`, etc.) is treated as having no track information, with `track: null`, and goes in the leading group after the default track. For details, see [Missing track information](format-selection.md#missing-track-information).

## Usage examples

The shell examples below use `curl` and `jq`; the first also uses
`ffmpeg`. Install whichever of those tools an example you run needs.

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
entries of one track are ordered by descending bitrate within their
default / non-default group, so pick the highest-bitrate match rather than
the first (the `max_by` below resolves ties to the last match and does not
consider container or codecs). Replace `en.4` with a track ID from the response.

```bash
curl --fail -sS "http://localhost:8080/api/stream?id=aqz-KE-bpKQ" |
  jq -er '[.streams.audio[] | select(.track.id == "en.4")] | max_by(.bitrate // 0) | .url // empty'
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
| `Connection` | The HTTP server sets `keep-alive` or `close` depending on whether the connection can be reused (always `close` in responses to CONNECT and to requests declaring a body — any `Transfer-Encoding`, or a `Content-Length` other than absent, empty or all zeros; the body is never read). When reuse is possible, `Keep-Alive: timeout=75` is also present |
| `Content-Encoding` | `gzip` when gzip-compressed. See below for details |
| `Vary` | Always `Accept-Encoding` |
| `X-Content-Type-Options` | Always `nosniff` |
| `Allow` | `GET` in 405 responses |

### X-Cache

- `HIT`: no route was fetched again for this request; every answer came from a cache.
  - This covers not only the fetch-result cache but also responses from the failure cache (see [Caching and state](#caching-and-state)). A body-cache hit is also a `HIT`.
  - Whether a session was fetched does not affect this. A round in which a new player fetch occurred is a `MISS` even if session resolution returned no session and the fetch was attempted without one (a round answered from cache alone does not resolve a session at all and is a `HIT`).
- `MISS`: at least one new fetch occurred. If only part came from cache and the rest was fetched again, it is a `MISS`.
  - Input errors (400, unknown-path 404, 405) are always a `MISS` (in responses from the HTTP parser, this header itself is absent).
  - For a 500, it is a `HIT` if the response could be decided from cache alone, and a `MISS` otherwise. The same applies to a response returned uncompressed because gzip generation failed.

### Content-Encoding (gzip)

- Only responses that passed path, method, and `id` validation are eligible for compression (a 400, 404, or 405 turned away by validation is not compressed).
- If the request's `Accept-Encoding` accepts gzip, an eligible response of 1,024 bytes or more is returned as `gzip`.
- One exception is a body-cache hit where the counted size of the uncompressed and gzipped forms together exceeds the entire body-cache budget: the gzipped form is not retained, and later hits that accept gzip are served the uncompressed body without compressing it again.
- With `gzip;q=0`, it is not compressed.
- `*` is treated as accepting gzip (with `*;q=0`, it is not compressed), but if `gzip` is specified explicitly, that takes precedence over `*` (for example, `gzip;q=0, *` does not compress, and `gzip, *;q=0` does).
- If the same token is repeated, the last specification takes precedence.
- Token names and the q parameter name are case-insensitive, and Unicode whitespace around token and parameter names is ignored (`GZIP;Q=0` is the same as `gzip;q=0`).
- A q value is read only in the RFC qvalue form: `0` or `1`, optionally followed by a dot and up to three digits, with the digits after `1` all zero (Unicode whitespace around `=` is allowed, for example `q = 0`). A positive qvalue means acceptance; zero and any other q spelling (such as `q=2`, `q=.5`, `q=0.0001`, `q=abc`, or a q parameter with no value) mean that entry is not accepted, exactly as `q=0` does. Parameters other than q are ignored, and if there are multiple q parameters, the last one decides. A header containing a double-quote character anywhere is not judged at all and the response is returned uncompressed.
- If gzip generation fails, the original body is returned uncompressed. This applies alike to a successful response, a body-cache hit, and an error response, and the `X-Cache` value does not change. The exception is a body-cache hit waiting for the gzipped form: if that body's deadline passes or a newer body replaces it during the wait, the request falls through to a round instead, whether compression succeeded or failed. Gzip generation for the body cache is retried on a later hit of the same stored body, unless the gzipped form was dropped as over-budget.

## Errors

On error, `{"error": "message"}` is returned together with the status code (for HEAD, the body is not sent, per the HTTP specification).

**The wording of error messages is not part of the contract.** Go by the status code. Only when a playability error is the one returned to the caller does the message carry the upstream reason text (`reason` and `subreason` joined, with empty, Unicode-whitespace-only, and non-string parts dropped), or, if upstream gave no such reason text, `playability: <status>` (`playability: unknown` if the status is empty, Unicode-whitespace-only, or not a string). Other errors carry this server's own wording. The 500 message is fixed.

| Status | Meaning |
|---|---|
| 400 | `id` is missing or malformed. Anything that cannot be interpreted as a request, such as a method name the HTTP parser does not recognize, is also a 400 and the connection is closed (in that case the body is not in `{"error": ...}` form) |
| 403 | Upstream refused the fetch due to bot detection or similar (a `LOGIN_REQUIRED` not classified as an age or region restriction; this does not mean logging in would make the fetch succeed), or the video cannot be fetched due to an age restriction. Returned only when no route that was tried produced a usable response. See below for details |
| 404 | Unknown path (404 regardless of method; CONNECT is a 405; a request the HTTP parser does not accept gets the parser's response instead), or the video is confirmed gone or region-restricted, or every failed route returned 404 when a success excluded as expired is also present. See below for details |
| 405 | A method other than GET on the correct path, and CONNECT (405 regardless of the path, for a request the HTTP parser accepts) |
| 408 | The request was not fully received before the receive timeout and no final response had yet been sent (the body is not in `{"error": ...}` form). A response sent before a declared body has fully arrived closes the connection instead |
| 417 | The HTTP parser rejected the `Expect` header (a response from the HTTP parser; the body is not in `{"error": ...}` form). A `100-continue` expectation is not rejected merely for letter case or following parameters or text, and CONNECT is answered 405 even with another `Expect` value |
| 431 | The request line and headers together exceeded the limit of 16 KiB (16,384 bytes) — the same header-size limit that applies to upstream responses (see [State and limits](state-and-limits.md)) (a response from the HTTP parser; there is no body) |
| 500 | Internal server error |
| 502 | An upstream connection error, etc. See below for details |

If anything could be fetched, even partially, the response is a 200, and a route-level internal error is hidden in that partial result when another route produced a usable response (except when all routes that responded were excluded as expired at assembly time and no tried route failed, which is a 502; if a failed route is also present, that route's answer is returned). An internal error while assembling or serializing the response is a 500.

### When you get 404

- An unknown path (404 even for methods other than GET. CONNECT is a 405 instead, for a request the HTTP parser accepts).
- The video is confirmed gone, is classified as region-restricted, or every failed route returned 404 when a success excluded as expired is also present (for example, VISIONOS responded with both groups but had expired by assembly time and ANDROID_VR returned 404, with IOS not tried).
  - A known unplayable status (`UNPLAYABLE`, `ERROR`, `LIVE_STREAM_OFFLINE`) on an adaptive route is a 404 for that route, unless restriction wording classifies it as an age restriction (403) or a region restriction (404) (see [Fetch routes](architecture.md#fetch-routes) for the exact conditions). Outside the cases above, a single route's 404 is not by itself the answer: the video is confirmed gone only when both main routes and IOS all return 404.
  - Even if both main routes return 404, the fallback route IOS is tried once before the video is confirmed gone (the final fallback IOS_PRODUCER is not tried once it is). The long failure window applies only to adaptive routes that returned 404, and they apply whenever both main routes return 404, whether or not IOS succeeds; an IOS failure that is not a 404 keeps its own period, apart from the restriction exception below (see [Caching and state](#caching-and-state)).
  - When no tried route produced a usable response, an age-restriction answer on another route takes priority over a 404: the result is 403, not 404 ([Decision priority](#decision-priority)).
  - An unknown playability status is not itself a 404 but an ordinary fetch failure equivalent to a 502 (restriction wording in the reason classifies it as a restriction instead, age first). Because it is not a refusal, it is not subject to session replacement, and in cooldown counting it does not count as a refusal; but the conditions for triggering fallback routes, single-group completion, and the final fallback are the same as for an ordinary failure (see [Retry on refusal](architecture.md#retry-on-refusal) and [Fetch routes](architecture.md#fetch-routes)).

### When you get 403

- Upstream refused the fetch due to bot detection or similar (a `LOGIN_REQUIRED` not classified as an age or region restriction).
- The video was classified as age-restricted (see [Fetch routes](architecture.md#fetch-routes) for the exact conditions). An age restriction is returned as 403 only when no route that was tried produced a usable response: if another route responds and is still valid at assembly time, the result is a 200 partial result, and when both main routes answer with an age restriction, IOS and IOS_PRODUCER are not tried at all. When several routes fail and no tried route produced a usable response, an age-restriction (or region-restriction) answer takes top priority in deciding the status returned (see [Decision priority](#decision-priority)).
  - A 403 due to an age restriction is not a refusal: it does not trigger session replacement, fallback routes, single-group completion, or the final fallback, and it is excluded from cooldown counting. The same applies to a region restriction (404), with the single exception of the one IOS attempt when both main routes return 404. If one main route returns a restriction and the other a new refusal, the restriction also suppresses the foreground session-replacement retry of that sibling refusal and IOS takeover for it; background replacement is still attempted for that sibling refusal ([Background replacement](architecture.md#background-replacement)), and the single refusal does not start the cooldown. For the failure-cache period, see [Caching and state](#caching-and-state).

### When you get 502

- An upstream connection error (a transient failure, a timeout, etc.).
- An upstream HTTP error. Redirects (3xx) are not followed and count as a fetch failure for that route. (A redirect during session fetching is a session-fetch failure; it does not itself become a 502. The player fetch then proceeds with whatever session resolution returns: the chosen slot's session, a substitute session, an existing session returned past its expiry while a refresh is attempted, and kept in use if that refresh fails, or no session; see [Fetching with a session](architecture.md#fetching-with-a-session).) A 101 response is also a fetch failure.
- The upstream response cannot be read as JSON, or is JSON but not an object.
- The response is for a different video than the one requested, whatever the playability status (if the video ID is missing from the response, `null`, empty, or not a string, it is not treated as a mismatch).
- A refusal via upstream HTTP 403/429 that ultimately fails is returned as a 502 (if a `LOGIN_REQUIRED` refusal also occurred, see [Decision priority](#decision-priority) for which one wins).
  - HTTP 403 and 429 are both refusals and are subject to cooldown counting and background session replacement. The short-interval session-replacement retry applies to new refusals (`LOGIN_REQUIRED` and upstream HTTP 403); upstream HTTP 429 is not retried. For the full retry conditions, see [Retry on refusal](architecture.md#retry-on-refusal).
- The following are also treated as a fetch failure for that route (equivalent to a 502).
  - Upstream said the video is playable but there is not a single usable format
  - On a route that is not for a different video, whose playability status is `OK`, and that has at least one usable format, `expiresInSeconds` is missing, has the wrong type, is non-positive, or uses an overflowing form (on any other route the earlier classification decides and the value is not judged)
  - In a 200 response to a player fetch, the upstream content encoding is neither a single gzip nor absent, empty (including Unicode whitespace only), or `identity` (decoding supports a single gzip only, ignoring the case of the encoding name and surrounding Unicode whitespace; anything else is unsupported. In a non-200 response, status handling takes precedence, and during session fetching this counts as a session-fetch failure. See [Upstream connections and state](architecture.md#upstream-connections-and-state))
  - An unknown playability status (an ordinary fetch failure, not a refusal; the status returned is 502)
  - The upstream response headers or body exceed an internal limit, or the total decoded bytes during fetching exceed the limit (see [State and limits](state-and-limits.md) for the values)
- A route whose validity period had elapsed by the time the response was assembled is excluded rather than counted as a fetch failure (the conditions for triggering fallback routes, single-group completion, and the final fallback do not change); if the remaining routes can produce a response, a partial result is returned, and a 502 is returned only if every route that responded is excluded and no tried route failed; if a failed route is also present, that route's answer is returned instead.

### Decision priority

1. A response from the HTTP parser (400, 408, 417, 431), if one is returned, takes top priority. Input validation runs in this order: invalid path (404) → invalid method (405) → missing or malformed `id` (400). For example, a POST to an invalid path gets a 404, not a 405 (CONNECT is the exception and gets a 405 regardless of the path).
2. When no route that was tried produced a usable response, the status returned to the caller is chosen in the following priority order. Routes that were not tried (for example, IOS and IOS_PRODUCER when both main routes answer with a restriction) play no part in this choice.
   - An age-restriction or region-restriction answer takes top priority. Because a restriction is a property of the video itself, it is not hidden by another route's refusal or ordinary failure. If there are multiple restrictions, the first in [route priority order](architecture.md#terminology) is returned.
   - Next is the 403 returned for a `LOGIN_REQUIRED` refusal.
   - Next is a 502 originating from upstream HTTP 403/429. If 403-derived and 429-derived results are mixed, route priority order decides which error is returned.
   - Otherwise the result is a 502, subject to the internal-error rule below. A mix of failures — a 404 together with an unknown status, a connection error, or any other failure — is a 502, not a 404. A 404 for the video itself is returned only when every route that was tried returned 404 — the confirmed-gone case above, where both main routes and IOS all did — or when every failed route returned 404 when a success excluded as expired is also present; a region restriction is the restriction case at the top of this list.
   - An internal error (a route failure with no status of its own) ranks below every known status above: it is returned as a 500 only when no known status other than 404 is present, and when another route produces a usable response it is hidden in the 200 partial result.

## Concurrency and wait time

- At most 12 player fetches run at once across the whole server; any excess waits in an unbounded queue. A concurrency slot is held even during initial session resolution inside a player job; background session fetching is separate from this limit, and the session fetch for a foreground replacement waits outside a limiter job.
  - The server itself imposes no turning requests away because the queue is full (such as with a 503) and no upper bound on how long a fully received request may wait.
  - There is also no upper limit on the number of inbound connections (the limit depends on the OS and memory).
  - This is not per-caller rate limiting; it is a server-wide limit.
- The time limits around connections are as follows. An idle connection waiting for reuse is closed after the idle limit in the table below (the value also sent as `Keep-Alive: timeout` when reuse is possible), but because no request is being received on it, no 408 response is returned. A connection whose headers and body are not fully received within the limit, and for which no final response has yet been sent, is disconnected with a 408. A response sent before a declared body has fully arrived closes the connection instead. The receive timeout applies to receiving itself and does not cut off queue waiting once reception is complete. Deadlines are checked at 5-second intervals, so disconnection can lag the deadline by up to that interval.

  | Target | Limit |
  |---|---|
  | Idle connection waiting for reuse | 75 seconds |
  | Header reception (both new and reused connections) | 80 seconds |
  | Reception overall, headers and body combined | 90 seconds |

- As long as other requests remain joined to the same round, a disconnecting request simply stops waiting and the round continues. A queued upstream fetch is discarded only when the last joined request disconnects; an in-progress player fetch is also abandoned when its overall deadline passes, even if joined requests remain connected.
- During cleanup of a disconnected round and the grace period, no new fetch for the same video is started and arriving requests that enter a fetch round wait, unless that video's post-disconnection wait record was evicted at the count limit and no round is already waiting on it, in which case a new fetch can start before cleanup completes. A body-cache hit is normally answered without entering a round; the exception is a gzip-accepted hit waiting for the gzipped form of a body stored only uncompressed, which falls through to a round if the body's deadline passes or a newer body replaces it during the wait (see [Concurrency limit](architecture.md#concurrency-limit)). Concurrent requests for the same video normally share one fetch round and receive the same payload (or the same error outcome) and the same `X-Cache` value. Compression and `X-Response-Time` are decided per request, and a request for which gzip generation fails is returned uncompressed, apart from the gzip-wait fallthrough above. A request arriving after the round completes is normally answered from cache (it is fetched again in cases such as when a failure was not recorded), so its `X-Cache` can differ.
- For how priority execution and session resolution occupy slots, see [Concurrency limit](architecture.md#concurrency-limit).
- Set the client-side timeout with the queue wait and the serial retry / fallback time in mind: a request that is queued, or that goes through a retry and the fallback routes, legitimately takes far longer than a single upstream fetch, and the server sets no overall bound on the wait after receipt. A short client timeout therefore cuts off requests that would have completed; if you need a bound, pick one your caller can tolerate and treat a timeout as retryable later rather than as a verdict on the video.

## URL expiry and where to use URLs

- **Expiry**: the period given by the response's `expiresInSeconds` (always a number in a successful response). In a cached response, the value is from fetch time and the elapsed time is not subtracted, so it is not the remaining time, and the remaining time cannot be worked out from the response. Fetch again shortly before using the URLs, and call the API again once they have expired.
- **Where to use them**: a URL is tied to the network used to fetch it (if fetched via a proxy, that proxy's egress IP). Trying to fetch it from a different network can result in a 403. Download from the same egress as at fetch time.
- **How to download**: fetch stream URLs with a **Range GET**
  (for example, `Range: bytes=0-`; this includes cases where a `206` is returned at the redirect destination).
  Some URLs can be fetched with a plain GET, but that is not guaranteed.
  Use a player / downloader that supports Range (ffmpeg, mpv, aria2, etc.).

## Quality and format availability

- The available qualities vary by video; a quality the source does not have will not appear in `streams`.
- Depending on the upstream response, a response may contain entries in only one of the two groups — `video` entries with `audio` empty, or the reverse. If one group is missing, a completion fetch is attempted — except with a restriction answer, a confirmed-gone video, or expiry exclusion as the only reason (see [Fetch routes](architecture.md#fetch-routes)) — but if the group still cannot be completed, the result is returned as-is. That is not an error either, and the missing group is returned as an empty array (the key itself is not omitted). Callers should allow for either group being empty. A response in which both are empty is never returned; it is an error (see [Errors](#errors)).
- Only entries from upstream's adaptive-format list are returned, grouped by MIME type: `video/*` entries go in `video` and `audio/*` entries go in `audio`. The grouping follows the stated MIME type; the media contents themselves are not inspected.
- Choose formats by the properties you need (`height`, `fps`, `container`, `codecs`, `track`, and so on) rather than by hardcoding an `itag`: which itags a video has, and which of them a fetch returns, varies by video and by fetch.
- `size` and `bitrate` are the values upstream reports for the format. The server passes them through (subject to the type rules in [When fields are null](#when-fields-are-null)) and does not measure the stream itself, so treat them as upstream's figures when planning a download.

## When fields are null

- A field upstream did not provide is returned as `null`, rather than the key being omitted. `url` is always present.
- The string fields `title`, `quality`, `codecs`, and track `id` / `label` are returned as stated, empty values and values consisting only of whitespace of any kind included; only a value that is not a string becomes `null`. `container` is the lowercased MIME subtype, and `codecs` is extracted from the MIME type. A format whose `url` or MIME type does not meet the conditions in [Format URL conditions](format-selection.md#format-url-conditions) is excluded entirely instead.
- Numeric fields arrive in one form each. `itag`, `width`, `height`, `fps`, and `bitrate` arrive as JSON numbers and a finite number is returned as-is, negative values and fractions included; a string there becomes `null`. `duration`, `expiresInSeconds`, `size`, and `sampleRate` arrive as integer strings and only an integer string (digits, with an optional leading `-`) whose result is finite is read; a JSON number there becomes `null`, except `expiresInSeconds`, which is never `null` in a successful response and whose numeric form fails that route as a 502 (see above).
  - In ordering, a `null` height, fps, or bitrate is treated as 0, and negative values come after 0 (see [The two `streams` groups](#the-two-streams-groups)).

## Compatibility and retries

- The fields returned are those listed in this document. Upstream fetching may use a visitor identifier when a session is available (see [Fetching with a session](architecture.md#fetching-with-a-session)).
- Ignore unknown fields and unknown headers in responses. Go by the status code for errors, not by the message wording (see [Errors](#errors)).
- Because failures are cached for a short period (see [Caching and state](#caching-and-state)), retrying the same video immediately after a 403, 404, or 502 may return the same error while the failure cache is in effect (`X-Cache: HIT` is an indication. The failure cache is per route, and the route is fetched again and the next result can change if it has expired, been discarded after the recording round's final recording or deleted, or was not recorded). As a rule of thumb, wait at least a minute before retrying the same video after a 403, 404, or 502: that covers the usual failure-cache period and the long failure window for restriction answers and for adaptive routes returning 404 when both main routes do. A 404 is also returned when the video does not exist or cannot be played, so retrying does not necessarily resolve it.

## Caching and state

For where state is kept and its effect on scaling, see [State and scaling](deployment.md#state-and-scaling); for details of the mechanism, see [Caches](architecture.md#caches). There are three caches: the **fetch-result cache**, which holds per-route fetch results; the **failure cache**, which holds per-route failures; and the **body cache**, which holds formatted response bodies. The points affecting callers are as follows.

- Fetch results are retained for the shorter of `CACHE_TTL_MS` in [Configuration](configuration.md) (see that document for the default) and the URL validity period reported by upstream. During that period, a repeat request for the same video skips fetching the routes whose results are retained, and a partially missing result may be returned as-is; a failed route is fetched again once its failure record expires or is deleted and no stored body answers the request, as below. The fetch-result cache and the body cache are kept separately, and either may be evicted before its expiry under the LRU and counted-size budgets. If the body cache entry is gone but fetch results remain, the response is reassembled from them; if a fetch result is gone but the body remains, the stored body is still answered from and nothing is reassembled or refetched for it; missing routes are refetched only when no stored body answers the request — because the body is gone, or because a gzip-accepted hit waiting for the gzipped form fell through to a round when the body's deadline passed or a newer body replaced it during the wait — even within the period (for the budget breakdown, see [State and limits](state-and-limits.md)).
- The **complete set** / **partial set** distinction in [Body cache retention](architecture.md#body-cache-retention) governs retention. The body of a complete set with no failed route is kept for the remaining URL and fetch-result cache period; the body of a complete set with a failed route, and of a partial set, is kept until the earlier of the fetch-result expiry and the end of the failure cache's remaining period. If there is a failed route but no failure record, the body is not stored. A route excluded as expired at assembly time bounds the body by the failure cache's usual period from assembly — earlier when a failure record for that route is standing and lapses sooner — for complete and partial sets alike, and a partial set with no failed route is kept the same way, capped by the fetch-result cache expiry of the routes it was assembled from. A stored body is discarded only on expiry, LRU / counted-size-budget eviction, or replacement by a body from a later-started round; deletion of a failure record does not drop it before its deadline.
- A failure is generally cached for 15 seconds from the time it failed. The long failure window is 60 seconds, and it applies in the following two cases.
  - An adaptive route that returned 404 when both main routes returned 404. The main routes' failure records become 60 seconds regardless of whether IOS succeeds, and IOS's record does too only if IOS itself returned 404; each record expires 60 seconds after its own failure time. A failure-cache hit in such a round takes the same long window from its own failure time, while a record for that route and video with the same failure moment is still standing and unexpired; if no such record stands, none is recreated or revived. An IOS failure that is not a 404, and the final fallback IOS_PRODUCER's failure record, keep their own period — 15 seconds, unless the restriction case below applies.
  - An age-restriction or region-restriction answer. That answer's failure record is 60 seconds (including an answer from the final fallback).
  A failure-cache entry may be evicted before its expiry under the LRU / counted-size budgets (for counts and budgets, see [State and limits](state-and-limits.md)). A failure whose counted size ([Failure cache budget](architecture.md#failure-cache-budget)) is larger than the entire budget is not recorded; an entry already recorded for that route and video is left in place by such an attempt and can still be replayed until it expires, is evicted, or is deleted. A refusal that only hit the failure cache triggers neither a session-replacement retry nor background replacement (only new refusals do). Internal errors and local-resource failures are not recorded in the failure cache. If no earlier failure record stands and no stored body answers the request, the route is fetched again on the next request; an earlier failure record or a stored body that still stands applies as usual. A body over the whole body-cache budget is not stored.
- When a route's fetch succeeds, that route's failure cache entry from before or at that success's fetch time is deleted (for a fetch-result cache hit, that is the cached result's fetch time, not the hit time, so a newer failure record can remain).
- When background session replacement actually lands a different session and the failure-cache entry is still the exact record that round recorded, that entry is deleted, so a later round re-fetches that route. A body already stored is still answered from until its deadline, except for the gzip-wait case above, in which the request falls through to a round instead of being answered from the superseded body; the stored body itself is discarded only on expiry, LRU / counted-size-budget eviction, or replacement by a body from a later-started round (see [Body cache retention](architecture.md#body-cache-retention)).
