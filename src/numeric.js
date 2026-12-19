'use strict';
// Plain numeric text for operator-supplied environment values
// (config.js): optional sign, digits with optional fraction
// (or leading-dot fraction), optional exponent. This rejects
// spellings Number() would also accept (hex, "Infinity",
// surrounding whitespace, empty string), so a mistyped setting
// fails startup instead of being read as another value.
// Upstream values are not judged here; streams.js reads them
// as stated.

const NUMERIC_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

const isNumericText = (text) => NUMERIC_RE.test(text);

module.exports = { isNumericText };
