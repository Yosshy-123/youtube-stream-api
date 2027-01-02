# Format selection rules

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/format-selection.md)

For the endpoint, the response contract, and ordering, see the [API reference](api.md). Formats are grouped by MIME type — `video/*` into `video`, `audio/*` into `audio` — and the media contents themselves are not inspected.

## Missing track information

- `id` and `label` are strings, returned as stated, empty included; a non-string is `null`. Identity and grouping use a non-empty `id` alone when present, otherwise a non-empty `label`. A track with neither claims no identity: every such entry is listed; for ordering, such non-default entries form a single group, while such `isDefault: true` entries sort within the leading group by bitrate alone.
- `isDefault` keeps its value only if it is a boolean; anything else becomes `null`.
- If upstream's `audioTrack` is not an object — an array included — the entry has no track information (`track: null`) and shares the trackless deduplication identity for its `itag`. An empty object is track information stated with every field missing: `track` is `{ "id": null, "label": null, "isDefault": null }`, claiming no identity (above).

## Deduplication and audio tracks

- Video is identified by `itag` and audio by (`itag`, track), and duplicates are removed. A format with a missing `itag` has no identity and is not deduplicated; all such formats are listed.
- If the same format exists on multiple routes, the copy from the route earlier in [route priority order](architecture.md#terminology) wins, with all of its fields. The exception is DRC: for audio, when the same identifiable format exists as both a loudness-adjusted (DRC) version and a regular version, only the regular version is returned, regardless of route priority; if only the DRC version exists, it is returned. DRC is judged only from the query — the text after the first `?` and before the fragment, split on `&` — by an `xtags=` parameter whose value, percent-decoded once and split on colons, has a segment exactly `drc=1`; an `xtags` spelled in the path, inside another parameter's value, or in the fragment is not a parameter, an undecodable `xtags` value does not flag DRC, and another `xtags` parameter still can. Copies claiming no identity are all kept, DRC or not.
- Language tracks and surround audio are included only when a route returning them succeeds and the entry passes the conditions below. No `itag` is read as surround: an entry stating no track information is `track: null` and orders as untracked, and not every `track: null` entry is surround — the stated channel count is returned as `channels`, so surround is picked by that count (for example, 6).

## Format URL conditions

A format URL, and the `hlsManifestUrl` manifest URL, is returned only if it satisfies all of the following (a plain lowercase dotted host spelling within the length bound below is judged as spelled, with no port; every other spelling is judged by its hostname after URL parsing. DNS results and redirect destinations are not validated). Only a subdomain of `googlevideo.com` is accepted: a format on any other host is dropped, so if upstream moves to a new host, every format is dropped until the accepted host follows.

- It begins with `https://` (scheme case-insensitive, no leading whitespace), contains no CR or LF anywhere, parses as a URL, and has a hostname.
- The authority contains no credentials, ASCII whitespace, or control characters. A backslash after the authority acts as the path delimiter, except that a backslash before the first `/`, `?`, or `#` with an `@` after it in that segment is excluded. The host as spelled, port spelling aside, is at most 167 bytes.
- The host is a subdomain of `googlevideo.com` (not `googlevideo.com` itself, and no trailing dot).
- The port is omitted, empty (`https://host:/...`), or 443 only (a 443 with leading zeros such as `:0443` is also accepted as 443. Any other explicit port is excluded).

A format whose MIME type is not in the following form is also excluded.

- The string begins with `video/` or `audio/` (case-insensitive), immediately followed by a subtype made of token characters (`A-Z a-z 0-9` and ``!#$%&'+.^_`|~-``); `container` holds that subtype lowercased. Text after the subtype token is not judged.
- `codecs` is the value in the first occurrence of the literal spelling `; codecs="..."` after the subtype, as stated. With no such occurrence, the format is not excluded and `codecs` is `null`.
