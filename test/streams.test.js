'use strict';
// Unit tests for the pure shaping layer. Run: npm test (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPayload } = require('../src/streams');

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
  assert.deepEqual(p.streams.audio[0].track, { id: null, label: null, isDefault: true });
});

test('adaptive sources merge: VR-only surround joins, priority source wins shared itags', () => {
  const visionos = wrap({
    adaptiveFormats: [
      fmt({ itag: 137, url: 'https://example.com/vos-137' }),
      audioFmt({ itag: 251, bitrate: 140_000, url: 'https://example.com/vos-251' }),
    ],
  });
  const vr = wrap({
    adaptiveFormats: [
      fmt({ itag: 137, url: 'https://example.com/vr-137' }),
      audioFmt({ itag: 251, bitrate: 140_000, url: 'https://example.com/vr-251' }),
      audioFmt({ itag: 258, bitrate: 380_000, url: 'https://example.com/vr-258' }),
    ],
  });
  const p = buildPayload('ABCDEFGHIJK', [visionos, vr]);
  assert.deepEqual(p.streams.video.map((v) => v.url), ['https://example.com/vos-137']); // one copy, priority source
  assert.deepEqual(
    p.streams.audio.map((a) => [a.itag, a.url]),
    [
      [258, 'https://example.com/vr-258'], // surround only exists in VR; highest bitrate first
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
  // kept as 0 everywhere num() is applied, never nulled or skipped.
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
  assert.equal(zeroed.expiresInSeconds, 0);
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
          fmt({ itag: 140, mimeType: 123, url: 'https://x/bad-mime' }),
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
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('es'), url: 'https://x/es140' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('fr'), url: 'https://x/fr140' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('es'), url: 'https://x/es128' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('fr'), url: 'https://x/fr128' }),
  ] })]);
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x/es140', 'https://x/es128', 'https://x/fr140', 'https://x/fr128']);
});
