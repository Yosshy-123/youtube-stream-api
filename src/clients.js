'use strict';
// The Innertube clients this API uses, and why:
//
//   VISIONOS   - adaptive co-primary. Usually returns the full
//                adaptive set (144p..2160p + audio in every
//                language track, VP9/AV1/AVC) when upstream
//                offers it. Its URLs also accept a plain GET — a
//                bonus, not a requirement: the API contract is
//                Range GET.
//   ANDROID_VR - adaptive co-primary, fetched in parallel with
//                VISIONOS and merged. The only source of surround
//                audio (itag 256/258); carries the default audio track
//                only. Its URLs are range-only (plain GET: 403).
//                Without a session: LOGIN_REQUIRED.
//   IOS        - the fallback for VISIONOS's role, fetched only when
//                VISIONOS failed. Same coverage and tracks as
//                VISIONOS; its URLs are range-only.
//   IOS_PRODUCER - the final fallback, fetched only when the whole
//                adaptive side (VISIONOS, ANDROID_VR and IOS) failed.
//                H.264/mp4 only, typically up to 1080p, default
//                audio track only — a strict subset of the
//                primaries. Its URLs
//                redirect: 302 -> 206 on a Range GET, 302 -> 200 on
//                a plain GET.
//
// Every client needs the visitor session from datacenter IPs
// (LOGIN_REQUIRED without one). WEB-family clients return
// signatureCipher (slow deciphering), and TV / MWEB /
// ANDROID_TESTSUITE have answered UNPLAYABLE from this kind of
// network even with a session and a PO token.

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
  producer: {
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
  vr: {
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
