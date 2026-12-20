'use strict';
// Shaping: adaptive-source responses in, API payload out. No
// I/O; the only state is the classification memo below.
// Sources arrive in priority order (service.js) and merge as a
// union; on identical format identity the earlier source wins.

const { isWellFormedHostname } = require('./hostname');

// Numeric parsing, by the type each field arrives in. Fields
// that arrive as JSON numbers (itag, width, height, fps,
// bitrate) are taken as stated, fraction and sign included; a
// string there is a wrong type. Fields that arrive as integer
// strings (contentLength, audioSampleRate, lengthSeconds,
// expiresInSeconds) also read an integer string; a finite
// JSON number there is likewise taken as stated. Anything
// else, and a non-finite result, is null. expiresInSeconds
// uses the integer-string reading (expiresInSecondsOf), so
// service.js can tell an expired fetch (a stated value under
// its floor) from an invalid statement (null there, NaN from
// that helper).
const num = (v) =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const INTEGER_TEXT_RE = /^-?\d+$/;
const numText = (v) => {
  if (typeof v === 'number') return num(v);
  if (typeof v !== 'string' || !INTEGER_TEXT_RE.test(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// String fields as stated, empty and whitespace-only
// included; only a non-string is missing (null).
const str = (v) => (typeof v === 'string' ? v : null);

// One media-type grammar for acceptance and extraction:
// video|audio "/" token, then only "; name=value" parameters
// (token or quoted-string values), then optional trailing
// spaces/tabs. Anything else is not a usable MIME type, so
// no part of the string is judged by a second, looser rule.
// The subtype token excludes "*", so a wildcard is not a
// subtype.
const MIME_TOKEN = "[!#$%&'+.^_`|~0-9A-Za-z-]+";
const MIME_RE = new RegExp(
  `^(video|audio)/(${MIME_TOKEN})` +
    `((?:[ \\t]*;[ \\t]*${MIME_TOKEN}[ \\t]*=[ \\t]*` +
    `(?:${MIME_TOKEN}|"[^"]*"))*)[ \\t]*$`,
  'i'
);
const MIME_PARAM_RE = new RegExp(
  `;[ \\t]*(${MIME_TOKEN})[ \\t]*=[ \\t]*` +
    `(?:(${MIME_TOKEN})|"([^"]*)")`,
  'gi'
);
const HTTPS_AUTHORITY_RE = /^https:\/\/([^/?#\\]+)/i;
const IPV4_RE = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/;

// No host allowlist: any public https host is accepted, and
// only non-public destinations are rejected (isUsableUrl).
// Nothing in this code fixes the set of upstream hostnames, so
// an allowlist would be an invented restriction. There is no
// format-count cap either: the response byte cap (player.js)
// bounds what one source can state.
// Null for anything outside the grammar above. The container
// is lower-cased; codecs is the first codecs parameter's
// value as stated, empty quoted value included.
function parseMime(mimeType) {
  const m = mimeType.match(MIME_RE);
  if (!m) return null;
  let codecs = null;
  for (const param of m[3].matchAll(MIME_PARAM_RE)) {
    if (param[1].toLowerCase() !== 'codecs') continue;
    codecs = param[2] ?? param[3];
    break;
  }
  return {
    kind: m[1].toLowerCase(),
    mime: { container: m[2].toLowerCase(), codecs },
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
// kept. A query parameter named exactly "xtags" whose value,
// percent-decoded once and split on ":", has a segment exactly
// "drc=1" (the spelling upstream states). The fragment is not
// query, and "xtags=" inside another parameter's value is part
// of that value, so parameters are judged whole, not searched
// for. An undecodable value is not DRC.
function isDrc(url) {
  const hash = url.indexOf('#');
  const beforeFragment = hash === -1 ? url : url.slice(0, hash);
  const question = beforeFragment.indexOf('?');
  if (question === -1) return false;
  for (const parameter of beforeFragment.slice(question + 1).split('&')) {
    const eq = parameter.indexOf('=');
    if (eq === -1 || parameter.slice(0, eq) !== 'xtags') continue;
    let value;
    try {
      value = decodeURIComponent(parameter.slice(eq + 1));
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

// Audio identity is (itag, track): with an id, the id alone;
// id-less with a stated label, the label as stated, so
// distinct id-less tracks do not merge; id-less and label-less
// claims no identity and is always kept, as is an entry
// without an itag; untracked is its own identity. Order: default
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
  // id (by label), and any stated id, empty included,
  // JSON-encoded so no id or label can forge a collision.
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
    if (
      entry.itag == null ||
      (entry.track !== null &&
        entry.trackId === null &&
        str(entry.track.displayName) === null)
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
  // Raw control, space or backslash characters matter only
  // in the authority, where parser stripping or delimiter
  // reading changes the destination; in the path/query/
  // fragment they do not, and are accepted as stated.
  const authority = url.match(HTTPS_AUTHORITY_RE)?.[1];
  if (!authority || authority.includes('@')) return false;
  if (/[\x00-\x20\x7f]/.test(authority)) return false;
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

// Stated URL lifetime: a finite value as stated, sub-second or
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
    // First stated title; only a non-string falls through.
    title: first(
      (d) => str(d.videoDetails?.title),
      (v) => v !== null
    ),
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

// The cacheable copy of a player response. Retained exactly:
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
  if (!recordOf(f)) return {};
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
