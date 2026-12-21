# youtube-stream-api

English | [日本語](README.ja.md)

[![CI](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/codeql.yml/badge.svg)](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/codeql.yml)
[![Latest release](https://img.shields.io/github/v/release/Yosshy-123/youtube-stream-api)](https://github.com/Yosshy-123/youtube-stream-api/releases/latest)
[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](docs/deployment.md#runtime-environment)

**Speed-first API: video ID in, adaptive stream URLs out (JSON).**

Pass a YouTube video ID and get back the adaptive stream URLs it was able to fetch for that video, grouped
into `video` and `audio` and sorted, in a single JSON response. Start
with the [documentation index](docs/README.md)
or jump straight to the [API reference](docs/api.md).

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [Response example](#response-example)
- [Benchmarks](#benchmarks)
- [Documentation](#documentation)
- [Limitations](#limitations)
- [Notes](#notes)
- [License](#license)

## Features

- **One endpoint**: `GET /api/stream?id=` is the only endpoint.
- **Adaptive formats, grouped by MIME type**: the `video/*` and `audio/*`
  formats that were fetched, were still valid at assembly time, and passed
  validation, including language tracks and surround audio when available.
  Formats upstream does not return, formats dropped by deduplication, DRC
  exclusion, or the format-URL / MIME-type rules, and formats present only
  on a route that was not tried, failed, or was excluded as expired are not
  included
  ([format selection rules](docs/format-selection.md)).
- **Fast by construction**: the main routes run in parallel and results
  are cached, so a repeat request can be answered without an upstream fetch
  while the relevant cache entries are retained. See
  [Benchmarks](#benchmarks).
- **Partial results instead of failing outright**: if some fetch routes fail but the
  rest can answer, you still get a response, unless every responding route
  has expired by assembly time or an internal error while assembling or
  serializing the response prevents answering (a route-level internal error
  is hidden in the partial result when another route produced a usable
  response). Formats and
  audio tracks that only exist on routes that were not tried, failed, or were excluded as expired are then missing.
- **Range GET is the contract**: returned URLs are to be fetched
  with Range requests; a plain GET is not guaranteed to work
  ([URL expiry and where to use URLs](docs/api.md#url-expiry-and-where-to-use-urls)).
- **Zero dependencies**: Node.js 22 or later, nothing to install.

## Quick start

Prerequisites: Node.js 22 or later (`node --version`), plus `git` to clone
the repository and `curl` for the request example below. There are no
dependencies, so there is no install step. Cloning as below gets the
default branch and is fine for trying it out; for a deployment, pin a
release tag as described in [Upgrading](docs/deployment.md#upgrading).

In one terminal, start the server:

```bash
git clone https://github.com/Yosshy-123/youtube-stream-api.git
cd youtube-stream-api
node server.js          # listens on port 8080 by default (npm start works too)
```

It prints `youtube-stream-api listening on :8080`. Leave it running, and in
another terminal request a video:

```bash
curl --max-time 120 "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
```

The response is a single JSON object (shown here abbreviated; see
[Response example](#response-example) for the full shape):

```json
{"id":"aqz-KE-bpKQ","title":"Big Buck Bunny 60fps 4K - ...","duration":635,"expiresInSeconds":21600,"streams":{"video":[...],"audio":[...]}}
```

Stop the server with Ctrl+C. If startup fails because the port is in use or
an environment variable is invalid, see
[I get an error at startup](docs/faq.md#i-get-an-error-at-startup) and
[Configuration](docs/configuration.md).

From server-side JavaScript (Node.js; the example uses top-level `await`,
so run it in an ES module or wrap it in an `async` function):

```js
const res = await fetch('http://localhost:8080/api/stream?id=aqz-KE-bpKQ', {
  signal: AbortSignal.timeout(120_000),
});
if (!res.ok) throw new Error(`stream API failed: ${res.status}`);
const data = await res.json();
const bestVideo = data.streams.video[0] ?? null; // best by height, then fps, then bitrate
const firstAudio = data.streams.audio[0] ?? null; // see the ordering rules in the API reference
```

From Python (standard library only):

```python
import json, urllib.request

with urllib.request.urlopen(
    "http://localhost:8080/api/stream?id=aqz-KE-bpKQ", timeout=120
) as res:
    data = json.load(res)
best_video = data["streams"]["video"][0] if data["streams"]["video"] else None
first_audio = data["streams"]["audio"][0] if data["streams"]["audio"] else None
```

A queued request, or one that goes through retries and fallback routes,
takes far longer than a single upstream fetch
([Concurrency and wait time](docs/api.md#concurrency-and-wait-time)).
Either group can be empty, so handle a missing first entry as above. The
response has two groups: `streams.video` (the `video/*` entries, sorted by height,
then fps, then bitrate) and `streams.audio` (the `audio/*` entries; entries marked `isDefault: true` first in
descending bitrate order, then audio with no track information, then the
remaining tracks). Video and audio are returned separately, so combine them for
playback or saving. Sorting details, field definitions, errors, and usage
examples are in the [API reference](docs/api.md).

> **Warning — exposing it publicly**: there is no authentication and no
> per-caller rate limiting. Read
> [Before exposing it publicly](docs/deployment.md#before-exposing-it-publicly)
> first.

## Response example

Excerpt only. A real response contains the formats that were fetched,
were still valid at assembly time, passed validation, and were not dropped
by deduplication, DRC exclusion, or the format-URL / MIME-type rules,
and values may change between fetches. URLs are
truncated here and expire; call the API again when they do. This example
has no
default-track audio entry, so its first audio entry is audio with no track information.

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

An audio entry with track information looks like this:

```json
{ "itag": 251, "container": "webm", "codecs": "opus", "bitrate": 143452,
  "sampleRate": 48000, "size": 10202210,
  "track": { "id": "en.4", "label": "English original", "isDefault": true },
  "url": "https://...googlevideo.com/videoplayback?..." }
```

## Benchmarks

Measured against a locally running server
(`127.0.0.1`), timed on the client until the full response body had been
received, with gzip accepted. "Cold" means the video had not been fetched
before; it does not mean a freshly started process or a cold visitor
session. The burst case includes queueing for the server-wide concurrency
limit.

| Scenario | Result |
|---|---|
| Cold: 12 previously unfetched videos, fetched sequentially at 1-second intervals | median **205.5 ms** (range 184.7–224.6 ms) |
| Cached: the same video requested 10 times | median **1.5 ms** |
| Burst: 10 previously unfetched videos requested simultaneously | all complete in **840.8 ms** |

These are measurements from one environment, not a guarantee and not a
reproducible benchmark suite: the hardware, Node.js patch version, network
and proxy egress, and exact videos are not pinned down here. Cold latency
is dominated by the upstream fetch and varies with the upstream, the
network, any proxy in between, and session state. Measure in your own
environment before relying on specific numbers. Server-side processing
time is reported in the `X-Response-Time` header, and cache hits in
`X-Cache` ([response headers](docs/api.md#response-headers)).

## Documentation

The full documentation index and reading order are in
[docs/README.md](docs/README.md). Start with the
[API reference](docs/api.md), [configuration](docs/configuration.md), and
[deployment and operations](docs/deployment.md). Before exposing a
deployment publicly, also read [security](docs/security-notes.md); for common
problems, see the [FAQ](docs/faq.md). Bugs and feature requests go to
[GitHub Issues](https://github.com/Yosshy-123/youtube-stream-api/issues).

The English documentation (`README.md`, `CONTRIBUTING.md`,
`docs/*.md`) is the authoritative version. The Japanese documentation
([README.ja.md](README.ja.md),
[CONTRIBUTING.ja.md](CONTRIBUTING.ja.md), [docs/ja/](docs/ja/README.md)) is
a translation of it; if the two disagree, the English text prevails. To
contribute, start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Limitations

- Fetching uses a fixed locale (`hl=en` / `gl=US`), so titles and audio
  track display names come from that locale.
- A restriction answer (age: 403, region: 404) takes top priority when
  no route that was tried produced a usable response. A 502 for
  sources that had all expired by assembly time is returned only when
  no tried route failed. If another route responds and is still valid at assembly
  time, the result is a 200 partial result, unless assembling or serializing
  the response itself fails with an internal error, which is a 500 (a
  route-level internal error is hidden in the partial result). Fallback routes are not
  tried for a restriction, except the one IOS attempt when both main
  routes return 404. A mix of failures with no usable response is a
  502, except that an internal error with no known status other than 404 also present is a 500 and a
  `LOGIN_REQUIRED` refusal mixed in makes it a 403, unless a restriction
  answer is also present, which takes priority over both exceptions; apart from a
  region restriction, a 404 for the video itself means it is
  confirmed gone, or that every failed route returned 404 when a
  success excluded as expired is also present. Partial results and the error
  contract are documented in the [API reference](docs/api.md).

## Notes

- Returned URLs expire. `expiresInSeconds` is the smallest validity period
  reported by the surviving routes, each at its own fetch time, so a cached
  response does not tell you how much
  of it remains; fetch again shortly before you use the URLs, and call the
  API again when they have expired
  ([URL expiry and where to use URLs](docs/api.md#url-expiry-and-where-to-use-urls)).
- This is not an official YouTube API. Use it in accordance with
  YouTube's terms of service and any terms set by the relevant rights
  holders. This software's license grants no rights to YouTube or to any
  content.

## License

[GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`).

You may use, copy, modify, and distribute it under the terms of AGPL-3.0.
In particular, if you modify this program, section 13 of AGPL-3.0 requires
you to offer all users interacting with the modified version over a
network an opportunity to receive its corresponding source code, at no
charge, through some standard or customary means (running an unmodified
version as-is does not trigger this obligation).
