'use strict';
// Version-bump checker tests: semver parsing/precedence, the bump
// requirement and its Dependabot exemption, and log sanitizing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { childEnv } = require('../test-helpers/common');
const {
  parseSemver,
  compareSemver,
  checkVersionBump,
  sanitizeForLog,
  stripBom,
} = require('../scripts/check-version-bump');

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
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', ['.github/workflows/ci.yml']).ok,
    true
  );
  // Without a changed-file list there is no exemption, and no
  // other author gets one.
  assert.equal(checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]').ok, false);
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'github-actions[bot]', ['.github/workflows/ci.yml']).ok,
    false
  );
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

test('build metadata is refused outright, not merely not a raise', () => {
  assert.equal(parseSemver('1.2.0+build'), null);
  assert.equal(parseSemver('1.2.0-rc.1+build.5'), null);
  assert.equal(checkVersionBump('1.2.0', '1.2.0+build', 'someone').ok, false);
  assert.equal(checkVersionBump('1.2.0', '1.3.0+build', 'someone').ok, false);
  assert.equal(checkVersionBump('1.2.0+build', '1.3.0', 'someone').ok, false);
  // Even the Dependabot exemption does not carry it.
  assert.equal(
    checkVersionBump('1.2.0', '1.2.0+build', 'dependabot[bot]', 'dependabot[bot]').ok,
    false
  );
});

test('versions longer than 249 characters are refused', () => {
  // 249 + the tag's "v" + git's ".lock" lock-file suffix stays
  // inside a 255-byte path component.
  const atLimit = `1.0.0-${'a'.repeat(243)}`;
  assert.equal(atLimit.length, 249);
  assert.notEqual(parseSemver(atLimit), null);
  assert.equal(parseSemver(`${atLimit}a`), null);
  assert.equal(checkVersionBump('1.0.0', `${atLimit}a`, 'someone').ok, false);
});

test('a version ending in .lock is refused in any letter case', () => {
  for (const bad of ['1.0.0-alpha.lock', '1.0.0-alpha.LOCK', '1.0.0-alpha.Lock', '1.0.0-rc.1.lock']) {
    assert.equal(parseSemver(bad), null, bad);
    assert.equal(checkVersionBump('0.9.0', bad, 'someone').ok, false, bad);
  }
  // ".lock" anywhere but the end, and a longer final identifier
  // merely starting with it, name ordinary prereleases.
  assert.notEqual(parseSemver('1.0.0-lock.alpha'), null);
  assert.notEqual(parseSemver('1.0.0-alpha.lockfile'), null);
  assert.notEqual(parseSemver('1.0.0-alpha.xlock'), null);
});

test('unverified strings cannot inject a workflow command into the log', () => {
  const hostile = '1.0.0\n::error::pwned\r\n::set-output name=x::y\u001b[31m';
  const sanitized = sanitizeForLog(hostile);
  assert.ok(!/[\r\n]/.test(sanitized), sanitized);
  assert.ok(!sanitized.includes('\u001b'), sanitized);
  assert.equal(sanitizeForLog('plain\ttext'), 'plain text');
  // End to end: the CLI prints the hostile head version escaped,
  // on one line, and still fails the check.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-version-bump-hostile-'));
  try {
    const base = path.join(dir, 'base.json');
    const head = path.join(dir, 'head.json');
    fs.writeFileSync(base, '{"version":"1.1.0"}');
    fs.writeFileSync(head, JSON.stringify({ version: hostile }));
    const script = path.join(__dirname, '..', 'scripts', 'check-version-bump.js');
    const result = spawnSync(process.execPath, [script, base, head, 'someone'], {
      encoding: 'utf8',
      env: childEnv(),
      timeout: 10_000,
    });
    assert.equal(result.status, 1);
    assert.ok(!/^::/m.test(result.stdout + result.stderr), result.stdout + result.stderr);
    assert.equal((result.stdout + result.stderr).trim().split('\n').length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Dependabot exemption holds only for workflow-only changes', () => {
  const workflowsOnly = ['.github/workflows/ci.yml'];
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', workflowsOnly).ok,
    true
  );
  assert.equal(
    checkVersionBump(
      '1.1.0',
      '1.1.0',
      'dependabot[bot]',
      [...workflowsOnly, 'src/app.js']
    ).ok,
    false
  );
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', []).ok,
    false
  );
  // The exemption never covers lowering or breaking the version.
  assert.equal(
    checkVersionBump('1.1.0', '1.0.0', 'dependabot[bot]', workflowsOnly).ok,
    false
  );
  assert.equal(
    checkVersionBump('1.1.0', 'oops', 'dependabot[bot]', workflowsOnly).ok,
    false
  );
});

test('the CLI fails closed with a readable message on malformed input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-version-bump-'));
  try {
    const base = path.join(dir, 'base.json');
    const head = path.join(dir, 'head.json');
    fs.writeFileSync(base, '{"version":"1.1.0"}');
    fs.writeFileSync(head, 'not json');
    const script = path.join(__dirname, '..', 'scripts', 'check-version-bump.js');
    const bad = spawnSync(process.execPath, [script, base, head, 'someone'], {
      encoding: 'utf8',
      env: childEnv(),
      timeout: 10_000,
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /version check failed/);
    assert.doesNotMatch(bad.stderr, /at Object|node:internal/);

    fs.writeFileSync(head, '{"version":"1.2.0"}');
    const good = spawnSync(process.execPath, [script, base, head, 'someone'], {
      encoding: 'utf8',
      env: childEnv(),
      timeout: 10_000,
    });
    assert.equal(good.status, 0);
    assert.match(good.stdout, /version raised/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('changes outside .github/ close the Dependabot exemption', () => {
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', [
      '.github/workflows/ci.yml',
      'src/app.js',
    ]).ok,
    false
  );
  assert.equal(
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', [
      '.github/workflows/ci.yml',
    ]).ok,
    true
  );
});

test('changed paths are normalized before the .github/ exemption is judged', () => {
  const exempt = (files) =>
    checkVersionBump('1.1.0', '1.1.0', 'dependabot[bot]', files).ok;
  assert.equal(exempt(['.github/workflows/ci.yml']), true);
  assert.equal(exempt(['./.github/workflows/ci.yml']), true);
  assert.equal(exempt(['.github//workflows/ci.yml']), true);
  assert.equal(exempt(['.github/workflows/../dependabot.yml']), true);
  // Escaping .github/ after normalization closes the exemption,
  // however the path is spelled.
  assert.equal(exempt(['.github/../src/app.js']), false);
  assert.equal(exempt(['.github/workflows/../../src/app.js']), false);
  assert.equal(exempt(['../.github/workflows/ci.yml']), false);
  assert.equal(exempt(['/.github/workflows/ci.yml']), false);
  assert.equal(exempt(['.github\\workflows\\ci.yml']), false);
  assert.equal(exempt(['.github']), false);
  assert.equal(exempt(['.github/']), false);
  assert.equal(exempt(['.github/workflows/ci.yml', '.github/../package.json']), false);
  assert.equal(exempt(['changed-file-list-truncated']), false);
});

test('the CLI tolerates a UTF-8 BOM in package.json and the changed-file list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-version-bump-bom-'));
  try {
    const base = path.join(dir, 'base.json');
    const head = path.join(dir, 'head.json');
    const changed = path.join(dir, 'changed.txt');
    fs.writeFileSync(base, '\uFEFF{"version":"1.1.0"}');
    fs.writeFileSync(head, '\uFEFF{"version":"1.1.0"}');
    fs.writeFileSync(changed, '\uFEFF.github/workflows/ci.yml\r\n');
    const script = path.join(__dirname, '..', 'scripts', 'check-version-bump.js');
    const result = spawnSync(
      process.execPath,
      [script, base, head, 'dependabot[bot]', changed],
      { encoding: 'utf8', env: childEnv(), timeout: 10_000 }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Dependabot/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stripBom drops exactly one leading BOM', () => {
  assert.equal(stripBom('\uFEFF{"version":"1.0.0"}'), '{"version":"1.0.0"}');
  assert.equal(stripBom('\uFEFF\uFEFFx'), '\uFEFFx');
  assert.equal(stripBom('x'), 'x');
  assert.equal(stripBom(''), '');
});

test('an empty changed-files argument is not an absent one', () => {
  // Absent: no exemption, so the version must rise. Given as
  // an empty string (an unset shell variable, say): it names no
  // file, and the CLI fails closed.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-version-bump-empty-arg-'));
  try {
    const base = path.join(dir, 'base.json');
    const head = path.join(dir, 'head.json');
    fs.writeFileSync(base, '{"version":"1.1.0"}');
    fs.writeFileSync(head, '{"version":"1.1.0"}');
    const script = path.join(__dirname, '..', 'scripts', 'check-version-bump.js');
    const absent = spawnSync(
      process.execPath,
      [script, base, head, 'dependabot[bot]'],
      { encoding: 'utf8', env: childEnv(), timeout: 10_000 }
    );
    assert.equal(absent.status, 1);
    assert.match(absent.stdout, /must be raised/);
    const empty = spawnSync(
      process.execPath,
      [script, base, head, 'dependabot[bot]', ''],
      { encoding: 'utf8', env: childEnv(), timeout: 10_000 }
    );
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /version check failed/);
    assert.doesNotMatch(empty.stdout, /not required/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an extra CLI argument fails instead of being ignored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-version-bump-extra-arg-'));
  try {
    const base = path.join(dir, 'base.json');
    const head = path.join(dir, 'head.json');
    fs.writeFileSync(base, '{"version":"1.1.0"}');
    fs.writeFileSync(head, '{"version":"1.2.0"}');
    const script = path.join(__dirname, '..', 'scripts', 'check-version-bump.js');
    const result = spawnSync(
      process.execPath,
      [script, base, head, 'someone', 'changed.txt', 'extra'],
      { encoding: 'utf8', env: childEnv(), timeout: 10_000 }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /usage: node scripts\/check-version-bump\.js/);
    assert.doesNotMatch(result.stdout, /version raised/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
