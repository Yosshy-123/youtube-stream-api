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
} = require('../scripts/check-version-bump');

const script = path.join(__dirname, '..', 'scripts', 'check-version-bump.js');

// Run the CLI over base/head package.json contents (objects are
// JSON-encoded, strings written as stated), with the author and
// changed-file list the test states.
function runCli(t, { base, head, author = 'someone', changedFiles }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-version-bump-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, content) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  };
  const args = [script, write('base.json', base), write('head.json', head), author];
  if (changedFiles !== undefined) {
    args.push(changedFiles === '' ? '' : write('changed.txt', changedFiles));
  }
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env: childEnv(),
    timeout: 10_000,
  });
}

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

test('huge numeric components compare exactly, past the safe integer range', () => {
  // As Numbers these pairs would round to the same value.
  assert.equal(
    compareSemver(parseSemver('9007199254740993.0.0'), parseSemver('9007199254740992.0.0')),
    1
  );
  assert.equal(
    compareSemver(
      parseSemver('1.0.0-100000000000000000000'),
      parseSemver('1.0.0-99999999999999999999')
    ),
    1
  );
  assert.equal(checkVersionBump('9007199254740992.0.0', '9007199254740993.0.0', 'someone').ok, true);
});

test('invalid semver spellings are refused', () => {
  for (const bad of ['1.2', 'v1.2.0', '01.2.0', '1.2.0-', '1.2.0-alpha..1', '', 'latest']) {
    assert.equal(parseSemver(bad), null, bad);
  }
  assert.equal(parseSemver(1.2), null);
  assert.equal(parseSemver(undefined), null);
});

test('a pull request must raise the version above the base', () => {
  assert.equal(checkVersionBump('1.1.0', '1.2.0', 'someone').ok, true);
  assert.equal(checkVersionBump('1.1.0', '1.1.1', 'someone').ok, true);
  assert.equal(checkVersionBump('1.1.0', '1.1.0', 'someone').ok, false);
  assert.equal(checkVersionBump('1.1.0', '1.0.9', 'someone').ok, false);
  assert.equal(checkVersionBump('1.1.0', '1.1.0-rc.1', 'someone').ok, false);
  assert.equal(checkVersionBump('1.1.0', 'not-semver', 'someone').ok, false);
});

test('build metadata is refused outright, not merely not a raise', () => {
  assert.equal(parseSemver('1.2.0+build'), null);
  assert.equal(parseSemver('1.2.0-rc.1+build.5'), null);
  assert.equal(checkVersionBump('1.2.0', '1.2.0+build', 'someone').ok, false);
  assert.equal(checkVersionBump('1.2.0', '1.3.0+build', 'someone').ok, false);
  assert.equal(checkVersionBump('1.2.0+build', '1.3.0', 'someone').ok, false);
  // Even the Dependabot exemption does not carry it.
  assert.equal(
    checkVersionBump('1.2.0', '1.2.0+build', 'dependabot[bot]', ['.github/workflows/ci.yml']).ok,
    false
  );
});

test('only Dependabot, changing only .github/, is exempt from the version bump', () => {
  const workflowsOnly = ['.github/workflows/ci.yml'];
  const exempt = (author, files, head = '1.1.0') =>
    checkVersionBump('1.1.0', head, author, files).ok;
  assert.equal(exempt('dependabot[bot]', workflowsOnly), true);
  // Without a changed-file list there is no exemption, and no
  // other author gets one.
  assert.equal(exempt('dependabot[bot]', undefined), false);
  assert.equal(exempt('github-actions[bot]', workflowsOnly), false);
  assert.equal(exempt(undefined, workflowsOnly), false);
  // The exemption holds only for a non-empty list whose every
  // path lives under .github/, judged as spelled: a "./" prefix
  // or a backslash spelling closes it.
  assert.equal(exempt('dependabot[bot]', [...workflowsOnly, 'src/app.js']), false);
  assert.equal(exempt('dependabot[bot]', []), false);
  assert.equal(exempt('dependabot[bot]', ['./.github/workflows/ci.yml']), false);
  assert.equal(exempt('dependabot[bot]', ['.github\\workflows\\ci.yml']), false);
  assert.equal(exempt('dependabot[bot]', ['.github']), false);
  // The exemption never covers lowering or breaking the version.
  assert.equal(exempt('dependabot[bot]', workflowsOnly, '1.0.0'), false);
  assert.equal(exempt('dependabot[bot]', workflowsOnly, 'oops'), false);
});

test('unverified strings cannot inject a workflow command into the log', (t) => {
  const hostile = '1.0.0\n::error::pwned\r\n::set-output name=x::y\u001b[31m';
  const sanitized = sanitizeForLog(hostile);
  assert.ok(!/[\r\n]/.test(sanitized), sanitized);
  assert.ok(!sanitized.includes('\u001b'), sanitized);
  // Every C0 control and DEL is escaped, tab included; a
  // leading "::" passes through as stated (it is inert once
  // the line cannot be broken).
  assert.equal(sanitizeForLog('plain\ttext'), 'plain\\u0009text');
  assert.equal(sanitizeForLog('a\u0000b\u007fc'), 'a\\u0000b\\u007fc');
  assert.equal(sanitizeForLog('::error::x'), '::error::x');
  // End to end: the CLI prints the hostile head version escaped,
  // on one line, and still fails the check.
  const result = runCli(t, { base: { version: '1.1.0' }, head: { version: hostile } });
  assert.equal(result.status, 1);
  assert.ok(!/^::/m.test(result.stdout + result.stderr), result.stdout + result.stderr);
  assert.equal((result.stdout + result.stderr).trim().split('\n').length, 1);
});

test('the CLI fails closed with a readable message on malformed input', (t) => {
  const bad = runCli(t, { base: { version: '1.1.0' }, head: 'not json' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /version check failed/);
  assert.doesNotMatch(bad.stderr, /at Object|node:internal/);

  const good = runCli(t, { base: { version: '1.1.0' }, head: { version: '1.2.0' } });
  assert.equal(good.status, 0);
  assert.match(good.stdout, /version raised/);
});

test('an empty changed-files argument is not an absent one', (t) => {
  // Absent: no exemption, so the version must rise. Given as
  // an empty string (an unset shell variable, say): it names no
  // file, and the CLI fails closed.
  const absent = runCli(t, {
    base: { version: '1.1.0' },
    head: { version: '1.1.0' },
    author: 'dependabot[bot]',
  });
  assert.equal(absent.status, 1);
  assert.match(absent.stdout, /must be raised/);
  const empty = runCli(t, {
    base: { version: '1.1.0' },
    head: { version: '1.1.0' },
    author: 'dependabot[bot]',
    changedFiles: '',
  });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /version check failed/);
  assert.doesNotMatch(empty.stdout, /not required/);
});

test('the CLI refuses a wrong argument count with usage', () => {
  for (const args of [[], ['only-base'], ['a', 'b', 'c', 'd', 'e']]) {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: childEnv(),
      timeout: 10_000,
    });
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.match(
      result.stderr,
      /usage: node scripts\/check-version-bump\.js <base> <head> \[author\] \[changed-files\]/
    );
  }
});
