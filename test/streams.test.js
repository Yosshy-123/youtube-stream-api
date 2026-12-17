'use strict';
// Unit tests for the pure shaping layer: format/track selection
// and ordering, DRC handling, URL and expiry validation, and
// trimming player responses for the cache.

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPayload, trimPlayerResponse, expiresInSecondsOf } = require('../src/streams');

const fmt = (over) => ({
  itag: 0,
  mimeType: 'video/mp4; codecs="avc1.64002a"',
  url: 'https://example.com/v',
  width: 1920,
  height: 1080,
  fps: 30,
  bitrate: 4_000_000,
  contentLength: '1000',
  qualityLabel: '1080p',
  ...over,
});

const audioFmt = (over) => ({
  mimeType: 'audio/webm; codecs="opus"',
  audioSampleRate: '48000',
  bitrate: 140_000,
  url: 'https://example.com/a',
  ...over,
});

const wrap = (data) => ({
  videoDetails: { title: 'T', lengthSeconds: '60' },
  streamingData: { expiresInSeconds: 21540, ...data },
});

const sourceData = wrap({
  adaptiveFormats: [
    fmt({ itag: 136, height: 720, qualityLabel: '720p' }),
    fmt({ itag: 137, height: 1080, qualityLabel: '1080p' }),
    fmt({ itag: 137, height: 1080, qualityLabel: '1080p' }), // duplicate itag
    fmt({ itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', audioSampleRate: '44100', bitrate: 128_000 }),
    fmt({ itag: 251, mimeType: 'audio/webm; codecs="opus"', audioSampleRate: '48000', bitrate: 160_000 }),
  ],
});

test('buildPayload groups, sorts and dedupes', () => {
  const p = buildPayload('ABCDEFGHIJK', [sourceData]);
  assert.equal(p.title, 'T');
  assert.equal(p.duration, 60);
  assert.deepEqual(Object.keys(p.streams).sort(), ['audio', 'video']);
  assert.deepEqual(p.streams.video.map((v) => v.itag), [137, 136]); // best first, dup removed
  assert.deepEqual(p.streams.audio.map((a) => a.itag), [251, 140]); // bitrate desc
  assert.equal(p.streams.audio[0].sampleRate, 48000);
  assert.equal(p.streams.audio[0].track, null); // untracked source entries stay null
  assert.equal(p.streams.video[0].container, 'mp4');
  assert.equal(p.streams.video[0].size, 1000);
  assert.equal('quality' in p.streams.video[0], true);
});

test('buildPayload only takes adaptive formats from the sources', () => {
  const adaptiveWithFormats = wrap({
    formats: [fmt({ itag: 18, height: 360, width: 640, qualityLabel: '360p' })], // fallback clients carry these; must be ignored
    adaptiveFormats: [fmt({ itag: 137, height: 1080, qualityLabel: '1080p' })],
  });
  const p = buildPayload('ABCDEFGHIJK', [adaptiveWithFormats]);
  assert.deepEqual(Object.keys(p.streams).sort(), ['audio', 'video']);
  assert.deepEqual(p.streams.video.map((v) => v.itag), [137]);
});

test('field types are enforced: numeric strings coerce, wrong types become null', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    {
      videoDetails: { title: 42, lengthSeconds: '635' },
      streamingData: {
        adaptiveFormats: [
        fmt({ itag: '137', width: '1920', height: '1080', fps: '30', bitrate: '4500000', qualityLabel: 1080 }),
          audioFmt({ itag: '251', bitrate: '140000', audioTrack: { id: 7, displayName: null, audioIsDefault: true } }),
        ],
      },
    },
  ]);
  assert.equal(p.title, null);
  assert.equal(p.duration, 635);
  assert.deepEqual(
    [p.streams.video[0].itag, p.streams.video[0].width, p.streams.video[0].quality],
    [137, 1920, null]
  );
  assert.equal(p.streams.audio[0].itag, 251);
  // A numeric track id is kept, stringified; its identity stays
  // typed (see the grouping test below).
  assert.deepEqual(p.streams.audio[0].track, { id: '7', label: null, isDefault: true });
});

test('adaptive sources merge: ANDROID_VR-only surround joins, priority source wins shared itags', () => {
  const visionos = wrap({
    adaptiveFormats: [
      fmt({ itag: 137, url: 'https://example.com/vos-137' }),
      audioFmt({ itag: 251, bitrate: 140_000, url: 'https://example.com/vos-251' }),
    ],
  });
  const androidVr = wrap({
    adaptiveFormats: [
      fmt({ itag: 137, url: 'https://example.com/androidVr-137' }),
      audioFmt({ itag: 251, bitrate: 140_000, url: 'https://example.com/androidVr-251' }),
      audioFmt({ itag: 258, bitrate: 380_000, url: 'https://example.com/androidVr-258' }),
    ],
  });
  const p = buildPayload('ABCDEFGHIJK', [visionos, androidVr]);
  assert.deepEqual(p.streams.video.map((v) => v.url), ['https://example.com/vos-137']); // one copy, priority source
  assert.deepEqual(
    p.streams.audio.map((a) => [a.itag, a.url]),
    [
      [258, 'https://example.com/androidVr-258'], // surround only exists in ANDROID_VR; highest bitrate first
      [251, 'https://example.com/vos-251'],
    ]
  );
});

test('every audio track is kept, default track first', () => {
  const en = { id: 'en.4', displayName: 'English original', audioIsDefault: true };
  const hi = { id: 'hi.3', displayName: 'Hindi', audioIsDefault: false };
  const data = wrap({
    adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 110_000, audioTrack: hi, url: 'https://example.com/hi-251' }),
      audioFmt({ itag: 140, bitrate: 130_000, audioTrack: hi, url: 'https://example.com/hi-140', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
      audioFmt({ itag: 251, bitrate: 140_000, audioTrack: en, url: 'https://example.com/en-251' }),
      audioFmt({ itag: 140, bitrate: 128_000, audioTrack: en, url: 'https://example.com/en-140', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
    ],
  });
  const p = buildPayload('ABCDEFGHIJK', [data]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://example.com/en-251', 'https://example.com/en-140', 'https://example.com/hi-140', 'https://example.com/hi-251']
  );
  assert.deepEqual(p.streams.audio[0].track, { id: 'en.4', label: 'English original', isDefault: true });
  assert.deepEqual(p.streams.audio[2].track, { id: 'hi.3', label: 'Hindi', isDefault: false });
});

test('DRC copies lose to the plain copy of the same track, whatever the order', () => {
  const data = wrap({
    adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 141_000, url: 'https://example.com/v?xtags=drc=1' }), // DRC first
      audioFmt({ itag: 251, bitrate: 140_000, url: 'https://example.com/plain-251' }),
      audioFmt({ itag: 249, bitrate: 60_000, url: 'https://example.com/v?xtags=drc=1' }), // DRC only: kept
      audioFmt({ itag: 248, bitrate: 70_000, url: 'https://example.com/v?xtags=drc=1' }),
      // Malformed percent-encoding in xtags: not provably DRC, so
      // this copy counts as plain and wins over the DRC copy above.
      audioFmt({ itag: 248, bitrate: 69_000, url: 'https://example.com/plain-248?xtags=%E0%A4%A' }),
    ],
  });
  const p = buildPayload('ABCDEFGHIJK', [data]);
  assert.deepEqual(
    p.streams.audio.map((a) => [a.itag, a.url]),
    [
      [251, 'https://example.com/plain-251'],
      [248, 'https://example.com/plain-248?xtags=%E0%A4%A'],
      [249, 'https://example.com/v?xtags=drc=1'],
    ]
  );
});

test('missing source fields become null, never missing keys', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    {
      streamingData: {
        adaptiveFormats: [
          { mimeType: 'video/mp4', url: 'https://example.com/v' },
          { mimeType: 'audio/webm', url: 'https://example.com/a' },
          {
            mimeType: 'audio/webm',
            url: 'https://example.com/a2',
            audioTrack: { id: 'en.4', displayName: 'English' }, // audioIsDefault absent
          },
        ],
      },
    },
  ]);
  const v = p.streams.video[0];
  assert.deepEqual(Object.keys(v), ['itag', 'quality', 'container', 'codecs', 'width', 'height', 'fps', 'bitrate', 'size', 'url']);
  assert.equal(v.itag, null);
  assert.equal(v.quality, null); // no label from the source: null, never derived
  assert.equal(v.width, null);
  assert.equal(v.size, null);
  const a = p.streams.audio[0];
  assert.deepEqual(Object.keys(a), ['itag', 'container', 'codecs', 'bitrate', 'sampleRate', 'size', 'track', 'url']);
  assert.equal(a.itag, null);
  assert.equal(a.sampleRate, null);
  // A track whose default flag the source omitted reports null, not a
  // fabricated false (explicit false stays false: see track test).
  const tracked = p.streams.audio.find((x) => x.track);
  assert.deepEqual(tracked.track, { id: 'en.4', label: 'English', isDefault: null });
  assert.equal(p.title, null);
  assert.equal(p.duration, null);
  assert.equal(p.expiresInSeconds, null);
});

test('formats without an itag are never deduped away', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        { mimeType: 'video/mp4; codecs="avc1"', height: 720, url: 'https://example.com/v1' },
        { mimeType: 'video/mp4; codecs="avc1"', height: 1080, url: 'https://example.com/v2' },
        { mimeType: 'audio/webm; codecs="opus"', bitrate: 100_000, url: 'https://example.com/a1' },
        { mimeType: 'audio/webm; codecs="opus"', bitrate: 140_000, url: 'https://example.com/a2' },
      ],
    }),
  ]);
  assert.deepEqual(p.streams.video.map((v) => v.url), ['https://example.com/v2', 'https://example.com/v1']);
  assert.deepEqual(p.streams.audio.map((a) => a.url), ['https://example.com/a2', 'https://example.com/a1']);
});

test('metadata falls back per field to later sources', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    { streamingData: { adaptiveFormats: [fmt({ itag: 137 })] } },
    wrap({ adaptiveFormats: [fmt({ itag: 248 })] }),
  ]);
  assert.equal(p.title, 'T');
  assert.equal(p.duration, 60);
  assert.equal(p.expiresInSeconds, 21540);

  // An empty-string title is no title: fall through to the next
  // source. Numeric zeroes, by contrast, are real values and are
  // kept as 0 — except expiresInSeconds, where a stated 0 means
  // the source's URLs are already dead (service.js fails that
  // fetch), so the payload takes the next source's expiry.
  const zeroed = buildPayload('ABCDEFGHIJK', [
    {
      videoDetails: { title: '', lengthSeconds: 0 },
      streamingData: {
        expiresInSeconds: 0,
        adaptiveFormats: [
          fmt({ itag: 137, contentLength: 0 }),
          audioFmt({ itag: 251, audioSampleRate: 0, contentLength: '0' }),
        ],
      },
    },
    wrap({ adaptiveFormats: [fmt({ itag: 248 })] }),
  ]);
  assert.equal(zeroed.title, 'T');
  assert.equal(zeroed.duration, 0);
  assert.equal(zeroed.expiresInSeconds, 21540);
  assert.equal(zeroed.streams.video.find((v) => v.itag === 137).size, 0);
  assert.equal(zeroed.streams.audio[0].sampleRate, 0);
  assert.equal(zeroed.streams.audio[0].size, 0);
});

test('container and codecs split from mimeType', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({ adaptiveFormats: [fmt({ itag: 313, mimeType: 'video/webm; codecs="vp09.00.50.08"' })] }),
  ]);
  assert.equal(p.streams.video[0].container, 'webm');
  assert.equal(p.streams.video[0].codecs, 'vp09.00.50.08');
  // Whitespace around '=' is allowed in a media-type parameter,
  // and a whitespace-only codecs value is missing, like an
  // empty one.
  const spaced = buildPayload('ABCDEFGHIJK', [
    wrap({ adaptiveFormats: [fmt({ itag: 313, mimeType: 'video/webm; codecs = "vp09.00.50.08"' })] }),
  ]);
  assert.equal(spaced.streams.video[0].codecs, 'vp09.00.50.08');
  const blank = buildPayload('ABCDEFGHIJK', [
    wrap({ adaptiveFormats: [fmt({ itag: 313, mimeType: 'video/webm; codecs=" \t"' })] }),
  ]);
  assert.equal(blank.streams.video[0].codecs, null);
});

test('malformed upstream shapes never throw and never leak wrong types', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    { videoDetails: { title: 42, lengthSeconds: 'abc' }, streamingData: { adaptiveFormats: 'nope' } },
    {
      videoDetails: { title: 'Real', lengthSeconds: '60' },
      streamingData: {
        expiresInSeconds: '21540',
        adaptiveFormats: [
          fmt({ itag: '137', height: true, bitrate: [] }),
          fmt({ itag: 137, height: 720 }),
          fmt({ itag: 140, mimeType: 123, url: 'https://x.example.com/bad-mime' }),
          audioFmt({ itag: 251, url: 42 }),
          audioFmt({ itag: 250, mimeType: 'AUDIO/WEBM; foo=bar; codecs=opus', audioTrack: 'x' }),
        ],
      },
    },
  ]);
  assert.equal(p.title, 'Real');
  assert.equal(p.duration, 60);
  assert.deepEqual(p.streams.video.map((v) => v.itag), [137]);
  assert.equal(p.streams.video[0].height, null);
  assert.equal(p.streams.audio.length, 1);
  assert.equal(p.streams.audio[0].container, 'webm');
  assert.equal(p.streams.audio[0].codecs, 'opus');
  assert.equal(p.streams.audio[0].track, null);
});

test('non-default audio tracks stay grouped when best bitrates tie', () => {
  const track = (id) => ({ id, displayName: id, audioIsDefault: false });
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('es'), url: 'https://x.example.com/es140' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('fr'), url: 'https://x.example.com/fr140' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('es'), url: 'https://x.example.com/es128' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('fr'), url: 'https://x.example.com/fr128' }),
  ] })]);
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.example.com/es140', 'https://x.example.com/es128', 'https://x.example.com/fr140', 'https://x.example.com/fr128']);
});

test('surround joins the primary group by bitrate, ahead of the default track', () => {
  const en = { id: 'en.4', displayName: 'English original', audioIsDefault: true };
  const hi = { id: 'hi.3', displayName: 'Hindi', audioIsDefault: false };
  const visionos = wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: en, url: 'https://x.example.com/en251' }),
    audioFmt({ itag: 140, bitrate: 128_000, audioTrack: en, url: 'https://x.example.com/en140', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
    audioFmt({ itag: 251, bitrate: 110_000, audioTrack: hi, url: 'https://x.example.com/hi251' }),
  ] });
  const androidVr = wrap({ adaptiveFormats: [
    audioFmt({ itag: 258, bitrate: 389_000, url: 'https://x.example.com/surround258', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
  ] });
  const p = buildPayload('ABCDEFGHIJK', [visionos, androidVr]);
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.example.com/surround258', 'https://x.example.com/en251', 'https://x.example.com/en140', 'https://x.example.com/hi251']);
});

test('a non-default track with a missing id is not primary and keeps its own identity', () => {
  const en = { id: 'en.4', displayName: 'English original', audioIsDefault: true };
  const idless = { displayName: 'Hindi', audioIsDefault: false }; // id missing
  const nullId = { id: 'null', displayName: 'Nullish', audioIsDefault: false };
  const p = buildPayload('ABCDEFGHIJK', [wrap({
    adaptiveFormats: [
      // Same itag in four identities: default track, id-less
      // non-default track, a track literally id'd "null", and
      // untracked. None may dedupe against another.
      audioFmt({ itag: 251, bitrate: 140_000, audioTrack: en, url: 'https://x.example.com/en251' }),
      audioFmt({ itag: 251, bitrate: 200_000, audioTrack: idless, url: 'https://x.example.com/idless251' }),
      audioFmt({ itag: 251, bitrate: 190_000, audioTrack: nullId, url: 'https://x.example.com/null251' }),
      audioFmt({ itag: 251, bitrate: 130_000, url: 'https://x.example.com/untracked251' }),
    ],
  })]);
  // Primary group first (default + untracked, by bitrate), then the
  // non-default tracks grouped by their best bitrate — the id-less
  // track's higher bitrate does not pull it into the primary group.
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/en251', 'https://x.example.com/untracked251', 'https://x.example.com/idless251', 'https://x.example.com/null251']
  );
  assert.deepEqual(p.streams.audio[2].track, { id: null, label: 'Hindi', isDefault: false });
  assert.equal(p.streams.audio[3].track.id, 'null');

  // A default track whose id is missing is primary by its flag.
  const p2 = buildPayload('ABCDEFGHIJK', [wrap({
    adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 110_000, audioTrack: { displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.example.com/hi251' }),
      audioFmt({ itag: 140, bitrate: 100_000, audioTrack: { displayName: 'English', audioIsDefault: true }, url: 'https://x.example.com/en251' }),
    ],
  })]);
  assert.deepEqual(p2.streams.audio.map((a) => a.url), ['https://x.example.com/en251', 'https://x.example.com/hi251']);
});

test('expiresInSeconds is the minimum across sources', () => {
  const src = (expiresInSeconds) => ({
    videoDetails: { title: 'T', lengthSeconds: '60' },
    streamingData: { expiresInSeconds, adaptiveFormats: [fmt({ itag: 137 })] },
  });
  assert.equal(buildPayload('ABCDEFGHIJK', [src(10_000), src(100)]).expiresInSeconds, 100);
  assert.equal(buildPayload('ABCDEFGHIJK', [src(100), src(10_000)]).expiresInSeconds, 100);
  // A source that states no expiry does not hide the other's.
  const unstated = { streamingData: { adaptiveFormats: [fmt({ itag: 248 })] } };
  assert.equal(buildPayload('ABCDEFGHIJK', [unstated, src(100)]).expiresInSeconds, 100);
  assert.equal(buildPayload('ABCDEFGHIJK', [unstated]).expiresInSeconds, null);
});

test('top-level payload has exactly the five keys, in order', () => {
  const p = buildPayload('ABCDEFGHIJK', [sourceData]);
  assert.deepEqual(Object.keys(p), ['id', 'title', 'duration', 'expiresInSeconds', 'streams']);
  assert.deepEqual(Object.keys(p.streams), ['video', 'audio']);
});

test('only https format URLs are usable, and over-long URLs are dropped', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        fmt({ itag: 137, url: 'http://example.com/plain-http' }),
        fmt({ itag: 136, url: 'https://example.com/ok' }),
        fmt({ itag: 135, url: `https://example.com/${'x'.repeat(8_192)}` }),
        fmt({ itag: 134, url: 'HTTPS://example.com/upper-scheme' }),
        audioFmt({ itag: 251, url: 'ftp://example.com/a' }),
        audioFmt({ itag: 250, url: 'https://example.com/a' }),
      ],
    }),
  ]);
  assert.deepEqual(p.streams.video.map((v) => v.itag).sort(), [134, 136]);
  assert.deepEqual(p.streams.audio.map((a) => a.itag), [250]);
});

test('whitespace-only and over-long titles fall back; expires is capped at 21540', () => {
  const src = (title, expiresInSeconds) => ({
    videoDetails: { title, lengthSeconds: '60' },
    streamingData: { expiresInSeconds, adaptiveFormats: [fmt({ itag: 137 })] },
  });
  assert.equal(buildPayload('ABCDEFGHIJK', [src('   \n\t ', 100), src('Real', 100)]).title, 'Real');
  assert.equal(buildPayload('ABCDEFGHIJK', [src('  ', 100)]).title, null);
  assert.equal(
    buildPayload('ABCDEFGHIJK', [src('x'.repeat(1_001), 100), src('Real', 100)]).title,
    'Real',
    'over-long title is missing, never truncated'
  );
  assert.equal(buildPayload('ABCDEFGHIJK', [src('x'.repeat(1_000), 100)]).title.length, 1_000);
  assert.equal(buildPayload('ABCDEFGHIJK', [src('T', 999_999)]).expiresInSeconds, 21_540);
  assert.equal(buildPayload('ABCDEFGHIJK', [src('T', 999_999), src('T', 100)]).expiresInSeconds, 100);
});

test('audio tracks group by id alone; numeric ids keep typed identity', () => {
  // Same id, label spelled differently per entry: one group, so
  // both Hindi entries stay ahead of the French group.
  const grouped = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { id: 'hi.3', displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.example.com/hi251' }),
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'hi.3', displayName: 'Hindi (India)', audioIsDefault: false }, url: 'https://x.example.com/hi140' }),
    audioFmt({ itag: 140, bitrate: 70_000, audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr140' }),
  ] })]);
  assert.deepEqual(
    grouped.streams.audio.map((a) => a.url),
    ['https://x.example.com/hi251', 'https://x.example.com/hi140', 'https://x.example.com/fr251', 'https://x.example.com/fr140']
  );

  // Numeric ids 7 and 8 are distinct tracks, and the number 7 is
  // not the string "7": all three copies of itag 251 survive.
  const numeric = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { id: 7, displayName: 'Seven', audioIsDefault: false }, url: 'https://x.example.com/n7' }),
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: { id: 8, displayName: 'Eight', audioIsDefault: false }, url: 'https://x.example.com/n8' }),
    audioFmt({ itag: 251, bitrate: 80_000, audioTrack: { id: '7', displayName: 'String seven', audioIsDefault: false }, url: 'https://x.example.com/s7' }),
  ] })]);
  assert.deepEqual(numeric.streams.audio.map((a) => a.url), ['https://x.example.com/n7', 'https://x.example.com/n8', 'https://x.example.com/s7']);
  assert.deepEqual(numeric.streams.audio.map((a) => a.track.id), ['7', '8', '7']);
});

test('a plain copy beats a DRC copy even from a lower-priority source', () => {
  const priority = wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 141_000, url: 'https://x.example.com/drc?xtags=drc=1' }),
  ] });
  const secondary = wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 140_000, url: 'https://x.example.com/plain' }),
  ] });
  const p = buildPayload('ABCDEFGHIJK', [priority, secondary]);
  assert.deepEqual(p.streams.audio.map((a) => a.url), ['https://x.example.com/plain']);
});

test('usable formats: URL must parse with a hostname and the default port, no credentials, whitespace, control characters or backslash', () => {
  const bad = [
    'https://user:pass@example.com/v', // credentials
    'https://user@example.com/v',
    'https://@example.com/v', // empty userinfo
    'https:///v', // empty authority
    'https://exa\tmple.com/v', // control character the parser would strip
    'https://example.com/v\x01',
    'https://example.com:99999/v', // unparseable port
    'https://example.com:2379/v', // only the default https port is a stream endpoint
    'https://sub.domain.example.com:8443/v',
    'https://example.com:80/v',
    'https://example.com:0/v',
    'https://[::1/v', // unparseable authority
    'https://example.com/v with space', // whitespace
    'https://example.com\\v', // backslash: the parser reads it as a path delimiter
    'https://example.com/v\\w',
    'https://example.com/v?x=\\y',
  ];
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        ...bad.map((url, i) => fmt({ itag: 100 + i, url })),
        fmt({ itag: 137, url: 'https://example.com/ok?x=1' }),
        // An explicit default port is the same endpoint.
        fmt({ itag: 136, url: 'https://sub.domain.example.com:443/v' }),
      ],
    }),
  ]);
  assert.deepEqual(p.streams.video.map((v) => v.itag).sort(), [136, 137]);
});

test('usable formats: MIME subtype must be non-empty and inside the length caps', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        fmt({ itag: 137, mimeType: 'video/' }),
        fmt({ itag: 136, mimeType: 'video/; codecs="avc1"' }),
        fmt({ itag: 135, mimeType: `video/${'x'.repeat(65)}` }), // container past cap
        fmt({ itag: 134, mimeType: `video/mp4; codecs="${'x'.repeat(257)}"` }),
        fmt({ itag: 133, mimeType: `video/mp4; foo=${'x'.repeat(600)}` }), // MIME past cap
        fmt({ itag: 132, mimeType: 'video/mp4' }), // no codecs: usable, codecs null
        audioFmt({ itag: 251, mimeType: 'audio/' }),
        audioFmt({ itag: 250, mimeType: 'audio/webm; codecs="opus"' }),
      ],
    }),
  ]);
  assert.deepEqual(p.streams.video.map((v) => v.itag), [132]);
  assert.equal(p.streams.video[0].codecs, null);
  assert.deepEqual(p.streams.audio.map((a) => a.itag), [250]);
});

test('negative numeric fields become null; duration falls back; zero stays zero', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    {
      videoDetails: { title: 'T', lengthSeconds: '-5' },
      streamingData: {
        expiresInSeconds: 21540,
        adaptiveFormats: [
          fmt({ itag: -137, width: -1920, height: -1080, fps: '-30', bitrate: -1, contentLength: '-100' }),
          audioFmt({ itag: 251, bitrate: -140000, audioSampleRate: '-48000', contentLength: 0 }),
        ],
      },
    },
    wrap({ adaptiveFormats: [fmt({ itag: 248 })] }),
  ]);
  assert.equal(p.duration, 60); // negative duration fell through to the next source
  const v = p.streams.video.find((x) => x.itag === null);
  assert.deepEqual([v.width, v.height, v.fps, v.bitrate, v.size], [null, null, null, null, null]);
  assert.equal(p.streams.audio[0].bitrate, null);
  assert.equal(p.streams.audio[0].sampleRate, null);
  assert.equal(p.streams.audio[0].size, 0);
  // Every source negative: duration is null, never negative.
  const only = buildPayload('ABCDEFGHIJK', [
    { videoDetails: { lengthSeconds: -1 }, streamingData: { adaptiveFormats: [fmt({ itag: 137 })] } },
  ]);
  assert.equal(only.duration, null);
});

test('over-long quality and track fields null out, never truncate', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        fmt({ itag: 137, qualityLabel: 'x'.repeat(65) }),
        fmt({ itag: 136, qualityLabel: 'y'.repeat(64) }),
        audioFmt({
          itag: 251,
          audioTrack: { id: 'i'.repeat(257), displayName: 'L'.repeat(513), audioIsDefault: true },
        }),
        audioFmt({
          itag: 250,
          audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false },
        }),
      ],
    }),
  ]);
  assert.equal(p.streams.video.find((v) => v.itag === 137).quality, null);
  assert.equal(p.streams.video.find((v) => v.itag === 136).quality.length, 64);
  const tracked = p.streams.audio.find((a) => a.itag === 251);
  assert.deepEqual(tracked.track, { id: null, label: null, isDefault: true });
});

test('default-flag mismatch: any default entry puts its whole track id in the primary group', () => {
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    // Same id 'en.4', flags disagree: the 251 entry is not flagged
    // default, the 140 entry is. Both belong to the primary group,
    // ahead of the French track despite its higher bitrate.
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en251' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true }, url: 'https://x.example.com/en140' }),
  ] })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/en251', 'https://x.example.com/en140', 'https://x.example.com/fr251']
  );
});

test('an over-long track id is missing for identity and grouping, not just in the payload', () => {
  const longA = 'a'.repeat(257);
  const longB = 'b'.repeat(300);
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: longA, displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.example.com/hi251' }),
    // Same itag, a different over-long id, a different label: the
    // identity is the id-less one, so this copy dedupes away
    // instead of standing as its own track.
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: { id: longB, displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251id' }),
    // A different itag with another over-long id but the Hindi
    // label groups with the first entry by label.
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: longB, displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.example.com/hi140' }),
  ] })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/hi251', 'https://x.example.com/hi140', 'https://x.example.com/fr251id']
  );
  assert.deepEqual(
    p.streams.audio.map((a) => a.track.id),
    [null, null, 'fr.3']
  );
});

test('a dropped duplicate copy still flags its track as the default track', () => {
  // Only the dropped duplicate was flagged default; the track
  // is still primary, ahead of the French track.
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en251' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true }, url: 'https://x.example.com/en251-dup' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en140' }),
  ] })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/en251', 'https://x.example.com/en140', 'https://x.example.com/fr251']
  );
  // Same through the DRC displacement: the dropped DRC copy is
  // the one flagged default, the plain winner is not.
  const q = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true }, url: 'https://x.example.com/en251?xtags=drc=1' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en251-plain' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en140' }),
  ] })]);
  assert.deepEqual(
    q.streams.audio.map((a) => a.url),
    ['https://x.example.com/en251-plain', 'https://x.example.com/en140', 'https://x.example.com/fr251']
  );
});

test('empty codecs states no codec; DRC judgement ignores the fragment and survives bad encoding', () => {
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    fmt({ itag: 137, mimeType: 'video/mp4; codecs=""' }),
    audioFmt({ itag: 251, mimeType: 'audio/webm; codecs=""' }),
  ] })]);
  assert.equal(p.streams.video[0].codecs, null);
  assert.equal(p.streams.audio[0].codecs, null);

  // xtags in the fragment flags nothing: the copy counts as plain
  // and beats the DRC copy. A fragment after a real xtags value
  // is not part of the value either.
  const frag = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 141_000, url: 'https://x.example.com/drc?xtags=drc=1#frag' }),
    audioFmt({ itag: 251, bitrate: 140_000, url: 'https://x.example.com/plain#?xtags=drc=1' }),
  ] })]);
  assert.deepEqual(frag.streams.audio.map((a) => a.url), ['https://x.example.com/plain#?xtags=drc=1']);

  // Malformed percent-encoding elsewhere in xtags does not hide a
  // plainly spelled drc=1 (raw-text fallback).
  const bad = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 141_000, url: 'https://x.example.com/drc?xtags=acont=original:drc=1:%E0%A4%A' }),
    audioFmt({ itag: 251, bitrate: 140_000, url: 'https://x.example.com/plain' }),
  ] })]);
  assert.deepEqual(bad.streams.audio.map((a) => a.url), ['https://x.example.com/plain']);

  // The flag spelled through valid percent sequences still reads
  // as DRC when a malformed sequence rides along in the same
  // value: decoding the value whole would throw on "%zz" and
  // hide the "drc=1" the valid sequences spell.
  for (const xtags of ['drc%3d1%zz', 'acont%3Doriginal%3Adrc%3d1%zz', 'drc%3D1%FF']) {
    const encoded = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 141_000, url: `https://x.example.com/drc?xtags=${xtags}` }),
      audioFmt({ itag: 251, bitrate: 140_000, url: 'https://x.example.com/plain' }),
    ] })]);
    assert.deepEqual(
      encoded.streams.audio.map((a) => a.url),
      ['https://x.example.com/plain'],
      `${xtags} is DRC`
    );
  }
  // A different value spelled the same way is not DRC, malformed
  // remainder or not: drc=10 and drc=0 stay plain and win.
  for (const xtags of ['drc%3d10%zz', 'drc%3d0%zz']) {
    const notDrc = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 141_000, url: 'https://x.example.com/drc?xtags=drc=1' }),
      audioFmt({ itag: 251, bitrate: 140_000, url: `https://x.example.com/plain?xtags=${xtags}` }),
    ] })]);
    assert.deepEqual(
      notDrc.streams.audio.map((a) => a.url),
      [`https://x.example.com/plain?xtags=${xtags}`],
      `${xtags} is not DRC`
    );
  }
});

test('over-long numeric strings and titles are refused before any scanning', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    {
      videoDetails: { title: ' '.repeat(5_000), lengthSeconds: '6'.repeat(5_000) },
      streamingData: {
        expiresInSeconds: '9'.repeat(5_000),
        adaptiveFormats: [
          fmt({ itag: '1'.repeat(100), bitrate: ` ${'4'.repeat(100)} ` }),
          fmt({ itag: 137, bitrate: '4500000' }),
        ],
      },
    },
    wrap({ adaptiveFormats: [fmt({ itag: 136 })] }),
  ]);
  assert.equal(p.title, 'T'); // over-long whitespace title fell through
  assert.equal(p.duration, 60);
  assert.equal(p.expiresInSeconds, 21540); // the absurd expiry stated nothing usable
  const absurd = p.streams.video.find((v) => v.itag === null);
  assert.equal(absurd.bitrate, null);
});

test('id-less default and non-default tracks sharing a label stay separate', () => {
  // Id-less tracks group by label, but primary membership is by
  // the entry's own flag only: with no id, same-label non-default
  // entries are not pulled into the primary group.
  const p = buildPayload('ABCDEFGHIJK', [wrap({
    adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { displayName: 'English', audioIsDefault: true }, url: 'https://x.example.com/def251' }),
      audioFmt({ itag: 248, bitrate: 200_000, audioTrack: { displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr248' }),
      audioFmt({ itag: 140, bitrate: 90_000, audioTrack: { displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/nondef140', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
      audioFmt({ itag: 249, bitrate: 80_000, audioTrack: { displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/nondef249' }),
    ],
  })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/def251', 'https://x.example.com/fr248', 'https://x.example.com/nondef140', 'https://x.example.com/nondef249']
  );
  assert.deepEqual(
    p.streams.audio.map((a) => a.track),
    [
      { id: null, label: 'English', isDefault: true },
      { id: null, label: 'French', isDefault: false },
      { id: null, label: 'English', isDefault: false },
      { id: null, label: 'English', isDefault: false },
    ]
  );
});

test('DRC judgement reads every xtags parameter, not just the first', () => {
  const plain = audioFmt({ itag: 251, url: 'https://x.example.com/plain?xtags=acont%3Doriginal' });
  // The drc flag hides in a second, repeated xtags parameter.
  const drcSecond = audioFmt({
    itag: 251,
    url: 'https://x.example.com/drc?xtags=acont%3Doriginal&xtags=drc%3D1',
  });
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [drcSecond, plain] })]);
  assert.deepEqual(p.streams.audio.map((a) => a.url), [plain.url]);
});

test('stream URLs to non-public destinations are not usable formats', () => {
  const hosts = [
    '127.0.0.1', '10.0.0.5', '172.16.0.9', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    'localhost', 'metadata.google.internal', 'printer.local',
    '[::1]', '[fe80::1]', '[fd00::1]', '[::ffff:127.0.0.1]',
    '0x7f.1', '2130706433',
    // A trailing dot names the same host and must not walk past
    // the suffix rules.
    'localhost.', 'foo.localhost.', 'printer.local.',
    'metadata.google.internal.', 'foo.localdomain.', 'host.home.arpa.',
    'local', 'internal',
    // Local-network, internal-namespace and overlay suffixes.
    'router.lan', 'nas.home', 'host.corp', 'wiki.intranet',
    'db.private', 'abcdef.onion', 'abcdef.i2p',
    'router.lan.', 'abcdef.onion.',
    // Reserved special-use suffixes and their bare forms.
    'host.test', 'host.invalid', 'host.example', 'host.alt',
    'test', 'invalid', 'example', 'alt',
    'host.test.', 'host.example.',
    // Documentation and other special-purpose IPv4 ranges.
    '192.0.2.1', '198.51.100.1', '203.0.113.1', '192.0.0.1', '192.88.99.1',
    // IPv6 outside global unicast (2000::/3), as a class:
    // site-local, NAT64 (even with a public embedded address),
    // IPv4-translated, discard, SRv6, unspecified/compatible.
    '[fec0::1]', '[64:ff9b::127.0.0.1]', '[64:ff9b::808:808]',
    '[64:ff9b:1::7f00:1]', '[::ffff:0:127.0.0.1]', '[::ffff:808:808]',
    '[100::1]', '[5f00::1]', '[::]', '[::7f00:1]', '[4000::1]',
    // Special-purpose ranges inside global unicast: documentation
    // and the 2001::/23 protocol-assignment block (Teredo,
    // benchmarking, ORCHID), plus 6to4 embedding a private IPv4.
    '[2001:db8::1]', '[3fff::1]', '[3fff:fff::1]',
    '[2001::1]', '[2001:2::1]', '[2001:20::1]', '[2001:1ff::1]',
    '[2002:7f00:1::1]', '[2002:c000:201::1]',
  ];
  for (const host of hosts) {
    const p = buildPayload('ABCDEFGHIJK', [wrap({
      adaptiveFormats: [fmt({ itag: 137, url: `https://${host}/v` })],
    })]);
    assert.equal(p.streams.video.length, 0, `${host} must be rejected`);
  }
  // Public hosts, googlevideo included, are unaffected.
  for (const host of [
    'rr1---sn.example.googlevideo.com', '8.8.8.8', '[2606:4700:4700::1111]',
    'example.com.', '[2001:4860:4860::8888]',
    // 6to4 embedding a public IPv4, and addresses just outside
    // the documentation / protocol-assignment ranges.
    '[2002:808:808::1]', '[3fff:1000::1]', '[2001:200::1]',
  ]) {
    const p = buildPayload('ABCDEFGHIJK', [wrap({
      adaptiveFormats: [fmt({ itag: 137, url: `https://${host}/v` })],
    })]);
    assert.equal(p.streams.video.length, 1, `${host} must stay usable`);
  }
});

test('expiresInSeconds overflow caps at 21540; a sub-second lifetime states no usable expiry', () => {
  const src = (expiresInSeconds) => ({
    streamingData: { expiresInSeconds, adaptiveFormats: [fmt({ itag: 137 })] },
  });
  assert.equal(expiresInSecondsOf(src('1e999')), 21_540);
  assert.equal(expiresInSecondsOf(src(Infinity)), 21_540);
  assert.equal(expiresInSecondsOf(src('-1e999')), -1);
  assert.equal(buildPayload('ABCDEFGHIJK', [src('1e999')]).expiresInSeconds, 21_540);
  // Under the one-second floor the value is not a usable expiry
  // in the payload either (service.js fails such a source).
  assert.equal(buildPayload('ABCDEFGHIJK', [src(0.5)]).expiresInSeconds, null);
  assert.equal(buildPayload('ABCDEFGHIJK', [src(1)]).expiresInSeconds, 1);
  // JS-only spellings state nothing: the shared numeric check
  // refuses them here exactly as in config.
  assert.equal(expiresInSecondsOf(src('Infinity')), null);
  assert.equal(expiresInSecondsOf(src('-Infinity')), null);
  assert.equal(expiresInSecondsOf(src('0x10')), null);
  assert.equal(expiresInSecondsOf(src(-Infinity)), -1);
});

test('trimPlayerResponse keeps only the fields shaping reads', () => {
  const data = {
    playabilityStatus: { status: 'OK', reason: 'x'.repeat(10_000) },
    videoDetails: {
      videoId: 'ABCDEFGHIJK',
      title: 'T',
      lengthSeconds: '60',
      shortDescription: 'y'.repeat(100_000),
      thumbnail: { thumbnails: [{ url: 'https://x.example.com/t' }] },
    },
    streamingData: {
      expiresInSeconds: 21540,
      adaptiveFormats: [
        {
          ...fmt({ itag: 137 }),
          signatureCipher: 'z'.repeat(50_000),
          indexRange: { start: '0', end: '10' },
        },
        { itag: 999, mimeType: 'video/mp4', url: `https://x.example.com/${'a'.repeat(9_000)}` },
        'not-a-format',
      ],
      formats: [{ itag: 18, url: 'https://x.example.com/muxed' }],
    },
    captions: { captionTracks: [{ baseUrl: 'https://x.example.com/c' }] },
  };
  const trimmed = trimPlayerResponse(data);
  assert.deepEqual(Object.keys(trimmed).sort(), ['playabilityStatus', 'streamingData', 'videoDetails']);
  assert.deepEqual(Object.keys(trimmed.videoDetails).sort(), ['lengthSeconds', 'title', 'videoId']);
  assert.equal(trimmed.streamingData.adaptiveFormats.length, 3, 'format count is preserved');
  assert.ok(!('signatureCipher' in trimmed.streamingData.adaptiveFormats[0]));
  assert.ok(!('url' in trimmed.streamingData.adaptiveFormats[1]), 'over-long URL is dropped');
  assert.deepEqual(trimmed.streamingData.adaptiveFormats[2], {});
  // Shaping the trimmed copy gives the same payload as the original.
  assert.deepEqual(
    buildPayload('ABCDEFGHIJK', [trimmed]),
    buildPayload('ABCDEFGHIJK', [data])
  );
});

test('format classification memo never serves a stale verdict after mutation', () => {
  const format = fmt({ itag: 137, url: 'https://example.com/v' });
  const data = wrap({ adaptiveFormats: [format] });
  assert.equal(buildPayload('ABCDEFGHIJK', [data]).streams.video.length, 1);
  format.url = 'https://127.0.0.1/v';
  assert.equal(buildPayload('ABCDEFGHIJK', [data]).streams.video.length, 0);
  format.url = 'https://example.com/v2';
  format.mimeType = 'audio/webm; codecs="opus"';
  const p = buildPayload('ABCDEFGHIJK', [data]);
  assert.equal(p.streams.video.length, 0);
  assert.equal(p.streams.audio.length, 1);
});

test('a dropped default copy makes its id-less survivor primary, and only that entry', () => {
  const en = { displayName: 'English', audioIsDefault: false };
  const enDefault = { displayName: 'English', audioIsDefault: true };
  const fr = { displayName: 'French', audioIsDefault: false };
  // Only the dropped duplicate was flagged default, yet the
  // id-less survivor is primary (ahead of the French track);
  // the same-label non-default 140 stays non-primary.
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: en, url: 'https://x.example.com/en251' }),
    audioFmt({ itag: 248, bitrate: 200_000, audioTrack: fr, url: 'https://x.example.com/fr248' }),
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: enDefault, url: 'https://x.example.com/en251-dup' }),
    audioFmt({ itag: 140, bitrate: 90_000, audioTrack: en, url: 'https://x.example.com/en140', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
  ] })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/en251', 'https://x.example.com/fr248', 'https://x.example.com/en140']
  );
  // Same through the DRC displacement: the displaced DRC copy is
  // the one flagged default, the plain id-less winner is not.
  const q = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: enDefault, url: 'https://x.example.com/en251?xtags=drc=1' }),
    audioFmt({ itag: 248, bitrate: 200_000, audioTrack: fr, url: 'https://x.example.com/fr248' }),
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: en, url: 'https://x.example.com/en251-plain' }),
    audioFmt({ itag: 140, bitrate: 90_000, audioTrack: en, url: 'https://x.example.com/en140', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
  ] })]);
  assert.deepEqual(
    q.streams.audio.map((a) => a.url),
    ['https://x.example.com/en251-plain', 'https://x.example.com/fr248', 'https://x.example.com/en140']
  );
});

test('codecs is read from its own parameter, not from inside a quoted value', () => {
  const codecsOf = (mimeType) =>
    buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [audioFmt({ itag: 251, mimeType })] })])
      .streams.audio[0].codecs;
  // A ";codecs=" inside another parameter's quoted value is part
  // of that value; the real codecs parameter is the one read.
  assert.equal(codecsOf('audio/webm; foo=";codecs=evil"; codecs="opus"'), 'opus');
  assert.equal(codecsOf('audio/webm; foo=";codecs=evil"'), null);
  // An escaped quote does not end the quoted value early.
  assert.equal(codecsOf('audio/webm; foo="a\\";codecs=evil"; codecs=opus'), 'opus');
  // A semicolon inside the codecs value itself stays in the value.
  assert.equal(codecsOf('audio/webm; codecs="opus;foo"'), 'opus;foo');
  // Whitespace around the '=' is MIME parameter syntax, not a
  // different parameter.
  assert.equal(codecsOf('audio/webm; codecs = "opus"'), 'opus');
  assert.equal(codecsOf('audio/webm; codecs= "opus"'), 'opus');
  assert.equal(codecsOf('audio/webm; codecs ="opus"'), 'opus');
  assert.equal(codecsOf('audio/webm; codecs\t=\topus'), 'opus');
  assert.equal(codecsOf('audio/webm; foo=";codecs = evil"; codecs = "opus"'), 'opus');
  assert.equal(codecsOf('audio/webm; codecs="opus"'), 'opus');
  assert.equal(codecsOf('AUDIO/WEBM; foo=bar; codecs=opus'), 'opus');
  assert.equal(codecsOf('audio/webm; codecs=""'), null);
});

test('DRC judgement reads only parameters named exactly xtags', () => {
  // An "?xtags=" inside another parameter's value flags nothing:
  // the copy counts as plain and beats the DRC copy.
  for (const plainUrl of [
    'https://x.example.com/plain?foo=?xtags=drc=1',
    'https://x.example.com/plain?foo=bar?xtags=drc=1',
    'https://x.example.com/plain?xxtags=drc=1',
    'https://x.example.com/plain?xtags2=drc=1',
    // A drc segment in a later parameter is outside the xtags
    // value and flags nothing, however it is spelled.
    'https://x.example.com/plain?xtags=acont=original&foo=:drc=1',
    'https://x.example.com/plain?xtags=acont=original&foo=%3adrc%3d1',
    'https://x.example.com/plain?xtags=acont%3&foo=a:drc=1',
  ]) {
    const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 141_000, url: 'https://x.example.com/drc?xtags=drc=1' }),
      audioFmt({ itag: 251, bitrate: 140_000, url: plainUrl }),
    ] })]);
    assert.deepEqual(p.streams.audio.map((a) => a.url), [plainUrl], plainUrl);
  }
  // A real xtags parameter still flags the copy wherever it sits
  // among the parameters, malformed percent sequences included.
  for (const drcUrl of [
    'https://x.example.com/drc?foo=1&xtags=drc=1',
    'https://x.example.com/drc?xtags=acont=original:drc=1&foo=bar',
    'https://x.example.com/drc?foo=?xtags=acont=original&xtags=drc%3d1%zz',
  ]) {
    const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 141_000, url: drcUrl }),
      audioFmt({ itag: 251, bitrate: 140_000, url: 'https://x.example.com/plain' }),
    ] })]);
    assert.deepEqual(p.streams.audio.map((a) => a.url), ['https://x.example.com/plain'], drcUrl);
  }
});

test('a whitespace-only quality label is null, a kept label is as stated', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        fmt({ itag: 137, qualityLabel: '   ' }),
        fmt({ itag: 136, qualityLabel: ' 720p ' }),
      ],
    }),
  ]);
  assert.equal(p.streams.video.find((v) => v.itag === 137).quality, null);
  assert.equal(p.streams.video.find((v) => v.itag === 136).quality, ' 720p ');
});

test('DRC judgement is unchanged by its fast negative path', () => {
  // Each candidate is paired with a plain copy of the same
  // identity: the candidate survives exactly when it is not
  // judged DRC. The spellings cover the fast path's edges —
  // percent-encoded names and flags in either hex case, case
  // variants that never spell the lowercase words, and flags
  // outside an xtags parameter.
  const cases = [
    ['https://example.com/a?xtags=drc=1', true],
    ['https://example.com/a?xtags=acont=original:drc=1:lang=en', true],
    ['https://example.com/a?%78tags=drc=1', true],
    ['https://example.com/a?x%74a%67s=%64%72%63%3d%31', true],
    ['https://example.com/a?xtags=drc%3D1', true],
    ['https://example.com/a?xtags=acont%3Doriginal%3Adrc%3D1', true],
    ['https://example.com/a?XTAGS=drc=1', false],
    ['https://example.com/a?xtags=DRC=1', false],
    ['https://example.com/a?xtags=%44rc=1', false],
    ['https://example.com/a?%58tags=drc=1', false],
    ['https://example.com/a?xtags=drc=10', false],
    ['https://example.com/a?xtags=drc=0', false],
    ['https://example.com/a?foo=drc=1', false],
    ['https://example.com/a?xtags=acont=original', false],
    ['https://example.com/a#?xtags=drc=1', false],
    ['https://example.com/xtags=drc=1', false],
    ['https://example.com/a?xtags=drc=1#frag', true],
  ];
  for (const [url, isDrc] of cases) {
    const p = buildPayload('ABCDEFGHIJK', [wrap({
      adaptiveFormats: [
        audioFmt({ itag: 251, bitrate: 141_000, url }),
        audioFmt({ itag: 251, bitrate: 140_000, url: 'https://example.com/plain' }),
      ],
    })]);
    assert.deepEqual(
      p.streams.audio.map((a) => a.url),
      [isDrc ? 'https://example.com/plain' : url],
      url
    );
  }
});
