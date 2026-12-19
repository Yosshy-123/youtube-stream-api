# Format selection rules

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/format-selection.md)

This page gives the detailed rules for which formats are returned and how they are ordered. Callers do not normally need them. For the endpoint and response contract, see the [API reference](api.md).

## Missing and blank track information

- A track ID is returned as-is if it is a non-empty string, and a finite number is returned converted to a string (the number `7` becomes `"7"` and is deduplicated and grouped as the same ID as the string `"7"`). An `id` that is an empty string, a non-finite number, or any other type counts as missing and becomes `null`, and is not used for deduplication identity or track grouping either. An empty-string `label` also becomes `null`.
- A whitespace-only `id` or `label` does not count as missing and is returned as-is (the same as `title`, `quality`, and `codecs`). Such values are also distinguished by their exact contents in deduplication identity and track grouping.
- `isDefault` keeps its value only if it is a boolean; anything else (a string, number, etc.) becomes `null`.
- If upstream's `audioTrack` itself is not an object (a string, number, boolean, array, or `null`), the entry is treated as having no track information: it becomes `track: null`, and its deduplication identity likewise counts as having no track information.

## Deduplication and audio tracks

- Video is identified by `itag` and audio by (`itag`, track), and duplicates are removed. Identity uses the converted numeric `itag` value, so the numeric and numeric-string spellings of the same number identify the same format.
  - The presence or absence of track information, and the track ID, are distinguished, so even with the same `itag`, an entry with no track information, an entry whose track ID is missing, and an entry whose track ID is the string `"null"` are listed separately. Tracks with a missing ID are also distinguished from each other by display name, so even with the same `itag`, they are listed separately if their display names differ.
  - A numeric track ID is converted to a string and treated as the same ID as that string (the number `7` and the string `"7"` are the same ID). A whitespace-only string ID does not count as missing and is identified and grouped by its exact value.
  - A format with a missing `itag` has no identity for this purpose and is not deduplicated; all such formats are listed.
- Grouping for audio-track ordering is by ID alone when an ID is present, so tracks are combined into one even if the display name is written differently on different routes (a track with a missing ID is grouped by display name).
  - Whether an entry is the default is decided per entry and does not propagate to other entries. Only an entry with `isDefault: true` goes at the front of the leading group; other entries with the same ID and display name do not, and neither does a surviving entry whose deduplicated-away copy claimed to be the default.
- If the same format exists on multiple fetch routes, the copy from the route earlier in route priority order (VISIONOS, IOS, ANDROID_VR, IOS_PRODUCER) wins, and all of that copy's fields are used (fields are not mixed individually). Even if the container or codec differs, formats are deduplicated when the itag and track identity are the same. As an exception, as between the regular version and the DRC version, the regular version takes precedence regardless of route priority.
- If a video has multiple audio tracks (languages), the tracks that were fetched can be told apart by the `track` field. Formats excluded by deduplication, DRC exclusion, or the format URL / MIME type conditions (below), however, are not included. Surround audio (5.1ch, etc.) is also included if the fetch source returns it and it passes the conditions. In either case, they are missing if the responsible fetch route fails.
  - Surround audio is usually itag 256 / 258 and is returned with `track: null`, but not every `track: null` entry is surround (ordinary single-track audio also has `track: null`).
- For audio, when the same format (the same `itag` and track identity) exists both as a loudness-adjusted version (DRC) and as a regular version, only the regular version is returned. DRC replacement applies to audio only; video deduplication simply keeps the first copy for an itag. This holds even if the regular version exists only on a lower-priority route. If only the DRC version exists, the DRC version is returned. A format with a missing `itag` is not subject to the DRC check and is listed as-is.
  - Only the literal, unencoded form counts as DRC: the URL query must have a parameter whose name is exactly `xtags`, and one of the colon-separated segments of its value must be exactly `drc=1`. Anything inside the fragment, an `xtags=` written inside another parameter's value, and percent-encoded forms do not count (no decoding is performed).

## Format URL conditions

A URL is returned only if it satisfies all of the following conditions (the host is checked against the hostname after URL parsing. DNS resolution results and redirect destinations are not validated. There is no allowlist of public hostnames).

- It parses as an https URL and has a hostname
- The authority contains no credentials (username or password), and the URL as a whole contains no ASCII whitespace, control characters, or backslashes (an `@` in the path or query is not a reason for exclusion. The hostname is checked in its punycode form after URL parsing, and the length limit also applies to the parsed name)
- The host is not an IP literal (all IP literals are excluded, including public-address ones)
- It does not end with any of the following names (a trailing dot does not change the host for this check)
  - `.local` / `.internal` / `.localdomain` / `.arpa` / `.lan` / `.home` / `.corp` / `.intranet`
  - `.private` / `.onion` / `.i2p` / `.test` / `.invalid` / `.example` / `.alt` / `localhost` (a name ending in `localhost`. `localhost.example.com` is not covered)
- The port is omitted, empty (`https://host:/...`), or 443 only (a 443 with leading zeros such as `:0443` is also accepted as 443. Any other explicit port is excluded)
- It is not a single-label name (including with a trailing dot)
- It is not a name invalid as a DNS label (an empty label, an underscore, a label starting or ending with a hyphen, or a label of 64 characters or more)
- It is not a hostname longer than 253 characters excluding the trailing dot (a 254-character name with a trailing dot is 253 characters once the dot is excluded, so it is not excluded by this condition)

A format whose MIME type is not in the following form is also excluded.

- The string begins with `video/` or `audio/` (case-insensitive), immediately followed by a subtype of one or more characters. The subtype contains no `/`, `;`, or whitespace, and `container` holds the subtype lowercased. Leading whitespace, whitespace between the type and `/`, an empty subtype (`video/`, `video/; ...`), and a type other than `video` / `audio` are all excluded. What follows the subtype (parameters, etc.) does not affect acceptance.
- `codecs` is the value of the first `; codecs=` in the MIME type whose value can be read. The parameter name `codecs` is case-insensitive, and there may be whitespace around `=`.
  - The value is either a string enclosed in double quotes (the contents, with the quotes removed, become the value; even an empty quoted value settles the matter, and a subsequent `codecs=` is not read) or a bare string containing no `;` or whitespace.
  - An entry with no bare value (`codecs=;`, etc.) has no readable value, so a subsequent readable `codecs=` is used instead. A `codecs=` without a preceding `;` (for example, `video/mp4 codecs=vp9`) is not read as a parameter.
- If there is no `codecs=` entry, or its value is empty, the format is not excluded and `codecs` is `null`. A whitespace-only value, and a value containing whitespace, are returned as-is (surrounding whitespace is not removed).

There is no limit on the number of formats from one route; see [State and limits](state-and-limits.md) for the byte limit on the player response body. The final JSON response itself has no corresponding limit, and a body exceeding the body-cache budget is simply not stored; the response itself is still returned.
