'use strict';
// The shared numeric spelling check: plain numeric text -- an
// optional sign, digits with an optional fraction (or a
// leading-dot fraction), and an optional exponent.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isNumericText } = require('../src/numeric');

test('plain numeric spellings are numeric text', () => {
  for (const text of ['0', '60000', '+60000', '-1', '1500.9', '5.', '.5', '6e4', '007', '1e999']) {
    assert.equal(isNumericText(text), true, text);
  }
});

test('other Number() spellings are not numeric text', () => {
  for (const text of ['', ' ', ' 60000', '60000 ', 'abc', '30m', 'NaN', 'Infinity', '0x10', '1_000', '.', '+', '1e', '1.2.3']) {
    assert.equal(isNumericText(text), false, text);
  }
});
