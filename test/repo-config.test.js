'use strict';
// Textual guards for configuration no runtime code exercises:
// package.json, the .github YAML, the root tree shape, and
// the documentation's links, tables, and bilingual parity.
//
// The .github YAML is pinned by its exact lines outside
// comments and blank lines, block-scalar content whole:
// triggers, permissions, credential handling, required-check
// names, action SHA pins, and gate commands all stand in
// those lines, so any casual edit to them fails here and an
// intentional edit updates the pin in the same change. The
// manifest's load-bearing fields and the canonical statements
// of duplicated values are pinned likewise. A duplicated
// documentation value is judged at its canonical statement
// -- its labelled table row, its labelled line, the example
// block or fenced command that carries it -- in the spelling
// the real files use, so prose around it, a negation, a note
// about another tool, or a second example with its own value
// is not read as that statement and does not fail here; a
// restatement of the same value in other words is likewise
// not judged. The few guards that still read every stated
// form say so where they stand (the benchmark figures'
// agreement between the languages, the table-row and heading
// parity between the languages, a located canonical heading
// standing once). Structured values and table-row counts are
// compared below, and forms that would hide content or break
// a link on GitHub are refused. Other unobserved spellings
// are not refused or collected. If such a form is actually
// introduced and matters, add one representative case then.
//
// These guards run from the PR head, so they stop casual edits,
// not a change that rewrites the guard or a workflow itself —
// a rewritten workflow can report the required check names
// without running the checks they name. That boundary is the
// maintainer reviewing workflow and guard diffs, together with
// branch protection; docs/development.md states it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { parseSemver } = require('../scripts/check-version-bump');
const { TEST_FILE_RE, scanTree } = require('../scripts/check-syntax');
const { testConfig, configEnvNames } = require('../test-helpers/common');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
// The one raw line view: CRLF is judged as LF, with the
// line count unchanged so ranges map between views.
const rawLinesOf = (text) =>
  text.split('\n').map((line) => line.replace(/\r$/, ''));
// Headings in the form the documents use; other spellings
// are not tracked.
const headingOf = (line) => {
  const heading = /^(#{1,6}) (.+)$/.exec(line);
  return heading ? { level: heading[1].length, text: heading[2].trim() } : null;
};
const isHeading = (line, wanted) => {
  const heading = headingOf(line);
  return heading !== null && heading.level === wanted.level && heading.text === wanted.text;
};
// A heading section's range, located in the fence-stripped
// view so callers can read the same lines raw. A located
// heading must be unique, or it would shadow the section.
const sectionRange = (lines, start, level) => {
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => (headingOf(line)?.level ?? 7) <= level);
  return [start + 1, end === -1 ? lines.length : start + 1 + end];
};
const headingSectionRange = (lines, heading) => {
  const wanted = headingOf(heading);
  const starts = lines.flatMap((line, index) =>
    isHeading(line, wanted) ? [index] : []);
  const sameText = lines.filter(
    (line) => headingOf(line)?.text === wanted.text).length;
  assert.ok(sameText <= 1,
    `heading ${heading} must occur at most once, found ${sameText}`);
  return starts.length === 0
    ? null
    : sectionRange(lines, starts[0], wanted.level);
};
// The index of the one line satisfying the predicate:
// a second occurrence would shadow the first, and none
// leaves the judged block absent.
const onlyIndexAt = (lines, predicate, message) => {
  const starts = lines.flatMap((line, index) =>
    predicate(line) ? [index] : []);
  assert.equal(starts.length, 1, message);
  return starts[0];
};
// Every file under a directory, repository-relative,
// excluding root .git and node_modules at every level. A symlink or FIFO
// is refused rather than skipped, so content cannot sit
// outside the guards that walk the tree.
const walkFiles = (dir) => {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    if (dir === '.' && entry.name === '.git') continue;
    const rel = dir === '.' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walkFiles(rel));
    else if (entry.isFile()) files.push(rel);
    else assert.fail(`${rel} is neither a regular file nor a directory`);
  }
  return files;
};

// The LICENSE hash is taken over the CRLF-normalized
// text: .gitattributes pins eol=lf, and a checkout that
// still carries CRLF is the same license, not a
// different text. A lone CR is not a line ending that
// checkout produces, so it is not normalized away and
// changes the hash.
const licenseHashOf = (text) =>
  createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');

test('package.json carries the load-bearing manifest fields and no dangerous ones', () => {
  // What runs or installs is pinned: private, type, main,
  // the node engine, the known scripts' values, and the
  // license. Dependency blocks, loading redirects,
  // packageManager, platform restrictions, and lifecycle
  // script names npm or pnpm would run unasked are refused.
  // An additional ordinary script is inert unless invoked
  // and is allowed.
  const pkg = JSON.parse(read('package.json'));
  assert.ok(parseSemver(pkg.version), 'package.json version must be valid semver');
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'commonjs');
  assert.equal(pkg.main, 'server.js');
  assert.equal(pkg.license, 'AGPL-3.0-only');
  assert.equal(pkg.engines?.node, '>=22');
  for (const [name, command] of Object.entries({
    start: 'node server.js',
    test: 'node --test --test-timeout=60000',
    'test:coverage':
      'node --test --test-timeout=60000 --experimental-test-coverage --test-coverage-lines=95 --test-coverage-branches=90 --test-coverage-functions=90',
    check: 'node scripts/check-syntax.js',
  })) {
    assert.equal(pkg.scripts?.[name], command, `script ${name} is pinned`);
  }
  for (const name of [
    'preinstall', 'install', 'postinstall',
    'prepublish', 'publish', 'postpublish', 'prepublishOnly',
    'prepack', 'postpack',
    'preprepare', 'prepare', 'postprepare',
    'predependencies', 'dependencies', 'postdependencies',
    'prestart', 'poststart', 'pretest', 'posttest',
    'prestop', 'stop', 'poststop',
    'prerestart', 'restart', 'postrestart',
    'preversion', 'version', 'postversion',
    'preuninstall', 'uninstall', 'postuninstall',
    'preshrinkwrap', 'shrinkwrap', 'postshrinkwrap',
    'pnpm:devPreinstall',
    'precheck', 'postcheck',
    'pretest:coverage', 'posttest:coverage',
  ]) {
    assert.ok(!(name in (pkg.scripts ?? {})), `package.json must not carry lifecycle script ${name}`);
  }
  for (const key of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
    'bundledDependencies',
    'bundleDependencies',
    'bin',
    'directories',
    'exports',
    'imports',
    'module',
    'browser',
    'unpkg',
    'jsdelivr',
    'workspaces',
    'packageManager',
    'os',
    'cpu',
    'libc',
    'devEngines',
    'pnpm',
    'overrides',
    'publishConfig',
  ]) {
    assert.ok(!(key in pkg), `package.json must not carry ${key}`);
  }
  // The license field names AGPL-3.0-only; the LICENSE file
  // beside it must be that license's whole text, not
  // another text under the pinned name and not a truncated
  // or edited copy of it, so the whole text is pinned by
  // hash over its CRLF-normalized form (licenseHashOf).
  const licenseHash = licenseHashOf(read('LICENSE'));
  assert.equal(
    licenseHash,
    '8486a10c4393cee1c25392769ddd3b2d6c242d6ec7928e1414efff7dfb2f07ef',
    'LICENSE must be the whole AGPL-3.0 text the manifest names'
  );
});

// The guarded YAML files and the SHA-256 pins over their
// pinned lines, judged by the two tests below.
const guardedYaml = [
  ['.github/workflows/ci.yml', '22be3f8faff41884e9c54f2cb2e950b6934878a487af1b99c6bdbd1fd1452eb9'],
  ['.github/workflows/codeql.yml', '36c6f82bd76ad726758e5faa4d4d4fe46bff140b8d4fce2f54a19858760d572b'],
  ['.github/dependabot.yml', '65bd69fc918c71e31866e0f9412b1a8926b1351f14f11c46097b4b96857aa9af'],
  ['.github/release.yml', '25b441f3ca2a30313915f85647293313190ca945cf370b739479944c8f93dc12'],
];

test('the root and .github tree shapes admit only what this tree carries', () => {
  // A new root entry that is not a document -- an .npmrc
  // redirecting local npm runs, a lockfile, an editor or
  // tool config directory, CODEOWNERS, .env.example -- is a
  // deliberate addition and updates this guard in the same
  // change. Documents are the bilingual guard's to judge,
  // so .md names are not listed here.
  const rootEntries = fs.readdirSync(root).filter((name) => name !== '.git');
  const requiredRootEntries = [
    '.gitattributes', '.github', '.gitignore', 'LICENSE', 'docs',
    'package.json', 'scripts', 'server.js', 'src', 'test',
    'test-helpers',
  ];
  for (const required of requiredRootEntries) {
    assert.ok(rootEntries.includes(required), `root must carry ${required}`);
  }
  for (const name of rootEntries) {
    assert.ok(
      name.endsWith('.md') || requiredRootEntries.includes(name),
      `root entry ${name} is not a document or a known file`
    );
  }
  // The .github tree carries exactly the four known .yml
  // files. Anything else -- an extra workflow (new code
  // execution), a template, CODEOWNERS, FUNDING -- is a
  // deliberate addition and updates this guard in the same
  // change.
  assert.deepEqual(walkFiles('.github').sort(),
    guardedYaml.map(([rel]) => rel).sort());
  // .gitignore and .gitattributes stand exactly as pinned:
  // every non-blank, non-comment line, in order. A pattern
  // that hides tracked source, or a further attributes rule
  // overriding eol, is a casual edit this stops; an
  // intentional edit updates the pin in the same change.
  const pinnedLines = (rel) => rawLinesOf(read(rel))
    .filter((line) => line.trim() !== '' && !line.startsWith('#'));
  assert.deepEqual(pinnedLines('.gitignore'), [
    'node_modules/', '*.log', '.DS_Store', 'Thumbs.db',
    '.env*',
  ], '.gitignore lines are pinned exact');
  assert.deepEqual(pinnedLines('.gitattributes'),
    ['* text=auto eol=lf'],
    '.gitattributes must carry exactly the text=auto eol=lf rule');
});

// The guarded YAML files stand exactly as pinned below, by
// SHA-256 over their non-blank lines that are not full-line
// comments, in order, inline comments included (an action
// pin's version comment is part of its line), joined with
// LF. Inside a block scalar (`run: |`, `if: >-`, the forms
// these files use) every line is content -- a #-line there
// is shell or expression text, not a YAML comment -- so
// block-scalar lines are pinned whole, #-lines and interior
// blank lines included, until a non-blank line dedents to
// the key's indent or less (blank lines before that dedent
// are separators, not content, and stay free). Comment
// and blank-line edits outside a block scalar are free;
// any other edit is intentional and updates the hash in
// the same change (the failure output carries the actual
// hash). No YAML spelling is parsed or refused beyond
// this: a form not in these lines is not tracked, and if
// one is actually introduced and matters, add one
// representative case then.
const yamlPinnedLines = (text) => {
  const kept = [];
  let blockIndent = null;
  let pendingBlanks = 0;
  for (const line of rawLinesOf(text)) {
    if (blockIndent !== null) {
      if (line.trim() === '') {
        pendingBlanks++;
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent > blockIndent) {
        for (; pendingBlanks > 0; pendingBlanks--) kept.push('');
        kept.push(line);
        continue;
      }
      blockIndent = null;
      pendingBlanks = 0;
    }
    if (line.trim() === '' || /^[ \t]*#/.test(line)) continue;
    kept.push(line);
    if (/:\s*[|>][+-]?\s*$/.test(line)) {
      blockIndent = line.length - line.trimStart().length;
    }
  }
  return kept;
};
test('the guarded YAML files keep their exact pinned lines', () => {
  for (const [rel, hash] of guardedYaml) {
    const actual = createHash('sha256')
      .update(yamlPinnedLines(read(rel)).join('\n')).digest('hex');
    assert.equal(actual, hash, `${rel} pinned lines are exact`);
  }
});

// The gate values the development docs restate, derived
// from where they live -- package.json's scripts and the
// workflows' matrix and job names, in the forms those
// files use -- so changing a value and its pin in one
// place leaves the docs' statement failing here until it
// is updated in the same change. The values themselves
// stay pinned where they live: the script commands and
// the workflow lines above.
const gateFlags = (text) => {
  const flag = (name) => {
    const match = new RegExp(`--${name}=(\\d+)`).exec(text);
    return match === null ? null : Number(match[1]);
  };
  return {
    timeout: flag('test-timeout'),
    lines: flag('test-coverage-lines'),
    branches: flag('test-coverage-branches'),
    functions: flag('test-coverage-functions'),
  };
};
const gateValues = (() => {
  const scripts = JSON.parse(read('package.json')).scripts;
  const local = gateFlags(scripts['test:coverage']);
  assert.equal(gateFlags(scripts.test).timeout, local.timeout,
    'the test and test:coverage scripts state one timeout');
  const ciLines = rawLinesOf(read('.github/workflows/ci.yml'));
  const ciRuns = ciLines.filter((line) =>
    line.includes('node --test --test-timeout='));
  assert.equal(ciRuns.length, 1, 'ci.yml states its test run once');
  assert.deepEqual(gateFlags(ciRuns[0]), local,
    'the CI test run states the package.json timeout and coverage thresholds');
  // Matrix entries in the include form ci.yml uses; the
  // coverage leg is the entry stating coverage: true.
  const osLabels = {
    'ubuntu-latest': 'Ubuntu',
    'windows-latest': 'Windows',
    'macos-latest': 'macOS',
  };
  const legs = [];
  ciLines.forEach((line, index) => {
    const os = /^ {10}- os: (\S+)$/.exec(line);
    if (os === null) return;
    const node = /^ {12}node: (\d+)$/.exec(ciLines[index + 1] ?? '');
    assert.ok(node, `ci.yml matrix entry ${os[1]} states its node version`);
    assert.ok(osLabels[os[1]], `ci.yml matrix os ${os[1]} has no docs label`);
    legs.push({
      os: osLabels[os[1]],
      node: node[1],
      coverage: ciLines[index + 2] === '            coverage: true',
    });
  });
  assert.ok(legs.length > 0, 'ci.yml states its test matrix');
  const coverageLegs = legs.filter((leg) => leg.coverage);
  assert.equal(coverageLegs.length, 1,
    'ci.yml states exactly one coverage leg');
  const byOs = new Map();
  for (const leg of legs) {
    byOs.set(leg.os, [...(byOs.get(leg.os) ?? []), leg.node]);
  }
  // A job's name in the form the workflows use: the
  // four-space name line inside the two-space job block.
  const jobName = (rel, job) => {
    const lines = rawLinesOf(read(rel));
    const starts = lines.flatMap((line, index) =>
      line === `  ${job}:` ? [index] : []);
    assert.equal(starts.length, 1, `${rel} states the ${job} job once`);
    for (const line of lines.slice(starts[0] + 1)) {
      if (/^ {2}\S/.test(line)) break;
      const name = /^ {4}name: (.+)$/.exec(line);
      if (name !== null) return name[1];
    }
    assert.fail(`${rel} ${job} job states no name`);
  };
  return {
    ...local,
    legs,
    byOs,
    coverageLeg: coverageLegs[0],
    requiredChecks: [
      jobName('.github/workflows/ci.yml', 'gate'),
      jobName('.github/workflows/ci.yml', 'version'),
      jobName('.github/workflows/codeql.yml', 'analyze'),
    ],
  };
})();

test('the development docs state the gate timeout, coverage thresholds and matrix', () => {
  const matrixOf = (nodeLabel, joiner) =>
    [...gateValues.byOs]
      .map(([os, nodes]) => `${os}${joiner}${nodeLabel} ${nodes.join('/')}`)
      .join(', ');
  for (const [rel, statements] of [
    ['docs/development.md', [
      'npm run test:coverage  # coverage gate ' +
        `(line ${gateValues.lines}% / branch ${gateValues.branches}% / ` +
        `function ${gateValues.functions}%)`,
      `each test has a timeout of ${gateValues.timeout / 1000} seconds ` +
        `(\`--test-timeout=${gateValues.timeout}\`)`,
      `in a ${gateValues.legs.length}-way matrix (${matrixOf('Node', ' × ')})`,
      'runs with coverage flags on the ' +
        `${gateValues.coverageLeg.os} × Node ${gateValues.coverageLeg.node} leg`,
    ]],
    ['docs/ja/development.md', [
      'npm run test:coverage  # カバレッジゲート' +
        `（行${gateValues.lines}% / 分岐${gateValues.branches}% / ` +
        `関数${gateValues.functions}%）`,
      `テスト1件あたり${gateValues.timeout / 1000}秒のタイムアウトが` +
        `設定されます（\`--test-timeout=${gateValues.timeout}\`）`,
      `${gateValues.legs.length}通りの組み合わせ` +
        `（${matrixOf('Node.js', '×').replaceAll(', ', '、')}）`,
      `${gateValues.coverageLeg.os}×Node.js ${gateValues.coverageLeg.node}` +
        'の組み合わせでカバレッジフラグ付きで実行します',
    ]],
  ]) {
    const text = read(rel);
    for (const statement of statements) {
      assert.ok(text.includes(statement), `${rel} must state: ${statement}`);
    }
    assert.ok(text.includes('22.8'), `${rel} must state the coverage-flag floor`);
  }
});

test('the docs state the required checks in one table', () => {
  const expected = gateValues.requiredChecks;
  for (const [rel, heading] of [
    ['docs/development.md', '### Required checks'],
    ['docs/ja/development.md', '### 必須チェック'],
  ]) {
    const lines = proseLines(rel);
    const range = headingSectionRange(lines, heading);
    assert.ok(range, `${rel} must keep its required-checks section`);
    const rows = tableBodyRows(lines.slice(...range), `${rel} required checks`)
      .map((line) => splitTableRow(line)[0].trim().replace(/^`|`$/g, ''));
    assert.deepEqual(rows, expected, `${rel} required-check table`);
  }
});

// Literal requires anywhere in a line, not only in a
// top-level declaration: an indented, conditional or
// function-local require('...') loads the same module, so
// the bans below read every require('...'), require("...")
// and require.resolve spelling of both, wherever it
// stands. In the files those bans read (src/ and the
// checker) no comment or string carries such a spelling,
// so none is mistaken for a load; a trailing comment or
// string that grows one there is refused with the load it
// spells. Concatenated, template-literal and aliased
// specifiers are not tracked; if one is introduced and
// matters, add one representative case then.
const literalRequire =
  /\brequire(\.resolve)?\(\s*(?:'([^']+)'|"([^"]+)")\s*\)/g;
const literalRequires = (source) => [...source.matchAll(literalRequire)];
// Reachability below reads the declaration forms only: a
// const, let or var binding (the tree writes const; the
// other two are the same reading under another keyword,
// not a spelling family to enumerate), a destructuring
// close, or a bare call. Test fixtures embed require
// spellings as string data for child processes; those are
// not loads of this tree and create no edge here.
const declaredRequire =
  /^(?:(?:const|let|var) [^\n]*=|}\s*=|\s*)\s*require(\.resolve)?\((?:'([^']+)'|"([^"]+)")\);?/gm;
const declaredRequires = (source) => [...source.matchAll(declaredRequire)];
const countOf = (text, pattern) =>
  [...text.matchAll(new RegExp(pattern.source, pattern.flags + 'g'))].length;
// How often a key name itself is stated in a text, with
// its colon: a pinned injection line beside a duplicate
// key, a spread override, or the same spelling faked in
// a trailing comment or a string states the name twice,
// so counting the name beside the pinned line refuses
// each of those swaps. Computed keys, getters and
// post-call mutation state no such spelling and are not
// tracked.
const keyCountOf = (text, name) =>
  countOf(text, new RegExp(`\\b${name}\\s*:`));
// The code lines of a source, full-line comments removed:
// a wiring line left behind as a comment beside a swapped
// injection is not wiring, and counting it would bless the
// swap. Inline trailing comments are not stripped; the
// key-name counts above are what refuse a pinned spelling
// faked in one, or in a string.
const codeOnly = (source) =>
  source.split('\n').filter((line) => !line.trimStart().startsWith('//')).join('\n');
// The text of the one call to a factory in a source, from
// its name through the closing parenthesis balancing the
// opening one, so an injection is counted inside its
// destination call and not anywhere in the file: a line
// moved into another factory's object is absent here. The
// calls read this way in server.js carry no string or
// regex literal, so parenthesis counting reads them whole;
// a call that grows one updates this reading in the same
// change.
const callText = (source, factory) => {
  const starts = [...source.matchAll(new RegExp(`\\b${factory}\\(`, 'g'))];
  assert.equal(starts.length, 1,
    `server.js must call ${factory} exactly once`);
  const start = starts[0].index;
  let depth = 0;
  for (let i = start + factory.length; i < source.length; i++) {
    if (source[i] === '(') depth++;
    else if (source[i] === ')' && --depth === 0) {
      return source.slice(start, i + 1);
    }
  }
  assert.fail(`server.js ${factory} call is unterminated`);
};
const assertNoIndirectLoader = (source, label) => {
  assert.doesNotMatch(source, /\b(?:createRequire|mainModule|_load)\b/,
    `${label}: indirect loader spellings are refused`);
  assert.doesNotMatch(source, /\bimport\s*\(/,
    `${label}: dynamic import is refused`);
};
const assertNoConfigRead = (rel, source) => {
  const configPaths = new Set([
    path.join(root, 'src', 'config.js'),
    fs.realpathSync(path.join(root, 'src', 'config.js')),
  ]);
  const resolve = createRequire(path.join(root, rel)).resolve;
  for (const match of literalRequires(codeOnly(source))) {
    if (match[1]) continue;
    let target;
    try {
      target = resolve(match[2] ?? match[3]);
    } catch {
      continue;
    }
    assert.ok(!configPaths.has(target), `${rel} must not read config`);
  }
};
// The spelling pins below count lines in server.js and
// src/; a block comment could carry a pinned spelling
// beside a swapped value and satisfy the count, and
// telling comment from code would take a parser. The
// tree writes no block comments there, so the opening
// spelling itself is refused in those files -- in a
// string or regex too, which this reading does not tell
// apart from a comment.
test('server.js and src/ carry no block comments', () => {
  const rels = ['server.js',
    ...walkFiles('src').filter((file) => file.endsWith('.js'))];
  for (const rel of rels) {
    assert.ok(!read(rel).includes('/*'),
      `${rel}: block comments are refused`);
  }
});

test('the known header-parsing sites pin the one injected maxHeaderSize', () => {
  const config = codeOnly(read('src/config.js'));
  assert.equal(countOf(config, /\bmaxHeaderSizeBytes:/), 1,
    'config carries exactly one maxHeaderSizeBytes site');
  const configBanRels = walkFiles('src')
    .filter((file) => file.endsWith('.js') && file !== 'src/config.js');
  for (const rel of configBanRels) {
    const source = read(rel);
    assertNoIndirectLoader(source, rel);
    assertNoConfigRead(rel, source);
  }
  for (const rel of ['src/player.js', 'src/session.js']) {
    const source = codeOnly(read(rel));
    assert.equal(countOf(source, /\bmaxHeaderSize: maxHeaderSizeBytes,/), 1,
      `${rel} must pin maxHeaderSize exactly once`);
    assert.equal(keyCountOf(source, 'maxHeaderSize'), 1,
      `${rel} must state maxHeaderSize exactly once`);
  }
  const server = codeOnly(read('server.js'));
  const playerSite = callText(server, 'createPlayerClient');
  assert.equal(
    countOf(playerSite,
      /\bmaxHeaderSizeBytes: config\.maxHeaderSizeBytes,/), 1,
    'player site injects exactly once');
  assert.equal(keyCountOf(playerSite, 'maxHeaderSizeBytes'), 1,
    'player site states maxHeaderSizeBytes exactly once');
  const sessionSite = callText(server, 'createSessionProvider');
  assert.equal(
    countOf(sessionSite,
      /fetchImpl: \(\) => fetchSession\(agent, config\.maxHeaderSizeBytes\),/), 1,
    'session site injects exactly once');
  assert.equal(keyCountOf(sessionSite, 'fetchImpl'), 1,
    'session site states fetchImpl exactly once');
  const serverSite = callText(server, 'createServer');
  assert.equal(
    countOf(serverSite,
      /\bmaxHeaderSize: config\.maxHeaderSizeBytes,/), 1,
    'inbound server injects exactly once');
  assert.equal(keyCountOf(serverSite, 'maxHeaderSize'), 1,
    'inbound server states maxHeaderSize exactly once');
});

// server.js is the one wiring site: a swapped, dropped or
// moved injection (failure windows, budgets, retry/cooldown
// values, concurrency) changes upstream load or
// classification with no runtime test observing it, so each
// injected line is pinned exactly once inside its
// destination factory call (callText), in the spelling
// server.js uses, on code lines only (codeOnly): the
// original line kept as a comment beside a swapped
// injection does not satisfy the pin, and the same line
// standing in another factory's object does not either.
// The whole-file count beside it refuses a second copy
// standing in a wrong destination next to the right one,
// and the key-name count (keyCountOf) refuses a duplicate
// key, a spread override, or the pinned spelling faked in
// a trailing comment or a string beside the swapped
// value; block comments are refused whole above.
test('server wiring injects each config value into its one site', () => {
  const server = codeOnly(read('server.js'));
  const wiring = [
    ['createPlayerClient', [
      ['apiKey', 'apiKey'],
      ['timeoutMs', 'upstreamTimeoutMs'],
      ['maxInFlightDecodedBytes', 'maxInFlightDecodedBytes'],
    ]],
    ['createTtlCache', [
      ['ttlMs', 'cacheTtlMs'],
      ['maxEntries', 'cacheMaxEntries'],
      ['maxCharge', 'cacheMaxCharge'],
    ]],
    ['createSessionProvider', [
      ['poolSize', 'sessionPoolSize'],
      ['maxAgeMs', 'sessionMaxAgeMs'],
    ]],
    ['createStreamService', [
      ['foregroundRefreshWaitMs', 'upstreamTimeoutMs'],
      ['retryDelaysMs', 'retryDelaysMs'],
      ['refusalCooldownMs', 'refusalCooldownMs'],
      ['failureCacheMs', 'failureCacheMs'],
      ['longFailureCacheMs', 'longFailureCacheMs'],
      ['failureCacheMaxEntries', 'failureCacheMaxEntries'],
      ['failureCacheMaxCharge', 'failureCacheMaxCharge'],
    ]],
    ['createHandler', [
      ['bodyCacheMaxEntries', 'bodyCacheMaxEntries'],
      ['bodyCacheMaxCharge', 'bodyCacheMaxCharge'],
    ]],
  ];
  for (const [factory, injections] of wiring) {
    const destination = callText(server, factory);
    for (const [name, key] of injections) {
      const line = new RegExp(`\\b${name}: config\\.${key},`);
      assert.equal(countOf(destination, line), 1,
        `${factory} receives ${name}: config.${key} exactly once`);
      assert.equal(keyCountOf(destination, name), 1,
        `${factory} states ${name} exactly once`);
      assert.equal(countOf(server, line), 1,
        `${name}: config.${key} stands exactly once in server.js`);
    }
  }
  // The positional and shorthand pins below stand beside
  // a count of the factory call or the shorthand name in
  // its destination, so the pinned spelling faked in a
  // string beside a swapped argument states it twice.
  assert.equal(countOf(server, /\bcreateAgent\(/), 1,
    'server.js calls createAgent exactly once');
  assert.ok(server.includes(
    'createAgent(\n  config.httpsProxy,\n  config.upstreamConcurrency,\n  config.sessionPoolSize\n)'),
    'agent receives proxy, upstream cap and session pool in order');
  assert.equal(countOf(server, /\blimitConcurrency\(/), 1,
    'server.js calls limitConcurrency exactly once');
  assert.ok(server.includes('}),\n  config.upstreamConcurrency\n);'),
    'the limiter receives the upstream cap');
  assert.ok(server.includes('createPlayerClient({\n    agent,'),
    'the player receives the agent');
  assert.equal(
    countOf(callText(server, 'createPlayerClient'), /\bagent\b/), 1,
    'the player call states agent exactly once');
  assert.equal(
    countOf(callText(server, 'createPlayerClient'),
      /requestImpl: https\.request,/), 1,
    'the player receives https.request exactly once');
  assert.equal(
    keyCountOf(callText(server, 'createPlayerClient'), 'requestImpl'), 1,
    'the player call states requestImpl exactly once');
  assert.equal(countOf(server, /requestImpl: https\.request,/), 1,
    'requestImpl: https.request stands exactly once in server.js');
  assert.ok(server.includes(
    'createStreamService({\n  fetchPlayer,\n  cache,\n  session,'),
    'the service receives player, cache and session in order');
  for (const name of ['fetchPlayer', 'cache', 'session']) {
    assert.equal(
      countOf(callText(server, 'createStreamService'),
        new RegExp(`\\b${name}\\b`)), 1,
      `the service call states ${name} exactly once`);
  }
  assert.equal(
    countOf(callText(server, 'createHandler'), /\bservice\b/), 1,
    'the handler call states service exactly once');
  // The shutdown grace is stated in deployment.md as 10
  // seconds; no behavior test waits it out, so the constant
  // itself is pinned here against a silent change.
  assert.equal(countOf(server, /const SHUTDOWN_GRACE_MS = 10_000;/), 1,
    'the shutdown grace stays at the documented 10 seconds');
  assert.equal(countOf(server, /setTimeout\(forceShutdown, SHUTDOWN_GRACE_MS\)\.unref\(\);/), 1,
    'the grace constant is wired to the force-shutdown timer');
  // Stated once and used once: the pinned spelling faked
  // in a trailing comment or a string beside a changed
  // value states the name a third time.
  assert.equal(countOf(server, /\bSHUTDOWN_GRACE_MS\b/), 2,
    'the grace constant is stated and used exactly once each');
  // api.md promises 408 when receiving runs past the
  // request timeout; reaching it in a behavior test
  // would wait out the real 90 seconds, so the mapping
  // itself is pinned here against a silent change to
  // the generic 400. The key name stands once, so a
  // duplicate key, a spread override, or the pinned
  // spelling faked beside a changed mapping states it
  // twice.
  assert.equal(countOf(server,
    /ERR_HTTP_REQUEST_TIMEOUT: \[408, 'request timeout'\],/), 1,
    'the documented 408 answer stays mapped');
  assert.equal(countOf(server, /\bERR_HTTP_REQUEST_TIMEOUT\b/), 1,
    'the 408 key is stated exactly once');
});

test('the base-branch checker is one self-contained file', () => {
  // The version job extracts this single file from the base branch
  // and runs it alone, so every literal require, wherever it
  // stands in the file, must be a builtin.
  const checker = read('scripts/check-version-bump.js');
  const literals = literalRequires(codeOnly(checker));
  assert.ok(literals.length > 0, 'the checker requires its builtin');
  for (const match of literals) {
    const specifier = match[2] ?? match[3];
    assert.ok(specifier.startsWith('node:'),
      `checker must require only builtins: ${specifier}`);
  }
  assertNoIndirectLoader(checker, 'scripts/check-version-bump.js');
});

// The documentation guards share one scan of the tree: every
// Markdown file that exists is link-checked, so a new root
// document or a docs subdirectory cannot sit outside the
// check by not being listed here.
const docFiles = walkFiles('.')
  .filter((rel) => rel.endsWith('.md'))
  .sort();
// A lone CR is a line ending to CommonMark but not to the
// split('\n') scans below, so it is refused in the raw text
// of every guarded Markdown file. A CRLF pair stands:
// rawLinesOf reads it as the LF it pairs into.
for (const rel of docFiles) {
  assert.ok(!/\r(?!\n)/.test(read(rel)),
    `${rel}: a lone CR line break is refused`);
}

// Every document is one half of an English/Japanese pair:
// docs/<path> pairs with docs/ja/<path>, and any other
// <name>.md pairs with <name>.ja.md beside it.
const isJapaneseDoc = (rel) => rel.endsWith('.ja.md') || rel.startsWith('docs/ja/');
const japaneseCounterpart = (rel) =>
  rel.startsWith('docs/') ? `docs/ja/${rel.slice('docs/'.length)}` : rel.replace(/\.md$/, '.ja.md');
const englishDocs = docFiles.filter((rel) => !isJapaneseDoc(rel));
const docPairs = englishDocs.map((en) => [en, japaneseCounterpart(en)]);
// Fences in the form the documents use: a ``` run indented
// by at most three spaces (list indentation), an info
// string on the opening line, and a closing ``` alone.
// Other fence spellings are not tracked.
const fenceScan = function* (lines) {
  let inside = false;
  for (const line of lines) {
    const marker = /^ {0,3}```(.*)$/.exec(line);
    if (!inside && marker) {
      inside = true;
      yield { line, kind: 'open', info: marker[1].trim() };
    } else if (inside && marker && marker[1].trim() === '') {
      inside = false;
      yield { line, kind: 'close' };
    } else {
      yield { line, kind: inside ? 'inside' : 'outside' };
    }
  }
};
// Fenced code is example text, not prose: its #-comments
// are not headings and its bracketed text is not links.
// Excluded lines are blanked, not removed, so a locator
// reading this view maps line for line onto the raw text.
const proseText = (rel) =>
  [...fenceScan(rawLinesOf(read(rel)))]
    .map(({ line, kind }) => (kind === 'outside' ? line : ''))
    .join('\n');
const proseLines = (rel) => proseText(rel).split('\n');
// The fenced code alone: the commands and examples a
// reader runs, as against prose mentions of the same
// spellings (a negation, a note about another tool).
const fencedText = (rel) =>
  [...fenceScan(rawLinesOf(read(rel)))]
    .filter(({ kind }) => kind === 'inside')
    .map(({ line }) => line)
    .join('\n');
// Inline code is example text too. A code span opens with
// a run of backticks and closes with a run of the same
// length on the same line, so ``code ` inside`` is one
// span. A removed span leaves one placeholder character,
// so the text either side does not join.
const mapInlineCode = (text, replace) => {
  let kept = '';
  for (let i = 0; i < text.length;) {
    if (text[i] !== '`') {
      kept += text[i];
      i++;
      continue;
    }
    let run = 0;
    while (text[i + run] === '`') run++;
    let close = -1;
    for (let j = i + run; j < text.length && text[j] !== '\n';) {
      if (text[j] !== '`') {
        j++;
        continue;
      }
      let closing = 0;
      while (text[j + closing] === '`') closing++;
      if (closing === run) {
        close = j;
        break;
      }
      j += closing;
    }
    if (close === -1) {
      kept += text.slice(i, i + run);
      i += run;
      continue;
    }
    kept += replace(text.slice(i + run, close));
    i = close + run;
  }
  return kept;
};
const stripInlineCode = (text) => mapInlineCode(text, () => '\u0000');
const headingsOf = (rel) =>
  proseLines(rel).flatMap((line) => {
    const heading = headingOf(line);
    return heading ? [heading] : [];
  });
// Tables in the form the documents use: rows indented by
// at most three spaces, a leading and trailing pipe, and a
// |---| delimiter row under the header. Cells split on
// unescaped pipes only; \| is cell text and reads back as
// a pipe. Other table spellings are not tracked.
const isTableSeparator = (line) =>
  /^ {0,3}\|[ \t]*:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*[ \t]*\|[ \t]*$/.test(line ?? '');
const trimTableSpacing = (text) =>
  text.replace(/^[ \t]+|[ \t]+$/g, '');
const splitTableRow = (line) => {
  const rest = trimTableSpacing(line).replace(/^\|/, '');
  const cells = [];
  let start = 0;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] !== '|') continue;
    let backslashes = 0;
    while (rest[i - 1 - backslashes] === '\\') backslashes++;
    if (backslashes % 2 === 0) {
      cells.push(rest.slice(start, i));
      start = i + 1;
    }
  }
  cells.push(rest.slice(start));
  if (cells.length > 1 && cells[cells.length - 1] === '') cells.pop();
  return cells;
};
const restoreTableCell = (cell) => cell.replace(/\\\|/g, '|');
// The body rows of every table in these lines: the rows
// after a delimiter row, until a line that is not a table
// row. The delimiter row's cell count must match its
// header row's, or GitHub renders no table from it.
const tableBodyRows = (lines, label) => {
  const rows = [];
  let sawTable = false;
  let inBody = false;
  let headerCells = 0;
  lines.forEach((line, i) => {
    if (isTableSeparator(line)) {
      assert.ok(i > 0, `${label}: table delimiter row with no header row`);
      headerCells = splitTableRow(lines[i - 1]).length;
      assert.equal(
        splitTableRow(line).length,
        headerCells,
        `${label}: table delimiter row cell count must match its header row: ${line}`
      );
      sawTable = true;
      inBody = true;
      return;
    }
    if (inBody && /^ {0,3}\|/.test(line)) {
      // A body row with more cells than the header renders
      // with the extra cells dropped, hiding written
      // content from the reader; fewer renders empty cells.
      assert.equal(
        splitTableRow(line).length,
        headerCells,
        `${label}: table body row cell count must match its header row: ${line}`
      );
      rows.push(line);
      return;
    }
    inBody = false;
  });
  assert.ok(sawTable, `${label}: no table delimiter row`);
  return rows;
};
// One table cell as stated: spacing trimmed, escaped pipes
// restored, a lone code span read as the text it wraps.
const cellText = (cell) => {
  const text = restoreTableCell(trimTableSpacing(cell ?? ''));
  const code = /^`([^`]+)`$/.exec(text);
  return code ? code[1] : text;
};
// The line a named table starts on: its header row.
const tableStartAt = (lines, header) =>
  lines.findIndex((line) =>
    /^ {0,3}\|/.test(line) &&
    line.replace(/^[ \t]+/, '').startsWith(header));
// GitHub's heading anchor for the headings these documents
// carry: code-span text stands, the rest is lower-cased,
// punctuation dropped, and spaces hyphenated.
const slug = (heading) =>
  mapInlineCode(heading, (content) => content)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, '')
    .replace(/ /g, '-');
const anchorCache = new Map();
// A repeated heading is ordinary documentation: GitHub
// anchors the first at its slug and each later one at
// the slug with a -1, -2, ... suffix, so those are the
// anchors a link may name. (A canonical heading a guard
// locates by name must still stand once --
// headingSectionRange -- or the located section would
// shadow its twin.)
const anchorsFor = (rel) => {
  if (!anchorCache.has(rel)) {
    const anchors = new Set();
    for (const heading of headingsOf(rel)) {
      const base = slug(heading.text);
      let anchor = base;
      for (let suffix = 1; anchors.has(anchor); suffix++) {
        anchor = `${base}-${suffix}`;
      }
      anchors.add(anchor);
    }
    anchorCache.set(rel, anchors);
  }
  return anchorCache.get(rel);
};
// Link destinations in the form the documents use: a bare
// destination in ](destination), image sources included,
// so both destinations of a badge are seen. Angle-bracket
// destinations, titles, and reference definitions are not
// tracked.
const linkTargetsIn = (prose) =>
  [...prose.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]);
// Internal link targets as written; external schemes and
// protocol-relative destinations are not this repository's
// to resolve.
const isInternalTarget = (target) =>
  !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('//');
const internalLinks = (rel) =>
  linkTargetsIn(stripInlineCode(proseText(rel))).filter(isInternalTarget);
const decode = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    // Not valid percent-encoding: the raw form matches no
    // path or slug, so the check reports it as written.
    return text;
  }
};
const resolveLink = (rel, target) => {
  const hashAt = target.indexOf('#');
  const beforeHash = hashAt === -1 ? target : target.slice(0, hashAt);
  const rawAnchor = hashAt === -1 ? '' : target.slice(hashAt + 1);
  // A query selects a rendering, not a different file; the
  // path before it is what resolves. Path and anchor may
  // be percent-encoded; GitHub compares the decoded forms.
  // A percent-encoded slash or backslash in the path is
  // refused rather than decoded into a separator the
  // written path does not state.
  const rawPath = beforeHash.split('?')[0];
  assert.ok(
    !/%(?:2f|5c)/i.test(rawPath),
    `${rel}: link ${target} carries a percent-encoded slash or backslash in its path; write the literal separator`
  );
  const targetPath = decode(rawPath);
  const anchor = decode(rawAnchor);
  // An absolute-path destination resolves from the domain
  // root on GitHub, not from the repository, so it is
  // refused, not resolved as the relative form.
  assert.ok(
    !targetPath.startsWith('/'),
    `${rel}: link ${target} is an absolute path; write the relative form`
  );
  const resolved =
    targetPath === ''
      ? rel
      : path.posix.normalize(path.posix.join(path.posix.dirname(rel), targetPath));
  return { resolved, anchor };
};
test('inline documentation links, anchors and file tables resolve', () => {
  // A link between paired documents that crosses
  // languages points at the counterpart, apart from
  // stated exceptions such as docs/ja/README.md to
  // README.md (its registry row).
  // Pointing a same-language link across to the
  // other language's same-named document instead
  // (docs/api.md to docs/ja/configuration.md) is
  // drift the resolution alone cannot see, since that
  // document exists. A link whose text is exactly
  // 日本語 or English likewise points at the
  // counterpart, so crossing the header's
  // Documentation and 日本語 destinations fails
  // where the destinations alone still resolve and
  // one of them is the counterpart. A link whose text
  // merely begins with 日本語 or English (日本語版,
  // English version) is not read as a language switch.
  const counterpart = new Map(
    docPairs.flatMap(([en, ja]) => [[en, ja], [ja, en]]));
  const crossLanguageExceptions = new Set([
    'docs/ja/README.md\nREADME.md',
  ]);
  let checked = 0;
  for (const rel of docFiles) {
    const prose = stripInlineCode(proseText(rel));
    const targets = internalLinks(rel);
    for (const target of targets) {
      checked++;
      const { resolved, anchor } = resolveLink(rel, target);
      assert.ok(
        resolved !== '..' && !resolved.startsWith('../'),
        `${rel}: link ${target} escapes the repository`
      );
      const absolute = path.join(root, resolved);
      assert.ok(fs.existsSync(absolute), `${rel}: link target ${target} does not exist`);
      // A link to a directory renders its README on GitHub,
      // so that document is the link's target document; a
      // directory without one has no headings to anchor to.
      const targetDoc = fs.statSync(absolute).isDirectory()
        ? `${resolved}/README.md`
        : resolved;
      if (
        counterpart.has(rel) &&
        counterpart.has(targetDoc) &&
        isJapaneseDoc(rel) !== isJapaneseDoc(targetDoc)
      ) {
        assert.ok(
          counterpart.get(rel) === targetDoc ||
            crossLanguageExceptions.has(`${rel}\n${targetDoc}`),
          `${rel}: link ${target} crosses languages to ${targetDoc}, ` +
            'not its counterpart or a stated exception'
        );
      }
      if (anchor !== '') {
        const anchorFile = targetDoc;
        if (anchorFile !== resolved) {
          assert.ok(
            fs.existsSync(path.join(root, anchorFile)),
            `${rel}: anchor #${anchor} on directory ${resolved} with no README.md`
          );
        }
        assert.ok(
          anchorsFor(anchorFile).has(anchor),
          `${rel}: anchor #${anchor} not found in ${anchorFile}`
        );
      }
    }
    if (counterpart.has(rel)) {
      for (const match of prose.matchAll(/\[(?:日本語|English)\]\(([^)]*)\)/g)) {
        assert.equal(
          resolveLink(rel, match[1].trim()).resolved,
          counterpart.get(rel),
          `${rel}: language-switch link ${match[0]} must point at its counterpart`
        );
      }
    }
  }
  assert.ok(checked > 0, 'no internal documentation links checked');
  // The file tables list exactly the files they cover: a new
  // file without a row, and a row left behind by a deleted or
  // renamed file, are both documentation drift. The module
  // table covers server.js and everything under src/ (the
  // architecture document says so), whatever a file there is
  // named or typed; the scripts table likewise covers
  // everything under scripts/. The row set of the table
  // itself is judged whole -- every table body row under
  // its heading, whatever its first cell names -- so a row
  // naming a file outside the covered set is drift too.
  const tableRows = (rel, heading) => {
    const lines = proseLines(rel);
    const range = headingSectionRange(lines, heading);
    assert.ok(range, `${rel} must keep its file table heading`);
    // Every table body row in the section counts, in the
    // first table or a later one: a second table naming a
    // file outside the covered set is drift.
    return tableBodyRows(lines.slice(...range), `${rel} file table`)
      .map((line) => {
        const cell = cellText(splitTableRow(line)[0]);
        assert.ok(cell !== '', `${rel} file table: unjudgeable row: ${line}`);
        return cell;
      }).sort();
  };
  const sourceFiles = ['server.js', ...walkFiles('src')].sort();
  for (const [doc, heading] of [
    ['docs/architecture.md', '## Module layout'],
    ['docs/ja/architecture.md', '## モジュール構成'],
  ]) {
    assert.deepEqual(
      tableRows(doc, heading),
      sourceFiles,
      `${doc} module table must list exactly the source files`
    );
  }
  const scriptFiles = walkFiles('scripts').sort();
  for (const [doc, heading] of [
    ['docs/development.md', '## Scripts'],
    ['docs/ja/development.md', '## スクリプト一覧'],
  ]) {
    assert.deepEqual(
      tableRows(doc, heading),
      scriptFiles,
      `${doc} scripts table must list exactly the script files`
    );
  }
});
// The environment names src/config.js reads stand derived
// once in test-helpers/common.js (configEnvNames).
// https_proxy is read only to reject it, so the operator
// variables the docs state are the rest. A name added to or
// renamed in config.js leaves every restatement below
// failing until it is updated in the same change.
const operatorEnvNames = configEnvNames.filter((name) => name !== 'https_proxy');

test('the configuration tables state the environment variables and defaults', () => {
  // The defaults are the loaded config's own (testConfig,
  // read with the variables cleared), so changing a
  // default in src/config.js leaves the table failing
  // until it is updated; config.test.js pins the values
  // themselves. Which config value a variable's default
  // is, and how the table states it, is registered per
  // variable here: a variable added to src/config.js
  // fails on this registration until its stated default
  // is registered below, whatever the table says.
  const defaults = {
    PORT: `\`${testConfig.port}\``,
    CACHE_TTL_MS: {
      en: `\`${testConfig.cacheTtlMs}\` (${testConfig.cacheTtlMs / 3_600_000} hours)`,
      ja: `\`${testConfig.cacheTtlMs}\`（${testConfig.cacheTtlMs / 3_600_000}時間）`,
    },
    HTTPS_PROXY: { en: '(none)', ja: '（なし）' },
  };
  assert.deepEqual(
    Object.keys(defaults).sort(),
    [...operatorEnvNames].sort(),
    'register every operator variable\'s stated default in the ' +
      'defaults map in this test (and remove a variable ' +
      'src/config.js no longer reads)');
  const nameSequences = [];
  for (const [rel, heading, language] of [
    ['docs/configuration.md', '## Environment variables', 'en'],
    ['docs/ja/configuration.md', '## 環境変数', 'ja'],
  ]) {
    const lines = proseLines(rel);
    const range = headingSectionRange(lines, heading);
    assert.ok(range, `${rel} must keep its environment-variable section`);
    const pairs = tableBodyRows(
      lines.slice(...range), `${rel} environment-variable table`)
      .map((line) => {
        const cells = splitTableRow(line);
        return [cellText(cells[0]),
          restoreTableCell(trimTableSpacing(cells[1] ?? ''))];
      });
    nameSequences.push(pairs.map(([name]) => name));
    assert.deepEqual(
      [...nameSequences[nameSequences.length - 1]].sort(),
      [...operatorEnvNames].sort(),
      `${rel} environment-variable table must state the variables config reads`);
    for (const [name, stated] of pairs) {
      const expected = typeof defaults[name] === 'string'
        ? defaults[name]
        : defaults[name]?.[language];
      assert.equal(stated, expected,
        `${rel} ${name} default must agree with src/config.js`);
    }
  }
  assert.deepEqual(nameSequences[1], nameSequences[0],
    'the environment-variable tables must state the variables in one order');
});
test('documentation script mentions name existing scripts', () => {
  // A script name a fenced command tells a reader to run
  // must be one that exists, in the forms the documents
  // use: npm run X, npm test, npm start, and scripts/*.js
  // paths. A prose mention is wording, not a command --
  // "there is no npm run build step" states no script to
  // run -- and is not read here; the scripts table in the
  // development docs, judged exact above, is the canonical
  // list of script files. Other spellings are not tracked.
  const pkg = JSON.parse(read('package.json'));
  const scriptFiles = new Set(walkFiles('scripts'));
  let npmMentions = 0;
  for (const rel of docFiles) {
    const text = fencedText(rel);
    for (const match of text.matchAll(
      /\bnpm (?:run ([A-Za-z0-9][A-Za-z0-9:_-]*)|(test|start))\b/g
    )) {
      npmMentions++;
      const name = match[1] ?? match[2];
      assert.ok(Object.hasOwn(pkg.scripts, name),
        `${rel}: npm script ${name} does not exist in package.json`);
    }
    for (const match of text.matchAll(
      /(?<![A-Za-z0-9_/-])scripts\/([A-Za-z0-9._-]+\.js)\b/g
    )) {
      assert.ok(scriptFiles.has(`scripts/${match[1]}`),
        `${rel}: scripts/${match[1]} does not exist`);
    }
  }
  assert.ok(npmMentions > 0, 'no npm script mentions checked');
  // The development docs state what npm run check runs;
  // that statement is tied to the check command itself.
  assert.ok(read('docs/development.md').includes(
    '`npm run check` runs `scripts/check-syntax.js`.'));
  assert.ok(read('docs/ja/development.md').includes(
    '`npm run check` は `scripts/check-syntax.js` を実行します。'));
});
// The code fences a translation mirrors: their info strings
// in order. A code example present in one language and
// missing in the other is drift; prose-block and list-item
// counts are wording, and are not compared.
const fenceInfos = (rel) => {
  const fences = [];
  let inside = false;
  for (const { kind, info } of fenceScan(rawLinesOf(read(rel)))) {
    if (kind === 'open') {
      fences.push(info);
      inside = true;
    } else if (kind === 'close') {
      inside = false;
    }
  }
  // An unclosed fence turns the rest of the file into a
  // code block when rendered and takes it out of every
  // prose judgment, in both languages alike.
  assert.ok(!inside, `${rel} must not end inside a code fence`);
  return fences;
};

test('english and japanese documentation stay in step', () => {
  // The two languages are one document set: same files, same
  // heading structure and code fences, and each file linking
  // to its counterpart. Broken links are the link test's
  // job, in either language, and the repeated example and
  // benchmark numbers are checked for agreement below.
  assert.deepEqual(
    docFiles.filter(
      isJapaneseDoc
    ),
    docPairs.map(([, ja]) => ja).sort(),
    'every english document has a japanese counterpart and vice versa'
  );
  for (const [en, ja] of docPairs) {
    assert.deepEqual(
      headingsOf(ja).map((h) => h.level),
      headingsOf(en).map((h) => h.level),
      `${ja} heading structure must mirror ${en}`
    );
    assert.deepEqual(fenceInfos(ja), fenceInfos(en), `${ja} code fences must mirror ${en}`);
    // The language switch: each half links to the other, so a
    // reader can always cross over. The link text is the
    // documents' to choose; only the destination is checked.
    for (const [from, to] of [[en, ja], [ja, en]]) {
      assert.ok(
        internalLinks(from).some((target) => resolveLink(from, target).resolved === to),
        `${from} must link to its counterpart ${to}`
      );
    }
  }
  // The reading order in each index lists every document
  // in its tree exactly once, in the same order in both
  // languages: a new document left out of the index, a
  // duplicate, or an order only one language moved is
  // drift, even though its counterpart and links resolve.
  const readingOrders = [];
  for (const [index, prefix, registryHeader] of [
    ['docs/README.md', 'docs/', '| Topic |'],
    ['docs/ja/README.md', 'docs/ja/', '| 話題 |'],
  ]) {
    const indexLines = proseLines(index);
    const registryAt = tableStartAt(indexLines, registryHeader);
    assert.notEqual(registryAt, -1, `${index} must keep its source-of-truth table`);
    const linked = linkTargetsIn(stripInlineCode(indexLines.slice(0, registryAt).join('\n')))
      .filter(isInternalTarget)
      .map((target) => resolveLink(index, target).resolved)
      .filter((rel) => rel.startsWith(prefix) && rel !== index &&
        isJapaneseDoc(rel) === isJapaneseDoc(index));
    const listed = (prefix === 'docs/' ? englishDocs : docPairs.map(([, ja]) => ja))
      .filter((rel) => rel.startsWith(prefix) && rel !== index);
    assert.deepEqual(
      [...linked].sort(),
      listed.sort(),
      `${index} reading order must list exactly the documents in its tree`
    );
    readingOrders.push(linked);
  }
  assert.deepEqual(
    readingOrders[1],
    readingOrders[0].map((en) => docPairs.find(([pairEn]) => pairEn === en)[1]),
    'the japanese reading order must mirror the english order'
  );
  // The source-of-truth registry in each index is exact
  // the same way: its topic rows, in order, and the
  // destinations each row names. Deleting a topic, adding
  // one, or pointing a topic at another document is
  // registry drift, not prose rewording.
  const registry = (index, header) => {
    const lines = proseLines(index);
    const start = tableStartAt(lines, header);
    assert.notEqual(start, -1, `${index} must keep its source-of-truth table`);
    const rows = [];
    // Every table body row from the registry header on
    // counts, in this table or a later one. The header
    // row itself is included so the delimiter row is
    // judged against it.
    // Cells split on unescaped pipes only, and an escaped
    // pipe in the topic is read back as a pipe in the topic
    // string; what is judged is the topic string and the
    // destination list, not the rest of the source cell's
    // prose.
    for (const line of tableBodyRows(lines.slice(start), `${index} registry table`)) {
      const cells = splitTableRow(line).map(trimTableSpacing);
      // Exactly the topic and its source: a third cell is
      // stated registry content the destination scan would
      // otherwise never judge.
      assert.equal(cells.length, 2,
        `${index}: registry row must have exactly two cells: ${line}`);
      rows.push([
        restoreTableCell(cells[0]),
        linkTargetsIn(stripInlineCode(cells[1])),
      ]);
    }
    return rows;
  };
  assert.deepEqual(registry('docs/README.md', '| Topic |'), [
    ['Caller-facing contract and its numbers', ['api.md']],
    ['Format selection and classification', ['format-selection.md', 'architecture.md#terminology', 'architecture.md#fetch-routes']],
    ['Environment variables', ['configuration.md']],
    ['Public exposure and operations', ['deployment.md']],
    ['Security and trust boundaries', ['security-notes.md', '../SECURITY.md']],
    ['Internal state, limits, and expiries', ['state-and-limits.md', 'api.md#caching-and-state', 'architecture.md#caches']],
    ['Route priority order and terminology', ['architecture.md#terminology']],
    ['Development and CI', ['development.md']],
    ['Examples and benchmarks', ['../README.md']],
  ], 'docs/README.md source-of-truth registry is pinned');
  assert.deepEqual(registry('docs/ja/README.md', '| 話題 |'), [
    ['呼び出し元向けの仕様とその数値', ['api.md']],
    ['形式の選別と分類', ['format-selection.md', 'architecture.md#用語', 'architecture.md#取得経路']],
    ['環境変数', ['configuration.md']],
    ['公開・運用', ['deployment.md']],
    ['セキュリティと信頼境界', ['security-notes.md', '../../SECURITY.ja.md']],
    ['内部の状態・上限・期限', ['state-and-limits.md', 'api.md#キャッシュと状態', 'architecture.md#キャッシュ']],
    ['経路の優先順位と用語', ['architecture.md#用語']],
    ['開発・CI', ['development.md']],
    ['例とベンチマーク', ['../../README.ja.md']],
  ], 'docs/ja/README.md source-of-truth registry is pinned');
});
test('repeated documentation examples and benchmarks agree', () => {
  // The response example is repeated in both READMEs and
  // both API references, and the benchmark numbers in both
  // READMEs, under row labels in the same order
  // (Cold / Cached / Burst, コールド / キャッシュ時 /
  // バースト), so swapping two rows' labels over the
  // same numbers fails where the numbers alone agree.
  // The benchmark condition numbers and ms figures agree
  // between the languages. The client-timeout examples
  // state one value between their copies.
  const jsonBlocks = (rel, heading) => {
    const rawLines = rawLinesOf(read(rel));
    const range = headingSectionRange(proseLines(rel), heading);
    assert.ok(range, `${rel} must keep its response-example section`);
    const blocks = [];
    let body = null;
    for (const { line, kind, info } of fenceScan(rawLines.slice(...range))) {
      if (kind === 'open') {
        body = info === 'json' ? [] : null;
      } else if (kind === 'close') {
        if (body !== null) blocks.push(body.join('\n') + '\n');
        body = null;
      } else if (kind === 'inside' && body !== null) {
        body.push(line);
      }
    }
    assert.ok(blocks.length > 0, `${rel} carries the response example`);
    // Identical copies of an invalid example are still
    // drift: each block must be the JSON it claims to be.
    for (const block of blocks) {
      assert.doesNotThrow(
        () => JSON.parse(block),
        `${rel} response example must be valid JSON`
      );
    }
    return blocks;
  };
  const readmeEn = jsonBlocks('README.md', '## Response example');
  const readmeJa = jsonBlocks('README.ja.md', '## レスポンス例');
  const apiEn = jsonBlocks('docs/api.md', '## Response');
  const apiJa = jsonBlocks('docs/ja/api.md', '## レスポンス');
  // The whole block sequence agrees between the languages
  // of each document, and the first block -- the full
  // response example -- is identical in all four copies.
  assert.deepEqual(readmeJa, readmeEn,
    'README response-section JSON blocks must agree in order');
  assert.deepEqual(apiJa, apiEn,
    'API reference response-section JSON blocks must agree in order');
  assert.equal(apiEn[0], readmeEn[0]);
  const benchmarkFigure =
    /(?<![0-9A-Za-z._-])(\d+(?:,\d{3})*(?:\.\d+)?)\s*ms(?![A-Za-z0-9_])/g;
  const conditionFigure =
    /(?<![0-9A-Za-z._-])(\d+(?:,\d{3})*(?:\.\d+)?)(?:-(second)|秒)?/g;
  const benchmarks = (rel, rowLabels) => {
    const lines = proseLines(rel);
    const start = onlyIndexAt(
      lines,
      (line) => {
        const heading = headingOf(line);
        return heading?.level === 2 &&
          /(Benchmark|ベンチマーク)/.test(heading.text);
      },
      `${rel} must keep exactly one benchmarks section`);
    const sectionLines = lines.slice(...sectionRange(lines, start, 2));
    const section = sectionLines.join('\n');
    // The row labels are read at the table rows' starts,
    // not from the prose above the table, which names
    // the same cases in another order.
    const rowLabel = new RegExp(
      `^ {0,3}\\| (${rowLabels.join('|')})[:：]`);
    const rows = sectionLines.filter((line) => rowLabel.test(line));
    assert.deepEqual(
      rows.map((line) => rowLabel.exec(line)[1]),
      rowLabels,
      `${rel} benchmark row labels must stand in order`);
    // The condition numbers stand in the rows' first
    // cells, read whole on both sides the same way as
    // the figures below and compared by value, in row
    // order, each with its unit kind where it states
    // one -- second in English (1-second intervals),
    // 秒 in Japanese (1秒間隔), read as the same kind --
    // so a count or interval changed in one language
    // alone fails where
    // the ms figures still agree. A number added to a
    // first cell in one language alone is a stated
    // condition there and fails the same way.
    const unitKind = (match) => {
      return match[2] === undefined && !match[0].endsWith('秒')
        ? null
        : 'second';
    };
    const conditions = rows.flatMap((line) =>
      [...splitTableRow(line)[0].matchAll(conditionFigure)]
        .map((match) => [Number(match[1].replace(/,/g, '')), unitKind(match)]));
    // Benchmark figures are compared by value in the
    // ms form the READMEs use.
    return {
      figures: [...section.matchAll(benchmarkFigure)]
        .map((match) => Number(match[1].replace(/,/g, ''))),
      conditions,
    };
  };
  const readmeBenchmarks = benchmarks('README.md', ['Cold', 'Cached', 'Burst']);
  assert.ok(readmeBenchmarks.figures.length > 0,
    'README.md states benchmark numbers');
  assert.ok(readmeBenchmarks.conditions.length > 0,
    'README.md states benchmark condition numbers');
  assert.deepEqual(
    benchmarks('README.ja.md', ['コールド', 'キャッシュ時', 'バースト']),
    readmeBenchmarks);
  // The client-timeout examples state one value between
  // their copies, in seconds, in the three forms the
  // READMEs use: curl --max-time, AbortSignal.timeout in
  // milliseconds, and the Python timeout=. How many such
  // examples a document carries is its own choice -- a
  // further copy at the same value is another copy, not
  // drift -- so each document must state at least one and
  // every stated copy must agree; other spellings are not
  // tracked. No copy is fixed to a literal.
  const clientTimeoutValues = (text) => [
    ...[...text.matchAll(/--max-time (\d+(?:\.\d+)?)\b/g)]
      .map((match) => Number(match[1])),
    ...[...text.matchAll(/AbortSignal\.timeout\(([\d_]+)\)/g)]
      .map((match) => Number(match[1].replace(/_/g, '')) / 1000),
    ...[...text.matchAll(/, timeout=(\d+(?:\.\d+)?)\b/g)]
      .map((match) => Number(match[1])),
  ];
  const clientTimeouts = [
    'README.md', 'README.ja.md', 'docs/api.md', 'docs/ja/api.md',
  ].flatMap((rel) => {
    const seconds = clientTimeoutValues(read(rel));
    assert.ok(seconds.length > 0,
      `${rel} must state its client-timeout examples`);
    return seconds;
  });
  assert.deepEqual([...new Set(clientTimeouts)], [clientTimeouts[0]],
    'the client-timeout examples must agree between their copies');
  // The duration and expiresInSeconds example figures
  // agree across the READMEs and API references, the
  // abbreviated quick-start JSON copy included: both
  // copies stand in json fences, so the figures are read
  // from those fences by their field names. A figure
  // stated in prose for another video is not a copy of
  // this example and is not read here.
  const fieldFigureRels = [
    'README.md', 'README.ja.md', 'docs/api.md', 'docs/ja/api.md',
  ];
  const jsonFenceText = (rel) => {
    const lines = [];
    let inJson = false;
    for (const { line, kind, info } of fenceScan(rawLinesOf(read(rel)))) {
      if (kind === 'open') inJson = info === 'json';
      else if (kind === 'close') inJson = false;
      else if (kind === 'inside' && inJson) lines.push(line);
    }
    return lines.join('\n');
  };
  for (const field of ['duration', 'expiresInSeconds']) {
    const figures = fieldFigureRels.flatMap((rel) => {
      const found = [...jsonFenceText(rel).matchAll(
        new RegExp(`"${field}":\\s*(\\d+)`, 'g'))]
        .map((match) => Number(match[1]));
      assert.ok(found.length > 0, `${rel} must state the ${field} example`);
      return found;
    });
    assert.deepEqual([...new Set(figures)], [figures[0]],
      `the ${field} example figures must agree between their copies`);
  }
  // The example video ID in the response example's json
  // fences is one example in every copy. The value is
  // read whole and its length asserted, so a copy
  // lengthened past the stated 11 characters is read and
  // refused instead of falling out of an 11-character
  // match unseen. The track example's "id": "en.4" is not
  // this form: its value carries a dot the ID alphabet
  // does not. An ID stated elsewhere -- a request example
  // for another video, say -- is not a copy of the
  // response example and is not read here.
  const exampleIds = fieldFigureRels.flatMap((rel) => {
    const found = [...jsonFenceText(rel).matchAll(/"id":\s*"([A-Za-z0-9_-]+)"/g)]
      .map((match) => match[1]);
    for (const id of found) {
      assert.equal(id.length, 11,
        `${rel}: example video ID must be 11 characters: ${id}`);
    }
    assert.ok(found.length > 0, `${rel} must state the example video ID`);
    return found;
  });
  assert.deepEqual([...new Set(exampleIds)], [exampleIds[0]],
    'the example video ID must agree between its copies');
  // The default port at its canonical statements: the
  // quick-start line stating it and the startup message.
  // Another port stated for another purpose -- the
  // upstream port, a custom PORT example -- is not that
  // statement and is not read here.
  for (const [rel, portPattern] of [
    ['README.md', /listens on port (\d+) by default/g],
    ['README.ja.md', /既定はポート(\d+)/g],
  ]) {
    const statedPorts = [...read(rel).matchAll(portPattern)]
      .map((match) => match[1]);
    assert.ok(statedPorts.length > 0,
      `${rel} must state its default port in prose`);
    assert.deepEqual([...new Set(statedPorts)], [String(testConfig.port)],
      `${rel} every stated default port must be the default port`);
    assert.ok(
      read(rel).includes(
        `youtube-stream-api listening on :${testConfig.port}`),
      `${rel} must state the startup message ` +
        `youtube-stream-api listening on :${testConfig.port}`);
  }
});

// The contract tables state the caller-facing shape in
// structured cells: a status, a header name, a field and
// its type, a route, a job. Those cells are pinned in
// order in both languages, so a row added, removed or
// renamed in one language alone fails instead of drifting;
// changing both languages and the pin together is the
// intentional-edit path. The prose cells
// beside them are not compared, beyond the structured
// values a row states in code spans.
const tableCells = (lines, label) =>
  tableBodyRows(lines, label).map((line) =>
    splitTableRow(line).map(cellText));
const sectionTableCells = (rel, heading) => {
  const lines = proseLines(rel);
  const range = headingSectionRange(lines, heading);
  assert.ok(range, `${rel} must keep its ${heading} section`);
  return tableCells(lines.slice(...range), `${rel} ${heading} table`);
};
test('the contract tables state their structured cells', () => {
  const statuses = [
    '400', '403', '404', '405', '408', '417', '431', '500', '501', '502', '503',
  ];
  // A header row's stated values are its description
  // cell's code spans, exact in order. The Connection
  // row's spans stand in a different order in each
  // language's sentence, so its list is per language
  // below; every other row's list is shared.
  const headerValues = {
    'Content-Type': ['application/json; charset=utf-8'],
    'Cache-Control': ['no-store'],
    'X-Cache': ['HIT', 'MISS'],
    'Content-Encoding': ['gzip'],
    Vary: ['Accept-Encoding'],
    'X-Content-Type-Options': ['nosniff'],
    Allow: ['GET'],
  };
  const codeSpansOf = (cell) =>
    [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  const headerNames = [
    'Content-Type', 'Content-Length', 'Cache-Control', 'X-Cache',
    'X-Response-Time', 'Date', 'Connection', 'Content-Encoding',
    'Vary', 'X-Content-Type-Options', 'Allow',
  ];
  const fieldTables = [
    [['id', 'string'], ['title', 'string | null'],
      ['duration', 'number | null'], ['expiresInSeconds', 'number'],
      ['streams', 'object']],
    [['itag', 'number | null'], ['quality', 'string | null'],
      ['container', 'string'], ['codecs', 'string | null'],
      ['width', 'number | null'], ['height', 'number | null'],
      ['fps', 'number | null'], ['bitrate', 'number | null'],
      ['size', 'number | null'], ['url', 'string']],
    [['itag', 'number | null'], ['container', 'string'],
      ['codecs', 'string | null'], ['bitrate', 'number | null'],
      ['sampleRate', 'number | null'], ['size', 'number | null'],
      ['track', 'object | null'], ['url', 'string']],
  ];
  for (const [
    rel, headings, required, lengthPattern, trackTypes, connectionValues,
  ] of [
    ['docs/api.md',
      ['## Errors', '## Response headers', '### GET /api/stream',
        '### Top-level fields', '### Video fields (video)',
        '### Audio fields (audio)', '#### track'],
      'Yes', /(\d+) characters\b/g,
      '`id` and `label` are strings, `isDefault` is a boolean',
      ['keep-alive', 'close', 'close', 'Expect', '100-continue',
        'Keep-Alive: timeout=75, max=128']],
    ['docs/ja/api.md',
      ['## エラー', '## レスポンスヘッダー', '### GET /api/stream',
        '### トップレベルフィールド', '### 映像フィールド（video）',
        '### 音声フィールド（audio）', '#### track'],
      '○', /(\d+)文字/g,
      '`id` と `label` は文字列、`isDefault` は真偽値',
      ['keep-alive', 'close', 'Expect', '100-continue', 'close',
        'Keep-Alive: timeout=75, max=128']],
  ]) {
    // The error table's status column, exact in set and
    // order; the meaning prose beside it is not fixed.
    assert.deepEqual(
      sectionTableCells(rel, headings[0]).map((row) => row[0]),
      statuses,
      `${rel} error table must state the statuses in order`);
    // The header table's names in order, each row
    // stating its structured value where it has one:
    // the description cell's code spans exactly.
    const headers = sectionTableCells(rel, headings[1]);
    assert.deepEqual(headers.map((row) => row[0]), headerNames,
      `${rel} header table must state the headers in order`);
    for (const row of headers) {
      const values = row[0] === 'Connection'
        ? connectionValues
        : headerValues[row[0]];
      if (values !== undefined) {
        assert.deepEqual(codeSpansOf(row[1] ?? ''), values,
          `${rel} ${row[0]} row must state its values as its code spans`);
      }
    }
    // The query table: the one parameter, its type, that
    // it is required, and its stated length in the form
    // the documents use (11 characters / 11文字).
    const query = sectionTableCells(rel, headings[2]);
    assert.equal(query.length, 1,
      `${rel} query table must state one parameter`);
    assert.deepEqual(query[0].slice(0, 3), ['id', 'string', required],
      `${rel} query table must state id, string, required`);
    const lengthFigures =
      [...query[0].join(' ').matchAll(lengthPattern)]
        .map((match) => Number(match[1]));
    assert.ok(lengthFigures.length > 0,
      `${rel} query table must state the id length`);
    assert.deepEqual([...new Set(lengthFigures)], [11],
      `${rel} every stated id length must be 11`);
    // The response field tables: field and type, in
    // order, at the top level and in each group.
    for (const [index, fields] of fieldTables.entries()) {
      assert.deepEqual(
        sectionTableCells(rel, headings[3 + index])
          .map((row) => row.slice(0, 2)),
        fields,
        `${rel} ${headings[3 + index]} table must state fields and types`);
    }
    // The track shape stated in prose under the audio
    // table: the example form and each member's type.
    const trackLines = proseLines(rel);
    const trackRange = headingSectionRange(trackLines, headings[6]);
    assert.ok(trackRange, `${rel} must keep its track section`);
    const trackText = trackLines.slice(...trackRange).join('\n');
    assert.ok(
      trackText.includes(
        '{ "id": "en.4", "label": "English original", "isDefault": true }'),
      `${rel} track section must state the track form`);
    assert.ok(trackText.includes(trackTypes),
      `${rel} track section must state the track member types`);
  }
  // The architecture route table's order is the fetch
  // roles' order, intentionally not the priority order,
  // and the terminology priority line states the merge
  // priority once. Other sections do not restate either
  // order; these are the canonical statements.
  for (const [rel, heading, priorityLabel] of [
    ['docs/architecture.md', '## Fetch routes', 'Route priority order'],
    ['docs/ja/architecture.md', '## 取得経路', '経路の優先順位'],
  ]) {
    const routeNames = (text) =>
      [...text.matchAll(/\b(VISIONOS|ANDROID_VR|IOS_PRODUCER|IOS)\b/g)]
        .map((match) => match[1]);
    // A terminology bullet in the form the documents
    // use: - **Label**: in English, - **Label**： in
    // Japanese. Other shapes are not tracked.
    const labelledLines = (label) => proseLines(rel)
      .filter((line) => line.startsWith(`- **${label}**:`) ||
        line.startsWith(`- **${label}**：`));
    assert.deepEqual(
      sectionTableCells(rel, heading).map((row) => row[0]),
      ['VISIONOS', 'ANDROID_VR', 'IOS', 'IOS_PRODUCER'],
      `${rel} route table must state the routes in order`);
    // Every priority line under the label states the
    // same order: a restatement at the same order is
    // another copy, one at a different order is drift.
    const priorityLines = labelledLines(priorityLabel);
    assert.ok(priorityLines.length > 0,
      `${rel} must state the route priority order`);
    for (const line of priorityLines) {
      assert.deepEqual(
        routeNames(line),
        ['VISIONOS', 'IOS', 'ANDROID_VR', 'IOS_PRODUCER'],
        `${rel} route priority order must stand as stated`);
    }
  }
  // The CI job table's first column, in both languages.
  const ciTableRels = ['docs/development.md', 'docs/ja/development.md'];
  for (const rel of ciTableRels) {
    // The CI job table stands before its section's first
    // subsection; level 6 ends the range at a heading of
    // any level, so the subsection's table does not join it.
    const lines = proseLines(rel);
    const start = onlyIndexAt(
      lines, (line) => isHeading(line, headingOf('## CI')),
      `${rel} must keep exactly one ## CI heading`);
    assert.deepEqual(
      tableCells(lines.slice(...sectionRange(lines, start, 6)), `${rel} CI table`)
        .map((row) => row[0]),
      ['test', 'gate', 'version', 'release'],
      `${rel} CI table must state the jobs in order`);
  }
  // The API overview table before the contents: its
  // rows in order and the structured values they state,
  // read whole: the base-URL code span exact with every
  // localhost port in the row the stated one, the
  // authentication and protocol cells whole, and the
  // response-format code span exact.
  const apiOverviewEntries = [
    ['docs/api.md', '## Contents',
      ['Base URL', 'Authentication', 'Protocol', 'Response format'],
      'None'],
    ['docs/ja/api.md', '## 目次',
      ['ベースURL', '認証', 'プロトコル', 'レスポンス形式'],
      'なし'],
  ];
  for (const [rel, contents, rowLabels, authentication] of apiOverviewEntries) {
    const lines = proseLines(rel);
    const end = onlyIndexAt(
      lines, (line) => isHeading(line, headingOf(contents)),
      `${rel} must keep exactly one ${contents} heading`);
    const overview = tableCells(lines.slice(0, end), `${rel} overview table`);
    assert.deepEqual(overview.map((row) => row[0]), rowLabels,
      `${rel} overview table must state its rows in order`);
    assert.deepEqual(codeSpansOf(overview[0][1] ?? ''),
      [`http://localhost:${testConfig.port}`],
      `${rel} overview base URL must state the default port`);
    assert.equal(overview[1][1], authentication,
      `${rel} overview authentication must stand as stated`);
    assert.equal(overview[2][1], 'HTTP/1.x',
      `${rel} overview protocol must stand as stated`);
    assert.ok(/\bJSON\b/.test(overview[3].join(' ')),
      `${rel} overview response format must state JSON`);
    assert.deepEqual(codeSpansOf(overview[3][1] ?? ''),
      ['Content-Type: application/json; charset=utf-8'],
      `${rel} overview response format must stand as stated`);
  }
});
test('every stated endpoint names the one path and parameter', () => {
  // The endpoint as a fenced command states it -- the
  // request a reader runs -- names the one path, with
  // exactly one id parameter; further parameters stand,
  // because unknown parameters are ignored and an example
  // may state one to say so. A prose mention is wording:
  // stating that /api/stream/extra returns 404, or that
  // an unknown parameter is ignored, states the current
  // contract and is not read here. Including a longer
  // path built on the one path in a command
  // (/api/stream/extra, /api/stream2, /api/stream%2Fextra,
  // /api/stream.json, /api/stream~extra) would tell the
  // reader to run a second endpoint, so the boundary
  // after the one path is asserted, not assumed by the
  // pattern. A dot continues the path only before a
  // letter or digit; a sentence-final dot after the path
  // is prose punctuation, not a suffix.
  let occurrences = 0;
  for (const rel of docFiles) {
    const text = fencedText(rel);
    for (const match of text.matchAll(/\/api\/stream/g)) {
      occurrences++;
      const rest = text.slice(match.index + match[0].length);
      assert.ok(!/^[A-Za-z0-9/_~%-]/.test(rest) &&
        !/^\.[A-Za-z0-9]/.test(rest),
        `${rel}: stated endpoint continues past /api/stream: ${rest.slice(0, 20)}`);
      if (!rest.startsWith('?')) continue;
      const query = /^\?([^\s`'"()[\]{}<>|*]+)/.exec(rest);
      assert.ok(query, `${rel}: /api/stream? states no parameter`);
      const parts = query[1].split('&');
      if (parts[parts.length - 1] === '') parts.pop();
      assert.deepEqual(
        parts.map((part) => part.split('=')[0]).filter((name) => name === 'id'),
        ['id'],
        `${rel}: /api/stream query must state exactly one id parameter`);
    }
  }
  assert.ok(occurrences > 0, 'no endpoint occurrences checked');
});
test('paired documents carry the same table row counts', () => {
  // Beyond the contract tables pinned above, the two
  // languages carry the same number of table body rows
  // in each paired document, so a row added to a table
  // in one language alone -- a state row, a measure
  // row -- fails instead of standing untranslated. The
  // cost is the same structural sync the heading and
  // fence parity already require: a legitimate row
  // added to one language must land in the other in
  // the same change, and a wrong row added to both
  // languages alike is not read here.
  const rowCount = (rel) => {
    const lines = proseLines(rel);
    if (!lines.some((line) => isTableSeparator(line))) return 0;
    return tableBodyRows(lines, `${rel} tables`).length;
  };
  for (const [en, ja] of docPairs) {
    assert.equal(rowCount(ja), rowCount(en),
      `${ja} table row count must mirror ${en}`);
  }
});
test('the stated numeric constants agree with their sources', () => {
  // State and limits calls itself the source for its
  // numbers, and the same numbers are restated in the
  // API reference, deployment and the READMEs. A figure
  // changed in one language alone is drift the row
  // counts cannot see. Config-derived figures are tied
  // by their row or line label to the real config
  // values, so changing the code and one language
  // leaves the other
  // language failing; figures fixed inside one module
  // (the gzip floor and concurrency, the keep-alive
  // advertisement, the shutdown grace, the socket-pool
  // and history caps, and the like) are fixed literally
  // in each language's stated form; the README badges
  // are fixed as the strings they state. No general
  // numeric comparison between the languages is
  // attempted: the two texts state different figures
  // in prose by design, and only these labelled
  // statements are read.
  const mib = 1_024 * 1_024;
  const perNodeCharge = 128;
  const cacheMiB = testConfig.cacheMaxCharge / mib;
  const cacheEntries = testConfig.cacheMaxEntries;
  const bodyEntries = testConfig.bodyCacheMaxEntries;
  const failureEntries = testConfig.failureCacheMaxEntries;
  const sessionPoolSize = testConfig.sessionPoolSize;
  const bodyMiB = testConfig.bodyCacheMaxCharge / mib;
  const failureMiB = testConfig.failureCacheMaxCharge / mib;
  const decodedMiB = testConfig.maxInFlightDecodedBytes / mib;
  const concurrency = testConfig.upstreamConcurrency;
  const upstreamTimeoutMs = testConfig.upstreamTimeoutMs;
  const failureMs = testConfig.failureCacheMs;
  const longFailureMs = testConfig.longFailureCacheMs;
  const cooldownMs = testConfig.refusalCooldownMs;
  const sessionMaxAgeHours = testConfig.sessionMaxAgeMs / 3_600_000;
  const headerBytes = testConfig.maxHeaderSizeBytes;
  const retryDelays = testConfig.retryDelaysMs;
  const headerKiB = headerBytes / 1024;
  const engines = JSON.parse(read('package.json')).engines.node;
  const nodeFloor = Number(/(\d+)/.exec(engines)[1]);
  // The shutdown grace the deployment docs state, derived
  // from the constant server.js wires to its timer (the
  // wiring guard pins the constant itself), so changing
  // the constant and its pin leaves the docs failing
  // until they state the new grace.
  const shutdownGrace = /const SHUTDOWN_GRACE_MS = ([\d_]+);/
    .exec(read('server.js'));
  assert.ok(shutdownGrace, 'server.js must state SHUTDOWN_GRACE_MS');
  const shutdownGraceSeconds =
    Number(shutdownGrace[1].replace(/_/g, '')) / 1000;
  // A figure with its unit in the forms the documents
  // use: unsigned digits with optional thousands commas
  // or a decimal part, then a space or hyphen and the
  // unit. Other spellings are not tracked.
  const figurePattern = (unit) => new RegExp(
    String.raw`(?<![0-9A-Za-z._-])` +
      String.raw`(\d+(?:,\d{3})*(?:\.\d+)?)` +
      String.raw`[ -]?(?:${unit})(?![0-9A-Za-z_])`,
    'g');
  const figuresOf = (text, pattern) =>
    [...text.matchAll(pattern)]
      .map((match) => Number(match[1].replace(/,/g, '')));
  const assertFigures = (text, pattern, expected, message) => {
    const figures = figuresOf(text, pattern);
    assert.ok(figures.length > 0, `${message}: no figure stated`);
    if (Array.isArray(expected)) {
      assert.deepEqual(figures, expected, message);
    } else {
      assert.deepEqual([...new Set(figures)], [expected], message);
    }
  };
  // A labelled table row, exactly one in its section:
  // a second row under the same label would stand
  // beside the first for the reader while a first-row
  // reading answered for both.
  const labelledRow = (rel, heading, label) => {
    const rows = sectionTableCells(rel, heading)
      .filter((cells) => cells[0] === label);
    assert.equal(rows.length, 1,
      `${rel} must keep exactly one ${label} row`);
    return rows[0];
  };
  const labelledCell = (rel, heading, label) =>
    labelledRow(rel, heading, label)[1] ?? '';
  // The lines stating a labelled form: at least one, and
  // every such line is judged, so a restatement at the
  // same value stands and one at a different value fails.
  const statedLines = (rel, pattern, label) => {
    const lines = proseLines(rel)
      .filter((line) => pattern.test(line));
    assert.ok(lines.length > 0,
      `${rel} must state ${label}`);
    return lines.join('\n');
  };
  // Every match of the labelled form on the stated
  // lines agrees, not only the first: a second figure
  // appended to a line is a second statement.
  const assertLineFigures = (rel, pattern, expected, label) => {
    const line = statedLines(rel, pattern, label);
    assertFigures(
      line, new RegExp(pattern.source,
        pattern.flags.includes('i') ? 'gi' : 'g'), expected,
      `${rel} ${label} must agree with the code`);
  };
  const sectionText = (rel, heading) => {
    const lines = proseLines(rel);
    const range = headingSectionRange(lines, heading);
    assert.ok(range, `${rel} must keep its ${heading} section`);
    return lines.slice(...range).join('\n');
  };
  const stateLimitEntries = [
    ['docs/state-and-limits.md', '## Main state inventory',
      'docs/api.md', 'docs/deployment.md', {
        units: {
          entries: String.raw`entries\b`,
          mib: String.raw`MiB\b`,
          kib: String.raw`KiB\b`,
          seconds: String.raw`seconds?\b`,
          hours: String.raw`hours\b`,
          slots: String.raw`slots\b`,
          times: String.raw`times\b`,
          bytes: String.raw`bytes\b`,
          ms: String.raw`ms\b`,
        },
        fetchCache: 'Fetch-result cache',
        failureCache: 'Failure cache',
        bodyCache: 'Body cache',
        waitRecords: 'Post-disconnection wait records',
        cooldownExemption: 'Cooldown exemption records',
        cooldownWindow: 'Cooldown window',
        sessionPool: 'Session pool',
        replacementHistory: 'Replacement history',
        priorityQueue: 'Fetch wait queue (priority and normal lanes)',
        socketPool: 'Upstream socket pool',
        proxyQueue:
          'Proxy pending-connection queue (only when `HTTPS_PROXY` is set)',
        decoded: 'Decoded-byte reservations during fetching (player fetches only)',
        inProgressRounds: 'In-progress rounds',
        recordsReceived:
          'Records of received connections and in-progress responses',
        architecture: 'docs/architecture.md',
        limits: '## Fetch and connection limits',
        playerDeadline: 'Overall deadline for one player fetch',
        retry: 'Session-replacement retry',
        foregroundWait: 'Foreground session-replacement wait',
        handlerExecutions: 'Handler executions at once',
        inboundConnections: 'Inbound connections at once',
        responseSettle: 'Response settle (queue wait and flush included)',
        cooldownLength: 'Cooldown window length',
        backgroundInterval:
          'Background session replacement throttle',
        sessionExpiry: 'Session expiry',
        sessionFetch: 'Overall deadline for one session fetch / socket inactivity',
        noRefetch: 'No re-fetch after a session fetch failure, or after storing a session that inherited an expired age',
        homepage: 'Homepage scan',
        playerBody: 'Player response body',
        header: 'Header portion of upstream responses (player and homepage)',
        connectHeaders: 'CONNECT response headers',
        connectTls: 'CONNECT + TLS handshake',
        drain: 'Draining of non-200 response bodies',
        bareCount: /(?<![0-9A-Za-z.,_-])(\d[\d,]*)(?![0-9A-Za-z_]|\.[0-9])/g,
        proxyCount: /at most (\d+)(?![0-9A-Za-z_]|\.[0-9])/g,
        priority: /after (\d+) consecutive priority/g,
        idleRetention:
          /Idle retention is at most (\d+) seconds\b/g,
        tcpKeepAlive:
          /probing starts after (\d+) seconds\b/g,
        perNodeState: /counted units at (\d+) per node\b/g,
        perNodeArch: /(\d+) per node for each\b/g,
        gzipFloor: /body of ([\d,]+) bytes or more\b/g,
        inProgressCount: /At most (\d+) handler executions\b/g,
        recordsCount: /(\d+) connections\b/g,
        leadingCount: /^(\d+)[,;]/g,
        firstHeaders: /first ([\d,]+) headers\b/g,
        expiry: '## How cache expiries are decided',
        postDisconnectionWait: 'Post-disconnection wait',
        waitAbout: /about (\d+) second\b/g,
        errorHeading: '## Errors',
        concurrencyHeading: '## Concurrency and wait time',
        cachingHeading: '## Caching and state',
        gzip: '### Content-Encoding (gzip)',
        gzipConcurrency: /At most (\d+) gzip compressions\b/gi,
        concurrencyLine: /At most (\d+) player fetches\b/gi,
        failureLine: /cached for (\d+) seconds/,
        longFailure: /long failure window is (\d+) seconds/,
        stateRequestsPerConnection: 'Requests on one received connection',
        headerReception: 'Header reception (both new and reused connections)',
        receptionOverall: 'Reception overall, headers and body combined',
        detection: /(\d+)-second intervals\b/g,
        keepAliveAbout: /about (\d+) second after\b/g,
        shutdown: /After at most (\d+) seconds/,
      }],
    ['docs/ja/state-and-limits.md', '## 主要な状態の一覧',
      'docs/ja/api.md', 'docs/ja/deployment.md', {
        units: {
          entries: String.raw`件`,
          mib: String.raw`MiB\b`,
          kib: String.raw`KiB\b`,
          seconds: String.raw`秒`,
          hours: String.raw`時間`,
          slots: String.raw`スロット`,
          times: String.raw`回`,
          bytes: String.raw`バイト`,
          ms: String.raw`ms\b`,
        },
        fetchCache: '取得結果キャッシュ',
        failureCache: '失敗キャッシュ',
        bodyCache: '本文キャッシュ',
        waitRecords: '切断後の待機記録',
        cooldownExemption: 'クールダウン免除の記録',
        cooldownWindow: 'クールダウン期間',
        sessionPool: 'セッションプール',
        replacementHistory: '差し替え履歴',
        priorityQueue: '取得待ちキュー（優先・通常レーン）',
        socketPool: '上流ソケットプール',
        proxyQueue: 'プロキシ接続待ちキュー（`HTTPS_PROXY` 設定時のみ）',
        decoded: '取得中の復号済みバイトの予約（player取得のみ）',
        inProgressRounds: '進行中のラウンド',
        recordsReceived: '受信接続・処理中応答の記録',
        architecture: 'docs/ja/architecture.md',
        limits: '## 取得・接続の上限',
        playerDeadline: 'player取得1回の全体の期限',
        retry: 'セッション差し替えを伴うリトライ',
        foregroundWait: '応答前のセッション差し替え待ち',
        handlerExecutions: '同時ハンドラー実行',
        inboundConnections: '同時受信接続',
        responseSettle: '応答完了（順番待ちと送信待ちを含む）',
        cooldownLength: 'クールダウン期間の長さ',
        backgroundInterval: '背景でのセッション差し替えのスロットル',
        sessionExpiry: 'セッションの期限',
        sessionFetch: 'セッション取得1回の全体の期限／ソケットの無通信期限',
        noRefetch: 'セッション取得失敗後、および期限切れの年齢を継承したセッションを格納した後の再取得禁止期間',
        homepage: 'ホームページの走査',
        playerBody: 'player応答本文',
        header: '上流応答のヘッダー部分（player・ホームページ）',
        connectHeaders: 'CONNECT応答ヘッダー',
        connectTls: 'CONNECT＋TLSハンドシェイク',
        drain: '非200応答本文の読み捨て',
        bareCount: /(?<![0-9A-Za-z.,_-])(\d[\d,]*)(?:件|個|つ)/g,
        proxyCount: /最大(\d+)件/g,
        priority: /優先実行が(\d+)回/g,
        idleRetention: /保持は最大(\d+)秒/g,
        tcpKeepAlive: /プローブは(\d+)秒/g,
        perNodeState: /ノードごとに(\d+)の計上単位/g,
        perNodeArch: /各ノードごとに(\d+)に加え/g,
        gzipFloor: /([\d,]+)バイト以上のレスポンス本文/g,
        inProgressCount: /最大(\d+)件のハンドラー実行/g,
        recordsCount: /(\d+)接続/g,
        leadingCount: /^(\d+)件/g,
        firstHeaders: /最初の([\d,]+)ヘッダー/g,
        expiry: '## キャッシュ期限の決め方',
        postDisconnectionWait: '切断後の待機',
        waitAbout: /約(\d+)秒/g,
        errorHeading: '## エラー',
        concurrencyHeading: '## 同時実行と待ち時間',
        cachingHeading: '## キャッシュと状態',
        gzip: '### Content-Encoding（gzip）',
        gzipConcurrency: /gzip圧縮は同時に最大(\d+)件/g,
        concurrencyLine: /player取得の同時実行数は全体で最大(\d+)件/,
        failureLine: /原則として(\d+)秒間キャッシュ/,
        longFailure: /長い失敗期間は(\d+)秒/,
        stateRequestsPerConnection: '受信接続1件あたりのリクエスト',
        headerReception: 'ヘッダー受信（新規・再利用接続とも）',
        receptionOverall: 'ヘッダーと本文を合わせた受信全体',
        detection: /(\d+)秒間隔/g,
        keepAliveAbout: /約(\d+)秒後/g,
        shutdown: /最大(\d+)秒が過ぎると/,
      }],
  ];
  for (const [rel, state, api, deployment, labels] of stateLimitEntries) {
    const unit = Object.fromEntries(
      Object.entries(labels.units)
        .map(([name, source]) => [name, figurePattern(source)]));
    const stateCell = (label) => labelledCell(rel, state, label);
    // Every same-label row in the document, read whole,
    // so a figure appended to the third cell is a second
    // statement of the same limit.
    const stateRowsText = (label) => tableCells(
      proseLines(rel), `${rel} tables`)
      .filter((cells) => cells[0] === label)
      .map((cells) => cells.join(' '))
      .join('\n');
    const limitCell = (label) => labelledCell(rel, labels.limits, label);
    // The three tables' row counts stand exact, so a row
    // added to either language cannot stand with its
    // figure unjudged below: adding a row updates the
    // count and adds its figure judgment in the same
    // change. Every numeric row of the three tables is
    // judged in this loop; the rows without a figure
    // state a bound by reference or no limit.
    assert.equal(sectionTableCells(rel, state).length, 15,
      `${rel} state inventory row count must stand as judged`);
    assert.equal(sectionTableCells(rel, labels.limits).length, 19,
      `${rel} limits row count must stand as judged`);
    assert.equal(sectionTableCells(rel, labels.expiry).length, 7,
      `${rel} expiry row count must stand as judged`);
    // The state inventory's limits, row by row: the
    // caches' entry caps and counted-size budgets, the
    // wait records, the single cooldown records, the
    // session pool, the replacement history, the socket
    // pool and its proxy queue, and the decoded
    // reservation. The unit-labelled figures are read
    // from every same-label row whole (stateRowsText);
    // the bare counts keep to the limit cell, where a
    // third cell's prose numbers are not the cap.
    assertFigures(stateRowsText(labels.fetchCache), unit.entries, cacheEntries,
      `${rel} fetch-result cache entry cap must agree with the code`);
    assertFigures(stateRowsText(labels.fetchCache), unit.mib, cacheMiB,
      `${rel} fetch-result cache budget must agree with the code`);
    assertFigures(stateRowsText(labels.failureCache), unit.entries, failureEntries,
      `${rel} failure cache entry cap must agree with the code`);
    assertFigures(stateRowsText(labels.failureCache), unit.mib, failureMiB,
      `${rel} failure cache budget must agree with the code`);
    assertFigures(stateRowsText(labels.bodyCache), unit.entries, bodyEntries,
      `${rel} body cache entry cap must agree with the code`);
    assertFigures(stateRowsText(labels.bodyCache), unit.mib, bodyMiB,
      `${rel} body cache budget must agree with the code`);
    assertFigures(stateRowsText(labels.waitRecords), unit.entries, 1000,
      `${rel} wait-record cap must stand as stated`);
    assertFigures(
      stateCell(labels.cooldownExemption), labels.bareCount, 1,
      `${rel} cooldown exemption record count must stand as stated`);
    assertFigures(stateCell(labels.cooldownWindow), labels.bareCount, 1,
      `${rel} cooldown window count must stand as stated`);
    assertFigures(stateRowsText(labels.sessionPool), unit.slots, sessionPoolSize,
      `${rel} session pool size must agree with the code`);
    assertFigures(
      stateRowsText(labels.replacementHistory), unit.entries, 16,
      `${rel} replacement history cap must stand as stated`);
    assertFigures(stateCell(labels.socketPool), labels.bareCount, 16,
      `${rel} socket pool cap must stand as stated`);
    assertFigures(stateCell(labels.proxyQueue), labels.proxyCount, 16,
      `${rel} proxy queue combined cap must stand as stated`);
    assertFigures(stateRowsText(labels.decoded), unit.mib, decodedMiB,
      `${rel} decoded-byte reservation must agree with the code`);
    assertFigures(
      stateCell(labels.inProgressRounds), labels.inProgressCount, 128,
      `${rel} in-progress round cap must stand as stated`);
    assertFigures(
      stateCell(labels.recordsReceived), labels.recordsCount, 512,
      `${rel} received-connection record cap must stand as stated`);
    // The third-cell figures of the priority-queue and
    // socket-pool rows, read from the whole row in
    // their labelled forms, and the counted-size charge
    // per node wherever the document states it, the
    // introduction included.
    assertFigures(
      labelledRow(rel, state, labels.priorityQueue).join(' '),
      labels.priority, 4,
      `${rel} priority run limit must stand as stated`);
    const socketRow = labelledRow(rel, state, labels.socketPool).join(' ');
    assertFigures(socketRow, labels.idleRetention, 120,
      `${rel} socket idle retention must stand as stated`);
    assertFigures(socketRow, labels.tcpKeepAlive, 30,
      `${rel} TCP keep-alive start must stand as stated`);
    assertFigures(read(rel), labels.perNodeState, perNodeCharge,
      `${rel} counted-size charge per node must stand as stated`);
    assertFigures(read(labels.architecture), labels.perNodeArch, perNodeCharge,
      `${labels.architecture} counted-size charge per node must stand as stated`);
    // The limits table's limit cells, row by row.
    assertFigures(limitCell(labels.playerDeadline), unit.seconds,
      upstreamTimeoutMs / 1000,
      `${rel} player fetch deadline must agree with the code`);
    assertFigures(limitCell(labels.retry), unit.times, retryDelays.length,
      `${rel} retry count must agree with the code`);
    assertFigures(limitCell(labels.retry), unit.ms, retryDelays,
      `${rel} retry backoff must agree with the code`);
    assertFigures(limitCell(labels.foregroundWait), unit.seconds, 3,
      `${rel} foreground replacement wait must stand as stated`);
    assertFigures(
      limitCell(labels.handlerExecutions), labels.leadingCount, 128,
      `${rel} handler execution cap must stand as stated`);
    assertFigures(
      limitCell(labels.inboundConnections), labels.leadingCount, 512,
      `${rel} inbound connection cap must stand as stated`);
    assertFigures(limitCell(labels.responseSettle), unit.seconds, 90,
      `${rel} response settle bound must stand as stated`);
    assertFigures(limitCell(labels.cooldownLength), unit.seconds,
      cooldownMs / 1000,
      `${rel} cooldown window length must agree with the code`);
    assertFigures(limitCell(labels.backgroundInterval), unit.seconds, 60,
      `${rel} background replacement interval must stand as stated`);
    assertFigures(limitCell(labels.sessionExpiry), unit.hours,
      [sessionMaxAgeHours, 4.5],
      `${rel} session expiries must stand as stated`);
    assertFigures(limitCell(labels.sessionFetch), unit.seconds, [15, 10],
      `${rel} session fetch deadlines must stand as stated`);
    assertFigures(limitCell(labels.noRefetch), unit.seconds, 30,
      `${rel} session re-fetch prohibition must stand as stated`);
    assertFigures(limitCell(labels.homepage), unit.kib, 512,
      `${rel} homepage scan limit must stand as stated`);
    assertFigures(limitCell(labels.playerBody), unit.mib, 8,
      `${rel} player response body limit must stand as stated`);
    assertFigures(limitCell(labels.header), unit.kib, headerKiB,
      `${rel} header limit must agree with the code`);
    assertFigures(limitCell(labels.header), labels.firstHeaders, 1000,
      `${rel} header count read must stand as stated`);
    assertFigures(limitCell(labels.connectHeaders), unit.kib, 128,
      `${rel} CONNECT header limit must stand as stated`);
    assertFigures(limitCell(labels.connectTls), unit.seconds, 10,
      `${rel} CONNECT and TLS deadline must stand as stated`);
    assertFigures(limitCell(labels.drain), unit.kib, 64,
      `${rel} drain byte limit must stand as stated`);
    assertFigures(limitCell(labels.drain), unit.ms, 100,
      `${rel} drain time limit must stand as stated`);
    assertFigures(
      labelledCell(rel, labels.expiry, labels.postDisconnectionWait),
      labels.waitAbout, 1,
      `${rel} post-disconnection wait must stand as stated`);
    // The 431 row restates the same header limit in
    // both units, every figure of either unit there.
    const row431 = labelledCell(api, labels.errorHeading, '431');
    assertFigures(row431, unit.kib, headerKiB,
      `${api} 431 row must state the header limit`);
    assertFigures(row431, unit.bytes, headerBytes,
      `${api} 431 row must state the header limit in bytes`);
    assertLineFigures(
      api, labels.concurrencyLine, concurrency, 'the concurrency');
    const failure = statedLines(api, labels.failureLine, 'the failure cache');
    assertFigures(
      failure, new RegExp(labels.failureLine.source, 'g'),
      failureMs / 1000,
      `${api} failure-cache period must agree with the code`);
    assertFigures(
      failure, new RegExp(labels.longFailure.source, 'g'),
      longFailureMs / 1000,
      `${api} long failure-cache period must agree with the code`);
    // Module-fixed figures, literal in each language:
    // the gzip floor at its labelled statement in its
    // section (another byte figure stated there for
    // another purpose is not that statement), and the
    // stated gzip concurrency of the same section.
    const gzipText = sectionText(api, labels.gzip);
    assertFigures(gzipText, labels.gzipFloor, 1024,
      `${api} gzip floor must stand as stated`);
    assertFigures(gzipText, labels.gzipConcurrency, 4,
      `${api} gzip concurrency must stand as stated`);
    // The concurrency section's labelled rows and prose:
    // the header and overall reception rows, the detection
    // interval, and the about-a-second closing. The
    // keep-alive figures are judged by the timeout= and
    // about-a-second checks below.
    assertFigures(
      stateCell(labels.stateRequestsPerConnection),
      labels.bareCount, 128,
      `${rel} requests-per-connection cap must stand as stated`);
    assertFigures(
      labelledCell(api, labels.concurrencyHeading, labels.headerReception),
      unit.seconds, 80,
      `${api} header reception limit must stand as stated`);
    assertFigures(
      labelledCell(api, labels.concurrencyHeading, labels.receptionOverall),
      unit.seconds, 90,
      `${api} overall reception limit must stand as stated`);
    const concurrencyText = sectionText(api, labels.concurrencyHeading);
    assertFigures(concurrencyText, labels.detection, 5,
      `${api} detection interval must stand as stated`);
    assertFigures(concurrencyText, labels.keepAliveAbout, 1,
      `${api} keep-alive closing must stand as stated`);
    // Every Keep-Alive advertisement in the API
    // reference states the same timeout and cap as the
    // Connection row's copy, which the contract-table
    // guard pins exact; a timeout= or max= stated for
    // another purpose (a client setting, a parameter
    // that does not exist) is not that advertisement.
    const keepAlive = [...read(api).matchAll(
      /Keep-Alive: timeout=(\d+), max=(\d+)\b/g)];
    assert.ok(keepAlive.length > 0,
      `${api} must state the Keep-Alive advertisement`);
    assert.deepEqual(
      [...new Set(keepAlive.map((match) => `${match[1]}/${match[2]}`))],
      [`${keepAlive[0][1]}/${keepAlive[0][2]}`],
      `${api} Keep-Alive advertisements must agree`);
    const shutdownLine = statedLines(
      deployment, labels.shutdown, 'the shutdown grace');
    assertFigures(
      shutdownLine, new RegExp(labels.shutdown.source, 'g'),
      shutdownGraceSeconds,
      `${deployment} the shutdown grace must agree with the code`);
  }
  // The README badges state the license and the Node
  // floor, derived from where they live -- package.json's
  // license field (its dashes doubled in the badge URL)
  // and engines floor -- so changing either and its pin
  // leaves the badge failing until it is updated, with no
  // second literal here to update. The localhost port of
  // the example request in the READMEs and API references
  // is the default port src/config.js states (testConfig);
  // a localhost port stated for a custom PORT is not that
  // example.
  const license = JSON.parse(read('package.json')).license;
  const badgeRels = ['README.md', 'README.ja.md'];
  for (const rel of badgeRels) {
    const text = read(rel);
    assert.ok(
      text.includes(
        `[![License: ${license}]` +
          `(https://img.shields.io/badge/license-${license.replaceAll('-', '--')}-blue.svg)]` +
          '(LICENSE)'),
      `${rel} must state the license badge`);
    assert.ok(
      text.includes(
        `[![Node.js >= ${nodeFloor}]` +
          `(https://img.shields.io/badge/node-%3E%3D${nodeFloor}-brightgreen.svg)]`),
      `${rel} must state the Node badge`);
  }
  // The development and deployment documents restate
  // the engines floor at their canonical statements, in
  // the forms those statements use, so lowering one copy
  // alone fails where the README prose still agrees. A
  // Node.js floor stated for another tool is not that
  // statement. The decimal coverage-flag floor is
  // another statement, read with the matrix above.
  const floorEntries = [
    ['docs/development.md', /\(Node\.js (\d+) or later, plus `npm`/g],
    ['docs/deployment.md', /Node\.js (\d+) or later \(the `engines` floor/g],
    ['docs/ja/development.md', /（Node\.js (\d+)以降と、/g],
    ['docs/ja/deployment.md', /Node\.js (\d+)以降（`package\.json` の `engines` の下限）/g],
  ];
  for (const [rel, pattern] of floorEntries) {
    assertFigures(read(rel), pattern, nodeFloor,
      `${rel} Node.js floor restatement must agree with engines`);
  }
  const localhostRels = [
    'README.md', 'README.ja.md', 'docs/api.md', 'docs/ja/api.md',
  ];
  for (const rel of localhostRels) {
    assertFigures(
      read(rel),
      /localhost:(\d+)\/api\/stream\?id=/g,
      testConfig.port,
      `${rel} example-request localhost port must be the default port`);
  }
  // The configuration and format-selection documents'
  // code-contract figures: the PORT maximum and the
  // hostname and label limits, and the format-URL
  // port, label and hostname limits, in both
  // languages.
  for (const [configuration, formatSelection, forms] of [
    ['docs/configuration.md', 'docs/format-selection.md', {
      portMax: /(?:from 1|port \(1) to ([\d,]+)/g,
      hostnameLabel: /(?:hostname|label) longer than (\d+) characters\b/g,
      hostname: /hostname longer than (\d+) characters\b/g,
      label: /label of (\d+) characters or more\b/g,
      formatPort:
        /or (\d+) only \(a (\d+) with leading zeros such as `:0(\d+)` is also accepted as (\d+)(?:\.|\))/g,
      hostSpelling: /host as spelled, port spelling aside, is at most ([\d,]+) bytes\b/g,
    }],
    ['docs/ja/configuration.md', 'docs/ja/format-selection.md', {
      portMax: /(?:で、1|ポート（1)〜([\d,]+)/g,
      hostnameLabel: /(\d+)文字を超える(?:ホスト名|ラベル)/g,
      hostname: /(\d+)文字を超えるホスト名/g,
      label: /(\d+)文字以上のラベル/g,
      formatPort:
        /(\d+)のみであること（`:0(\d+)` のような先行ゼロ付きの(\d+)も(\d+)として受理/g,
      hostSpelling: /ホストの表記は([\d,]+)バイト以下/g,
    }],
  ]) {
    assertFigures(read(configuration), forms.portMax, 65535,
      `${configuration} PORT maximum must stand as stated`);
    assertFigures(
      read(configuration), forms.hostnameLabel, [253, 63],
      `${configuration} hostname and label limits must stand as stated`);
    assertFigures(read(formatSelection), forms.hostname, 253,
      `${formatSelection} hostname limit must stand as stated`);
    assertFigures(read(formatSelection), forms.label, 64,
      `${formatSelection} label limit must stand as stated`);
    assertFigures(read(formatSelection), forms.hostSpelling, 167,
      `${formatSelection} host spelling limit must stand as stated`);
    const portStatements = [...read(formatSelection).matchAll(forms.formatPort)];
    assert.ok(portStatements.length > 0,
      `${formatSelection} must state the format-URL port`);
    for (const statement of portStatements) {
      assert.deepEqual(statement.slice(1).map(Number), [443, 443, 443, 443],
        `${formatSelection} format-URL port must stand as stated`);
    }
  }
});
test('configuration names and jq examples stay in step', () => {
  // Outside its table, the configuration document
  // states its variables in assignment form and in its
  // level-3 headings: every variable src/config.js reads
  // as a setting (operatorEnvNames) is stated in both
  // forms, in one order in both languages, so a variable
  // added to config.js fails here until the document
  // states it. An assignment or heading naming something
  // else -- a note that NO_PROXY or NODE_OPTIONS is read
  // by another tool, a further section -- is prose about
  // that thing, not a statement of this server's
  // variables, and is not read here; the table above,
  // judged exact against the derived names, is where a
  // renamed variable's stale row fails.
  const configurationRels = [
    'docs/configuration.md',
    'docs/ja/configuration.md',
  ];
  const headingSequences = [];
  for (const rel of configurationRels) {
    const assigned = new Set(
      [...read(rel).matchAll(/\b([A-Z][A-Z0-9_]*)=/g)]
        .map((match) => match[1]));
    for (const name of operatorEnvNames) {
      assert.ok(assigned.has(name),
        `${rel} assignments must state ${name}`);
    }
    const headings = headingsOf(rel)
      .filter((heading) => heading.level === 3)
      .map((heading) => heading.text)
      .filter((text) => operatorEnvNames.includes(text));
    headingSequences.push(headings);
    assert.deepEqual(
      [...headings].sort(),
      [...operatorEnvNames].sort(),
      `${rel} variable headings must state the variables config reads`);
  }
  assert.deepEqual(headingSequences[1], headingSequences[0],
    'the variable headings must stand in one order in both languages');
  // The assignment examples' values for the operator
  // variables agree in sequence between the languages:
  // an example value changed in one language alone is
  // drift, and changing both together is the example's
  // own choice.
  const assignmentValues = (rel) =>
    [...read(rel).matchAll(/\b([A-Z][A-Z0-9_]*)=([^\s`]+)/g)]
      .map((match) => [match[1], match[2]])
      .filter(([name]) => operatorEnvNames.includes(name));
  const englishAssignments = assignmentValues('docs/configuration.md');
  assert.ok(englishAssignments.length > 0,
    'no configuration assignment examples checked');
  assert.deepEqual(
    assignmentValues('docs/ja/configuration.md'),
    englishAssignments,
    'configuration assignment example values must agree between the languages');
  // The deployment documents' PORT assignment example is
  // the same example in both languages, so changing its
  // value in one alone is drift the same way.
  const deploymentPorts = (rel) =>
    [...read(rel).matchAll(/\bPORT=(\d+)/g)]
      .map((match) => match[1]);
  assert.ok(deploymentPorts('docs/deployment.md').length > 0,
    'no deployment PORT example checked');
  assert.deepEqual(
    deploymentPorts('docs/ja/deployment.md'),
    deploymentPorts('docs/deployment.md'),
    'deployment PORT example values must agree between the languages');
  // The jq example lines agree exactly between the
  // languages; their prose comments are each language's
  // own and are not compared.
  const jqLines = (rel, heading) => {
    const lines = proseLines(rel);
    const range = headingSectionRange(lines, heading);
    assert.ok(range, `${rel} must keep its usage-examples section`);
    return rawLinesOf(read(rel)).slice(...range)
      .map((line) => line.trim())
      .filter((line) => line.includes('jq -er '));
  };
  const englishJq = jqLines('docs/api.md', '## Usage examples');
  assert.ok(englishJq.length > 0, 'no jq examples checked');
  assert.deepEqual(jqLines('docs/ja/api.md', '## 利用例'), englishJq,
    'jq examples must agree between the languages');
});

test('test skips and onlys stand only in the enumerated platform forms', () => {
  // A skipped or only test is green by omission, so the
  // skip and only forms standing in the test tree are
  // enumerated whole: every occurrence in the forms the
  // tree uses (an options object, a t.skip call, a
  // .only/.skip/.todo method call) must be one of the
  // platform-conditioned forms below, and each such
  // form's condition stands pinned beside it -- the
  // win32 definitions the options name, and the
  // plantability and mkfifo conditions around the
  // check-syntax skips. Adding a skip or an only, or
  // widening a condition to always skip, fails here; a
  // legitimate new platform skip updates this
  // enumeration in the same change. The allowed forms
  // are built by concatenation so this file's own
  // statement of them is not itself an occurrence.
  const option = (value) => '{' + ` skip: ${value} }`;
  const tSkip = (argument) => 't' + `.skip(${argument})`;
  const allowed = {
    'test/check-syntax.test.js': [
      option("'cannot plant this entry on this filesystem'"),
      tSkip("'no mkfifo on Windows'"),
      tSkip('`cannot create a fifo here: ${made.stderr}`'),
    ],
    'test/create-releases.test.js': [
      ...Array(2).fill(option('noTrapGroup')),
      ...Array(2).fill(option('noProcessGroup')),
      option('noHandlingGroup'),
      option('noFakeGh'),
      ...Array(3).fill(option('noTrap')),
    ],
    'test/server.test.js': [
      ...Array(7).fill(option('noSigterm')),
      option('noFdLimit'),
    ],
  };
  const formPattern =
    /\{\s*(?:skip|only|todo)\s*:[^}]*\}|\bt\.skip\([^)]*\)|\b(?:test|describe|it|t)\.(?:only|skip|todo)\s*\(/g;
  const scanned = [...walkFiles('test'), ...walkFiles('test-helpers')]
    .filter((rel) => rel.endsWith('.js'));
  for (const rel of Object.keys(allowed)) {
    assert.ok(scanned.includes(rel), `${rel} must stand in the test tree`);
  }
  for (const rel of scanned) {
    // Full-line comments are not forms: a comment naming
    // a skip form to forbid it is not a skip. A form in a
    // trailing comment or a string is read as the form it
    // spells; telling those apart would take a parser.
    const found = [...codeOnly(read(rel)).matchAll(formPattern)]
      .map((match) => match[0]);
    assert.deepEqual(found.sort(), [...(allowed[rel] ?? [])].sort(),
      `${rel} skip and only forms must stand as enumerated`);
  }
  // The conditions the enumerated forms name, exact: a
  // definition widened past win32, or a check-syntax
  // condition widened past plantability or the mkfifo
  // outcome, is a skip the enumeration alone would bless.
  const definitions = {
    'test/create-releases.test.js': [
      "const noTrapGroup = process.platform === 'win32' && 'SIGTERM trapping and process groups are POSIX semantics';",
      "const noProcessGroup = process.platform === 'win32' && 'process groups are POSIX semantics';",
      "const noHandlingGroup = process.platform === 'win32' && 'SIGTERM handling and process groups are POSIX semantics';",
      "const noFakeGh = process.platform === 'win32' && 'fake gh shell script is not executable on Windows';",
      "const noTrap = process.platform === 'win32' && 'SIGTERM trapping is POSIX semantics';",
    ],
    'test/server.test.js': [
      "const noSigterm = process.platform === 'win32' && 'no SIGTERM on Windows';",
      "const noFdLimit = process.platform === 'win32' && 'no ulimit on Windows';",
    ],
  };
  for (const [rel, lines] of Object.entries(definitions)) {
    const stated = rawLinesOf(read(rel));
    for (const line of lines) {
      assert.equal(stated.filter((candidate) => candidate === line).length, 1,
        `${rel} must state its skip condition exactly: ${line}`);
    }
  }
  const checkSyntax = read('test/check-syntax.test.js');
  for (const snippet of [
    '  if (!canPlant) {\n' +
      `    return t.test(name, ${option("'cannot plant this entry on this filesystem'")}, () => {});\n` +
      '  }',
    "  if (process.platform === 'win32') {\n" +
      `    ${tSkip("'no mkfifo on Windows'")};\n` +
      '    return;\n' +
      '  }',
    '  if (made.status !== 0) {\n' +
      `    ${tSkip('`cannot create a fifo here: ${made.stderr}`')};\n` +
      '    return;\n' +
      '  }',
  ]) {
    assert.ok(checkSyntax.includes(snippet),
      `test/check-syntax.test.js must keep its skip condition: ${snippet}`);
  }
});

test('config, export and testConfig key sets stand as enumerated', () => {
  // An unused config key or a dead export is green by
  // omission the same way: nothing reads it, so no
  // behavior test moves. The key sets are pinned whole
  // -- every module under src/, scripts/ and
  // test-helpers/, its exported names exact, and
  // testConfig's keys exact -- so adding or dropping a
  // key or a file updates this enumeration in the same
  // change. Names are read with getOwnPropertyNames, so
  // a non-enumerable property stands in the set beside
  // the enumerable ones; a Symbol-keyed export states no
  // name and is not tracked. Modules load for real, as
  // load-all.test.js loads them; src/config.js loads
  // with the names it reads cleared, so the ambient
  // environment can neither move nor fail the load.
  const configPath = path.join(root, 'src/config.js');
  const savedEnv = configEnvNames.map((key) => [key, process.env[key]]);
  for (const [key] of savedEnv) delete process.env[key];
  const cachedModule = require.cache[configPath];
  delete require.cache[configPath];
  let configKeys;
  try {
    configKeys = Object.getOwnPropertyNames(require(configPath)).sort();
  } finally {
    delete require.cache[configPath];
    if (cachedModule) require.cache[configPath] = cachedModule;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const actual = {};
  for (const dir of ['src', 'scripts', 'test-helpers']) {
    for (const rel of walkFiles(dir)
      .filter((file) => file.endsWith('.js')).sort()) {
      actual[rel] = rel === 'src/config.js'
        ? configKeys
        : Object.getOwnPropertyNames(require(path.join(root, rel))).sort();
    }
  }
  assert.deepEqual(actual, {
    'src/agent.js': ['createAgent', 'parseProxyUrl'],
    'src/app.js': ['createHandler', 'jsonResponseHeaders'],
    'src/async.js': ['raceAbort', 'raceAbortTimeout', 'sleep'],
    'src/cache.js': ['createTtlCache'],
    'src/clients.js': ['android_vr', 'ios', 'ios_producer', 'visionos'],
    'src/clock.js': ['nowMs'],
    'src/coalesce.js': ['createCoalescer'],
    'src/config.js': [
      'apiKey', 'bodyCacheMaxCharge', 'bodyCacheMaxEntries',
      'cacheMaxCharge', 'cacheMaxEntries', 'cacheTtlMs',
      'failureCacheMaxCharge', 'failureCacheMaxEntries',
      'failureCacheMs', 'httpsProxy', 'longFailureCacheMs',
      'maxHeaderSizeBytes', 'maxInFlightDecodedBytes', 'port',
      'refusalCooldownMs', 'retryDelaysMs', 'sessionMaxAgeMs',
      'sessionPoolSize', 'upstreamConcurrency', 'upstreamTimeoutMs',
    ],
    'src/cooldown.js': ['createRefusalCooldown'],
    'src/decode.js': ['decodeCapped'],
    'src/drain.js': ['drainErrorBody'],
    'src/errors.js': [
      'abortError', 'failureRecord', 'failureRecordOf',
      'httpError', 'isAbortError', 'isHttpError',
    ],
    'src/hostname.js': ['IPV4_RE', 'bareHost', 'isWellFormedHostname'],
    'src/limit.js': ['limitConcurrency'],
    'src/player.js': ['createPlayerClient'],
    'src/route.js': ['createRouteFetcher'],
    'src/service.js': ['createStreamService'],
    'src/session.js': ['createSessionProvider', 'fetchSession', 'sameSession'],
    'src/streams.js': [
      'buildPayload', 'cacheablePlayerResponse',
      'expiresInSecondsOf', 'streamGroups',
    ],
    'scripts/check-syntax.js': ['TEST_FILE_RE', 'checkFiles', 'scanTree'],
    'scripts/check-version-bump.js': [
      'checkVersionBump', 'compareSemver', 'parseSemver', 'sanitizeForLog',
    ],
    'scripts/create-releases.js': [
      'CHILD_ENV_KEYS', 'childEnv', 'collectVersions',
      'createReleases', 'defaultRun',
    ],
    'test-helpers/agent.js': [
      'connectOnce', 'countedConnection', 'makeAgent', 'makeAgentFor',
      'makeTunneledAgent', 'rawProxy', 'refusingProxy', 'stubTlsConnect',
    ],
    'test-helpers/app.js': [
      'ask', 'bigPayload', 'bigPayloadService', 'bodyCacheFields',
      'callHandler', 'countingHandler', 'makeHandler', 'payloadService',
      'serviceResult', 'stubRes', 'stubService', 'throwingHandler',
      'withFailingFirstGzip', 'withGzip', 'withHeldGzip',
    ],
    'test-helpers/common.js': [
      'applyEnv', 'assertChildExits', 'configEnvNames', 'flush', 'freePort',
      'hangOnAbort', 'listen', 'raceTimeout', 'realSleep',
      'rejectsCode', 'rejectsCodeMessage', 'rejectsCodeMessageIncludes',
      'request', 'runSync', 'stubHttpRes', 'tempDir', 'testConfig',
      'trackLiveTimers', 'trackSockets', 'waitFor', 'withDateOffset',
      'withEnv', 'withFixedNow',
    ],
    'test-helpers/service.js': [
      'ageRestricted', 'audioFormat', 'countedEvictedBackgroundSession',
      'countedSession', 'countedThrottledBackgroundSession', 'gone',
      'makeCache', 'makeRawService', 'makeService', 'okAnswer', 'okData',
      'recordingPlayer', 'recordingService', 'refused', 'sessionOf',
      'sessionStub', 'throttledBackgroundSession', 'videoOnlyData',
      'visionosRefusedOthersOk',
    ],
    'test-helpers/session.js': [
      'boundFetchSession', 'deferredProvider', 'fillBothDeferred',
      'fillBothSlots', 'fillOneDeferred', 'homepageBody',
      'homepageChunks', 'homepageProvider', 'homepageSession',
      'makeProvider', 'queuedProvider', 'stubFetch',
    ],
  }, 'exported names must stand as enumerated');
  assert.deepEqual(Object.getOwnPropertyNames(testConfig).sort(), [
    'bodyCacheMaxCharge', 'bodyCacheMaxEntries', 'cacheMaxCharge',
    'cacheMaxEntries', 'cacheTtlMs', 'failureCacheMaxCharge',
    'failureCacheMaxEntries', 'failureCacheMs', 'longFailureCacheMs',
    'maxHeaderSizeBytes', 'maxInFlightDecodedBytes', 'port',
    'refusalCooldownMs', 'retryDelaysMs', 'sessionMaxAgeMs',
    'sessionPoolSize', 'upstreamConcurrency', 'upstreamTimeoutMs',
  ], 'testConfig keys must stand as enumerated');
});

test('every collected JavaScript file is reachable from a test', () => {
  // Reachability follows literal relative require specifiers
  // in the declaration forms this tree uses (declaredRequires);
  // require.resolve creates no edge.
  const jsFiles = scanTree(root).map((file) =>
    path.relative(root, file).split(path.sep).join('/'));
  const reached = new Set(jsFiles.filter((rel) => TEST_FILE_RE.test(rel)));
  const queue = [...reached];
  while (queue.length > 0) {
    const rel = queue.pop();
    const resolve = createRequire(path.join(root, rel)).resolve;
    for (const match of declaredRequires(codeOnly(read(rel)))) {
      const specifier = match[2] ?? match[3];
      if (match[1] || !/^\.\.?\//.test(specifier)) continue;
      let target;
      try {
        target = path.relative(root, resolve(specifier)).split(path.sep).join('/');
      } catch (err) {
        assert.fail(`${rel}: cannot resolve '${specifier}' (${err.code || err.message})`);
      }
      // Only a collected file is queued and read: a
      // specifier resolving outside the tree, or to a
      // non-JavaScript file, creates no edge here and
      // its target is not read.
      if (jsFiles.includes(target) && !reached.has(target)) {
        reached.add(target);
        queue.push(target);
      }
    }
  }
  assert.deepEqual(
    jsFiles.filter((rel) => !reached.has(rel)),
    [],
    'JavaScript files no test reaches'
  );
});
