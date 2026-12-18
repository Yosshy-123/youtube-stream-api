'use strict';
// Unsigned integer text only: digits with no leading zero,
// nothing else. Number() alone would also accept spellings no
// numeric field here means -- signs, fractions, exponents,
// hex, "Infinity", the empty string, surrounding whitespace --
// so the PORT and CACHE_TTL_MS values and upstream numeric
// fields share this one spelling check.

const NUMERIC_RE = /^(0|[1-9]\d*)$/;

const isNumericText = (text) => NUMERIC_RE.test(text);

module.exports = { isNumericText };
