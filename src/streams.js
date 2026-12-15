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
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// String fields are type-enforced the same way: a non-string
// upstream value becomes null, never a wrong-typed field.
const str = (v) => (typeof v === 'string' && v !== '' ? v : null);

// "video/mp4; codecs=\"avc1.64002a\"" -> { container: 'mp4', codecs: 'avc1.64002a' }
function parseMime(mimeType) {
  const m = mimeType?.match(/^[^/]+\/([^;]+)(?:;\s*codecs="([^"]+)")?/);
  return { container: m?.[1] ?? null, codecs: m?.[2] ?? null };
}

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
    track: f.audioTrack
      ? {
          id: str(f.audioTrack.id),
          label: str(f.audioTrack.displayName),
          isDefault: f.audioTrack.audioIsDefault == null ? null : !!f.audioTrack.audioIsDefault,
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
    if (f.itag != null) {
      if (seen.has(f.itag)) continue;
      seen.add(f.itag);
    }
    kept.push(f);
  }
  kept.sort(
    (a, b) =>
      (b.height || 0) - (a.height || 0) || (b.fps || 0) - (a.fps || 0) || (b.bitrate || 0) - (a.bitrate || 0)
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
    if (f.itag == null) {
      kept.push({ f, trackId: f.audioTrack?.id ?? null });
      continue;
    }
    const trackId = f.audioTrack?.id ?? null;
    const key = `${f.itag}|${trackId}`;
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

  const defaultId = kept.find((e) => e.f.audioTrack?.audioIsDefault)?.trackId ?? null;
  const trackBest = new Map();
  for (const e of kept) {
    e.primary = e.trackId === null || e.trackId === defaultId;
    if (!e.primary) {
      trackBest.set(e.trackId, Math.max(trackBest.get(e.trackId) ?? 0, e.f.bitrate || 0));
    }
  }
  kept.sort(
    (a, b) =>
      (a.primary ? 0 : 1) - (b.primary ? 0 : 1) ||
      (trackBest.get(b.trackId) ?? 0) - (trackBest.get(a.trackId) ?? 0) ||
      (b.f.bitrate || 0) - (a.f.bitrate || 0)
  );
  return kept.map((e) => audioEntry(e.f));
}

// A format is usable when it carries a URL and is a video or audio
// track — exactly the formats groupStreams keeps. service.js uses
// this to treat an OK playability with zero usable formats as a
// failed fetch instead of a successful empty answer.
const isUsableFormat = (f) =>
  !!f?.url && (f.mimeType?.startsWith('video/') || f.mimeType?.startsWith('audio/'));

const hasUsableStreams = (data) =>
  (data?.streamingData?.adaptiveFormats || []).some(isUsableFormat);

function groupStreams(adaptiveSources) {
  // Only adaptiveFormats are consumed. A source response may also
  // carry muxed formats; they are not part of this API's spec.
  const video = [];
  const audio = [];
  for (const data of adaptiveSources) {
    for (const f of data.streamingData?.adaptiveFormats || []) {
      if (!isUsableFormat(f)) continue;
      if (f.mimeType.startsWith('video/')) video.push(f);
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
  const first = (pick) => {
    for (const data of adaptiveSources) {
      const v = pick(data);
      if (v != null && v !== '') return v;
    }
    return null;
  };
  return {
    id,
    title: str(first((d) => d.videoDetails?.title)),
    duration: num(first((d) => d.videoDetails?.lengthSeconds)),
    expiresInSeconds: num(first((d) => d.streamingData?.expiresInSeconds)),
    streams,
  };
}

module.exports = { buildPayload, hasUsableStreams };
