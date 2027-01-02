# API reference

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/api.md)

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
curl -q --noproxy '*' --max-time 90 --fail-with-body -sS "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
```

That prints the whole response, signed stream URLs included, to the
terminal: treat that output as a secret (see **Handling** under
[URL expiry and where to use URLs](#url-expiry-and-where-to-use-urls))
and do not leave it in shared terminal logs or CI output. The
`localhost` examples in this document bypass any proxy from the
environment (curl's `-q` also keeps it from reading `.curlrc`) and do
not follow redirects; a redirect answer is printed as-is with a zero
exit status, since `--fail-with-body` fails only on 4xx/5xx. The
90-second limit bounds the time, not the amount: the response body
is printed or read into memory without a size limit. If you
reach the server through a reverse proxy
or a redirect instead, drop those options.

To get the ID from a YouTube URL, take the 11-character ID (for example, the `v`
parameter of a watch URL, or the path segment after the host, `/shorts/`,
`/live/`, or `/embed/`) and leave out any other parameters.

#### Request validation

- Handler admission comes before input validation: at most 128 requests are handled at once, and a request arriving when all 128 slots are taken is answered 503 and its connection closes, even if its path is unknown, its method is not GET, or its `id` is missing or malformed — it does not get the 404, 405, or 400 below. The pre-routing answers bypass admission and keep top priority: CONNECT (405), an upgrade request (501), an unmet `Expect` (417), and a parser failure (400, 408, 431). See [Decision priority](#decision-priority) and [Concurrency and wait time](#concurrency-and-wait-time).
- Only the origin form, `/api/stream?id=...`, is accepted. An unknown path gets a 404 regardless of method (including a trailing slash, the absolute form, and the asterisk form `*`). CONNECT gets a 405 and an upgrade request (WebSocket, h2c, and the like) a 501, whatever the path or method. A request the HTTP parser does not accept gets a 400, 408, or 431 (see [Errors](#errors)).
- Unknown query parameters are ignored, a percent-encoded `id` name among them. Exactly one plainly spelled `id` parameter is required; a duplicated `id` and a percent-encoded `id` value result in a 400.
- A method other than GET on the correct path (including HEAD and OPTIONS) gets a 405.
- Only a lone `Expect: 100-continue` value is accepted (letter case does not matter): no 100 response is sent, the final response is sent directly without reading the request body, and on HTTP/1.1 the connection is closed after that response. Any other `Expect` value gets a 417 and the connection is closed. CONNECT and upgrade requests keep their 405 and 501 answers whatever the `Expect` value. A request pipelined behind a closing response already queued on the connection is discarded unanswered, whatever its kind, and the connection closes after that response.
- A declared request body is never read and does not by itself change the status: any `Transfer-Encoding` header, or a `Content-Length` that is neither absent nor all zeros, declares one, and the connection closes after the response. `Host` is not judged: its absence or value does not affect routing or the status, apart from requests the HTTP parser does not accept.

The locale used when fetching is fixed to `hl=en` / `gl=US`, so values that can vary by locale, such as the title and audio track display names, come from this locale.

## Response

The following is an excerpt; the formats included and their values may change between fetches.

```json
{
  "id": "aqz-KE-bpKQ",
  "title": "Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film",
  "duration": 635,
  "expiresInSeconds": 21600,
  "isLive": false,
  "hlsManifestUrl": "https://manifest.googlevideo.com/api/manifest/hls_variant/.../file/index.m3u8",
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
| `title` | string \| null | Video title, taken from the first route still valid at assembly time in [route priority order](architecture.md#terminology) that states a non-empty string, used unchanged; `""` if only an empty string is stated, `null` if none is |
| `duration` | number \| null | Length in seconds, falling back in the same order as `title` to the first route that states a usable value; a stated 0 or negative value is returned as stated and does not fall back to a later route, and `null` if no route states a usable value |
| `expiresInSeconds` | number | Validity period in seconds |
| `isLive` | boolean | `true` when any route still valid at assembly time states `videoDetails.isLive` as the boolean `true`; a missing, `false`, or non-boolean value states no live broadcast, so `false` for a regular video and for a broadcast that has ended, and one route stating `true` decides it over another route stating none |
| `hlsManifestUrl` | string \| null | HLS manifest URL stated by the first route still valid at assembly time in route priority order that states a usable one, judged by the same [format URL conditions](format-selection.md#format-url-conditions); `null` when none does. Live playback uses this manifest |
| `streams` | object | Stream list (the two groups below) |

#### expiresInSeconds

- When multiple routes are merged, this is the smallest value reported by the routes still valid at assembly time. It is never `null` in a successful response.
- The value is as reported at fetch time and elapsed time is not subtracted, cached or not, so it is not the remaining time. Fetch again shortly before using the URLs if they must still be valid then.
- A route must state it as a positive integer string; any other form, or a non-positive value, fails that route as a 502. That is separate from excluding a route whose stated window had ended by assembly time.
- A route whose validity window had ended by assembly time is excluded and its formats are not included; the remaining routes answer if they can (see [Excluding expired routes](architecture.md#excluding-expired-routes)).

### The two `streams` groups

Video and audio are returned separately; combine `video` and `audio` for playback or saving. Both keys are present even when a group is empty (an empty array); a response with both empty is never returned (see [Errors](#errors)).

| Group | Contents | Order |
|---|---|---|
| `video` | Entries whose MIME type is `video/*` | Best quality first (height → fps → bitrate); a `null` or negative height, fps, or bitrate counts as 0, so the two tie. **The first entry is the best by this criterion** |
| `audio` | Entries whose MIME type is `audio/*`, including language tracks and surround audio as far as they could be fetched | The **leading group** first (`isDefault: true` entries in descending bitrate order, then audio with no track information in descending bitrate order), then the non-default tracks, ordered by each track's highest bitrate (ties by the track's first appearance among the fetched formats, including a DRC copy later displaced by its plain copy), in descending bitrate order within a track; non-default entries with track information but neither a non-empty `id` nor a non-empty `label` form a single group for this ordering, while such `isDefault: true` entries sort within the leading group by bitrate alone, and a `null` or negative bitrate counts as 0, so the two tie. **If there is an `isDefault: true` entry, the first entry is the best of those**; otherwise it is the best audio with no track information, or, if the leading group is empty, the best non-default-track entry |

Not all language tracks are guaranteed even on success: tracks only on a route that was not tried, failed, or was excluded as expired are missing. Audio stating no track information (`track: null`) — the shape surround audio is expected in, though surround is not identified as such and not every `track: null` entry is surround — follows the default track's audio when there is any and can head the list when there is none. See [Deduplication and audio tracks](format-selection.md#deduplication-and-audio-tracks).

### Video fields (video)

| Field | Type | Description |
|---|---|---|
| `itag` | number \| null | Number identifying the format |
| `quality` | string \| null | Quality label (for example, `1080p60`, `720p`); `null` when upstream does not provide it as a string, and not derived from the height |
| `container` | string | Container format (for example, `mp4`, `webm`): the MIME subtype, lowercased, so other values are possible |
| `codecs` | string \| null | Codec (for example, `avc1.64002A`, `vp9`), read from the MIME type (see [Format URL conditions](format-selection.md#format-url-conditions)) |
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
| `container` | string | Container format (for example, `mp4`, `webm`): the MIME subtype, lowercased, so other values are possible |
| `codecs` | string \| null | Codec (for example, `mp4a.40.2`, `opus`); see [Format URL conditions](format-selection.md#format-url-conditions) |
| `bitrate` | number \| null | Bitrate (bps) |
| `sampleRate` | number \| null | Sample rate (Hz) |
| `size` | number \| null | File size (bytes) |
| `track` | object \| null | Audio track information |
| `url` | string | Stream URL (with an expiry) |

#### track

- For a video with multiple tracks, this holds the track ID, display name, and whether it is the default, in the form `{ "id": "en.4", "label": "English original", "isDefault": true }`.
- It is `null` for entries stating no track information, whatever they carry; surround audio is not identified as such.
- When `track` is present, any of `id` / `label` / `isDefault` whose upstream value is missing or of the wrong type (`id` and `label` are strings, `isDefault` is a boolean) is `null`. See [Missing track information](format-selection.md#missing-track-information).

## Usage examples

The first three shell examples in this section require bash (the first uses herestrings, the next two `pipefail`), and each example requires the tools it names; a `curl` too old for `--fail-with-body` (before 7.76) cannot run the endpoint example above or the README example as written. Their `curl --fail` fails only on 4xx/5xx, so a 3xx answer's body is read as the response, as in the endpoint example above; the JavaScript and Python examples in the README reject a redirect instead.

### Save as MP4 (no re-encoding)

Passing the first AVC MP4 video and the first AAC MP4 audio with no track information or from the default track to ffmpeg combines them into a single file with no re-encoding; the `-map` options take the first video stream of the first input and the first audio stream of the second, so a stray extra track in either container is not picked instead. This requires `curl`, `jq`, and an ffmpeg build that can fetch the returned URLs with Range requests; if yours cannot, download each stream first (see [Download one stream with a Range GET](#download-one-stream-with-a-range-get)). The AVC condition keeps the result widely playable; higher-resolution MP4 entries can carry other codecs. It works only when both are present. The `-loglevel quiet` keeps ffmpeg from logging the signed URLs (its default log prints each input URL in full, including on failure); the cost is that ffmpeg also prints no diagnostics when it fails. The signed URLs also appear in the process list while ffmpeg runs, as command-line arguments; `-loglevel quiet` does not hide them there. An `FFREPORT` setting in the environment also writes the full command line, signed URLs included, to its report file despite `-loglevel quiet`; unset it if that file is not a safe place for them. Each `-protocol_whitelist https,tls,tcp,httpproxy` limits that input, including any redirect it follows, to HTTPS (with its TLS/TCP transports, and the `http_proxy` proxy when that is set); it does not limit which HTTPS host is contacted. The example runs in a subshell that starts with `set +x`, so shell tracing does not print the expanded signed URLs, and `set -eu` and the variables holding the response and the signed URLs do not remain in your interactive shell. A failure partway leaves a partial `movie.mp4` (or the previous file, when ffmpeg fails before writing); check the exit status before trusting the file. ffmpeg reads `http_proxy` from the environment (not `https_proxy` or `HTTPS_PROXY`) for these inputs, so if that names a different egress than the one the server fetched through, the download can fail with 403; align it with the server's egress, or unset it when a direct connection is that egress; a `no_proxy` entry matching the download host bypasses that proxy and changes the egress the same way. Neither download in this example bounds a stalled transfer or the amount transferred: if a connection stops delivering data without closing, ffmpeg waits until you interrupt it, and a stream that keeps delivering keeps writing until it ends or you interrupt it.

```bash
(
  set +x
  set -eu
  JSON=$(curl -q --noproxy '*' --max-time 90 --fail -sS "http://localhost:8080/api/stream?id=aqz-KE-bpKQ")
  V=$(jq -er '[.streams.video[] | select(.container == "mp4" and (.codecs // "" | startswith("avc1")))][0].url // empty' <<<"$JSON")
  A=$(jq -er '[.streams.audio[] | select(.container == "mp4" and (.codecs // "" | startswith("mp4a")) and (.track == null or .track.isDefault == true))][0].url // empty' <<<"$JSON")
  ffmpeg -hide_banner -loglevel quiet -y -protocol_whitelist https,tls,tcp,httpproxy -i "$V" -protocol_whitelist https,tls,tcp,httpproxy -i "$A" -map 0:v:0 -map 1:a:0 -c copy movie.mp4
)
```

### Get a specific quality

Pick from `streams.video` the entry whose `height` is the value you want; among entries with the same height, the earlier one is the higher quality. The `-e` flag makes `jq` fail, printing nothing, instead of printing `null` when no entry matches, and `pipefail` (bash) keeps a curl failure from being hidden behind jq's success. This example and the next print a signed URL to standard output, so treat that output as a secret (see **Handling** under [URL expiry and where to use URLs](#url-expiry-and-where-to-use-urls)).

```bash
( set +x; set -o pipefail
  curl -q --noproxy '*' --max-time 90 --fail -sS "http://localhost:8080/api/stream?id=aqz-KE-bpKQ" |
    jq -er '[.streams.video[] | select(.height == 1080)][0].url // empty' )
```

### Select a language track

Select by the track ID or label you want. The same track ID can appear in both the leading group and the non-default tracks when `isDefault` differs, so pick the highest-bitrate match rather than the first. Replace `en.4` with a track ID from the response. A `null` or negative `bitrate` counts as 0 in that comparison, and a tie keeps the earlier entry.

```bash
( set +x; set -o pipefail
  curl -q --noproxy '*' --max-time 90 --fail -sS "http://localhost:8080/api/stream?id=aqz-KE-bpKQ" |
    jq -er --arg id 'en.4' '[.streams.audio[] | select(.track.id == $id)] | to_entries | max_by([(if .value.bitrate > 0 then .value.bitrate else 0 end), -.key]) | .value.url // empty' )
```

### Download one stream with a Range GET

With the URL of one entry in `URL`, taken from the response rather
than typed or pasted on the command line, where it would stay in
shell history (see
[URL expiry and where to use URLs](#url-expiry-and-where-to-use-urls)).
`-q` keeps curl from reading `.curlrc`, and `-g` keeps curl
from expanding `{}` or `[]` in the URL into several requests. `--proto =https` binds the initial URL to HTTPS as well, and
`--proto-redir =https` keeps a redirect from dropping to plaintext;
neither binds which host a redirect goes to, so a redirect to an
unexpected host is still followed. The URL still appears in the
process list while curl runs, as with the ffmpeg example above. A
`206` partial response is a successful exit for curl, so check the
downloaded byte count against the entry's `size` (when it is not
`null`) before treating `stream.part` as complete. `-o` overwrites
an existing `stream.part` once data arrives, and a failed request
can leave the old file or a partial download behind, so do not
keep a finished download under that name, and do not treat the
file as complete unless curl succeeded. curl reads `https_proxy`, `HTTPS_PROXY`, `all_proxy`, and `ALL_PROXY` from the environment for this download; as with ffmpeg, they must name the egress the server fetched through (or be unset when a direct connection is that egress), or the download can fail with 403; a `no_proxy` or `NO_PROXY` entry matching the download host (including `*`) bypasses that proxy and changes the egress the same way. As with the ffmpeg
example, neither a stalled transfer nor the amount transferred is bounded: if the connection
stops delivering data without closing, curl waits until you
interrupt it, and a stream that keeps delivering keeps writing until it ends or you interrupt it:

```bash
curl -q -g --fail -L --proto =https --proto-redir =https -H 'Range: bytes=0-' -o stream.part -- "$URL"
```

## Response headers

The main headers on responses generated by this server are listed below, including the pre-routing answers (CONNECT's 405, 501, 417, and parser failures), which carry the same generated JSON headers and always close the connection. A conditional header is present only when its stated condition is met.

| Header | Description |
|---|---|
| `Content-Type` | Always `application/json; charset=utf-8` |
| `Content-Length` | Always present (when compressed, the byte count after compression) |
| `Cache-Control` | Always `no-store`, so intermediaries and browsers do not store the response with its expiring URLs |
| `X-Cache` | `HIT` / `MISS` |
| `X-Response-Time` | Server-side processing time (for example, `212.4ms`, to one decimal place) |
| `Date` | Always present (response date and time) |
| `Connection` | `keep-alive` or `close`, depending on whether the connection can be reused; always `close` for CONNECT, upgrade requests, an `Expect` value that gets a 417 or a lone `100-continue` on HTTP/1.1, parser failures, requests declaring a body (the body is never read), and a 503 admission turnaway. When reuse is possible, `Keep-Alive: timeout=75, max=128` is also present |
| `Content-Encoding` | `gzip` when gzip-compressed |
| `Vary` | Always `Accept-Encoding` |
| `X-Content-Type-Options` | Always `nosniff` |
| `Allow` | `GET` in 405 responses |

### X-Cache

- `HIT`: the body cache answered, or every route result used came from the fetch-result or failure cache with no route fetched again for this request; an expired-only 502 and a payload-assembly 500 on such results are `HIT` too.
- `MISS`: anything else: at least one new fetch occurred, the request is an input error (400, unknown-path 404, 405, 408, 417, 431, 501), an admission turnaway (503), or an internal error other than payload assembly occurred.

### Content-Encoding (gzip)

- If `Accept-Encoding` accepts gzip, a body of 1,024 bytes or more is returned as `gzip`, subject to the next item; smaller bodies and pre-routing answers are returned uncompressed.
- At most 4 gzip compressions run at once. A caller that would start a new one with no slot free is answered uncompressed instead of waiting; a caller joining an in-flight compression waits for its result, and if compression fails the waiting callers are answered uncompressed. If the stored body is replaced while a body-cache hit caller waits for its compression, the replacement body is answered in its stored form, uncompressed when no gzipped form of it is stored. If a stored body's uncompressed and gzipped forms together exceed the body-cache budget in charged size, the gzipped form is not retained, but the callers who waited for that compression still receive it; later gzip-accepted hits on that body are served uncompressed without recompressing. `X-Cache` is unchanged either way.
- `Accept-Encoding` is a list of codings with optional q weights (RFC 9110); only `gzip` and `*` are read, other codings including `identity` are ignored, and refusing `identity` is not a 406. An explicit `gzip` entry decides over `*`. A malformed entry is refused as an entry and does not accept gzip. If `gzip` or `*` appears more than once, every occurrence must accept it; a refusal or malformed occurrence is not overridden by another acceptance.

## Errors

On error, `{"error": "message", "code": "error_code"}` is returned with the status code (for HEAD, the body is not sent, per the HTTP specification — except a parser-failure answer, where the request was not interpreted and its method is not known, so the body is sent before the connection closes). **The wording of error messages is not part of the contract**; go by the status code and the machine-readable `code`. Only a playability error's message carries upstream playability text: the reason and subreason, or `playability: <status>` when neither is usable — `playability: unknown` when the status itself is missing, not a string, or blank.

Error codes: `invalid_video_id` (400), `bad_request` (400), `age_restricted` (403), `bot_check` (403, where no age or region restriction classification applies, an upstream `LOGIN_REQUIRED` answer whose `reason` or `subreason`, matched separately and case-insensitively, contains the exact wording `confirm you’re not a bot`, with the curly apostrophe as written; a straight apostrophe does not match), `login_required` (403), `not_found` (404), `region_restricted` (404), `video_unavailable` (404), `method_not_allowed` (405), `request_timeout` (408), `expectation_failed` (417), `headers_too_large` (431), `internal_error` (500), `upgrade_not_supported` (501), `upstream_error` (502), `server_busy` (503).

If anything could be fetched, the response is a 200 — a partial result where a tried route failed or was excluded as expired — unless assembling that response itself fails with an internal error, which is a 500 even though a partial fetch succeeded.

| Status | Meaning |
|---|---|
| 400 | `id` is missing or malformed; a request that cannot be interpreted, such as an unrecognized method name, is also a 400 |
| 403 | Upstream refused the fetch (logging in would not necessarily make it succeed), or the video is age-restricted. Returned only when no response valid at assembly time remains |
| 404 | Unknown path (503 instead when handler admission is full), or the video is confirmed gone or region-restricted and no response valid at assembly time remains. A region restriction beside a successful route is a 200, and an age restriction beside a region restriction is a 403 (age ranks first; see [Decision priority](#decision-priority)) |
| 405 | A method other than GET on the correct path, and CONNECT |
| 408 | Incomplete reception ran past the receive timeout; after an earlier non-closing response it is sent behind that response |
| 417 | An `Expect` value other than a lone `100-continue` |
| 431 | The counted size of the request URL and headers reached 16 KiB (16,384 bytes). The counted size is the URL length plus each header's name length and value length, in bytes — a value counted from its first byte that is not a space or tab, trailing spaces and tabs included — with the method, HTTP version, and separators not counted. Only a counted size below that bound is accepted, so the bytes on the wire can exceed it: with many small headers, or with leading spaces or tabs in a value or empty lines before the request, which have no size bound and are bounded only by the header-reception time limit (see [Concurrency and wait time](#concurrency-and-wait-time)) |
| 500 | Internal server error |
| 501 | An upgrade request (WebSocket, h2c, and the like) |
| 502 | See below |
| 503 | Too many requests are already being handled; the connection closes. Retry later |

### When you get 502

An upstream connection error or timeout, an upstream HTTP error (redirects are not followed), an unusable upstream response (not JSON, a different video, no usable formats, an unknown playability status, and the like), an upstream HTTP 403/429 refusal, a local-resource failure (the in-flight decoded-byte bound), a session-resolution timeout, or every route that answered ok excluded as expired with no tried route failed. A different video is judged before the playability status: a stated non-empty string `videoId` different from the requested ID fails that route as a 502 whatever its playability answer states, while a missing, empty, or non-string `videoId` is missing rather than a mismatch and the playability answer is judged as stated.

### Decision priority

1. A pre-routing answer — CONNECT (405), an upgrade request (501), an unmet `Expect` (417), a parser failure (400, 408, 431) — takes top priority and bypasses handler admission. Admission is next: when 128 requests are already being handled, a further request is answered 503 before any input validation, whatever its path, method, or `id`. Only an admitted request reaches input validation, which runs in this order: invalid path (404) → invalid method (405) → missing or malformed `id` (400), so a POST to an invalid path gets a 404, not a 405 — unless admission was full, in which case it gets a 503.
2. When no response valid at assembly time remains, the status is chosen in this order:
   - A restriction answer first: an age restriction before a region restriction, and within each kind the first in [route priority order](architecture.md#terminology).
   - Next, the 403 for a `LOGIN_REQUIRED` refusal, then a 502 from an upstream HTTP 403/429 refusal, then any other 502, then a no-record failure, then a 404; within each of those ranks the first in route priority order surfaces.
   - A non-restriction 404 beside a 502 surfaces as that 502, not as a 404; such a 404 surfaces only when every tried route returned 404 (or every failed route did, with an expired-excluded success also present). Restriction and 403 answers rank above it, and a no-record failure beside it surfaces instead (the ranks above and the next item).
   - An internal error ranks below every known status: a 500 only when no known status other than 404 is present. A session-resolution timeout ranks the same way but surfaces as its own 502.

## Concurrency and wait time

- At most 12 player fetches run at once server-wide; excess waits in a queue. At most 128 requests are handled at once server-wide; a request counts until its response has flushed to the socket or the connection has closed, so a client that stops reading holds its slot (until the 90-second settle bound destroys the connection) and further requests are answered 503 meanwhile. A request arriving past that is answered 503 at once and its connection closes, so requests pipelined behind it are discarded unanswered. At most 512 inbound connections are held at once, idle ones included; excess connections are destroyed unanswered. One connection handles at most 128 requests; further pipelined requests on it are discarded unanswered. It is not per-caller rate limiting.
- Incomplete reception past its limit is disconnected with a 408, sent behind an earlier non-closing response when there is one. A fully received request whose response has not settled within 90 seconds of its arrival — queue wait and flushing to a client that stopped reading included — has its connection destroyed without a response. Receiving deadlines are checked at 5-second intervals, so disconnection can lag by that interval.

  | Target | Limit |
  |---|---|
  | Idle connection waiting for reuse | 75 seconds advertised; actually closed about 1 second after that, plus the detection lag above — except on Node.js releases without `server.keepAliveTimeoutBuffer` (before 22.19 on the 22 line and 24.6 on the 24 line), where it closes at the advertised timeout, plus the detection lag |
  | Header reception (both new and reused connections) | 80 seconds, plus the detection lag above |
  | Reception overall, headers and body combined | 90 seconds, plus the detection lag above |

- Concurrent requests for the same video normally share one round. Allow for queueing plus serial retry/fallback time in client timeouts, within the 90-second settle bound above; treat a timeout or a 503 as retryable, not a verdict on the video.

## URL expiry and where to use URLs

- **Expiry**: see [`expiresInSeconds`](#expiresinseconds); fetch again shortly before using the URLs, and call the API again once they have expired.
- **Where to use them**: a URL is tied to the network used to fetch it (if fetched via a proxy, that proxy's egress IP). Fetching it from a different network can result in a 403; download from the same egress as at fetch time.
- **Handling**: a stream URL is a working download address until it expires, so treat URLs and response bodies as secrets: do not log, share, or embed them in public pages, and delete any saved response after use. A reverse proxy in front of the API must not cache or record response bodies.
- **How to download**: fetch stream URLs with a **Range GET**
  (for example, `Range: bytes=0-`; this includes cases where a `206` is returned at the redirect destination).
  Some URLs can be fetched with a plain GET, but that is not guaranteed.
  Use a player / downloader that supports Range (ffmpeg, mpv, aria2, etc.).
- **Live streams**: `isLive` is `true` when any route still valid at assembly time states it as the boolean `true`, and `false` otherwise, including a broadcast that has ended and a non-boolean stated value; it does not follow from `hlsManifestUrl`, which can be `null` for a live broadcast and non-`null` for a regular video. Play a live broadcast through `hlsManifestUrl`, the HLS manifest; the adaptive formats of a live broadcast are its recording so far, and fetching them with a Range GET does not follow the live edge. `duration` and each format's `size` are upstream's stated figures for that recording. `hlsManifestUrl` is `null` when no route still valid at assembly time stated a usable manifest, in which case only the recording-so-far formats are returned.

## Quality and format availability

- The available qualities vary by video; a quality the source does not have will not appear in `streams`.
- A response may contain entries in only one group. Where a fallback route is a candidate — a whole group missing, no whole track source beside a whole surround source, a usable HLS manifest missing beside an ok source, or the other conditions in [Fetch routes](architecture.md#fetch-routes) — its attempt sends unless a restriction, a local-resource failure, a standing upstream HTTP 429, or a confirmed-gone result stops the send; where a gate stops it, or a fetch-result cache hit or a standing failure record answers instead, that known fallback answer is read without sending, so a missing group or manifest can still be filled from cache. IOS's known answer is also read known-only, sending nothing, in a confirmed-gone round, and where no main/ANDROID source answered ok and a restriction or HTTP 429 stands on IOS, so that known answer can fill the set from cache or surface by the usual priority. An expired-route exclusion does not trigger a fallback, so a set completed before exclusion can still return with a group missing; if it still cannot be completed, the result is returned as-is with the missing group as an empty array.
- Only entries from upstream's adaptive-format list are returned, grouped by MIME type. Choose formats by the properties you need (`height`, `fps`, `container`, `codecs`, `track`, and so on) rather than hardcoding an `itag`, which varies by video and by fetch.
- `size` and `bitrate` are upstream's figures for the format; the server does not measure the stream itself.

## When fields are null

- A field upstream did not provide is `null`, rather than the key being omitted. `url` is always present.
- The string fields `title`, `quality`, `codecs`, and track `id` / `label` are returned as stated, empty and whitespace-only values included; only a non-string becomes `null`. `container` is the lowercased MIME subtype and `codecs` is extracted from the MIME type. A format whose `url` or MIME type does not meet [Format URL conditions](format-selection.md#format-url-conditions) is excluded entirely instead.
- Numeric fields are each read in one form only. `itag`, `width`, `height`, `fps`, and `bitrate` are read as JSON numbers, and a finite number is returned as-is, negative values and fractions included; a string there becomes `null`. `duration`, `expiresInSeconds`, `size`, and `sampleRate` are read as integer strings only: an integer string (digits, with an optional leading `-`) whose result is finite is read, and a JSON number there becomes `null`, except `expiresInSeconds`, which is never `null` in a successful response and whose numeric form fails that route as a 502.
  - In ordering, a `null` or negative height, fps, or bitrate counts as 0, so the two tie (see [The two `streams` groups](#the-two-streams-groups)).

## Compatibility and retries

- Ignore unknown fields and headers in responses.
- No `Retry-After` header is returned. Because failures are cached briefly (see [Caching and state](#caching-and-state)), wait at least a minute before retrying after a failure-cached 403, 404, or 502; retrying does not necessarily resolve a 404 for a video that does not exist or cannot be played.
- A breaking change to this contract is a major version change.

## Caching and state

State placement and scaling are in [State and scaling](deployment.md#state-and-scaling), the mechanism in [Caches](architecture.md#caches). The three caches are the **fetch-result cache**, the **failure cache**, and the **body cache**; budgets are in [State and limits](state-and-limits.md).

- Fetch results are kept for the shorter of `CACHE_TTL_MS` ([Configuration](configuration.md)) and the reported URL validity, unless the budget refuses or evicts them earlier. A repeat request may return a partial result as-is while a stored body or retained fetch results answer. A missing or failed route is re-fetched only where a later round reaches it as a main route or a fallback candidate, no stored body answers that request, its failure record (if any) no longer stands, and no send gate stops the send — the session-replacement retry aside, which bypasses its own standing record in the round that recorded it; where it is a candidate and a gate stops the send, its known answer is read instead, and a non-candidate route is not re-fetched for that request. In a partial set, a source that does not carry both groups is capped in the fetch-result cache at that set's body-bound moment (removed at once where that moment is already past), and only where no body bound stands is it kept to the usual failure-cache period from assembly ([Partial set](architecture.md#partial-set)).
- How long a shaped body is retained follows the **complete set** / **partial set** distinction ([Body cache retention](architecture.md#body-cache-retention)), bounded by the fetch-result expiry above and, where applicable, the failure periods below.
- A failure is generally cached for 15 seconds; the long failure window is 60 seconds for a restriction answer and for a main-route or ANDROID 404 when both main routes and ANDROID returned 404. Entries may be evicted early; `X-Cache: HIT` is an indication, not proof, of a cached failure.
