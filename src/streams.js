'use strict';
// Shaping: adaptive-source responses in, API payload out. No
// I/O; the only state is the classification memo below.
// Sources arrive in priority order (service.js) and merge as a
// union; on identical format identity the earlier source wins.

const { isWellFormedHostname } = require('./hostname');

// Numeric parsing: a finite JSON number is taken as stated,
// fraction and sign included. A string is read with Number()
// (contentLength and friends arrive as strings), except an
// empty or whitespace-only string, which states no number
// rather than 0; a non-finite result is null. Anything else
// is null. expiresInSeconds uses the same reading
// (expiresInSecondsOf), so service.js can tell an expired
// fetch (a stated value under its floor) from an invalid
// statement (null there, NaN from that helper).
const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// String fields as stated, whitespace-only included; a
// non-string or empty string is missing (null).
const str = (v) => (typeof v === 'string' && v !== '' ? v : null);

const MIME_SUBTYPE_RE = /^[^/;\s]+\/([^/;\s]+)/;
const CODECS_PARAM_RE = /;\s*codecs\s*=\s*(?:"([^"]*)"|([^;\s]+))/i;
const MIME_KIND_RE = /^(video|audio)\/[^/;\s]+/i;
const HTTPS_AUTHORITY_RE = /^https:\/\/([^/?#\\]+)/i;
const IPV4_RE = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/;

// No host allowlist: any public https host is accepted, and
// only non-public destinations are rejected (isUsableUrl).
// Nothing in this code fixes the set of upstream hostnames, so
// an allowlist would be an invented restriction. There is no
// format-count cap either: the response byte cap (player.js)
// bounds what one source can state.
// A stated lifetime below this is an expired (failed) fetch
// in service.js, like a non-positive one (design choice).
const MIN_EXPIRES_IN_SECONDS = 1;

// Only called with an accepted MIME type, so no guards of its
// own. The container is lower-cased; codecs is as stated. The
// first codecs parameter the pattern can read wins — a quoted
// value may be empty, an unquoted one cannot — and an empty
// value is null, like missing. A whitespace-only value is as
// stated.
function parseMime(mimeType) {
  const container = mimeType.match(MIME_SUBTYPE_RE)[1].toLowerCase();
  const c = mimeType.match(CODECS_PARAM_RE);
  const codecs = c ? (c[1] ?? c[2]) : null;
  return { container, codecs: str(codecs) };
}

const trackOf = (f) =>
  f.audioTrack && typeof f.audioTrack === 'object' && !Array.isArray(f.audioTrack)
    ? f.audioTrack
    : null;

// A track id as stated; a finite numeric id is stringified so
// it keeps its identity (and the string type) instead of
// merging with every other id-less track. Anything else
// non-string, and the empty string, is a missing id.
const trackIdOf = (track) => {
  const id = track?.id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return str(id);
};

// Every entry field is always present; unprovided is null,
// never a missing key, and never drops the format. Only an
// unusable URL or MIME type drops it (classifyFormat). Entry
// builders reuse the sort keys already computed, so no numeric
// field is parsed twice.
function videoEntry({ f, mime, itag, height, fps, bitrate }) {
  return {
    itag,
    quality: str(f.qualityLabel),
    ...mime,
    width: num(f.width),
    height,
    fps,
    bitrate,
    size: num(f.contentLength),
    url: f.url,
  };
}

function audioEntry({ f, mime, itag, bitrateValue, track, trackId }) {
  return {
    itag,
    ...mime,
    bitrate: bitrateValue,
    sampleRate: num(f.audioSampleRate),
    size: num(f.contentLength),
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
// kept. Only the plain spelling counts: a query parameter
// named exactly "xtags" with a colon-separated segment exactly
// "drc=1". The fragment is not query, and "xtags=" inside
// another parameter's value is part of that value, so
// parameters are judged whole, not searched for.
function isDrc(url) {
  const hash = url.indexOf('#');
  const beforeFragment = hash === -1 ? url : url.slice(0, hash);
  const question = beforeFragment.indexOf('?');
  if (question === -1) return false;
  for (const parameter of beforeFragment.slice(question + 1).split('&')) {
    const eq = parameter.indexOf('=');
    if (eq === -1 || parameter.slice(0, eq) !== 'xtags') continue;
    if (parameter.slice(eq + 1).split(':').includes('drc=1')) return true;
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

// Audio identity is (itag, track): with an id, the id alone;
// id-less, the label as stated, so distinct id-less tracks do
// not merge; untracked is its own identity. Order: default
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
  // it distinguishes no track object, a track with a missing
  // id (by label), and id "null", JSON-encoded so no id or
  // label can forge a collision.
  const describe = ({ f, mime }) => {
    const track = trackOf(f);
    const trackId = trackIdOf(track);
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
        trackId !== null
          ? JSON.stringify(['id', trackId])
          : JSON.stringify(['label', track !== null, str(track?.displayName)]),
    };
  };
  const byIdentity = new Map();
  const kept = [];
  for (const wrapper of formats) {
    const f = wrapper.f;
    const entry = describe(wrapper);
    if (entry.itag == null) {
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
// URL conditions are the docs/api.md contract. Reason: clients
// fetch these URLs, so a non-public destination would aim them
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
  // Judge without trailing dots, or "localhost." walks past
  // every suffix rule.
  host = host.replace(/\.+$/, '');
  // Dotting makes the bare suffix and a subdomain one test.
  const dotted = `.${host}`;
  return NON_PUBLIC_SUFFIXES.some((suffix) => dotted.endsWith(`.${suffix}`));
};

const isUsableUrl = (url) => {
  if (typeof url !== 'string') return false;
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
  return isWellFormedHostname(parsed.hostname, { requireDot: true });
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
    // A non-empty subtype is required.
    const kind = f.mimeType.match(MIME_KIND_RE)?.[1].toLowerCase();
    if (kind) result = { kind, mime: parseMime(f.mimeType) };
  }
  if (memoizable) classificationMemo.set(f, result);
  return result;
};

const isUsableFormat = (f) => classifyFormat(f) !== null;

const adaptiveFormats = (data) =>
  Array.isArray(data?.streamingData?.adaptiveFormats)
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

// Stated URL lifetime: a finite value as stated, sub-second or
// non-positive included (service.js: expired fetch). Anything
// else is NaN (invalid statement, failed fetch) — never
// collapsed into a usable or merely-expired value.
const expiresInSecondsOf = (data) => {
  const v = num(data?.streamingData?.expiresInSeconds);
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
    // First stated title; empty/non-string falls through.
    title: first(
      (d) => str(d.videoDetails?.title),
      (v) => v !== null
    ),
    duration: first(
      (d) => num(d.videoDetails?.lengthSeconds),
      (v) => v !== null
    ),
    // Shortest-lived source bounds the merged set. Every source
    // here stated a usable lifetime (service.js filtered).
    expiresInSeconds: Math.min(...adaptiveSources.map(expiresInSecondsOf)),
    streams,
  };
}

// The cacheable copy of a player response. Retained exactly:
// title/lengthSeconds, expiresInSeconds, and adaptiveFormats
// (FORMAT_FIELDS plus audioTrack id/displayName/audioIsDefault
// per format) — enough for the checks that run on a cached
// answer, not every judgment the original supported. Fields
// are kept as stated, except a nested object in a scalar slot
// (already read as missing) is not retained. An unusable
// entry reduces to {}.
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
  if (!f || typeof f !== 'object' || Array.isArray(f)) return {};
  const out = copyScalarFields({}, f, FORMAT_FIELDS);
  const track = trackOf(f);
  if (track) out.audioTrack = copyScalarFields({}, track, TRACK_FIELDS);
  return out;
};

function cacheablePlayerResponse(data) {
  const details =
    data?.videoDetails && typeof data.videoDetails === 'object' && !Array.isArray(data.videoDetails)
      ? data.videoDetails
      : null;
  const streaming =
    data?.streamingData && typeof data.streamingData === 'object' && !Array.isArray(data.streamingData)
      ? data.streamingData
      : null;
  const out = {
    videoDetails: details ? copyScalarFields({}, details, ['title', 'lengthSeconds']) : {},
    streamingData: { adaptiveFormats: adaptiveFormats(data).map(cacheableFormat) },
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
  MIN_EXPIRES_IN_SECONDS,
};
