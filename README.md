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
- [Notes](#notes)
- [License](#license)

## Features

- **One endpoint**: `GET /api/stream?id=` is the only endpoint.
- **Adaptive formats, grouped by MIME type**: the fetched `video/*` and
  `audio/*` formats, including language tracks and surround audio when
  available. Combined formats (video and audio in one) are not returned;
  video and audio are always separate. Which formats are included is in
  [format selection rules](docs/format-selection.md).
- **Fast by construction**: the main routes run in parallel and results
  are cached. See [Benchmarks](#benchmarks).
- **Partial results instead of failing outright**: if some fetch routes
  fail but the rest can answer, you still get a 200 response, possibly
  with some formats or audio tracks missing — unless assembling that
  response itself fails with an internal error, which is a 500. Details are in the
  [API reference](docs/api.md).
- **Range GET is the contract**: returned URLs are to be fetched
  with Range requests from the same egress as at fetch time; a
  plain GET is not guaranteed to work
  ([URL expiry and where to use URLs](docs/api.md#url-expiry-and-where-to-use-urls)).
- **Zero dependencies**: nothing to install.

## Quick start

Prerequisites: Node.js 22 or later (`node --version`; see
[Runtime environment](docs/deployment.md#runtime-environment) for the
combinations tested in CI), plus `git` to clone
the repository, `curl` 7.76 or later for the request example below,
Python 3.10 or later if you run the Python example below, and `npm` for
development (`npm test` and the like; see
[Development](docs/development.md)). The example
commands assume a POSIX shell. Cloning as
below gets the default branch and is fine for trying it out; for a
deployment, pin a release tag as described in
[Upgrading](docs/deployment.md#upgrading).

> **Warning — exposing it publicly**: there is no authentication and no
> per-caller rate limiting, and the server listens on all interfaces,
> not just localhost. On an untrusted network, block it with a
> firewall or do not start it. Read
> [Before exposing it publicly](docs/deployment.md#before-exposing-it-publicly)
> first.

In one terminal, start the server:

```bash
git clone https://github.com/Yosshy-123/youtube-stream-api.git && cd youtube-stream-api
node server.js          # listens on port 8080 by default (npm start works too)
```

It prints `youtube-stream-api listening on :8080`. Leave it running, and in
another terminal request a video:

```bash
curl -q --noproxy '*' --max-time 90 --fail-with-body -sS "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
```

That prints the whole response, signed stream URLs included, to the
terminal: treat that output as a secret (see
[Handling](docs/api.md#url-expiry-and-where-to-use-urls)) and do not
leave it in shared terminal logs or CI output. The curl and Python
examples in this section bypass any proxy from the environment (curl's
`-q` also keeps it from reading `.curlrc`), and all three examples
do not follow redirects; a redirect answer to the curl example is printed as-is with a zero exit status, since `--fail-with-body` fails only on 4xx/5xx. The JavaScript example does not bypass a
proxy: with `NODE_USE_ENV_PROXY=1` set, Node (22.21 and later on the 22 line, 24 and later) routes its `fetch`
through the proxy named by the environment, localhost included
(unless `NO_PROXY` matches it), so unset that variable (or the
proxy variables) for a direct connection.
If you reach the server through a reverse proxy or a redirect instead,
drop those options. The response is a single JSON object (shown here abbreviated; see
[Response example](#response-example) for the full shape):

```text
{"id":"aqz-KE-bpKQ","title":"Big Buck Bunny 60fps 4K - ...","duration":635,"expiresInSeconds":21600,"isLive":false,"hlsManifestUrl":"https://manifest.googlevideo.com/.../index.m3u8","streams":{"video":[...],"audio":[...]}}
```

Stop the server with Ctrl+C. If startup fails because the port is in use or
an environment variable is invalid, see
[I get an error at startup](docs/faq.md#i-get-an-error-at-startup) and
[Configuration](docs/configuration.md).

From server-side JavaScript (Node.js; the example uses top-level `await`,
so run it in an ES module or wrap it in an `async` function):

```js
let res;
try {
  res = await fetch('http://localhost:8080/api/stream?id=aqz-KE-bpKQ', {
    signal: AbortSignal.timeout(90_000),
    redirect: 'error',
  });
} catch {
  // Report a fixed line, never the caught error: a parse
  // error below can quote the body, signed URLs included.
  throw new Error('stream API failed: request did not complete');
}
if (!res.ok) {
  await res.body?.cancel().catch(() => {});
  throw new Error(`stream API failed: ${res.status}`);
}
let data;
try {
  data = await res.json();
} catch {
  throw new Error('stream API failed: response body was not JSON');
}
if (!Array.isArray(data?.streams?.video) || !Array.isArray(data?.streams?.audio)) {
  throw new Error('stream API returned an unexpected body');
}
const bestVideo = data.streams.video[0] ?? null; // best by height, then fps, then bitrate
const firstAudio = data.streams.audio[0] ?? null; // see the ordering rules in the API reference
```

From Python (standard library only):

```python
import http.client, json, urllib.error, urllib.request

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

opener = urllib.request.build_opener(
    urllib.request.ProxyHandler({}), NoRedirect()
)
try:
    with opener.open(
        "http://localhost:8080/api/stream?id=aqz-KE-bpKQ", timeout=90
    ) as res:
        data = json.load(res)
except urllib.error.HTTPError as e:
    # 403, 404 and 502 are ordinary contract outcomes, not
    # crashes: report the status and stop.
    e.close()
    raise SystemExit(f"stream API failed: {e.code}") from None
except urllib.error.URLError as e:
    # No response at all (server unreachable, ...): report
    # the reason and stop the same way.
    raise SystemExit(f"stream API failed: {e.reason}") from None
except TimeoutError as e:
    # A socket timeout while waiting for the response or
    # reading it is not a URLError: report it and stop the
    # same way.
    raise SystemExit(f"stream API failed: {e}") from None
except (http.client.HTTPException, ConnectionError,
        ValueError, RecursionError) as e:
    # A truncated or non-JSON body, a malformed HTTP
    # response, or a connection dropped while reading is
    # not a URLError either. The error itself is not
    # printed: a malformed status line is quoted back in
    # it, and a response line is not ours to echo.
    raise SystemExit("stream API failed: malformed response") from None
streams = data.get("streams") if isinstance(data, dict) else None
if not (isinstance(streams, dict)
        and isinstance(streams.get("video"), list)
        and isinstance(streams.get("audio"), list)):
    # A body that is not the stated shape stops the same way.
    raise SystemExit("stream API failed: unexpected response shape")
best_video = streams["video"][0] if streams["video"] else None
first_audio = streams["audio"][0] if streams["audio"] else None
```

A queued request, or one that goes through retries and fallback routes,
takes far longer than a single upstream fetch
([Concurrency and wait time](docs/api.md#concurrency-and-wait-time)).
The 90 seconds in the examples above matches the server's bound: a
fully received request whose response has not settled within 90
seconds of its arrival — queue wait and flushing included — has its
connection destroyed without a response, so a longer client timeout
does not extend the wait. Python's `timeout` bounds each blocking
socket operation, not the request as a whole. Either group can be empty, so handle a
missing first entry as above.

## Response example

Excerpt only; the formats included and their values may change between
fetches, and URLs are truncated here. This example has no default-track
audio entry; its first audio entry is audio with no track information.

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

An audio entry with track information looks like this:

```json
{ "itag": 251, "container": "webm", "codecs": "opus", "bitrate": 143452,
  "sampleRate": 48000, "size": 10202210,
  "track": { "id": "en.4", "label": "English original", "isDefault": true },
  "url": "https://...googlevideo.com/videoplayback?..." }
```

## Benchmarks

Measured on 2027-01-02 against v2.0.0 running locally (`127.0.0.1`,
Node.js v24.22.1), timed on the client until the full response body had
been received, with gzip accepted. The visitor session was warmed with
one fetch before measuring. "Cold" means the video had not been fetched
before; it does not mean a freshly started process or a cold visitor
session. Each figure below is one measured request as it came out, in
the order measured; no average or median is taken. The burst figure is
the elapsed time of a single trial and includes queueing for the
server-wide player-fetch concurrency limit.

| Scenario | Result |
|---|---|
| Cold: 12 previously unfetched videos, fetched sequentially at 1-second intervals | 174.1 ms, 144.3 ms, 194.0 ms, 123.0 ms, 168.3 ms, 168.3 ms, 169.0 ms, 127.7 ms, 185.3 ms, 131.7 ms, 145.8 ms, 176.8 ms |
| Cached: the same video requested 10 times | 1.0 ms, 0.6 ms, 0.5 ms, 0.5 ms, 0.4 ms, 0.4 ms, 0.7 ms, 0.4 ms, 0.4 ms, 1.0 ms |
| Burst: 10 previously unfetched videos requested simultaneously | all complete in **602.0 ms** |

These are measurements from one environment, not a guarantee and not a
reproducible benchmark suite: the hardware, network and proxy egress,
and exact videos are not pinned down here. Cold latency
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
[GitHub Issues](https://github.com/Yosshy-123/youtube-stream-api/issues);
security reports follow the [security policy](SECURITY.md).

To contribute, start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Notes

- Fetching uses a fixed locale (`hl=en` / `gl=US`), so titles and audio
  track display names come from that locale. Results can be partial, and
  when no route can answer, the error status depends on how the routes
  failed ([API reference](docs/api.md#errors)).
- Returned URLs expire. `expiresInSeconds` is the smallest validity period
  reported by the routes still valid at assembly time, each at its own fetch
  time, so it does not tell you how much of it remains; fetch again shortly
  before use
  ([URL expiry and where to use URLs](docs/api.md#url-expiry-and-where-to-use-urls)).
- This is not an official YouTube API. Use it in accordance with
  YouTube's terms of service and any terms set by the relevant rights
  holders. This software's license grants no rights to YouTube or to any
  content.

## License

[GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`).

In particular, modifying this program and letting users interact with
the modified version over a network triggers section 13 of AGPL-3.0:
those users must be offered
its corresponding source at no charge, through standard or customary
means. Running an unmodified version does not trigger this obligation.
