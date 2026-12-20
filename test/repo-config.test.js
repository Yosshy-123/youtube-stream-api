'use strict';
// Textual guards for configuration no runtime code exercises:
// package.json, the workflows, Dependabot and release
// notes, and the documentation's links and bilingual parity.
// The core a casual edit could silently break is pinned:
// check names, permission ceilings, token destinations, action
// SHA pins, the pull_request_target and continue-on-error
// bans, and fail-closed conditions. Around it, completeness
// guards pin the matrix breadth, the load-bearing shell lines,
// and the documentation's bilingual shape (heading parity,
// index and file tables, anchors), so a casual edit that
// shrinks any of them fails here instead of passing silently.
// The schedule events' presence is pinned; cron values and
// job timeouts are left to review. Values stated in two
// places are checked for agreement rather than pinned to a
// third copy here, except the deliberate pins named at their
// sites (check names, the engines floor, permission blocks).
// These guards run
// from the PR head, so they stop casual edits, not a change
// that rewrites the guard itself; that boundary is branch
// protection and the required check names.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
// Guards judge configuration lines, not comments: a banned
// or pinned word in a full-line comment changes nothing
// that runs, so full-line comments are excluded uniformly
// from every YAML and guarded-JS scan below (docs and
// package.json keep their own reading). Quoted-key
// spellings are not enumerated either; the guards stop
// casual edits in the plain spelling the files use, not
// deliberate evasion (see header).
const withoutComments = (text, marker) =>
  text
    .split('\n')
    .filter((line) => !new RegExp(`^\\s*${marker}`).test(line))
    .join('\n');
const readYaml = (rel) => withoutComments(read(rel), '#');
const readJs = (rel) => withoutComments(read(rel), '//');

// The YAML block starting at `indent + name + ':'`, up to the
// next key at the same indent (blank lines at that indent do
// not end it; comments are already excluded). Slicing by a
// fixed following key would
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
  // No workspaces: a workspace root would let a nested
  // package.json carry the dependencies this test forbids here.
  assert.equal(pkg.workspaces, undefined);
  // No type/imports/exports: those decide how every .js file
  // and package subpath is interpreted, the same reason a
  // nested package.json is refused by the tree check.
  assert.equal(pkg.type, 'commonjs');
  assert.equal(pkg.imports, undefined);
  assert.equal(pkg.exports, undefined);
  // The stated Node floor is pinned: lowering it would promise
  // a runtime the code and gates are not checked on.
  assert.deepEqual(pkg.engines, { node: '>=22' });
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

test('release notes exclude Dependabot pull requests', () => {
  const release = readYaml('.github/release.yml');
  // Dependabot's pin bumps are not release content, and the
  // catch-all category keeps unlabeled pull requests in the
  // notes instead of dropping them.
  assert.match(release, /exclude:\s*\n\s+authors:\s*\n\s+- dependabot\[bot\]/);
  assert.match(release, /- '\*'/);
});

test('the version job fails closed and keeps the token out of the checker step', () => {
  const ci = readYaml('.github/workflows/ci.yml');
  // The checker step that follows the fetch must not receive
  // GH_TOKEN.
  const version = block(ci, '  ', 'version');
  // Located by what the step runs, not by its name: renaming
  // the step must not make this guard slice from -1 and pass
  // on the file's last character.
  const steps = version.split(/^ {6}- /m).slice(1);
  const checkerStep = steps.find((step) => step.includes('node "$RUNNER_TEMP/check-version-bump.js"'));
  assert.ok(checkerStep, 'version job must run the extracted base-branch checker');
  assert.doesNotMatch(checkerStep, /GH_TOKEN/);
  const fetchStep = steps.find((step) =>
    step.includes('git show FETCH_HEAD:scripts/check-version-bump.js')
  );
  assert.ok(fetchStep, 'version job must extract the checker from the base branch');
  assert.match(fetchStep, /GH_TOKEN: \$\{\{ github\.token \}\}/);
});

test('the release job runs on push, dispatch and schedule, serialized', () => {
  const ci = readYaml('.github/workflows/ci.yml');
  const release = block(ci, '  ', 'release');
  // The folded condition is pinned whole, continuation lines
  // and operators included, and the lookahead refuses a
  // further continuation line: substring pins would let an
  // added '|| ...' widen when releases run (a pull request,
  // another branch) while every pinned substring stayed.
  assert.match(
    release,
    /^ {4}if: >-\n {6}github\.ref == 'refs\/heads\/main' &&\n {6}\(github\.event_name == 'push' \|\|\n {7}github\.event_name == 'workflow_dispatch' \|\|\n {7}github\.event_name == 'schedule'\)\n(?= {0,4}\S)/m
  );
  // Job-level concurrency serializes the release step across
  // the three events without cancelling one in progress, while
  // the workflow-level schedule group stays separate.
  assert.match(release, /concurrency:\s*\n\s+group:.*-release-/);
  assert.match(release, /cancel-in-progress: false/);
  // Releases wait for the whole matrix, not for whichever job
  // happens to finish first.
  assert.match(release, /^ {4}needs: \[test\]$/m);
  // The release script scans the whole version history, so the
  // checkout must not be shallow.
  assert.match(release, /^ {10}fetch-depth: 0$/m);
});

test('the known header-parsing sites pin the one injected maxHeaderSize', () => {
  // The value is config's to choose: what is pinned is that a
  // value exists, server.js injects it into the player,
  // session and inbound-server sites, and those two modules
  // do not read config themselves. Other modules' config
  // reading is not judged here.
  assert.match(readJs('src/config.js'), /maxHeaderSizeBytes: [\d_]+/);
  for (const rel of ['src/player.js', 'src/session.js']) {
    assert.match(readJs(rel), /maxHeaderSize: maxHeaderSizeBytes/, `${rel} must pin maxHeaderSize`);
    assert.doesNotMatch(readJs(rel), /require[(]'[.]\/config'[)]/, `${rel} must not read config`);
  }
  const server = readJs('server.js');
  assert.match(server, /maxHeaderSize: config\.maxHeaderSizeBytes/);
  assert.equal(
    server.split('config.maxHeaderSizeBytes').length - 1,
    3,
    'server.js injects the bound into player, session and the inbound server'
  );
});


test('dependabot updates actions and no listed key can silently stop it', () => {
  // Reading the file is itself the guard against the config
  // being moved or deleted: read() throws, and the test goes
  // red instead of Dependabot silently stopping. The cadence,
  // cooldown and the exact open-PR limit are deliberate
  // choices left to review; the codeql-action grouping below
  // is pinned because the pair must move together.
  const dependabot = readYaml('.github/dependabot.yml');
  assert.match(dependabot, /^version: 2$/m);
  assert.equal(dependabot.split('package-ecosystem:').length - 1, 1);
  assert.match(dependabot, /package-ecosystem: github-actions/);
  // No ignore list, allow list or exclude patterns: each stops
  // an action receiving updates silently, pin and all, while
  // every check stays green.
  assert.doesNotMatch(dependabot, /^\s+ignore:/m, 'dependabot must not ignore any update');
  assert.doesNotMatch(
    dependabot,
    /^\s+allow:/m,
    'dependabot must not narrow updates to an allow list'
  );
  assert.doesNotMatch(
    dependabot,
    /^\s+exclude-patterns:/m,
    'dependabot must not exclude patterns from a group'
  );
  // codeql-action's init and analyze are versioned together;
  // a group naming them must exist for version updates and for
  // security updates (groups default to version updates only).
  assert.ok(
    dependabot.split("'github/codeql-action/*'").length - 1 >= 2,
    'codeql-action is grouped for version and security updates'
  );
  assert.match(dependabot, /applies-to: security-updates/);
  assert.match(dependabot, /^ {4}directory: \/$/m);
  // A limit of 0 disables Dependabot silently, every check
  // still green; the exact positive value is review's to
  // choose, and a duplicate key must not shadow the pinned
  // one.
  assert.match(dependabot, /^ {4}open-pull-requests-limit: [1-9]\d*$/m);
  assert.equal(dependabot.split('open-pull-requests-limit:').length - 1, 1);
});

test('job-level permissions are pinned for every job', () => {
  const ci = readYaml('.github/workflows/ci.yml');
  // The test job carries no job-level permissions: it inherits
  // the workflow's contents: read, and a job-level block added
  // there could only widen what a test run's token may do.
  assert.doesNotMatch(
    block(ci, '  ', 'test'),
    /^ {4}permissions:/m,
    'test must not carry job-level permissions'
  );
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
    block(readYaml('.github/workflows/codeql.yml'), '  ', 'analyze'),
    /^ {4}permissions:/m,
    'analyze must not carry job-level permissions'
  );
});

test('package.json gate scripts and CI agree, and CI runs node directly', () => {
  const pkg = JSON.parse(read('package.json'));
  const ci = readYaml('.github/workflows/ci.yml');
  // The workflow must run the gates through node directly --
  // never through package.json scripts, which a pull request
  // could otherwise redefine to pass itself -- and the two
  // statements of each command must agree, so the local and CI
  // gates cannot drift apart. The command text itself is
  // stated once in each place and not pinned to a copy here.
  assert.equal(pkg.scripts.start, 'node server.js');
  for (const name of ['test', 'test:coverage', 'check']) {
    assert.ok(pkg.scripts[name]?.startsWith('node '), `script ${name} runs node directly`);
    assert.equal(
      ci.split(`run: ${pkg.scripts[name]}\n`).length - 1,
      1,
      `ci.yml runs the ${name} command exactly once`
    );
  }
  // The per-test timeout is part of the test command, so a hung
  // test fails by name instead of eating the job timeout.
  assert.match(pkg.scripts.test, /--test-timeout=\d+/);
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    assert.doesNotMatch(readYaml(rel), /\bnpm (run|test)\b/, `${rel} must not gate through npm scripts`);
  }
  // Exactly one matrix leg carries the coverage flags (the
  // matrix test pins which leg; the if test pins the step
  // conditions).
  assert.equal(ci.split('coverage: true').length - 1, 1);
  // The development docs state the same thresholds the script
  // enforces; a gate raised in one place only would leave the
  // documented numbers quietly wrong.
  const thresholds =
    /--test-coverage-lines=(\S+) --test-coverage-branches=(\S+) --test-coverage-functions=(\S+)/
      .exec(pkg.scripts['test:coverage']);
  assert.ok(thresholds, 'coverage script states its three thresholds');
  // What must agree is the numbers, in line/branch/function
  // order, on the line that runs the coverage gate; the words
  // around them are each language's to choose, so the exact
  // phrasing is not pinned here.
  for (const rel of ['docs/development.md', 'docs/ja/development.md']) {
    const gateLine = readYaml(rel)
      .split('\n')
      .find((line) => line.includes('npm run test:coverage') && line.includes('%'));
    assert.ok(gateLine, `${rel} must state the coverage thresholds`);
    assert.deepEqual(
      [...gateLine.matchAll(/(\d+(?:\.\d+)?)%/g)].map((match) => match[1]),
      [thresholds[1], thresholds[2], thresholds[3]],
      `${rel} must state the coverage thresholds package.json enforces`
    );
  }
});

test('the workflow file set, triggers and top-level permissions are pinned', () => {
  // A new workflow file is a deliberate addition, never a
  // drive-by: the set is exactly these two.
  assert.deepEqual(fs.readdirSync(path.join(root, '.github', 'workflows')).sort(), [
    'ci.yml',
    'codeql.yml',
  ]);
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    const text = readYaml(rel);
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
    // No trigger filter beyond the pinned push branches and
    // pull-request types: a paths/branches/tags filter added
    // to either event would stop the required checks from
    // starting at all, silently.
    assert.doesNotMatch(
      text,
      /^\s+(paths|paths-ignore|branches-ignore|tags|tags-ignore):/m,
      `${rel} must not filter triggers`
    );
    assert.equal(
      (text.match(/^\s+branches:/gm) || []).length,
      1,
      `${rel} states branches only for push`
    );
    // One top-level permissions block, at column zero.
    assert.equal((text.match(/^permissions:/gm) || []).length, 1, rel);
  }
  // Each block is pinned whole, following blank line and next
  // key included, mirroring the job-level pin: a prefix match
  // would let an added permission hide under the pinned ones.
  assert.match(
    readYaml('.github/workflows/ci.yml'),
    /^permissions:\n {2}contents: read\n\nconcurrency:$/m
  );
  assert.match(
    readYaml('.github/workflows/codeql.yml'),
    /^permissions:\n {2}contents: read\n {2}security-events: write\n {2}actions: read\n\nconcurrency:$/m
  );
});

test('every checkout drops credentials and every action is SHA-pinned', () => {
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    const text = readYaml(rel);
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
    const uses = text
      .split('\n')
      .filter((line) => /(^|[\s-{])uses\s*:/.test(line));
    assert.ok(uses.length > 0, rel);
    for (const line of uses) {
      // The value rides on the same line as a step item: a bare
      // "uses:" with the value on the next line, or a job-level
      // uses (a reusable workflow call, whose steps this file
      // would no longer describe), must not slip past the pin.
      assert.match(
        line,
        /^ {6}- uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40}( # \S+)?$/,
        `${rel}: uses must be a pinned step action: ${line.trim()}`
      );
    }
  }
});

test('the required check names and job conditions are pinned', () => {
  const ci = readYaml('.github/workflows/ci.yml');
  // Branch protection requires these names; renaming a job
  // would silently un-require it.
  assert.match(block(ci, '  ', 'gate'), /^ {4}name: all tests$/m);
  assert.match(block(ci, '  ', 'version'), /^ {4}name: version bump$/m);
  assert.match(
    block(readYaml('.github/workflows/codeql.yml'), '  ', 'analyze'),
    /^ {4}name: analyze \(javascript-typescript\)$/m
  );
  // The gate must run even when the matrix failed; without
  // always() a failed matrix would skip it and the required
  // check would never report failure.
  assert.match(block(ci, '  ', 'gate'), /^ {4}needs: \[test\]$/m);
  // The version check judges pull requests only; on push it
  // would compare main against itself.
  assert.match(block(ci, '  ', 'version'), /^ {4}if: github\.event_name == 'pull_request'$/m);
});

test('the fields the matrix and jobs actually run on are pinned', () => {
  const ci = readYaml('.github/workflows/ci.yml');
  const codeql = readYaml('.github/workflows/codeql.yml');
  // The matrix values are pinned as legs; these are the fields
  // that consume them. Retargeting runs-on or node-version
  // would keep every check name while changing what ran.
  assert.match(block(ci, '  ', 'test'), /^ {4}runs-on: \$\{\{ matrix\.os \}\}$/m);
  assert.match(ci, /^ {10}node-version: \$\{\{ matrix\.node \}\}$/m);
  // The version and release jobs run the engines floor.
  assert.equal((ci.match(/^ {10}node-version: 22$/gm) || []).length, 2);
  // Both workflows trigger on main pushes; another branch
  // would stop CI, releases and CodeQL on merge.
  for (const [rel, text] of [['ci.yml', ci], ['codeql.yml', codeql]]) {
    assert.match(text, /^ {2}push:\n {4}branches: \[main\]$/m, `${rel} pushes trigger on main`);
  }
  // The analysis itself: language and query suite, not just
  // the check name they report under.
  assert.match(codeql, /^ {10}languages: javascript-typescript$/m);
  assert.match(codeql, /^ {10}queries: security-extended$/m);
});

test('the version fetch authenticates through the environment, not argv', () => {
  const version = block(readYaml('.github/workflows/ci.yml'), '  ', 'version');
  assert.match(version, /export GIT_CONFIG_KEY_0="http\.https:\/\/github\.com\/\.extraheader"/);
  assert.match(
    version,
    /export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic \$\(printf 'x-access-token:%s' "\$GH_TOKEN"/
  );
  assert.match(version, /export GIT_CONFIG_COUNT="1"/);
  const fetchLine = version.split('\n').find((line) => line.includes('git fetch'));
  assert.ok(fetchLine, 'version job must fetch the base branch');
  assert.doesNotMatch(fetchLine, /GH_TOKEN|extraheader|AUTHORIZATION/);
});

test('no job or step may continue on error, and only the gate runs always', () => {
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    // continue-on-error at either level turns a failing gate
    // green without changing its name; there is no legitimate
    // use for it in these workflows.
    assert.doesNotMatch(readYaml(rel), /continue-on-error/, `${rel} must not continue on error`);
  }
  const ci = readYaml('.github/workflows/ci.yml');
  // always() belongs to the gate alone, so it reports failure
  // when a needed job failed. Anywhere else -- the release
  // job's condition included -- it would run a job whose
  // prerequisites did not pass.
  assert.equal((ci.match(/always\(\)/g) || []).length, 1, 'exactly one always() in ci.yml');
  assert.match(block(ci, '  ', 'gate'), /^ {4}if: always\(\)$/m);
  assert.doesNotMatch(block(ci, '  ', 'release'), /always\(\)/);
  assert.doesNotMatch(readYaml('.github/workflows/codeql.yml'), /always\(\)/);
});

test('the test matrix covers the platforms and node lines it proves', () => {
  const ci = readYaml('.github/workflows/ci.yml');
  const testJob = block(ci, '  ', 'test');
  // The exact legs are a deliberate choice; what the gate
  // stands on is breadth: every platform, the engines floor
  // and a newer line, and exactly one coverage leg, on Ubuntu.
  // Dropping a platform or the coverage leg would change what
  // "all tests" proves without renaming any check.
  const legs = [...testJob.matchAll(/^ {10}- os: (\S+)\n {12}node: (\d+)(\n {12}coverage: true)?$/gm)].map(
    (m) => [m[1], Number(m[2]), Boolean(m[3])]
  );
  assert.ok(legs.length > 0, 'the matrix states its legs');
  const platforms = new Set(legs.map(([os]) => os.split('-')[0]));
  assert.deepEqual([...platforms].sort(), ['macos', 'ubuntu', 'windows']);
  const nodes = new Set(legs.map(([, node]) => node));
  assert.ok(nodes.has(22), 'the engines floor is tested');
  assert.ok([...nodes].some((node) => node > 22), 'a newer node line is tested');
  const coverage = legs.filter(([, , flag]) => flag);
  assert.equal(coverage.length, 1, 'exactly one coverage leg');
  assert.equal(coverage[0][0].split('-')[0], 'ubuntu');
});

test('the base-branch checker is one self-contained file', () => {
  // The version job extracts scripts/check-version-bump.js from
  // the base branch and runs that single file alone, so a
  // sibling require would not be there to load — and a pull
  // request adding one would break its own gate in a way no
  // local test run (where the sibling exists) would show. The
  // shared helpers therefore live in that file, and its only
  // require is the node:fs builtin.
  const checker = readJs('scripts/check-version-bump.js');
  const requires = [...checker.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map(
    (match) => match[1]
  );
  assert.deepEqual(requires, ['node:fs']);
  // A computed require would evade the list above.
  assert.equal((checker.match(/require\(/g) || []).length, 1);
});

// The documentation guards share one scan of the tree: every
// Markdown file that exists is link-checked, so a new root
// document, a docs subdirectory or a .github template cannot
// sit outside the check by not being listed here. The root
// .git and node_modules are not repository content (the tree
// check refuses the latter); everything else is walked.
const walkFiles = (dir) => {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (dir === '.' && (entry.name === '.git' || entry.name === 'node_modules')) continue;
    const rel = dir === '.' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walkFiles(rel));
    else if (entry.isFile()) files.push(rel);
  }
  return files;
};
const docFiles = walkFiles('.').filter((rel) => rel.endsWith('.md')).sort();
// Outside .github (templates are GitHub UI text, not part of
// the translated set), every document is one half of an
// English/Japanese pair: docs/<path> pairs with
// docs/ja/<path>, and any other <name>.md pairs with
// <name>.ja.md beside it. A document added without its
// counterpart, or a Japanese document with no English
// original, is drift the parity test reports.
const isJapaneseDoc = (rel) => rel.endsWith('.ja.md') || rel.startsWith('docs/ja/');
const japaneseCounterpart = (rel) =>
  rel.startsWith('docs/') ? `docs/ja/${rel.slice('docs/'.length)}` : rel.replace(/\.md$/, '.ja.md');
const englishDocs = docFiles.filter((rel) => !rel.startsWith('.github/') && !isJapaneseDoc(rel));
const docPairs = englishDocs.map((en) => [en, japaneseCounterpart(en)]);
// Fenced code is example text, not prose: its #-comments are
// not headings and its bracketed text is not links. Every
// extraction below goes through this, headings included.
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
const proseLines = (rel) => stripFences(read(rel)).split('\n');
// Inline code is example text too. A code span opens with a
// run of backticks and closes with a run of the same length,
// so ``code ` inside`` is one span, not two.
const stripInlineCode = (text) => text.replace(/(`+)[^\n]*?\1/g, '');
const headingsOf = (rel) =>
  proseLines(rel).flatMap((line) => {
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    return heading ? [{ level: heading[1].length, text: heading[2] }] : [];
  });
// GitHub's heading anchor: link syntax contributes its text,
// the rest is lower-cased, punctuation dropped and spaces
// hyphenated. A repeated heading's anchor takes a -1, -2, …
// suffix, skipping suffixes another heading already took.
const slug = (heading) =>
  heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[`*~]/g, '')
    .replace(/[^\p{L}\p{N}_\- ]/gu, '')
    .replace(/ /g, '-');
const headingsWithAnchors = (rel) => {
  const taken = new Map();
  return headingsOf(rel).map((heading) => {
    const base = slug(heading.text);
    let anchor = base;
    while (taken.has(anchor)) {
      taken.set(base, taken.get(base) + 1);
      anchor = `${base}-${taken.get(base)}`;
    }
    taken.set(anchor, 0);
    return { ...heading, anchor };
  });
};
const anchorCache = new Map();
const headingAnchorsFor = (rel) => {
  if (!anchorCache.has(rel)) {
    anchorCache.set(rel, headingsWithAnchors(rel).map((h) => h.anchor));
  }
  return anchorCache.get(rel);
};
const anchorsFor = (rel) => new Set(headingAnchorsFor(rel));
// Every inline link destination as written, image sources
// included. Matching the ](destination) tail rather than
// [text](destination) is what sees both destinations of a
// badge, [![alt](image)](target): the outer target (the
// licence, a deployment anchor, a workflow page) is a link a
// reader follows exactly like the image source a badge
// service fetches, and neither may drift unchecked. The
// documents use this inline form only, so it is the form
// extracted; anything else a document might write is not
// silently half-read here.
const linkTargets = (rel) =>
  [...stripInlineCode(stripFences(read(rel))).matchAll(/\]\(([^)\s]+)\)/g)].map(
    (match) => match[1]
  );
// Internal link targets as written; external schemes are not
// this repository's to resolve.
const internalLinks = (rel) =>
  linkTargets(rel).filter((target) => !/^[a-z][a-z0-9+.-]*:/i.test(target));
const resolveLink = (rel, target) => {
  const hashAt = target.indexOf('#');
  const targetPath = hashAt === -1 ? target : target.slice(0, hashAt);
  const rawAnchor = hashAt === -1 ? '' : target.slice(hashAt + 1);
  // Anchors may be percent-encoded in the link; GitHub
  // compares the decoded form against the heading slug.
  let anchor = rawAnchor;
  try {
    anchor = decodeURIComponent(rawAnchor);
  } catch {
    // Not valid percent-encoding: the raw form matches no
    // slug, so the anchor check reports it as written.
  }
  const resolved =
    targetPath === ''
      ? rel
      : path.posix.normalize(path.posix.join(path.posix.dirname(rel), targetPath));
  return { resolved, anchor };
};
test('inline documentation links, anchors and file tables resolve', () => {
  let checked = 0;
  for (const rel of docFiles) {
    for (const target of internalLinks(rel)) {
      checked++;
      const { resolved, anchor } = resolveLink(rel, target);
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
          anchorsFor(resolved).has(anchor),
          `${rel}: anchor #${anchor} not found in ${resolved}`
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
  // everything under scripts/.
  const tableRows = (rel, pattern) =>
    [...read(rel).matchAll(pattern)].map((match) => match[1]).sort();
  const sourceFiles = ['server.js', ...walkFiles('src')].sort();
  for (const doc of ['docs/architecture.md', 'docs/ja/architecture.md']) {
    assert.deepEqual(
      tableRows(doc, /^\| `((?:src\/[^`]+)|server\.js)` \|/gm),
      sourceFiles,
      `${doc} module table must list exactly the source files`
    );
  }
  const scriptFiles = walkFiles('scripts').sort();
  for (const doc of ['docs/development.md', 'docs/ja/development.md']) {
    assert.deepEqual(
      tableRows(doc, /^\| `(scripts\/[^`]+)` \|/gm),
      scriptFiles,
      `${doc} scripts table must list exactly the script files`
    );
  }
});

test('english and japanese documentation stay in step', () => {
  // The two languages are one document set: same files, same
  // heading structure, and each file linking to its
  // counterpart. Prose shape beyond that -- code blocks,
  // tables, examples, link destinations -- is the
  // translation's to choose and is left to review; broken
  // links are the link test's job, in either language.
  assert.deepEqual(
    docFiles.filter((rel) => !rel.startsWith('.github/') && isJapaneseDoc(rel)),
    docPairs.map(([, ja]) => ja).sort(),
    'every english document has a japanese counterpart and vice versa'
  );
  for (const [en, ja] of docPairs) {
    assert.deepEqual(
      headingsOf(ja).map((h) => h.level),
      headingsOf(en).map((h) => h.level),
      `${ja} heading structure must mirror ${en}`
    );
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
  // Index completeness is about the index table's rows: a
  // mention in the reading-order prose does not list a
  // document in the table readers scan.
  for (const [index, prefix] of [['docs/README.md', 'docs/'], ['docs/ja/README.md', 'docs/ja/']]) {
    const rows = new Set(
      [...stripFences(read(index)).matchAll(/^\| \[[^\]]*\]\(([^)\s]+)\) \|/gm)].map(
        (match) => match[1]
      )
    );
    const listed = (prefix === 'docs/' ? englishDocs : docPairs.map(([, ja]) => ja)).filter(
      (rel) => rel.startsWith(prefix) && rel !== index
    );
    for (const rel of listed) {
      assert.ok(
        rows.has(rel.slice(prefix.length)),
        `${index} index table must have a row for ${rel}`
      );
    }
  }
});


test('the block-scalar run bodies keep their load-bearing lines', () => {
  // The run-line guard below fixes each 'run: |' header, but a
  // block scalar's body is shell it cannot see. The bodies are
  // not pinned whole -- comments and incidental lines are
  // review's -- but the lines the required checks stand on
  // are: the gate's verdict comes from the matrix result, the
  // version fetch fails closed without the base-branch
  // checker, and the checker step runs that extracted copy.
  // No body may force success.
  const gate = block(readYaml('.github/workflows/ci.yml'), '  ', 'gate');
  assert.ok(
    gate.includes('TEST_RESULT: ${{ needs.test.result }}'),
    'gate reads the matrix result'
  );
  assert.equal((gate.match(/run:/g) || []).length, 1, 'gate has exactly one run step');
  const runBodies = (rel) => {
    const lines = readYaml(rel).split('\n');
    const bodies = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] !== '        run: |') continue;
      const body = [];
      for (
        let j = i + 1;
        j < lines.length && (lines[j] === '' || lines[j].startsWith('          '));
        j++
      ) {
        body.push(lines[j]);
      }
      while (body.at(-1) === '') body.pop();
      bodies.push(body.map((line) => line.trim()));
    }
    return bodies;
  };
  const bodies = runBodies('.github/workflows/ci.yml');
  assert.equal(bodies.length, 3, 'ci.yml has three block-scalar run bodies');
  const [gateBody, fetchBody, checkerBody] = bodies;
  assert.ok(
    gateBody.includes('test "$TEST_RESULT" = "success"'),
    'the gate fails unless the matrix succeeded'
  );
  assert.ok(
    fetchBody.some((line) => line.startsWith('git fetch ')),
    'the version job fetches the base branch'
  );
  assert.ok(
    fetchBody.includes(
      'if ! git show FETCH_HEAD:scripts/check-version-bump.js > "$RUNNER_TEMP/check-version-bump.js"; then'
    ) && fetchBody.includes('exit 1'),
    'a base branch without the checker fails closed'
  );
  assert.ok(
    checkerBody.some((line) => line.startsWith('node "$RUNNER_TEMP/check-version-bump.js"')),
    'the checker step runs the extracted base-branch checker'
  );
  for (const body of bodies) {
    for (const line of body) {
      assert.doesNotMatch(line, /^(exit 0|TEST_RESULT=)/, `no body forces success: ${line}`);
    }
  }
  assert.deepEqual(runBodies('.github/workflows/codeql.yml'), []);
});

test('the if conditions are exactly the load-bearing set', () => {
  // A condition added to a job or step can skip the very work
  // a required check stands for while the job still reports
  // success, so the whole set of if lines in both workflows
  // is pinned exactly, not merely present: an added
  // 'if: false' anywhere fails here. The release job's folded
  // condition body is pinned by the release test above; its
  // opening line is part of this set.
  const ifLines = (rel) =>
    readYaml(rel)
      .split('\n')
      .filter((line) => /(^|[\s-{])if\s*:/.test(line));
  assert.deepEqual(ifLines('.github/workflows/ci.yml'), [
    '      - if: matrix.coverage',
    '      - if: "!matrix.coverage"',
    '    if: always()',
    "    if: github.event_name == 'pull_request'",
    '    if: >-',
  ]);
  assert.deepEqual(ifLines('.github/workflows/codeql.yml'), []);
});

test('the load-bearing run lines are present and none forces success', () => {
  // A run step is arbitrary shell under a required check's
  // name. The gate commands themselves are held to agreement
  // with package.json above; what is stated here is that the
  // syntax check and release creation run, that the three
  // block scalars exist for the body guard above, and that no
  // run line swallows its own failure.
  const ci = readYaml('.github/workflows/ci.yml');
  const runLines = ci
    .split('\n')
    .filter((line) => /(^|[\s-{])run\s*:/.test(line));
  for (const line of [
    '      - run: node scripts/check-syntax.js',
    '        run: node scripts/create-releases.js',
  ]) {
    assert.ok(runLines.includes(line), `ci.yml keeps the run line: ${line.trim()}`);
  }
  assert.equal(
    runLines.filter((line) => line.trim() === 'run: |').length,
    3,
    'three block-scalar run bodies'
  );
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    for (const line of readYaml(rel).split('\n')) {
      if (!/(^|[\s-{])run\s*:/.test(line)) continue;
      assert.doesNotMatch(line, /\|\|\s*true|exit 0/, `${rel}: run line forces success: ${line.trim()}`);
    }
  }
});

test('the workflow token reaches steps only as GH_TOKEN, and no secret is referenced', () => {
  const ci = readYaml('.github/workflows/ci.yml');
  // Exactly two steps receive the token (the version fetch and
  // the release creation), both under the one name the scripts
  // read. The same token under another env name would hand it
  // to a step the GH_TOKEN guards above do not see.
  const tokenLines = ci.match(/^.*github\.token.*$/gm) || [];
  assert.deepEqual(
    tokenLines.map((line) => line.trim()),
    ['GH_TOKEN: ${{ github.token }}', 'GH_TOKEN: ${{ github.token }}'],
    'github.token appears only as GH_TOKEN, twice'
  );
  // No secrets context anywhere in either workflow: the
  // GH_TOKEN above is the only credential a step receives,
  // and a secrets.* reference (the alternate token spelling
  // included) would hand another one to a step these guards
  // do not see.
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    assert.equal((readYaml(rel).match(/secrets\./g) || []).length, 0, `${rel} references no secret`);
  }
  assert.doesNotMatch(
    readYaml('.github/workflows/codeql.yml'),
    /github\.token/,
    'codeql.yml hands the token to no step'
  );
});

test('workflow triggers and execution context keep their core', () => {
  // Step env entries, action inputs, runners and the
  // cancellation expression's exact form are deliberate
  // choices left to review -- the token's destinations,
  // persist-credentials, the release checkout depth and the
  // matrix fields are guarded where they belong above, and
  // a literal cancel-in-progress: true is refused below. What is stated here is the core an
  // edit must not quietly change: both workflows still run on
  // the events the checks and releases stand on, and no key
  // redefines what the guarded run lines execute.
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/codeql.yml']) {
    const text = readYaml(rel);
    const onBlock = text.slice(text.indexOf('\non:\n') + 1, text.indexOf('\npermissions:'));
    const triggers = [...onBlock.matchAll(/^ {2}([\w-]+):/gm)].map((m) => m[1]);
    for (const event of ['push', 'pull_request', 'workflow_dispatch', 'schedule']) {
      assert.ok(triggers.includes(event), `${rel} still triggers on ${event}`);
    }
    // None of the keys that change what a guarded run line
    // executes: shell, working directory, container,
    // services, environment, or a defaults block. A
    // workflow-wide env would reach every step, token steps
    // included, and NODE_OPTIONS would change node itself.
    assert.doesNotMatch(
      text,
      /^\s+-?\s*(shell|working-directory|container|services|environment|defaults)\s*:/m,
      `${rel} has no execution-context keys`
    );
    assert.doesNotMatch(text, /^env:/m, `${rel} has no workflow-wide env`);
    assert.doesNotMatch(text, /NODE_OPTIONS/, `${rel} does not redefine node execution`);
    // A matrix exclusion, a checkout of another ref, or a
    // disabled upload keeps every check name while changing
    // what was checked.
    assert.doesNotMatch(
      text,
      /^\s+-?\s*(exclude|ref|upload)\s*:/m,
      `${rel} has no matrix exclude, checkout ref or upload switch`
    );
    assert.doesNotMatch(
      text,
      /cancel-in-progress:\s*true/,
      `${rel} never cancels a run in progress outright`
    );
  }
  // The matrix runs every leg to completion: fail-fast would
  // cancel sibling legs on the first failure.
  assert.match(
    block(readYaml('.github/workflows/ci.yml'), '  ', 'test'),
    /^ {6}fail-fast: false$/m,
    'the test matrix does not fail fast'
  );
});

test('test/ holds only test files', () => {
  // node --test executes every .js under test/, so a helper or
  // fixture placed there would run as a test file; helpers live
  // in test-helpers/. (.mjs/.cjs anywhere in the tree is the
  // syntax checker's refusal, not repeated here.)
  for (const entry of fs.readdirSync(path.join(root, 'test'), { withFileTypes: true })) {
    assert.ok(
      entry.isFile() && entry.name.endsWith('.test.js'),
      `test/${entry.name} must be a *.test.js file`
    );
  }
});
