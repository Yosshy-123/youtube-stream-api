'use strict';
// Textual guards for configuration no runtime code exercises:
// package.json, the workflows, Dependabot and release
// notes, and the documentation's links. Only what a casual
// edit could silently break is pinned: check names,
// permission ceilings, token destinations, action pins and
// fail-closed conditions. Deliberate-changeable values
// (schedules, timeouts, category labels) are left to review,
// and values stated in two places are checked for agreement
// rather than pinned to a third copy here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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
  // No workspaces: a workspace root would let a nested
  // package.json carry the dependencies this test forbids here.
  assert.equal(pkg.workspaces, undefined);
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
  const release = read('.github/release.yml');
  // Dependabot's pin bumps are not release content, and the
  // catch-all category keeps unlabeled pull requests in the
  // notes instead of dropping them.
  assert.match(release, /exclude:\s*\n\s+authors:\s*\n\s+- dependabot\[bot\]/);
  assert.match(release, /- '\*'/);
});

test('the version job fails closed and keeps the token out of the checker step', () => {
  const ci = read('.github/workflows/ci.yml');
  // No bootstrap fallback to the pull request's own checker.
  assert.doesNotMatch(ci, /checker="scripts\/check-version-bump\.js"/);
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
  // Releases wait for the whole matrix, not for whichever job
  // happens to finish first.
  assert.match(release, /^ {4}needs: \[test\]$/m);
  // The release script scans the whole version history, so the
  // checkout must not be shallow.
  assert.match(release, /^ {10}fetch-depth: 0$/m);
});

test('upstream fetches pin maxHeaderSize instead of inheriting the runtime setting', () => {
  // The value is config's to choose; what is pinned is that a
  // value exists and every fetch site states it.
  assert.match(read('src/config.js'), /maxHeaderSizeBytes: [\d_]+/);
  for (const rel of ['src/player.js', 'src/session.js', 'server.js']) {
    assert.match(
      read(rel),
      /maxHeaderSize: (MAX_HEADER_SIZE_BYTES|config\.maxHeaderSizeBytes)/,
      `${rel} must pin maxHeaderSize`
    );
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

test('dependabot updates actions, codeql-action grouped whole and first', () => {
  // Reading the file is itself the guard against the config
  // being moved or deleted: read() throws, and the test goes
  // red instead of Dependabot silently stopping.
  const dependabot = read('.github/dependabot.yml');
  assert.match(dependabot, /^version: 2$/m);
  assert.equal(dependabot.split('package-ecosystem:').length - 1, 1);
  assert.match(dependabot, /package-ecosystem: github-actions/);
  // No ignore list or exclude patterns: either stops an action
  // receiving updates silently, pin and all, while every check
  // stays green.
  assert.doesNotMatch(dependabot, /^\s+ignore:/m, 'dependabot must not ignore any update');
  assert.doesNotMatch(
    dependabot,
    /^\s+["']?exclude-patterns["']?:/m,
    'dependabot must not exclude patterns from a group'
  );
  // codeql-action's init and analyze are versioned together and
  // must move in one pull request, major bumps included, so
  // their group precedes the catch-all actions group (which
  // excludes majors) and a matching security-updates group
  // exists: groups default to version updates only.
  const codeqlAt = dependabot.indexOf('\n      codeql-action:');
  const securityAt = dependabot.indexOf('\n      codeql-action-security:');
  const actionsAt = dependabot.indexOf('\n      actions:');
  assert.ok(
    codeqlAt !== -1 && securityAt > codeqlAt && actionsAt > securityAt,
    'codeql-action groups must precede the actions group'
  );
  assert.equal(dependabot.split("'github/codeql-action/*'").length - 1, 2);
  assert.match(block(dependabot, '      ', 'codeql-action'), /- major/);
  assert.match(
    block(dependabot, '      ', 'codeql-action-security'),
    /applies-to: security-updates/
  );
  assert.match(dependabot, /^ {4}directory: \/$/m);
  const actions = block(dependabot, '      ', 'actions');
  assert.match(actions, /- '\*'/);
  assert.match(actions, /- minor/);
  assert.match(actions, /- patch/);
  assert.doesNotMatch(actions, /- major/);
});

test('job-level permissions are pinned for every job', () => {
  const ci = read('.github/workflows/ci.yml');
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
    block(read('.github/workflows/codeql.yml'), '  ', 'analyze'),
    /^ {4}permissions:/m,
    'analyze must not carry job-level permissions'
  );
});

test('package.json gate scripts and CI agree, and CI runs node directly', () => {
  const pkg = JSON.parse(read('package.json'));
  const ci = read('.github/workflows/ci.yml');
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
    assert.doesNotMatch(read(rel), /\bnpm (run|test)\b/, `${rel} must not gate through npm scripts`);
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
  assert.ok(
    read('docs/development.md').includes(
      `line ${thresholds[1]}% / branch ${thresholds[2]}% / function ${thresholds[3]}%`
    ),
    'docs/development.md must state the coverage thresholds package.json enforces'
  );
  assert.ok(
    read('docs/ja/development.md').includes(
      `行${thresholds[1]}% / 分岐${thresholds[2]}% / 関数${thresholds[3]}%`
    ),
    'docs/ja/development.md must state the coverage thresholds package.json enforces'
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
    const uses = text
      .split('\n')
      .filter((line) => /(^|[\s-{])["']?uses["']?\s*:/.test(line));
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
  const ci = read('.github/workflows/ci.yml');
  // Branch protection requires these names; renaming a job
  // would silently un-require it.
  assert.match(block(ci, '  ', 'gate'), /^ {4}name: all tests$/m);
  assert.match(block(ci, '  ', 'version'), /^ {4}name: version bump$/m);
  assert.match(
    block(read('.github/workflows/codeql.yml'), '  ', 'analyze'),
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
  const ci = read('.github/workflows/ci.yml');
  const codeql = read('.github/workflows/codeql.yml');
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
  const version = block(read('.github/workflows/ci.yml'), '  ', 'version');
  assert.match(version, /export GIT_CONFIG_KEY_0="http\.https:\/\/github\.com\/\.extraheader"/);
  assert.match(
    version,
    /export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic \$\(printf 'x-access-token:%s' "\$GH_TOKEN"/
  );
  assert.match(version, /export GIT_CONFIG_COUNT="1"/);
  assert.doesNotMatch(version, /config_index/);
  const fetchLine = version.split('\n').find((line) => line.includes('git fetch'));
  assert.ok(fetchLine, 'version job must fetch the base branch');
  assert.doesNotMatch(fetchLine, /GH_TOKEN|extraheader|AUTHORIZATION/);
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
  // require is the node:fs builtin.
  const checker = read('scripts/check-version-bump.js');
  const requires = [...checker.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map(
    (match) => match[1]
  );
  assert.deepEqual(requires, ['node:fs']);
  // A computed require would evade the list above.
  assert.equal((checker.match(/require\(/g) || []).length, 1);
});


test('documentation links and anchors resolve', () => {
  const docFiles = [
    'README.md',
    'README.ja.md',
    'CONTRIBUTING.md',
    'CONTRIBUTING.ja.md',
    ...fs
      .readdirSync(path.join(root, 'docs'))
      .filter((name) => name.endsWith('.md'))
      .sort()
      .map((name) => `docs/${name}`),
    ...fs
      .readdirSync(path.join(root, 'docs', 'ja'))
      .filter((name) => name.endsWith('.md'))
      .sort()
      .map((name) => `docs/ja/${name}`),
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
  // spaces hyphenated.
  const slug = (heading) =>
    heading
      .trim()
      .toLowerCase()
      .replace(/[`*~]/g, '')
      .replace(/[^\p{L}\p{N}_\- ]/gu, '')
      .replace(/ /g, '-');
  const anchorCache = new Map();
  const anchorsFor = (rel) => {
    if (!anchorCache.has(rel)) {
      const anchors = new Set();
      for (const line of stripFences(read(rel)).split('\n')) {
        const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
        if (heading) anchors.add(slug(heading[1]));
      }
      anchorCache.set(rel, anchors);
    }
    return anchorCache.get(rel);
  };
  for (const rel of docFiles) {
    const prose = stripFences(read(rel)).replace(/`[^`\n]*`/g, '');
    let checked = 0;
    for (const match of prose.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = match[1];
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // external
      checked++;
      const hashAt = target.indexOf('#');
      const targetPath = hashAt === -1 ? target : target.slice(0, hashAt);
      const anchor = hashAt === -1 ? '' : target.slice(hashAt + 1);
      const resolved =
        targetPath === ''
          ? rel
          : path.posix.normalize(path.posix.join(path.posix.dirname(rel), targetPath));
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
    assert.ok(checked > 0, `${rel}: no internal links checked`);
  }
  // The module table names every source file; a new module
  // without a row is documentation drift.
  const architecture = read('docs/architecture.md');
  for (const rel of ['server.js', ...fs.readdirSync(path.join(root, 'src')).sort().map((f) => `src/${f}`)]) {
    assert.ok(architecture.includes(`\`${rel}\``), `docs/architecture.md module table must list ${rel}`);
  }
});

test('english and japanese documentation stay in step', () => {
  // The two languages are one document set: same files, same
  // heading structure, every file listed in its index, and the
  // response example identical in all four places it appears.
  // Drift in any of these is silent without a check.
  const enDocs = fs.readdirSync(path.join(root, 'docs')).filter((n) => n.endsWith('.md')).sort();
  const jaDocs = fs.readdirSync(path.join(root, 'docs', 'ja')).filter((n) => n.endsWith('.md')).sort();
  assert.deepEqual(jaDocs, enDocs, 'docs/ja must mirror docs');
  const headings = (rel) =>
    read(rel).split('\n').filter((line) => /^#{1,6}\s/.test(line)).map((line) => line.match(/^#+/)[0].length);
  const pairs = [
    ['README.md', 'README.ja.md'],
    ['CONTRIBUTING.md', 'CONTRIBUTING.ja.md'],
    ...enDocs.map((name) => [`docs/${name}`, `docs/ja/${name}`]),
  ];
  for (const [en, ja] of pairs) {
    assert.deepEqual(headings(ja), headings(en), `${ja} heading structure must mirror ${en}`);
  }
  for (const [index, dir] of [['docs/README.md', 'docs'], ['docs/ja/README.md', 'docs/ja']]) {
    const text = read(index);
    for (const name of enDocs) {
      if (name === 'README.md') continue;
      assert.ok(text.includes(`(${name})`), `${index} must list ${dir}/${name}`);
    }
  }
  const example = (rel) => {
    const match = /```json\n(\{[\s\S]*?\n\})\n```/.exec(read(rel));
    assert.ok(match, `${rel} must carry the response example`);
    return match[1];
  };
  const expected = example('README.md');
  for (const rel of ['README.ja.md', 'docs/api.md', 'docs/ja/api.md']) {
    assert.equal(example(rel), expected, `${rel} response example must match README.md`);
  }
});

test('the gate job body actually requires the matrix to have succeeded', () => {
  const gate = block(read('.github/workflows/ci.yml'), '  ', 'gate');
  // The name and needs are pinned elsewhere; the run body is
  // the verdict itself, so its test line is pinned too: a body
  // that merely echoes would report success for a failed
  // matrix under the required check's name.
  assert.ok(
    gate.includes('TEST_RESULT: ${{ needs.test.result }}'),
    'gate reads the matrix result'
  );
  assert.ok(
    gate.includes('test "$TEST_RESULT" = "success"'),
    'gate run body must test the matrix result for success'
  );
  assert.equal((gate.match(/run:/g) || []).length, 1, 'gate has exactly one run step');
});
test('every if condition in both workflows is pinned exactly', () => {
  // A condition added to a step (or a job) can skip the very
  // work a required check stands for while the job still
  // reports success: a skipped step does not fail its job, and
  // a skipped gate is read as satisfied. The whole set of if
  // lines is therefore pinned, step-level and job-level alike,
  // so any new condition is a deliberate edit here too. The
  // release job's condition is the folded scalar starting
  // 'if: >-'; its continuation lines are pinned by the release
  // tests above.
  const ifLines = (rel) =>
    read(rel)
      .split('\n')
      .filter((line) => /(^|[\s-{])["']?if["']?\s*:/.test(line));
  assert.deepEqual(ifLines('.github/workflows/ci.yml'), [
    '      - if: matrix.coverage',
    '      - if: "!matrix.coverage"',
    '    if: always()',
    "    if: github.event_name == 'pull_request'",
    '    if: >-',
  ]);
  assert.deepEqual(ifLines('.github/workflows/codeql.yml'), []);
});

test('the workflow token reaches steps only as GH_TOKEN', () => {
  const ci = read('.github/workflows/ci.yml');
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
  assert.doesNotMatch(ci, /secrets\.GITHUB_TOKEN/, 'no alternate token spelling');
  assert.doesNotMatch(
    read('.github/workflows/codeql.yml'),
    /github\.token|secrets\.GITHUB_TOKEN/,
    'codeql.yml hands the token to no step'
  );
});

test('workflow shape: triggers and cancellation are pinned whole', () => {
  // Each of these edits keeps every check name while quietly
  // changing what the checks prove: an extra trigger, a matrix
  // exclusion, a checkout of another ref, a disabled upload, a
  // workflow-wide env or default shell, fail-fast cancelling
  // sibling legs, or cancel-in-progress killing a push run
  // mid-release.
  const expected = {
    '.github/workflows/ci.yml': {
      cancel: ["${{ github.event_name == 'pull_request' }}", 'false'],
      failFast: ['false'],
    },
    '.github/workflows/codeql.yml': {
      cancel: ["${{ github.event_name == 'pull_request' }}"],
      failFast: [],
    },
  };
  for (const [rel, want] of Object.entries(expected)) {
    const text = read(rel);
    const onBlock = text.slice(text.indexOf('\non:\n') + 1, text.indexOf('\npermissions:'));
    assert.deepEqual(
      [...onBlock.matchAll(/^ {2}["']?([\w-]+)["']?:/gm)].map((m) => m[1]),
      ['push', 'pull_request', 'workflow_dispatch', 'schedule'],
      `${rel} triggers are exactly the four pinned events`
    );
    assert.doesNotMatch(text, /^["']?env["']?:/m, `${rel} has no workflow-wide env`);
    assert.doesNotMatch(text, /^\s+["']?defaults["']?:/m, `${rel} has no defaults block`);
    assert.doesNotMatch(
      text,
      /^\s+-?\s*["']?(exclude|ref|upload)["']?\s*:/m,
      `${rel} has no matrix exclude, checkout ref or upload switch`
    );
    assert.deepEqual(
      [...text.matchAll(/^\s+["']?cancel-in-progress["']?: (.+)$/gm)].map((m) => m[1]),
      want.cancel,
      `${rel} cancellation is pinned`
    );
    assert.deepEqual(
      [...text.matchAll(/^\s+["']?fail-fast["']?: (.+)$/gm)].map((m) => m[1]),
      want.failFast,
      `${rel} fail-fast is pinned`
    );
  }
});

test('test/ holds only test files, and the tree holds no .mjs or .cjs', () => {
  // node --test executes every .js under test/, so a helper or
  // fixture placed there would run as a test file; helpers live
  // in test-helpers/. A .mjs/.cjs anywhere would likewise sit
  // outside the syntax check's .js collection and the coverage
  // gate while still being loadable code.
  for (const entry of fs.readdirSync(path.join(root, 'test'), { withFileTypes: true })) {
    assert.ok(
      entry.isFile() && entry.name.endsWith('.test.js'),
      `test/${entry.name} must be a *.test.js file`
    );
  }
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      // The root .git is not repository content (the syntax
      // checker skips it), and a root node_modules is refused
      // by the checker rather than walked here.
      if (dir === root && (entry.name === '.git' || entry.name === 'node_modules')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full);
      else if (/\.(mjs|cjs)$/.test(entry.name)) offenders.push(path.relative(root, full));
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], 'no .mjs or .cjs files in the tree');
});
