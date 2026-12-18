'use strict';
// Syntax-checker tests: file/YAML collection, YAML validation,
// tree guards, and log sanitizing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { childEnv } = require('../test-helpers/common');
const {
  collect,
  collectYaml,
  checkFiles,
  checkTreeGuards,
  validateYaml,
  sanitizeForLog,
} = require('../scripts/check-syntax');

const script = path.join(__dirname, '..', 'scripts', 'check-syntax.js');

// Run the CLI as CI does, bounded and with a listed
// environment, so a hung or environment-sensitive run fails
// as itself.
const runCli = (dir) =>
  spawnSync(process.execPath, [script, dir], {
    encoding: 'utf8',
    env: childEnv(),
    timeout: 10_000,
  });

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

// Symlink creation needs privileges on some Windows setups;
// there the behavior is simply not exercised.
function trySymlink(t, target, link, type) {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') {
      t.skip(`cannot create symlinks here: ${err.code}`);
      return false;
    }
    throw err;
  }
}

test('the syntax checker does not follow symlinks', (t) => {
  const dir = tempDir(t, 'check-syntax-link-');
  write(dir, 'real/inside.js', '');
  write(dir, 'top.js', '');
  if (!trySymlink(t, path.join(dir, 'real'), path.join(dir, 'linked'), 'junction')) return;
  if (!trySymlink(t, dir, path.join(dir, 'real', 'loop'), 'junction')) return;
  if (!trySymlink(t, path.join(dir, 'top.js'), path.join(dir, 'top-link.js'), 'file')) return;
  const found = collect(dir)
    .map((file) => path.relative(dir, file).split(path.sep).join('/'))
    .sort();
  assert.deepEqual(found, ['real/inside.js', 'top.js']);
});

test('a broken symlink with a JavaScript name is not collected', (t) => {
  const dir = tempDir(t, 'check-syntax-broken-');
  const link = path.join(dir, 'gone.js');
  if (!trySymlink(t, path.join(dir, 'missing.js'), link, 'file')) return;
  assert.deepEqual(collect(dir), []);
});

test('an unreadable or missing directory is a readable error, not a stack trace', (t) => {
  const dir = tempDir(t, 'check-syntax-missing-');
  const missing = path.join(dir, 'no-such-dir');
  assert.throws(() => collect(missing), /cannot read directory/);

  const result = runCli(missing);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot read directory/);
  assert.doesNotMatch(result.stderr, /at Object|node:internal/);
});

test('YAML validation refuses tabs, duplicates, and missing required keys', () => {
  const workflow = 'name: CI\non:\n  push:\njobs:\n  test:\n';
  validateYaml(workflow, '.github/workflows/ci.yml');
  assert.throws(
    () => validateYaml('name: CI\non:\n\tpush:\njobs:\n', '.github/workflows/ci.yml'),
    /tab character/
  );
  assert.throws(
    () => validateYaml('name: CI\non:\n  push:\n', '.github/workflows/ci.yml'),
    /missing top-level key "jobs:"/
  );
  assert.throws(
    () => validateYaml('name: CI\nname: Again\non:\n  push:\njobs:\n', '.github/workflows/ci.yml'),
    /duplicate top-level key "name"/
  );
  validateYaml('version: 2\nupdates:\n  - package-ecosystem: github-actions\n', '.github/dependabot.yml');
  assert.throws(
    () => validateYaml('version: 2\n', '.github/dependabot.yml'),
    /missing top-level key "updates:"/
  );
  validateYaml(
    'changelog:\n  categories:\n    - title: Other Changes\n      labels:\n        - \'*\'\n',
    '.github/release.yml'
  );
  assert.throws(
    () => validateYaml('changelog:\n  categories: []\n', '.github/release.yml'),
    /changelog\.categories must be a non-empty list/
  );
  assert.throws(() => validateYaml('categories: []\n', '.github/release.yml'), /"changelog:"/);
  assert.throws(() => validateYaml('', '.github/release.yml'), /empty/);
  assert.throws(() => validateYaml('# only a comment\n', '.github/other.yml'), /no top-level keys/);
});

test('the CLI checks YAML under .github/ and reports both counts', (t) => {
  const dir = tempDir(t, 'check-syntax-yaml-');
  write(dir, 'a.js', 'const x = 1;\n');
  write(dir, '.github/workflows/ci.yml', 'name: CI\non:\n  push:\njobs:\n  test:\n');
  write(dir, '.github/dependabot.yml', 'version: 2\nupdates: []\n');
  // YAML outside .github/ is not this checker's business.
  write(dir, 'elsewhere.yml', 'not: [valid\n');
  assert.equal(collectYaml(dir).length, 2);

  const good = runCli(dir);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /1 JavaScript files and 2 YAML files OK/);

  write(dir, '.github/workflows/ci.yml', 'name: CI\non:\n\tpush:\njobs:\n');
  const bad = runCli(dir);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /tab character/);
  assert.doesNotMatch(bad.stderr, /at Object|node:internal/);
});

test('unverified strings cannot inject a workflow command into the syntax-check log', (t) => {
  assert.equal(sanitizeForLog('a\n::error::x\r\nb'), 'a\\u000a::error::x\\u000d\\u000ab');
  // A YAML duplicate key spelled with a newline cannot start a
  // log line of its own through the CLI's error output.
  const dir = tempDir(t, 'check-syntax-hostile-');
  write(dir, 'a.js', 'const x = 1;\n');
  write(
    dir,
    '.github/workflows/ci.yml',
    'name: CI\non:\n  push:\njobs:\n"::error::pwned":\n"::error::pwned":\n'
  );
  const result = runCli(dir);
  assert.equal(result.status, 1);
  assert.ok(!/^::error::pwned/m.test(result.stderr), result.stderr);
});

test('symlinks are not followed wherever they lead', (t) => {
  const dir = tempDir(t, 'check-syntax-root-');
  const outside = tempDir(t, 'check-syntax-outside-');
  write(dir, 'inside.js', '');
  write(outside, 'outside.js', '');
  if (!trySymlink(t, outside, path.join(dir, 'linked-dir'), 'junction')) return;
  if (!trySymlink(t, path.join(outside, 'outside.js'), path.join(dir, 'linked-file.js'), 'file')) return;
  // A broken symlink is left alone too.
  if (!trySymlink(t, path.join(outside, 'missing.js'), path.join(dir, 'broken-outside.js'), 'file')) return;
  const found = collect(dir).map((file) => path.basename(file));
  assert.deepEqual(found, ['inside.js']);
});

test('the root node_modules and .git are skipped; deeper ones are content', (t) => {
  const dir = tempDir(t, 'check-syntax-alias-');
  write(dir, 'top.js', '');
  write(dir, 'node_modules/dep.js', '');
  write(dir, '.git/hook.js', '');
  write(dir, 'sub/keep.js', '');
  // The same names deeper in the tree are content.
  write(dir, 'sub/node_modules/nested.js', '');
  if (!trySymlink(t, path.join(dir, 'node_modules'), path.join(dir, 'deps-alias'), 'junction')) return;
  if (!trySymlink(t, path.join(dir, '.git'), path.join(dir, 'sub', 'git-alias'), 'junction')) return;
  if (!trySymlink(t, path.join(dir, 'node_modules', 'dep.js'), path.join(dir, 'dep-link.js'), 'file')) return;
  const found = collect(dir)
    .map((file) => path.relative(dir, file).split(path.sep).join('/'))
    .sort();
  assert.deepEqual(found, ['sub/keep.js', 'sub/node_modules/nested.js', 'top.js']);
});

test('sanitizeForLog is the one shared implementation', () => {
  const shared = require('../scripts/check-version-bump').sanitizeForLog;
  assert.equal(sanitizeForLog, shared);
});

test('collectYaml does not follow symlinks', (t) => {
  const dir = tempDir(t, 'check-syntax-yaml-link-');
  write(dir, 'ci/ci.yml', 'name: CI\non:\n  push:\njobs:\n  test:\n');
  fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
  if (!trySymlink(t, path.join(dir, 'ci'), path.join(dir, '.github', 'workflows'), 'junction')) return;
  assert.deepEqual(collectYaml(dir), []);
  // A symlinked .github itself is not followed either.
  const aliased = tempDir(t, 'check-syntax-yaml-aliased-');
  write(aliased, 'config/github/workflows/ci.yml', 'name: CI\non:\n  push:\njobs:\n  test:\n');
  if (!trySymlink(t, path.join(aliased, 'config', 'github'), path.join(aliased, '.github'), 'junction')) return;
  assert.deepEqual(collectYaml(aliased), []);
});

test('a UTF-8 BOM is tolerated in YAML files', (t) => {
  const yamlDir = tempDir(t, 'check-syntax-bom-yaml-');
  write(yamlDir, 'a.js', 'const x = 1;\n');
  write(yamlDir, '.github/workflows/ci.yml', '\uFEFFname: CI\non:\n  push:\njobs:\n  test:\n');
  write(yamlDir, '.github/dependabot.yml', '\uFEFFversion: 2\nupdates: []\n');
  const good = runCli(yamlDir);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /1 JavaScript files and 2 YAML files OK/);
  // Only the one leading BOM is dropped: a second one is content.
  write(yamlDir, '.github/workflows/ci.yml', '\uFEFF\uFEFFname: CI\non:\n  push:\njobs:\n  test:\n');
  const bad = runCli(yamlDir);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /missing top-level key "name:"/);
});

test('YAML validation refuses duplicate keys at any nesting level', () => {
  const workflow = '.github/workflows/ci.yml';
  // A repeated job name, a repeated key inside one job, and a
  // repeated key inside one matrix item are all duplicates,
  // however deep they sit.
  assert.throws(
    () =>
      validateYaml(
        'name: CI\non:\n  push:\njobs:\n  test:\n    runs-on: ubuntu-latest\n  test:\n    runs-on: windows-latest\n',
        workflow
      ),
    /duplicate key "test"/
  );
  assert.throws(
    () =>
      validateYaml(
        'name: CI\non:\n  push:\njobs:\n  test:\n    name: one\n    name: two\n',
        workflow
      ),
    /duplicate key "name"/
  );
  assert.throws(
    () =>
      validateYaml(
        'name: CI\non:\n  push:\njobs:\n  test:\n    strategy:\n      matrix:\n        include:\n          - os: ubuntu-latest\n            node: 22\n            node: 24\n',
        workflow
      ),
    /duplicate key "node"/
  );
  assert.throws(
    () =>
      validateYaml(
        'version: 2\nupdates:\n  - package-ecosystem: github-actions\n    groups:\n      actions:\n        patterns:\n          - \'*\'\n        patterns:\n          - \'x\'\n',
        '.github/dependabot.yml'
      ),
    /duplicate key "patterns"/
  );
  // Numeric keys collide too, quoted spelling included: a
  // matrix keyed by version number repeated is a duplicate.
  assert.throws(
    () =>
      validateYaml(
        'name: CI\non:\n  push:\njobs:\n  test:\n    strategy:\n      matrix:\n        22: a\n        22: b\n',
        workflow
      ),
    /duplicate key "22"/
  );
  assert.throws(
    () => validateYaml('name: CI\non:\n  push:\njobs:\n  22.04: a\n  \'22.04\': b\n', workflow),
    /duplicate key "22\.04"/
  );
  // Quoted spellings of the same key still collide.
  assert.throws(
    () =>
      validateYaml(
        'name: CI\non:\n  push:\njobs:\n  test:\n    "runs-on": ubuntu-latest\n    runs-on: windows-latest\n',
        workflow
      ),
    /duplicate key "runs-on"/
  );
});

test('repeated keys in sibling mappings and block scalars are not duplicates', () => {
  // The same key in the next sequence item, at a different
  // nesting level, or inside a run script's block scalar is
  // ordinary structure, not a duplicate.
  validateYaml(
    [
      'name: CI',
      'on:',
      '  push:',
      'jobs:',
      '  test:',
      '    name: test',
      '    strategy:',
      '      matrix:',
      '        include:',
      '          - os: ubuntu-latest',
      '            node: 22',
      '          - os: windows-latest',
      '            node: 22',
      '    steps:',
      '      - uses: actions/checkout@v1',
      '        with:',
      '          persist-credentials: false',
      '      - uses: actions/setup-node@v1',
      '        with:',
      '          node-version: 22',
      '      - name: script',
      '        run: |',
      '          echo "key: one"',
      '          key: one',
      '          key: two',
      '      - run: echo done',
      '',
    ].join('\n'),
    '.github/workflows/ci.yml'
  );
  // A folded scalar's continuation lines are content too.
  validateYaml(
    'name: CI\non:\n  push:\njobs:\n  test:\n    if: >-\n      github.ref == \'x\' &&\n      github.event_name == \'push\'\n    runs-on: ubuntu-latest\n',
    '.github/workflows/ci.yml'
  );
});

test('release categories must be a titled, labeled, non-empty list', () => {
  const release = '.github/release.yml';
  const valid = [
    'changelog:',
    '  exclude:',
    '    authors:',
    '      - dependabot[bot]',
    '  categories:',
    '    - title: Features',
    '      labels:',
    '        - feature',
    '    - title: Other Changes # the catch-all',
    '      labels:',
    "        - '*'",
    '',
  ].join('\n');
  validateYaml(valid, release);
  for (const [text, pattern] of [
    // No categories at all, an empty flow list, a scalar, and
    // an empty block all ungroup the notes silently.
    ['changelog:\n  exclude:\n    authors:\n      - dependabot[bot]\n', /non-empty list/],
    ['changelog:\n  categories: []\n', /non-empty list/],
    ['changelog:\n  categories: Features\n', /non-empty list/],
    ['changelog:\n  categories:\n', /non-empty list/],
    ['changelog:\n', /non-empty list/],
    ['changelog: {}\n', /non-empty list/],
    // Items missing either half, or carrying it empty.
    [
      'changelog:\n  categories:\n    - labels:\n        - feature\n',
      /category 1 must have a title/,
    ],
    [
      'changelog:\n  categories:\n    - title:\n      labels:\n        - feature\n',
      /category 1 must have a title/,
    ],
    [
      'changelog:\n  categories:\n    - title: Features\n',
      /category "Features" must have a non-empty labels list/,
    ],
    [
      'changelog:\n  categories:\n    - title: Features\n      labels: []\n',
      /non-empty labels list/,
    ],
    [
      'changelog:\n  categories:\n    - title: Features\n      labels:\n    - title: Fixes\n      labels:\n        - fix\n',
      /category "Features" must have a non-empty labels list/,
    ],
    [
      'changelog:\n  categories:\n    - title: Features\n      labels:\n        -\n',
      /non-empty labels list/,
    ],
    [
      'changelog:\n  categories:\n    - title: Features\n      labels:\n        - name: feature\n',
      /non-empty labels list/,
    ],
    // An inline value where the block should be — including a
    // block scalar whose content is category-shaped — is not
    // the block, however valid the lines under it look.
    [
      'changelog: foo\n  categories:\n    - title: Features\n      labels:\n        - feature\n',
      /non-empty list/,
    ],
    [
      'changelog: |\n  categories:\n    - title: Features\n      labels:\n        - feature\n',
      /non-empty list/,
    ],
    [
      'changelog:\n  categories: |\n    - title: Features\n      labels:\n        - feature\n',
      /non-empty list/,
    ],
    [
      'changelog:\n  categories:\n    - title: Features\n      labels: |\n        - feature\n',
      /non-empty labels list/,
    ],
    // An empty labels does not borrow a sibling key's list, and
    // a nested sequence is not a label.
    [
      'changelog:\n  categories:\n    - title: Features\n      labels:\n      other:\n        - feature\n',
      /non-empty labels list/,
    ],
    [
      'changelog:\n  categories:\n    - title: Features\n      labels:\n        - - feature\n',
      /non-empty labels list/,
    ],
    // Two categories under one heading.
    [
      'changelog:\n  categories:\n    - title: Features\n      labels:\n        - feature\n    - title: Features\n      labels:\n        - enhancement\n',
      /duplicate category title "Features"/,
    ],
  ]) {
    assert.throws(() => validateYaml(text, release), pattern, text);
  }
  // The same label in two categories is not this checker's
  // call, and a compact sequence under labels is fine. A
  // comment alone after a key is no inline value.
  validateYaml(
    'changelog: # notes\n  categories: # list\n    - title: Features\n      labels: # labels\n      - feature\n    - title: Fixes\n      labels:\n      - feature\n',
    release
  );
});

test('the repository YAML files pass validation as they stand', () => {
  for (const rel of [
    '.github/workflows/ci.yml',
    '.github/workflows/codeql.yml',
    '.github/dependabot.yml',
    '.github/release.yml',
  ]) {
    validateYaml(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'), rel);
  }
});

test('block scalars with either indicator order and as sequence items are not structure', () => {
  const workflow = '.github/workflows/ci.yml';
  // Chomping and indentation indicators in either order, on a
  // mapping value and on a sequence item ("- |"): the key-like
  // content lines are scalar text, never duplicate keys.
  for (const indicator of ['|', '|-', '|+', '|2', '|-2', '|2-', '|+2', '|2+', '>-', '>2-', '>-2']) {
    validateYaml(
      [
        'name: CI',
        'on:',
        '  push:',
        'jobs:',
        '  test:',
        '    steps:',
        `      - run: ${indicator}`,
        '          key: one',
        '          key: two',
        '      - run: echo done',
        '',
      ].join('\n'),
      workflow
    );
    validateYaml(
      [
        'name: CI',
        'on:',
        '  push:',
        'jobs:',
        '  test:',
        '    steps:',
        '      - name: script',
        '        args:',
        `          - ${indicator} # a script`,
        '            key: one',
        '            key: two',
        '          - plain',
        '      - run: echo done',
        '',
      ].join('\n'),
      workflow
    );
  }
  // Sibling keys after "- run: |" sit at the key's indent, not
  // the dash's: they are structure again, and a duplicate among
  // them is a duplicate, not script text.
  validateYaml(
    [
      'name: CI',
      'on:',
      '  push:',
      'jobs:',
      '  test:',
      '    steps:',
      '      - run: |',
      '          echo hi',
      '          name: script text',
      '        name: step',
      '      - run: echo done',
      '',
    ].join('\n'),
    workflow
  );
  assert.throws(
    () =>
      validateYaml(
        [
          'name: CI',
          'on:',
          '  push:',
          'jobs:',
          '  test:',
          '    steps:',
          '      - run: |',
          '          echo hi',
          '        name: one',
          '        name: two',
          '',
        ].join('\n'),
        workflow
      ),
    /duplicate key "name"/
  );
  // A sequence item that is a mapping with a block-scalar
  // value keeps working too, and structure after the scalar
  // is still judged: a duplicate after it is a duplicate.
  assert.throws(
    () =>
      validateYaml(
        [
          'name: CI',
          'on:',
          '  push:',
          'jobs:',
          '  test:',
          '    steps:',
          '      - run: |2-',
          '          key: one',
          '    steps:',
          '',
        ].join('\n'),
        workflow
      ),
    /duplicate key "steps"/
  );
});

test('a symlinked .github in a package tree is refused by the tree guards', (t) => {
  const dir = tempDir(t, 'check-syntax-github-link-');
  const elsewhere = tempDir(t, 'check-syntax-github-elsewhere-');
  write(dir, 'package.json', '{"name":"x","version":"1.0.0"}');
  write(dir, 'a.js', 'const x = 1;\n');
  write(elsewhere, 'workflows/ci.yml', 'name: CI\non:\n  push:\njobs:\n  test:\n');
  if (!trySymlink(t, elsewhere, path.join(dir, '.github'), 'junction')) return;
  const result = runCli(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\.github is a symlink/);
});

test('YAML classification is relative to .github/, not the root spelling', (t) => {
  // The checked root itself sits under a "workflows" directory:
  // that segment is above .github/ and classifies nothing, so
  // the Dependabot file is judged by its own required keys and
  // an ordinary file needs none of the workflow keys.
  const base = tempDir(t, 'check-syntax-relative-');
  const dir = path.join(base, 'workflows', 'repo');
  write(dir, 'a.js', 'const x = 1;\n');
  write(dir, '.github/dependabot.yml', 'version: 2\nupdates: []\n');
  write(dir, '.github/other.yml', 'name: Other\n');
  write(dir, '.github/shared/ci.yml', 'name: CI\non:\n  push:\n');
  const found = collectYaml(dir)
    .map((file) => path.relative(dir, file).split(path.sep).join('/'))
    .sort();
  assert.deepEqual(found, [
    '.github/dependabot.yml',
    '.github/other.yml',
    '.github/shared/ci.yml',
  ]);
  const good = runCli(dir);
  assert.equal(good.status, 0, good.stderr);
});

test('quoted YAML keys decode escapes before duplicate and required-key checks', () => {
  const workflow = '.github/workflows/ci.yml';
  // Single quotes: a doubled '' is one quote, so 'it''s' and
  // "it's" are the same key.
  assert.throws(
    () =>
      validateYaml(
        "name: CI\non:\n  push:\njobs:\n  test:\n    'it''s': one\n    \"it's\": two\n",
        workflow
      ),
    /duplicate key "it's"/
  );
  // Double quotes: \" and \\ decode, and \uXXXX names the same
  // key as its plain spelling.
  assert.throws(
    () =>
      validateYaml(
        'name: CI\non:\n  push:\njobs:\n  test:\n    "a\\"b": one\n    \'a"b\': two\n',
        workflow
      ),
    /duplicate key "a"b"/
  );
  assert.throws(
    () =>
      validateYaml(
        'name: CI\non:\n  push:\njobs:\n  test:\n    "a\\\\b": one\n    \'a\\b\': two\n',
        workflow
      ),
    /duplicate key "a\\b"/
  );
  assert.throws(
    () =>
      validateYaml(
        'name: CI\non:\n  push:\njobs:\n  test:\n    "\\u0072uns-on": ubuntu-latest\n    runs-on: windows-latest\n',
        workflow
      ),
    /duplicate key "runs-on"/
  );
  // A required key spelled with an escape still counts.
  validateYaml('"\\u006eame": CI\non:\n  push:\njobs:\n  test:\n', workflow);
  validateYaml("'name': CI\non:\n  push:\njobs:\n  test:\n", workflow);
});

test('a package tree carrying node_modules, .gitmodules or a symlink is refused', (t) => {
  const packageTree = (prefix) => {
    const dir = tempDir(t, prefix);
    write(dir, 'package.json', '{"version":"1.0.0"}');
    write(dir, 'a.js', 'const x = 1;\n');
    return dir;
  };

  for (const [prefix, plant, pattern] of [
    [
      'check-syntax-guard-nm-',
      (dir) => write(dir, 'node_modules/evil.js', 'const = ;\n'),
      /node_modules is present/,
    ],
    [
      'check-syntax-guard-nested-nm-',
      (dir) => write(dir, 'sub/node_modules/evil.js', 'const = ;\n'),
      /sub\/node_modules is present/,
    ],
    [
      'check-syntax-guard-gitmodules-',
      (dir) => write(dir, '.gitmodules', '[submodule "x"]\n'),
      /\.gitmodules is present/,
    ],
  ]) {
    const dir = packageTree(prefix);
    plant(dir);
    assert.throws(() => checkTreeGuards(dir), pattern);
    const result = runCli(dir);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, pattern);
  }

  // A symlink anywhere in the tree is refused, even one
  // pointing at a file inside the tree.
  const linked = packageTree('check-syntax-guard-link-');
  if (trySymlink(t, path.join(linked, 'a.js'), path.join(linked, 'link.js'), 'file')) {
    assert.throws(() => checkTreeGuards(linked), /link\.js is a symlink/);
    const result = runCli(linked);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /link\.js is a symlink/);
  }

  // A .git directory is git's own and is not entered: hooks
  // and links inside it are not repository content.
  const withGit = packageTree('check-syntax-guard-git-');
  write(withGit, '.git/hooks/pre-commit', '#!/bin/sh\n');
  checkTreeGuards(withGit);
  const ok = runCli(withGit);
  assert.equal(ok.status, 0, ok.stderr);
});

test('a broken-symlink package.json still binds the tree guards', (t) => {
  const broken = tempDir(t, 'check-syntax-broken-pkg-');
  write(broken, 'a.js', 'const x = 1;\n');
  if (trySymlink(t, path.join(broken, 'missing.json'), path.join(broken, 'package.json'), 'file')) {
    const result = runCli(broken);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /package\.json is a symlink/);
  }
});

test('checkFiles checks in parallel and reports the first failure in file order', async (t) => {
  const dir = tempDir(t, 'check-syntax-parallel-');
  const good = write(dir, 'good.js', 'const x = 1;\n');
  const alsoGood = write(dir, 'also-good.js', 'const y = 2;\n');
  await checkFiles([good, alsoGood]);
  await checkFiles([]);
  const badFirst = write(dir, 'bad-first.js', 'const = ;\n');
  const badSecond = write(dir, 'bad-second.js', 'const = ;\n');
  await assert.rejects(
    () => checkFiles([good, badFirst, badSecond]),
    /syntax check failed: .*bad-first\.js/
  );
});
