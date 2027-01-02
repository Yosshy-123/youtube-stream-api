'use strict';
// Shared harness for the service tests: stub player answers and a
// service wired with test-scale windows.

const { createStreamService } = require('../src/service');
const { createTtlCache } = require('../src/cache');
const { testConfig } = require('./common');

// The stated URL lifetime every stub answer carries unless a
// test states its own: an ordinary hour, nothing load-bearing
// about the exact value. VISIONOS and IOS share video itag
// 137, ANDROID_VR carries 248, ANDROID 300 and IOS_PRODUCER 299, so tests
// can tell those sources apart; the audio entry is shared.
const videoFormat = (clientName) => {
  // A typo'd client name must fail here, not silently
  // answer as VISIONOS and let a test pass against the
  // wrong source.
  if (!['VISIONOS', 'ANDROID_VR', 'IOS', 'ANDROID', 'IOS_PRODUCER'].includes(clientName)) {
    throw new TypeError(`unknown test client name: ${clientName}`);
  }
  const itag = clientName === 'ANDROID_VR' ? 248 : clientName === 'ANDROID' ? 300 : clientName === 'IOS_PRODUCER' ? 299 : 137;
  return {
    itag,
    mimeType: 'video/mp4; codecs="avc1.64002a"',
    url: `https://x.googlevideo.com/${itag}`,
    width: 1920, height: 1080, qualityLabel: '1080p',
  };
};
const audioFormat = () => ({
  itag: 251, mimeType: 'audio/webm; codecs="opus"', url: 'https://x.googlevideo.com/a',
  bitrate: 140_000, audioSampleRate: '48000',
  audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: true },
});
const okAnswer = (adaptiveFormats, expiresInSeconds = '3600') => ({
  playabilityStatus: { status: 'OK' },
  videoDetails: { title: 'T', lengthSeconds: '60' },
  streamingData: { expiresInSeconds, adaptiveFormats },
});
// okData below states a usable HLS manifest only on
// VISIONOS and IOS_PRODUCER; withHls / withoutHls state or
// remove one explicitly where a test needs the HLS leg of
// completeness stated otherwise. The default manifest is
// the one okData states; a stated url names which source
// supplied it.
const withHls = (data, url = 'https://x.googlevideo.com/hls.m3u8') => {
  data.streamingData.hlsManifestUrl = url;
  return data;
};
const withoutHls = (data) => {
  delete data.streamingData.hlsManifestUrl;
  return data;
};
// An ordinary OK answer: both groups present, with a stated
// lifetime when the test states one. VISIONOS and
// IOS_PRODUCER state a usable HLS manifest, as in current
// upstream responses; the other routes state none on an
// ordinary (non-live) answer, so a round whose only ok
// sources are ANDROID_VR/ANDROID/IOS is HLS-missing.
const okData = (clientName, expiresInSeconds) => {
  const data = okAnswer(
    [videoFormat(clientName), audioFormat()],
    expiresInSeconds
  );
  if (clientName === 'VISIONOS' || clientName === 'IOS_PRODUCER') {
    withHls(data);
  }
  return data;
};
// A video-only OK answer: the merged set is missing a group
// unless another source supplies audio.
const videoOnlyData = (clientName) => okAnswer([videoFormat(clientName)]);

// The playability answers the service judges most: a
// bot-wall refusal, a gone video, and an age restriction.
const playability = (status, reason) => ({ playabilityStatus: { status, reason } });
const refused = (reason = 'bot') => playability('LOGIN_REQUIRED', reason);
const gone = (reason = 'gone') => playability('UNPLAYABLE', reason);
const ageRestricted = () => playability('AGE_VERIFICATION_REQUIRED', 'age');
// The partial-refusal handler: VISIONOS refuses, every other
// route answers whole.
const visionosRefusedOthersOk = async (id, name) =>
  name === 'VISIONOS' ? refused() : okData(name);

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

// A session provider stub: get() serves the current session
// (v1 at first), refresh() mints a new generation carrying
// refreshVisitorId() (v2 by default, or the old session
// itself when that returns null — a refresh that landed
// nowhere) and makes it current, as the real provider does:
// a get() after a landed refresh serves the replacement, so
// a bug that keeps fetching with the stale session is not
// masked by the stub; refreshing an already-replaced
// session returns the replacement, minting nothing. With
// evictedBackgroundRefresh, a background refresh answers
// null instead, as the real provider does when the refused
// session was already replaced and its replacement has
// been evicted from the replacement history; the stub does
// not model that history, so the current session stands.
// onRefresh runs first, so a counting test can derive
// the next visitor id from its count.
// Both callbacks receive the refresh options, so a test can
// tell a foreground retry replacement from a background one
// (options.background) and throttle either separately.
const sessionStub = ({
  refreshVisitorId = () => 'v2',
  onRefresh,
  evictedBackgroundRefresh = false,
} = {}) => {
  let generation = 1;
  let current = sessionOf('v1');
  return {
    get: async () => current,
    refresh: async (old, options) => {
      if (onRefresh) onRefresh(old, options);
      if (options?.background && evictedBackgroundRefresh) return null;
      if (old.generation < current.generation) return current;
      const visitorId = refreshVisitorId(old, options);
      if (visitorId === null) return old;
      // Through sessionOf, so a bogus refresh id (a typo, a
      // non-v<n> spelling) fails at the stub instead of
      // minting a session no assertion can name.
      current = sessionOf(visitorId, ++generation);
      return current;
    },
  };
};
const makeSession = () => {
  let n = 1;
  return sessionStub({ refreshVisitorId: () => `v${++n}` });
};

// A session with its refreshes counted apart (refreshes):
// foreground (retry) replacements and background ones, a
// refresh with no background flag being foreground, as the
// service asks it. refreshVisitorId, when given, gets the
// tally first (to derive the next id from the foreground
// count the assertions judge), then old/options, and
// answers as sessionStub's does; omitted, v2 stands.
const countedSession = (refreshVisitorId, stubOptions = {}) => {
  const refreshes = { foreground: 0, background: 0 };
  const session = sessionStub({
    onRefresh: (old, options) => {
      if (options?.background) refreshes.background++;
      else refreshes.foreground++;
    },
    ...(refreshVisitorId
      ? { refreshVisitorId: (old, options) => refreshVisitorId(refreshes, old, options) }
      : {}),
    ...stubOptions,
  });
  return { refreshes, session };
};

// A session whose background replacement is throttled
// (lands nowhere) while the foreground retry replacement
// lands on v2.
const throttledBackgroundSession = () =>
  sessionStub({
    refreshVisitorId: (old, options) => (options?.background ? null : 'v2'),
  });

// The same session, with its refreshes counted apart.
const countedThrottledBackgroundSession = () =>
  countedSession((_, old, options) => (options?.background ? null : 'v2'));

// A session whose background replacement answers null --
// the refused session's replacement already evicted from
// the provider's history -- with its refreshes counted
// apart; the foreground retry replacement lands on v2.
const countedEvictedBackgroundSession = () =>
  countedSession(undefined, { evictedBackgroundRefresh: true });

// Wrap a fetchPlayer handler so every call is recorded as
// { name, session, priorityLane } before the handler runs;
// the handler keeps the makeService stub signature.
const recordingPlayer = (handler) => {
  const calls = [];
  const fetchPlayer = async (id, name, session, options) => {
    calls.push({
      name,
      session,
      priorityLane: options?.priorityLane,
    });
    return handler(id, name, session, options);
  };
  return { fetchPlayer, calls };
};

// getStreams requires a signal; tests that do not exercise
// disconnect pass none, so the harness supplies a live one.
const withDefaultSignal = (service) => ({
  getStreams: (id, { signal = new AbortController().signal } = {}) =>
    service.getStreams(id, { signal }),
});

// A fetch-result cache at test scale (100 entries) with the
// production charge budget, for tests that only vary the span.
const makeCache = (ttlMs) =>
  createTtlCache({ ttlMs, maxEntries: 100, maxCharge: testConfig.cacheMaxCharge });
// Harness defaults: the failure windows and budgets are the
// production testConfig values (common.js), but the
// fetch-result cache span is test-scale (60s) and the retry
// backoff and cooldown are zeroed; tests that exercise those
// pass their own values.
const makeRawService = (fetchPlayer, extra = {}) =>
  withDefaultSignal(createStreamService({
    fetchPlayer,
    cache: makeCache(60_000),
    session: makeSession(),
    retryDelaysMs: [0, 0], // no real backoff in tests
    foregroundRefreshWaitMs: testConfig.upstreamTimeoutMs,
    refusalCooldownMs: 0,
    failureCacheMs: testConfig.failureCacheMs,
    longFailureCacheMs: testConfig.longFailureCacheMs,
    failureCacheMaxEntries: testConfig.failureCacheMaxEntries,
    failureCacheMaxCharge: testConfig.failureCacheMaxCharge,
    ...extra,
  }));
// makeService is makeRawService for a stub fetchPlayer: the
// session resolver is called when the fetch starts, as with
// the production player client, and the stub receives the
// resolved session and the production options object
// ({ signal, priorityLane }) as its fourth argument. Its
// second argument is the client name alone, not the
// production client object: no stub judges any other client
// field, and the object's shape is pinned where the real
// object is handed over (the clients and player tests, and
// the route/limiter tests that pass fetchPlayer directly).
const makeService = (fetchPlayer, extra = {}) =>
  makeRawService(
    async (id, client, resolveSession, options) =>
      fetchPlayer(id, client.context.clientName, await resolveSession(), options),
    extra
  );

// A makeService recording each fetch's client name, in
// start order, into called before the handler runs; the
// handler keeps the makeService stub signature and extra
// is makeService's. called is the one array for the
// service's life, so a test may reset it with length = 0
// or poll it while fetches run. Distinct from
// recordingPlayer above, which records each call's
// session and priority lane for tests judging those.
const recordingService = (handler, extra) => {
  const called = [];
  const svc = makeService(async (id, name, session, options) => {
    called.push(name);
    return handler(id, name, session, options);
  }, extra);
  return { svc, called };
};

module.exports = {
  okAnswer,
  audioFormat,
  okData,
  videoOnlyData,
  withHls,
  withoutHls,
  refused,
  gone,
  ageRestricted,
  visionosRefusedOthersOk,
  sessionOf,
  sessionStub,
  countedSession,
  throttledBackgroundSession,
  countedThrottledBackgroundSession,
  countedEvictedBackgroundSession,
  recordingPlayer,
  recordingService,
  makeService,
  makeRawService,
  makeCache,
};
