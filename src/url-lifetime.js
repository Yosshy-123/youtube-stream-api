'use strict';
// Stream URLs live about 21540s. A source claiming a longer life
// is an invalid-lifetime failure (streams.js), and a cache TTL
// longer than that would only serve dead URLs, so the configured
// TTL ceiling derives from the same bound (config.js).

const MAX_STREAM_URL_LIFETIME_SECONDS = 21_540;

module.exports = { MAX_STREAM_URL_LIFETIME_SECONDS };
