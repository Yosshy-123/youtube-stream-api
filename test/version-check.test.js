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

test('huge numeric components order exactly, not by float rounding', () => {
  assert.equal(
    compareSemver(
      parseSemver('99999999999999999999.0.0'),
      parseSemver('99999999999999999998.0.0')
    ),
    1
  );
  assert.equal(
    compareSemver(
      parseSemver('1.0.0-99999999999999999999'),
      parseSemver('1.0.0-99999999999999999998')
    ),
    1
  );
  assert.equal(parseSemver(1.2), null);
  assert.equal(parseSemver(undefined), null);
});

test('build metadata alone is not a version raise', () => {
  assert.equal(checkVersionBump('1.2.0', '1.2.0+build', 'someone').ok, false);
});

test('Dependabot exemption survives a maintainer branch update only for workflow-only changes', () => {
  const workflowsOnly = ['.github/workflows/ci.yml'];
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', 'maintainer', workflowsOnly).ok,
    true
  );
  assert.equal(
    checkVersionBump(
      '1.1.0',
      '1.1.0',
      'dependabot[bot]',
      'maintainer',
      [...workflowsOnly, 'src/app.js']
    ).ok,
    false
  );
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', 'maintainer', []).ok,
    false
  );
  // The exemption never covers lowering or breaking the version.
  assert.equal(
    checkVersionBump('1.1.0', '1.0.0', 'dependabot[bot]', 'dependabot[bot]').ok,
    false
  );
  assert.equal(
    checkVersionBump('1.1.0', 'oops', 'dependabot[bot]', 'dependabot[bot]').ok,
    false
  );
});

test('the CLI fails closed with a readable message on malformed input', () => {
  const { spawnSync } = require('child_process');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'version-check-'));
  try {
    const base = path.join(dir, 'base.json');
    const head = path.join(dir, 'head.json');
    fs.writeFileSync(base, '{"version":"1.1.0"}');
    fs.writeFileSync(head, 'not json');
    const script = path.join(__dirname, '..', 'scripts', 'check-version-bump.js');
    const bad = spawnSync(process.execPath, [script, base, head, 'someone'], {
      encoding: 'utf8',
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /version check failed/);
    assert.doesNotMatch(bad.stderr, /at Object|node:internal/);

    fs.writeFileSync(head, '{"version":"1.2.0"}');
    const good = spawnSync(process.execPath, [script, base, head, 'someone'], {
      encoding: 'utf8',
    });
    assert.equal(good.status, 0);
    assert.match(good.stdout, /version raised/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a Dependabot sender does not exempt changes outside .github/', () => {
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', 'dependabot[bot]', [
      '.github/workflows/ci.yml',
      'src/app.js',
    ]).ok,
    false
  );
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', 'dependabot[bot]', [
      '.github/workflows/ci.yml',
    ]).ok,
    true
  );
});
