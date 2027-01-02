'use strict';
// Syntax-checker tests: tree scanning and its guards, and
// the CLI. The admitted and refused kinds are enumerated
// in their real forms; unobserved spelling variants of
// the same kind are not.
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runSync, tempDir } = require('../test-helpers/common');
const { scanTree, checkFiles } = require('../scripts/check-syntax');

const script = path.join(__dirname, '..', 'scripts', 'check-syntax.js');
const runCli = (dir) => runSync(process.execPath, [script, dir]);

function write(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

// Symlink creation needs privileges on some Windows setups,
// and some names cannot be planted on the filesystem that
// would merge or refuse them. A planting that cannot be
// made is a skipped subtest, named in the report, never a
// silent pass inside a test that judged something else.
function trySymlink(target, link, type) {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') return false;
    throw err;
  }
}

const relative = (dir, files) =>
  files.map((file) => path.relative(dir, file).split(path.sep).join('/'));

// Every top-level test in this file registers through
// countedTest, so the after() judgment below can tell a
// whole-file run from a subset run (a name pattern, say):
// only a run where every registered test ran has planted
// the whole inventory, and only there are the counts
// judged. A subset run plants part of the inventory and
// judges none of it; the whole-file run in npm test is
// where the inventory stands or falls, in any execution
// order.
let topLevelRegistered = 0;
let topLevelRan = 0;
const countedTest = (name, fn) => {
  topLevelRegistered++;
  return test(name, async (t) => {
    topLevelRan++;
    await fn(t);
  });
};

// Judge a planted entry, or report the planting as
// skipped when this filesystem cannot hold it. The counts
// are judged in after() below: a skip is legitimate only
// where canPlant said the entry cannot be held, so every
// plantable entry must actually have been judged -- a
// planted that skipped unconditionally would otherwise
// turn the whole inventory green by omission, named
// skips or not.
let plantedCalls = 0;
let plantedPlantable = 0;
let plantedJudged = 0;
const planted = (t, name, canPlant, judge) => {
  plantedCalls++;
  if (!canPlant) {
    return t.test(name, { skip: 'cannot plant this entry on this filesystem' }, () => {});
  }
  plantedPlantable++;
  return t.test(name, async () => {
    plantedJudged++;
    await judge();
  });
};

// A tree with one admitted file plus one planted entry,
// refused with a message matching pattern.
function refused(t, rel, pattern) {
  const dir = tempDir(t, 'check-syntax-refuse-');
  write(dir, 'a.js', '');
  if (rel.endsWith('/')) fs.mkdirSync(path.join(dir, rel), { recursive: true });
  else write(dir, rel, '');
  assert.throws(() => scanTree(dir), pattern, rel);
  return dir;
}

countedTest('one scan collects JavaScript from the code directories and nothing else', async (t) => {
  const dir = tempDir(t, 'check-syntax-scan-');
  write(dir, 'top.js', '');
  write(dir, 'src/keep.js', '');
  // Names that merely resemble a test-discovery name are
  // ordinary modules.
  write(dir, 'src/latest.js', '');
  write(dir, 'scripts/tool.js', '');
  write(dir, 'test/keep.test.js', '');
  write(dir, 'test-helpers/help.js', '');
  // The root .git is git's own and is not entered.
  write(dir, '.git/hook.js', '');
  // Admitted non-JavaScript placements: GitHub YAML and
  // documents where documents live.
  write(dir, '.github/workflows/ci.yml', 'name: CI\n');
  write(dir, 'docs/note.md', '');
  // A directory name carries no extension.
  write(dir, 'src/Foo.Bar/nested.js', '');
  assert.deepEqual(relative(dir, scanTree(dir)), [
    'scripts/tool.js',
    'src/Foo.Bar/nested.js',
    'src/keep.js',
    'src/latest.js',
    'test-helpers/help.js',
    'test/keep.test.js',
    'top.js',
  ]);
  // A linked worktree's root .git is a plain file; a root
  // .git symlink is likewise skipped, never entered.
  const worktree = tempDir(t, 'check-syntax-worktree-');
  write(worktree, 'a.js', '');
  write(worktree, '.git', 'gitdir: /elsewhere/.git/worktrees/x\n');
  assert.deepEqual(relative(worktree, scanTree(worktree)), ['a.js']);
  const linked = tempDir(t, 'check-syntax-git-link-');
  write(linked, 'a.js', '');
  const gitTarget = tempDir(t, 'check-syntax-git-target-');
  write(gitTarget, 'hooks/hook.js', 'const = ;\n');
  await planted(
    t,
    'a root .git symlink is skipped, never entered',
    trySymlink(gitTarget, path.join(linked, '.git'), 'junction'),
    () => {
      assert.deepEqual(relative(linked, scanTree(linked)), ['a.js']);
      const result = runCli(linked);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /1 JavaScript files OK/);
    }
  );
});

countedTest('node_modules, .gitmodules, other module forms and a nested package.json are refused', async (t) => {
  // node_modules and .gitmodules are refused by name in
  // any letter case, nested or not: on a case-insensitive
  // filesystem they are the same entry.
  const nm = refused(t, 'node_modules/evil.js', /node_modules is present/);
  const result = runCli(nm);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /node_modules is present/);
  refused(t, 'src/Node_Modules/evil.js', /src\/Node_Modules is present/);
  refused(t, '.gitmodules', /\.gitmodules is present/);
  refused(t, '.GITMODULES', /\.GITMODULES is present/);
  refused(t, 'evil.mjs', /evil\.mjs is present/);
  refused(t, 'evil.node', /evil\.node is present/);
  refused(t, 'evil.CJS', /evil\.CJS is present/);
  refused(t, 'sub/package.json', /sub\/package\.json is present/);
  // A symlink anywhere but the root .git is refused, even
  // one pointing inside the tree.
  const dir = tempDir(t, 'check-syntax-link-');
  write(dir, 'a.js', '');
  await planted(
    t,
    'a symlink inside the tree is refused',
    trySymlink(path.join(dir, 'a.js'), path.join(dir, 'link.js'), 'file'),
    () => assert.throws(() => scanTree(dir), /link\.js is a symlink/)
  );
  // A .GIT beside the root .git is ordinary content
  // refused by placement, not a collision with git's own
  // entry. Where the filesystem merges the pair, there is
  // nothing to plant.
  const withDotGit = tempDir(t, 'check-syntax-dotgit-');
  write(withDotGit, 'a.js', '');
  write(withDotGit, '.git/hooks/pre-commit', '#!/bin/sh\n');
  try {
    write(withDotGit, '.GIT', '');
  } catch {
    // A case-insensitive filesystem merges .GIT into .git.
  }
  await planted(
    t,
    'a .GIT beside the root .git is refused by placement',
    fs.readdirSync(withDotGit).includes('.GIT'),
    () => assert.throws(() => scanTree(withDotGit), /\.GIT is present/)
  );
});

countedTest('an unreadable or missing directory is a readable error, not a stack trace', (t) => {
  const dir = tempDir(t, 'check-syntax-missing-');
  const missing = path.join(dir, 'no-such-dir');
  assert.throws(() => scanTree(missing), /cannot read directory/);
  const result = runCli(missing);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot read directory/);
  assert.doesNotMatch(result.stderr, /at Object|node:internal/);
});

countedTest('check-syntax: unverified strings cannot inject a workflow command into the log', async (t) => {
  // A source line spelled as a workflow command cannot
  // start a log line: diagnostic lines are indented and
  // sanitized, control characters escaped.
  const dir = tempDir(t, 'check-syntax-hostile-');
  write(dir, 'a.js', '::error::pwned = ;\n');
  const result = runCli(dir);
  assert.equal(result.status, 1);
  assert.ok(!/^::error::pwned/m.test(result.stderr), result.stderr);
  const control = tempDir(t, 'check-syntax-hostile-source-');
  write(control, 'a.js', 'const x = \u001b[31m\u0001;\n');
  const controlResult = runCli(control);
  assert.equal(controlResult.status, 1);
  assert.ok(!controlResult.stderr.includes('\u001b'), controlResult.stderr);
  assert.ok(controlResult.stderr.includes('\\u001b'), controlResult.stderr);
  assert.ok(controlResult.stderr.includes('\\u0001'), controlResult.stderr);
  // The same for a control character in a file name.
  // Planting one may itself fail on Windows.
  const named = tempDir(t, 'check-syntax-hostile-name-');
  write(named, 'a.js', '');
  let namePlanted = true;
  try {
    write(named, 'bad\u0001name.js', '');
  } catch {
    namePlanted = false;
  }
  if (namePlanted && !fs.readdirSync(named).includes('bad\u0001name.js')) {
    namePlanted = false;
  }
  await planted(t, 'a control character in a file name is escaped', namePlanted, () => {
    const nameResult = runCli(named);
    assert.equal(nameResult.status, 1);
    assert.ok(!nameResult.stderr.includes('\u0001'), nameResult.stderr);
    assert.ok(nameResult.stderr.includes('bad\\u0001name.js'), nameResult.stderr);
  });
});

countedTest('checkFiles compiles in order and reports the first failure', (t) => {
  const dir = tempDir(t, 'check-syntax-files-');
  const good = write(dir, 'good.js', 'const x = 1;\n');
  checkFiles([good]);
  checkFiles([]);
  assert.throws(
    () => checkFiles([good, path.join(dir, 'missing.js')]),
    /cannot read file .*missing\.js/
  );
  // The CommonJS function-body shape Node loads in: a
  // top-level return, var redeclaration of a wrapper name,
  // shebang and BOM parse; import, export, top-level await
  // and a lexical redeclaration fail, as at load.
  for (const [rel, source] of [
    ['return.js', 'return 1;\n'],
    ['var-require.js', 'var require = 1;\n'],
    ['shebang.js', '#!/usr/bin/env node\nconst x = 1;\n'],
    ['bom.js', '\ufeffconst x = 1;\n'],
  ]) {
    assert.doesNotThrow(() => checkFiles([write(dir, rel, source)]), rel);
  }
  for (const [rel, source] of [
    ['import.js', "import x from './x.js';\n"],
    ['export.js', 'export const x = 1;\n'],
    ['await.js', 'await 1;\n'],
    // Each wrapper name, not require alone: dropping any
    // one parameter from the compile would let its
    // redeclaration parse here while failing at load.
    ['redeclare.js', 'const require = 1;\n'],
    ['redeclare-exports.js', 'const exports = 1;\n'],
    ['redeclare-module.js', 'const module = 1;\n'],
    ['redeclare-filename.js', 'const __filename = 1;\n'],
    ['redeclare-dirname.js', 'const __dirname = 1;\n'],
  ]) {
    assert.throws(
      () => checkFiles([write(dir, rel, source)]),
      /syntax check failed/,
      rel
    );
  }
  // The first failure carries the compiler's position
  // block: file and line, source line, caret, SyntaxError.
  const badFirst = write(dir, 'bad-first.js', 'const = ;\n');
  const badSecond = write(dir, 'bad-second.js', 'const = ;\n');
  assert.throws(
    () => checkFiles([good, badFirst, badSecond]),
    /syntax check failed: .*bad-first\.js\n.*bad-first\.js:1\nconst = ;\n {6}\^\n\nSyntaxError: Unexpected token '='/
  );
});

countedTest('the CLI refuses an empty tree and extra arguments, and defaults to the working directory', (t) => {
  const dir = tempDir(t, 'check-syntax-cli-');
  const empty = runCli(dir);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /no JavaScript files found under/);
  write(dir, 'a.js', 'const x = 1;\n');
  const extra = runSync(process.execPath, [script, dir, 'extra']);
  assert.equal(extra.status, 1);
  assert.equal(extra.stdout, '');
  assert.equal(extra.stderr, 'usage: node scripts/check-syntax.js [root]\n');
  // No argument is the production form (npm run check).
  const result = runSync(process.execPath, [script], { cwd: dir });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 JavaScript files OK/);
});

countedTest('the CLI caps each diagnostic line by its head, stating the full length', (t) => {
  // The compiler report quotes the offending source line
  // whole; the CLI keeps only its first 256 code units,
  // so a huge line cannot put a multi-megabyte line in
  // the log, while the file, its line number and the
  // SyntaxError -- each at its own line's head -- stand.
  const dir = tempDir(t, 'check-syntax-diagnostic-');
  const source = `const HEADMARK = "${'y'.repeat(5000)}TAILMARK"; const = ;`;
  write(dir, 'a.js', `${source}\n`);
  const result = runCli(dir);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /a\.js:1\n/);
  assert.ok(result.stderr.includes('HEADMARK'), result.stderr);
  assert.ok(!result.stderr.includes('TAILMARK'), result.stderr);
  assert.ok(
    result.stderr.includes(`[${source.length} chars total]`),
    result.stderr
  );
  assert.match(result.stderr, /SyntaxError: Unexpected token '='/);
  for (const line of result.stderr.split('\n')) {
    assert.ok(line.length <= 2 + 256 + ' [0000 chars total]'.length, line);
  }
  // The position block's caret sits at the error column,
  // past the cap on this line, so it falls off with the
  // tail: no caret reaches the log, while the file, its
  // line number and the SyntaxError above stand.
  assert.ok(!result.stderr.includes('^'), result.stderr);
  // A huge line of control characters: each is escaped
  // before the cap, so the cap and the stated total count
  // the sanitized text -- six code units per control --
  // and no raw control reaches the log.
  const controlSource =
    `const HEADMARK = "${'\u0001'.repeat(100)}TAILMARK"; const = ;`;
  const controlSanitized =
    `const HEADMARK = "${'\\u0001'.repeat(100)}TAILMARK"; const = ;`;
  write(dir, 'a.js', `${controlSource}\n`);
  const control = runCli(dir);
  assert.equal(control.status, 1, control.stdout);
  assert.ok(!control.stderr.includes('\u0001'), control.stderr);
  assert.ok(!control.stderr.includes('TAILMARK'), control.stderr);
  assert.ok(
    control.stderr.includes(`[${controlSanitized.length} chars total]`),
    control.stderr
  );
  for (const line of control.stderr.split('\n')) {
    assert.ok(line.length <= 2 + 256 + ' [0000 chars total]'.length, line);
  }
  // At the boundary: a source line of exactly 256 code
  // units stands whole with no length stated, and one of
  // 257 keeps its head alone. The identifier pads the
  // line to the stated length; the error is the same.
  const lineOf = (length) => {
    const line = `const ${'a'.repeat(length - 'const  = ;'.length)} = ;`;
    assert.equal(line.length, length);
    return line;
  };
  write(dir, 'a.js', `${lineOf(256)}\n`);
  const atCap = runCli(dir);
  assert.equal(atCap.status, 1, atCap.stdout);
  assert.ok(atCap.stderr.includes(`  ${lineOf(256)}\n`), atCap.stderr);
  assert.ok(!atCap.stderr.includes('chars total'), atCap.stderr);
  write(dir, 'a.js', `${lineOf(257)}\n`);
  const pastCap = runCli(dir);
  assert.equal(pastCap.status, 1, pastCap.stdout);
  assert.ok(
    pastCap.stderr.includes(`  ${lineOf(257).slice(0, 256)} [257 chars total]\n`),
    pastCap.stderr
  );
  assert.ok(!pastCap.stderr.includes(lineOf(257)), pastCap.stderr);
  // A surrogate pair the cut would split drops its
  // orphaned half instead of quoting a lone surrogate.
  write(dir, 'a.js', `${'x'.repeat(255)}\u{1F600}\n`);
  const splitPair = runCli(dir);
  assert.equal(splitPair.status, 1, splitPair.stdout);
  assert.ok(
    splitPair.stderr.includes(`  ${'x'.repeat(255)} [257 chars total]\n`),
    splitPair.stderr
  );
});

countedTest('the file-type inventory admits only the stated types and placements', (t) => {
  const dir = tempDir(t, 'check-syntax-inventory-');
  for (const rel of [
    'a.js', 'README.md', 'docs/guide.md', 'LICENSE', '.gitignore',
    '.gitattributes',
  ]) write(dir, rel, '');
  write(dir, '.github/config.yml', 'not: [valid\n');
  write(dir, 'package.json', '{"ok":true}\n');
  assert.deepEqual(relative(dir, scanTree(dir)), ['a.js']);

  for (const [rel, pattern] of [
    ['notes.txt', /notes\.txt is present/],
    ['.npmrc', /\.npmrc is present/],
    ['license', /license is present/],
    ['sub/.gitignore', /sub\/\.gitignore is present/],
    ['.GITIGNORE', /\.GITIGNORE is present/],
    ['src/evil.md', /src\/evil\.md is present/],
    ['evil.yml', /evil\.yml is present/],
    ['data.json', /data\.json is present/],
    // Non-lowercase extensions match no admitted form.
    ['upper.JS', /upper\.JS is present/],
    ['README.MD', /README\.MD is present/],
    // JavaScript outside the code directories sits where
    // the load-all test does not reach.
    ['docs/evil.js', /docs\/evil\.js is present/],
    ['other/evil.js', /other\/evil\.js is present/],
    ['sub/.git/nested.js', /sub\/\.git\/nested\.js is present/],
    // Each test-discovery spelling once, outside the one
    // admitted form: such a file would execute as an
    // extra test, or (dot-leading under test/) never run.
    ['test-helpers/test-foo.js', /test-discovery name/],
    ['test-helpers/foo.test.js', /test-discovery name/],
    ['test-helpers/foo-test.js', /test-discovery name/],
    ['test-helpers/foo_test.js', /test-discovery name/],
    ['src/test.js', /test-discovery name/],
    ['test/foo.js', /test-discovery name/],
    ['test/.a.test.js', /test-discovery name/],
    ['test/sub/foo.js', /test-discovery name/],
    ['src/test/foo.js', /test-discovery name/],
    // Placements this tree does not carry are refused;
    // adding one updates the guard in the same change.
    ['CODEOWNERS', /CODEOWNERS is present/],
    ['.github/CODEOWNERS', /\.github\/CODEOWNERS is present/],
    ['.env.example', /\.env\.example is present/],
    ['.github/ISSUE_TEMPLATE/bug.md', /bug\.md is present/],
    ['.github/workflows/codeql.yaml', /codeql\.yaml is present/],
    ['test/fixtures/data.json', /data\.json is present/],
  ]) {
    refused(t, rel, pattern);
  }
});

countedTest('case collisions and Windows-uncheckoutable names are refused', async (t) => {
  // Names whose lowercased NFC forms match cannot both be
  // checked out on a case-insensitive filesystem. Where
  // the filesystem itself merges a pair, that pair's
  // subtest is skipped.
  for (const [first, second] of [
    ['Foo.js', 'foo.js'],
    ['café.js'.normalize('NFC'), 'café.js'.normalize('NFD')],
    ['src/sub/Foo.js', 'src/sub/foo.js'],
  ]) {
    const dir = tempDir(t, 'check-syntax-collide-');
    write(dir, first, '');
    write(dir, second, '');
    const parent = path.join(dir, path.dirname(first));
    await planted(
      t,
      `${first} collides with ${second}`,
      fs.readdirSync(parent).length === 2,
      () => assert.throws(() => scanTree(dir), /collides with/, `${first} / ${second}`)
    );
  }
  // Reserved device names (any case, any extension),
  // characters Windows forbids, and trailing dots/spaces
  // Windows strips. Planting one may itself fail on
  // Windows; there that name's subtest is skipped.
  for (const rel of [
    'CON.js',
    'PRN.js',
    'aux',
    'NUL.txt',
    'com1',
    'COM9.txt',
    'lpt1',
    'LPT9.txt',
    'COM¹.js',
    'lpt².txt',
    'COM³.js',
    'lpt³.txt',
    'CONIN$.js',
    'conout$',
    'CON .js',
    'bad<name.js',
    'bad>name.js',
    'bad:name.js',
    'bad"name.js',
    'bad\\name.js',
    'bad|name.js',
    'bad?name.js',
    'bad*name.js',
    'bad\u0001name.js',
    'bad\u007fname.js',
    'trailing.js ',
    'trailing.',
  ]) {
    const dir = tempDir(t, 'check-syntax-windows-');
    write(dir, 'a.js', '');
    let canPlant = true;
    try {
      write(dir, rel, '');
    } catch {
      canPlant = false;
    }
    if (canPlant && !fs.readdirSync(dir).includes(rel)) canPlant = false;
    await planted(t, `${JSON.stringify(rel)} is refused`, canPlant, () =>
      assert.throws(
        () => scanTree(dir),
        /Windows reserved name|Windows forbids/,
        JSON.stringify(rel)
      )
    );
  }
  // COM0/LPT0 are not reserved names, and characters
  // Windows allows beside the forbidden ones stay allowed:
  // the guard must not widen to refuse legitimate names.
  const dir = tempDir(t, 'check-syntax-com0-');
  write(dir, 'src/COM0.js', '');
  write(dir, 'src/LPT0.js', '');
  write(dir, 'src/a=b.js', '');
  write(dir, 'src/a;b.js', '');
  write(dir, 'src/a[b].js', '');
  assert.deepEqual(relative(dir, scanTree(dir)), [
    'src/COM0.js',
    'src/LPT0.js',
    'src/a;b.js',
    'src/a=b.js',
    'src/a[b].js',
  ]);
});

countedTest('the root package.json is parsed', (t) => {
  const dir = tempDir(t, 'check-syntax-json-');
  write(dir, 'a.js', '');
  write(dir, 'package.json', '{"ok":}\n');
  assert.throws(() => scanTree(dir), /package\.json is not valid JSON/);
  const result = runCli(dir);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /package\.json is not valid JSON/);
});

countedTest('a non-regular file is refused, not skipped', (t) => {
  if (process.platform === 'win32') {
    t.skip('no mkfifo on Windows');
    return;
  }
  const dir = tempDir(t, 'check-syntax-fifo-');
  write(dir, 'a.js', '');
  const made = runSync('mkfifo', [path.join(dir, 'pipe.js')]);
  if (made.status !== 0) {
    t.skip(`cannot create a fifo here: ${made.stderr}`);
    return;
  }
  assert.throws(() => scanTree(dir), /pipe\.js is not a regular file/);
});

// The skip gate for the planted inventory above, judged
// after every test in this file has run, in whatever
// order they ran. The call count is the inventory's size
// as enumerated in this file (adding an entry updates it
// in the same change); the judged count must equal the
// plantable count on whatever filesystem this runs, so no
// plantable entry was skipped and no entry was dropped
// from the inventory silently. A subset run, where not
// every registered test ran, planted only part of the
// inventory and is not judged here.
after(() => {
  if (topLevelRan < topLevelRegistered) return;
  assert.equal(plantedCalls, 34, 'the planted inventory stands whole');
  assert.equal(plantedJudged, plantedPlantable,
    'every entry this filesystem can hold was judged');
  assert.ok(plantedJudged > 0, 'the inventory judged something');
});

