'use strict';
// The Innertube clients this API uses, chosen for the coverage each
// adds (the API contract for every URL is Range GET):
//
//   VISIONOS     - adaptive co-primary; the track-complete source,
//                  usually the full adaptive set with audio in
//                  every language track.
//   ANDROID_VR   - adaptive co-primary, fetched in parallel with
//                  VISIONOS and merged; the only source of surround
//                  audio (itag 256/258), default audio track only.
//   IOS          - fallback for VISIONOS's role, fetched only when
//                  VISIONOS failed; same coverage and tracks.
//   IOS_PRODUCER - final fallback, fetched only when the whole
//                  adaptive side failed. Generally the narrowest
//                  set (H.264/mp4 only, typically up to 1080p,
//                  default audio track only), not a guaranteed
//                  subset of what the primaries would have given.
//
// Every fetch carries the visitor session when one is available
// (session-less fetches happen only when none is), as the
// session is part of the bot-wall defence. Only clients that
// return adaptive format URLs directly are used: clients whose
// formats need signature deciphering are not.

// Locale is shared by every client; defined once here so a client
// entry only carries what makes it distinct.
const withLocale = (context) => ({ ...context, hl: 'en', gl: 'US' });

module.exports = {
  visionos: {
    clientIdHeader: '101', // VISIONOS
    context: withLocale({
      clientName: 'VISIONOS',
      clientVersion: '1.02',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
      osName: 'visionOS',
      osVersion: '26.5.23O471',
    }),
  },
  ios: {
    clientIdHeader: '5', // IOS
    context: withLocale({
      clientName: 'IOS',
      clientVersion: '21.02.3',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      userAgent: 'com.google.ios.youtube/21.02.3 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
    }),
  },
  ios_producer: {
    clientIdHeader: '92', // IOS_PRODUCER
    context: withLocale({
      clientName: 'IOS_PRODUCER',
      clientVersion: '0.147.945',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      userAgent: 'com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
    }),
  },
  android_vr: {
    clientIdHeader: '28', // ANDROID_VR
    context: withLocale({
      clientName: 'ANDROID_VR',
      clientVersion: '1.65.10',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      androidSdkVersion: 32,
      userAgent: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
      osName: 'Android',
      osVersion: '12L',
    }),
  },
};
