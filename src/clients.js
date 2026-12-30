'use strict';
// Innertube clients, by role (service.js decides when each runs;
// the API contract for every returned URL is Range GET). The
// route names used across the code, and the two orders they
// appear in:
//
//   key           clientName    role
//   visionos      VISIONOS      adaptive main route; the usual
//                               track source (IOS can take that
//                               role; service.js decides).
//   android_vr    ANDROID_VR    adaptive main route, merged with
//                               VISIONOS; in current upstream
//                               responses the surround-audio
//                               source, which no other client
//                               replaces: IOS never takes over
//                               its role, and single-group
//                               completion does not restore
//                               the surround audio either.
//   ios           IOS           replacement for VISIONOS's role,
//                               and complement when the merged
//                               adaptive set misses a group.
//   ios_producer  IOS_PRODUCER  final fallback. Exact firing
//                               conditions for both are
//                               service.js's rules, stated there.
//
// Definitions below follow that role order. The merging
// order (visionos, ios, android_vr, ios_producer) is
// service.js's ROUTE_PRIORITY_ORDER and its DRC exception
// is streams.js's rule, both stated there; the
// track source above is the completeness term -- which
// route answered whole -- not the merging winner.
//
// Only clients returning adaptive format URLs directly are used;
// clients whose formats need signature deciphering are not.
//
// Every value below (client version, device, OS, user agent) is
// a fixed value sent upstream as-is. Changing any of them
// requires verifying the response format and that the returned
// URLs are still fetchable; nothing here derives one value from
// another, so a version bump alone does not update the rest.

// Locale is shared by every client. hl=en is load-bearing
// beyond the request itself: route.js's restriction
// classification matches the English reason wording this
// locale elicits. Definitions are frozen: a stray mutation
// would silently change every later request.
const defineClient = (clientIdHeader, context) =>
  Object.freeze({
    clientIdHeader,
    context: Object.freeze({ ...context, hl: 'en', gl: 'US' }),
  });
const iosClient = (clientIdHeader, clientName, clientVersion, userAgent) =>
  defineClient(clientIdHeader, {
    clientName,
    clientVersion,
    deviceMake: 'Apple',
    deviceModel: 'iPhone16,2',
    userAgent,
    osName: 'iPhone',
    osVersion: '18.3.2.22D82',
  });

module.exports = Object.freeze({
  visionos: defineClient('101', {
    clientName: 'VISIONOS',
    clientVersion: '1.02',
    deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    osName: 'visionOS',
    osVersion: '26.5.23O471',
  }),
  android_vr: defineClient('28', {
    clientName: 'ANDROID_VR',
    clientVersion: '1.65.10',
    deviceMake: 'Oculus',
    deviceModel: 'Quest 3',
    androidSdkVersion: 32,
    userAgent: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    osName: 'Android',
    osVersion: '12L',
  }),
  ios: iosClient(
    '5',
    'IOS',
    '21.02.3',
    'com.google.ios.youtube/21.02.3 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)'
  ),
  ios_producer: iosClient(
    '92',
    'IOS_PRODUCER',
    '0.147.945',
    'com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)'
  ),
});
