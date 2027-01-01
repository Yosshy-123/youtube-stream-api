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
  url: 'https://rr.googlevideo.com/v',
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
  url: 'https://rr.googlevideo.com/a',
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
        url: 'https://rr.googlevideo.com/overflow-1' }),
      fmt({ itag: overflow, height: overflow, bitrate: overflow,
        url: 'https://rr.googlevideo.com/overflow-2' }),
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
      fmt({ itag: 137, url: 'https://rr.googlevideo.com/vos-137' }),
      audioFmt({ itag: 251, bitrate: 140_000, url: 'https://rr.googlevideo.com/vos-251' }),
    ],
  });
  const androidVr = wrap({
    adaptiveFormats: [
      fmt({ itag: 137, url: 'https://rr.googlevideo.com/androidVr-137' }),
      audioFmt({ itag: 251, bitrate: 140_000, url: 'https://rr.googlevideo.com/androidVr-251' }),
      audioFmt({ itag: 258, bitrate: 380_000, url: 'https://rr.googlevideo.com/androidVr-258' }),
    ],
  });
  const p = buildPayload('ABCDEFGHIJK', [visionos, androidVr]);
  assert.deepEqual(p.streams.video.map((v) => v.url), ['https://rr.googlevideo.com/vos-137']); // one copy, priority source
  assert.deepEqual(
    p.streams.audio.map((a) => [a.itag, a.url]),
    [
      [258, 'https://rr.googlevideo.com/androidVr-258'], // surround is only in the ANDROID_VR fixture; highest bitrate first
      [251, 'https://rr.googlevideo.com/vos-251'],
    ]
  );
});

test('every audio track is kept, default track first', () => {
  const data = wrap({
    adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 110_000, audioTrack: hi, url: 'https://rr.googlevideo.com/hi-251' }),
      audioFmt({ itag: 140, bitrate: 130_000, audioTrack: hi, url: 'https://rr.googlevideo.com/hi-140', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
      audioFmt({ itag: 251, bitrate: 140_000, audioTrack: en, url: 'https://rr.googlevideo.com/en-251' }),
      audioFmt({ itag: 140, bitrate: 128_000, audioTrack: en, url: 'https://rr.googlevideo.com/en-140', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
    ],
  });
  const p = buildPayload('ABCDEFGHIJK', [data]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://rr.googlevideo.com/en-251', 'https://rr.googlevideo.com/en-140', 'https://rr.googlevideo.com/hi-140', 'https://rr.googlevideo.com/hi-251']
  );
  assert.deepEqual(p.streams.audio[0].track, { id: 'en.4', label: 'English original', isDefault: true });
  assert.deepEqual(p.streams.audio[2].track, { id: 'hi.3', label: 'Hindi', isDefault: false });
});

test('DRC copies lose to the plain copy of the same track, whatever the order', () => {
  const data = wrap({
    adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 141_000, url: 'https://rr.googlevideo.com/v?xtags=drc=1' }), // DRC first
      audioFmt({ itag: 251, bitrate: 140_000, url: 'https://rr.googlevideo.com/plain-251' }),
      audioFmt({ itag: 249, bitrate: 60_000, url: 'https://rr.googlevideo.com/v?xtags=drc=1' }), // DRC only: kept
      audioFmt({ itag: 248, bitrate: 70_000, url: 'https://rr.googlevideo.com/v?xtags=drc=1' }),
      // No plain drc=1 segment in xtags: this copy counts as
      // plain and wins over the DRC copy above.
      audioFmt({ itag: 248, bitrate: 69_000, url: 'https://rr.googlevideo.com/plain-248?xtags=%E0%A4%A' }),
    ],
  });
  const p = buildPayload('ABCDEFGHIJK', [data]);
  assert.deepEqual(
    p.streams.audio.map((a) => [a.itag, a.url]),
    [
      [251, 'https://rr.googlevideo.com/plain-251'],
      [248, 'https://rr.googlevideo.com/plain-248?xtags=%E0%A4%A'],
      [249, 'https://rr.googlevideo.com/v?xtags=drc=1'],
    ]
  );

  // The plain copy wins even from a lower-priority source.
  const priority = wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 141_000, url: 'https://x.googlevideo.com/drc?xtags=drc=1' }),
  ] });
  const secondary = wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 140_000, url: 'https://x.googlevideo.com/plain' }),
  ] });
  assert.deepEqual(
    buildPayload('ABCDEFGHIJK', [priority, secondary]).streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/plain']
  );

  // Every xtags parameter is read, not just the first: the
  // flag hides in a second, repeated parameter here.
  const plain = audioFmt({ itag: 251, url: 'https://x.googlevideo.com/plain?xtags=acont=original' });
  const drcSecond = audioFmt({
    itag: 251,
    url: 'https://x.googlevideo.com/drc?xtags=acont=original&xtags=drc=1',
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
    url: 'https://x.googlevideo.com/first?xtags=drc=1',
  });
  const drcLater = audioFmt({
    itag: 251,
    url: 'https://x.googlevideo.com/later?xtags=drc=1',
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
  const plainFirst = audioFmt({ itag: 251, url: 'https://x.googlevideo.com/plain-first' });
  const plainLater = audioFmt({ itag: 251, url: 'https://x.googlevideo.com/plain-later' });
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
          { mimeType: 'video/mp4', url: 'https://rr.googlevideo.com/v' },
          { mimeType: 'audio/webm', url: 'https://rr.googlevideo.com/a' },
          {
            mimeType: 'audio/webm',
            url: 'https://rr.googlevideo.com/a2',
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
        { mimeType: 'video/mp4; codecs="avc1"', height: 720, url: 'https://rr.googlevideo.com/v1' },
        { mimeType: 'video/mp4; codecs="avc1"', height: 1080, url: 'https://rr.googlevideo.com/v2' },
        { mimeType: 'audio/webm; codecs="opus"', bitrate: 100_000, url: 'https://rr.googlevideo.com/a1' },
        { mimeType: 'audio/webm; codecs="opus"', bitrate: 140_000, url: 'https://rr.googlevideo.com/a2' },
      ],
    }),
  ]);
  assert.deepEqual(p.streams.video.map((v) => v.url), ['https://rr.googlevideo.com/v2', 'https://rr.googlevideo.com/v1']);
  assert.deepEqual(p.streams.audio.map((a) => a.url), ['https://rr.googlevideo.com/a2', 'https://rr.googlevideo.com/a1']);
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
          fmt({ itag: 140, mimeType: 123, url: 'https://x.googlevideo.com/bad-mime' }),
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
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('es'), url: 'https://x.googlevideo.com/es140' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('fr'), url: 'https://x.googlevideo.com/fr140' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('es'), url: 'https://x.googlevideo.com/es128' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('fr'), url: 'https://x.googlevideo.com/fr128' }),
  ] })]);
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/es140', 'https://x.googlevideo.com/es128', 'https://x.googlevideo.com/fr140', 'https://x.googlevideo.com/fr128']);
});

test("a displaced DRC copy still marks its track's first appearance for a group tie", () => {
  // The es track first appears as the DRC copy its plain
  // copy later displaces; the fr track appears between the
  // two. Best bitrates tie, so the group order follows the
  // tracks' first appearance among the fetched formats,
  // DRC copy included, not the retained plain copy's
  // position.
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('es'), url: 'https://x.googlevideo.com/es-drc?xtags=drc=1' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('fr'), url: 'https://x.googlevideo.com/fr140' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('es'), url: 'https://x.googlevideo.com/es140' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('fr'), url: 'https://x.googlevideo.com/fr128' }),
    audioFmt({ itag: 250, bitrate: 128_000, audioTrack: track('es'), url: 'https://x.googlevideo.com/es128' }),
  ] })]);
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/es140', 'https://x.googlevideo.com/es128',
      'https://x.googlevideo.com/fr140', 'https://x.googlevideo.com/fr128']);
});

test('a non-default track group is ranked by its best entry, not its first', () => {
  // The es group's first entry is below the fr group; its
  // later entry is above it, so es leads as a group.
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 250, bitrate: 100_000, audioTrack: track('es'), url: 'https://x.googlevideo.com/es100' }),
    audioFmt({ itag: 251, bitrate: 120_000, audioTrack: track('fr'), url: 'https://x.googlevideo.com/fr120' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: track('es'), url: 'https://x.googlevideo.com/es140' }),
  ] })]);
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/es140', 'https://x.googlevideo.com/es100', 'https://x.googlevideo.com/fr120']);
});

test('a track whose best bitrate is negative ties a null-bitrate track', () => {
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: -100, audioTrack: track('es'), url: 'https://x.googlevideo.com/es' }),
    audioFmt({ itag: 251, bitrate: null, audioTrack: track('fr'), url: 'https://x.googlevideo.com/fr' }),
  ] })]);
  // The ordering key reads a stated negative as no bitrate
  // at all, tying the null beside it, so the groups keep
  // first-seen order; the returned bitrate stays stated.
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/es', 'https://x.googlevideo.com/fr']);
  assert.equal(p.streams.audio[0].bitrate, -100);
});

test('the default track sorts ahead of untracked surround, then non-default tracks', () => {
  const visionos = wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: en, url: 'https://x.googlevideo.com/en251' }),
    audioFmt({ itag: 140, bitrate: 128_000, audioTrack: en, url: 'https://x.googlevideo.com/en140', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
    audioFmt({ itag: 251, bitrate: 110_000, audioTrack: hi, url: 'https://x.googlevideo.com/hi251' }),
  ] });
  const androidVr = wrap({ adaptiveFormats: [
    audioFmt({ itag: 258, bitrate: 389_000, url: 'https://x.googlevideo.com/surround258', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }),
  ] });
  const p = buildPayload('ABCDEFGHIJK', [visionos, androidVr]);
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/en251', 'https://x.googlevideo.com/en140', 'https://x.googlevideo.com/surround258', 'https://x.googlevideo.com/hi251']);
});

test('a non-default track with a missing id keeps its own identity, behind default and untracked', () => {
  const idless = { displayName: 'Hindi', audioIsDefault: false }; // id missing
  const nullId = { id: 'null', displayName: 'Nullish', audioIsDefault: false };
  const p = buildPayload('ABCDEFGHIJK', [wrap({
    adaptiveFormats: [
      // Same itag in four identities: default track, id-less
      // non-default track, a track literally id'd "null", and
      // untracked. None may dedupe against another.
      audioFmt({ itag: 251, bitrate: 140_000, audioTrack: en, url: 'https://x.googlevideo.com/en251' }),
      audioFmt({ itag: 251, bitrate: 200_000, audioTrack: idless, url: 'https://x.googlevideo.com/idless251' }),
      audioFmt({ itag: 251, bitrate: 190_000, audioTrack: nullId, url: 'https://x.googlevideo.com/null251' }),
      audioFmt({ itag: 251, bitrate: 130_000, url: 'https://x.googlevideo.com/untracked251' }),
    ],
  })]);
  // Default track first, then untracked, then the non-default
  // tracks grouped by their best bitrate — the id-less track's
  // higher bitrate does not pull it ahead of either.
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/en251', 'https://x.googlevideo.com/untracked251', 'https://x.googlevideo.com/idless251', 'https://x.googlevideo.com/null251']
  );
  assert.deepEqual(p.streams.audio[2].track, { id: null, label: 'Hindi', isDefault: false });
  assert.equal(p.streams.audio[3].track.id, 'null');

  // A default track whose id is missing leads by its flag.
  const p2 = buildPayload('ABCDEFGHIJK', [wrap({
    adaptiveFormats: [
      audioFmt({ itag: 251, bitrate: 110_000, audioTrack: { displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.googlevideo.com/hi251' }),
      audioFmt({ itag: 140, bitrate: 100_000, audioTrack: { displayName: 'English', audioIsDefault: true }, url: 'https://x.googlevideo.com/en251' }),
    ],
  })]);
  assert.deepEqual(p2.streams.audio.map((a) => a.url), ['https://x.googlevideo.com/en251', 'https://x.googlevideo.com/hi251']);
});

test('expiresInSeconds is the minimum across sources', () => {
  const src = (expiresInSeconds) => wrap({ expiresInSeconds, adaptiveFormats: [fmt({ itag: 137 })] });
  assert.equal(buildPayload('ABCDEFGHIJK', [src('10000'), src('100')]).expiresInSeconds, 100);
  assert.equal(buildPayload('ABCDEFGHIJK', [src('100'), src('10000')]).expiresInSeconds, 100);
});

test('top-level payload has exactly the seven keys, in order', () => {
  const p = buildPayload('ABCDEFGHIJK', [sourceData]);
  assert.deepEqual(Object.keys(p),
    ['id', 'title', 'duration', 'expiresInSeconds', 'isLive', 'hlsManifestUrl', 'streams']);
  assert.equal(p.isLive, false);
  assert.equal(p.hlsManifestUrl, null);
  assert.deepEqual(Object.keys(p.streams), ['video', 'audio']);
});

test('only https format URLs are usable; a long URL passes through', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        fmt({ itag: 137, url: 'http://rr.googlevideo.com/plain-http' }),
        fmt({ itag: 136, url: 'https://rr.googlevideo.com/ok' }),
        fmt({ itag: 135, url: `https://rr.googlevideo.com/${'x'.repeat(8_192)}` }),
        fmt({ itag: 134, url: 'HTTPS://rr.googlevideo.com/upper-scheme' }),
        audioFmt({ itag: 251, url: 'ftp://rr.googlevideo.com/a' }),
        audioFmt({ itag: 250, url: 'https://rr.googlevideo.com/a' }),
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
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { id: 'hi.3', displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.googlevideo.com/hi251' }),
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: fr, url: 'https://x.googlevideo.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'hi.3', displayName: 'Hindi (India)', audioIsDefault: false }, url: 'https://x.googlevideo.com/hi140' }),
    audioFmt({ itag: 140, bitrate: 70_000, audioTrack: fr, url: 'https://x.googlevideo.com/fr140' }),
  ] })]);
  assert.deepEqual(
    grouped.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/hi251', 'https://x.googlevideo.com/hi140', 'https://x.googlevideo.com/fr251', 'https://x.googlevideo.com/fr140']
  );

  // A numeric id is a wrong type, so those tracks are id-less
  // and keep their identity by label; the string "7" is its own
  // id and dedupes against neither.
  const numeric = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { id: 7, displayName: 'Seven', audioIsDefault: false }, url: 'https://x.googlevideo.com/n7' }),
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: { id: 8, displayName: 'Eight', audioIsDefault: false }, url: 'https://x.googlevideo.com/n8' }),
    audioFmt({ itag: 251, bitrate: 80_000, audioTrack: { id: '7', displayName: 'String seven', audioIsDefault: false }, url: 'https://x.googlevideo.com/s7' }),
  ] })]);
  assert.deepEqual(numeric.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/n7', 'https://x.googlevideo.com/n8', 'https://x.googlevideo.com/s7']);
  assert.deepEqual(numeric.streams.audio.map((a) => a.track.id), [null, null, '7']);

  // Id-less tracks are distinguished by label in identity too:
  // the same itag under two labels both survive, while a
  // repeat of one label dedupes.
  const idless = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.googlevideo.com/hi251' }),
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: { displayName: 'French', audioIsDefault: false }, url: 'https://x.googlevideo.com/fr251' }),
    audioFmt({ itag: 251, bitrate: 80_000, audioTrack: { displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.googlevideo.com/hi251-dup' }),
  ] })]);
  assert.deepEqual(idless.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/hi251', 'https://x.googlevideo.com/fr251']);

  // The id and label namespaces cannot forge each other or
  // the fixed untracked/tracked groups: the same text in
  // each is a different identity (same itag, all kept) and
  // a different ordering group.
  const forged = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { id: 'Hindi', displayName: 'By id', audioIsDefault: false }, url: 'https://x.googlevideo.com/id-hindi' }),
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: { displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.googlevideo.com/label-hindi' }),
    audioFmt({ itag: 251, bitrate: 80_000, url: 'https://x.googlevideo.com/untracked' }),
    audioFmt({ itag: 251, bitrate: 70_000, audioTrack: { id: 'untracked', displayName: 'By id', audioIsDefault: false }, url: 'https://x.googlevideo.com/id-untracked' }),
    audioFmt({ itag: 251, bitrate: 60_000, audioTrack: { displayName: 'untracked', audioIsDefault: false }, url: 'https://x.googlevideo.com/label-untracked' }),
  ] })]);
  assert.deepEqual(forged.streams.audio.map((a) => a.url), [
    'https://x.googlevideo.com/untracked', // untracked rank first
    'https://x.googlevideo.com/id-hindi',
    'https://x.googlevideo.com/label-hindi',
    'https://x.googlevideo.com/id-untracked',
    'https://x.googlevideo.com/label-untracked',
  ]);

  // Nor can an id or label spelled "tracked" join the
  // ordering group of tracks with neither id nor label:
  // each group sorts by its own best bitrate, so the
  // French group (96k) stays between them instead of the
  // merged "tracked" group carrying its 94k and 90k
  // entries ahead of it.
  const forgedTracked = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 100_000, audioTrack: { id: 'tracked', displayName: 'By id', audioIsDefault: false }, url: 'https://x.googlevideo.com/id-tracked' }),
    audioFmt({ itag: 251, bitrate: 96_000, audioTrack: fr, url: 'https://x.googlevideo.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 94_000, audioTrack: { displayName: 'tracked', audioIsDefault: false }, url: 'https://x.googlevideo.com/label-tracked' }),
    audioFmt({ itag: 140, bitrate: 90_000, audioTrack: { audioIsDefault: false }, url: 'https://x.googlevideo.com/neither' }),
  ] })]);
  assert.deepEqual(forgedTracked.streams.audio.map((a) => a.url), [
    'https://x.googlevideo.com/id-tracked',
    'https://x.googlevideo.com/fr251',
    'https://x.googlevideo.com/label-tracked',
    'https://x.googlevideo.com/neither',
  ]);
});

test('usable formats: URL must parse with a hostname and the default port, no credentials, and no raw characters that change the destination', () => {
  const bad = [
    'https://user:pass@example.com/v', // credentials
    'https://@example.com/v', // empty userinfo
    'https:///v', // empty authority
    'https://exa\tmple.com/v', // control character the parser would strip
    'https://rr.googlevideo.com:2379/v', // only the default https port is a stream endpoint
    'https://exa mple.com/v', // whitespace in the authority
    'https://rr.googlevideo.com:99999/v', // authority parses as text, the URL itself does not
    'https://%E0%A4%A.googlevideo.com/v', // authority does not percent-decode; the URL itself does not parse
    // Backslash then @ before any /, ? or #: RFC 3986
    // clients read the text after the @ as the host.
    'https://rr.googlevideo.com\\@127.0.0.1/v',
    'https://rr.googlevideo.com:443\\foo@127.0.0.1:8443/v',
    'https://rr.googlevideo.com\\ @127.0.0.1/v',
    'https://rr.googlevideo.com/v\r\nInjected: y', // raw CR/LF past the authority
  ];
  const p = buildPayload('ABCDEFGHIJK', [
    wrap({
      adaptiveFormats: [
        ...bad.map((url, i) => fmt({ itag: 100 + i, url })),
        fmt({ itag: 137, url: 'https://rr.googlevideo.com/ok?x=1' }),
        // Space and backslash past the authority do not change
        // the destination.
        fmt({ itag: 135, url: 'https://rr.googlevideo.com/v with space' }),
        fmt({ itag: 134, url: 'https://rr.googlevideo.com\\v' }),
        // The @ is past the first /, so no reading takes the
        // text after it as the host.
        fmt({ itag: 132, url: 'https://rr.googlevideo.com\\foo/bar@127.0.0.1' }),
        // A tab past the authority does not change the
        // destination either.
        fmt({ itag: 133, url: 'https://rr.googlevideo.com/v\twith-tab' }),
        // An explicit default port is the same endpoint.
        fmt({ itag: 136, url: 'https://sub.domain.googlevideo.com:443/v' }),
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
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.googlevideo.com/en251' }),
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: fr, url: 'https://x.googlevideo.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true }, url: 'https://x.googlevideo.com/en140' }),
  ] })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/en140', 'https://x.googlevideo.com/en251', 'https://x.googlevideo.com/fr251']
  );
  // A non-boolean flag is not the default flag, in ranking just
  // as in the output: the string 'false' neither leads nor
  // reports isDefault.
  const q = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: 'false' }, url: 'https://x.googlevideo.com/en251' }),
    audioFmt({ itag: 251, bitrate: 160_000, audioTrack: fr, url: 'https://x.googlevideo.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.googlevideo.com/en140' }),
  ] })]);
  assert.deepEqual(
    q.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/fr251', 'https://x.googlevideo.com/en251', 'https://x.googlevideo.com/en140']
  );
  assert.equal(q.streams.audio[1].track.isDefault, null);
});

test('a dropped duplicate copy does not flag its track as the default track', () => {
  // Only the dropped duplicate was flagged default; that flag
  // does not propagate, so the French track (higher best
  // bitrate) groups ahead of the English entries.
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.googlevideo.com/en251' }),
    audioFmt({ itag: 251, bitrate: 160_000, audioTrack: fr, url: 'https://x.googlevideo.com/fr251' }),
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true }, url: 'https://x.googlevideo.com/en251-dup' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.googlevideo.com/en140' }),
  ] })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/fr251', 'https://x.googlevideo.com/en251', 'https://x.googlevideo.com/en140']
  );
  // Same through the DRC displacement: the dropped DRC copy is
  // the one flagged default, the plain winner is not.
  const q = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true }, url: 'https://x.googlevideo.com/en251?xtags=drc=1' }),
    audioFmt({ itag: 251, bitrate: 160_000, audioTrack: fr, url: 'https://x.googlevideo.com/fr251' }),
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.googlevideo.com/en251-plain' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.googlevideo.com/en140' }),
  ] })]);
  assert.deepEqual(
    q.streams.audio.map((a) => a.url),
    ['https://x.googlevideo.com/fr251', 'https://x.googlevideo.com/en251-plain', 'https://x.googlevideo.com/en140']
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
      audioFmt({ itag: 251, bitrate: 141_000, url: `https://x.googlevideo.com/${drc}` }),
      audioFmt({ itag: 251, bitrate: 140_000, url: `https://x.googlevideo.com/${plain}` }),
    ] })]);
    assert.deepEqual(
      p.streams.audio.map((a) => a.url),
      [`https://x.googlevideo.com/${plain}`],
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

test('only googlevideo.com subdomains are usable stream destinations', () => {
  const hosts = [
    // Any other registrable domain, however public, and the
    // allowed name appearing anywhere but as the final labels.
    'example.com', 'a.example.com', 'evilgooglevideo.com',
    'googlevideo.com.evil.com', 'a.notlocalhost', 'a.fooi2p',
    'a.x123', 'a.1-2',
    // Names that resolve back to the client or a local network
    // through a public suffix are other domains all the same.
    '127.0.0.1.nip.io', 'localtest.me', 'a.localtest.me',
    // IP-literal hosts are refused outright, public or not.
    '127.0.0.1', '8.8.8.8', '[::1]',
    // Non-public and reserved names.
    'localhost', 'a.localhost', 'metadata.google.internal', 'printer.local',
    'router.lan', 'nas.home', 'a.localdomain', 'a.arpa', 'a.corp', 'a.intranet',
    'db.private', 'abcdef.onion', 'abcdef.i2p',
    'host.test', 'host.example', 'a.invalid', 'a.alt', 'test', 'example',
    // A numeric or hex final label is read as an IPv4 number
    // by the URL parser, so those spellings name no plain DNS
    // host either.
    '1.2.3', '123.456', 'a.123', 'a.0x10', 'a.0x',
    // The bare allowed domain is not a subdomain of itself,
    // and a trailing dot is not the stated host spelling:
    // both drop, the dotted subdomain included.
    'googlevideo.com', 'googlevideo.com.', 'rr.googlevideo.com.',
    'example.com.', 'localhost.', 'printer.local.',
  ];
  for (const host of hosts) {
    assert.equal(usable(`https://${host}/v`), 0, `${host} must be rejected`);
  }
  // The allowlist fixes the registrable domain; stated
  // subdomain label shapes are not judged further, because
  // none of them names a destination outside
  // googlevideo.com.
  for (const host of ['foo_bar.googlevideo.com', '-foo.googlevideo.com',
    'foo-.googlevideo.com', '.googlevideo.com',
    `${'a'.repeat(64)}.googlevideo.com`]) {
    assert.equal(usable(`https://${host}/v`), 1, `${host} stays usable`);
  }
  for (const host of [
    'rr.googlevideo.com', 'rr1---sn.example.googlevideo.com',
    'a.b.googlevideo.com',
  ]) {
    assert.equal(usable(`https://${host}/v`), 1, `${host} must stay usable`);
  }
});

test('stream URLs whose host spelling is over the byte bound are not usable formats', () => {
  // IDNA deviation characters in a subdomain label read as
  // a different googlevideo.com subdomain under IDNA2003
  // than under UTS #46, never as another registrable
  // domain, so they are not judged.
  for (const host of ['faß.googlevideo.com', 'FAẞ.googlevideo.com',
    'sub.faß.googlevideo.com', 'ςς.googlevideo.com', 'fa%C3%9F.googlevideo.com',
    'می\u200cخواهم.googlevideo.com']) {
    assert.equal(usable(`https://${host}/v`), 1, `${host} stays usable`);
  }
  assert.equal(usable('https://münchen.googlevideo.com/v'), 1,
    'münchen.googlevideo.com reads the same under both');
  // A ß past the authority changes no destination.
  assert.equal(usable('https://rr.googlevideo.com/faß'), 1, 'ß in the path stays usable');
  assert.equal(usable('https://xn--mnchen-3ya.googlevideo.com/v'), 1,
    'punycode spelling stays usable');

  // Host spelling over 167 bytes: ffmpeg truncates a proxy
  // CONNECT authority at 171 bytes, so the port or the host
  // tail is cut and the name can be made to end at a
  // non-public suffix it only contains before the allowed
  // suffix.
  const hostOfLength = (n) => {
    // Labels of at most 63, ending in .googlevideo.com (12 chars).
    const head = n - '.googlevideo.com'.length;
    const labels = [];
    let left = head;
    while (left > 64) {
      labels.push('a'.repeat(63));
      left -= 64;
    }
    labels.push('a'.repeat(left));
    return `${labels.join('.')}.googlevideo.com`;
  };
  assert.equal(hostOfLength(167).length, 167);
  assert.equal(hostOfLength(168).length, 168);
  assert.equal(usable(`https://${hostOfLength(167)}/v`), 1, '167-byte host stays usable');
  assert.equal(usable(`https://${hostOfLength(167)}:443/v`), 1, 'explicit :443 adds no spelling length');
  assert.equal(usable(`https://${hostOfLength(168)}/v`), 0, '168-byte host is rejected');
  const crafted = `${'a'.repeat(161)}.localhost.googlevideo.com`;
  assert.equal(usable(`https://${crafted}/v`), 0, 'truncation to .localhost is rejected');
  // The spelling is judged, percent escapes included: this
  // parses to a short host but is spelled over the limit.
  assert.equal(usable(`https://${'%61'.repeat(51)}.googlevideo.com/v`), 0, 'long percent spelling is rejected');
  assert.equal(usable(`https://${'%61'.repeat(50)}.googlevideo.com/v`), 1, 'short percent spelling stays usable');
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
      thumbnail: { thumbnails: [{ url: 'https://x.googlevideo.com/t' }] },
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
        { itag: 999, mimeType: 'video/mp4', url: `https://x.googlevideo.com/${'a'.repeat(9_000)}` },
        // A video format with every scalar field shaping
        // reads, fps included, so the round-trip below fails
        // if the cacheable field list drops one.
        fmt({ itag: 138, url: 'https://x.googlevideo.com/v2' }),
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
        { itag: 1, mimeType: 'video/mp4', url: 'http://x.googlevideo.com/v' },
        { itag: 2, mimeType: 'video/*', url: 'https://x.googlevideo.com/v' },
        null,
      ],
      formats: [{ itag: 18, url: 'https://x.googlevideo.com/muxed' }],
    },
    captions: { captionTracks: [{ baseUrl: 'https://x.googlevideo.com/c' }] },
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
    adaptiveFormats: [{ url: 'https://x.googlevideo.com/v', mimeType: 'video/mp4; codecs="avc1.64002a"' }],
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
          url: 'https://x.googlevideo.com/empty-id',
        }),
        audioFmt({
          itag: 251, bitrate: 90_000,
          audioTrack: { displayName: '', audioIsDefault: false },
          url: 'https://x.googlevideo.com/no-id-empty-label',
        }),
        audioFmt({
          itag: 251, bitrate: 80_000,
          audioTrack: { audioIsDefault: false },
          url: 'https://x.googlevideo.com/no-id-no-label',
        }),
      ],
    }),
  ]);
  assert.equal(p.streams.video[0].quality, '');
  // Empty id and empty label claim no identity, so all three
  // copies of itag 251 survive, returned as stated.
  assert.deepEqual(p.streams.audio.map((a) => a.url), [
    'https://x.googlevideo.com/empty-id',
    'https://x.googlevideo.com/no-id-empty-label',
    'https://x.googlevideo.com/no-id-no-label',
  ]);
  assert.deepEqual(p.streams.audio.map((a) => a.track.id), ['', null, null]);
  assert.deepEqual(p.streams.audio.map((a) => a.track.label), ['', '', null]);
});

test('a track with neither id nor label has no identity but shares one ordering group', () => {
  const noIdentity = { audioIsDefault: false };
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 90_000, audioTrack: noIdentity, url: 'https://x.googlevideo.com/no-id-drc?xtags=drc=1' }),
    audioFmt({ itag: 140, bitrate: 85_000, audioTrack: fr, url: 'https://x.googlevideo.com/fr140' }),
    audioFmt({ itag: 251, bitrate: 80_000, audioTrack: noIdentity, url: 'https://x.googlevideo.com/no-id-plain' }),
    audioFmt({ itag: 249, bitrate: 70_000, audioTrack: noIdentity, url: 'https://x.googlevideo.com/no-id-249' }),
  ] })]);
  // No identity: the DRC copy is not replaced by the plain copy
  // of the same itag, and neither copy is deduplicated away.
  // Ordering still groups every such entry together (best
  // bitrate 90k), ahead of the French track (85k), so the 70k
  // entry precedes it despite its lower bitrate.
  assert.deepEqual(p.streams.audio.map((a) => a.url), [
    'https://x.googlevideo.com/no-id-drc?xtags=drc=1',
    'https://x.googlevideo.com/no-id-plain',
    'https://x.googlevideo.com/no-id-249',
    'https://x.googlevideo.com/fr140',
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
        url: 'https://x.googlevideo.com/array-track',
      }),
      audioFmt({
        itag: 140, bitrate: 128_000,
        audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false },
        url: 'https://x.googlevideo.com/en',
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
    .find((f) => f.url === 'https://x.googlevideo.com/array-track');
  assert.equal('audioTrack' in retained, false, 'no track is retained');
  assert.deepEqual(buildPayload('ABCDEFGHIJK', [cacheable]), payload);
});

test('isLive is true only when a source states videoDetails.isLive true', () => {
  const withDetails = (videoDetails) => wrap({
    videoDetails,
    adaptiveFormats: [fmt({ itag: 137 })],
  });
  const live = withDetails({ title: 'T', lengthSeconds: '0', isLive: true });
  assert.equal(buildPayload('ABCDEFGHIJK', [live]).isLive, true);
  // A source omitting isLive does not hide another's true.
  assert.equal(
    buildPayload('ABCDEFGHIJK', [withDetails({ title: 'T', lengthSeconds: '60' }), live])
      .isLive,
    true);
  // Absent (regular video, ended broadcast) and any other
  // stated value are not live; isLiveContent alone, which an
  // ended broadcast also states, does not decide it.
  assert.equal(
    buildPayload('ABCDEFGHIJK', [
      withDetails({ title: 'T', lengthSeconds: '60', isLiveContent: true }),
    ]).isLive,
    false);
  assert.equal(
    buildPayload('ABCDEFGHIJK', [
      withDetails({ title: 'T', lengthSeconds: '60', isLive: 'true' }),
    ]).isLive,
    false);
  // The cacheable copy retains a stated true, so shaping a
  // cached answer states the same payload; any other stated
  // value is not retained, as shaping reads only true.
  assert.deepEqual(
    buildPayload('ABCDEFGHIJK', [cacheablePlayerResponse(live)]),
    buildPayload('ABCDEFGHIJK', [live]));
  const notLive = withDetails({ title: 'T', lengthSeconds: '60', isLive: 'x'.repeat(1_000) });
  assert.equal('isLive' in cacheablePlayerResponse(notLive).videoDetails, false);
  assert.equal(
    buildPayload('ABCDEFGHIJK', [cacheablePlayerResponse(notLive)]).isLive, false);
});

test('hlsManifestUrl takes the first usable stated manifest, judged as a format URL', () => {
  const manifest = 'https://manifest.googlevideo.com/api/manifest/hls_variant/file/index.m3u8';
  const withManifest = (hlsManifestUrl) => wrap({
    hlsManifestUrl,
    adaptiveFormats: [fmt({ itag: 137 })],
  });
  assert.equal(
    buildPayload('ABCDEFGHIJK', [withManifest(manifest)]).hlsManifestUrl, manifest);
  // A manifest on any other host is not returned, and does
  // not stop the fallback to a later source's manifest.
  assert.equal(
    buildPayload('ABCDEFGHIJK', [
      withManifest('https://evil.example.com/index.m3u8'),
      withManifest(manifest),
    ]).hlsManifestUrl,
    manifest);
  assert.equal(
    buildPayload('ABCDEFGHIJK', [withManifest('https://googlevideo.com/index.m3u8')])
      .hlsManifestUrl,
    null);
  assert.equal(
    buildPayload('ABCDEFGHIJK', [withManifest(42)]).hlsManifestUrl, null);
  // The cacheable copy retains a usable manifest, so shaping
  // a cached answer states the same payload; an unusable one
  // is not retained.
  const data = withManifest(manifest);
  assert.deepEqual(
    buildPayload('ABCDEFGHIJK', [cacheablePlayerResponse(data)]),
    buildPayload('ABCDEFGHIJK', [data]));
  assert.equal(
    'hlsManifestUrl' in cacheablePlayerResponse(
      withManifest('https://evil.example.com/index.m3u8')).streamingData,
    false);
});
