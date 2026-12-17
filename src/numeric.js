'use strict';
// Plain decimal number text: an optional sign, digits with an
// optional fraction (or a bare fraction), and an optional
// exponent. Surrounding whitespace is allowed. Number() alone
// would also accept spellings no numeric field here means --
// hex, "Infinity", the empty string -- so config values and
// upstream numeric fields share this one spelling check.

const NUMERIC_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

const isNumericText = (text) => NUMERIC_RE.test(text.trim());

module.exports = { isNumericText };
