'use strict';
// Shaping: adaptive-source responses in, API payload out. No
// I/O; the only state is the classification memo below.
// Sources arrive in priority order (service.js) and merge as a
// union; on identical format identity the earlier source wins.

const { isWellFormedHostname } = require('./hostname');

// Numeric fields arrive in one form each, measured upstream:
// itag/width/height/fps/bitrate are JSON numbers (num), and
// size/sampleRate/duration/expiresInSeconds are integer
// strings (numText). The other arrival form is not read.
// A finite JSON number is taken as stated, fraction and sign
// included. An integer string is read only in that spelling,
// sign included; a non-finite result is null.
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

// Only the parts this API returns are judged: the kind, the
// subtype token immediately after it, and the codecs
// parameter in the measured spelling `; codecs="..."`.
// Other parameters and trailing text are not read, so a
// malformed unrelated parameter does not drop a format whose
// kind and container are stated. The subtype token excludes
// "*", so a wildcard is not a subtype.
const MIME_TOKEN = "[!#$%&'+.^_`|~0-9A-Za-z-]+";
const MIME_HEAD_RE = new RegExp(`^(video|audio)/(${MIME_TOKEN})`, 'i');
const MIME_CODECS_RE = /; codecs="([^"]*)"/;
const HTTPS_AUTHORITY_RE = /^https:\/\/([^/?#\\]+)/i;
const IPV4_RE = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/;

// No host allowlist: any public https host is accepted, and
// only non-public destinations are rejected (isUsableUrl).
// Nothing in this code fixes the set of upstream hostnames, so
// an allowlist would be an invented restriction. There is no
// format-count cap either: the response byte cap (player.js)
// bounds what one source can state.
// Null when the kind/subtype head is absent. The container
// is lower-cased. codecs is the measured parameter's value
// as stated, or null when it is absent.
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

// One shape judgment: a record is a non-null, non-array
// object; anything else is missing.
const recordOf = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
const trackOf = (f) => recordOf(f.audioTrack);

// Every entry field is always present; unprovided is null,
// never a missing key, and never drops the format. Only an
// unusable URL or MIME type drops it (classifyFormat). Entry
// builders reuse the sort keys already computed, so no numeric
// field is parsed twice. The upstream fields read here, in
// shapeVideo/shapeAudio and in buildPayload are the ones
// FORMAT_FIELDS/TRACK_FIELDS and cacheablePlayerResponse
// below retain: a field read on a fresh answer but not
// retained there would silently read as missing on a cached
// answer, so the two lists change together.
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

function audioEntry({ f, mime, itag, bitrateValue, track, trackId }) {
  return {
    itag,
    ...mime,
    bitrate: bitrateValue,
    sampleRate: numText(f.audioSampleRate),
    size: numText(f.contentLength),
    track: track
      ? {
          id: trackId,
          label: str(track.displayName),
          isDefault:
            typeof track.audioIsDefault === 'boolean' ? track.audioIsDefault : null,
        }
      : null,
    url: f.url,
  };
}

// DRC copy: dropped only when the plain copy of the same
// identity is present (shapeAudio); a DRC-only identity is
// kept. An xtags query parameter whose value, percent-decoded
// once and split on ":", has a segment exactly "drc=1" (the
// spelling upstream states). The fragment is not query. An
// undecodable value is not DRC.
function isDrc(url) {
  const beforeFragment = url.split('#', 1)[0];
  for (const m of beforeFragment.matchAll(/[?&]xtags=([^&]*)/g)) {
    let value;
    try {
      value = decodeURIComponent(m[1]);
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
    if (itag != null) {
      if (seen.has(itag)) continue;
      seen.add(itag);
    }
    // Sort keys once per format (null reads as 0 in the sort).
    kept.push({
      f, mime, itag,
      height: num(f.height), fps: num(f.fps), bitrate: num(f.bitrate),
    });
  }
  kept.sort(
    (a, b) =>
      (b.height || 0) - (a.height || 0) ||
      (b.fps || 0) - (a.fps || 0) ||
      (b.bitrate || 0) - (a.bitrate || 0)
  );
  return kept.map(videoEntry);
}

// Audio identity is (itag, track): with a non-empty id, the
// id alone; otherwise with a non-empty label, the label as
// stated, so distinct tracks do not merge on an empty string;
// with neither, no identity is claimed and the entry is
// always kept, as is an entry without an itag; untracked is
// its own identity. Empty id/label values are still returned
// as stated. Order: default
// track first (bitrate desc, so audio[0] is its best entry
// when one exists), then untracked entries such as surround
// (bitrate desc), then other tracks grouped by their best
// bitrate, bitrate desc inside. An entry's own default flag
// alone places it; no flag is propagated from another entry
// or a dropped copy. Pick by track, not position alone.
function shapeAudio(formats) {
  // One representative per identity, first-seen order; a plain
  // copy always wins over DRC. Without an itag, always kept.
  // The group key doubles as the track half of the identity:
  // it distinguishes no track object, a non-empty id, and a
  // non-empty label; a track with neither shares the
  // no-identity ordering group. JSON-encoded so no id or
  // label can forge a collision.
  const describe = ({ f, mime }) => {
    const track = trackOf(f);
    const trackId = str(track?.id);
    const bitrateValue = num(f.bitrate);
    const isDefault = track?.audioIsDefault === true;
    return {
      f,
      mime,
      itag: num(f.itag),
      track,
      trackId,
      bitrateValue,
      bitrate: bitrateValue || 0,
      // 0 default track, 1 untracked, 2 other tracked.
      rank: isDefault ? 0 : track === null ? 1 : 2,
      groupKey:
        trackId
          ? JSON.stringify(['id', trackId])
          : str(track?.displayName)
            ? JSON.stringify(['label', str(track.displayName)])
            : JSON.stringify(['label', track !== null, null]),
    };
  };
  const byIdentity = new Map();
  const kept = [];
  for (const wrapper of formats) {
    const f = wrapper.f;
    const entry = describe(wrapper);
    if (
      entry.itag == null ||
      (entry.track !== null && !entry.trackId && !str(entry.track.displayName))
    ) {
      kept.push(entry);
      continue;
    }
    const key = JSON.stringify([entry.itag, entry.groupKey]);
    const prev = byIdentity.get(key);
    if (!prev) {
      entry.drc = isDrc(f.url);
      byIdentity.set(key, entry);
      kept.push(entry);
    } else if (prev.drc && !isDrc(f.url)) {
      // Ordering must see the winning copy's track fields.
      Object.assign(prev, entry, { drc: false });
    }
  }

  const trackBest = new Map();
  const trackOrder = new Map();
  for (const e of kept) {
    if (e.rank !== 2) continue;
    if (!trackOrder.has(e.groupKey)) trackOrder.set(e.groupKey, trackOrder.size);
    const best = trackBest.get(e.groupKey);
    trackBest.set(e.groupKey, best === undefined ? e.bitrate : Math.max(best, e.bitrate));
  }
  kept.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.rank === 2) {
      const byTrack =
        trackBest.get(b.groupKey) - trackBest.get(a.groupKey) ||
        trackOrder.get(a.groupKey) - trackOrder.get(b.groupKey);
      if (byTrack) return byTrack;
    }
    return b.bitrate - a.bitrate;
  });
  return kept.map(audioEntry);
}

// Usable = usable URL and a video/audio track. It is a
// pre-grouping candidate: grouping may still drop it as a
// duplicate or DRC copy. service.js treats OK playability with
// zero usable formats as a failed fetch.
//
// URL conditions are the docs/format-selection.md contract.
// Reason: clients fetch these URLs, so a non-public
// destination would aim them
// at internal addresses. Raw text is checked as well as the
// parsed URL: the parser strips some control characters and
// treats backslash as a delimiter, so such a spelling is not
// the URL it parses as.
const NON_PUBLIC_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'localdomain',
  'arpa',
  'lan',
  'home',
  'corp',
  'intranet',
  'private',
  'onion',
  'i2p',
  // Reserved special-use names (RFC 2606 / RFC 9476).
  'test',
  'invalid',
  'example',
  'alt',
];

const isNonPublicHost = (hostname) => {
  let host = hostname.toLowerCase();
  // IP literals are refused outright, not judged by range. The
  // parser brackets IPv6 and normalizes IPv4, so these two
  // shapes are every literal.
  if (host.startsWith('[') || IPV4_RE.test(host)) return true;
  // Judge without one trailing dot, or "localhost." walks
  // past every suffix rule. More dots fail the hostname
  // judgment in isUsableUrl.
  host = host.replace(/\.$/, '');
  // Dotting makes the bare suffix and a subdomain one test.
  const dotted = `.${host}`;
  return NON_PUBLIC_SUFFIXES.some((suffix) => dotted.endsWith(`.${suffix}`));
};

const isUsableUrl = (url) => {
  if (typeof url !== 'string') return false;
  // Raw control or space characters matter in the authority,
  // where parser stripping changes the destination; past it
  // they are accepted as stated. A backslash matters there
  // too, and in the segment before the first /, ? or # when
  // an @ follows it in that segment (below).
  const authority = url.match(HTTPS_AUTHORITY_RE)?.[1];
  if (!authority || authority.includes('@')) return false;
  if (/[\x00-\x20\x7f]/.test(authority)) return false;
  // A backslash before the first /, ? or #, with an @ after
  // it in that segment, is read as the path delimiter here
  // but as userinfo by some RFC 3986 clients (ffmpeg and
  // Python, and curl for the spellings without a space),
  // which then take the text after the @ as the host: the
  // destination differs by reader, so the format is
  // excluded. With no such @, no reading names another
  // reachable host (an RFC reading may reject the URL).
  const segment = url.slice('https://'.length).split(/[/?#]/, 1)[0];
  const backslash = segment.indexOf('\\');
  if (backslash !== -1 && segment.indexOf('@', backslash) !== -1) return false;
  // A non-ASCII authority is read as different hosts by
  // reader: the URL parser applies UTS #46 (faß.de becomes
  // xn--fa-hia.de), while IDNA2003 readers map ß to "ss"
  // (fass.de) and hundreds of other characters likewise
  // diverge, naming different registrable domains. The
  // punycode spelling of the same name is ASCII and stays
  // usable; past the authority, non-ASCII changes no
  // destination. The percent-decoded authority is judged
  // too: fa%C3%9F.de is decoded and then read the same
  // divergent way. An authority that does not decode is
  // judged as spelled; URL parsing rejects it below.
  let decodedAuthority;
  try {
    decodedAuthority = decodeURIComponent(authority);
  } catch {
    decodedAuthority = authority;
  }
  if (/[^\x00-\x7f]/.test(decodedAuthority)) return false;
  // The host as spelled, port spelling aside, is at most 167
  // bytes: ffmpeg truncates a proxy CONNECT authority at 171
  // bytes, and ":443" needs four of them, so a longer spelling
  // loses port digits or the tail of the host itself and can
  // be made to end at a non-public suffix the full name only
  // contains. The spelling is what ffmpeg sends, percent
  // escapes and UTF-8 included, so its byte length is judged,
  // not the parsed name's.
  const hostSpelling = authority.replace(/:\d*$/, '');
  if (Buffer.byteLength(hostSpelling) > 167) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (
    parsed.hostname === '' ||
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
  const memoizable = f !== null && typeof f === 'object';
  if (memoizable) {
    const memo = classificationMemo.get(f);
    if (memo !== undefined) return memo;
  }
  let result = null;
  if (isUsableUrl(f?.url) && typeof f.mimeType === 'string') {
    result = parseMime(f.mimeType);
  }
  if (memoizable) classificationMemo.set(f, result);
  return result;
};

const isUsableFormat = (f) => classifyFormat(f) !== null;

const adaptiveFormats = (data) =>
  Array.isArray(data.streamingData?.adaptiveFormats)
    ? data.streamingData.adaptiveFormats
    : [];

const hasUsableStreams = (data) => adaptiveFormats(data).some(isUsableFormat);

// Which groups one source carries, by usable formats
// (service.js: completeness, and complementing a merged set
// that is missing a whole group).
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

// One source carries both groups (a video-only plus
// audio-only merge fills the payload without either source
// being whole).
const hasVideoAndAudio = (data) => {
  const groups = streamGroups(data);
  return groups.video && groups.audio;
};

// Stated URL lifetime: the integer-string value as stated,
// non-positive included (service.js: expired fetch). Anything
// else is NaN (invalid statement, failed fetch) — never
// collapsed into a usable or merely-expired value.
const expiresInSecondsOf = (data) => {
  const v = numText(data.streamingData?.expiresInSeconds);
  return v === null ? NaN : v;
};

function groupStreams(adaptiveSources) {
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
  const streams = groupStreams(adaptiveSources);
  const first = (pick, valid) => {
    for (const data of adaptiveSources) {
      const v = pick(data);
      if (valid(v)) return v;
    }
    return null;
  };
  return {
    id,
    // First non-empty stated title. An empty title is still
    // returned when no source states a non-empty one; it does
    // not stop the fallback to a later source's title.
    title: (() => {
      const titles = adaptiveSources.map((d) => str(d.videoDetails?.title));
      return titles.find((v) => v !== null && v !== '') ?? titles.find((v) => v !== null) ?? null;
    })(),
    duration: first(
      (d) => numText(d.videoDetails?.lengthSeconds),
      (v) => v !== null
    ),
    // Shortest-lived source bounds the merged set. Every source
    // here stated a usable lifetime (service.js filtered).
    expiresInSeconds: Math.min(...adaptiveSources.map(expiresInSecondsOf)),
    streams,
  };
}

// The cacheable copy of a player response: the retained
// counterpart of the fields the entry builders, shaping and
// buildPayload read (see the note at videoEntry). Retained
// exactly:
// title/lengthSeconds, expiresInSeconds, and the usable
// adaptiveFormats (FORMAT_FIELDS plus audioTrack
// id/displayName/audioIsDefault per format) — enough for the
// checks that run on a cached answer, not every judgment the
// original supported. Unusable formats are dropped, not
// retained: every check and shaping step on a cached answer
// ignores them, so keeping them would only retain objects
// the response byte cap does not bound by count. Fields are
// kept as stated, except a nested object in a scalar slot
// (already read as missing) is not retained.
const FORMAT_FIELDS = [
  'itag', 'qualityLabel', 'mimeType', 'width', 'height', 'fps',
  'bitrate', 'contentLength', 'audioSampleRate', 'url',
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
const cacheableFormat = (f) => {
  const out = copyScalarFields({}, f, FORMAT_FIELDS);
  const track = trackOf(f);
  if (track) out.audioTrack = copyScalarFields({}, track, TRACK_FIELDS);
  return out;
};

function cacheablePlayerResponse(data) {
  const details = recordOf(data.videoDetails);
  const streaming = recordOf(data.streamingData);
  const out = {
    videoDetails: details ? copyScalarFields({}, details, ['title', 'lengthSeconds']) : {},
    streamingData: {
      adaptiveFormats: adaptiveFormats(data).filter(isUsableFormat).map(cacheableFormat),
    },
  };
  if (streaming) copyScalarFields(out.streamingData, streaming, ['expiresInSeconds']);
  return out;
}

module.exports = {
  buildPayload,
  hasUsableStreams,
  hasVideoAndAudio,
  streamGroups,
  expiresInSecondsOf,
  cacheablePlayerResponse,
};
