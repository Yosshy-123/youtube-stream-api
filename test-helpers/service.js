'use strict';
// Shared harness for the service tests: stub player answers and a
// service wired with test-scale windows.

const { createStreamService } = require('../src/service');
const { createTtlCache } = require('../src/cache');
const { testConfig } = require('./common');

// The stated URL lifetime every stub answer carries unless a
// test states its own: an ordinary hour, nothing load-bearing
// about the exact value. Video itags are distinct per client
// so tests can tell sources apart; the audio entry is shared.
const videoItag = (clientName) =>
  clientName === 'ANDROID_VR' ? 248 : clientName === 'IOS_PRODUCER' ? 299 : 137;
const videoFormat = (clientName) => ({
  itag: videoItag(clientName),
  mimeType: 'video/mp4; codecs="avc1.64002a"',
  url: `https://x.example.com/${videoItag(clientName)}`,
  width: 1920, height: 1080, qualityLabel: '1080p',
});
const audioFormat = () => ({
  itag: 251, mimeType: 'audio/webm; codecs="opus"', url: 'https://x.example.com/a',
  bitrate: 140_000, audioSampleRate: '48000',
  audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: true },
});
const okAnswer = (adaptiveFormats, expiresInSeconds = '3600') => ({
  playabilityStatus: { status: 'OK' },
  videoDetails: { title: 'T', lengthSeconds: '60' },
  streamingData: { expiresInSeconds, adaptiveFormats },
});
// An ordinary OK answer: both groups present.
const okData = (clientName) => okAnswer([videoFormat(clientName), audioFormat()]);
// A video-only OK answer: the merged set is missing a group
// unless another source supplies audio.
const videoOnlyData = (clientName) => okAnswer([videoFormat(clientName)]);

// The two playability answers the service judges most: a
// bot-wall refusal and a gone video.
const refused = (reason = 'bot') => ({
  playabilityStatus: { status: 'LOGIN_REQUIRED', reason },
});
const gone = (reason = 'gone') => ({
  playabilityStatus: { status: 'UNPLAYABLE', reason },
});

// Sessions carry a generation, as the real provider stamps
// them: identity is the generation, not the visitor id, so a
// replacement minting the same visitor id is still a new
// session. Test visitor ids are spelled v<generation> and the
// generation defaults to that suffix; a same-id replacement
// states its new generation explicitly.
const sessionOf = (visitorId, generation) => {
  const match = /^v(\d+)$/.exec(visitorId);
  if (!match) throw new TypeError(`test visitor id must be v<generation>: ${visitorId}`);
  return { visitorId, generation: generation ?? Number(match[1]) };
};

// A session provider stub: get() serves v1, refresh() mints a
// new generation carrying refreshVisitorId() (v2 by default,
// or the old session itself when that returns null — a
// refresh that landed nowhere). onRefresh runs first, so a
// counting test can derive the next visitor id from its count.
// Both callbacks receive the refresh options, so a test can
// tell a foreground retry replacement from a background one
// (options.background) and throttle either separately.
const sessionStub = ({ refreshVisitorId = () => 'v2', onRefresh } = {}) => {
  let generation = 1;
  return {
    get: async () => sessionOf('v1', 1),
    refresh: async (old, options) => {
      if (onRefresh) onRefresh(old, options);
      const visitorId = refreshVisitorId(old, options);
      if (visitorId === null) return old;
      return { visitorId, generation: ++generation };
    },
  };
};
const makeSession = () => {
  let n = 1;
  return sessionStub({ refreshVisitorId: () => `v${++n}` });
};

// Wrap a fetchPlayer handler so every call is recorded as
// { id, name, session, signal, priorityLane } before the handler
// runs; the handler keeps the makeService stub signature.
const recordingPlayer = (handler) => {
  const calls = [];
  const fetchPlayer = async (id, client, session, options) => {
    calls.push({
      id,
      name: client.context.clientName,
      session,
      signal: options?.signal,
      priorityLane: options?.priorityLane,
    });
    return handler(id, client, session, options);
  };
  return { fetchPlayer, calls };
};

// getStreams requires a signal; tests that do not exercise
// disconnect pass none, so the harness supplies a live one.
const liveSignal = new AbortController().signal;
const withDefaultSignal = (service) => ({
  ...service,
  getStreams: (id, { signal = liveSignal } = {}) =>
    service.getStreams(id, { signal }),
});

// Harness defaults: the failure windows and budgets and the
// fetch-result cache budget are the fixed testConfig values
// (common.js), but the fetch-result cache span and entry cap
// are test-scale (60s, 100 entries), and the retry backoff
// and cooldown are zeroed; tests that exercise those pass
// their own values. A fetch-result cache at test scale with
// the fixed charge budget, for tests that only vary the span.
const makeCache = (ttlMs) =>
  createTtlCache({ ttlMs, maxEntries: 100, maxCharge: testConfig.cacheMaxCharge });
const makeService = (fetchPlayer, extra = {}) =>
  withDefaultSignal(createStreamService({
    // Like the production player client: the session resolver is
    // called when the fetch starts, and the stub receives the
    // resolved session and the production options object
    // ({ signal, priorityLane }) as its fourth argument.
    fetchPlayer: async (id, client, resolveSession, options) =>
      fetchPlayer(id, client, await resolveSession(), options),
    cache: makeCache(60_000),
    session: makeSession(),
    retryDelaysMs: [0, 0], // no real backoff in tests
    refusalCooldownMs: 0,
    failureCacheMs: testConfig.failureCacheMs,
    longFailureCacheMs: testConfig.longFailureCacheMs,
    failureCacheMaxEntries: testConfig.failureCacheMaxEntries,
    failureCacheMaxCharge: testConfig.failureCacheMaxCharge,
    ...extra,
  }));

// A source carrying both groups (video + audio) with a stated
// lifetime, for complete-set and expiry checks. Its video
// itag follows the track-source convention (137, or 248 for
// ANDROID_VR) rather than okData's per-client one.
const okBothData = (clientName, expiresInSeconds = '3600') =>
  okAnswer(
    [
      { ...videoFormat(clientName === 'ANDROID_VR' ? 'ANDROID_VR' : 'VISIONOS'), url: 'https://x.example.com/v' },
      audioFormat(),
    ],
    expiresInSeconds
  );

module.exports = {
  okData,
  videoOnlyData,
  okBothData,
  refused,
  gone,
  sessionOf,
  sessionStub,
  recordingPlayer,
  makeService,
  makeCache,
  withDefaultSignal,
};
