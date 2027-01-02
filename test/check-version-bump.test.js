'use strict';
// Version-bump checker tests: semver parsing/precedence, the bump
// requirement and its Dependabot exemption, and log sanitizing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runSync, tempDir } = require('../test-helpers/common');
const {
  parseSemver,
  compareSemver,
  checkVersionBump,
  sanitizeForLog,
  boundedDetail,
} = require('../scripts/check-version-bump');

const script = path.join(__dirname, '..', 'scripts', 'check-version-bump.js');
const usagePattern = /usage: node scripts\/check-version-bump\.js <base-package\.json> <head-package\.json> \[author\] \[changed-files-file\]/;

// Write a fixture file (objects are JSON-encoded, strings as
// stated) and return its path.
const write = (dir, name, content) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
};

// Run the CLI over base/head package.json contents (objects are
// JSON-encoded, strings written as stated), with the author and
// changed-file list the test states. A null author states the
// two-argument form, both optionals absent.
function runCli(t, { base, head, author = 'someone', changedFiles }) {
  const dir = tempDir(t, 'check-version-bump-');
  const args = [script, write(dir, 'base.json', base), write(dir, 'head.json', head)];
  if (author !== null) args.push(author);
  if (changedFiles !== undefined) {
    args.push(changedFiles === '' ? '' : write(dir, 'changed.txt', changedFiles));
  }
  return runSync(process.execPath, args);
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
    '1.0.9',
    '1.0.10',
    '1.2.0',
    '1.9.0',
    '1.10.0',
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
  // Equal versions compare 0, prerelease identifiers
  // included: the exemption's not-lowered check and the
  // raise check both rest on where equality lands.
  // A numeric prerelease identifier precedes a non-numeric
  // one, even where plain lexical order would reverse them
  // ('-' sorts before '1').
  assert.equal(compareSemver(parseSemver('1.0.0-1'), parseSemver('1.0.0--')), -1);
  assert.equal(compareSemver(parseSemver('1.0.0--'), parseSemver('1.0.0-1')), 1);
  for (const version of ['1.0.0', '1.0.0-rc.1', '1.0.0-alpha.beta', '1.0.0-1']) {
    assert.equal(
      compareSemver(parseSemver(version), parseSemver(version)),
      0,
      `${version} == itself`
    );
  }
});

test('numeric components past the safe integer range are refused', () => {
  // As Numbers these would round and compare equal to a
  // different version, so they are not valid versions here.
  // The boundary itself is valid and still orders.
  assert.equal(parseSemver('9007199254740992.0.0'), null);
  assert.equal(parseSemver('1.9007199254740992.0'), null);
  assert.equal(parseSemver('1.0.9007199254740992'), null);
  assert.equal(parseSemver('1.0.0-9007199254740992'), null);
  assert.ok(parseSemver('9007199254740991.0.0'));
  assert.ok(parseSemver('1.0.0-9007199254740991'));
  assert.equal(
    compareSemver(parseSemver('9007199254740991.0.0'), parseSemver('9007199254740990.0.0')),
    1
  );
  assert.equal(
    compareSemver(parseSemver('1.0.0-9007199254740991'), parseSemver('1.0.0-9007199254740990')),
    1
  );
  // An alphanumeric prerelease identifier is not numeric,
  // however many digits it carries.
  assert.ok(parseSemver('1.0.0-9007199254740992a'));
  assert.equal(checkVersionBump('1.0.0', '9007199254740992.0.0', 'someone').ok, false);
});

test('invalid semver spellings are refused', () => {
  for (const bad of [
    '1.2',
    'v1.2.0',
    '01.2.0',
    '1.2.0-',
    '1.2.0-alpha..1',
    '',
    'latest',
    // No trimming or lenient reading: trailing whitespace, a
    // leading zero in a numeric prerelease identifier, and an
    // underscore in a prerelease identifier are all refused.
    '1.0.0 ',
    '1.0.0-01',
    '1.0.0-alpha_beta',
  ]) {
    assert.equal(parseSemver(bad), null, bad);
  }
  assert.equal(parseSemver(1.2), null);
  assert.equal(parseSemver(undefined), null);
  // A non-string version (an array in package.json, say) is
  // refused, not coerced to its string spelling.
  assert.equal(parseSemver(['1.9.0']), null);
});

test('a pull request must raise the version above the base', () => {
  assert.equal(checkVersionBump('1.1.0', '1.2.0', 'someone').ok, true);
  assert.equal(checkVersionBump('1.1.0', '1.1.1', 'someone').ok, true);
  for (const head of ['1.1.0', '1.0.9', '1.1.0-rc.1', 'not-semver']) {
    assert.equal(checkVersionBump('1.1.0', head, 'someone').ok, false, head);
  }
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
  // The author match is exact, not a prefix: a lookalike
  // login gets no exemption.
  assert.equal(exempt('dependabot-xxx', workflowsOnly), false);
  assert.equal(exempt(undefined, workflowsOnly), false);
  // The exemption holds only for a non-empty list whose every
  // path lives under .github/, judged as spelled: a backslash
  // spelling closes it.
  assert.equal(exempt('dependabot[bot]', [...workflowsOnly, 'src/app.js']), false);
  assert.equal(exempt('dependabot[bot]', []), false);
  assert.equal(exempt('dependabot[bot]', ['.github\\workflows\\ci.yml']), false);
  assert.equal(exempt('dependabot[bot]', ['.github']), false);
  // A carriage return (a CRLF changed-file list) is part of
  // no path GitHub reports, so it closes the exemption.
  assert.equal(exempt('dependabot[bot]', ['.github/workflows/ci.yml\r']), false);
  // Completeness is the checker's judgment: the API returns
  // at most 3000 files, so a list of 3000 lines may be
  // truncated and is never exempt, while 2999 lines under
  // .github/ still are.
  const many = (count) =>
    Array.from({ length: count }, (_, i) => `.github/workflows/w${i}.yml`);
  assert.equal(exempt('dependabot[bot]', many(2999)), true);
  assert.equal(exempt('dependabot[bot]', many(3000)), false);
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
  // leading "::" passes through as stated, so callers keep
  // unverified text off the line start.
  assert.equal(sanitizeForLog('plain\ttext'), 'plain\\u0009text');
  assert.equal(sanitizeForLog('a\u0000b\u007fc'), 'a\\u0000b\\u007fc');
  // C1 controls, the Unicode line/paragraph separators and
  // the bidi controls/marks are escaped too: none may break
  // the log line or reorder what a reader sees.
  assert.equal(
    sanitizeForLog('a\u0085b\u009fc\u2028d\u2029e\u202ef\u2066g\u200eh'),
    'a\\u0085b\\u009fc\\u2028d\\u2029e\\u202ef\\u2066g\\u200eh'
  );
  // Format characters (category Cf) and the combining
  // grapheme joiner are escaped too: the Arabic letter
  // mark, zero-width space, word joiner, BOM, soft hyphen,
  // combining grapheme joiner and tag characters are
  // named in the log instead of acting invisibly.
  assert.equal(
    sanitizeForLog('a\u061cb\u200bc\u2060d\ufeffe\u00adf\u034fg\u{e0041}h\u{e0001}i'),
    'a\\u061cb\\u200bc\\u2060d\\ufeffe\\u00adf\\u034fg\\u{e0041}h\\u{e0001}i'
  );
  assert.equal(sanitizeForLog('::error::x'), '::error::x');
  // End to end: the CLI does not echo the hostile head
  // version at all -- it prints the fixed invalid-semver
  // message on one line and still fails the check.
  const result = runCli(t, { base: { version: '1.1.0' }, head: { version: hostile } });
  assert.equal(result.status, 1);
  assert.ok(!/^::/m.test(result.stdout + result.stderr), result.stdout + result.stderr);
  assert.equal((result.stdout + result.stderr).trim().split('\n').length, 1);
  // The error path likewise: a head file whose contents are
  // the hostile string fail to parse, and the parse error
  // quoting those contents reaches the log escaped, on one
  // line, still failing the check.
  const failed = runCli(t, { base: { version: '1.1.0' }, head: `\n::error::pwned\r\n${hostile}` });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /version check failed/);
  assert.ok(failed.stderr.includes('\\u000a::error::'), failed.stderr);
  assert.ok(!/^::/m.test(failed.stdout + failed.stderr), failed.stdout + failed.stderr);
  assert.ok(!(failed.stdout + failed.stderr).includes('\u001b'), failed.stdout + failed.stderr);
  assert.equal((failed.stdout + failed.stderr).trim().split('\n').length, 1);
});

test('boundedDetail caps the sanitized text and states its full length', () => {
  // The cap and stated total count the escaped text.
  const controls = '\u0000'.repeat(100);
  assert.equal(boundedDetail(controls, 'head'),
    `${'\\u0000'.repeat(42)}\\u00 [600 chars total]`);
  assert.equal(boundedDetail(controls),
    `${sanitizeForLog(controls).slice(-256)} [600 chars total]`);
  // An astral format character escapes to nine code units.
  assert.ok(boundedDetail('\u{e0041}'.repeat(40)).endsWith(' [360 chars total]'));
  // A cut splitting a surrogate pair drops the orphan.
  assert.equal(boundedDetail(`${'x'.repeat(255)}\u{1f600}`, 'head'),
    `${'x'.repeat(255)} [257 chars total]`);
  assert.equal(boundedDetail(`\u{1f600}${'x'.repeat(255)}`),
    `${'x'.repeat(255)} [257 chars total]`);
  assert.equal(boundedDetail('plain'), 'plain');
  // A misspelled keep fails instead of silently keeping the tail.
  assert.throws(() => boundedDetail('plain', 'heda'), TypeError);
});

test('the CLI fails closed with a readable message on malformed input', (t) => {
  const bad = runCli(t, { base: { version: '1.1.0' }, head: 'not json' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /version check failed/);
  assert.doesNotMatch(bad.stderr, /at Object|node:internal/);

  const good = runCli(t, { base: { version: '1.1.0' }, head: { version: '1.2.0' } });
  assert.equal(good.status, 0);
  assert.match(good.stdout, /version raised/);

  // The two-argument form: author and changed-files are both
  // optional, so no exemption is in play and a raise passes.
  const twoArgs = runCli(t, {
    base: { version: '1.1.0' },
    head: { version: '1.2.0' },
    author: null,
  });
  assert.equal(twoArgs.status, 0, twoArgs.stderr);
  assert.match(twoArgs.stdout, /version raised/);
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
  assert.match(absent.stderr, /must be raised/);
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

test('the checker runs alone, as the version job extracts it', (t) => {
  // The version job extracts this one file from the base
  // branch and runs it with no sibling beside it, so a load
  // of a sibling module the CLI executes -- however it is
  // spelled, an awaited dynamic import or a createRequire
  // load -- has nothing to resolve there. Judged by running
  // the copy alone, the production extraction itself, not
  // by scanning load spellings: a load the CLI never
  // executes breaks nothing there and is not judged.
  const dir = tempDir(t, 'check-version-bump-alone-');
  const alone = path.join(dir, 'check-version-bump.js');
  fs.copyFileSync(script, alone);
  const base = write(dir, 'base.json', { version: '1.1.0' });
  const raised = write(dir, 'raised.json', { version: '1.2.0' });
  const same = write(dir, 'same.json', { version: '1.1.0' });
  const runAlone = (args) => runSync(process.execPath, [alone, ...args], { cwd: dir });
  // The copy alone runs each of these paths, not just
  // the raised path: a sibling load reached only on the
  // Dependabot exemption path, only when the check
  // fails, only on an invalid version, only when the
  // exemption refuses a lowered version, only in one
  // prerelease comparison branch, only on malformed
  // input, or only on a wrong argument count breaks the
  // extracted checker exactly as surely. A load on a
  // path none of these runs executes, or an unawaited
  // dynamic import, is the boundary of this judgment.
  const result = runAlone([base, raised, 'someone']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /version raised/);

  const exempt = runAlone([
    base,
    same,
    'dependabot[bot]',
    write(dir, 'changed.txt', '.github/workflows/ci.yml\n'),
  ]);
  assert.equal(exempt.status, 0, exempt.stderr);
  assert.match(exempt.stdout, /version bump not required/);

  // The exemption not holding (a file outside .github/)
  // and the plain not-raised failure, alone as well.
  const notExempt = runAlone([
    base,
    same,
    'dependabot[bot]',
    write(dir, 'changed-src.txt', 'src/app.js\n'),
  ]);
  assert.equal(notExempt.status, 1, notExempt.stderr);
  assert.match(notExempt.stderr, /must be raised/);

  const notRaised = runAlone([base, same, 'someone']);
  assert.equal(notRaised.status, 1, notRaised.stderr);
  assert.match(notRaised.stderr, /must be raised/);

  // Malformed input (the catch path) and a wrong argument
  // count (the usage path), alone as well: a sibling load
  // in either branch has nothing to resolve there.
  const malformed = runAlone([base, write(dir, 'malformed.json', 'not json'), 'someone']);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /version check failed: cannot read version from .*malformed\.json:/);
  assert.doesNotMatch(malformed.stderr, /MODULE_NOT_FOUND|at Object|node:internal/);

  const usage = runAlone([]);
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, usagePattern);
  assert.doesNotMatch(usage.stderr, /MODULE_NOT_FOUND|at Object|node:internal/);

  // A file argument of argv length: the failure
  // diagnostic quotes it twice (the read failure and the
  // underlying error), so the CLI caps the diagnostic at
  // its head -- the failure prefix stands, the tail falls
  // off, and the full sanitized length is stated -- on
  // one bounded line, alone as in the tree.
  const hugePath = `HEADMARK${'x'.repeat(5000)}TAILMARK.json`;
  const huge = runAlone([hugePath, raised, 'someone']);
  assert.equal(huge.status, 1, huge.stdout);
  assert.ok(
    huge.stderr.startsWith(
      'version check failed: cannot read version from HEADMARK'
    ),
    huge.stderr
  );
  assert.ok(!huge.stderr.includes('TAILMARK'), huge.stderr);
  assert.match(huge.stderr, / \[\d+ chars total\]\n$/);
  assert.equal(huge.stderr.trim().split('\n').length, 1);
  assert.ok(
    huge.stderr.length <= 256 + ' [00000 chars total]\n'.length,
    huge.stderr
  );

  // The remaining verdict branches, alone as well: an
  // invalid version on either side, the exemption
  // refusing a lowered version (core and prerelease),
  // and each prerelease comparison branch -- release
  // against prerelease both ways, a shorter and a longer
  // identifier list, numeric against numeric both ways,
  // numeric against alphanumeric both ways, alphanumeric
  // against alphanumeric both ways, and equal
  // prereleases exempt and not. A sibling load planted
  // in any one branch has nothing to resolve there.
  const versionFile = (name, version) =>
    write(dir, name, { version });
  const changed = write(dir, 'changed-again.txt', '.github/workflows/ci.yml\n');
  const branches = [
    // [base, head, author, changedFiles?, status, message]
    ['1.1.0', 'oops', 'someone', null, 1, /head version is not valid semver/],
    ['oops', '1.2.0', 'someone', null, 1, /base version is not valid semver/],
    ['1.1.0', '1.0.0', 'dependabot[bot]', changed, 1, /must not be lowered/],
    ['1.1.0', '1.1.0-rc.1', 'dependabot[bot]', changed, 1, /must not be lowered/],
    ['1.1.0-rc.1', '1.1.0', 'someone', null, 0, /version raised/],
    ['1.0.0-alpha.1', '1.0.0-alpha', 'someone', null, 1, /must be raised/],
    ['1.0.0-alpha', '1.0.0-alpha.1', 'someone', null, 0, /version raised/],
    ['1.0.0-alpha.2', '1.0.0-alpha.1', 'someone', null, 1, /must be raised/],
    ['1.0.0-alpha.1', '1.0.0-alpha.2', 'someone', null, 0, /version raised/],
    ['1.0.0-alpha.beta', '1.0.0-alpha.1', 'someone', null, 1, /must be raised/],
    ['1.0.0-alpha.1', '1.0.0-alpha.beta', 'someone', null, 0, /version raised/],
    ['1.0.0-beta', '1.0.0-alpha', 'someone', null, 1, /must be raised/],
    ['1.0.0-alpha', '1.0.0-beta', 'someone', null, 0, /version raised/],
    ['1.1.0-rc.1', '1.1.0-rc.1', 'dependabot[bot]', changed, 0, /not required/],
    ['1.1.0', '1.2.0', 'dependabot[bot]', changed, 0, /version raised/],
    ['1.1.0-rc.1', '1.1.0-rc.1', 'someone', null, 1, /must be raised/],
  ];
  branches.forEach(([baseVersion, headVersion, author, files, status, message], index) => {
    const args = [
      versionFile(`branch-${index}-base.json`, baseVersion),
      versionFile(`branch-${index}-head.json`, headVersion),
      author,
    ];
    if (files) args.push(files);
    const branch = runAlone(args);
    assert.equal(
      branch.status,
      status,
      `${baseVersion} -> ${headVersion} (${author}): ${branch.stdout} ${branch.stderr}`
    );
    assert.match(status === 0 ? branch.stdout : branch.stderr, message);
    assert.doesNotMatch(branch.stderr, /MODULE_NOT_FOUND|at Object|node:internal/);
  });
});

test('the CLI refuses a wrong argument count with usage', (t) => {
  for (const args of [[], ['only-base']]) {
    const result = runSync(process.execPath, [script, ...args]);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.match(result.stderr, usagePattern);
  }
  // An extra argument beside a valid, passing check: usage
  // alone, not the passing verdict.
  const dir = tempDir(t, 'check-version-bump-usage-');
  const result = runSync(process.execPath, [
    script,
    write(dir, 'base.json', '{"version":"1.0.0"}'),
    write(dir, 'head.json', '{"version":"1.0.1"}'),
    'someone',
    write(dir, 'changed.txt', 'src/app.js\n'),
    'extra',
  ]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(
    result.stderr,
    'usage: node scripts/check-version-bump.js <base-package.json> <head-package.json> [author] [changed-files-file]\n'
  );
});
