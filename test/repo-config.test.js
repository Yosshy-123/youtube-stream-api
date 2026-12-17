'use strict';
// Textual guards for configuration no runtime code exercises:
// package.json, .gitignore, the workflows, Dependabot and release
// notes, the documentation's links and stated constants, plus
// the maxHeaderSize pin in the upstream fetches. A casual edit
// must not quietly drop what automation relies on.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// The YAML block starting at `indent + name + ':'`, up to the
// next key at the same indent (comments and blank lines at that
// indent do not end it). Slicing by a fixed following key would
// break when blocks are reordered or another block is added.
const block = (text, indent, name) => {
  const start = text.indexOf(`\n${indent}${name}:`);
  assert.notEqual(start, -1, `${name} block must exist`);
  const rest = text.slice(start + 1);
  const next = rest.search(new RegExp(`\\n${indent}(?![\\s#])\\S`));
  return next === -1 ? rest : rest.slice(0, next);
};

test('package.json is private and carries no dependencies at all', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.private, true);
  // Private and never published: no files allowlist to drift
  // out of date, and main names the real entry point.
  assert.equal(pkg.files, undefined);
  assert.equal(pkg.main, 'server.js');
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
    'bundledDependencies',
    'bundleDependencies',
  ]) {
    assert.equal(pkg[field], undefined, `package.json must not declare ${field}`);
  }
});

test('.gitignore covers environment files, logs and generated artifacts', () => {
  const lines = read('.gitignore').split(/\r?\n/);
  for (const entry of [
    '.env*',
    '*.log',
    'node_modules/',
    'coverage/',
    '*.tgz',
    'lcov.info',
    '.nyc_output/',
    '.DS_Store',
    'Thumbs.db',
  ]) {
    assert.ok(lines.includes(entry), `.gitignore must ignore ${entry}`);
  }
  // The one negation re-includes the example file only. Any
  // other negation (say !.env) would quietly un-ignore a file
  // the entries above exist to keep out.
  assert.deepEqual(
    lines.filter((line) => line.startsWith('!')),
    ['!.env.example'],
    '.gitignore negations must be exactly !.env.example'
  );
});

test('release notes exclude Dependabot pull requests', () => {
  const release = read('.github/release.yml');
  assert.match(release, /exclude:\s*\n\s+authors:\s*\n\s+- dependabot\[bot\]/);
});

test('release notes categories and their labels are pinned exactly', () => {
  const release = read('.github/release.yml');
  // A renamed label silently moves its pull requests into the
  // catch-all category; the headings, the label names and
  // their order are the grouping, so all of it is pinned.
  assert.ok(
    release.includes(
      [
        '    - title: Features',
        '      labels:',
        '        - feature',
        '        - enhancement',
        '    - title: Fixes',
        '      labels:',
        '        - fix',
        '        - bug',
        '    - title: Other Changes',
        '      labels:',
        "        - '*'",
        '',
      ].join('\n')
    ),
    'release.yml categories must be Features/Fixes/Other Changes with their pinned labels'
  );
  assert.equal((release.match(/^ {4}- title:/gm) || []).length, 3);
  assert.equal((release.match(/^ {8}- /gm) || []).length, 5, 'exactly five category labels');
});

test('the version job fails closed and keeps the token out of the checker step', () => {
  const ci = read('.github/workflows/ci.yml');
  // No bootstrap fallback to the pull request's own checker.
  assert.doesNotMatch(ci, /checker="scripts\/check-version-bump\.js"/);
  assert.match(ci, /refusing to judge this pull request with its own copy/);
  // GH_TOKEN is set for the fetch step and the release job only:
  // the checker step that follows must not receive it.
  assert.equal(ci.split('GH_TOKEN:').length - 1, 2);
  const version = block(ci, '  ', 'version');
  const checkerStep = version.slice(version.indexOf('Compare package.json version'));
  assert.doesNotMatch(checkerStep, /GH_TOKEN/);
});

test('the release job runs on push, dispatch and schedule, serialized', () => {
  const ci = read('.github/workflows/ci.yml');
  const release = block(ci, '  ', 'release');
  assert.match(release, /github\.event_name == 'push'/);
  assert.match(release, /github\.event_name == 'workflow_dispatch'/);
  assert.match(release, /github\.event_name == 'schedule'/);
  assert.match(release, /github\.ref == 'refs\/heads\/main'/);
  // Job-level concurrency serializes the release step across
  // the three events without cancelling one in progress, while
  // the workflow-level schedule group stays separate.
  assert.match(release, /concurrency:\s*\n\s+group:.*-release-/);
  assert.match(release, /cancel-in-progress: false/);
});

test('upstream fetches pin maxHeaderSize instead of inheriting the runtime setting', () => {
  for (const rel of ['src/player.js', 'src/session.js']) {
    assert.match(read(rel), /maxHeaderSize: 16_384/, `${rel} must pin maxHeaderSize`);
  }
});

test('both workflows give the weekly schedule its own concurrency group', () => {
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    assert.match(
      read(rel),
      /group:.*github\.event_name == 'schedule' && '-schedule'/,
      `${rel} must separate the schedule concurrency group`
    );
  }
});

test('both workflows keep their weekly schedule trigger', () => {
  // In ci.yml the schedule is also the release-recovery path
  // (it creates any missing releases); in codeql.yml it is the
  // periodic re-scan. Either way, losing the trigger or its
  // cron line would retire it while push runs stayed green.
  // The cron values themselves are pinned too: a value that
  // quietly stops being weekly (or moves the two runs onto
  // each other) is the same retirement in slow motion.
  for (const [rel, cron] of [
    ['.github/workflows/ci.yml', '17 3 * * 1'],
    ['.github/workflows/codeql.yml', '43 4 * * 1'],
  ]) {
    const text = read(rel);
    assert.ok(
      text.includes(`  schedule:\n    - cron: '${cron}'\n`),
      `${rel} must keep its weekly schedule trigger at ${cron}`
    );
    assert.equal((text.match(/- cron:/g) || []).length, 1, `${rel} has exactly one cron line`);
  }
});

test('the release job keeps its gate, write permission and full history', () => {
  const ci = read('.github/workflows/ci.yml');
  const release = block(ci, '  ', 'release');
  // Releases wait for the whole matrix and the coverage gate,
  // not for whichever job happens to finish first.
  assert.match(release, /^ {4}needs: \[test, coverage\]$/m);
  // Creating tags and releases is the one write this workflow
  // performs; the job-level permission is what grants it.
  assert.match(release, /^ {4}permissions:\s*\n {6}contents: write$/m);
  // The release script scans the whole version history, so the
  // checkout must not be shallow.
  assert.match(release, /^ {10}fetch-depth: 0$/m);
});

test('dependabot updates actions weekly, codeql-action grouped whole and first', () => {
  // Reading the file is itself the guard against the config
  // being moved or deleted: read() throws, and the test goes
  // red instead of Dependabot silently stopping.
  const dependabot = read('.github/dependabot.yml');
  assert.match(dependabot, /^version: 2$/m);
  assert.equal(dependabot.split('package-ecosystem:').length - 1, 1);
  assert.match(dependabot, /^ {2}- package-ecosystem: github-actions$/m);
  assert.match(dependabot, /^ {4}directory: \/$/m);
  assert.match(dependabot, /^ {4}schedule:\s*\n {6}interval: weekly$/m);
  assert.match(dependabot, /^ {4}cooldown:\s*\n {6}default-days: 7$/m);
  assert.match(dependabot, /^ {4}open-pull-requests-limit: 5$/m);
  // No ignore list: an ignored action stops receiving updates
  // silently, pin and all, while every check stays green.
  assert.doesNotMatch(dependabot, /^\s+ignore:/m, 'dependabot must not ignore any update');
  // codeql-action's init and analyze move together, major bumps
  // included, so their group is defined before the catch-all
  // actions group (which excludes majors): defined after it, or
  // without major, a codeql-action major update splits into one
  // pull request per action and neither merges alone.
  const groupsAt = dependabot.indexOf('\n    groups:');
  const codeqlAt = dependabot.indexOf('\n      codeql-action:');
  const securityAt = dependabot.indexOf('\n      codeql-action-security:');
  const actionsAt = dependabot.indexOf('\n      actions:');
  assert.ok(groupsAt !== -1 && codeqlAt > groupsAt, 'codeql-action group must be defined');
  assert.ok(actionsAt > codeqlAt, 'codeql-action group must precede the actions group');
  assert.ok(
    securityAt > codeqlAt && actionsAt > securityAt,
    'codeql-action-security group must sit between codeql-action and actions'
  );
  const codeql = block(dependabot, '      ', 'codeql-action');
  assert.match(codeql, /^ {8}patterns:\s*\n {10}- 'github\/codeql-action\/\*'$/m);
  assert.match(
    codeql,
    /^ {8}update-types:\s*\n {10}- major\s*\n {10}- minor\s*\n {10}- patch$/m
  );
  // Groups default to version updates only, so the pairing
  // needs its own security-updates group.
  const security = block(dependabot, '      ', 'codeql-action-security');
  assert.match(security, /^ {8}applies-to: security-updates$/m);
  assert.match(security, /^ {8}patterns:\s*\n {10}- 'github\/codeql-action\/\*'$/m);
  const actions = block(dependabot, '      ', 'actions');
  assert.match(actions, /^ {8}patterns:\s*\n {10}- '\*'$/m);
  assert.match(actions, /^ {8}update-types:\s*\n {10}- minor\s*\n {10}- patch$/m);
  assert.doesNotMatch(actions, /^ {10}- major$/m);
});

test('job-level permissions are pinned for every job', () => {
  const ci = read('.github/workflows/ci.yml');
  // test and coverage carry no job-level permissions: they
  // inherit the workflow's contents: read, and a job-level
  // block added there could only widen what a test run's
  // token may do.
  for (const job of ['test', 'coverage']) {
    assert.doesNotMatch(
      block(ci, '  ', job),
      /^ {4}permissions:/m,
      `${job} must not carry job-level permissions`
    );
  }
  // The gate only reads the needs results; it holds none.
  assert.match(block(ci, '  ', 'gate'), /^ {4}permissions: \{\}$/m);
  // version reads the base branch and the pull request's file
  // list, nothing more; release writes contents, nothing
  // more. Each block is pinned whole, steps line included, so
  // an added permission cannot hide under the pinned one.
  assert.match(
    block(ci, '  ', 'version'),
    /^ {4}permissions:\n {6}contents: read\n {6}pull-requests: read\n {4}steps:$/m
  );
  assert.match(
    block(ci, '  ', 'release'),
    /^ {4}permissions:\n {6}contents: write\n {4}steps:$/m
  );
  // Exactly those three job-level blocks exist in the file.
  assert.equal((ci.match(/^ {4}permissions:/gm) || []).length, 3);
  // The CodeQL job likewise inherits its workflow-level block.
  assert.doesNotMatch(
    block(read('.github/workflows/codeql.yml'), '  ', 'analyze'),
    /^ {4}permissions:/m,
    'analyze must not carry job-level permissions'
  );
});

test('package.json scripts are pinned exactly, and CI runs node directly', () => {
  const pkg = JSON.parse(read('package.json'));
  // The scripts are the local spelling of the gates; pinning
  // them whole keeps a script edit from quietly redefining a
  // gate, and the workflow must run the same commands through
  // node directly — never through these scripts, which a pull
  // request could otherwise redefine to pass itself.
  assert.deepEqual(pkg.scripts, {
    start: 'node server.js',
    // --test-timeout bounds every test at a minute (supported
    // since Node 20.11/21.2, so every matrix Node has it): a
    // hung test fails as itself instead of eating the job's
    // whole timeout.
    test: 'node --test --test-timeout=60000',
    'test:coverage':
      'node --test --test-timeout=60000 --experimental-test-coverage --test-coverage-lines=98.5 --test-coverage-branches=94 --test-coverage-functions=94.5',
    check: 'node scripts/check-syntax.js',
  });
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /^ {6}- run: node scripts\/check-syntax\.js$/m);
  assert.equal(ci.split(`run: ${pkg.scripts.test}\n`).length - 1, 1);
  // The coverage command runs in the coverage job and on the
  // newest-Node matrix leg, spelled identically both times.
  assert.equal(ci.split(`run: ${pkg.scripts['test:coverage']}`).length - 1, 2);
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    assert.doesNotMatch(read(rel), /\bnpm (run|test)\b/, `${rel} must not gate through npm scripts`);
  }
  // Exactly one matrix leg carries the coverage flags: Ubuntu
  // on the newest Node, so a flag breaking there is caught
  // before the coverage job's Node reaches it.
  assert.match(ci, /^ {10}- os: ubuntu-latest\n {12}node: 26\n {12}coverage: true$/m);
  assert.equal(ci.split('coverage: true').length - 1, 1);
  assert.match(ci, /^ {6}- if: matrix\.coverage$/m);
  // The release job's not waiting for CodeQL is deliberate
  // (the PR's required checks gate the merge); the comment
  // stating that intent stays with the job.
  assert.match(ci, /deliberately does not wait for CodeQL/);
  assert.match(ci, /^ {6}- if: "!matrix\.coverage"$/m);
  // The development docs state the same thresholds the script
  // enforces; a gate raised in one place only would leave the
  // documented numbers quietly wrong.
  const thresholds = /--test-coverage-lines=(\S+) --test-coverage-branches=(\S+) --test-coverage-functions=(\S+)/
    .exec(pkg.scripts['test:coverage']);
  assert.ok(thresholds, 'coverage script states its three thresholds');
  assert.ok(
    read('docs/development.md').includes(
      `行${thresholds[1]}% / 分岐${thresholds[2]}% / 関数${thresholds[3]}%`
    ),
    'docs/development.md must state the coverage thresholds package.json enforces'
  );
});

test('the workflow file set, triggers and top-level permissions are pinned', () => {
  // A new workflow file is a deliberate addition, never a
  // drive-by: the set is exactly these two.
  assert.deepEqual(fs.readdirSync(path.join(root, '.github', 'workflows')).sort(), [
    'ci.yml',
    'codeql.yml',
  ]);
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    const text = read(rel);
    // pull_request_target would run with the base repository's
    // token and secrets; nothing here may switch to it.
    assert.doesNotMatch(text, /pull_request_target/, rel);
    // edited covers retargeting the base branch; without it a
    // retargeted pull request keeps checks from its old base.
    assert.match(
      text,
      /^ {4}types: \[opened, synchronize, reopened, edited\]$/m,
      `${rel} must keep the edited trigger`
    );
    assert.equal(text.split('types: [opened, synchronize, reopened, edited]').length - 1, 1, rel);
    // One top-level permissions block, at column zero.
    assert.equal((text.match(/^permissions:/gm) || []).length, 1, rel);
  }
  assert.match(read('.github/workflows/ci.yml'), /^permissions:\n {2}contents: read$/m);
  assert.match(
    read('.github/workflows/codeql.yml'),
    /^permissions:\n {2}contents: read\n {2}security-events: write\n {2}actions: read$/m
  );
});

test('every checkout drops credentials and every action is SHA-pinned', () => {
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    const text = read(rel);
    const checkouts = (text.match(/uses: actions\/checkout@/g) || []).length;
    assert.ok(checkouts > 0, rel);
    // Each checkout, and only a checkout, carries the setting,
    // always false: a persisted credential would sit in the
    // workspace for every later step to use.
    assert.equal((text.match(/persist-credentials:/g) || []).length, checkouts, rel);
    assert.equal(
      (text.match(/^ {10}persist-credentials: false$/gm) || []).length,
      checkouts,
      rel
    );
    const uses = text.match(/^\s*- uses: .*$/gm) || [];
    assert.ok(uses.length > 0, rel);
    for (const line of uses) {
      assert.match(
        line,
        /^\s*- uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40}( # \S+)?$/,
        `${rel}: action must be pinned by full commit SHA: ${line.trim()}`
      );
    }
  }
});

test('the required check names and job conditions are pinned', () => {
  const ci = read('.github/workflows/ci.yml');
  // Branch protection requires these names; renaming a job
  // would silently un-require it.
  assert.match(block(ci, '  ', 'coverage'), /^ {4}name: coverage$/m);
  assert.match(block(ci, '  ', 'gate'), /^ {4}name: all tests$/m);
  assert.match(block(ci, '  ', 'version'), /^ {4}name: version bump$/m);
  assert.match(
    block(read('.github/workflows/codeql.yml'), '  ', 'analyze'),
    /^ {4}name: analyze \(javascript-typescript\)$/m
  );
  // The gate must run even when a needed job failed, and must
  // need both halves; without always() a failed matrix would
  // skip it and the required check would never report failure.
  const gate = block(ci, '  ', 'gate');
  assert.match(gate, /^ {4}needs: \[test, coverage\]$/m);
  assert.match(gate, /^ {4}if: always\(\)$/m);
  // The version check judges pull requests only; on push it
  // would compare main against itself.
  assert.match(block(ci, '  ', 'version'), /^ {4}if: github\.event_name == 'pull_request'$/m);
});

test('the version fetch authenticates through the environment, not argv', () => {
  const version = block(read('.github/workflows/ci.yml'), '  ', 'version');
  assert.match(version, /export "GIT_CONFIG_KEY_\$\{config_index\}=http\.https:\/\/github\.com\/\.extraheader"/);
  assert.match(
    version,
    /export "GIT_CONFIG_VALUE_\$\{config_index\}=AUTHORIZATION: basic \$\(printf 'x-access-token:%s' "\$GH_TOKEN"/
  );
  assert.match(version, /export GIT_CONFIG_COUNT="\$\(\(config_index \+ 1\)\)"/);
  const fetchLine = version.split('\n').find((line) => line.includes('git fetch'));
  assert.ok(fetchLine, 'version job must fetch the base branch');
  assert.doesNotMatch(fetchLine, /GH_TOKEN|extraheader|AUTHORIZATION/);
});

test('.gitattributes pins line endings', () => {
  assert.equal(read('.gitattributes').trim(), '* text=auto eol=lf');
});

test('the development docs state the schedule inactivity rule', () => {
  const docs = read('docs/development.md');
  assert.match(docs, /60日間/);
  assert.match(docs, /自動で無効化/);
  assert.match(docs, /Enable workflow/);
});

test('the development docs state every release failure state and its recovery', () => {
  const docs = read('docs/development.md');
  // Each wedge create-releases.js stops on is named with the
  // way out; a state missing here leaves the operator guessing
  // at a failed release job.
  for (const phrase of [
    '下書きのリリース',
    'プレリリースフラグがversionの表記と食い違う',
    'タグだけあってリリースがない',
    '不正なエントリ',
    '同じタグのリリースが重複',
    'Latestの読み取りでタグが返らない',
    'shallow clone',
    'fetch-depth: 0',
  ]) {
    assert.ok(docs.includes(phrase), `docs/development.md must state ${phrase}`);
  }
});

test('no job or step may continue on error, and only the gate runs always', () => {
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    // continue-on-error at either level turns a failing gate
    // green without changing its name; there is no legitimate
    // use for it in these workflows.
    assert.doesNotMatch(read(rel), /continue-on-error/, `${rel} must not continue on error`);
  }
  const ci = read('.github/workflows/ci.yml');
  // always() belongs to the gate alone, so it reports failure
  // when a needed job failed. Anywhere else -- the release
  // job's condition included -- it would run a job whose
  // prerequisites did not pass.
  assert.equal((ci.match(/always\(\)/g) || []).length, 1, 'exactly one always() in ci.yml');
  assert.match(block(ci, '  ', 'gate'), /^ {4}if: always\(\)$/m);
  assert.doesNotMatch(block(ci, '  ', 'release'), /always\(\)/);
  assert.doesNotMatch(read('.github/workflows/codeql.yml'), /always\(\)/);
});

test('the test matrix is exactly the seven pinned legs', () => {
  const ci = read('.github/workflows/ci.yml');
  const testJob = block(ci, '  ', 'test');
  // Every leg is a platform/Node combination the release gate
  // stands on; dropping, adding or retargeting one changes
  // what "all tests" proves without renaming any check.
  const legs = [...testJob.matchAll(/^ {10}- os: (\S+)\n {12}node: (\d+)(\n {12}coverage: true)?$/gm)].map(
    (m) => [m[1], Number(m[2]), Boolean(m[3])]
  );
  assert.deepEqual(legs, [
    ['ubuntu-latest', 22, false],
    ['ubuntu-latest', 24, false],
    ['ubuntu-latest', 26, true],
    ['windows-latest', 22, false],
    ['windows-latest', 26, false],
    ['macos-latest', 22, false],
    ['macos-latest', 26, false],
  ]);
});

test('the base-branch checker is one self-contained file', () => {
  // The version job extracts scripts/check-version-bump.js from
  // the base branch and runs that single file alone, so a
  // sibling require would not be there to load — and a pull
  // request adding one would break its own gate in a way no
  // local test run (where the sibling exists) would show. The
  // shared helpers therefore live in that file, and its only
  // require is the fs builtin.
  const checker = read('scripts/check-version-bump.js');
  const requires = [...checker.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map(
    (match) => match[1]
  );
  assert.deepEqual(requires, ['fs']);
  // A computed require would evade the list above.
  assert.equal((checker.match(/require\(/g) || []).length, 1);
});

test('package.json and the base checker are regular files, not symlinks', () => {
  // As symlink blobs, git show would hand the version job the
  // link target's path as the file's content — package.json
  // that is not JSON, a checker that is not JavaScript — and
  // every other reader would follow the link somewhere the
  // repository does not describe.
  for (const rel of ['package.json', 'scripts/check-version-bump.js']) {
    const stat = fs.lstatSync(path.join(root, rel));
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `${rel} must be a regular file`);
  }
});

test('the test floor and the syntax-check timeout are pinned', () => {
  // The floor is a wholesale-deletion tripwire just under the
  // real suite; lowering it is a deliberate edit, and this pin
  // makes that edit show up in two places instead of one.
  const checker = read('scripts/check-syntax.js');
  assert.match(checker, /^const MIN_TEST_FILES = 20;$/m);
  assert.match(checker, /^const MIN_TESTS = 450;$/m);
  assert.match(checker, /timeout: CHECK_FILE_TIMEOUT_MS/);
});

test('documentation links and anchors resolve, and key constants stay documented', () => {
  const docFiles = [
    'README.md',
    'API.md',
    ...fs
      .readdirSync(path.join(root, 'docs'))
      .filter((name) => name.endsWith('.md'))
      .sort()
      .map((name) => `docs/${name}`),
  ];
  // Fenced code is example text, not prose: its #-comments are
  // not headings and its bracketed text is not links.
  const stripFences = (text) => {
    let fenced = false;
    return text
      .split(/\r?\n/)
      .filter((line) => {
        if (/^\s*(```|~~~)/.test(line)) {
          fenced = !fenced;
          return false;
        }
        return !fenced;
      })
      .join('\n');
  };
  // GitHub's heading anchor: lower-cased, punctuation dropped,
  // spaces hyphenated, duplicates suffixed -1, -2, ...
  const slug = (heading) =>
    heading
      .trim()
      .toLowerCase()
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[`*~]/g, '')
      .replace(/[^\p{L}\p{N}_\- ]/gu, '')
      .replace(/ /g, '-');
  const anchorCache = new Map();
  const anchorsFor = (rel) => {
    if (!anchorCache.has(rel)) {
      const anchors = new Set();
      const seen = new Map();
      for (const line of stripFences(read(rel)).split('\n')) {
        const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
        if (!heading) continue;
        const base = slug(heading[1]);
        const count = seen.get(base) || 0;
        seen.set(base, count + 1);
        anchors.add(count === 0 ? base : `${base}-${count}`);
      }
      anchorCache.set(rel, anchors);
    }
    return anchorCache.get(rel);
  };
  let checked = 0;
  for (const rel of docFiles) {
    const prose = stripFences(read(rel)).replace(/`[^`\n]*`/g, '');
    for (const match of prose.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = match[1];
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // external
      const hashAt = target.indexOf('#');
      const targetPath = hashAt === -1 ? target : target.slice(0, hashAt);
      const anchor = hashAt === -1 ? '' : target.slice(hashAt + 1);
      const resolved =
        targetPath === ''
          ? rel
          : path.posix.normalize(
              path.posix.join(path.posix.dirname(rel), decodeURIComponent(targetPath))
            );
      assert.ok(
        resolved !== '..' && !resolved.startsWith('../'),
        `${rel}: link ${target} escapes the repository`
      );
      assert.ok(
        fs.existsSync(path.join(root, resolved)),
        `${rel}: link target ${target} does not exist`
      );
      if (anchor !== '') {
        assert.ok(
          anchorsFor(resolved).has(decodeURIComponent(anchor)),
          `${rel}: anchor #${anchor} not found in ${resolved}`
        );
      }
      checked++;
    }
  }
  // The guard must not pass vacuously if the link spelling
  // ever changes out from under the pattern above.
  assert.ok(checked >= 20, `only ${checked} documentation links checked`);
  // The constants a reader plans around stay stated where they
  // are explained; a rewrite that drops one is a spec change
  // hiding as prose.
  // The module table names every source file; a new module
  // without a row is documentation drift.
  const architecture = read('docs/architecture.md');
  for (const rel of ['server.js', ...fs.readdirSync(path.join(root, 'src')).sort().map((f) => `src/${f}`)]) {
    assert.ok(architecture.includes(`\`${rel}\``), `docs/architecture.md module table must list ${rel}`);
  }
  for (const [rel, phrase] of [
    ['docs/architecture.md', '同時実行数は12'],
    ['docs/architecture.md', 'タイムアウトは3秒'],
    ['docs/architecture.md', '20秒間'],
    ['docs/configuration.md', '`7200000`（2時間）'],
    ['docs/configuration.md', '21540秒'],
    ['docs/api.md', '90秒'],
  ]) {
    assert.ok(read(rel).includes(phrase), `${rel} must state ${phrase}`);
  }
});
