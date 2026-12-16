'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseSemver, compareSemver, checkVersionBump } = require('../scripts/check-version-bump');

test('semver precedence follows the spec ordering', () => {
  const order = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.1',
    '1.2.0',
    '2.0.0',
  ];
  for (let i = 1; i < order.length; i++) {
    assert.equal(
      compareSemver(parseSemver(order[i - 1]), parseSemver(order[i])),
      -1,
      `${order[i - 1]} < ${order[i]}`
    );
    assert.equal(compareSemver(parseSemver(order[i]), parseSemver(order[i - 1])), 1);
  }
  // Build metadata does not affect precedence.
  assert.equal(compareSemver(parseSemver('1.2.0+build.1'), parseSemver('1.2.0+build.2')), 0);
});

test('invalid semver spellings are refused', () => {
  for (const bad of ['1.2', 'v1.2.0', '01.2.0', '1.2.0-', '1.2.0-alpha..1', '', 'latest']) {
    assert.equal(parseSemver(bad), null, bad);
  }
});

test('a pull request must raise the version above the base', () => {
  assert.equal(checkVersionBump('1.1.0', '1.2.0', 'someone').ok, true);
  assert.equal(checkVersionBump('1.1.0', '1.1.1', 'someone').ok, true);
  assert.equal(checkVersionBump('1.1.0', '1.1.0', 'someone').ok, false);
  assert.equal(checkVersionBump('1.1.0', '1.0.9', 'someone').ok, false);
  assert.equal(checkVersionBump('1.1.0', '1.1.0-rc.1', 'someone').ok, false);
  assert.equal(checkVersionBump('1.1.0', 'not-semver', 'someone').ok, false);
});

test('only Dependabot is exempt from the version bump', () => {
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', 'dependabot[bot]').ok,
    true
  );
  // A human pushing onto the Dependabot branch, or reopening the
  // pull request, loses the exemption.
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', 'maintainer').ok,
    false
  );
  assert.equal(checkVersionBump('1.1.0', '1.1.0', 'github-actions[bot]').ok, false);
  assert.equal(checkVersionBump('1.1.0', '1.1.0', undefined).ok, false);
});
