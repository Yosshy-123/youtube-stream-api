'use strict';
// Shaping: one or more adaptive-source responses in, the API
// payload out. No I/O here; the only state is a per-format-object
// classification memo (see classifyFormat).
//
// Adaptive formats are merged across sources (service.js passes them
// in priority order): the track-complete source first (VISIONOS, or
// IOS when VISIONOS failed), ANDROID_VR last. VR is the only source
// of surround audio (itag 256/258), so the union — not any single
// response — is the full format set. When sources carry the same
// format identity, the higher-priority source's copy wins.

// Numeric fields arrive as strings; "0" is a real value and stays 0,
// only a missing or unparseable value becomes null. Every numeric
// field here is a count, size, rate or duration, so a negative value
// is not a measurement at all: it becomes null the same way (and a
// negative duration therefore falls through to the next source).
// expiresInSeconds is the one exception at parse level: its raw
// signed value is kept (see expiresInSecondsOf) so service.js can
// tell "stated non-positive" (a failed fetch) from "not stated".
// A numeric string longer than this is not a measurement: it is
// refused before any trimming or pattern matching touches it, so
// an absurd upstream string costs a length check, not a scan.
const { isWellFormedHostname } = require('./hostname');

const MAX_NUMERIC_LENGTH = 64;
const NUMERIC_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const HEX_BYTE_RE = /^[0-9a-fA-F]{2}$/;
const MIME_SUBTYPE_RE = /^[^/;\s]+\/([^/;\s]+)/;
const CODECS_PARAM_RE = /^\s*codecs\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/i;
const MIME_KIND_RE = /^(video|audio)\/[^/;\s]+/i;
const HTTPS_AUTHORITY_RE = /^https:\/\/([^/?#\\]+)/i;
const IPV4_RE = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/;
const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/;
const numRaw = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || v.length > MAX_NUMERIC_LENGTH) return null;
  if (!NUMERIC_RE.test(v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const num = (v) => {
  const n = numRaw(v);
  return n === null || n < 0 ? null : n;
};

// String fields are type-enforced the same way: a non-string
// upstream value becomes null, never a wrong-typed field. A value
// past its length cap becomes null too, never a truncated string.
const str = (v, maxLength = Infinity) =>
  typeof v === 'string' && v !== '' && v.length <= maxLength ? v : null;

// Loose sanity caps on upstream values, far above anything a real
// response carries: an over-long title is treated as missing
// (never truncated), and a format whose URL is over-long or not a
// usable https URL (isUsableUrl below) is not a usable format.
// There is no host allowlist beyond rejecting non-public
// destinations: the producer client's URLs redirect, and pinning
// hosts would break legitimate redirect targets.
const MAX_TITLE_LENGTH = 1_000;
const MAX_URL_LENGTH = 8_192;
// Length caps for the short label fields, far above real values. An
// over-long quality label or track id/label nulls that field; an
// over-long MIME type (or container/codecs inside it) makes the
// format itself unusable, because the container/codecs split is
// what identifies the format's kind.
const MAX_QUALITY_LENGTH = 64;
const MAX_CONTAINER_LENGTH = 64;
const MAX_CODECS_LENGTH = 256;
const MAX_MIME_LENGTH = 512;
const MAX_TRACK_ID_LENGTH = 256;
const MAX_TRACK_LABEL_LENGTH = 512;
// One source stating more formats than this is a failed fetch
// (service.js enforces it), not a set to silently truncate: a real
// response carries a few dozen.
const MAX_FORMATS_PER_SOURCE = 2_000;
// Stream URLs live about 21540s; a source claiming a longer life
// is capped there, in the payload and in every TTL derived from it.
const MAX_EXPIRES_IN_SECONDS = 21_540;
// A stated lifetime under one second is already dead by the time
// the payload could be used: service.js treats it as an expired
// (failed) fetch, exactly like a non-positive one.
const MIN_EXPIRES_IN_SECONDS = 1;

// "video/mp4; codecs=\"avc1.64002a\"" -> { container: 'mp4', codecs: 'avc1.64002a' }
// Only called with a MIME type isUsableFormat has already accepted
// (a string inside MAX_MIME_LENGTH naming a video/audio subtype),
// so the split itself needs no guards of its own; the container /
// codecs length caps are enforced there, where they decide whether
// the format is usable at all. Parameters are split on semicolons
// outside quoted values, so a ";codecs=" spelled inside another
// parameter's quoted value is part of that value, not a codecs
// parameter. Whitespace around the codecs parameter's '=' is
// accepted, as MIME parameter syntax allows. An empty codecs
// value (codecs="") states no codec: null, like a missing one.
function parseMime(mimeType) {
  const m = mimeType.match(MIME_SUBTYPE_RE);
  const parameters = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < mimeType.length; i++) {
    const ch = mimeType[i];
    if (inQuotes) {
      if (ch === '\\') i++; // a quoted-pair never ends the value
      else if (ch === '"') inQuotes = false;
    } else if (ch === ';') {
      parameters.push(mimeType.slice(start, i));
      start = i + 1;
    } else if (ch === '"') {
      // A quote opens a quoted value only where a value starts
      // (the previous non-space character is '='); a stray quote
      // inside an unquoted value is an ordinary character.
      let j = i - 1;
      while (j >= 0 && /\s/.test(mimeType[j])) j--;
      if (mimeType[j] === '=') inQuotes = true;
    }
  }
  parameters.push(mimeType.slice(start));
  let codecs = null;
  for (const parameter of parameters.slice(1)) {
    const c = parameter.match(CODECS_PARAM_RE);
    if (!c) continue;
    codecs = c[1] !== undefined ? c[1] : c[2];
    break;
  }
  return {
    container: m[1].toLowerCase(),
    codecs: codecs && codecs.trim() ? codecs : null,
  };
}

const trackOf = (f) =>
  f.audioTrack && typeof f.audioTrack === 'object' && !Array.isArray(f.audioTrack)
    ? f.audioTrack
    : null;

// A track id is normally a string ("en.4"). A numeric id is kept,
// stringified for the payload, but its identity stays typed: the
// number 7 and the string "7" are different tracks. The boundary is
// the double itself: ids past 2^53 have already collapsed into one
// number before they arrive, -0 and 0 are one identity, and a
// non-finite number is no id at all. The returned key is the
// identity/grouping form; id is the payload form (null when the
// source gave no usable id).
function trackIdOf(track) {
  const raw = track?.id;
  if (typeof raw === 'string' && raw !== '' && raw.length <= MAX_TRACK_ID_LENGTH) {
    return { id: raw, key: ['s', raw] };
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return { id: String(raw), key: ['n', raw] };
  return { id: null, key: null };
}

// Every entry field is always present; a value the source did not
// provide is null, never a missing key. A format is not dropped for
// a missing entry field (itag, dimensions, bitrate, size, quality,
// track): only that field goes null. The usability gates are
// separate — a missing or unusable URL or MIME type does drop the
// format (see classifyFormat).
function videoEntry(f, mime) {
  const quality = str(f.qualityLabel, MAX_QUALITY_LENGTH);
  return {
    itag: num(f.itag),
    // A whitespace-only label states no quality, like a missing
    // one; a kept label is returned as stated.
    quality: quality !== null && quality.trim() !== '' ? quality : null,
    ...mime,
    width: num(f.width),
    height: num(f.height),
    fps: num(f.fps),
    bitrate: num(f.bitrate),
    size: num(f.contentLength),
    url: f.url,
  };
}

function audioEntry(f, mime) {
  const track = trackOf(f);
  return {
    itag: num(f.itag),
    ...mime,
    bitrate: num(f.bitrate),
    sampleRate: num(f.audioSampleRate),
    size: num(f.contentLength),
    track: track
      ? {
          id: trackIdOf(track).id,
          label: str(track.displayName, MAX_TRACK_LABEL_LENGTH),
          isDefault:
            typeof track.audioIsDefault === 'boolean' ? track.audioIsDefault : null,
        }
      : null,
    url: f.url,
  };
}

// A DRC copy is the same track with dynamic-range compression
// baked in; upstream flags it in the URL's xtags parameter
// ("drc=1", alone or inside "acont=original:drc=1:lang=en").
// Fast negative: a flag needs a name spelling "xtags" and a segment
// spelling "drc=1", each character plain or percent-encoded, exact
// about case apart from the hex digits of "%3d". When either
// spelling is absent the detailed scan cannot find a flag, so most
// URLs are refused by two native scans; a spelling found only in
// the path or fragment falls through to the detailed scan.
const XTAGS_SPELLING_RE = /(?:x|%78)(?:t|%74)(?:a|%61)(?:g|%67)(?:s|%73)/;
const DRC_SPELLING_RE = /(?:d|%64)(?:r|%72)(?:c|%63)(?:=|%3[dD])(?:1|%31)/;
function isDrc(url) {
  if (!XTAGS_SPELLING_RE.test(url) || !DRC_SPELLING_RE.test(url)) return false;
  // The fragment is not part of the query: an xtags spelled there
  // flags nothing, and a fragment after a real xtags value is not
  // part of that value.
  const hash = url.indexOf('#');
  const beforeFragment = hash === -1 ? url : url.slice(0, hash);
  const question = beforeFragment.indexOf('?');
  if (question === -1) return false;
  // Match a literal word at a position, each character plain or
  // percent-encoded, without allocating: returns the position just
  // past the word, or -1. Candidates come from a native regex scan
  // and each fails within a few comparisons — no string per segment.
  const matchWord = (text, start, word) => {
    let i = start;
    for (const ch of word) {
      if (text[i] === ch) {
        i++;
      } else if (
        text[i] === '%' &&
        parseInt(text.slice(i + 1, i + 3), 16) === ch.charCodeAt(0) &&
        HEX_BYTE_RE.test(text.slice(i + 1, i + 3))
      ) {
        i += 3;
      } else {
        return -1;
      }
    }
    return i;
  };
  // Every xtags parameter counts, not just the first, and only a
  // parameter whose name decodes to exactly "xtags": an "?xtags="
  // spelled inside another parameter's value is part of that
  // value.
  const query = beforeFragment.slice(question + 1);
  const parameterRe = /(?:^|&)(?=x|%78)/g;
  let parameterMatch;
  while ((parameterMatch = parameterRe.exec(query)) !== null) {
    if (parameterMatch[0] === '') parameterRe.lastIndex++;
    const nameStart = parameterMatch.index + parameterMatch[0].length;
    const nameEnd = matchWord(query, nameStart, 'xtags');
    if (nameEnd === -1 || query[nameEnd] !== '=') continue;
    const valueStart = nameEnd + 1;
    const amp = query.indexOf('&', valueStart);
    const valueEnd = amp === -1 ? query.length : amp;
    // The flag is one colon-separated segment of the value. Its
    // value ends at a colon (plain or encoded), at the end of the
    // parameter, or at a malformed / non-flag percent remainder
    // ("drc=1%zz" still flags) — never at another digit or letter:
    // drc=10 is a different value.
    const flagsAt = (segmentStart) => {
      const flagEnd = matchWord(query, segmentStart, 'drc=1');
      if (flagEnd === -1 || flagEnd > valueEnd) return false;
      if (flagEnd === valueEnd || query[flagEnd] === ':') return true;
      if (query[flagEnd] !== '%') return false;
      const hex = query.slice(flagEnd + 1, flagEnd + 3);
      if (!HEX_BYTE_RE.test(hex)) return true; // malformed remainder
      const byte = parseInt(hex, 16);
      const isFlagChar =
        (byte >= 0x30 && byte <= 0x39) ||
        (byte >= 0x41 && byte <= 0x5a) ||
        (byte >= 0x61 && byte <= 0x7a) ||
        byte === 0x3d;
      return byte === 0x3a || !isFlagChar;
    };
    // The value's first segment has no separator before it; it is
    // a candidate alongside the separator-led ones.
    if (flagsAt(valueStart)) return true;
    // Separator-led segments, scanned only inside this value (a
    // whole-query regex would walk later parameters' separators
    // too). A separator is a plain or percent-spelled colon.
    for (let i = valueStart; i < valueEnd; i++) {
      let segmentStart = -1;
      if (query[i] === ':') {
        segmentStart = i + 1;
      } else if (
        query[i] === '%' &&
        i + 2 < valueEnd &&
        query[i + 1] === '3' &&
        (query[i + 2] === 'a' || query[i + 2] === 'A')
      ) {
        segmentStart = i + 3;
      }
      if (segmentStart === -1 || segmentStart > valueEnd) continue;
      const first = query[segmentStart];
      const flagStart =
        first === 'd' || (first === '%' && query.slice(segmentStart + 1, segmentStart + 3) === '64');
      if (flagStart && flagsAt(segmentStart)) return true;
    }
  }
  return false;
}

// Video identity is the itag. A format without an itag has no
// identity to dedupe on and is always kept.
function shapeVideo(formats) {
  const seen = new Set();
  const kept = [];
  for (const { f, mime } of formats) {
    const itag = num(f.itag);
    if (itag != null) {
      if (seen.has(itag)) continue;
      seen.add(itag);
    }
    // Sort keys are computed once per format, not per comparison.
    kept.push({ f, mime, height: num(f.height) || 0, fps: num(f.fps) || 0, bitrate: num(f.bitrate) || 0 });
  }
  kept.sort((a, b) => b.height - a.height || b.fps - a.fps || b.bitrate - a.bitrate);
  return kept.map((e) => videoEntry(e.f, e.mime));
}

// Audio identity is (itag, track): one itag exists once per
// language track, and the payload keeps every track. DRC copies are
// dropped when the plain copy of the same identity is present.
// Order, stated once here: the primary group first — the default
// track plus untracked entries such as surround, as one group
// ordered by bitrate alone — then the other tracks grouped per
// track by their best bitrate, bitrate desc inside each track.
// When a primary entry exists the first audio entry is its
// highest-bitrate one, which may be surround (track: null) rather
// than the best default-track stereo entry; with no primary entry
// the first is the best-bitrate other track's best. Pick by track,
// not by position alone.
function shapeAudio(formats) {
  // One representative per identity, in first-seen (priority) order;
  // a plain copy always wins over a DRC copy of the same identity,
  // whichever source or position each came from. A format without an
  // itag has no identity and is always kept.
  //
  // Identity distinguishes three cases a plain track-id string
  // cannot: no track object at all (untracked, e.g. surround), a
  // track object whose id is missing, and a track whose id is the
  // literal string "null". The key therefore carries track presence
  // alongside the id, JSON-encoded so no id can forge a collision.
  const describe = ({ f, mime }) => {
    const track = trackOf(f);
    const { key: trackIdKey } = trackIdOf(track);
    return {
      f,
      mime,
      itag: num(f.itag),
      hasTrack: track !== null,
      trackIdKey,
      isDefault: track?.audioIsDefault === true,
      bitrate: num(f.bitrate) || 0, // sort key, computed once
      // Ordering group for non-primary tracks. A track with an id
      // groups by that id alone, so a label spelled differently by
      // another source never splits one track into two groups.
      // Entries whose track id is missing group by label instead,
      // so distinct id-less tracks do not merge into one group.
      groupKey:
        trackIdKey !== null
          ? JSON.stringify(['id', trackIdKey])
          : JSON.stringify(['label', track !== null, str(track?.displayName, MAX_TRACK_LABEL_LENGTH)]),
    };
  };
  const byIdentity = new Map();
  const kept = [];
  // Default flags some copy stated, including copies dedupe
  // drops: the surviving copy may carry the flag unset while a
  // dropped copy of the same identity stated it. For a track with
  // an id the flag names the whole track; for an id-less track it
  // is recorded against the identity alone, so it makes the
  // surviving entry itself primary without pulling other id-less
  // entries that merely share its label into the primary group.
  const droppedDefaultIds = new Set();
  const droppedDefaultIdentities = new Set();
  const noteDropped = (entry, key) => {
    if (!entry.isDefault) return;
    droppedDefaultIdentities.add(key);
    if (entry.trackIdKey !== null) {
      droppedDefaultIds.add(JSON.stringify(entry.trackIdKey));
    }
  };
  for (const wrapper of formats) {
    const f = wrapper.f;
    const entry = describe(wrapper);
    if (entry.itag == null) {
      kept.push(entry);
      continue;
    }
    const key = JSON.stringify([entry.itag, entry.hasTrack, entry.trackIdKey]);
    entry.identityKey = key;
    const prev = byIdentity.get(key);
    if (!prev) {
      entry.drc = isDrc(f.url);
      byIdentity.set(key, entry);
      kept.push(entry);
    } else if (prev.drc && !isDrc(f.url)) {
      // The plain copy wins; identity is the same, but the winning
      // copy's own track fields (label, default flag) are the ones
      // ordering must see. The displaced DRC copy's default flag
      // still counts, as recorded by noteDropped.
      noteDropped(prev, key);
      Object.assign(prev, entry, { drc: false });
    } else {
      noteDropped(entry, key);
    }
  }

  const defaultIds = new Set([
    ...droppedDefaultIds,
    ...kept
      .filter((e) => e.isDefault && e.trackIdKey !== null)
      .map((e) => JSON.stringify(e.trackIdKey)),
  ]);
  const trackBest = new Map();
  const trackOrder = new Map();
  for (const e of kept) {
    // Primary membership (order: see shapeAudio header). An id-less
    // tracked entry is primary only when it, or a dropped copy of
    // its own identity, is flagged default — never merely because
    // its id is null or its label matches.
    e.primary =
      !e.hasTrack ||
      e.isDefault ||
      (e.identityKey !== undefined && droppedDefaultIdentities.has(e.identityKey)) ||
      (e.trackIdKey !== null && defaultIds.has(JSON.stringify(e.trackIdKey)));
    if (!trackOrder.has(e.groupKey)) trackOrder.set(e.groupKey, trackOrder.size);
    if (!e.primary) {
      trackBest.set(e.groupKey, Math.max(trackBest.get(e.groupKey) ?? 0, e.bitrate));
    }
  }
  kept.sort((a, b) => {
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    if (!a.primary) { // other tracks stay grouped; primary is bitrate alone
      const byTrack =
        (trackBest.get(b.groupKey) ?? 0) - (trackBest.get(a.groupKey) ?? 0) ||
        trackOrder.get(a.groupKey) - trackOrder.get(b.groupKey);
      if (byTrack) return byTrack;
    }
    return b.bitrate - a.bitrate;
  });
  return kept.map((e) => audioEntry(e.f, e.mime));
}

// A format is usable when it carries a usable URL and is a video
// or audio track. Usable means a pre-grouping candidate:
// groupStreams may still drop it as a duplicate identity or a DRC
// copy. service.js uses this to treat an OK playability with zero
// usable formats as a failed fetch instead of a successful empty
// answer.
//
// The URL conditions in full are the contract in docs/api.md
// (形式URLの条件); the reason for them is that the payload is
// handed to clients that fetch these URLs, so an upstream answer
// naming a non-public destination — private, loopback, link-local,
// metadata, reserved names — would aim those clients at internal
// addresses. The raw text is checked as well as the parsed URL:
// the parser silently strips some control characters and treats a
// backslash as a path delimiter, so a URL spelled with either is
// not the URL it parses as. The parser has already normalized
// exotic IPv4 spellings to dotted decimal by the time the hostname
// is judged here.
const isNonPublicIpv4 = (a, b, c) =>
  a === 0 || // "this host on this network" 0.0.0.0/8
  a === 10 || // private
  a === 127 || // loopback
  (a === 169 && b === 254) || // link-local, metadata included
  (a === 172 && b >= 16 && b <= 31) || // private
  (a === 192 && b === 168) || // private
  (a === 100 && b >= 64 && b <= 127) || // CGNAT shared space
  (a === 198 && (b === 18 || b === 19)) || // benchmarking
  (a === 192 && b === 0 && (c === 0 || c === 2)) || // protocol assignments / TEST-NET-1
  (a === 198 && b === 51 && c === 100) || // TEST-NET-2 (documentation)
  (a === 203 && b === 0 && c === 113) || // TEST-NET-3 (documentation)
  (a === 192 && b === 88 && c === 99) || // deprecated 6to4 relay anycast
  a >= 224; // multicast and reserved, broadcast included

// The eight 16-bit groups of an IPv6 literal, or null when the
// spelling is not one. The URL parser has already normalized
// the literal — an embedded dotted IPv4 tail arrives as hex
// groups ("::ffff:127.0.0.1" as "::ffff:7f00:1") — so only hex
// groups are spelled here.
const ipv6Groups = (host) => {
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const parse = (part) =>
    part === '' ? [] : part.split(':').map((g) => (IPV6_GROUP_RE.test(g) ? parseInt(g, 16) : NaN));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const groups =
    halves.length === 2
      ? [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail]
      : head;
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : null;
};

// Reserved / special-use suffixes that never name a public
// stream host: mDNS and local-network names, internal
// namespaces, and overlay-network names (Tor / I2P) a client
// must never be aimed at.
const NON_PUBLIC_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'localdomain',
  'home.arpa',
  'lan',
  'home',
  'corp',
  'intranet',
  'private',
  'onion',
  'i2p',
  // Reserved special-use names (RFC 2606 / RFC 9476): test,
  // invalid, example and alt never name a public host either.
  'test',
  'invalid',
  'example',
  'alt',
];

const isNonPublicHost = (hostname) => {
  let host = hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  // A trailing dot names the same host ("localhost." is
  // localhost, "printer.local." is mDNS): judge the name without
  // it, or the dot walks straight past every suffix rule below.
  // A public name keeps its verdict ("example.com." stays usable).
  host = host.replace(/\.+$/, '');
  // The bare suffix itself is refused too, like the
  // single-label names it stands for.
  if (NON_PUBLIC_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
    return true;
  }
  const v4 = host.match(IPV4_RE);
  if (v4) return isNonPublicIpv4(Number(v4[1]), Number(v4[2]), Number(v4[3]));
  if (host.includes(':')) {
    // IPv6 literal (zone ids never name a public stream host).
    if (host.includes('%')) return true;
    const groups = ipv6Groups(host);
    if (!groups) return true;
    // Only global unicast (2000::/3) can be a public destination.
    // Everything outside it is refused as a class — unspecified
    // and loopback, IPv4-mapped / translated / compatible forms,
    // NAT64 (64:ff9b::/96 and its local-use sibling), discard
    // (100::/64), SRv6 SIDs (5f00::/16), unique-local,
    // site-local (fec0::/10), link-local and multicast — instead
    // of enumerating each range and leaking the next spelling of
    // an embedded or internal address.
    if ((groups[0] & 0xe000) !== 0x2000) return true;
    // Inside global unicast, the special-purpose ranges that are
    // not ordinary public hosts are refused too: the
    // documentation prefixes, and the IETF protocol-assignment
    // block 2001::/23, which carries Teredo tunnelling (an
    // obfuscated embedded IPv4), benchmarking and ORCHID
    // identifiers among its assignments.
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true; // documentation
    if (groups[0] === 0x3fff && groups[1] < 0x1000) return true; // documentation 3fff::/20
    if (groups[0] === 0x2001 && groups[1] < 0x0200) return true; // 2001::/23
    // 6to4 (2002::/16) routes to its embedded IPv4: judged by
    // that address, so a private embedded address is refused
    // while a public one stays usable.
    if (groups[0] === 0x2002) {
      return isNonPublicIpv4(groups[1] >> 8, groups[1] & 0xff, groups[2] >> 8);
    }
    return false;
  }
  return false;
};

const isUsableUrl = (url) => {
  if (typeof url !== 'string' || url.length > MAX_URL_LENGTH) return false;
  if (/[\x00-\x20\x7f\\]/.test(url)) return false;
  const authority = url.match(HTTPS_AUTHORITY_RE)?.[1];
  if (!authority || authority.includes('@')) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname === '' ||
    // Only the default https port: an explicit ":443" parses to
    // an empty port, so any port still spelled here is another
    // service on that host, not a stream endpoint.
    parsed.port !== '' ||
    isNonPublicHost(parsed.hostname) ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return false;
  }
  // A DNS name must be well-formed and dotted (hostname.js): a
  // single label could be expanded by a resolver's search
  // domains into an internal name the URL never spelled. IP
  // literals are judged by isNonPublicHost above.
  return isWellFormedHostname(parsed.hostname, { requireDot: true });
};

// Classify one format once: its kind and parsed MIME, or null
// when it is not usable. Validation (URL parsing above all) is
// the expensive part of shaping, and the same format object is
// judged several times per round — usable-streams check,
// both-groups check, grouping — and again on every round that
// reuses a cached source. The result is therefore memoized per
// format object, keyed also on the exact url/mimeType strings it
// was judged from: a format whose url or mimeType changed since
// is judged afresh, so the memo can never serve a stale verdict.
const classificationMemo = new WeakMap(); // format -> { url, mimeType, result }
const classifyFormat = (f) => {
  const memoizable = f !== null && typeof f === 'object';
  if (memoizable) {
    const memo = classificationMemo.get(f);
    if (memo && memo.url === f.url && memo.mimeType === f.mimeType) return memo.result;
  }
  let result = null;
  if (isUsableUrl(f?.url) && typeof f.mimeType === 'string' && f.mimeType.length <= MAX_MIME_LENGTH) {
    // A non-empty subtype is required: "video/" and "video/; ..."
    // name no container at all.
    const kind = f.mimeType.match(MIME_KIND_RE)?.[1].toLowerCase();
    if (kind) {
      const mime = parseMime(f.mimeType);
      // No codecs stated (or an empty codecs="") is usable with
      // codecs: null; codecs stated past the cap is not usable.
      if (
        mime.container.length <= MAX_CONTAINER_LENGTH &&
        (mime.codecs === null || mime.codecs.length <= MAX_CODECS_LENGTH)
      ) {
        result = { kind, mime };
      }
    }
  }
  if (memoizable) {
    classificationMemo.set(f, { url: f.url, mimeType: f.mimeType, result });
  }
  return result;
};

const isUsableFormat = (f) => classifyFormat(f) !== null;

const adaptiveFormats = (data) =>
  Array.isArray(data?.streamingData?.adaptiveFormats)
    ? data.streamingData.adaptiveFormats
    : [];

const hasUsableStreams = (data) => adaptiveFormats(data).some(isUsableFormat);

// One source carries both groups. service.js requires this of the
// track-complete source and of VR separately before a payload counts
// as complete: a video-only source merged with an audio-only source
// fills both payload groups without either source being whole.
const hasVideoAndAudio = (data) => {
  let video = false;
  let audio = false;
  for (const f of adaptiveFormats(data)) {
    const classified = classifyFormat(f);
    if (!classified) continue;
    if (classified.kind === 'video') video = true;
    else audio = true;
    if (video && audio) return true;
  }
  return false;
};

// The URL lifetime one source states, in seconds (null when it does
// not state one), capped at the ~21540s URLs actually live. A
// stated non-positive value is returned as stated: service.js
// treats it as a failed fetch, so it must not collapse into the
// "not stated" null here.
const expiresInSecondsOf = (data) => {
  const raw = data?.streamingData?.expiresInSeconds;
  const v = numRaw(raw);
  if (v !== null) return Math.min(v, MAX_EXPIRES_IN_SECONDS);
  // A stated magnitude that overflows to Infinity ("1e999", or a
  // JSON number past the double range) is a stated lifetime, not
  // a missing one: a huge positive value caps at the usual
  // ceiling instead of collapsing into "not stated", and a huge
  // negative one stays a stated non-positive value for
  // service.js's expired-fetch judgement.
  if (typeof raw === 'number') {
    if (raw === Infinity) return MAX_EXPIRES_IN_SECONDS;
    if (raw === -Infinity) return -1;
    return null;
  }
  if (
    typeof raw === 'string' &&
    raw.length <= MAX_NUMERIC_LENGTH &&
    NUMERIC_RE.test(raw.trim())
  ) {
    const n = Number(raw);
    if (n === Infinity) return MAX_EXPIRES_IN_SECONDS;
    if (n === -Infinity) return -1;
  }
  return null;
};

function groupStreams(adaptiveSources) {
  // Only adaptiveFormats are consumed. A source response may also
  // carry muxed formats; they are not part of this API's spec.
  const video = [];
  const audio = [];
  for (const data of adaptiveSources) {
    for (const f of adaptiveFormats(data)) {
      const classified = classifyFormat(f);
      if (!classified) continue;
      // The parsed MIME rides along so shaping never re-parses it.
      (classified.kind === 'video' ? video : audio).push({ f, mime: classified.mime });
    }
  }
  return { video: shapeVideo(video), audio: shapeAudio(audio) };
}

// The payload is built from whichever sources answered; service.js
// only calls this with at least one usable source, so the groups
// are never both empty here. Metadata fields fall back per field
// to later sources when the first source did not provide them.
function buildPayload(id, adaptiveSources) {
  const streams = groupStreams(adaptiveSources);
  // An empty string is a missing value, not an answer: an empty
  // title (or duration) from one source falls through to the next.
  const first = (pick, valid) => {
    for (const data of adaptiveSources) {
      const v = pick(data);
      if (valid(v)) return v;
    }
    return null;
  };
  return {
    id,
    // A whitespace-only title is no title, and an over-long one is
    // treated as missing (see MAX_TITLE_LENGTH): both fall through
    // to the next source. A kept title is returned as stated.
    title: first(
      (d) => d.videoDetails?.title,
      // Length first: an over-long title is refused without
      // trimming (scanning) it.
      (v) => typeof v === 'string' && v.length <= MAX_TITLE_LENGTH && v.trim() !== ''
    ),
    duration: num(first((d) => d.videoDetails?.lengthSeconds, (v) => num(v) !== null)),
    // The merged set is only as long-lived as its shortest-lived
    // source: the minimum stated lifetime, excluding sources that
    // state none and sub-second lifetimes (already-dead sources do
    // not drag the minimum down). Null when none qualify.
    expiresInSeconds: (() => {
      const values = adaptiveSources
        .map((d) => expiresInSecondsOf(d))
        .filter((v) => v !== null && v >= MIN_EXPIRES_IN_SECONDS);
      return values.length ? Math.min(...values) : null;
    })(),
    streams,
  };
}

// The copy of a player response worth keeping in the response
// cache. Retained scope, exactly: playabilityStatus.status;
// videoDetails videoId/title/lengthSeconds; streamingData
// expiresInSeconds and adaptiveFormats, each format keeping only
// FORMAT_FIELDS plus audioTrack id/displayName/audioIsDefault.
// Everything else — playability reason included — is dropped, so
// the trimmed copy supports the checks that run on a cached answer
// (shaping, usability, expiry, video identity, format count), not
// every judgement the original supported. Within that scope,
// presence is preserved and values past their sanity caps are
// dropped only where they already read as missing/unusable, so no
// verdict changes. The format count is preserved too (an unusable
// entry trims to an empty object, still counted, still unusable).
// A player response can carry megabytes of fields this API never
// reads; caching the whole body per video would let the
// entry-count cap retain far more memory than the payloads serve.
const FORMAT_FIELDS = [
  'itag', 'qualityLabel', 'mimeType', 'width', 'height', 'fps',
  'bitrate', 'contentLength', 'audioSampleRate', 'url',
];
const trimFormat = (f) => {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return {};
  const out = {};
  for (const field of FORMAT_FIELDS) {
    if (!(field in f)) continue;
    const v = f[field];
    // Every kept field is a scalar; a nested object in a scalar
    // slot already reads as missing/null and is not retained.
    if (v !== null && typeof v === 'object') continue;
    if (field === 'url' && (typeof v !== 'string' || v.length > MAX_URL_LENGTH)) continue;
    if (field === 'mimeType' && (typeof v !== 'string' || v.length > MAX_MIME_LENGTH)) continue;
    if (field === 'qualityLabel' && (typeof v !== 'string' || v.length > MAX_QUALITY_LENGTH)) continue;
    // A numeric field stated as an over-long string already reads
    // as null; a huge string in a numeric slot is not kept.
    if (typeof v === 'string' && v.length > MAX_NUMERIC_LENGTH &&
        field !== 'url' && field !== 'mimeType' && field !== 'qualityLabel') continue;
    out[field] = v;
  }
  const track = trackOf(f);
  if (track) {
    const trimmedTrack = {};
    if ('id' in track && (track.id === null || typeof track.id !== 'object') &&
        !(typeof track.id === 'string' && track.id.length > MAX_TRACK_ID_LENGTH)) {
      trimmedTrack.id = track.id;
    }
    if ('displayName' in track && typeof track.displayName === 'string' &&
        track.displayName.length <= MAX_TRACK_LABEL_LENGTH) {
      trimmedTrack.displayName = track.displayName;
    }
    if ('audioIsDefault' in track && typeof track.audioIsDefault === 'boolean') {
      trimmedTrack.audioIsDefault = track.audioIsDefault;
    }
    out.audioTrack = trimmedTrack;
  } else if ('audioTrack' in f && (f.audioTrack === null || typeof f.audioTrack !== 'object')) {
    out.audioTrack = f.audioTrack;
  }
  return out;
};

function trimPlayerResponse(data) {
  const details =
    data?.videoDetails && typeof data.videoDetails === 'object' && !Array.isArray(data.videoDetails)
      ? data.videoDetails
      : null;
  const streaming =
    data?.streamingData && typeof data.streamingData === 'object' && !Array.isArray(data.streamingData)
      ? data.streamingData
      : null;
  const out = {
    playabilityStatus: {
      status: typeof data?.playabilityStatus?.status === 'string'
        ? data.playabilityStatus.status
        : undefined,
    },
    videoDetails: {},
    streamingData: { adaptiveFormats: adaptiveFormats(data).map(trimFormat) },
  };
  if (details) {
    if ('videoId' in details &&
        (details.videoId === null || typeof details.videoId !== 'object')) {
      out.videoDetails.videoId = details.videoId;
    }
    if ('title' in details && typeof details.title === 'string' &&
        details.title.length <= MAX_TITLE_LENGTH) {
      out.videoDetails.title = details.title;
    }
    if ('lengthSeconds' in details &&
        (details.lengthSeconds === null || typeof details.lengthSeconds !== 'object') &&
        !(typeof details.lengthSeconds === 'string' &&
          details.lengthSeconds.length > MAX_NUMERIC_LENGTH)) {
      out.videoDetails.lengthSeconds = details.lengthSeconds;
    }
  }
  if (streaming && 'expiresInSeconds' in streaming &&
      (streaming.expiresInSeconds === null ||
        typeof streaming.expiresInSeconds !== 'object') &&
      !(typeof streaming.expiresInSeconds === 'string' &&
        streaming.expiresInSeconds.length > MAX_NUMERIC_LENGTH)) {
    out.streamingData.expiresInSeconds = streaming.expiresInSeconds;
  }
  return out;
}

module.exports = {
  buildPayload,
  hasUsableStreams,
  hasVideoAndAudio,
  expiresInSecondsOf,
  adaptiveFormats,
  trimPlayerResponse,
  MAX_FORMATS_PER_SOURCE,
  MIN_EXPIRES_IN_SECONDS,
};
