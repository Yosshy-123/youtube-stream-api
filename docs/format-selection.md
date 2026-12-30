# Format selection rules

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/format-selection.md)

For the endpoint, the response contract, and ordering, see the [API reference](api.md). Formats are grouped by MIME type — `video/*` into `video`, `audio/*` into `audio` — and the media contents themselves are not inspected.

## Missing track information

- `id` and `label` are strings, returned as stated, empty included; a non-string is `null`. Identity and grouping use a non-empty `id` alone when present, otherwise a non-empty `label`. A track with neither claims no identity: every such entry is listed; for ordering, such non-default entries form a single group, while such `isDefault: true` entries sort within the leading group by bitrate alone.
- `isDefault` keeps its value only if it is a boolean; anything else becomes `null`.
- If upstream's `audioTrack` is not an object, the entry has no track information (`track: null`) and shares the trackless deduplication identity for its `itag`.

## Deduplication and audio tracks

- Video is identified by `itag` and audio by (`itag`, track), and duplicates are removed. A format with a missing `itag` has no identity and is not deduplicated; all such formats are listed.
- If the same format exists on multiple routes, the copy from the route earlier in [route priority order](architecture.md#terminology) wins, with all of its fields. The exception is DRC: for audio, when the same identifiable format exists as both a loudness-adjusted (DRC) version and a regular version, only the regular version is returned, regardless of route priority; if only the DRC version exists, it is returned. DRC is judged by an `xtags` query parameter whose value, percent-decoded once and split on colons, has a segment exactly `drc=1`.
- Language tracks and surround audio are included only when a route returning them succeeds and the entry passes the conditions below. Surround audio is usually itag 256 / 258 with `track: null`, but not every `track: null` entry is surround.

## Format URL conditions

A URL is returned only if it satisfies all of the following (the host is checked after URL parsing; DNS results and redirect destinations are not validated, and there is no allowlist of public hostnames).

- It begins literally with `https://` (scheme case-insensitive, no leading whitespace), contains no CR or LF anywhere, parses as a URL, and has a hostname.
- The authority contains no credentials, ASCII whitespace, or control characters, and no IDNA deviation characters (`ß`, `ẞ`, final sigma `ς`, U+200D, U+200C, including percent-encoded spellings). A backslash after the authority acts as the path delimiter, except that a backslash before the first `/`, `?`, or `#` with an `@` after it in that segment is excluded. The host as spelled, port spelling aside, is at most 167 bytes.
- The host is not an IP literal.
- It does not end with any of the following names (a trailing dot does not change the host for this check):
  - `.local` / `.internal` / `.localdomain` / `.arpa` / `.lan` / `.home` / `.corp` / `.intranet`
  - `.private` / `.onion` / `.i2p` / `.test` / `.invalid` / `.example` / `.alt` / `.localhost`
- The port is omitted, empty (`https://host:/...`), or 443 only (a 443 with leading zeros such as `:0443` is also accepted as 443. Any other explicit port is excluded).
- It is not a single-label name (including with a trailing dot).
- It is not a name invalid as a DNS label (an empty label, an underscore, a label starting or ending with a hyphen, or a label of 64 characters or more).
- It is not a hostname longer than 253 characters excluding the trailing dot. Label and hostname lengths are measured on the punycode form after URL parsing, not on the spelling as stated.

A format whose MIME type is not in the following form is also excluded.

- The string begins with `video/` or `audio/` (case-insensitive), immediately followed by a subtype made of token characters (`A-Z a-z 0-9` and ``!#$%&'+.^_`|~-``); `container` holds that subtype lowercased. Text after the subtype token is not judged.
- `codecs` is the value in the first occurrence of the literal spelling `; codecs="..."` after the subtype, as stated. With no such occurrence, the format is not excluded and `codecs` is `null`.
