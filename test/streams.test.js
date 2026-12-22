'use strict';
// Unit tests for the pure shaping layer: format/track selection
// and ordering, DRC handling, URL and expiry validation, and
// the cacheable player-response copy for the cache.

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPayload, cacheablePlayerResponse, expiresInSecondsOf } = require('../src/streams');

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
  streamingData: { expiresInSeconds: 3600, ...data },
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

test('buildPayload groups, sorts and deduplicates', () => {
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
});

test('missing source fields become null, never missing keys', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    {
      streamingData: {
        expiresInSeconds: 3600,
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
    { streamingData: { expiresInSeconds: 3600, adaptiveFormats: [fmt({ itag: 137 })] } },
    wrap({ adaptiveFormats: [fmt({ itag: 248 })] }),
  ]);
  assert.equal(p.title, 'T');
  assert.equal(p.duration, 60);
  assert.equal(p.expiresInSeconds, 3600);

  // An empty-string title states no title for fallback: the
  // next source's title wins. Numeric zeroes are real values
  // and are kept as 0;
  // expiresInSeconds is the minimum stated, 0 included
  // (service.js fails an expired source before shaping).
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
  // Whitespace around '=' is allowed in a media-type parameter,
  // and a whitespace-only codecs value is as stated.
  const spaced = buildPayload('ABCDEFGHIJK', [
    wrap({ adaptiveFormats: [fmt({ itag: 313, mimeType: 'video/webm; codecs = "vp09.00.50.08"' })] }),
  ]);
  assert.equal(spaced.streams.video[0].codecs, 'vp09.00.50.08');
  const blank = buildPayload('ABCDEFGHIJK', [
    wrap({ adaptiveFormats: [fmt({ itag: 313, mimeType: 'video/webm; codecs=" \t"' })] }),
  ]);
  assert.equal(blank.streams.video[0].codecs, ' \t');
  // An empty codecs value is as stated, video or audio.
  const empty = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    fmt({ itag: 137, mimeType: 'video/mp4; codecs=""' }),
    audioFmt({ itag: 251, mimeType: 'audio/webm; codecs=""' }),
  ] })]);
  assert.equal(empty.streams.video[0].codecs, '');
  assert.equal(empty.streams.audio[0].codecs, '');
  // An empty codecs value does not settle it, name case
  // aside: the first non-empty readable value wins, and the
  // empty value above is returned only when none follows.
  const first = buildPayload('ABCDEFGHIJK', [
    wrap({ adaptiveFormats: [fmt({ itag: 137, mimeType: 'video/mp4; CODECS=""; codecs="avc1"' })] }),
  ]);
  assert.equal(first.streams.video[0].codecs, 'avc1');
  // A ";" inside another parameter's quoted value cannot
  // forge a codecs parameter; segments are judged whole.
  const forged = buildPayload('ABCDEFGHIJK', [
    wrap({ adaptiveFormats: [fmt({ itag: 137, mimeType: 'video/mp4; foo=";codecs=evil"; codecs=real' })] }),
  ]);
  assert.equal(forged.streams.video[0].codecs, 'real');
  // A quoted value is its contents as stated: a backslash is
  // an ordinary character, not an escape. An escaped quote
  // makes the segment unreadable, so it states no codecs
  // rather than a truncated value.
  const backslash = buildPayload('ABCDEFGHIJK', [
    wrap({ adaptiveFormats: [fmt({ itag: 137, mimeType: 'video/mp4; codecs="a\\b"' })] }),
  ]);
  assert.equal(backslash.streams.video[0].codecs, 'a\\b');
  const escapedQuote = buildPayload('ABCDEFGHIJK', [
    wrap({ adaptiveFormats: [fmt({ itag: 137, mimeType: 'video/mp4; codecs="a\\"b"' })] }),
  ]);
  assert.equal(escapedQuote.streams.video[0].codecs, null);
});

test('malformed upstream shapes never throw and never leak wrong types', () => {
  const p = buildPayload('ABCDEFGHIJK', [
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
          audioFmt({ itag: 250, mimeType: 'AUDIO/WEBM; foo=bar; codecs=opus', audioTrack: 'x' }),
        ],
      },
    },
  ]);
  assert.equal(p.title, 'Real');
  assert.equal(p.duration, 60);
  // The string itag is not read (itag arrives as a number),
  // so that copy has no identity and is kept beside the
  // numbered copy rather than deduped into it.
  assert.deepEqual(p.streams.video.map((v) => v.itag), [137, null]);
  assert.equal(p.streams.video[1].height, null);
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

test('a track whose best bitrate is negative sorts behind a null-bitrate track', () => {
  const track = (id) => ({ id, displayName: id, audioIsDefault: false });
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: -100, audioTrack: track('es'), url: 'https://x.example.com/es' }),
    audioFmt({ itag: 251, bitrate: null, audioTrack: track('fr'), url: 'https://x.example.com/fr' }),
  ] })]);
  // null reads as 0 in the sort; a stated negative stays below it.
  assert.deepEqual(p.streams.audio.map((a) => a.url),
    ['https://x.example.com/fr', 'https://x.example.com/es']);
});

test('the default track sorts ahead of untracked surround, then non-default tracks', () => {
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
    ['https://x.example.com/en251', 'https://x.example.com/en140', 'https://x.example.com/surround258', 'https://x.example.com/hi251']);
});

test('a non-default track with a missing id keeps its own identity, behind default and untracked', () => {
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
  const src = (expiresInSeconds) => ({
    videoDetails: { title: 'T', lengthSeconds: '60' },
    streamingData: { expiresInSeconds, adaptiveFormats: [fmt({ itag: 137 })] },
  });
  assert.equal(buildPayload('ABCDEFGHIJK', [src(10_000), src(100)]).expiresInSeconds, 100);
  assert.equal(buildPayload('ABCDEFGHIJK', [src(100), src(10_000)]).expiresInSeconds, 100);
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
  assert.equal(buildPayload('ABCDEFGHIJK', [src('  ', 100)]).title, '  ');
  const long = 'x'.repeat(5_000);
  assert.equal(buildPayload('ABCDEFGHIJK', [src(long, 100), src('Real', 100)]).title, long);
  assert.equal(expiresInSecondsOf(src('T', 999_999)), 999_999);
  assert.equal(buildPayload('ABCDEFGHIJK', [src('T', 999_999), src('T', 100)]).expiresInSeconds, 100);
});

test('audio tracks group by id alone; a numeric id is missing; id-less identity carries the label', () => {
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
    // Backslash then @ before any /, ? or #: RFC 3986
    // clients read the text after the @ as the host.
    'https://example.com\\@127.0.0.1/v',
    'https://example.com:443\\foo@127.0.0.1:8443/v',
    'https://example.com\\ @127.0.0.1/v',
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
  assert.equal(p.streams.video.find((v) => v.itag === 125).codecs, null);
  assert.equal(p.streams.video.find((v) => v.itag === 126).codecs, null);
  assert.equal(p.streams.video.find((v) => v.itag === 128).codecs, null);
  assert.equal(p.streams.video.find((v) => v.itag === 132).codecs, null);
  assert.equal(p.streams.video.find((v) => v.itag === 134).codecs.length, 257);
  assert.deepEqual(p.streams.audio.map((a) => a.itag), [250]);
});

test('negative numeric fields are as stated; zero stays zero', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    {
      videoDetails: { title: 'T', lengthSeconds: '-5' },
      streamingData: {
        expiresInSeconds: 3600,
        adaptiveFormats: [
          fmt({ itag: -137, width: -1920, height: -1080, fps: -30, bitrate: -1, contentLength: '-100' }),
          audioFmt({ itag: 251, bitrate: -140000, audioSampleRate: '-48000', contentLength: 0 }),
        ],
      },
    },
    wrap({ adaptiveFormats: [fmt({ itag: 248 })] }),
  ]);
  assert.equal(p.duration, -5); // stated value wins; no fallback past it
  const v = p.streams.video.find((x) => x.itag === -137);
  assert.deepEqual([v.width, v.height, v.fps, v.bitrate, v.size], [-1920, -1080, -30, -1, -100]);
  assert.equal(p.streams.audio[0].bitrate, -140000);
  assert.equal(p.streams.audio[0].sampleRate, -48000);
  assert.equal(p.streams.audio[0].size, 0);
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
    audioFmt({ itag: 251, bitrate: 140_000, audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: true }, url: 'https://x.example.com/en140' }),
  ] })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/en140', 'https://x.example.com/en251', 'https://x.example.com/fr251']
  );
});

test('a long track id is a real id for identity and grouping', () => {
  const longA = 'a'.repeat(500);
  const longB = 'b'.repeat(500);
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: longA, displayName: 'Hindi', audioIsDefault: false }, url: 'https://x.example.com/hi251' }),
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: { id: longB, displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251' }),
  ] })]);
  assert.deepEqual(
    p.streams.audio.map((a) => a.url),
    ['https://x.example.com/hi251', 'https://x.example.com/fr251'],
    'distinct long ids do not dedupe against each other'
  );
});

test('a dropped duplicate copy does not flag its track as the default track', () => {
  // Only the dropped duplicate was flagged default; that flag
  // does not propagate, so the French track (higher best
  // bitrate) groups ahead of the English entries.
  const p = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 150_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en251' }),
    audioFmt({ itag: 251, bitrate: 160_000, audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251' }),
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
    audioFmt({ itag: 251, bitrate: 160_000, audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr251' }),
    audioFmt({ itag: 251, bitrate: 145_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en251-plain' }),
    audioFmt({ itag: 140, bitrate: 80_000, audioTrack: { id: 'en.4', displayName: 'English', audioIsDefault: false }, url: 'https://x.example.com/en140' }),
  ] })]);
  assert.deepEqual(
    q.streams.audio.map((a) => a.url),
    ['https://x.example.com/fr251', 'https://x.example.com/en251-plain', 'https://x.example.com/en140']
  );
});

test('DRC judgment ignores the fragment and reads the percent-encoded spelling upstream states', () => {
  // xtags in the fragment flags nothing: the copy counts as plain
  // and beats the DRC copy. A fragment after a real xtags value
  // is not part of the value either.
  const frag = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 141_000, url: 'https://x.example.com/drc?xtags=drc=1#frag' }),
    audioFmt({ itag: 251, bitrate: 140_000, url: 'https://x.example.com/plain#?xtags=drc=1' }),
  ] })]);
  assert.deepEqual(frag.streams.audio.map((a) => a.url), ['https://x.example.com/plain#?xtags=drc=1']);

  // Other segments around a plainly spelled drc=1 segment do
  // not hide it.
  const around = buildPayload('ABCDEFGHIJK', [wrap({ adaptiveFormats: [
    audioFmt({ itag: 251, bitrate: 141_000, url: 'https://x.example.com/drc?xtags=acont=original:drc=1' }),
    audioFmt({ itag: 251, bitrate: 140_000, url: 'https://x.example.com/plain' }),
  ] })]);
  assert.deepEqual(around.streams.audio.map((a) => a.url), ['https://x.example.com/plain']);

  // The percent-encoded spelling upstream states counts, in
  // either hex case, so those copies lose to the plain copy.
  for (const xtags of ['drc%3D1', 'drc%3d1', 'acont%3Doriginal%3Adrc%3D1']) {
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
  // drc=10 and drc=0 are not the flag. The value is decoded
  // once as a whole, so a double-encoded flag and a value with
  // an undecodable remainder are not DRC either, however the
  // readable part is spelled.
  for (const xtags of ['drc=10', 'drc=0', 'drc%3', 'drc%253D1', 'acont=original:drc=1:%E0%A4%A', 'acont%3Doriginal%3Adrc%3D1:%E0%A4%A']) {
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

test('integer strings coerce where they arrive; other spellings are null', () => {
  const p = buildPayload('ABCDEFGHIJK', [
    {
      videoDetails: { title: 'T', lengthSeconds: '6'.repeat(5_000) },
      streamingData: {
        expiresInSeconds: '3600',
        adaptiveFormats: [
          fmt({ itag: 137, contentLength: '01920' }),
          audioFmt({ itag: 251, audioSampleRate: '+48000' }),
        ],
      },
    },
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
    'localhost', 'metadata.google.internal', 'printer.local',
    // A trailing dot names the same host and must not walk past
    // the suffix rules.
    'localhost.', 'printer.local.',
    // Local-network, internal-namespace and overlay suffixes.
    'router.lan', 'nas.home', 'db.private', 'abcdef.onion', 'abcdef.i2p',
    // Reserved special-use suffixes and their bare forms.
    'host.test', 'host.example', 'test', 'example',
  ];
  for (const host of hosts) {
    const p = buildPayload('ABCDEFGHIJK', [wrap({
      adaptiveFormats: [fmt({ itag: 137, url: `https://${host}/v` })],
    })]);
    assert.equal(p.streams.video.length, 0, `${host} must be rejected`);
  }
  // Public DNS hosts, googlevideo included, are unaffected.
  for (const host of ['rr1---sn.example.googlevideo.com', 'example.com.']) {
    const p = buildPayload('ABCDEFGHIJK', [wrap({
      adaptiveFormats: [fmt({ itag: 137, url: `https://${host}/v` })],
    })]);
    assert.equal(p.streams.video.length, 1, `${host} must stay usable`);
  }
});

test('stream URLs whose host reads differently by client are not usable formats', () => {
  // Non-ASCII authority: UTS #46 here, IDNA2003 in other
  // readers (ß mapped to "ss", final sigma to sigma), which
  // then connect to a different registrable domain. The
  // punycode spelling of the same name stays usable.
  for (const host of ['faß.de', 'FAẞ.de', 'sub.faß.example.com', 'ςς.gr', 'münchen.de', 'fa%C3%9F.de']) {
    const p = buildPayload('ABCDEFGHIJK', [wrap({
      adaptiveFormats: [fmt({ itag: 137, url: `https://${host}/v` })],
    })]);
    assert.equal(p.streams.video.length, 0, `${host} must be rejected`);
  }
  // A ß past the authority changes no destination.
  const inPath = buildPayload('ABCDEFGHIJK', [wrap({
    adaptiveFormats: [fmt({ itag: 137, url: 'https://example.com/faß' })],
  })]);
  assert.equal(inPath.streams.video.length, 1, 'ß in the path stays usable');
  const puny = buildPayload('ABCDEFGHIJK', [wrap({
    adaptiveFormats: [fmt({ itag: 137, url: 'https://xn--mnchen-3ya.de/v' })],
  })]);
  assert.equal(puny.streams.video.length, 1, 'punycode spelling stays usable');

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
  const usable = (url) => buildPayload('ABCDEFGHIJK', [wrap({
    adaptiveFormats: [fmt({ itag: 137, url })],
  })]).streams.video.length;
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
  assert.equal(expiresInSecondsOf(src(999_999)), 999_999);
  assert.equal(expiresInSecondsOf(src('999999')), 999_999);
  for (const bad of ['0x10', ' 3600 ', '1e999', Infinity, 'Infinity', '', '   ', undefined, null]) {
    assert.ok(Number.isNaN(expiresInSecondsOf(src(bad))), String(bad));
  }
  assert.ok(Number.isNaN(expiresInSecondsOf({})), 'no statement at all');
  // Under the one-second floor the value is stated as-is, so
  // service.js can fail that source as expired.
  assert.equal(expiresInSecondsOf(src(0.5)), 0.5);
  assert.equal(expiresInSecondsOf(src(-5)), -5);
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
      expiresInSeconds: 3600,
      adaptiveFormats: [
        {
          ...fmt({ itag: 137 }),
          signatureCipher: 'z'.repeat(50_000),
          indexRange: { start: '0', end: '10' },
        },
        { itag: 999, mimeType: 'video/mp4', url: `https://x.example.com/${'a'.repeat(9_000)}` },
        // Every field shaping reads from an audio format and
        // its track, so the round-trip below fails if the
        // cacheable field list drops one shaping still reads.
        audioFmt({
          itag: 251,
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
  assert.equal(cacheable.streamingData.adaptiveFormats.length, 3, 'only usable formats are retained');
  assert.ok(!('signatureCipher' in cacheable.streamingData.adaptiveFormats[0]));
  assert.ok(cacheable.streamingData.adaptiveFormats[1].url.length > 9_000, 'a long URL is kept as stated');
  // Shaping the cacheable copy gives the same payload as the original.
  assert.deepEqual(
    buildPayload('ABCDEFGHIJK', [cacheable]),
    buildPayload('ABCDEFGHIJK', [data])
  );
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
  assert.equal(p.streams.video.find((v) => v.itag === 137).quality, '   ');
  assert.equal(p.streams.video.find((v) => v.itag === 136).quality, ' 720p ');
  assert.equal(p.streams.audio[0].codecs, '  ');
  assert.equal(p.streams.audio[0].track.label, ' \t ');
  assert.equal(p.streams.audio[0].track.id, '  ');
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
    audioFmt({ itag: 140, bitrate: 85_000, audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false }, url: 'https://x.example.com/fr140' }),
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
    {
      videoDetails: { title: 'T', lengthSeconds: '60.5' },
      streamingData: {
        expiresInSeconds: 3600.5,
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
      },
    },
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
  assert.equal(p.expiresInSeconds, 3600.5);
  // A decimal spelling is not an integer string in any field.
  const whole = buildPayload('ABCDEFGHIJK', [
    {
      videoDetails: { title: 'T', lengthSeconds: '60.0' },
      streamingData: { expiresInSeconds: 3600, adaptiveFormats: [fmt({ itag: '137.0' })] },
    },
  ]);
  assert.equal(whole.duration, null);
  assert.equal(whole.streams.video[0].itag, null);
});
