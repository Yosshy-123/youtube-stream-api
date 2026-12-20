'use strict';
// Syntax-checker tests: tree scanning and its guards, and
// the CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { childEnv } = require('../test-helpers/common');
const { scanTree, checkFiles } = require('../scripts/check-syntax');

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

const relative = (dir, files) =>
  files.map((file) => path.relative(dir, file).split(path.sep).join('/'));

test('one scan collects JavaScript everywhere and nothing else', (t) => {
  const dir = tempDir(t, 'check-syntax-scan-');
  write(dir, 'top.js', '');
  write(dir, 'sub/keep.js', '');
  // Node's require loads a .JS spelling as JavaScript, so it is
  // collected and checked like any .js file.
  write(dir, 'upper.JS', '');
  // Only the root .git is skipped; the same name deeper in the
  // tree is ordinary content.
  write(dir, '.git/hook.js', '');
  write(dir, 'sub/.git/nested.js', '');
  // YAML is GitHub's to parse, wherever it sits.
  write(dir, '.github/workflows/ci.yml', 'name: CI\non:\n  push:\njobs:\n  test:\n');
  write(dir, 'elsewhere.yml', 'not: [valid\n');
  assert.deepEqual(relative(dir, scanTree(dir)), [
    'sub/.git/nested.js',
    'sub/keep.js',
    'top.js',
    'upper.JS',
  ]);
});

test('a tree carrying node_modules, .gitmodules, a symlink, .mjs/.cjs/.node or another package.json is refused', (t) => {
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
    [
      'check-syntax-guard-mjs-',
      (dir) => write(dir, 'evil.mjs', 'const = ;\n'),
      /evil\.mjs is present/,
    ],
    [
      'check-syntax-guard-node-',
      (dir) => write(dir, 'evil.node', 'binary'),
      /evil\.node is present/,
    ],
    [
      'check-syntax-guard-cjs-case-',
      (dir) => write(dir, 'evil.CJS', 'const = ;\n'),
      /evil\.CJS is present/,
    ],
    [
      'check-syntax-guard-nested-package-',
      (dir) => write(dir, 'sub/package.json', '{"type":"module"}'),
      /sub\/package\.json is present/,
    ],
    [
      'check-syntax-guard-nested-package-case-',
      (dir) => write(dir, 'sub/PACKAGE.JSON', '{"type":"module"}'),
      /sub\/PACKAGE\.JSON is present/,
    ],
  ]) {
    const dir = packageTree(prefix);
    plant(dir);
    assert.throws(() => scanTree(dir), pattern);
    const result = runCli(dir);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, pattern);
  }

  // A symlink anywhere in the tree is refused, even one
  // pointing at a file inside the tree.
  const linked = packageTree('check-syntax-guard-link-');
  if (trySymlink(t, path.join(linked, 'a.js'), path.join(linked, 'link.js'), 'file')) {
    assert.throws(() => scanTree(linked), /link\.js is a symlink/);
    const result = runCli(linked);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /link\.js is a symlink/);
  }

  // The root .git directory is git's own and is not entered:
  // hooks and links inside it are not repository content.
  const withGit = packageTree('check-syntax-guard-git-');
  write(withGit, '.git/hooks/pre-commit', '#!/bin/sh\n');
  scanTree(withGit);
  const ok = runCli(withGit);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /1 JavaScript files OK/);
});

test('an unreadable or missing directory is a readable error, not a stack trace', (t) => {
  const dir = tempDir(t, 'check-syntax-missing-');
  const missing = path.join(dir, 'no-such-dir');
  assert.throws(() => scanTree(missing), /cannot read directory/);

  const result = runCli(missing);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot read directory/);
  assert.doesNotMatch(result.stderr, /at Object|node:internal/);
});

test('unverified strings cannot inject a workflow command into the syntax-check log', (t) => {
  // A source line spelled as a workflow command cannot start a
  // log line of its own through the CLI's error output: every
  // diagnostic line is indented and sanitized.
  const dir = tempDir(t, 'check-syntax-hostile-');
  write(dir, 'a.js', '::error::pwned = ;\n');
  const result = runCli(dir);
  assert.equal(result.status, 1);
  assert.ok(!/^::error::pwned/m.test(result.stderr), result.stderr);
});

test('checkFiles compiles in order and reports the first failure', (t) => {
  const dir = tempDir(t, 'check-syntax-files-');
  const good = write(dir, 'good.js', 'const x = 1;\n');
  const alsoGood = write(dir, 'also-good.js', 'const y = 2;\n');
  checkFiles([good, alsoGood]);
  checkFiles([]);
  const badFirst = write(dir, 'bad-first.js', 'const = ;\n');
  const badSecond = write(dir, 'bad-second.js', 'const = ;\n');
  // The failure carries the compiler's position block: the
  // file and line, the source line, and the caret under the
  // offending token, before the SyntaxError itself.
  assert.throws(
    () => checkFiles([good, badFirst, badSecond]),
    /syntax check failed: .*bad-first\.js\n.*bad-first\.js:1\nconst = ;\n {6}\^\n\nSyntaxError: Unexpected token '='/
  );
});

test('the CLI refuses an empty tree and extra arguments', (t) => {
  const dir = tempDir(t, 'check-syntax-empty-');
  const empty = runCli(dir);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /no JavaScript files found under/);
  const extra = spawnSync(process.execPath, [script, dir, 'extra'], {
    encoding: 'utf8',
    env: childEnv(),
    timeout: 10_000,
  });
  assert.equal(extra.status, 1);
  assert.match(extra.stderr, /usage: node scripts\/check-syntax\.js \[root\]/);
});
