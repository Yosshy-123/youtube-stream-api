'use strict';
// The shared numeric spelling check: unsigned integer text only.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isNumericText } = require('../src/numeric');

test('unsigned integer spellings are numeric text', () => {
  for (const text of ['0', '60000']) {
    assert.equal(isNumericText(text), true, text);
  }
});

test('other Number() spellings are not numeric text', () => {
  for (const text of ['', ' ', ' 60000', '60000 ', '+60000', '-1', '1500.9', '5.', '.5', '6e4', '1e999', '-1e999', 'abc', '30m', '60000x', '007', '00', 'NaN', 'Infinity', '-Infinity', '0x10', '1_000', '.', '+', '1e', '1.2.3']) {
    assert.equal(isNumericText(text), false, text);
  }
});
