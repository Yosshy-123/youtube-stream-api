'use strict';
// Shaping: adaptive-source responses in, API payload out. No
// I/O; the only state is the classification memo below.
// Sources arrive in priority order (service.js) and merge as a
// union; on identical format identity the earlier source wins,
// except that a plain audio copy displaces a DRC copy.

const { isWellFormedHostname, IPV4_RE } = require('./hostname');

// Numeric fields arrive in one form each, measured upstream:
// itag/width/height/fps/bitrate are JSON numbers (num), and
// size/sampleRate/duration/expiresInSeconds are integer
// strings (numText). The other arrival form is not read.
// A finite JSON number is taken as stated, fraction and sign
// included. An integer string is read only in that spelling,
// a leading minus included and a leading plus not; a
// non-finite result is null.
// expiresInSeconds uses numText, so a numeric statement there
// is invalid (NaN from expiresInSecondsOf, failing the route
// as 502), distinct from a stated expired value.
const INTEGER_TEXT_RE = /^-?\d+$/;
const num = (v) =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const numText = (v) => {
  if (typeof v !== 'string' || !INTEGER_TEXT_RE.test(v)) return null;
  const parsed = Number(v);
  return Number.isFinite(parsed) ? parsed : null;
};

// String fields as stated, empty and whitespace-only
// included; only a non-string is missing (null).
const str = (v) => (typeof v === 'string' ? v : null);

// Sort keys only: a missing or negative stated value reads
// as 0, so the two tie instead of the negative sorting
// below the missing. The stated value itself is returned
// as stated either way.
const sortKey = (v) => (v > 0 ? v : 0);

// Only the parts this API returns are judged: the kind, the
// subtype token immediately after it, and the first occurrence
// of the measured codecs spelling `; codecs="..."` after it.
// This is a spelling search, not parameter parsing: other
// parameters and trailing text are not judged, so a malformed
// unrelated parameter does not drop a format whose kind and
// container are stated, and the spelling inside other text
// still counts. The subtype token excludes "*", so a wildcard
// is not a subtype.
const MIME_HEAD_RE = /^(video|audio)\/([!#$%&'+.^_`|~0-9A-Za-z-]+)/i;
const MIME_CODECS_RE = /; codecs="([^"]*)"/;
const HTTPS_AUTHORITY_RE = /^https:\/\/([^/?#\\]+)/i;
// A plain authority: lowercase dotted DNS labels of 1-63
// chars, alphanumeric with interior hyphens only, no port,
// userinfo, percent-encoding, non-ASCII or trailing dot
// (isUsableUrl's fast path).
const PLAIN_AUTHORITY_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
// A final label the URL parser reads as an IPv4 number --
// decimal or hex spelling -- is not a plain authority for
// isUsableUrl's fast path: the parser rewrites 1.2.3 to
// 1.2.0.3 and refuses a.123 outright, so its hostname is
// not the spelling itself.
const NUMERIC_FINAL_LABEL_RE = /(?:^|\.)(?:\d+|0x[0-9a-f]*)$/;

// No host allowlist: isUsableUrl accepts a dotted DNS name
// on the default port with no userinfo or IP literal, and
// rejects non-public destinations.
// Nothing in this code fixes the set of upstream hostnames, so
// an allowlist would be an invented restriction. There is no
// format-count cap either: the response byte cap (player.js)
// bounds what one source can state, and a cap would drop
// formats upstream stated. The cost is synchronous shaping
// time growing with the stated count: a response near the
// byte cap stating on the order of two hundred thousand
// minimal formats takes on the order of a second of
// synchronous time in total across classification, copying,
// shaping and serialization (the exact time depends on the
// machine), delaying every other request meanwhile.
// Null when the kind/subtype head is absent. The container
// is lower-cased. codecs is the measured spelling's value
// as stated, or null when that spelling is absent.
function parseMime(mimeType) {
  const m = mimeType.match(MIME_HEAD_RE);
  if (!m) return null;
  return {
    kind: m[1].toLowerCase(),
    mime: {
      container: m[2].toLowerCase(),
      codecs: mimeType.match(MIME_CODECS_RE)?.[1] ?? null,
    },
  };
}

// Where a nested object's presence itself matters, a record
// is a non-null, non-array object; anything else is missing.
// An array-form audioTrack is therefore no track: the entry
// is untracked, and the cacheable copy retains no track.
const recordOf = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
const trackOf = (f) => recordOf(f.audioTrack);

// Every entry field is always present; unprovided is null,
// never a missing key, and never drops the format. Only an
// unusable URL or MIME type drops it (classifyFormat). Entry
// builders reuse the sort keys already computed, so no numeric
// field is parsed twice. The upstream fields read here, in
// shapeVideo/shapeAudio and in buildPayload are the ones
// VIDEO_FIELDS/AUDIO_FIELDS/TRACK_FIELDS and
// cacheablePlayerResponse below retain: a field read on a
// fresh answer but not retained there would silently read
// as missing on a cached answer, so the two lists change
// together.
function videoEntry({ f, mime, itag, height, fps, bitrate }) {
  return {
    itag,
    quality: str(f.qualityLabel),
    ...mime,
    width: num(f.width),
    height,
    fps,
    bitrate,
    size: numText(f.contentLength),
    url: f.url,
  };
}

function audioEntry({ f, mime, itag, bitrate, track, trackId, trackLabel }) {
  return {
    itag,
    ...mime,
    bitrate,
    sampleRate: numText(f.audioSampleRate),
    size: numText(f.contentLength),
    track: track
      ? {
          id: trackId,
          label: trackLabel,
          isDefault:
            typeof track.audioIsDefault === 'boolean' ? track.audioIsDefault : null,
        }
      : null,
    url: f.url,
  };
}

// DRC copy: displaced only when a plain copy of the same
// claimed identity is present (shapeAudio); a DRC-only
// identity is kept, and copies claiming no identity are all
// kept. An xtags query parameter whose value, percent-decoded
// once and split on ":", has a segment exactly "drc=1" (the
// spelling upstream states). Only the query is read: the
// text after the first "?" and before the fragment, split on
// "&" — an xtags spelled in the path, inside another
// parameter's value, or in the fragment is not a parameter.
// An undecodable xtags value does not flag DRC, but another
// xtags parameter still can.
function isDrc(url) {
  const beforeFragment = url.split('#', 1)[0];
  const queryStart = beforeFragment.indexOf('?');
  if (queryStart === -1) return false;
  for (const parameter of beforeFragment.slice(queryStart + 1).split('&')) {
    if (!parameter.startsWith('xtags=')) continue;
    let value;
    try {
      value = decodeURIComponent(parameter.slice('xtags='.length));
    } catch {
      continue;
    }
    if (value.split(':').includes('drc=1')) return true;
  }
  return false;
}

// Video identity is the itag; without one, always kept.
function shapeVideo(formats) {
  const seen = new Set();
  const kept = [];
  for (const { f, mime } of formats) {
    const itag = num(f.itag);
    if (itag !== null) {
      if (seen.has(itag)) continue;
      seen.add(itag);
    }
    // Sort keys are the entry's own fields (sortKey).
    kept.push(videoEntry({
      f, mime, itag,
      height: num(f.height), fps: num(f.fps), bitrate: num(f.bitrate),
    }));
  }
  kept.sort(
    (a, b) =>
      sortKey(b.height) - sortKey(a.height) ||
      sortKey(b.fps) - sortKey(a.fps) ||
      sortKey(b.bitrate) - sortKey(a.bitrate)
  );
  return kept;
}

// Audio identity is (itag, track): with a non-empty id, the
// id alone; otherwise with a non-empty label, the label as
// stated, so distinct tracks do not merge on an empty string;
// with neither, no identity is claimed and the entry is
// always kept, as is an entry without an itag; untracked is
// its own identity. Empty id/label values are still returned
// as stated. Order: default track first (bitrate desc, so
// audio[0] is its best entry when one exists), then untracked
// entries such as surround (bitrate desc), then other tracks
// grouped by their best bitrate, bitrate desc inside. An
// entry's own default flag alone places it; no flag is
// propagated from another entry or a dropped copy. Pick by
// track, not position alone.
function shapeAudio(formats) {
  // One representative per identity, first-seen order; a plain
  // copy always wins over DRC. Without an itag, always kept.
  // The group key doubles as the track half of the identity:
  // it distinguishes no track object, a non-empty id, and a
  // non-empty label; a track with neither shares the
  // no-identity ordering group. The id:/label: prefixes keep
  // the two namespaces apart, so no id or label can forge a
  // collision with the other or with the fixed keys.
  const byIdentity = new Map();
  const kept = [];
  for (const { f, mime } of formats) {
    const track = trackOf(f);
    const trackId = str(track?.id);
    const trackLabel = str(track?.displayName);
    const bitrate = num(f.bitrate);
    const entry = {
      f,
      mime,
      itag: num(f.itag),
      track,
      trackId,
      trackLabel,
      bitrate,
      // 0 default track, 1 untracked, 2 other tracked.
      rank: track?.audioIsDefault === true ? 0 : track === null ? 1 : 2,
      groupKey: trackId
        ? `id:${trackId}`
        : trackLabel
          ? `label:${trackLabel}`
          : track !== null
            ? 'tracked'
            : 'untracked',
    };
    if (entry.itag === null || entry.groupKey === 'tracked') {
      kept.push(entry);
      continue;
    }
    // The itag's spelling contains no space, so the first
    // space separates it from the group key exactly.
    const key = `${entry.itag} ${entry.groupKey}`;
    const prev = byIdentity.get(key);
    if (!prev) {
      entry.drc = isDrc(entry.f.url);
      byIdentity.set(key, entry);
      kept.push(entry);
    } else if (prev.drc && !isDrc(entry.f.url)) {
      // Ordering must see the winning copy's track fields.
      Object.assign(prev, entry, { drc: false });
    }
  }

  // Per non-default track group: its best bitrate and its
  // first-seen order, the two sort keys for rank 2.
  const trackStats = new Map();
  for (const e of kept) {
    if (e.rank !== 2) continue;
    const stats = trackStats.get(e.groupKey);
    if (stats) stats.best = Math.max(stats.best, sortKey(e.bitrate));
    else trackStats.set(e.groupKey, { best: sortKey(e.bitrate), order: trackStats.size });
  }
  kept.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.rank === 2) {
      const aStats = trackStats.get(a.groupKey);
      const bStats = trackStats.get(b.groupKey);
      const byTrack = bStats.best - aStats.best || aStats.order - bStats.order;
      if (byTrack) return byTrack;
    }
    return sortKey(b.bitrate) - sortKey(a.bitrate);
  });
  return kept.map(audioEntry);
}

// Usable = usable URL and a video/audio track. It is a
// pre-grouping candidate: grouping may still drop it as a
// duplicate or DRC copy. route.js treats OK playability with
// zero usable formats as a failed fetch.
//
// URL conditions are the docs/format-selection.md contract.
// Reason: clients fetch these URLs, so a non-public
// destination would aim them at internal addresses. Raw
// text is checked as well as the parsed URL: the parser
// strips some control characters and treats backslash as a
// delimiter, so such a spelling is not the URL it parses as.
const NON_PUBLIC_LABELS = new Set([
  'localhost', 'local', 'internal', 'localdomain', 'arpa', 'lan', 'home',
  'corp', 'intranet', 'private', 'onion', 'i2p',
  // Reserved special-use names (RFC 2606 / RFC 9476).
  'test', 'invalid', 'example', 'alt',
]);

// The input is a parsed URL hostname, already lower-cased by
// the parser.
const isNonPublicHost = (hostname) => {
  // Judge without one trailing dot, or "a.localhost." walks
  // past the label check below. More dots fail the hostname
  // judgment in isUsableUrl.
  const host = hostname.replace(/\.$/, '');
  // IP literals are refused outright, not judged by range. The
  // parser brackets IPv6 and normalizes IPv4, so these two
  // shapes are every literal.
  if (host.startsWith('[') || IPV4_RE.test(host)) return true;
  // A non-public final label, with a dot before it.
  return host.includes('.') &&
    NON_PUBLIC_LABELS.has(host.slice(host.lastIndexOf('.') + 1));
};

const isUsableUrl = (url) => {
  if (typeof url !== 'string') return false;
  // Raw control or space characters matter in the authority,
  // where parser stripping changes the destination; past it
  // they are accepted as stated, except CR/LF anywhere: a
  // raw CR/LF is header-injection material for a naive
  // client while parsers strip it, so the stated URL is
  // not the read URL. A backslash matters in the authority,
  // too, and in the segment before the first /, ? or # when
  // an @ follows it in that segment (below).
  const authority = url.match(HTTPS_AUTHORITY_RE)?.[1];
  if (!authority || authority.includes('@')) return false;
  if (/[\x00-\x20\x7f]/.test(authority) || /[\r\n]/.test(url)) return false;
  // A backslash before the first /, ? or #, with an @ after
  // it in that segment, is read as the path delimiter here
  // but as userinfo by some RFC 3986 clients (ffmpeg and
  // Python, and curl for the spellings without a space),
  // which then take the text after the @ as the host: the
  // destination differs by reader, so the format is
  // excluded, at the cost of a spelling this parser alone
  // would read as the public host. With no such @, no
  // reading names another reachable host (an RFC reading
  // may reject the URL).
  const segment = url.slice('https://'.length).split(/[/?#]/, 1)[0];
  const backslash = segment.indexOf('\\');
  if (backslash !== -1 && segment.indexOf('@', backslash) !== -1) return false;
  // A plain authority (PLAIN_AUTHORITY_RE) within the
  // 167-byte spelling bound below is judged by the
  // non-public check alone: its percent-decoded form is
  // itself, with no IDNA deviation character in it, its
  // byte length is its length, and the parser reads its
  // hostname as itself with no port, well-formed as
  // spelled -- so the decoding, byte-length, parsing and
  // hostname judgments below would each pass it, and only
  // the non-public judgment can refuse it. Every other
  // spelling takes those judgments unchanged. This is the
  // measured shape upstream states, and classification
  // runs once per format in a response the byte cap bounds
  // by size, not by format count: the full judgments per
  // format are the longest synchronous stretch a large
  // format list imposes.
  if (
    authority.length <= 167 &&
    PLAIN_AUTHORITY_RE.test(authority) &&
    !NUMERIC_FINAL_LABEL_RE.test(authority)
  ) {
    return !isNonPublicHost(authority);
  }
  // The IDNA deviation characters are read as different
  // hosts by reader: the URL parser applies UTS #46
  // non-transitional processing (faß.de becomes
  // xn--fa-hia.de), while IDNA2003 readers map ß to "ss"
  // (fass.de), final sigma to sigma, and drop ZWJ/ZWNJ,
  // naming a different registrable domain. Those characters
  // alone are refused in the authority; other non-ASCII
  // names (münchen.de) read as the same punycode under both,
  // and the punycode spelling itself is ASCII. Past the
  // authority, non-ASCII changes no destination. The
  // percent-decoded authority is judged too: fa%C3%9F.de is
  // decoded and then read the same divergent way. An
  // authority that does not decode is judged as spelled;
  // URL parsing rejects it below.
  let decodedAuthority;
  try {
    decodedAuthority = decodeURIComponent(authority);
  } catch {
    decodedAuthority = authority;
  }
  if (/[ßẞς\u200c\u200d]/.test(decodedAuthority)) return false;
  // The host as spelled, port spelling aside, is at most 167
  // bytes: ffmpeg truncates a proxy CONNECT authority at 171
  // bytes, and ":443" needs four of them, so a longer spelling
  // loses port digits or the tail of the host itself and can
  // be made to end at a non-public suffix the full name only
  // contains. The spelling's byte length is judged, not the
  // parsed name's, so a long percent-escaped spelling of a
  // short name is refused too: the cost is a valid long host
  // dropped for one client's proxy path.
  if (Buffer.byteLength(authority.replace(/:\d*$/, '')) > 167) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (
    // Only the default https port: ":443" parses empty, so any
    // port still spelled is another service on that host.
    parsed.port !== '' ||
    isNonPublicHost(parsed.hostname)
  ) {
    return false;
  }
  // Well-formed and dotted (hostname.js): a single label could
  // be expanded by search domains into an internal name.
  return isWellFormedHostname(parsed.hostname, { requireDot: true, allowUnderscore: false });
};

// Classify once per format object, memoized: URL validation is
// the expensive part and the same object is judged repeatedly,
// including across rounds reusing a cached source. Format
// objects are never mutated after parsing/trimming, so the
// memo cannot go stale.
const classificationMemo = new WeakMap();
const classifyFormat = (f) => {
  const memo = classificationMemo.get(f);
  if (memo !== undefined) return memo;
  const result =
    isUsableUrl(f?.url) && typeof f.mimeType === 'string' ? parseMime(f.mimeType) : null;
  if (f !== null && typeof f === 'object') classificationMemo.set(f, result);
  return result;
};

const adaptiveFormats = (data) => {
  const formats = data.streamingData?.adaptiveFormats;
  return Array.isArray(formats) ? formats : [];
};

// Which groups one source carries, by usable formats
// (route.js: the usable-stream judgment, carried on the
// outcome for service.js's completeness judgments).
const streamGroups = (data) => {
  const groups = { video: false, audio: false };
  for (const f of adaptiveFormats(data)) {
    const classified = classifyFormat(f);
    if (!classified) continue;
    groups[classified.kind] = true;
    if (groups.video && groups.audio) break;
  }
  return groups;
};

// Stated URL lifetime: the integer-string value as stated,
// non-positive included (service.js: expired fetch). Anything
// else is NaN (invalid statement, failed fetch) — never
// collapsed into a usable or merely-expired value.
const expiresInSecondsOf = (data) =>
  numText(data.streamingData?.expiresInSeconds) ?? NaN;

function shapeMergedStreams(adaptiveSources) {
  // Muxed formats are not part of this API's spec.
  const video = [];
  const audio = [];
  for (const data of adaptiveSources) {
    for (const f of adaptiveFormats(data)) {
      const classified = classifyFormat(f);
      if (!classified) continue;
      (classified.kind === 'video' ? video : audio).push({ f, mime: classified.mime });
    }
  }
  return { video: shapeVideo(video), audio: shapeAudio(audio) };
}

// service.js calls this only with at least one usable source.
// Metadata falls back per field to later sources.
function buildPayload(id, adaptiveSources) {
  const streams = shapeMergedStreams(adaptiveSources);
  // First non-empty stated title. An empty title is still
  // returned when no source states a non-empty one; it does
  // not stop the fallback to a later source's title.
  const titles = adaptiveSources.map((d) => str(d.videoDetails?.title));
  return {
    id,
    title: titles.find((v) => v !== null && v !== '') ??
      titles.find((v) => v !== null) ?? null,
    duration:
      adaptiveSources
        .map((d) => numText(d.videoDetails?.lengthSeconds))
        .find((v) => v !== null) ?? null,
    // Shortest-lived source bounds the merged set. Every source
    // here stated a usable lifetime (service.js filtered).
    expiresInSeconds: Math.min(...adaptiveSources.map(expiresInSecondsOf)),
    streams,
  };
}

// The cacheable copy of a player response: the retained
// counterpart of the fields the entry builders, shaping and
// buildPayload read (see the note at videoEntry). Retained
// exactly: title/lengthSeconds, expiresInSeconds, and
// the usable adaptiveFormats (the fields shaping reads
// for that format's kind, plus audioTrack
// id/displayName/audioIsDefault on audio) — enough for
// the checks that run on a cached answer, not every
// judgment the original supported. Unusable formats are
// dropped, not retained: every check and shaping step
// on a cached answer ignores them, so keeping them
// would only retain objects the response byte cap does
// not bound by count. Fields are kept as stated, except
// a nested object in a scalar slot (already read as
// missing) is not retained.
const VIDEO_FIELDS = [
  'itag', 'qualityLabel', 'mimeType', 'width', 'height', 'fps',
  'bitrate', 'contentLength', 'url',
];
const AUDIO_FIELDS = [
  'itag', 'mimeType', 'bitrate', 'contentLength',
  'audioSampleRate', 'url',
];
const TRACK_FIELDS = ['id', 'displayName', 'audioIsDefault'];
const copyScalarFields = (out, source, fields) => {
  for (const field of fields) {
    if (!(field in source)) continue;
    const v = source[field];
    if (v === null || typeof v !== 'object') out[field] = v;
  }
  return out;
};
function cacheablePlayerResponse(data) {
  const details = recordOf(data.videoDetails);
  const formats = [];
  for (const f of adaptiveFormats(data)) {
    const classified = classifyFormat(f);
    // An unusable format is dropped, so there is no copy to
    // seed. A retained copy carries the stated url and
    // mimeType the classification judged, so the copy is
    // seeded with that classification instead of being
    // judged again when the cached answer is shaped.
    if (!classified) continue;
    const copy = copyScalarFields(
      {}, f, classified.kind === 'video' ? VIDEO_FIELDS : AUDIO_FIELDS);
    if (classified.kind === 'audio') {
      const track = trackOf(f);
      if (track) copy.audioTrack = copyScalarFields({}, track, TRACK_FIELDS);
    }
    classificationMemo.set(copy, classified);
    formats.push(copy);
  }
  const out = {
    videoDetails: details ? copyScalarFields({}, details, ['title', 'lengthSeconds']) : {},
    streamingData: { adaptiveFormats: formats },
  };
  // The one caller (route.js) has already judged usable
  // streams and a valid stated lifetime, so streamingData
  // and its expiresInSeconds are present here.
  copyScalarFields(out.streamingData, data.streamingData, ['expiresInSeconds']);
  return out;
}

module.exports = {
  buildPayload,
  streamGroups,
  expiresInSecondsOf,
  cacheablePlayerResponse,
};
