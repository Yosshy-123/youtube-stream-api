'use strict';
// Shared harness for the service tests: fake player answers and a
// service wired with test-scale windows.

const { createStreamService } = require('../src/service');
const { createTtlCache } = require('../src/cache');

const adaptive = (itag) => ({
  expiresInSeconds: 21540,
  adaptiveFormats: [{ itag, mimeType: 'video/mp4; codecs="avc1.64002a"', url: `https://x.example.com/${itag}`, width: 1920, height: 1080, qualityLabel: '1080p' }],
});
const okData = (clientName) => ({
  playabilityStatus: { status: 'OK' },
  videoDetails: { title: 'T', lengthSeconds: '60' },
  streamingData: adaptive(clientName === 'ANDROID_VR' ? 248 : clientName === 'IOS_PRODUCER' ? 299 : 137), // distinct itags so tests can tell sources apart
});

// Sessions carry a generation, as the real provider stamps
// them. Test visitor ids are spelled v<generation>, and the
// generation is read back out of the id: stable per id with no
// shared state between tests, so a mock refresh handing back
// the same id reads as the same session (nowhere better to
// go), and a different id as its replacement.
const sessionOf = (visitorId) => {
  const match = /^v(\d+)$/.exec(visitorId);
  if (!match) throw new TypeError(`test visitor id must be v<generation>: ${visitorId}`);
  return { visitorId, generation: Number(match[1]) };
};
const makeSession = () => {
  let n = 0;
  return {
    get: async () => sessionOf('v1'),
    refresh: async () => sessionOf(`v${++n + 1}`),
  };
};

// Harness defaults: the failure windows match production
// (15s/60s), but the source cache and body-cache span are 60s
// (production: the 2h cache TTL) with 100 entries (production:
// 1,000), and the retry backoff and cooldown are zeroed; tests
// that exercise those pass their own values.
const makeService = (fetchPlayer, extra = {}) =>
  createStreamService({
    // Like the production player client: the session resolver is
    // called when the fetch starts, and the mock receives the
    // resolved session.
    fetchPlayer: async (id, client, resolveSession, options) =>
      fetchPlayer(
        id,
        client,
        await resolveSession(),
        options?.signal,
        options
      ),
    cache: createTtlCache({ ttlMs: 60_000, maxEntries: 100 }),
    session: makeSession(),
    retryDelaysMs: [0, 0], // no real backoff in tests
    refusalCooldownMs: 0,
    failureCacheMs: 15_000,
    goneCacheMs: 60_000,
    bodyCacheTtlMs: 60_000, // matches the harness source cache (production: cacheTtlMs)
    ...extra,
  });

// A source carrying both groups (video + audio), for complete-set
// checks; okData above is video-only.
const okBothData = (clientName, expiresInSeconds = 21540) => ({
  playabilityStatus: { status: 'OK' },
  videoDetails: { title: 'T', lengthSeconds: '60' },
  streamingData: {
    expiresInSeconds,
    adaptiveFormats: [
      { itag: clientName === 'ANDROID_VR' ? 248 : 137, mimeType: 'video/mp4; codecs="avc1.64002a"', url: 'https://x.example.com/v', width: 1920, height: 1080, qualityLabel: '1080p' },
      {
        itag: 251, mimeType: 'audio/webm; codecs="opus"', url: 'https://x.example.com/a', bitrate: 140_000, audioSampleRate: '48000',
        audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: true },
      },
    ],
  },
});

// Seed a video whose IOS copy stays cached while the ANDROID_VR and
// VISIONOS failure records lapse, so a later round can arm the
// cooldown provisionally (both primaries refuse fresh) and then
// succeed from the cached IOS copy alone.
const makeCooldownFreshnessService = ({ retryDelaysMs = [0, 0], refreshTo = 'v1' } = {}) => {
  const state = { mode: 'seed', refreshes: 0, refusePrimaries: 0, iosFetches: 0 };
  const session = {
    get: async () => sessionOf('v1'),
    refresh: async () => {
      state.refreshes++;
      return sessionOf(refreshTo);
    },
  };
  const svc = makeService(
    async (id, client, sess) => {
      const name = client.context.clientName;
      if (id === 'ZZZZZZZZZZZ') {
        return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
      }
      if (id === 'LMNOPQRSTUV') return okBothData(name);
      if (name === 'IOS') {
        state.iosFetches++;
        return okBothData(name);
      }
      if (state.mode === 'seed') {
        if (name === 'VISIONOS') {
          return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
        }
        return okBothData(name, 0.15); // sub-second lifetime: a failed fetch, failure-recorded (150ms), no success cached
      }
      if (sess?.visitorId === 'v2') return okBothData(name);
      state.refusePrimaries++;
      return { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } };
    },
    {
      session,
      retryDelaysMs,
      refusalCooldownMs: 60_000,
      failureCacheMs: 150,
    }
  );
  return { svc, state };
};

module.exports = {
  okData,
  okBothData,
  sessionOf,
  makeService,
  makeCooldownFreshnessService,
};
