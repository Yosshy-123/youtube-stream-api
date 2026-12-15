'use strict';
// Pure shaping: one or more adaptive-source responses in, the API
// payload out. No I/O here — this module is unit-tested
// (test/streams.test.js).
//
// Adaptive formats are merged across sources (service.js passes them
// in priority order): the track-complete source first (VISIONOS, or
// IOS when VISIONOS failed), ANDROID_VR last. VR is the only source
// of surround audio (itag 256/258), so the union — not any single
// response — is the full format set. When sources carry the same
// format identity, the higher-priority source's copy wins.

// Numeric fields arrive as strings; "0" is a real value and stays 0,
// only a missing or unparseable value becomes null.
const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || !/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// String fields are type-enforced the same way: a non-string
// upstream value becomes null, never a wrong-typed field.
const str = (v) => (typeof v === 'string' && v !== '' ? v : null);

// "video/mp4; codecs=\"avc1.64002a\"" -> { container: 'mp4', codecs: 'avc1.64002a' }
function parseMime(mimeType) {
  if (typeof mimeType !== 'string') return { container: null, codecs: null };
  const m = mimeType.match(/^[^/;]+\/([^;\s]+)/);
  const c = mimeType.match(/;\s*codecs=(?:"([^"]+)"|([^;\s]+))/i);
  return {
    container: m ? m[1].trim().toLowerCase() : null,
    codecs: c ? (c[1] ?? c[2]) : null,
  };
}

const trackOf = (f) =>
  f.audioTrack && typeof f.audioTrack === 'object' && !Array.isArray(f.audioTrack)
    ? f.audioTrack
    : null;

// Every field is always present; a value the source did not provide
// is null, never a missing key. Formats are never dropped for a
// missing field — if upstream stops sending one, the URLs stay
// usable and only that field goes null.
function videoEntry(f) {
  return {
    itag: num(f.itag),
    quality: str(f.qualityLabel),
    ...parseMime(f.mimeType),
    width: num(f.width),
    height: num(f.height),
    fps: num(f.fps),
    bitrate: num(f.bitrate),
    size: num(f.contentLength),
    url: f.url,
  };
}

function audioEntry(f) {
  return {
    itag: num(f.itag),
    ...parseMime(f.mimeType),
    bitrate: num(f.bitrate),
    sampleRate: num(f.audioSampleRate),
    size: num(f.contentLength),
    track: trackOf(f)
      ? {
          id: str(trackOf(f).id),
          label: str(trackOf(f).displayName),
          isDefault:
            typeof trackOf(f).audioIsDefault === 'boolean' ? trackOf(f).audioIsDefault : null,
        }
      : null,
    url: f.url,
  };
}

// A DRC copy is the same track with dynamic-range compression baked
// in; upstream flags it in the URL's xtags parameter ("drc=1", alone
// or inside "acont=original:drc=1:lang=en").
function isDrc(url) {
  const m = url.match(/[?&]xtags=([^&]*)/);
  if (!m) return false;
  try {
    return /(^|:)drc=1(:|$)/.test(decodeURIComponent(m[1]));
  } catch {
    return false;
  }
}

// Video identity is the itag. A format without an itag has no
// identity to dedupe on and is always kept.
function shapeVideo(formats) {
  const seen = new Set();
  const kept = [];
  for (const f of formats) {
    const itag = num(f.itag);
    if (itag != null) {
      if (seen.has(itag)) continue;
      seen.add(itag);
    }
    kept.push(f);
  }
  kept.sort(
    (a, b) =>
      (num(b.height) || 0) - (num(a.height) || 0) ||
      (num(b.fps) || 0) - (num(a.fps) || 0) ||
      (num(b.bitrate) || 0) - (num(a.bitrate) || 0)
  );
  return kept.map(videoEntry);
}

// Audio identity is (itag, track): one itag exists once per language
// track, and the payload keeps every track. DRC copies are dropped
// when the plain copy of the same identity is present — same track,
// same quality tier, just loudness processing. Order: the primary
// track first (the default track, plus untracked entries such as
// surround, which belong to it), then the other tracks by their best
// bitrate; bitrate desc inside each track. The first audio entry is
// therefore the highest-bitrate primary entry, which may be a
// surround entry (track: null) rather than the best default-track
// stereo entry — pick by track, not by position alone.
function shapeAudio(formats) {
  // One representative per identity, in first-seen (priority) order;
  // a plain copy always wins over a DRC copy of the same identity,
  // whichever source or position each came from. A format without an
  // itag has no identity and is always kept.
  const byIdentity = new Map();
  const kept = [];
  for (const f of formats) {
    if (num(f.itag) == null) {
      kept.push({ f, trackId: str(trackOf(f)?.id) });
      continue;
    }
    const trackId = str(trackOf(f)?.id);
    const key = `${num(f.itag)}|${trackId}`;
    const prev = byIdentity.get(key);
    if (!prev) {
      const entry = { f, trackId, drc: isDrc(f.url) };
      byIdentity.set(key, entry);
      kept.push(entry);
    } else if (prev.drc && !isDrc(f.url)) {
      prev.f = f;
      prev.drc = false;
    }
  }

  const defaultIds = new Set(
    kept.filter((e) => trackOf(e.f)?.audioIsDefault === true).map((e) => e.trackId)
  );
  const trackBest = new Map();
  const trackOrder = new Map();
  for (const e of kept) {
    e.primary = e.trackId === null || defaultIds.has(e.trackId);
    if (!trackOrder.has(e.trackId)) trackOrder.set(e.trackId, trackOrder.size);
    if (!e.primary) {
      trackBest.set(
        e.trackId,
        Math.max(trackBest.get(e.trackId) ?? 0, num(e.f.bitrate) || 0)
      );
    }
  }
  kept.sort(
    (a, b) =>
      (a.primary ? 0 : 1) - (b.primary ? 0 : 1) ||
      (trackBest.get(b.trackId) ?? 0) - (trackBest.get(a.trackId) ?? 0) ||
      trackOrder.get(a.trackId) - trackOrder.get(b.trackId) ||
      (num(b.f.bitrate) || 0) - (num(a.f.bitrate) || 0)
  );
  return kept.map((e) => audioEntry(e.f));
}

// A format is usable when it carries a URL and is a video or audio
// track — exactly the formats groupStreams keeps. service.js uses
// this to treat an OK playability with zero usable formats as a
// failed fetch instead of a successful empty answer.
const isUsableFormat = (f) =>
  typeof f?.url === 'string' &&
  f.url !== '' &&
  typeof f.mimeType === 'string' &&
  /^(video|audio)\//i.test(f.mimeType);

const adaptiveFormats = (data) =>
  Array.isArray(data?.streamingData?.adaptiveFormats)
    ? data.streamingData.adaptiveFormats
    : [];

const hasUsableStreams = (data) => adaptiveFormats(data).some(isUsableFormat);

function groupStreams(adaptiveSources) {
  // Only adaptiveFormats are consumed. A source response may also
  // carry muxed formats; they are not part of this API's spec.
  const video = [];
  const audio = [];
  for (const data of adaptiveSources) {
    for (const f of adaptiveFormats(data)) {
      if (!isUsableFormat(f)) continue;
      if (/^video\//i.test(f.mimeType)) video.push(f);
      else audio.push(f);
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
    title: first((d) => d.videoDetails?.title, (v) => str(v) !== null),
    duration: num(first((d) => d.videoDetails?.lengthSeconds, (v) => num(v) !== null)),
    expiresInSeconds: num(
      first((d) => d.streamingData?.expiresInSeconds, (v) => num(v) !== null)
    ),
    streams,
  };
}

module.exports = { buildPayload, hasUsableStreams };
