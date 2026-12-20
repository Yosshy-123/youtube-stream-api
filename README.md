# youtube-stream-api

English | [日本語](README.ja.md)

[![CI](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/codeql.yml/badge.svg)](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/codeql.yml)
[![Latest release](https://img.shields.io/github/v/release/Yosshy-123/youtube-stream-api)](https://github.com/Yosshy-123/youtube-stream-api/releases/latest)
[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](docs/deployment.md#runtime-environment)

**Speed-first API: video ID in, adaptive stream URLs out (JSON).**

Pass a YouTube video ID and get back its adaptive stream URLs —
video-only and audio-only formats, grouped and sorted, in a single JSON
response. Start with the [documentation index](docs/README.md)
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

- **One endpoint**: `GET /api/stream?id=` is the entire API surface.
- **Every adaptive format fetched**: the video-only and audio-only formats
  that were fetched and passed validation, including language tracks and
  surround audio when available. Formats upstream does not return,
  formats dropped by deduplication, DRC exclusion, or the format-URL /
  MIME-type rules, and formats present only on a route that could not be
  fetched are not included
  ([format selection rules](docs/format-selection.md)).
- **Fast by construction**: fetch routes run in parallel and results are
  cached, so a repeat request can be answered without an upstream fetch
  while the relevant cache entries are retained. See
  [Benchmarks](#benchmarks).
- **Partial results instead of failing outright**: if some fetch routes fail but the
  rest can answer, you still get a response, unless every responding route
  has expired by assembly time. Formats and audio tracks that only exist
  on failed or expired routes are then missing.
- **Range GET is the contract**: returned URLs are meant to be fetched
  with Range requests; a plain GET is not guaranteed to work
  ([URL expiry and where to use URLs](docs/api.md#url-expiry-and-where-to-use-urls)).
- **Zero dependencies**: Node.js 22 or later, nothing to install.

## Quick start

Prerequisite: Node.js 22 or later (`node --version`). There are no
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
curl "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
```

Stop the server with Ctrl+C. If startup fails because the port is in use or
an environment variable is invalid, see
[I get an error at startup](docs/faq.md#i-get-an-error-at-startup) and
[Configuration](docs/configuration.md).

From server-side JavaScript (Node.js):

```js
const res = await fetch('http://localhost:8080/api/stream?id=aqz-KE-bpKQ');
if (!res.ok) throw new Error(`stream API failed: ${res.status}`);
const data = await res.json();
const bestVideo = data.streams.video[0] ?? null; // best by height, then fps, then bitrate
const bestAudio = data.streams.audio[0] ?? null; // see the ordering rules in the API reference
```

From Python (standard library only):

```python
import json, urllib.request

with urllib.request.urlopen(
    "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
) as res:
    data = json.load(res)
best_video = data["streams"]["video"][0] if data["streams"]["video"] else None
best_audio = data["streams"]["audio"][0] if data["streams"]["audio"] else None
```

Either group can be empty, so handle a missing first entry as above. The
response has two groups: `streams.video` (video only, sorted by height,
then fps, then bitrate) and `streams.audio` (audio only; default-track audio first in
descending bitrate order, then audio with no track information, then the
non-default tracks). Video and audio are returned separately, so combine them for
playback or saving. Sorting details, field definitions, errors, and usage
examples are in the [API reference](docs/api.md).

> **Warning — exposing it publicly**: there is no authentication and no
> per-caller rate limiting. Read
> [Before exposing it publicly](docs/deployment.md#before-exposing-it-publicly)
> first.

## Response example

Excerpt only. A real response contains all the formats that were fetched
and passed validation, and values may change between fetches. URLs are
truncated here and expire; call the API again when they do. This example
has no
default-track audio entry, so its first audio entry is trackless audio.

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
| Cold: 12 previously unfetched videos, fetched sequentially at 1-second intervals | median **195.1 ms** (range 169.0–380.6 ms) |
| Cached: the same video requested 10 times | median **0.8 ms** |
| Burst: 10 previously unfetched videos requested simultaneously | all complete in **1,202.5 ms** |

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
[deployment and operations](docs/deployment.md).

The English documentation (`README.md`, `CONTRIBUTING.md`,
`docs/*.md`) is the authoritative version. The Japanese documentation
([README.ja.md](README.ja.md),
[CONTRIBUTING.ja.md](CONTRIBUTING.ja.md), [docs/ja/](docs/ja/README.md)) is
a translation of it; if the two disagree, the English text prevails. To
contribute, start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Limitations

- Only adaptive (separate video-only and audio-only) formats are returned.
- Fetching uses a fixed locale (`hl=en` / `gl=US`), so titles and audio
  track display names come from that locale.
- There is no authentication or per-caller rate limiting. Add those in
  front of it if you expose it publicly.
- A video classified as age-restricted on every route returns 403, and
  upstream changes can break a fetch route. Partial results and the error contract are documented in
  the [API reference](docs/api.md).

## Notes

- Returned URLs expire. When they do, call the API again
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
