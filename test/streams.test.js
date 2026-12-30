'use strict';
// Unit tests for the pure shaping layer: format/track selection
// and ordering, DRC handling, URL and expiry validation, and
// the cacheable player-response copy for the cache.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildPayload,
  cacheablePlayerResponse,
  expiresInSecondsOf,
  streamGroups,
} = require('../src/streams');

const fmt = (over) => ({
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

const wrap = ({ videoDetails = { title: 'T', lengthSeconds: '60' }, ...data }) => ({
  videoDetails,
  streamingData: { expiresInSeconds: '3600', ...data },
});

const track = (id) => ({ id, displayName: id, audioIsDefault: false });

// Video count for a single format carrying the given URL.
const usable = (url) => buildPayload('ABCDEFGHIJK', [wrap({
  adaptiveFormats: [fmt({ itag: 137, url })],
})]).streams.video.length;

// Background audio tracks, stated once; buildPayload
// only reads audioTrack.
const en = { id: 'en.4', displayName: 'English original', audioIsDefault: true };
const hi = { id: 'hi.3', displayName: 'Hindi', audioIsDefault: false };
const fr = { id: 'fr.3', displayName: 'French', audioIsDefault: false };

const sourceData = wrap({
  adaptiveFormats: [
    fmt({ itag: 136, height: 720, qualityLabel: '720p' }),
    fmt({ itag: 137, height: 1080, qualityLabel: '1080p' }),
    fmt({ itag: 137, height: 1080, qualityLabel: '1080p' }), // duplicate itag
    fmt({ itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', audioSampleRate: '44100', bitrate: 128_000 }),
    fmt({ itag: 251, mimeType: 'audio/webm; codecs="opus"', audioSampleRate: '48000', bitrate: 160_000 }),
  ],
});

test('buildPayload groups, sorts and deduplicates', () => {
  const p = buildPayload('ABCDEFGHIJK', [sourceData]);
  assert.equal(p.title, 'T');
  assert.equal(p.duration, 60);
  assert.deepEqual(p.streams.video.map((v) => v.itag), [137, 136]); // best first, dup removed
  assert.deepEqual(p.streams.audio.map((a) => a.itag), [251, 140]); // bitrate desc
  assert.equal(p.streams.audio[0].sampleRate, 48000);
  assert.equal(p.streams.audio[0].track, null); // untracked source entries stay null
  assert.equal(p.streams.video[0].container, 'mp4');
  assert.equal(p.streams.video[0].size, 1000);
});

test('video order is height before fps and bitrate', () => {
  // docs/api.md: height -> fps -> bitrate. The taller entry
  // wins despite its lower fps and bitrate.
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    fmt({ itag: 136, height: 720, fps: 60, bitrate: 9_000_000 }),
    fmt({ itag: 137, height: 1080, fps: 30, bitrate: 1_000_000 }),
    audioFmt({ itag: 251 }),
  ] })]);
  assert.deepEqual(p.streams.video.map((v) => v.itag), [137, 136]);
  // Same height: fps decides before bitrate, so the 60fps
  // entry wins despite its lower bitrate; same height and
  // fps: bitrate decides. Each pair is stated in both input
  // orders, so the order is the comparator's, not the
  // input's surviving by accident.
  const orderOf = (formats) =>
    buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
      ...formats,
      audioFmt({ itag: 251 }),
    ] })]).streams.video.map((v) => v.itag);
  const fps60 = fmt({ itag: 137, height: 1080, fps: 60, bitrate: 1_000_000 });
  const fps30 = fmt({ itag: 136, height: 1080, fps: 30, bitrate: 9_000_000 });
  assert.deepEqual(orderOf([fps30, fps60]), [137, 136], 'fps before bitrate');
  assert.deepEqual(orderOf([fps60, fps30]), [137, 136], 'fps before bitrate, reversed input');
  const highBitrate = fmt({ itag: 137, height: 1080, fps: 30, bitrate: 9_000_000 });
  const lowBitrate = fmt({ itag: 136, height: 1080, fps: 30, bitrate: 1_000_000 });
  assert.deepEqual(orderOf([lowBitrate, highBitrate]), [137, 136], 'bitrate breaks the fps tie');
  assert.deepEqual(orderOf([highBitrate, lowBitrate]), [137, 136], 'bitrate tie-break, reversed input');
});

test('a negative height ties a missing height for ordering, returned as stated', () => {
  // Height ordering reads a stated negative as no height
  // at all -- the same key a missing height carries -- so
  // fps, then bitrate, decide between the two, exactly as
  // between two missing heights. The returned height
  // itself is the stated value, never clamped. Each pair
  // is stated in both input orders, so the order is the
  // comparator's, not the input's surviving by accident.
  const orderOf = (formats) =>
    buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
      ...formats,
      audioFmt({ itag: 251 }),
    ] })]).streams.video;
  const negativeFps = fmt({ itag: 137, height: -1080, fps: 60, bitrate: 1_000_000 });
  const missingFps = fmt({ itag: 136, height: null, fps: 30, bitrate: 9_000_000 });
  assert.deepEqual(orderOf([missingFps, negativeFps]).map((v) => v.itag),
    [137, 136], 'tied on height, fps decides');
  assert.deepEqual(orderOf([negativeFps, missingFps]).map((v) => v.itag),
    [137, 136], 'tied on height, fps decides, reversed input');
  const negativeBitrate = fmt({ itag: 137, height: -1080, fps: 30, bitrate: 9_000_000 });
  const missingBitrate = fmt({ itag: 136, height: null, fps: 30, bitrate: 1_000_000 });
  assert.deepEqual(orderOf([missingBitrate, negativeBitrate]).map((v) => v.itag),
    [137, 136], 'tied on height and fps, bitrate decides');
  assert.deepEqual(orderOf([negativeBitrate, missingBitrate]).map((v) => v.itag),
    [137, 136], 'tied on height and fps, bitrate decides, reversed input');
  // A stated positive height still ranks ahead of both,
  // and the negative height is returned as stated.
  const ranked = orderOf([
    negativeFps,
    fmt({ itag: 248, height: 720, fps: 30, bitrate: 1_000_000 }),
    missingFps,
  ]);
  assert.deepEqual(ranked.map((v) => v.itag), [248, 137, 136]);
  assert.equal(ranked[1].height, -1080, 'the stated negative height stands');
  assert.equal(ranked[2].height, null, 'the missing height stands');
});

test('buildPayload only takes adaptive formats from the sources', () => {
  const adaptiveWithFormats = wrap({
    formats: [fmt({ itag: 18, height: 360, width: 640, qualityLabel: '360p' })], // fallback clients carry these; must be ignored
    adaptiveFormats: [fmt({ itag: 137, height: 1080, qualityLabel: '1080p' })],
  });
  const p = buildPayload('ABCDEFGHIJK', [adaptiveWithFormats]);
  assert.deepEqual(p.streams.video.map((v) => v.itag), [137]);
});

test('field types are enforced: numeric reading follows arriving type, wrong types become null', () => {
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
  // Fields arriving as JSON numbers do not read string
  // notation; duration above arrives as an integer string
  // and is read. One rule per arriving type.
  assert.deepEqual(
    [p.streams.video[0].itag, p.streams.video[0].width, p.streams.video[0].height,
     p.streams.video[0].fps, p.streams.video[0].bitrate, p.streams.video[0].quality],
    [null, null, null, null, null, null]
  );
  assert.equal(p.streams.audio[0].itag, null);
  assert.equal(p.streams.audio[0].bitrate, null);
  // A numeric track id is a wrong type: null, never stringified
  // into the string id "7" (see the grouping test below).
  assert.deepEqual(p.streams.audio[0].track, { id: null, label: null, isDefault: true });
});

test('a non-finite JSON number states no itag, height or bitrate', () => {
  // 1e999 arrives as Infinity through JSON.parse. It is
  // not a finite stated number, so the fields are null,
  // the format claims no itag identity (both copies are
  // kept), and it sorts behind a stated height instead
  // of ahead of every finite one.
  const overflow = JSON.parse('1e999');
  const p = buildPayload('ABCDEFGHIJK', [wrap({
    adaptiveFormats: [
      fmt({ itag: overflow, height: overflow, bitrate: overflow,
        url: 'https://example.com/overflow-1' }),
      fmt({ itag: overflow, height: overflow, bitrate: overflow,
        url: 'https://example.com/overflow-2' }),
      fmt({ itag: 136, height: 720, qualityLabel: '720p' }),
      audioFmt({ itag: 251 }),
    ],
  })]);
  assert.deepEqual(p.streams.video.map((v) => v.itag), [136, null, null]);
  assert.deepEqual(
    p.streams.video.slice(1).map((v) => [v.height, v.bitrate]),
    [[null, null], [null, null]]);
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
      [258, 'https://example.com/androidVr-258'], // surround is only in the ANDROID_VR fixture; highest bitrate first
      [251, 'https://example.com/vos-251'],
    ]
  );
});

test('every audio track is kept, default track first', () => {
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
      // No plain drc=1 segment in xtags: this copy counts as
      // plain and wins over the DRC copy above.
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

  // The plain copy wins even from a lower-priority source.
  const priority = wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 141_000, url: 'https://x.example.com/drc?xtags=drc=1' }),
  ] });
  const secondary = wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 140_000, url: 'https://x.example.com/plain' }),
  ] });
  assert.deepEqual(
    buildPayload('ABCDEFGHIJK', [priority, secondary]).streams.audio.map((a) => a.url),
    ['https://x.example.com/plain']
  );

  // Every xtags parameter is read, not just the first: the
  // flag hides in a second, repeated parameter here.
  const plain = audioFmt({ itag: 251, url: 'https://x.example.com/plain?xtags=acont=original' });
  const drcSecond = audioFmt({
    itag: 251,
    url: 'https://x.example.com/drc?xtags=acont=original&xtags=drc=1',
  });
  assert.deepEqual(
    buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [drcSecond, plain] })]).streams.audio.map(
      (a) => a.url
    ),
    [plain.url]
  );

  // Two DRC copies of the same identity: neither displaces
  // the other, so the first one stands.
  const drcFirst = audioFmt({
    itag: 251,
    url: 'https://x.example.com/first?xtags=drc=1',
  });
  const drcLater = audioFmt({
    itag: 251,
    url: 'https://x.example.com/later?xtags=drc=1',
  });
  assert.deepEqual(
    buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [drcFirst, drcLater] })]).streams.audio.map(
      (a) => a.url
    ),
    [drcFirst.url]
  );

  // A plain copy displacing a DRC copy is itself plain: a
  // second plain copy of the same identity does not displace
  // the first plain one.
  const plainFirst = audioFmt({ itag: 251, url: 'https://x.example.com/plain-first' });
  const plainLater = audioFmt({ itag: 251, url: 'https://x.example.com/plain-later' });
  assert.deepEqual(
    buildPayload('ABCDEFGHIJK', [
      wrap({ adaptiveFormats: [drcFirst, plainFirst, plainLater] }),
    ]).streams.audio.map((a) => a.url),
    [plainFirst.url]
  );
});

test('missing source fields become null, never missing keys', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    {
      streamingData: {
        expiresInSeconds: '3600',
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
  assert.equal(p.expiresInSeconds, 3600);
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
    { streamingData: { expiresInSeconds: '3600', adaptiveFormats: [fmt({ itag: 137 })] } },
    wrap({ adaptiveFormats: [fmt({ itag: 248 })] }),
  ]);
  assert.equal(p.title, 'T');
  assert.equal(p.duration, 60);
  assert.equal(p.expiresInSeconds, 3600);

  // An empty-string title states no title for fallback: the
  // next source's title wins. Numeric zeroes are real values
  // and are kept as 0; expiresInSeconds is the minimum
  // stated, 0 included (service.js drops expired sources
  // before shaping; all-expired is a 502).
  const zeroed = buildPayload('ABCDEFGHIJK', [
    wrap({
      videoDetails: { title: '', lengthSeconds: '0' },
      expiresInSeconds: '0',
      adaptiveFormats: [
        fmt({ itag: 137, contentLength: '0' }),
        audioFmt({ itag: 251, audioSampleRate: '0', contentLength: '0' }),
      ],
    }),
    wrap({ adaptiveFormats: [fmt({ itag: 248 })] }),
  ]);
  assert.deepEqual(
    [zeroed.title, zeroed.duration, zeroed.expiresInSeconds,
      zeroed.streams.video.find((v) => v.itag === 137).size,
      zeroed.streams.audio[0].sampleRate, zeroed.streams.audio[0].size],
    ['T', 0, 0, 0, 0, 0]);
});

test('container and codecs split from mimeType', () => {
  for (const [itag, mimeType, container, codecs] of [
    [313, 'video/webm; codecs="vp09.00.50.08"', 'webm', 'vp09.00.50.08'],
    // Only the measured spelling is read; whitespace around
    // '=' states no codecs.
    [313, 'video/webm; codecs = "vp09.00.50.08"', 'webm', null],
    [313, 'video/webm; codecs=" \t"', 'webm', ' \t'],
    // The first measured-spelling parameter wins, empty or not.
    [137, 'video/mp4; codecs=""; codecs="avc1"', 'mp4', ''],
    // A bare value states no codecs.
    [137, 'video/mp4; foo=";codecs=evil"; codecs=real', 'mp4', null],
    // A quoted value is its contents as stated: a backslash
    // is an ordinary character, not an escape.
    [137, 'video/mp4; codecs="a\\b"', 'mp4', 'a\\b'],
    [137, 'video/mp4; codecs="a\\"b"', 'mp4', 'a\\'],
  ]) {
    const p = buildPayload('ABCDEFGHIJK', [
      wrap({ adaptiveFormats: [fmt({ itag, mimeType })] }),
    ]);
    assert.equal(p.streams.video[0].container, container, mimeType);
    assert.equal(p.streams.video[0].codecs, codecs, mimeType);
  }
  // An empty codecs value is as stated, video or audio.
  const empty = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    fmt({ itag: 137, mimeType: 'video/mp4; codecs=""' }),
    audioFmt({ itag: 251, mimeType: 'audio/webm; codecs=""' }),
  ] })]);
  assert.equal(empty.streams.video[0].codecs, '');
  assert.equal(empty.streams.audio[0].codecs, '');
});

test('malformed upstream shapes never throw and never leak wrong types', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    {},
    { videoDetails: { title: 42, lengthSeconds: 'abc' }, streamingData: { adaptiveFormats: 'nope' } },
    {
      videoDetails: { title: 'Real', lengthSeconds: '60' },
      streamingData: {
        expiresInSeconds: '3600',
        adaptiveFormats: [
          fmt({ itag: '137', height: true, bitrate: [] }),
          fmt({ itag: 137, height: 720 }),
          fmt({ itag: 140, mimeType: 123, url: 'https://x.example.com/bad-mime' }),
          audioFmt({ itag: 251, url: 42 }),
          audioFmt({ itag: 250, mimeType: 'AUDIO/WEBM; foo=bar; codecs="opus"', audioTrack: 'x' }),
          fmt({ itag: 136, mimeType: 'VIDEO/MP4; codecs="avc1.4d401f"' }),
        ],
      },
    },
  ]);
  assert.equal(p.title, 'Real');
  assert.equal(p.duration, 60);
  // The string itag is not read (itag arrives as a number),
  // so that copy has no identity and is kept beside the
  // numbered copy rather than deduped into it.
  assert.deepEqual(p.streams.video.map((v) => v.itag), [136, 137, null]);
  assert.equal(p.streams.video[2].height, null);
  assert.equal(p.streams.audio.length, 1);
  assert.equal(p.streams.audio[0].container, 'webm');
  assert.equal(p.streams.audio[0].codecs, 'opus');
  assert.equal(p.streams.audio[0].track, null);
});

test('non-default audio tracks stay grouped when best bitrates tie', () => {
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('es'), url: 'https://x.example.com/es140' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('fr'), url: 'https://x.example.com/fr140' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('es'), url: 'https://x.example.com/es128' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('fr'), url: 'https://x.example.com/fr128' }),
  ] })]);
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.example.com/es140', 'https://x.example.com/es128', 'https://x.example.com/fr140', 'https://x.example.com/fr128']);
});

test("a displaced DRC copy still marks its track's first appearance for a group tie", () => {
  // The es track first appears as the DRC copy its plain
  // copy later displaces; the fr track appears between the
  // two. Best bitrates tie, so the group order follows the
  // tracks' first appearance among the fetched formats,
  // DRC copy included, not the retained plain copy's
  // position.
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('es'), url: 'https://x.example.com/es-drc?xtags=drc=1' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('fr'), url: 'https://x.example.com/fr140' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('es'), url: 'https://x.example.com/es140' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('fr'), url: 'https://x.example.com/fr128' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('es'), url: 'https://x.example.com/es128' }),
  ] })]);
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.example.com/es140', 'https://x.example.com/es128',
      'https://x.example.com/fr140', 'https://x.example.com/fr128']);
});

test('a non-default track group is ranked by its best entry, not its first', () => {
  // The es group's first entry is below the fr group; its
  // later entry is above it, so es leads as a group.
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 250, bitrate: 100_000, audioTrack: track('es'), url: 'https://x.example.com/es100' }),
    audioFmt({ itag: 251, bitrate: 120_000, audioTrack: track('fr'), url: 'https://x.example.com/fr120' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('es'), url: 'https://x.example.com/es140' }),
  ] })]);
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.example.com/es140', 'https://x.example.com/es100', 'https://x.example.com/fr120']);
});

test('a track whose best bitrate is negative ties a null-bitrate track', () => {
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: -100, audioTrack: track('es'), url: 'https://x.example.com/es' }),
    audioFmt({ itag: 251, bitrate: null, audioTrack: track('fr'), url: 'https://x.example.com/fr' }),
  ] })]);
  // The ordering key reads a stated negative as no bitrate
  // at all, tying the null beside it, so the groups keep
  // first-seen order; the returned bitrate stays stated.
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.example.com/es', 'https://x.example.com/fr']);
  assert.equal(p.streams.audio[0].bitrate, -100);
});

test('the default track sorts ahead of untracked surround, then non-default tracks', () => {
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
    ['https://x.example.com/en251', 'https://x.example.com/en140', 'https://x.example.com/surround258', 'https://x.example.com/hi251']);
});

test('a non-default track with a missing id keeps its own identity, behind default and untracked', () => {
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
  // Default track first, then untracked, then the non-default
  // tracks grouped by their best bitrate — the id-less track's
  // higher bitrate does not pull it ahead of either.
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/en251', 'https://x.example.com/untracked251', 'https://x.example.com/idless251', 'https://x.example.com/null251']
  );
  assert.deepEqual(p.streams.audio[2].track, { id: null, label: 'Hindi', isDefault: false });
  assert.equal(p.streams.audio[3].track.id, 'null');

  // A default track whose id is missing leads by its flag.
  const p2 = buildPayload('ABCDEFGHIJK', [wrap({
    adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 110_000, audioTrack: { displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.example.com/hi251' }),
      audioFmt({ itag: 140, bitrate: 100_000, audioTrack: { displayName: 'English', audioIsDefault: true }, url: 'https://x.example.com/en251' }),
    ],
  })]);
  assert.deepEqual(p2.streams.audio.map((a) => a.url), ['https://x.example.com/en251', 'https://x.example.com/hi251']);
});

test('expiresInSeconds is the minimum across sources', () => {
  const src = (expiresInSeconds) => wrap({ expiresInSeconds, adaptiveFormats: [fmt({ itag: 137 })] });
  assert.equal(buildPayload('ABCDEFGHIJK', [src('10000'), src('100')]).expiresInSeconds, 100);
  assert.equal(buildPayload('ABCDEFGHIJK', [src('100'), src('10000')]).expiresInSeconds, 100);
});

test('top-level payload has exactly the five keys, in order', () => {
  const p = buildPayload('ABCDEFGHIJK', [sourceData]);
  assert.deepEqual(Object.keys(p), ['id', 'title', 'duration', 'expiresInSeconds', 'streams']);
  assert.deepEqual(Object.keys(p.streams), ['video', 'audio']);
});

test('only https format URLs are usable; a long URL passes through', () => {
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
  assert.deepEqual(p.streams.video.map((v) => v.itag).sort((a, b) => a - b), [134, 135, 136]);
  assert.deepEqual(p.streams.audio.map((a) => a.itag), [250]);
});

test('titles are as stated, empty and whitespace-only included; a long title passes through', () => {
  const src = (title, expiresInSeconds) => ({
    videoDetails: { title, lengthSeconds: '60' },
    streamingData: { expiresInSeconds, adaptiveFormats: [fmt({ itag: 137 })] },
  });
  assert.equal(buildPayload('ABCDEFGHIJK', [src('   \n\t ', 100), src('Real', 100)]).title, '   \n\t ');
  // Empty states no title for fallback; alone it is returned
  // as stated, and whitespace-only still settles it.
  assert.equal(buildPayload('ABCDEFGHIJK', [src('', 100), src('Real', 100)]).title, 'Real');
  assert.equal(buildPayload('ABCDEFGHIJK', [src('', 100)]).title, '');
  assert.equal(buildPayload('ABCDEFGHIJK', [src(null, 100), src('', 100)]).title, '');
  assert.equal(buildPayload('ABCDEFGHIJK', [src('  ', 100)]).title, '  ');
  const long = 'x'.repeat(5_000);
  assert.equal(buildPayload('ABCDEFGHIJK', [src(long, 100), src('Real', 100)]).title, long);
});

test('audio tracks group by id alone; a numeric id is missing; id-less identity carries the label', () => {
  // Same id, label spelled differently per entry: one group, so
  // both Hindi entries stay ahead of the French group.
  const grouped = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { id: 'hi.3', displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.example.com/hi251' }),
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: fr, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'hi.3', displayName: 'Hindi (India)', audioIsDefault: false }, url: 'https://x.example.com/hi140' }),
    audioFmt({ itag: 140, bitrate: 70_000, audioTrack: fr, url: 'https://x.example.com/fr140' }),
  ] })]);
  assert.deepEqual(
    grouped.streams.audio.map((a) => a.url),
    ['https://x.example.com/hi251', 'https://x.example.com/hi140', 'https://x.example.com/fr251', 'https://x.example.com/fr140']
  );

  // A numeric id is a wrong type, so those tracks are id-less
  // and keep their identity by label; the string "7" is its own
  // id and dedupes against neither.
  const numeric = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { id: 7, displayName: 'Seven', audioIsDefault: false }, url: 'https://x.example.com/n7' }),
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: { id: 8, displayName: 'Eight', audioIsDefault: false }, url: 'https://x.example.com/n8' }),
    audioFmt({ itag: 251, bitrate: 80_000, audioTrack: { id: '7', displayName: 'String seven', audioIsDefault: false }, url: 'https://x.example.com/s7' }),
  ] })]);
  assert.deepEqual(numeric.streams.audio.map((a) => a.url),
    ['https://x.example.com/n7', 'https://x.example.com/n8', 'https://x.example.com/s7']);
  assert.deepEqual(numeric.streams.audio.map((a) => a.track.id), [null, null, '7']);

  // Id-less tracks are distinguished by label in identity too:
  // the same itag under two labels both survive, while a
  // repeat of one label dedupes.
  const idless = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.example.com/hi251' }),
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: { displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 251, bitrate: 80_000, audioTrack: { displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.example.com/hi251-dup' }),
  ] })]);
  assert.deepEqual(idless.streams.audio.map((a) => a.url),
    ['https://x.example.com/hi251', 'https://x.example.com/fr251']);

  // The id and label namespaces cannot forge each other or
  // the fixed untracked/tracked groups: the same text in
  // each is a different identity (same itag, all kept) and
  // a different ordering group.
  const forged = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { id: 'Hindi', displayName: 'By id', audioIsDefault: false }, url: 'https://x.example.com/id-hindi' }),
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: { displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.example.com/label-hindi' }),
    audioFmt({ itag: 251, bitrate: 80_000, url: 'https://x.example.com/untracked' }),
    audioFmt({ itag: 251, bitrate: 70_000, audioTrack: { id: 'untracked', displayName: 'By id', audioIsDefault: false }, url: 'https://x.example.com/id-untracked' }),
    audioFmt({ itag: 251, bitrate: 60_000, audioTrack: { displayName: 'untracked', audioIsDefault: false }, url: 'https://x.example.com/label-untracked' }),
  ] })]);
  assert.deepEqual(forged.streams.audio.map((a) => a.url), [
    'https://x.example.com/untracked', // untracked rank first
    'https://x.example.com/id-hindi',
    'https://x.example.com/label-hindi',
    'https://x.example.com/id-untracked',
    'https://x.example.com/label-untracked',
  ]);

  // Nor can an id or label spelled "tracked" join the
  // ordering group of tracks with neither id nor label:
  // each group sorts by its own best bitrate, so the
  // French group (96k) stays between them instead of the
  // merged "tracked" group carrying its 94k and 90k
  // entries ahead of it.
  const forgedTracked = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { id: 'tracked', displayName: 'By id', audioIsDefault: false }, url: 'https://x.example.com/id-tracked' }),
    audioFmt({ itag: 251, bitrate: 96_000, audioTrack: fr, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 94_000, audioTrack: { displayName: 'tracked', audioIsDefault: false }, url: 'https://x.example.com/label-tracked' }),
    audioFmt({ itag: 140, bitrate: 90_000, audioTrack: { audioIsDefault: false }, url: 'https://x.example.com/neither' }),
  ] })]);
  assert.deepEqual(forgedTracked.streams.audio.map((a) => a.url), [
    'https://x.example.com/id-tracked',
    'https://x.example.com/fr251',
    'https://x.example.com/label-tracked',
    'https://x.example.com/neither',
  ]);
});

test('usable formats: URL must parse with a hostname and the default port, no credentials, and no raw characters that change the destination', () => {
  const bad = [
    'https://user:pass@example.com/v', // credentials
    'https://@example.com/v', // empty userinfo
    'https:///v', // empty authority
    'https://exa\tmple.com/v', // control character the parser would strip
    'https://example.com:2379/v', // only the default https port is a stream endpoint
    'https://exa mple.com/v', // whitespace in the authority
    'https://example.com:99999/v', // authority parses as text, the URL itself does not
    'https://%E0%A4%A.example.com/v', // authority does not percent-decode; the URL itself does not parse
    // Backslash then @ before any /, ? or #: RFC 3986
    // clients read the text after the @ as the host.
    'https://example.com\\@127.0.0.1/v',
    'https://example.com:443\\foo@127.0.0.1:8443/v',
    'https://example.com\\ @127.0.0.1/v',
    'https://example.com/v\r\nInjected: y', // raw CR/LF past the authority
  ];
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        ...bad.map((url, i) => fmt({ itag: 100 + i, url })),
        fmt({ itag: 137, url: 'https://example.com/ok?x=1' }),
        // Space and backslash past the authority do not change
        // the destination.
        fmt({ itag: 135, url: 'https://example.com/v with space' }),
        fmt({ itag: 134, url: 'https://example.com\\v' }),
        // The @ is past the first /, so no reading takes the
        // text after it as the host.
        fmt({ itag: 132, url: 'https://example.com\\foo/bar@127.0.0.1' }),
        // A tab past the authority does not change the
        // destination either.
        fmt({ itag: 133, url: 'https://example.com/v\twith-tab' }),
        // An explicit default port is the same endpoint.
        fmt({ itag: 136, url: 'https://sub.domain.example.com:443/v' }),
      ],
    }),
  ]);
  assert.deepEqual(p.streams.video.map((v) => v.itag).sort((a, b) => a - b), [132, 133, 134, 135, 136, 137]);
});

test('usable formats: MIME subtype must be non-empty; long MIME parts pass through', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        fmt({ itag: 137, mimeType: 'video/' }),
        fmt({ itag: 136, mimeType: 'video/; codecs="avc1"' }),
        fmt({ itag: 135, mimeType: `video/${'x'.repeat(65)}` }),
        fmt({ itag: 134, mimeType: `video/mp4; codecs="${'x'.repeat(257)}"` }),
        fmt({ itag: 132, mimeType: 'video/mp4' }), // no codecs: usable, codecs null
        fmt({ itag: 131, mimeType: 'video/*' }), // wildcard is not a subtype
        fmt({ itag: 130, mimeType: 'video/mp4/extra' }), // trailing text is not read
        fmt({ itag: 129, mimeType: 'video/mp4 ' }),
        fmt({ itag: 128, mimeType: 'video/mp4 codecs=vp9' }), // no parameter separator: no codecs stated
        fmt({ itag: 127, mimeType: 'video/mp4 garbage' }),
        fmt({ itag: 126, mimeType: 'video/mp4; codecs=;' }), // unreadable codecs: null, format kept
        fmt({ itag: 125, mimeType: 'video/mp4; codecs=vp9,opus' }), // a bare comma value is unreadable, not truncated
        audioFmt({ itag: 251, mimeType: 'audio/' }),
        audioFmt({ itag: 250, mimeType: 'audio/webm; codecs="opus"' }),
      ],
    }),
  ]);
  assert.deepEqual(
    p.streams.video.map((v) => v.itag).sort((a, b) => a - b),
    [125, 126, 127, 128, 129, 130, 132, 134, 135]
  );
  for (const itag of [125, 126, 128, 132]) {
    assert.equal(p.streams.video.find((v) => v.itag === itag).codecs, null, String(itag));
  }
  assert.equal(p.streams.video.find((v) => v.itag === 134).codecs.length, 257);
  assert.deepEqual(p.streams.audio.map((a) => a.itag), [250]);
});

test('negative numeric fields are as stated; zero stays zero', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      videoDetails: { title: 'T', lengthSeconds: '-5' },
      adaptiveFormats: [
        fmt({ itag: -137, width: -1920, height: -1080, fps: -30, bitrate: -1, contentLength: '-100' }),
        audioFmt({ itag: 251, bitrate: -140000, audioSampleRate: '-48000', contentLength: '0' }),
        audioFmt({ itag: 250, bitrate: null }),
      ],
    }),
    wrap({ adaptiveFormats: [
      fmt({ itag: 248 }),
      fmt({ itag: 249, height: null, fps: -30, bitrate: -1 }),
    ] }),
  ]);
  assert.equal(p.duration, -5); // stated value wins; no fallback past it
  const v = p.streams.video.find((x) => x.itag === -137);
  assert.deepEqual([v.width, v.height, v.fps, v.bitrate, v.size], [-1920, -1080, -30, -1, -100]);
  const a = p.streams.audio.find((x) => x.itag === 251);
  assert.equal(a.sampleRate, -48000);
  assert.equal(a.size, 0);
  // Height ordering reads a stated negative as no height
  // at all, tying the missing height beside it (fps and
  // bitrate tie here too, so input order stands); the
  // returned fields above stay as stated.
  assert.deepEqual(p.streams.video.map((v) => v.itag), [248, -137, 249]);
  // The audio bitrate ordering key ties the same way.
  assert.deepEqual(p.streams.audio.map((x) => x.itag), [251, 250]);
});

test('long quality and track fields pass through as stated', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        fmt({ itag: 137, qualityLabel: 'x'.repeat(500) }),
        audioFmt({
          itag: 251,
          audioTrack: { id: 'i'.repeat(500), displayName: 'L'.repeat(500), audioIsDefault: true },
        }),
      ],
    }),
  ]);
  assert.equal(p.streams.video[0].quality.length, 500);
  assert.equal(p.streams.audio[0].track.id.length, 500);
  assert.equal(p.streams.audio[0].track.label.length, 500);
});

test('default-flag mismatch: only the flagged entry itself leads', () => {
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    // Same id 'en.4', flags disagree: the 251 entry is not flagged
    // default, the 140 entry is. Only the 140 leads; the 251
    // stays with the non-default tracks, grouped by track best.
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en251' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: fr, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true }, url: 'https://x.example.com/en140' }),
  ] })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/en140', 'https://x.example.com/en251', 'https://x.example.com/fr251']
  );
  // A non-boolean flag is not the default flag, in ranking just
  // as in the output: the string 'false' neither leads nor
  // reports isDefault.
  const q = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: 'false' }, url: 'https://x.example.com/en251' }),
    audioFmt({ itag: 251, bitrate: 160_000, audioTrack: fr, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en140' }),
  ] })]);
  assert.deepEqual(
    q.streams.audio.map((a) => a.url),
    ['https://x.example.com/fr251', 'https://x.example.com/en251', 'https://x.example.com/en140']
  );
  assert.equal(q.streams.audio[1].track.isDefault, null);
});

test('a dropped duplicate copy does not flag its track as the default track', () => {
  // Only the dropped duplicate was flagged default; that flag
  // does not propagate, so the French track (higher best
  // bitrate) groups ahead of the English entries.
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en251' }),
    audioFmt({ itag: 251, bitrate: 160_000, audioTrack: fr, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true }, url: 'https://x.example.com/en251-dup' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en140' }),
  ] })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/fr251', 'https://x.example.com/en251', 'https://x.example.com/en140']
  );
  // Same through the DRC displacement: the dropped DRC copy is
  // the one flagged default, the plain winner is not.
  const q = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true }, url: 'https://x.example.com/en251?xtags=drc=1' }),
    audioFmt({ itag: 251, bitrate: 160_000, audioTrack: fr, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en251-plain' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en140' }),
  ] })]);
  assert.deepEqual(
    q.streams.audio.map((a) => a.url),
    ['https://x.example.com/fr251', 'https://x.example.com/en251-plain', 'https://x.example.com/en140']
  );
});

test('DRC judgment ignores the fragment and reads the percent-encoded spelling upstream states', () => {
  // Each pair is the higher-bitrate candidate and the plain
  // candidate that must win: the first is DRC, the second is
  // not, so only the second URL remains.
  for (const [drc, plain] of [
    // xtags in the fragment flags nothing; a fragment after a
    // real xtags value is not part of the value either.
    ['drc?xtags=drc=1#frag', 'plain#?xtags=drc=1'],
    // Only a query parameter counts: an xtags spelled in the
    // path (after an "&" with no "?" before it) or inside
    // another parameter's value is not a parameter. A drc=1
    // tail inside another parameter's value, at the offset an
    // xtags value would start, is still that parameter's value.
    ['drc?xtags=drc=1', 'plain&xtags=drc=1'],
    ['drc?xtags=drc=1', 'plain?a=?xtags=drc=1'],
    ['drc?xtags=drc=1', 'plain?a=b?xtags=drc=1'],
    ['drc?xtags=drc=1', 'plain?foo=xxdrc=1'],
    // Other segments around a plainly spelled drc=1 segment
    // do not hide it.
    ['drc?xtags=acont=original:drc=1', 'plain'],
    // The percent-encoded spelling read after one decode
    // counts, in either hex case.
    ['drc?xtags=drc%3D1', 'plain'],
    ['drc?xtags=drc%3d1', 'plain'],
    ['drc?xtags=acont%3Doriginal%3Adrc%3D1', 'plain'],
    // drc=10 and drc=0 are not the flag. The value is decoded
    // once as a whole, so a double-encoded flag and a value
    // with an undecodable remainder are not DRC either,
    // however the readable part is spelled.
    ['drc?xtags=drc=1', 'plain?xtags=drc=10'],
    ['drc?xtags=drc=1', 'plain?xtags=drc=0'],
    ['drc?xtags=drc=1', 'plain?xtags=drc%3'],
    ['drc?xtags=drc=1', 'plain?xtags=drc%253D1'],
    ['drc?xtags=drc=1', 'plain?xtags=acont=original:drc=1:%E0%A4%A'],
    ['drc?xtags=drc=1', 'plain?xtags=acont%3Doriginal%3Adrc%3D1:%E0%A4%A'],
    // The parameter name must match exactly: axtags is another
    // parameter. An undecodable first xtags value does not stop
    // a later xtags parameter from flagging DRC.
    ['drc?xtags=drc=1', 'plain?axtags=x:drc=1'],
    ['drc?xtags=%zz&xtags=drc=1', 'plain'],
  ]) {
    const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 141_000, url: `https://x.example.com/${drc}` }),
      audioFmt({ itag: 251, bitrate: 140_000, url: `https://x.example.com/${plain}` }),
    ] })]);
    assert.deepEqual(
      p.streams.audio.map((a) => a.url),
      [`https://x.example.com/${plain}`],
      `${drc} vs ${plain}`
    );
  }
});

test('integer strings coerce where they arrive; other spellings are null', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      videoDetails: { title: 'T', lengthSeconds: '6'.repeat(5_000) },
      adaptiveFormats: [
        fmt({ itag: 137, contentLength: '01920' }),
        audioFmt({ itag: 251, audioSampleRate: '+48000' }),
      ],
    }),
    wrap({ adaptiveFormats: [fmt({ itag: 135 })] }),
  ]);
  assert.equal(p.duration, 60); // the overflowing duration stated nothing usable
  assert.equal(p.streams.video.find((v) => v.itag === 137).size, 1920);
  // A sign is not integer-string spelling as it arrives.
  assert.equal(p.streams.audio[0].sampleRate, null);
  const spellings = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    fmt({ itag: '0x89', bitrate: '' }),
    fmt({ itag: 135, bitrate: '   ' }),
    fmt({ itag: 134, bitrate: 'Infinity' }),
    fmt({ itag: '0b10000111', bitrate: '0o17' }),
  ] })]);
  // Hex and binary itags state no itag, so those formats are
  // kept without identity; empty, whitespace-only and
  // non-finite spellings state no number either.
  assert.deepEqual(spellings.streams.video.map((v) => v.itag), [null, 135, 134, null]);
  assert.ok(spellings.streams.video.every((v) => v.bitrate === null));
});

test('stream URLs to non-public destinations are not usable formats', () => {
  const hosts = [
    // IP-literal hosts are refused outright, public or not.
    '127.0.0.1', '8.8.8.8', '[::1]',
    'localhost', 'a.localhost', 'metadata.google.internal', 'printer.local',
    // A trailing dot names the same host and must not walk past
    // the suffix rules.
    'localhost.', 'printer.local.',
    // Local-network, internal-namespace and overlay suffixes.
    'router.lan', 'nas.home', 'a.localdomain', 'a.arpa', 'a.corp', 'a.intranet',
    'db.private', 'abcdef.onion', 'abcdef.i2p',
    // Reserved special-use suffixes and their bare forms.
    'host.test', 'host.example', 'a.invalid', 'a.alt', 'test', 'example',
  ];
  for (const host of hosts) {
    assert.equal(usable(`https://${host}/v`), 0, `${host} must be rejected`);
  }
  // Public DNS hosts, googlevideo included, are unaffected,
  // including a.notlocalhost and a.fooi2p (no dot before
  // the suffix).
  assert.equal(usable('https://foo_bar.example.com/v'), 0, 'underscore host must be rejected');
  for (const host of ['rr1---sn.example.googlevideo.com', 'example.com.', 'a.notlocalhost', 'a.fooi2p']) {
    assert.equal(usable(`https://${host}/v`), 1, `${host} must stay usable`);
  }
  // A numeric or hex final label is read as an IPv4 number
  // by the URL parser -- 1.2.3 rewrites to 1.2.0.3, a.123
  // does not parse -- so those spellings name no plain DNS
  // host and are refused, while a final label mixing
  // digits with a letter or hyphen stays a DNS name.
  for (const host of ['1.2.3', '123.456', 'a.123', 'a.0x10', 'a.0x']) {
    assert.equal(usable(`https://${host}/v`), 0, `${host} must be rejected`);
  }
  for (const host of ['a.x123', 'a.1-2']) {
    assert.equal(usable(`https://${host}/v`), 1, `${host} must stay usable`);
  }
});

test('stream URLs whose host reads differently by client are not usable formats', () => {
  // IDNA deviation characters in the authority: UTS #46
  // here, IDNA2003 in other readers (ß mapped to "ss",
  // final sigma to sigma), which then connect to a
  // different registrable domain. The punycode spelling of
  // the same name stays usable, and so does a non-ASCII
  // name both readings agree on.
  for (const host of ['faß.de', 'FAẞ.de', 'sub.faß.example.com', 'ςς.gr', 'fa%C3%9F.de',
    // A ZWNJ in a context IDNA accepts: the URL parser
    // punycodes it through, so only the deviation check
    // refuses a name other readers may read without it.
    'می\u200cخواهم.example.com']) {
    assert.equal(usable(`https://${host}/v`), 0, `${host} must be rejected`);
  }
  assert.equal(usable('https://münchen.de/v'), 1, 'münchen.de reads the same under both');
  // A ß past the authority changes no destination.
  assert.equal(usable('https://example.com/faß'), 1, 'ß in the path stays usable');
  assert.equal(usable('https://xn--mnchen-3ya.de/v'), 1, 'punycode spelling stays usable');

  // Host spelling over 167 bytes: ffmpeg truncates a proxy
  // CONNECT authority at 171 bytes, so the port or the host
  // tail is cut and the name can be made to end at a
  // non-public suffix it only contains.
  const hostOfLength = (n) => {
    // Labels of at most 63, ending in .example.com (12 chars).
    const head = n - '.example.com'.length;
    const labels = [];
    let left = head;
    while (left > 64) {
      labels.push('a'.repeat(63));
      left -= 64;
    }
    labels.push('a'.repeat(left));
    return `${labels.join('.')}.example.com`;
  };
  assert.equal(hostOfLength(167).length, 167);
  assert.equal(hostOfLength(168).length, 168);
  assert.equal(usable(`https://${hostOfLength(167)}/v`), 1, '167-byte host stays usable');
  assert.equal(usable(`https://${hostOfLength(167)}:443/v`), 1, 'explicit :443 adds no spelling length');
  assert.equal(usable(`https://${hostOfLength(168)}/v`), 0, '168-byte host is rejected');
  const crafted = `${'a'.repeat(161)}.localhost.example.com`;
  assert.equal(usable(`https://${crafted}/v`), 0, 'truncation to .localhost is rejected');
  // The spelling is judged, percent escapes included: this
  // parses to a short host but is spelled over the limit.
  assert.equal(usable(`https://${'%61'.repeat(56)}.example.com/v`), 0, 'long percent spelling is rejected');
  assert.equal(usable(`https://${'%61'.repeat(51)}.example.com/v`), 1, 'short percent spelling stays usable');
});

test('expiresInSeconds with a large stated lifetime is valid; missing or overflowing is NaN', () => {
  const src = (expiresInSeconds) => ({
    streamingData: { expiresInSeconds, adaptiveFormats: [fmt({ itag: 137 })] },
  });
  assert.ok(Number.isNaN(expiresInSecondsOf(src(999_999))), 'numeric form is not read');
  assert.equal(expiresInSecondsOf(src('999999')), 999_999);
  for (const bad of ['0x10', ' 3600 ', '1e999', Infinity, 'Infinity', '', '   ', undefined, null]) {
    assert.ok(Number.isNaN(expiresInSecondsOf(src(bad))), String(bad));
  }
  assert.ok(Number.isNaN(expiresInSecondsOf({})), 'no statement at all');
  // The numeric form is invalid whatever its value, while a
  // stated non-positive integer-string is returned as-is, so
  // service.js can drop that source as expired.
  assert.ok(Number.isNaN(expiresInSecondsOf(src(0.5))), 'numeric form is not read');
  assert.equal(expiresInSecondsOf(src('-5')), -5);
});

test('streamGroups judges completeness by the usable formats among unusable ones', () => {
  // Unusable entries neither fill a group nor stop the
  // judgment: a source carrying usable video and audio
  // among unusable entries is whole, and a group stated
  // only by an unusable entry is missing.
  const unusableVideo = fmt({ itag: 1, url: 'http://example.com/v' });
  const unusableAudio = audioFmt({ itag: 2, mimeType: 'audio/*' });
  const whole = wrap({
    adaptiveFormats: [
      unusableVideo,
      fmt({ itag: 137 }),
      unusableAudio,
      audioFmt({ itag: 251 }),
      null,
    ],
  });
  assert.deepEqual(streamGroups(whole), { video: true, audio: true });
  assert.deepEqual(
    streamGroups(wrap({ adaptiveFormats: [unusableVideo, audioFmt({ itag: 251 })] })),
    { video: false, audio: true }
  );
  assert.deepEqual(
    streamGroups(wrap({ adaptiveFormats: [fmt({ itag: 137 }), unusableAudio] })),
    { video: true, audio: false }
  );
});

test('cacheablePlayerResponse keeps only the fields shaping reads', () => {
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
      expiresInSeconds: '3600',
      adaptiveFormats: [
        {
          ...fmt({ itag: 137, fps: { stated: 30 } }),
          // Fields shaping reads only on audio are not
          // retained on a video format.
          audioSampleRate: '48000',
          audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true },
          signatureCipher: 'z'.repeat(50_000),
          indexRange: { start: '0', end: '10' },
        },
        { itag: 999, mimeType: 'video/mp4', url: `https://x.example.com/${'a'.repeat(9_000)}` },
        // A video format with every scalar field shaping
        // reads, fps included, so the round-trip below fails
        // if the cacheable field list drops one.
        fmt({ itag: 138, url: 'https://x.example.com/v2' }),
        // Every field shaping reads from an audio format and
        // its track, so the round-trip below fails if the
        // cacheable field list drops one shaping still reads.
        // Fields shaping reads only on video are not retained.
        audioFmt({
          itag: 251,
          qualityLabel: 'medium',
          width: 1920,
          audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true },
        }),
        'not-a-format',
        // Unusable formats (bad URL, bad MIME, non-record) are
        // dropped from the copy, not retained.
        { itag: 1, mimeType: 'video/mp4', url: 'http://x.example.com/v' },
        { itag: 2, mimeType: 'video/*', url: 'https://x.example.com/v' },
        null,
      ],
      formats: [{ itag: 18, url: 'https://x.example.com/muxed' }],
    },
    captions: { captionTracks: [{ baseUrl: 'https://x.example.com/c' }] },
  };
  const cacheable = cacheablePlayerResponse(data);
  assert.deepEqual(Object.keys(cacheable).sort(), ['streamingData', 'videoDetails']);
  assert.deepEqual(Object.keys(cacheable.videoDetails).sort(), ['lengthSeconds', 'title']);
  assert.equal(cacheable.streamingData.adaptiveFormats.length, 4, 'only usable formats are retained');
  // Exact retained sets: cross-group fields, the cipher,
  // the index range, and a nested object in a scalar slot
  // (fps) are all dropped; a scalar fps is retained.
  assert.deepEqual(Object.keys(cacheable.streamingData.adaptiveFormats[0]).sort(),
    ['bitrate', 'contentLength', 'height', 'itag', 'mimeType', 'qualityLabel', 'url', 'width']);
  assert.deepEqual(Object.keys(cacheable.streamingData.adaptiveFormats[2]).sort(),
    ['bitrate', 'contentLength', 'fps', 'height', 'itag', 'mimeType', 'qualityLabel', 'url', 'width']);
  assert.deepEqual(Object.keys(cacheable.streamingData.adaptiveFormats[3]).sort(),
    ['audioSampleRate', 'audioTrack', 'bitrate', 'itag', 'mimeType', 'url']);
  assert.ok(cacheable.streamingData.adaptiveFormats[1].url.length > 9_000, 'a long URL is kept as stated');
  // Shaping the cacheable copy gives the same payload as the original.
  assert.deepEqual(
    buildPayload('ABCDEFGHIJK', [cacheable]),
    buildPayload('ABCDEFGHIJK', [data])
  );
  // A minimal format's copy carries exactly the fields it
  // stated: absent fields stay absent, not null-filled.
  const minimal = cacheablePlayerResponse(wrap({
    adaptiveFormats: [{ url: 'https://x.example.com/v', mimeType: 'video/mp4; codecs="avc1.64002a"' }],
  }));
  assert.deepEqual(Object.keys(minimal.streamingData.adaptiveFormats[0]).sort(), ['mimeType', 'url']);
});

test('cacheablePlayerResponse of an OK answer with no videoDetails', () => {
  // No details stated is an empty details record in the
  // copy, not a failure: the usable formats and the stated
  // lifetime are retained, and shaping the copy states no
  // title or duration.
  const cacheable = cacheablePlayerResponse({
    playabilityStatus: { status: 'OK' },
    streamingData: {
      expiresInSeconds: '3600',
      adaptiveFormats: [fmt({ itag: 137 }), audioFmt({ itag: 251 })],
    },
  });
  assert.deepEqual(cacheable.videoDetails, {});
  assert.equal(cacheable.streamingData.expiresInSeconds, '3600');
  assert.equal(cacheable.streamingData.adaptiveFormats.length, 2);
  const payload = buildPayload('ABCDEFGHIJK', [cacheable]);
  assert.equal(payload.title, null);
  assert.equal(payload.duration, null);
  assert.equal(payload.streams.video.length, 1);
  assert.equal(payload.streams.audio.length, 1);
});

test('display labels are as stated, whitespace-only included', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        fmt({ itag: 137, qualityLabel: '   ' }),
        fmt({ itag: 136, qualityLabel: ' 720p ' }),
        audioFmt({
          itag: 251,
          mimeType: 'audio/webm; codecs="  "',
          audioTrack: { id: '  ', displayName: ' \t ', audioIsDefault: true },
        }),
      ],
    }),
  ]);
  assert.deepEqual(
    [p.streams.video.find((v) => v.itag === 137).quality,
      p.streams.video.find((v) => v.itag === 136).quality,
      p.streams.audio[0].codecs, p.streams.audio[0].track.label,
      p.streams.audio[0].track.id],
    ['   ', ' 720p ', '  ', ' \t ', '  ']);
  // Id-less entries with a whitespace-only label group
  // together, apart from a missing label. Grouped apart,
  // the whitespace group (best 100k) sorts whole ahead of the
  // missing-label entry (90k); merged, bitrate alone would
  // order 251, 140, 139.
  const grouped = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { displayName: '   ' } }),
        audioFmt({ itag: 140, bitrate: 90_000, audioTrack: {} }),
        audioFmt({ itag: 139, bitrate: 80_000, audioTrack: { displayName: '   ' } }),
      ],
    }),
  ]);
  assert.deepEqual(grouped.streams.audio.map((a) => a.itag), [251, 139, 140]);
  assert.deepEqual(grouped.streams.audio.map((a) => a.track.label), ['   ', '   ', null]);
});

test('empty strings are as stated in every string field, without identity', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        fmt({ itag: 137, qualityLabel: '' }),
        audioFmt({
          itag: 251, bitrate: 100_000,
          audioTrack: { id: '', displayName: '', audioIsDefault: false },
          url: 'https://x.example.com/empty-id',
        }),
        audioFmt({
          itag: 251, bitrate: 90_000,
          audioTrack: { displayName: '', audioIsDefault: false },
          url: 'https://x.example.com/no-id-empty-label',
        }),
        audioFmt({
          itag: 251, bitrate: 80_000,
          audioTrack: { audioIsDefault: false },
          url: 'https://x.example.com/no-id-no-label',
        }),
      ],
    }),
  ]);
  assert.equal(p.streams.video[0].quality, '');
  // Empty id and empty label claim no identity, so all three
  // copies of itag 251 survive, returned as stated.
  assert.deepEqual(p.streams.audio.map((a) => a.url), [
    'https://x.example.com/empty-id',
    'https://x.example.com/no-id-empty-label',
    'https://x.example.com/no-id-no-label',
  ]);
  assert.deepEqual(p.streams.audio.map((a) => a.track.id), ['', null, null]);
  assert.deepEqual(p.streams.audio.map((a) => a.track.label), ['', '', null]);
});

test('a track with neither id nor label has no identity but shares one ordering group', () => {
  const noIdentity = { audioIsDefault: false };
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: noIdentity, url: 'https://x.example.com/no-id-drc?xtags=drc=1' }),
    audioFmt({ itag: 140, bitrate: 85_000, audioTrack: fr, url: 'https://x.example.com/fr140' }),
    audioFmt({ itag: 251, bitrate: 80_000, audioTrack: noIdentity, url: 'https://x.example.com/no-id-plain' }),
    audioFmt({ itag: 249, bitrate: 70_000, audioTrack: noIdentity, url: 'https://x.example.com/no-id-249' }),
  ] })]);
  // No identity: the DRC copy is not replaced by the plain copy
  // of the same itag, and neither copy is deduplicated away.
  // Ordering still groups every such entry together (best
  // bitrate 90k), ahead of the French track (85k), so the 70k
  // entry precedes it despite its lower bitrate.
  assert.deepEqual(p.streams.audio.map((a) => a.url), [
    'https://x.example.com/no-id-drc?xtags=drc=1',
    'https://x.example.com/no-id-plain',
    'https://x.example.com/no-id-249',
    'https://x.example.com/fr140',
  ]);
});

test('fractional values are as stated in every numeric field, never rounded', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      videoDetails: { title: 'T', lengthSeconds: '60.5' },
      adaptiveFormats: [
        fmt({
          itag: 137.5,
          width: 1920.5,
          height: '1080.0', // a decimal spelling is not an integer string
          fps: 29.97,
          bitrate: 4_000_000.5,
          contentLength: '1000.5',
        }),
        audioFmt({ itag: 251, audioSampleRate: '48000.5', bitrate: 140_000.5 }),
      ],
    }),
  ]);
  const [video] = p.streams.video;
  assert.deepEqual(
    [video.itag, video.width, video.height],
    [137.5, 1920.5, null]
  );
  // A fractional spelling is not an integer string and
  // states nothing in any numeric field.
  assert.equal(p.streams.audio[0].sampleRate, null);
  assert.equal(video.fps, 29.97);
  assert.equal(p.duration, null);
  assert.equal(video.bitrate, 4_000_000.5);
  assert.equal(video.size, null);
  assert.equal(p.streams.audio[0].bitrate, 140_000.5);
  assert.equal(p.expiresInSeconds, 3600);
  // A decimal spelling is not an integer string in any field.
  const whole = buildPayload('ABCDEFGHIJK', [
    wrap({
      videoDetails: { title: 'T', lengthSeconds: '60.0' },
      adaptiveFormats: [fmt({ itag: '137.0' })],
    }),
  ]);
  assert.equal(whole.duration, null);
  assert.equal(whole.streams.video[0].itag, null);
});

test('an array-form audioTrack is no track: untracked, and not retained', () => {
  // A record is a non-array object (streams.js): an
  // audioTrack stated as an array claims no track identity,
  // orders with the untracked entries, and the cacheable
  // copy retains no track for it, so shaping the copy
  // states the same payload.
  const data = wrap({
    adaptiveFormats: [
      fmt({ itag: 137 }),
      audioFmt({
        itag: 251, bitrate: 140_000, audioTrack: [],
        url: 'https://x.example.com/array-track',
      }),
      audioFmt({
        itag: 140, bitrate: 128_000,
        audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false },
        url: 'https://x.example.com/en',
      }),
    ],
  });
  const payload = buildPayload('ABCDEFGHIJK', [data]);
  assert.deepEqual(payload.streams.audio.map((a) => a.track), [
    null,
    { id: 'en.4', label: 'English', isDefault: false },
  ], 'the array-form track is untracked and orders ahead of tracked entries');
  const cacheable = cacheablePlayerResponse(data);
  const retained = cacheable.streamingData.adaptiveFormats
    .find((f) => f.url === 'https://x.example.com/array-track');
  assert.equal('audioTrack' in retained, false, 'no track is retained');
  assert.deepEqual(buildPayload('ABCDEFGHIJK', [cacheable]), payload);
});
