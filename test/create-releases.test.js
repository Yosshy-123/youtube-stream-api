'use strict';
// Release-creation tests against a scripted gh/git runner: missing
// releases are created oldest first, Latest is kept on the highest
// stable version, and wedged state stops the scan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  runSync, tempDir, withEnv, realSleep, waitFor, raceTimeout,
  collectTail,
} = require('../test-helpers/common');
const {
  collectVersions,
  createReleases,
  defaultRun,
} = require('../scripts/create-releases');
const { CHILD_ENV_KEYS, childEnv } = require('../scripts/child-env');
const {
  parseSemver,
  compareSemver,
} = require('../scripts/check-version-bump');

// One defaultRun of a node -e child: the script, the
// runner options, and any arguments after the script.
// The -e script runs no repository line, so its
// coverage is switched off explicitly rather than
// written beside the test process's own coverage
// files; the CLI script children below keep theirs,
// as they carry the entry lines. Calls stating other
// overrides, or judging the omitted-arguments form
// itself, call defaultRun directly below.
const script = path.join(__dirname, '..', 'scripts', 'create-releases.js');
const runChild = (script, options, ...args) =>
  defaultRun(process.execPath, ['-e', script, ...args],
    { NODE_V8_COVERAGE: '' }, options);
const assertTimeoutBounds = async (child, bound, ...args) => {
  const started = Date.now();
  const result = await runChild(child, { timeoutMs: 5000 }, ...args);
  const elapsed = Date.now() - started;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /timed out after 5000ms/);
  assert.ok(elapsed < bound, `timeout must bound the promise, took ${elapsed}ms`);
};

// POSIX-only scenarios below skip on Windows, where the
// semantics they judge do not exist.
const noTrapGroup = process.platform === 'win32' && 'SIGTERM trapping and process groups are POSIX semantics';
const noProcessGroup = process.platform === 'win32' && 'process groups are POSIX semantics';
const noHandlingGroup = process.platform === 'win32' && 'SIGTERM handling and process groups are POSIX semantics';
const noFakeGh = process.platform === 'win32' && 'fake gh shell script is not executable on Windows';
const noTrap = process.platform === 'win32' && 'SIGTERM trapping is POSIX semantics';

// Commit labels in the scenarios below are shorthand:
// cN reaches the script as the 40-hex SHA real git log
// --format=%H, rev-parse, ls-remote and gh --target all
// carry, so the fake's wire shape is git's, not a label
// only the fake and the script could agree on. A label
// that is not cN (the hostile log line) passes through
// as written, deliberately.
const shaOf = (n) => String(n).padStart(40, '0');
const commitSha = (label) =>
  /^c\d+$/.test(label) ? shaOf(label.slice(1)) : label;

// A scripted runner: history is a list of [commit,
// version|null] (null = package.json missing there, so git
// show fails), releases maps tag -> 'exists' | 'draft' |
// { isDraft, isPrerelease }, annotatedTags lists existing
// releases whose tag is annotated, tags lists lightweight
// tags present without a release. Created releases join
// the map, so the Latest lookup answers like GitHub's:
// the highest published stable tag, or a 404 when there
// is none. Every gh/git invocation is recorded. History
// defaults to c1 at 1.0.0, then c2 at 1.1.0.
function fakeRun({
  history = [['c1', '1.0.0'], ['c2', '1.1.0']],
  releases = {},
  tags = [],
  tagTargets = {},
  annotatedTags = [],
  listError = null,
  listStdout = null,
  tagsError = null,
  createFails = false,
  latestTag = null,
  latestError = null,
  latestStdout = null,
  editError = null,
  mainSha = null,
  headError = null,
  headErrorStdout = '',
  headStdout = null,
  shallow = false,
  shallowError = null,
  shallowStdout = null,
  mainError = null,
  mainStdout = null,
}) {
  // HEAD is the last history commit, as rev-parse HEAD
  // reports it when that commit is the tip.
  const headSha = commitSha(history[history.length - 1][0]);
  const calls = [];
  const envs = [];
  const known = new Map(Object.entries(releases));
  const describe = (tag, state) => {
    if (typeof state === 'object') return state;
    return {
      isDraft: state === 'draft',
      isPrerelease: tag.slice(1).includes('-'),
    };
  };
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  const fail = (code, stderr, stdout = '') => ({ code, stdout, stderr });
  const run = async (command, args, env) => {
    calls.push([command, ...args]);
    envs.push(env);
    if (command === 'git' && args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') {
      if (shallowError) return fail(128, shallowError);
      if (shallowStdout !== null) return ok(shallowStdout);
      return ok(`${shallow}\n`);
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      if (headError) return fail(128, headError, headErrorStdout);
      if (headStdout !== null) return ok(headStdout);
      return ok(headSha + '\n');
    }
    if (command === 'git' && args[0] === 'log') {
      return ok(history.map(([c]) => commitSha(c)).join('\n') + '\n');
    }
    if (command === 'git' && args[0] === 'show') {
      const commit = args[1].split(':')[0];
      const entry =
        commit === 'HEAD'
          ? history[history.length - 1]
          : history.find(([c]) => commitSha(c) === commit);
      if (!entry || entry[1] === null) return fail(128, 'fatal');
      return ok(JSON.stringify({ version: entry[1] }));
    }
    if (command === 'git' && args[0] === 'ls-remote') {
      if (tagsError) return fail(128, tagsError);
      // Existing releases carry their tag at the first
      // commit stating the version, unless tagTargets
      // states another target (null: the tag is missing).
      // An annotated tag lists two lines: the base line
      // names the tag object, the peeled line the commit
      // it resolves to.
      const lines = [];
      let tagObject = 0;
      for (const tag of known.keys()) {
        let target;
        if (tag in tagTargets) {
          target = tagTargets[tag];
        } else {
          const entry = history.find(([, v]) => `v${v}` === tag);
          target = entry && entry[0];
        }
        if (!target) continue;
        if (annotatedTags.includes(tag)) {
          // Each annotated tag has its own tag object,
          // distinct from every commit here.
          const object = (0xd000 + tagObject++).toString(16).padStart(40, '0');
          lines.push(`${object}\trefs/tags/${tag}`);
          lines.push(`${commitSha(target)}\trefs/tags/${tag}^{}`);
        } else {
          lines.push(`${commitSha(target)}\trefs/tags/${tag}`);
        }
      }
      // A stray lightweight tag names a commit of its
      // own -- distinct per tag, and no peeled line,
      // which only an annotated tag lists.
      tags.forEach((tag, i) => {
        const target = (0xf000 + i).toString(16).padStart(40, '0');
        lines.push(`${target}\trefs/tags/${tag}`);
      });
      // ls-remote lists refs in refname order.
      lines.sort((a, b) => {
        const refA = a.split('\t')[1];
        const refB = b.split('\t')[1];
        return refA < refB ? -1 : refA > refB ? 1 : 0;
      });
      return ok(lines.join('\n') + (lines.length ? '\n' : ''));
    }
    if (command === 'gh' && args[0] === 'api' && args.some((a) => a.includes('/releases?'))) {
      if (listError) return fail(1, listError);
      if (listStdout !== null) return ok(listStdout);
      const lines = [...known.entries()].map(([tag, state]) =>
        JSON.stringify({ tagName: tag, ...describe(tag, state) })
      );
      return ok(lines.join('\n') + (lines.length ? '\n' : ''));
    }
    if (command === 'gh' && args[0] === 'api' && args.some((a) => a.includes('/git/ref/'))) {
      if (mainError) return fail(1, mainError);
      if (mainStdout !== null) return ok(mainStdout);
      return ok((mainSha || headSha) + '\n');
    }
    if (
      command === 'gh' &&
      args[0] === 'api' &&
      args.some((a) => a.includes('/releases/latest'))
    ) {
      if (latestError) return fail(1, latestError);
      if (latestStdout !== null) return ok(latestStdout);
      if (latestTag) return ok(latestTag + '\n');
      const stableTags = [...known.entries()]
        .map(([tag, state]) => [tag, describe(tag, state)])
        .filter(([, state]) => !state.isDraft && !state.isPrerelease)
        .map(([tag]) => tag)
        // Real semver precedence, as GitHub's Latest
        // selection follows it, not a numeric-split sort
        // that would misorder prerelease-shaped tags.
        .sort((a, b) => compareSemver(parseSemver(a.slice(1)), parseSemver(b.slice(1))));
      return stableTags.length > 0
        ? ok(stableTags[stableTags.length - 1] + '\n')
        : fail(1, 'HTTP 404: Not Found');
    }
    if (command === 'gh' && args[1] === 'edit') {
      if (editError) return fail(1, editError);
      return ok();
    }
    if (command === 'gh' && args[1] === 'create') {
      if (createFails) return fail(1, 'HTTP 422');
      known.set(args[2], {
        isDraft: false,
        isPrerelease: args.includes('--prerelease'),
      });
      return ok();
    }
    throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
  };
  return { run, calls, envs };
}

// Every run names its repository; the fake scenarios use
// this one unless a test states its own environment.
const quiet = {
  env: { GITHUB_REPOSITORY: 'owner/repo' },
  log: () => {},
  warn: () => {},
};
const creates = (calls) => calls.filter((c) => c[0] === 'gh' && c[2] === 'create');
// Real git in a temp repository, isolated from the
// developer's git configuration.
const gitIn = (dir) => (args) => {
  const result = runSync('git', args, {
    cwd: dir,
    envOverrides: { HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

test('missing releases are created oldest first, existing ones skipped', async () => {
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0'], ['c3', '1.2.0']],
    releases: { 'v1.0.0': 'exists', 'v1.1.0': 'exists' },
  });
  await createReleases({ run, ...quiet });
  assert.deepEqual(creates(calls), [[
    'gh', 'release', 'create', 'v1.2.0',
    '--target', shaOf(3), '--title', 'v1.2.0', '--latest',
    '--generate-notes', '--notes-start-tag', 'v1.1.0',
  ]]);
});

test('every subprocess argv is pinned exactly in the fake scenarios', async () => {
  // The fake dispatches on the command and a substring, so
  // without this pin a changed flag, endpoint or jq
  // projection -- git log without --first-parent, ls-remote
  // reading heads, a releases listing projecting the wrong
  // field -- would pass here and fail, or silently
  // misread, in production. Two scenarios cover every
  // non-creation call shape and the stable generated-notes
  // creation: one creating (no Latest read-back) and one
  // repairing Latest (creating nothing); both list tags
  // before that tail. The other creation shapes --
  // prerelease, explicit-notes backfill, stale -- are
  // pinned whole in their own tests below.
  // The call sequence both scenarios share, through the
  // releases listing; each scenario's own tail follows it.
  const expectedPrefix = [
      ['git', 'rev-parse', '--is-shallow-repository'],
      ['git', 'log', '--first-parent', '--no-show-signature', '--reverse', '--format=%H', '--', ':(top)package.json'],
      ['git', 'show', 'HEAD:package.json'],
      ['git', 'show', `${shaOf(1)}:package.json`],
      ['git', 'rev-parse', 'HEAD'],
      ['gh', 'api', 'repos/:owner/:repo/git/ref/heads/main', '--jq', '.object.sha'],
      [
        'gh', 'api', '--paginate', 'repos/:owner/:repo/releases?per_page=100',
        '--jq', '.[] | {tagName: .tag_name, isDraft: .draft, isPrerelease: .prerelease}',
      ],
  ];
  const creating = fakeRun({
    releases: { 'v1.0.0': 'exists' },
  });
  await createReleases({ run: creating.run, ...quiet });
  assert.deepEqual(creating.calls, [
    ...expectedPrefix,
    ['git', 'ls-remote', '--tags', 'https://github.com/owner/repo.git'],
    [
      'gh', 'release', 'create', 'v1.1.0',
      '--target', shaOf(2), '--title', 'v1.1.0', '--latest',
      '--generate-notes', '--notes-start-tag', 'v1.0.0',
    ],
  ]);

  const repairing = fakeRun({
    releases: { 'v1.0.0': 'exists', 'v1.1.0': 'exists' },
    latestTag: 'v1.0.0',
  });
  await createReleases({ run: repairing.run, ...quiet });
  assert.deepEqual(repairing.calls, [
    ...expectedPrefix,
    ['git', 'ls-remote', '--tags', 'https://github.com/owner/repo.git'],
    ['gh', 'api', 'repos/:owner/:repo/releases/latest', '--jq', '.tag_name'],
    ['gh', 'release', 'edit', 'v1.1.0', '--latest'],
  ]);
});

test('the default warn sanitizes what it prints, and the default log prints the release notice', async () => {
  // log/warn omitted: the defaults print through console.
  // The warn carries a commit name straight from git log
  // output, here bearing an escape and a bidi override;
  // both must reach the console escaped, never raw. The
  // log line is the existing-release notice: it interpolates
  // only a validated semver, so no hostile log input exists
  // for this test to sanitize -- it pins that the notice is
  // printed, not that the log default sanitizes.
  const hostile = 'bad\u001b[31m\u202ecommit';
  const { run } = fakeRun({
    history: [[hostile, null], ['c2', '1.0.0']],
    releases: { 'v1.0.0': 'exists' },
  });
  const logged = [];
  const warned = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (message) => logged.push(message);
  console.error = (message) => warned.push(message);
  try {
    await createReleases({ run, env: { GITHUB_REPOSITORY: 'owner/repo' } });
  } finally {
    console.log = realLog;
    console.error = realError;
  }
  assert.deepEqual(logged, ['release v1.0.0 already exists']);
  assert.equal(warned.length, 1);
  assert.ok(warned[0].includes('\\u001b'), warned[0]);
  assert.ok(warned[0].includes('\\u202e'), warned[0]);
  assert.ok(!warned[0].includes('\u001b'), 'no raw escape reaches the log');
  assert.ok(!warned[0].includes('\u202e'), 'no raw bidi override reaches the log');
});

test('a backfilled older release is not latest and carries explicit notes, not generated ones', async () => {
  const { run, calls } = fakeRun({
    releases: { 'v1.1.0': 'exists' },
  });
  await createReleases({ run, ...quiet });
  // No strictly-lower previous tag exists, so generated notes
  // would start from GitHub's own choice (a later tag); the
  // release carries explicit notes instead. The whole argv
  // is pinned, as in the argv test above: an extra flag on
  // this shape (a --draft beside --latest=false, say) is a
  // different creation, not a detail includes checks absorb.
  assert.deepEqual(creates(calls), [[
    'gh', 'release', 'create', 'v1.0.0',
    '--target', shaOf(1), '--title', 'v1.0.0', '--latest=false',
    '--notes', 'Release v1.0.0.',
  ]]);
});

test('the first release in a history carries explicit notes; later ones generate from the previous tag', async () => {
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0'], ['c3', '0.9.0']],
  });
  await createReleases({ run, ...quiet });
  // Each creation shape whole: the first and the version
  // below its predecessor in the history (no sane generated
  // range either) carry explicit notes and no Latest; the
  // rising one generates from the previous tag and takes
  // Latest as the highest stable version.
  assert.deepEqual(creates(calls), [
    [
      'gh', 'release', 'create', 'v1.0.0',
      '--target', shaOf(1), '--title', 'v1.0.0', '--latest=false',
      '--notes', 'Release v1.0.0.',
    ],
    [
      'gh', 'release', 'create', 'v1.1.0',
      '--target', shaOf(2), '--title', 'v1.1.0', '--latest',
      '--generate-notes', '--notes-start-tag', 'v1.0.0',
    ],
    [
      'gh', 'release', 'create', 'v0.9.0',
      '--target', shaOf(3), '--title', 'v0.9.0', '--latest=false',
      '--notes', 'Release v0.9.0.',
    ],
  ]);
});

test('prerelease versions are created as prereleases, never latest', async () => {
  // Both notes shapes whole: a lone prerelease carries
  // explicit notes, one after a lower stable version
  // generates from that tag; neither takes Latest, and
  // --prerelease is the only flag past the stable shape.
  const lone = fakeRun({ history: [['c1', '1.3.0-beta.1']] });
  await createReleases({ run: lone.run, ...quiet });
  assert.deepEqual(creates(lone.calls), [[
    'gh', 'release', 'create', 'v1.3.0-beta.1',
    '--target', shaOf(1), '--title', 'v1.3.0-beta.1', '--latest=false',
    '--notes', 'Release v1.3.0-beta.1.', '--prerelease',
  ]]);
  const rising = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0-beta.1']],
    releases: { 'v1.0.0': 'exists' },
  });
  await createReleases({ run: rising.run, ...quiet });
  assert.deepEqual(creates(rising.calls), [[
    'gh', 'release', 'create', 'v1.1.0-beta.1',
    '--target', shaOf(2), '--title', 'v1.1.0-beta.1', '--latest=false',
    '--generate-notes', '--notes-start-tag', 'v1.0.0', '--prerelease',
  ]]);
});

test('a draft release or a stray tag stops the scan', async () => {
  const draft = fakeRun({
    releases: { 'v1.0.0': 'draft' },
  });
  await assert.rejects(createReleases({ run: draft.run, ...quiet }), /draft/);
  assert.equal(creates(draft.calls).length, 0);

  const stray = fakeRun({ history: [['c1', '1.0.0']], tags: ['v1.0.0'] });
  await assert.rejects(createReleases({ run: stray.run, ...quiet }), /refusing to reuse/);
});

test('an existing release with a missing or mispointed tag stops the scan', async () => {
  // "Already exists" is only a success when the tag still
  // names the first commit stating the version; a deleted
  // tag or one moved elsewhere is wedged state the run
  // must report, not bless -- Latest included.
  const missing = fakeRun({
    releases: { 'v1.0.0': 'exists', 'v1.1.0': 'exists' },
    tagTargets: { 'v1.1.0': null },
  });
  await assert.rejects(
    createReleases({ run: missing.run, ...quiet }),
    /release v1\.1\.0 exists but its tag is missing/
  );
  assert.equal(creates(missing.calls).length, 0);

  const mispointed = fakeRun({
    releases: { 'v1.0.0': 'exists' },
    tagTargets: { 'v1.0.0': 'c2' },
  });
  await assert.rejects(
    createReleases({ run: mispointed.run, ...quiet }),
    new RegExp(
      `tag v1\\.0\\.0 points at ${shaOf(2)}, not the first commit ` +
        `stating 1\\.0\\.0 \\(${shaOf(1)}\\)`
    )
  );
  assert.equal(creates(mispointed.calls).length, 0);
});

test('an existing release behind an annotated tag is judged by its peeled commit', async () => {
  // The base ls-remote line names the tag object, not the
  // commit stating the version: judging it would wedge the
  // run as a mispointed tag. The peeled line names that
  // commit, so creation of the missing release proceeds.
  const { run, calls } = fakeRun({
    releases: { 'v1.0.0': 'exists' },
    annotatedTags: ['v1.0.0'],
  });
  await createReleases({ run, ...quiet });
  assert.deepEqual(creates(calls).map((c) => c[3]), ['v1.1.0']);
});

test('a wedge on a later version stops the run before any creation', async () => {
  // The missing earlier release must not go out before the
  // later draft / flag disagreement / stray tag is seen:
  // every wedge is checked from the listing first.
  const draftLater = fakeRun({
    releases: { 'v1.1.0': 'draft' },
  });
  await assert.rejects(createReleases({ run: draftLater.run, ...quiet }), /draft/);
  assert.equal(creates(draftLater.calls).length, 0);

  const flagLater = fakeRun({
    releases: { 'v1.1.0': { isDraft: false, isPrerelease: true } },
  });
  await assert.rejects(createReleases({ run: flagLater.run, ...quiet }), /isPrerelease/);
  assert.equal(creates(flagLater.calls).length, 0);

  const tagLater = fakeRun({
    tags: ['v1.1.0'],
  });
  await assert.rejects(createReleases({ run: tagLater.run, ...quiet }), /refusing to reuse/);
  assert.equal(creates(tagLater.calls).length, 0);
});

test('a release listing failure stops the run instead of reading as absence', async () => {
  for (const listError of ['HTTP 401: Bad credentials', 'HTTP 404: Not Found', 'repository not found']) {
    const { run, calls } = fakeRun({
      history: [['c1', '1.0.0']],
      listError,
    });
    await assert.rejects(createReleases({ run, ...quiet }), /could not list releases/, listError);
    assert.equal(creates(calls).length, 0, listError);
  }
  // A huge stderr detail is quoted by its tail alone,
  // with its full length stated, so the failure cannot
  // put a multi-megabyte line in the log; the head of
  // the detail does not survive.
  const huge = fakeRun({
    history: [['c1', '1.0.0']],
    listError: `HEADMARK${'x'.repeat(1000)}TAILMARK`,
  });
  await assert.rejects(createReleases({ run: huge.run, ...quiet }), (err) => {
    assert.ok(err.message.endsWith('TAILMARK [1016 chars total]'), err.message);
    assert.ok(!err.message.includes('HEADMARK'), err.message);
    assert.ok(err.message.length < 320, err.message);
    return true;
  });
  // The tag listing failing likewise stops a run that would
  // create, before anything is created.
  const tagged = fakeRun({
    history: [['c1', '1.0.0']],
    tagsError: 'fatal: unable to access remote',
  });
  await assert.rejects(createReleases({ run: tagged.run, ...quiet }), /could not list tags/);
  assert.equal(creates(tagged.calls).length, 0);
});

test('every external string quoted in an error, log or warning is capped by its tail', async () => {
  // The cap is not the stderr detail's alone: a tag name
  // from the release listing, an unreadable listing entry
  // line, the stderr a failed SHA read quotes, a history
  // commit line, a tag's target and a version's tag (a
  // prerelease identifier has no length bound) are each
  // quoted only by their last 256 code units, with the
  // full length stated, wherever they are quoted. The
  // values used as
  // identity stay exact, as the created release's own tag
  // below shows.
  const bounded = (value) =>
    `${value.slice(-256)} [${value.length} chars total]`;
  const version = `1.0.0-${'a'.repeat(1000)}`;
  const tag = `v${version}`;
  const shownTag = bounded(tag);
  const history = [['c1', version]];

  // The wedge errors quoting the tag.
  const wedges = [
    [{ releases: { [tag]: 'draft' } },
      `release ${shownTag} exists as a draft; publish or delete it manually`],
    [{ releases: { [tag]: { isDraft: false, isPrerelease: false } } },
      `release ${shownTag} exists with isPrerelease=false, expected true; fix or delete it manually`],
    [{ tags: [tag] },
      `tag ${shownTag} already exists without a release; refusing to reuse it`],
    [{ releases: { [tag]: 'exists' }, tagTargets: { [tag]: null } },
      `release ${shownTag} exists but its tag is missing; restore it manually`],
    [{ releases: { [tag]: 'exists' }, tagTargets: { [tag]: 'c9' } },
      `tag ${shownTag} points at ${shaOf(9)}, not the first commit stating ` +
        `${bounded(version)} (${shaOf(1)}); fix or delete it manually`],
  ];
  for (const [options, message] of wedges) {
    const { run } = fakeRun({ history, ...options });
    await assert.rejects(createReleases({ run, ...quiet }), (err) => {
      assert.equal(err.message, message);
      return true;
    });
  }

  // The log lines and the create failure quoting the tag;
  // the release itself is still created under the exact
  // tag.
  const logs = [];
  const existing = fakeRun({ history, releases: { [tag]: 'exists' } });
  await createReleases({ run: existing.run, ...quiet, log: (m) => logs.push(m) });
  assert.deepEqual(logs, [`release ${shownTag} already exists`]);
  const created = fakeRun({ history });
  await createReleases({ run: created.run, ...quiet, log: (m) => logs.push(m) });
  assert.deepEqual(logs.slice(1), [`created release ${shownTag}`]);
  assert.deepEqual(creates(created.calls).map((c) => c[3]), [tag]);
  const failing = fakeRun({ history, createFails: true });
  await assert.rejects(createReleases({ run: failing.run, ...quiet }), (err) => {
    assert.equal(err.message, `could not create release ${shownTag}: HTTP 422`);
    return true;
  });

  // A duplicate tag name from the listing, at the cap
  // boundary and past it: exactly 256 code units stand
  // whole, 257 keep only the tail, and a surrogate pair
  // the cut would split drops its orphaned half rather
  // than quoting a lone surrogate.
  const duplicate = async (tagName) => {
    const line = JSON.stringify(
      { tagName, isDraft: false, isPrerelease: false });
    const { run } = fakeRun({
      history: [['c1', '1.0.0']],
      listStdout: `${line}\n${line}\n`,
    });
    try {
      await createReleases({ run, ...quiet });
    } catch (err) {
      return err.message;
    }
    throw new Error('duplicate tag name was not refused');
  };
  const atCap = `HEADMARK${'x'.repeat(248)}`;
  assert.equal(atCap.length, 256);
  assert.equal(await duplicate(atCap), `duplicate release for tag ${atCap}`);
  const pastCap = `HEADMARK${'x'.repeat(241)}TAILMARK`;
  assert.equal(pastCap.length, 257);
  assert.equal(
    await duplicate(pastCap),
    `duplicate release for tag ${pastCap.slice(-256)} [257 chars total]`
  );
  const splitPair = `\u{1F600}${'b'.repeat(255)}`;
  assert.equal(splitPair.length, 257);
  assert.equal(
    await duplicate(splitPair),
    `duplicate release for tag ${'b'.repeat(255)} [257 chars total]`
  );

  // The warning quoting a history commit line, and the
  // tag-target error quoting its target and the first
  // commit, each from an unvalidated external line.
  const hugeCommit = `HEADMARK${'x'.repeat(1000)}TAILMARK`;
  const warnings = [];
  const skipped = fakeRun({
    history: [[hugeCommit, null], ['c2', '1.0.0']],
  });
  await createReleases({ run: skipped.run, ...quiet, warn: (m) => warnings.push(m) });
  assert.deepEqual(warnings, [
    `skipping ${bounded(hugeCommit)}: no valid semver version in package.json`,
  ]);
  const hugeTarget = `HEADMARK${'y'.repeat(1000)}TAILMARK`;
  const moved = fakeRun({
    history: [['c1', '1.0.0']],
    releases: { 'v1.0.0': 'exists' },
    tagTargets: { 'v1.0.0': hugeTarget },
  });
  await assert.rejects(createReleases({ run: moved.run, ...quiet }), (err) => {
    assert.equal(
      err.message,
      `tag v1.0.0 points at ${bounded(hugeTarget)}, not the first commit ` +
        `stating 1.0.0 (${shaOf(1)}); fix or delete it manually`
    );
    return true;
  });
  const hugeFirst = fakeRun({
    history: [[hugeCommit, '1.0.0'], ['c2', '1.0.0']],
    releases: { 'v1.0.0': 'exists' },
    tagTargets: { 'v1.0.0': 'c9' },
  });
  await assert.rejects(createReleases({ run: hugeFirst.run, ...quiet }), (err) => {
    assert.equal(
      err.message,
      `tag v1.0.0 points at ${shaOf(9)}, not the first commit stating ` +
        `1.0.0 (${bounded(hugeCommit)}); fix or delete it manually`
    );
    return true;
  });

  // The unreadable listing entry line and the stderr
  // readSha quotes when a SHA read fails, each huge: the
  // same tail cap, with the full length stated, exact.
  const hugeEntry = `HEADMARK${'x'.repeat(1000)}TAILMARK`;
  const unreadable = fakeRun({
    history: [['c1', '1.0.0']],
    listStdout: `${hugeEntry}\n`,
  });
  await assert.rejects(createReleases({ run: unreadable.run, ...quiet }), (err) => {
    assert.equal(
      err.message,
      `could not list releases: unexpected entry ${bounded(hugeEntry)}`
    );
    return true;
  });
  const hugeStderr = `HEADMARK${'y'.repeat(1000)}TAILMARK`;
  const shaFailed = fakeRun({
    history: [['c1', '1.0.0']],
    headError: hugeStderr,
  });
  await assert.rejects(createReleases({ run: shaFailed.run, ...quiet }), (err) => {
    assert.equal(
      err.message,
      `could not check HEAD against the tip of main: ${bounded(hugeStderr)}`
    );
    return true;
  });
});

test('invalid historical versions are skipped, an invalid HEAD version fails', async () => {
  const warnings = [];
  const { run, calls } = fakeRun({
    history: [['c1', null], ['c2', 'not-semver'], ['c3', '1.0.0']],
  });
  await createReleases({ run, ...quiet, warn: (m) => warnings.push(m) });
  assert.equal(warnings.length, 2);
  assert.equal(creates(calls).length, 1);

  const badHead = fakeRun({ history: [['c1', '1.0.0'], ['c2', 'oops']] });
  await assert.rejects(createReleases({ run: badHead.run, ...quiet }), /at HEAD/);

  // package.json deleted at HEAD: git show HEAD:package.json
  // fails, so there is no HEAD version to judge valid.
  const noHeadFile = fakeRun({ history: [['c1', '1.0.0'], ['c2', null]] });
  await assert.rejects(
    createReleases({ run: noHeadFile.run, ...quiet }),
    /at HEAD is not valid semver\./
  );
  assert.equal(creates(noHeadFile.calls).length, 0);
});

test('a malformed package.json is skipped in history, fatal at HEAD', async () => {
  // git show succeeds but the file is not JSON: the fake's
  // history cannot spell that (null is a failed show), so wrap
  // it and answer the malformed commit's show directly.
  const malformedAt = (fake, commit) => async (command, args, env) => {
    if (command === 'git' && args[0] === 'show' && args[1].startsWith(`${commit}:`)) {
      return { code: 0, stdout: '{not json', stderr: '' };
    }
    return fake.run(command, args, env);
  };

  const warnings = [];
  const historical = fakeRun({ history: [['c1', '0.9.0'], ['c2', '1.0.0']] });
  await createReleases({
    run: malformedAt(historical, shaOf(1)),
    ...quiet,
    warn: (m) => warnings.push(m),
  });
  assert.equal(warnings.length, 1);
  assert.equal(creates(historical.calls).length, 1);

  const atHead = fakeRun({ history: [['c1', '1.0.0'], ['c2', '1.1.0']] });
  await assert.rejects(
    createReleases({ run: malformedAt(atHead, 'HEAD'), ...quiet }),
    /at HEAD/
  );
  assert.equal(creates(atHead.calls).length, 0);
});

test('a version that reappears keeps its first commit as target', async () => {
  const { run } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0'], ['c3', '1.0.0']],
  });
  const versions = await collectVersions(run, () => {});
  assert.deepEqual(
    versions.map((v) => [v.version, v.commit]),
    [['1.0.0', shaOf(1)], ['1.1.0', shaOf(2)]]
  );
});

test('a failed create stops the scan instead of skipping ahead', async () => {
  const { run, calls } = fakeRun({
    createFails: true,
  });
  await assert.rejects(createReleases({ run, ...quiet }), /could not create release v1\.0\.0/);
  assert.equal(creates(calls).length, 1);
});

test('an invalid version at HEAD fails even when HEAD did not touch package.json', async () => {
  // c2 carried the invalid version, c3 (HEAD) changed something
  // else: c2 is still the commit HEAD's package.json comes
  // from, so its version is judged as HEAD's, not skipped as
  // historical.
  const history = [['c1', '1.0.0'], ['c2', 'oops'], ['c3', 'oops']];
  const { run, calls } = fakeRun({ history });
  // The log lists only the first two commits, as git log
  // -- package.json would when HEAD did not touch the file.
  const wrapped = async (command, args, env) => {
    if (command === 'git' && args[0] === 'log') {
      return { code: 0, stdout: `${shaOf(1)}\n${shaOf(2)}\n`, stderr: '' };
    }
    return run(command, args, env);
  };
  await assert.rejects(createReleases({ run: wrapped, ...quiet }), /at HEAD/);
  assert.equal(creates(calls).length, 0);
});

test('the highest stable version takes Latest even under a higher prerelease', async () => {
  const { run, calls } = fakeRun({
    history: [['c1', '1.1.0'], ['c2', '1.2.0-beta.1']],
    releases: { 'v1.2.0-beta.1': 'exists' },
  });
  await createReleases({ run, ...quiet });
  // The Latest-plus-explicit-notes shape whole: no lower
  // predecessor, so no generated range, yet Latest is this
  // stable version's, not the higher prerelease's.
  assert.deepEqual(creates(calls), [[
    'gh', 'release', 'create', 'v1.1.0',
    '--target', shaOf(1), '--title', 'v1.1.0', '--latest',
    '--notes', 'Release v1.1.0.',
  ]]);
});

test('an existing highest-stable release without the Latest label gets it repaired', async () => {
  const { run, calls } = fakeRun({
    releases: { 'v1.0.0': 'exists', 'v1.1.0': 'exists' },
    latestTag: 'v1.0.0',
  });
  await createReleases({ run, ...quiet });
  assert.ok(
    calls.some((c) => c.join(' ') === 'gh release edit v1.1.0 --latest'),
    JSON.stringify(calls)
  );
});

test('an existing release with the wrong prerelease flag stops the scan', async () => {
  const stableAsPrerelease = fakeRun({
    releases: { 'v1.0.0': { isDraft: false, isPrerelease: true } },
  });
  await assert.rejects(
    createReleases({ run: stableAsPrerelease.run, ...quiet }),
    /isPrerelease=true, expected false/
  );
  assert.equal(creates(stableAsPrerelease.calls).length, 0);

  const prereleaseAsStable = fakeRun({
    history: [['c1', '1.0.0-beta.1']],
    releases: { 'v1.0.0-beta.1': { isDraft: false, isPrerelease: false } },
  });
  await assert.rejects(
    createReleases({ run: prereleaseAsStable.run, ...quiet }),
    /isPrerelease=false, expected true/
  );
  assert.equal(creates(prereleaseAsStable.calls).length, 0);
});

test('a draft naming no tag does not wedge the scan', async () => {
  for (const tagName of ['null', '""']) {
    const { run, calls } = fakeRun({
      history: [['c1', '1.0.0']],
      // Two of them: a skip that stored the first under
      // its empty name would call the second a duplicate
      // and wedge the scan on drafts naming no version.
      listStdout:
        `{"tagName":${tagName},"isDraft":true,"isPrerelease":false}\n` +
        `{"tagName":${tagName},"isDraft":true,"isPrerelease":false}\n`,
    });
    await createReleases({ run, ...quiet });
    assert.equal(creates(calls).length, 1, `tagName=${tagName}`);
  }
});

test('a malformed release listing stops the run instead of reading as absence', async () => {
  for (const listStdout of [
    'not json\n',
    '[]\n',
    '{"tagName":7,"isDraft":false,"isPrerelease":false}\n',
    '{"tagName":"v1.0.0","isDraft":"false","isPrerelease":false}\n',
    '{"tagName":"v1.0.0","isDraft":false}\n',
    '{"tagName":null,"isDraft":false,"isPrerelease":false}\n',
    '{"tagName":"","isDraft":false,"isPrerelease":false}\n',
    '{"tagName":null,"isDraft":false,"isPrerelease":false}\n' +
      '{"tagName":null,"isDraft":false,"isPrerelease":false}\n',
  ]) {
    const { run, calls } = fakeRun({ history: [['c1', '1.0.0']], listStdout });
    await assert.rejects(
      createReleases({ run, ...quiet }),
      /could not list releases: unexpected entry/,
      listStdout
    );
    assert.equal(creates(calls).length, 0, listStdout);
  }
  const duplicate = fakeRun({
    history: [['c1', '1.0.0']],
    listStdout:
      '{"tagName":"v1.0.0","isDraft":false,"isPrerelease":false}\n' +
      '{"tagName":"v1.0.0","isDraft":false,"isPrerelease":false}\n',
  });
  await assert.rejects(
    createReleases({ run: duplicate.run, ...quiet }),
    /duplicate release for tag v1\.0\.0/
  );
  assert.equal(creates(duplicate.calls).length, 0);
});

test('existing releases are listed once, however long the history', async () => {
  const history = Array.from({ length: 60 }, (_, i) => [`c${i}`, `1.${i}.0`]);
  const releases = Object.fromEntries(history.map(([, v]) => [`v${v}`, 'exists']));
  const { run, calls } = fakeRun({ history, releases });
  await createReleases({ run, ...quiet });
  const ghCalls = calls.filter((c) => c[0] === 'gh');
  // The main-tip check, one paginated listing and the Latest
  // check: no per-version lookup. The tag listing runs on
  // every run, so an existing release's tag target is
  // verified even when nothing is missing.
  assert.equal(ghCalls.length, 3, JSON.stringify(ghCalls));
  assert.ok(ghCalls[1].some((a) => a.includes('/releases?per_page=100')));
  assert.equal(calls.filter((c) => c[1] === 'ls-remote').length, 1);
  assert.equal(creates(calls).length, 0);

  // Missing releases add only their creates and one tag listing.
  const missing = fakeRun({ history: history.slice(0, 5) });
  await createReleases({ run: missing.run, ...quiet });
  assert.equal(creates(missing.calls).length, 5);
  assert.equal(
    missing.calls.filter((c) => c[0] === 'gh' && c.some((a) => a.includes('/releases?'))).length,
    1
  );
  assert.equal(missing.calls.filter((c) => c[1] === 'ls-remote').length, 1);
  // The highest stable release was created with --latest in
  // this run, so its label is not read back.
  assert.ok(
    !missing.calls.some((c) => c.some((a) => a.includes('/releases/latest'))),
    JSON.stringify(missing.calls)
  );
});

test('failing to read the Latest label fails the run, 404 included', async () => {
  for (const latestError of ['HTTP 404: Not Found', 'HTTP 500: Server Error']) {
    const { run } = fakeRun({
      history: [['c1', '1.0.0']],
      releases: { 'v1.0.0': 'exists' },
      latestError,
    });
    await assert.rejects(
      createReleases({ run, ...quiet }),
      /could not check the latest release/,
      latestError
    );
  }
});

test('build-metadata versions are invalid: skipped in history, fatal at HEAD', async () => {
  const warnings = [];
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0+build'], ['c2', '1.1.0']],
  });
  await createReleases({ run, ...quiet, warn: (m) => warnings.push(m) });
  assert.equal(warnings.length, 1);
  assert.deepEqual(
    creates(calls).map((c) => c[3]),
    ['v1.1.0']
  );

  const badHead = fakeRun({ history: [['c1', '1.0.0'], ['c2', '1.1.0+build']] });
  await assert.rejects(createReleases({ run: badHead.run, ...quiet }), /at HEAD/);
  assert.equal(creates(badHead.calls).length, 0);
});

test('the default runner kills a subprocess that outlives its timeout', async () => {
  const result = await runChild('setTimeout(() => {}, 10000)', { timeoutMs: 500 });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /timed out after 500ms/);
});

test('the default runner timeout is 60s when the options are omitted', async (t) => {
  // Judged on a mocked clock, so the 60s bound is crossed
  // by ticking, not by waiting it out: still pending one
  // millisecond short of it, timed out on it, with the
  // verdict naming the bound. The race bounds the wait
  // for the close, so a loosened default fails here
  // instead of sitting out the child's own sleep; the
  // sleep outlasts the real time this test takes either
  // way, so only the runner's timer can settle it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = defaultRun(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      { NODE_V8_COVERAGE: '' }
    );
    let settled = false;
    pending.then(() => { settled = true; });
    t.mock.timers.tick(59_999);
    await realSleep(50);
    assert.equal(settled, false, 'still pending short of the 60s default');
    t.mock.timers.tick(1);
    const result = await raceTimeout(pending, 5_000, null);
    assert.ok(result, 'the 60s default timeout settles the run');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /timed out after 60000ms/);
  } finally {
    t.mock.timers.reset();
  }
});

test('the default runner timeout bounds a SIGTERM-trapping child and its grandchild', { skip: noTrapGroup }, async () => {
  // The child traps SIGTERM and spawns a grandchild that
  // also traps it and holds the inherited output pipes: a
  // timeout that only signals the child would never
  // resolve. The promise must settle, with the timeout
  // verdict, shortly after the timeout plus grace. The
  // timeout leaves ample room for both processes to start
  // and register their handlers first, as in the grace
  // test below: one that fired before that would kill the
  // child outright and pass without exercising the trap.
  const grandchild =
    'process.on("SIGTERM", () => {}); setTimeout(() => {}, 30000);';
  const child =
    'process.on("SIGTERM", () => {});' +
    'require("node:child_process").spawn(process.execPath, ["-e", ' +
    JSON.stringify(grandchild) +
    '], { stdio: "inherit" });' +
    'setTimeout(() => {}, 30000);';
  await assertTimeoutBounds(child, 10_000);
});

test('the default runner timeout bounds a grandchild that escaped the process group', { skip: noProcessGroup }, async (t) => {
  // The grandchild detaches into its own session, so neither
  // group signal reaches it and it keeps holding the
  // inherited output pipes after the child is SIGKILLed:
  // destroying the pipes is what lets the callback fire.
  // The grandchild records its pid in the temp dir so the
  // after hook can stop it instead of leaving it orphaned
  // past the test. The timeout leaves ample room for both
  // processes to start and the child to register its
  // handler first, as in the grace test below. The
  // elapsed bound sits between the two ways the promise
  // can settle: at the timeout plus the 1s grace (6s)
  // when the pipes are destroyed, or only at the
  // grandchild's own 9s exit when they are not and the
  // close event waits on the pipes it holds.
  const dir = tempDir(t, 'create-releases-timeout-');
  let grandchildPid;
  t.after(() => {
    if (grandchildPid === undefined) return;
    try {
      process.kill(grandchildPid, 'SIGKILL');
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
    }
  });
  const grandchild =
    'require("node:fs").writeFileSync(' +
    'require("node:path").join(process.argv[1], "grandchild.pid"), ' +
    'String(process.pid));' +
    'setTimeout(() => {}, 9000);';
  const child =
    'process.on("SIGTERM", () => {});' +
    'require("node:child_process").spawn(process.execPath, ["-e", ' +
    JSON.stringify(grandchild) +
    ', process.argv[1]], { stdio: "inherit", detached: true, ' +
    'env: { ...process.env, NODE_V8_COVERAGE: "" } });' +
    'setTimeout(() => {}, 30000);';
  try {
    await assertTimeoutBounds(child, 8_000, dir);
  } finally {
    // Capture the pid before tempDir removes it, so the
    // after hook can stop the grandchild even when the
    // assertion above fails. No pid file means the
    // grandchild never started, so there is nothing to
    // stop.
    try {
      grandchildPid = Number(
        fs.readFileSync(path.join(dir, 'grandchild.pid'), 'utf8')
      );
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
});

test('the default runner timeout SIGTERMs the whole group and leaves a grace to clean up', { skip: noHandlingGroup }, async (t) => {
  // The child and its grandchild each answer SIGTERM by
  // cleaning up for a short span, then recording that they
  // finished and exiting. That one outcome judges three
  // parts of the timeout together: both records exist only
  // if SIGTERM was sent at all, only if it reached the
  // grandchild through the child's own process group (a
  // direct-child signal leaves the grandchild alive past
  // the run, holding the pipes until they are destroyed),
  // and only if the grace before SIGKILL outlasted the
  // cleanup (an immediate SIGKILL cuts it off). The
  // grandchild's death is judged as well as its record.
  const dir = tempDir(t, 'create-releases-timeout-');
  // Stop the grandchild even when an assertion below throws
  // before the survival check runs. The pid is captured in
  // the finally around the run, before tempDir's hook
  // removes the directory holding the pid file.
  let capturedPid;
  t.after(() => {
    if (capturedPid === undefined) return;
    try {
      process.kill(capturedPid, 'SIGKILL');
    } catch {
      // Already gone; nothing to stop.
    }
  });
  const cleanup =
    'process.on("SIGTERM", () => {' +
    'setTimeout(() => {' +
    'require("node:fs").writeFileSync(process.argv[1], "cleaned");' +
    'process.exit(0);' +
    '}, 300);' +
    '});' +
    'setTimeout(() => {}, 30000);';
  const child =
    'const fs = require("node:fs");' +
    'const path = require("node:path");' +
    'const dir = process.argv[1];' +
    'const grandchild = require("node:child_process").spawn(' +
    'process.execPath,' +
    '["-e", ' + JSON.stringify(cleanup) + ', path.join(dir, "grandchild-cleaned")],' +
    '{ stdio: "inherit" });' +
    'fs.writeFileSync(path.join(dir, "grandchild.pid"), String(grandchild.pid));' +
    'process.argv[1] = path.join(dir, "child-cleaned");' +
    cleanup;
  // The timeout leaves ample room for both processes to
  // start and register their handlers; the cleanup span
  // sits well inside the grace that follows SIGTERM.
  let result;
  try {
    result = await runChild(child, { timeoutMs: 5000 }, dir);
  } finally {
    try {
      capturedPid = Number(
        fs.readFileSync(path.join(dir, 'grandchild.pid'), 'utf8')
      );
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  // Both processes exit cleanly inside the grace, but a
  // timed-out call is a failure however the child exits.
  assert.equal(result.code, 1);
  assert.match(result.stderr, /timed out after 5000ms/);
  // Judge the grandchild's survival before asserting, and
  // stop it if it survived, so a failure here does not
  // leave it running: a grandchild that cleaned up has
  // already exited, so only reaping may lag; one that was
  // never signalled stays alive for its full span.
  const grandchildPid = Number(fs.readFileSync(path.join(dir, 'grandchild.pid'), 'utf8'));
  let grandchildAlive = true;
  const deadline = Date.now() + 2000;
  while (grandchildAlive && Date.now() < deadline) {
    try {
      process.kill(grandchildPid, 0);
    } catch {
      grandchildAlive = false;
      break;
    }
    await realSleep(25);
  }
  if (grandchildAlive) {
    try {
      process.kill(grandchildPid, 'SIGKILL');
    } catch {
      // Already gone between the check and the kill.
    }
  } else {
    // Death is confirmed; the after hook must not kill a
    // pid that may since have been reused.
    capturedPid = undefined;
  }
  assert.ok(
    fs.existsSync(path.join(dir, 'child-cleaned')),
    'the child must get SIGTERM and the grace to finish cleaning up'
  );
  assert.ok(
    fs.existsSync(path.join(dir, 'grandchild-cleaned')),
    'the grandchild must get SIGTERM through the process group and the grace to finish'
  );
  assert.equal(grandchildAlive, false, 'the grandchild must not survive the timeout');
});

for (const received of ['SIGINT', 'SIGTERM']) {
  test(`a ${received} to the runner stops its detached child instead of orphaning it`, { skip: noTrapGroup }, async (t) => {
    // The child runs in its own process group, so a signal
    // aimed at the runner does not reach it by itself: the
    // runner must forward the signal, bound a trapping
    // child with the same grace-then-SIGKILL stop as the
    // timeout, and then die by that signal rather than
    // resolve into the next release. The child traps both
    // signals, so only the SIGKILL after the grace can end
    // it; its death and the runner's own signal death are
    // both judged.
    const dir = tempDir(t, 'create-releases-signal-');
    const childScript =
      'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {});' +
      'require("node:fs").writeFileSync(' +
      'require("node:path").join(process.argv[1], "child.pid"),' +
      'String(process.pid));' +
      'setTimeout(() => {}, 30000);';
    const parentScript =
      'const { defaultRun } = require(process.argv[1]);' +
      'defaultRun(process.execPath, ["-e", ' + JSON.stringify(childScript) +
      ', process.argv[2]], { NODE_V8_COVERAGE: "" });';
    const parent = spawn(process.execPath,
      ['-e', parentScript, script, dir],
      { stdio: ['ignore', 'ignore', 'pipe'], env: childEnv({ NODE_V8_COVERAGE: '' }) });
    // Drained through collectTail, as server.test.js
    // drains its child's streams: only the last 64KiB is
    // kept for the failure messages below, with the full
    // length stated, however much the parent writes.
    const parentStderr = collectTail(parent.stderr);
    const exited = new Promise((resolve) => {
      parent.on('exit', (code, signal) =>
        resolve({ code, signal, at: Date.now() }));
    });
    let childPid;
    t.after(() => {
      try { parent.kill('SIGKILL'); } catch { /* already gone */ }
      if (childPid === undefined) {
        try {
          childPid = Number(fs.readFileSync(path.join(dir, 'child.pid'), 'utf8'));
        } catch { /* the child never started */ }
      }
      if (childPid !== undefined) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
      }
    });
    await waitFor(
      () => fs.existsSync(path.join(dir, 'child.pid')),
      'the detached child to start'
    );
    childPid = Number(fs.readFileSync(path.join(dir, 'child.pid'), 'utf8'));
    const signalledAt = Date.now();
    parent.kill(received);
    // Bounded as server.test.js bounds a child's exit: a
    // runner that never dies answers as a timeout instead
    // of hanging the test, and the elapsed bound sits far
    // past the 1s grace the stop allows the trapping
    // child, so load alone cannot fail it, while a grace
    // stretched to tens of seconds still does.
    const { signal, at } = await raceTimeout(
      exited, 8_000,
      () => ({ code: null, signal: 'timeout', at: Date.now() })
    );
    assert.equal(signal, received,
      `the runner dies by the signal it received; parent stderr: ${parentStderr.text()}`);
    assert.ok(at - signalledAt < 5_000,
      `the runner dies shortly after the grace, took ${at - signalledAt}ms; ` +
        `parent stderr: ${parentStderr.text()}`);
    assert.throws(
      () => process.kill(childPid, 0),
      { code: 'ESRCH' },
      'the trapping child must not survive as an orphan'
    );
    childPid = undefined;
  });
}

test('an empty Latest lookup goes to repair; a failed repair fails the run', async () => {
  // A lookup naming no tag is simply not the highest stable
  // tag, so the repair marks it Latest.
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0']],
    releases: { 'v1.0.0': 'exists' },
    latestStdout: '\n',
  });
  await createReleases({ run, ...quiet });
  assert.ok(
    calls.some((c) => c.join(' ') === 'gh release edit v1.0.0 --latest'),
    JSON.stringify(calls)
  );

  // The repair itself failing surfaces instead of leaving the
  // wrong label in place behind a green run.
  const failing = fakeRun({
    releases: { 'v1.0.0': 'exists', 'v1.1.0': 'exists' },
    latestTag: 'v1.0.0',
    editError: 'HTTP 422: Validation Failed',
  });
  await assert.rejects(
    createReleases({ run: failing.run, ...quiet }),
    /could not mark v1\.1\.0 as latest: HTTP 422/
  );
});

test('a stale run creates missing releases but never touches Latest', async () => {
  // HEAD is behind main's tip: this run's highest stable
  // version is older than whatever main has since released, so
  // marking it Latest would demote the newer release. Creation
  // continues with --latest=false and the label is not even
  // read back, let alone repaired.
  const warnings = [];
  const { run, calls } = fakeRun({
    mainSha: 'b'.repeat(40),
    latestTag: 'v9.9.9',
  });
  await createReleases({ run, ...quiet, warn: (m) => warnings.push(m) });
  // Both stale shapes whole: --latest=false on the explicit-
  // notes creation and on the generated-notes one alike,
  // where the fresh run above puts --latest on the second.
  assert.deepEqual(creates(calls), [
    [
      'gh', 'release', 'create', 'v1.0.0',
      '--target', shaOf(1), '--title', 'v1.0.0', '--latest=false',
      '--notes', 'Release v1.0.0.',
    ],
    [
      'gh', 'release', 'create', 'v1.1.0',
      '--target', shaOf(2), '--title', 'v1.1.0', '--latest=false',
      '--generate-notes', '--notes-start-tag', 'v1.0.0',
    ],
  ]);
  assert.ok(
    !calls.some((c) => c.some((a) => a.includes('/releases/latest'))),
    JSON.stringify(calls)
  );
  assert.ok(!calls.some((c) => c[1] === 'edit'), JSON.stringify(calls));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /is not the tip of main/);

  // All releases existing changes nothing: no repair either,
  // even with Latest pointing at the older release.
  const existing = fakeRun({
    releases: { 'v1.0.0': 'exists', 'v1.1.0': 'exists' },
    mainSha: 'b'.repeat(40),
    latestTag: 'v1.0.0',
  });
  await createReleases({ run: existing.run, ...quiet });
  assert.ok(!existing.calls.some((c) => c[1] === 'edit'), JSON.stringify(existing.calls));
});

test('failing to verify HEAD against main stops the run before any creation', async () => {
  for (const options of [
    { headError: 'fatal: ambiguous argument HEAD' },
    // A failure whose stdout still names HEAD exactly:
    // the exit code, not the shape alone, decides.
    { headError: 'fatal: ambiguous argument HEAD', headErrorStdout: shaOf(1) + '\n' },
    { headStdout: 'not-a-sha\n' },
    { headStdout: '' },
    // The strict shape whole: exactly 40 lowercase hex,
    // bounded on both sides of the length and the alphabet.
    { headStdout: 'a'.repeat(39) + '\n' },
    { headStdout: 'a'.repeat(41) + '\n' },
    { headStdout: 'A'.repeat(40) + '\n' },
    { headStdout: 'g'.repeat(40) + '\n' },
    { mainError: 'HTTP 500: Server Error' },
    { mainStdout: '\n' },
  ]) {
    const { run, calls } = fakeRun({ history: [['c1', '1.0.0']], ...options });
    await assert.rejects(
      createReleases({ run, ...quiet }),
      /could not check (HEAD against )?the tip of main/,
      JSON.stringify(options)
    );
    assert.equal(creates(calls).length, 0, JSON.stringify(options));
    // Verification precedes even the release listing.
    assert.ok(
      !calls.some((c) => c.some((a) => a.includes('/releases?'))),
      JSON.stringify(calls)
    );
  }
});

test('a prerelease-only history never checks the tip of main', async () => {
  const { run, calls } = fakeRun({ history: [['c1', '1.0.0-beta.1']] });
  await createReleases({ run, ...quiet });
  assert.equal(creates(calls).length, 1);
  // The shallow check still runs; the HEAD check does not.
  assert.ok(
    !calls.some((c) => c[1] === 'rev-parse' && c[2] === 'HEAD'),
    JSON.stringify(calls)
  );
  assert.ok(!calls.some((c) => c.some((a) => a.includes('/git/ref/'))), JSON.stringify(calls));
});

test('subprocess environment overrides are exact sets: GH_REPO and GH_HOST for gh, no token for git', async () => {
  // The override object handed to the runner is judged as
  // an exact set per call kind, not by naming the keys
  // that must or must not appear: a constant added on the
  // generating side (a GH_ENTERPRISE_TOKEN or FOO in the
  // gh overrides, a GIT_WORK_TREE in the git ones) is an
  // extra key here whatever its name, the same judgment
  // the allowlist test below makes for the child's whole
  // environment. The token entry is exercised present,
  // absent and empty, so it is never invented, and the
  // ls-remote set -- isolated from the checkout's local
  // configuration, https only, authenticated when a token
  // is present -- is distinguished from the local git set.
  const token = 'secret-token-value';
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  const gitLocal = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const gitRemote = {
    ...gitLocal,
    GIT_DIR: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'https',
  };
  const gitAuth = {
    ...gitRemote,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
  const assertEnvs = (fake, gh, remote) => {
    fake.calls.forEach((call, i) => {
      // The token and its encoded form never appear in argv.
      assert.ok(
        !call.some((a) => a.includes(token) || a.includes(basic)),
        call.join(' ')
      );
      assert.deepEqual(
        fake.envs[i],
        call[0] === 'gh' ? gh : call[1] === 'ls-remote' ? remote : gitLocal,
        call.join(' ')
      );
    });
  };

  const both = fakeRun({ history: [['c1', '1.0.0']] });
  await createReleases({
    run: both.run,
    ...quiet,
    env: { GH_TOKEN: token, GITHUB_REPOSITORY: 'owner/repo' },
  });
  assertEnvs(both, { GH_REPO: 'owner/repo', GH_HOST: 'github.com', GH_TOKEN: token }, gitAuth);

  // Without a token, none is invented: gh carries only
  // the repository and its pinned host, and the tag check
  // is unauthenticated
  // but still isolated from local configuration.
  const repoOnly = fakeRun({ history: [['c1', '1.0.0']] });
  await createReleases({
    run: repoOnly.run,
    ...quiet,
    env: { GITHUB_REPOSITORY: 'owner/repo' },
  });
  assertEnvs(repoOnly, { GH_REPO: 'owner/repo', GH_HOST: 'github.com' }, gitRemote);

  // An empty token is absent, not passed on.
  const emptyToken = fakeRun({ history: [['c1', '1.0.0']] });
  await createReleases({
    run: emptyToken.run,
    ...quiet,
    env: { GH_TOKEN: '', GITHUB_REPOSITORY: 'owner/repo' },
  });
  assertEnvs(emptyToken, { GH_REPO: 'owner/repo', GH_HOST: 'github.com' }, gitRemote);

  // GH_TOKEN is the only token read: a GITHUB_TOKEN or
  // GH_ENTERPRISE_TOKEN in the environment is not picked
  // up, and ambient GIT_CONFIG_*/GH_HOST/GIT_WORK_TREE
  // values are not inherited either -- the extraheader is
  // the sole config entry, and gh's GH_HOST is the pinned
  // github.com, not the ambient value that could redirect
  // it (and its token) to another host; the same pin also
  // overrides a default host in gh's config under HOME.
  // The exact sets above are what judge this; the ambient
  // names here only prove they are not the source.
  const ambient = fakeRun({ history: [['c1', '1.0.0']] });
  await createReleases({
    run: ambient.run,
    ...quiet,
    env: {
      GH_TOKEN: token,
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_TOKEN: 'ignored-token',
      GH_ENTERPRISE_TOKEN: 'ignored-token',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_WORK_TREE: '/evil',
      GH_HOST: 'evil.example.com',
      GH_CONFIG_DIR: '/tmp/evil',
      FOO: 'evil',
    },
  });
  assertEnvs(ambient, { GH_REPO: 'owner/repo', GH_HOST: 'github.com', GH_TOKEN: token }, gitAuth);
});

test('a missing or malformed GITHUB_REPOSITORY stops the run before any subprocess', async () => {
  // The repository identity is required and validated
  // first: without it gh and the tag check could name
  // different repositories, and a malformed value must
  // never reach the tag check's URL. No subprocess runs,
  // so nothing is scanned, listed or created.
  for (const env of [
    {},
    { GITHUB_REPOSITORY: '' },
    { GITHUB_REPOSITORY: 'owner' },
    { GITHUB_REPOSITORY: 'owner/repo/extra' },
    { GITHUB_REPOSITORY: 'owner/../repo' },
    { GITHUB_REPOSITORY: '../repo' },
    { GITHUB_REPOSITORY: 'owner/repo?x=1' },
    { GITHUB_REPOSITORY: 'https://evil.example.com/owner/repo' },
    { GITHUB_REPOSITORY: 'owner\\repo' },
  ]) {
    const fake = fakeRun({ history: [['c1', '1.0.0']] });
    await assert.rejects(
      createReleases({ run: fake.run, ...quiet, env }),
      /GITHUB_REPOSITORY must be set to <owner>\/<repo>/,
      JSON.stringify(env)
    );
    assert.deepEqual(fake.calls, [], JSON.stringify(env));
  }
  // The characters GitHub names use -- hyphen, underscore
  // and dot included -- are a valid identity and reach
  // the tag check's URL and gh's GH_REPO as stated.
  const fake = fakeRun({
    history: [['c1', '1.0.0']],
    releases: { 'v1.0.0': 'exists' },
  });
  await createReleases({
    run: fake.run,
    ...quiet,
    env: { GITHUB_REPOSITORY: 'own-er/repo_name.js' },
  });
  assert.ok(fake.calls.some((call) =>
    call.includes('https://github.com/own-er/repo_name.js.git')));
  assert.ok(fake.envs.some((env) => env.GH_REPO === 'own-er/repo_name.js'));
});

test('the default runner starts from an allowlisted environment', async () => {
  // The allowlist itself is pinned as an exact set, so an
  // addition of any kind fails here until it is reviewed
  // as part of the set. The set is only what a child needs
  // to start, plus the locale its messages are read in.
  // The construction is judged by behavior as well: the
  // child's environment must be exactly that list, values
  // included (plus explicit overrides and the names the
  // platform itself adds past the stated environment,
  // below), so the builder reaching past the list for any
  // name, setting a constant of its own, or rewriting an
  // allowlisted value fails here.
  assert.deepEqual([...CHILD_ENV_KEYS].sort(), [
    'APPDATA',
    'ComSpec',
    'HOME',
    'LANG',
    'LC_ALL',
    'PATH',
    'PATHEXT',
    'SystemDrive',
    'SystemRoot',
    'TEMP',
    'TMP',
    'TMPDIR',
    'USERPROFILE',
    'windir',
  ]);
  const ambient = {
    // Allowlisted names carry sentinel values, so their
    // arrival is judged on every platform, not only where
    // the ambient environment happens to set them. PATH
    // and the Windows startup names keep their real
    // values, which the child needs to start.
    HOME: '/sentinel/home',
    LANG: 'sentinel-lang',
    LC_ALL: 'sentinel-lc-all',
    TMPDIR: '/sentinel/tmpdir',
    TEMP: '/sentinel/temp',
    TMP: '/sentinel/tmp',
    APPDATA: '/sentinel/appdata',
    USERPROFILE: '/sentinel/userprofile',
    CREATE_RELEASES_TEST_GONE: 'present',
    NODE_OPTIONS: '--no-warnings',
    GIT_DIR: '/evil',
    GH_TOKEN: 'evil',
    GH_HOST: 'evil.example.com',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'evil',
    LD_PRELOAD: '/evil.so',
    // Node propagates this one to spawned children itself,
    // past the stated environment; clearing it keeps the
    // child's key set the builder's alone to judge.
    NODE_V8_COVERAGE: undefined,
  };
  // Names the platform adds to the child past the stated
  // environment, which the builder cannot omit: on
  // Windows the spawn fills the required system variables
  // the environment lacks from the parent (the five below
  // are the ones the allowlist does not already carry;
  // the rest of that set is in the list), and on macOS
  // CoreFoundation sets __CF_USER_TEXT_ENCODING in the
  // child itself. Each is expected only in the shape
  // observed: the Windows names when the parent carries
  // them, the macOS name on every macOS child.
  const platformKeys =
    process.platform === 'win32'
      ? ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'USERDOMAIN', 'USERNAME'].filter(
          (key) => process.env[key] !== undefined
        )
      : process.platform === 'darwin'
        ? ['__CF_USER_TEXT_ENCODING']
        : [];
  const expectedKeys = [
    ...CHILD_ENV_KEYS.filter((key) => {
      const value = key in ambient ? ambient[key] : process.env[key];
      return value !== undefined;
    }),
    ...platformKeys,
    'CREATE_RELEASES_TEST_SET',
  ].sort();
  const result = await withEnv(ambient, () =>
    defaultRun(
      process.execPath,
      ['-e', 'console.log(JSON.stringify(process.env))'],
      { CREATE_RELEASES_TEST_SET: 'set' },
      { timeoutMs: 10000 }
    )
  );
  assert.equal(result.code, 0, result.stderr);
  // The child's key set is exactly the allowlist keys
  // present in the ambient environment plus the explicit
  // override and the platform's own names above: an
  // addition the builder makes on its own -- copying an
  // ambient name past the list, or setting a constant --
  // appears as an extra key here whatever its name is,
  // rather than only when it is one of a listed few.
  // Every value but the platform's own is judged too:
  // the override lands as stated and each allowlisted
  // value arrives as the ambient one, so a builder that
  // rewrote a value in place (a constant HOME, a trimmed
  // PATH) under the same key set fails here as well.
  const childEnvSeen = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(childEnvSeen).sort(), expectedKeys);
  for (const key of expectedKeys) {
    if (platformKeys.includes(key)) continue;
    const expected =
      key === 'CREATE_RELEASES_TEST_SET'
        ? 'set'
        : key in ambient
          ? ambient[key]
          : process.env[key];
    assert.equal(childEnvSeen[key], expected, `${key} value`);
  }
  // The child above can only show a copied name the ambient
  // environment happened to carry: a builder reaching for
  // one specific name past the list, absent here, leaves
  // that key set exact. So the builder is also judged by
  // the names it reads: behind a recording proxy over
  // process.env, one synchronous childEnv call must read
  // exactly the allowlist, whatever else it might reach
  // for. Overrides are stated values, not reads.
  const readNames = new Set();
  const realEnv = process.env;
  process.env = new Proxy(realEnv, {
    get: (target, key) => {
      if (typeof key === 'string') readNames.add(key);
      return target[key];
    },
  });
  try {
    childEnv({ CREATE_RELEASES_TEST_SET: 'set' });
  } finally {
    process.env = realEnv;
  }
  assert.deepEqual([...readNames].sort(), [...CHILD_ENV_KEYS].sort(),
    'childEnv reads exactly the allowlisted names');
});

test('the default runner deletes an undefined environment override', async () => {
  // APPDATA judges the deletion, not PATH: PATH is one of
  // the required system variables a Windows spawn fills
  // back in from the parent when the stated environment
  // lacks it, so a deleted PATH still reaches the child
  // there. APPDATA is allowlisted and not refilled, and
  // the ambient value below makes the deletion observable
  // on every platform: a builder that kept the allowlisted
  // copy would hand the child that string.
  const result = await withEnv({ APPDATA: 'present' }, () =>
    defaultRun(
      process.execPath,
      ['-e', 'console.log(typeof process.env.APPDATA)'],
      { APPDATA: undefined },
      { timeoutMs: 10000 }
    )
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'undefined', 'deleted, not the string from a coerced value');
});

test('childEnv keeps an empty-string override, distinct from deletion', async () => {
  // The empty string is a stated value: it replaces the
  // allowlisted ambient copy and stays present, where an
  // undefined override deletes the name outright.
  await withEnv({ APPDATA: 'present' }, async () => {
    assert.equal(childEnv({ APPDATA: '' }).APPDATA, '');
    assert.ok(!('APPDATA' in childEnv({ APPDATA: undefined })));
  });
});

test('the CLI entry creates releases through real git and a fake gh', { skip: noFakeGh }, (t) => {
  // The fake gh and git shims are shell scripts on PATH;
  // Windows cannot exec them the way the script's spawn
  // would need. The history scan runs real git; the tag
  // check names its explicit https URL, which no local
  // repository can answer, so the git shim answers that
  // one call (no tags) and delegates the rest to real git.
  // Both shims record every call's argv and the whole
  // override-relevant environment they were handed, with
  // <unset> spelled out, so the real CLI path judges the
  // same exact override sets the scripted runner test
  // judges -- not only the two ls-remote names and
  // GH_REPO. The CLI's own ambient environment below
  // carries hostile values for every one of those names,
  // so an override that merely inherited, or a name the
  // allowlist leaked, records the hostile value instead
  // of the stated one.
  const dir = tempDir(t, 'create-releases-cli-');
  const git = gitIn(dir);
  git(['init', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"version":"1.0.0"}\n');
  git(['add', 'package.json']);
  git([
    '-c', 'user.name=Test',
    '-c', 'user.email=test@example.com',
    'commit', '-m', 'v1.0.0',
  ]);

  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const realGit = process.env.PATH.split(path.delimiter)
    .map((entry) => path.join(entry, 'git'))
    .find((candidate) => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  assert.ok(realGit, 'git on PATH');
  const gitCallsFile = path.join(dir, 'git-calls.txt');
  const gitEnvEcho =
    'echo "GIT_DIR=${GIT_DIR-<unset>}|' +
    'GIT_ALLOW_PROTOCOL=${GIT_ALLOW_PROTOCOL-<unset>}|' +
    'GIT_CONFIG_NOSYSTEM=${GIT_CONFIG_NOSYSTEM-<unset>}|' +
    'GIT_CONFIG_GLOBAL=${GIT_CONFIG_GLOBAL-<unset>}|' +
    'GIT_CONFIG_COUNT=${GIT_CONFIG_COUNT-<unset>}|' +
    'GIT_CONFIG_KEY_0=${GIT_CONFIG_KEY_0-<unset>}|' +
    'GIT_CONFIG_VALUE_0=${GIT_CONFIG_VALUE_0-<unset>}|' +
    'GIT_WORK_TREE=${GIT_WORK_TREE-<unset>}|' +
    'GH_TOKEN=${GH_TOKEN-<unset>}|' +
    'GH_REPO=${GH_REPO-<unset>}|' +
    'GH_HOST=${GH_HOST-<unset>}|$*"';
  fs.writeFileSync(
    path.join(bin, 'git'),
    [
      '#!/bin/sh',
      `${gitEnvEcho} >> "${gitCallsFile}"`,
      'if [ "$1" = "ls-remote" ]; then',
      '  exit 0',
      'fi',
      `exec ${JSON.stringify(realGit)} "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  const callsFile = path.join(dir, 'gh-calls.txt');
  fs.writeFileSync(
    path.join(bin, 'gh'),
    [
      '#!/bin/sh',
      'echo "GH_REPO=${GH_REPO-<unset>}|GH_HOST=${GH_HOST-<unset>}|' +
        'GH_TOKEN=${GH_TOKEN-<unset>}|GIT_DIR=${GIT_DIR-<unset>}|' +
        'GIT_CONFIG_COUNT=${GIT_CONFIG_COUNT-<unset>}|' +
        'GITHUB_REPOSITORY=${GITHUB_REPOSITORY-<unset>}|' +
        `GITHUB_TOKEN=\${GITHUB_TOKEN-<unset>}|$*" >> "${callsFile}"`,
      'case "$*" in',
      // Real git by absolute path: the shim's own lookup
      // is not a call the script made and must not record.
      `  *"/git/ref/heads/main"*) ${JSON.stringify(realGit)} rev-parse HEAD ;;`,
      '  *"/releases?"*) ;;',
      '  "release create"*) ;;',
      '  *) echo "unexpected gh call: $*" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );

  const result = runSync(process.execPath, [script], {
    cwd: dir,
    envOverrides: {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GH_TOKEN: 'cli-test-token',
      GITHUB_REPOSITORY: 'owner/repo',
      // Hostile ambient values for every recorded name:
      // none may reach a subprocess except as the stated
      // override that replaces it.
      GH_REPO: 'evil/evil',
      GH_HOST: 'evil.example.com',
      GITHUB_TOKEN: 'evil-token',
      GIT_DIR: '/evil',
      GIT_WORK_TREE: '/evil',
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_CONFIG_NOSYSTEM: '0',
      GIT_CONFIG_GLOBAL: '/evil/gitconfig',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: 'evil',
    },
    timeoutMs: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /created release v1\.0\.0/);
  const ghPrefix =
    'GH_REPO=owner/repo|GH_HOST=github.com|GH_TOKEN=cli-test-token|' +
    'GIT_DIR=<unset>|GIT_CONFIG_COUNT=<unset>|' +
    'GITHUB_REPOSITORY=<unset>|GITHUB_TOKEN=<unset>|';
  const ghCalls = fs.readFileSync(callsFile, 'utf8').trim().split('\n');
  assert.equal(ghCalls.length, 3, ghCalls.join('\n'));
  for (const line of ghCalls) {
    assert.ok(line.startsWith(ghPrefix), line);
  }
  assert.match(ghCalls[0], /api repos\/:owner\/:repo\/git\/ref\/heads\/main/);
  assert.match(ghCalls[2], /release create v1\.0\.0 .*--latest( |$)/);
  const gitLocalPrefix =
    'GIT_DIR=<unset>|GIT_ALLOW_PROTOCOL=<unset>|' +
    'GIT_CONFIG_NOSYSTEM=1|GIT_CONFIG_GLOBAL=/dev/null|' +
    'GIT_CONFIG_COUNT=<unset>|GIT_CONFIG_KEY_0=<unset>|' +
    'GIT_CONFIG_VALUE_0=<unset>|GIT_WORK_TREE=<unset>|' +
    'GH_TOKEN=<unset>|GH_REPO=<unset>|GH_HOST=<unset>|';
  const basic = Buffer.from('x-access-token:cli-test-token').toString('base64');
  const gitRemotePrefix =
    'GIT_DIR=/dev/null|GIT_ALLOW_PROTOCOL=https|' +
    'GIT_CONFIG_NOSYSTEM=1|GIT_CONFIG_GLOBAL=/dev/null|' +
    'GIT_CONFIG_COUNT=1|' +
    'GIT_CONFIG_KEY_0=http.https://github.com/.extraheader|' +
    `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic ${basic}|` +
    'GIT_WORK_TREE=<unset>|GH_TOKEN=<unset>|' +
    'GH_REPO=<unset>|GH_HOST=<unset>|';
  const gitCalls = fs.readFileSync(gitCallsFile, 'utf8').trim().split('\n');
  // The shallow check, log, HEAD show and HEAD rev-parse
  // are local; only ls-remote carries the remote set.
  assert.equal(gitCalls.length, 5, gitCalls.join('\n'));
  for (const line of gitCalls) {
    const prefix = line.includes('|ls-remote ') ? gitRemotePrefix : gitLocalPrefix;
    assert.ok(line.startsWith(prefix), line);
  }
  assert.ok(
    gitCalls.some((line) =>
      line.endsWith('|ls-remote --tags https://github.com/owner/repo.git')
    ),
    gitCalls.join('\n')
  );

  // Without GITHUB_REPOSITORY the CLI fails before git is
  // even consulted, with one readable line.
  const empty = tempDir(t, 'create-releases-empty-');
  const noRepository = runSync(process.execPath, [script], {
    cwd: empty,
    envOverrides: { PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    timeoutMs: 30_000,
  });
  assert.equal(noRepository.status, 1);
  assert.match(noRepository.stderr, /GITHUB_REPOSITORY must be set to <owner>\/<repo>/);
  assert.doesNotMatch(noRepository.stderr, /at Object|node:internal/);

  // Outside a repository the CLI fails with one readable line,
  // not a stack trace.
  const failed = runSync(process.execPath, [script], {
    cwd: empty,
    envOverrides: {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GITHUB_REPOSITORY: 'owner/repo',
    },
    timeoutMs: 30_000,
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /could not check whether the repository is shallow/);
  assert.doesNotMatch(failed.stderr, /at Object|node:internal/);
});

test('the CLI error path does not echo a hostile HEAD version', (t) => {
  // The invalid HEAD version is not quoted in the error the
  // CLI prints: a version carrying a newline, a workflow
  // command and an escape sequence must not reach the log
  // at all, and the run still fails on one line.
  const dir = tempDir(t, 'create-releases-hostile-');
  const git = gitIn(dir);
  git(['init', '-b', 'main']);
  const hostile = '1.0.0\n::error::pwned\r\n::set-output name=x::y\u001b[31m';
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: hostile }));
  git(['add', 'package.json']);
  git([
    '-c', 'user.name=Test',
    '-c', 'user.email=test@example.com',
    'commit', '-m', 'hostile version',
  ]);

  const result = runSync(process.execPath, [script], {
    cwd: dir,
    envOverrides: { GITHUB_REPOSITORY: 'owner/repo' },
    timeoutMs: 30_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /package\.json version at HEAD is not valid semver/);
  assert.ok(!result.stderr.includes('pwned'), result.stderr);
  assert.ok(!/^::/m.test(result.stdout + result.stderr), result.stdout + result.stderr);
  assert.ok(!(result.stdout + result.stderr).includes('\u001b'), result.stdout + result.stderr);
  assert.equal((result.stdout + result.stderr).trim().split('\n').length, 1);
});

test('HEAD is verified against main once, after the scan and before creation', async () => {
  // Main advancing after that one check does not stop the
  // run: the highest stable release is created with Latest.
  const fake = fakeRun({
    releases: { 'v1.0.0': 'exists' },
  });
  let refChecks = 0;
  const run = async (command, args, env) => {
    if (command === 'gh' && args.some((a) => a.includes('/git/ref/'))) {
      refChecks++;
      if (refChecks > 1) return { code: 0, stdout: `${'b'.repeat(40)}\n`, stderr: '' };
    }
    return fake.run(command, args, env);
  };
  await createReleases({ run, ...quiet });
  assert.equal(refChecks, 1, 'the tip of main is checked once');
  const [create] = creates(fake.calls);
  assert.ok(create.includes('--latest'), create.join(' '));
});

test('a shallow clone stops the scan instead of reading a truncated history', async () => {
  const shallow = fakeRun({ history: [['c1', '1.0.0']], shallow: true });
  await assert.rejects(createReleases({ run: shallow.run, ...quiet }), /shallow clone/);
  assert.equal(creates(shallow.calls).length, 0);
  // Nothing is scanned or listed on a truncated history.
  assert.ok(!shallow.calls.some((c) => c[1] === 'log'), JSON.stringify(shallow.calls));
  assert.ok(
    !shallow.calls.some((c) => c.some((a) => a.includes('/releases?'))),
    JSON.stringify(shallow.calls)
  );

  // A failed shallow check fails closed: a history whose
  // completeness is unknown is not scanned.
  const failed = fakeRun({
    history: [['c1', '1.0.0']],
    shallowError: 'fatal: not a git repository',
  });
  await assert.rejects(
    createReleases({ run: failed.run, ...quiet }),
    /could not check whether the repository is shallow/
  );
  assert.equal(creates(failed.calls).length, 0);
  // Any answer but "false" fails closed: completeness that
  // cannot be confirmed is not scanned either.
  const odd = fakeRun({ history: [['c1', '1.0.0']], shallowStdout: 'maybe\n' });
  await assert.rejects(
    createReleases({ run: odd.run, ...quiet }),
    /could not check whether the repository is shallow/
  );
  assert.equal(creates(odd.calls).length, 0);
});

test('the default runner does not call an external kill a timeout', async () => {
  // A child killed by something else (the OOM killer's
  // SIGKILL) reports killed+signal like a timed-out one;
  // only the runner's own timer firing names a timeout.
  const result = await runChild('process.kill(process.pid, "SIGKILL")', { timeoutMs: 10000 });
  assert.equal(result.code, 1);
  assert.doesNotMatch(result.stderr, /timed out/);
});

test('the default runner still times out when the group kill fails', { skip: noProcessGroup }, async () => {
  // The group signal can fail (the group already gone);
  // the runner must fall through to signalling the direct
  // child instead of letting the failure escape the timer.
  // Patching process.kill is what makes that failure
  // deterministic; it is restored before anything else runs.
  const realKill = process.kill;
  process.kill = () => {
    throw new Error('no such process group');
  };
  try {
    const result = await runChild('setTimeout(() => {}, 10000)', { timeoutMs: 300 });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /timed out after 300ms/);
  } finally {
    process.kill = realKill;
  }
});

test('the default runner output limit is 16MiB when the options are omitted', async () => {
  // One byte past the default limit, with no options
  // stated: the run fails with the overflow verdict
  // naming the limit and keeps exactly the limit's
  // worth, so a loosened or tightened default moves the
  // kept length or the verdict and fails here.
  const limit = 16 * 1_024 * 1_024;
  const result = await defaultRun(
    process.execPath,
    ['-e', `require("node:fs").writeSync(1, "x".repeat(${limit + 1}))`],
    { NODE_V8_COVERAGE: '' }
  );
  assert.equal(result.code, 1);
  assert.equal(result.stdout.length, limit);
  assert.match(result.stderr, /output exceeded the 16777216-byte limit/);
});

test('the default runner keeps output exactly at the maxBuffer limit and truncates past it', async () => {
  // Exactly at the limit is not an overflow, on either
  // stream: the whole 1024 bytes are kept and the run
  // succeeds. One byte past it is an overflow: the run
  // fails with the overflow verdict and only the first
  // 1024 bytes are kept, the crossing chunk truncated
  // rather than kept whole past the limit.
  const atLimit = await runChild(
    'const fs = require("node:fs");' +
      'fs.writeSync(1, "x".repeat(1024));' +
      'fs.writeSync(2, "y".repeat(1024));',
    { maxBuffer: 1024 }
  );
  assert.equal(atLimit.code, 0, atLimit.stderr);
  assert.equal(atLimit.stdout, 'x'.repeat(1024));
  assert.equal(atLimit.stderr, 'y'.repeat(1024));

  const pastLimit = await runChild(
    'require("node:fs").writeSync(1, "x".repeat(1025))',
    { maxBuffer: 1024 }
  );
  assert.equal(pastLimit.code, 1);
  assert.equal(pastLimit.stdout, 'x'.repeat(1024));
  assert.match(pastLimit.stderr, /output exceeded the 1024-byte limit/);
});

test('the default runner counts maxBuffer across delayed chunks, not per chunk', async () => {
  // One write cannot tell a cumulative count from a
  // per-chunk one: each 600-byte chunk sits under the
  // 1024 limit alone, and only their sum crosses it.
  // The delays keep the writes in separate chunks, so
  // the crossing is the second chunk's, the kept output
  // is truncated to the limit, and the run fails with
  // the overflow verdict however the child then exits.
  const child =
    '(async () => {' +
    '  for (let i = 0; i < 10; i++) {' +
    '    process.stdout.write("x".repeat(600));' +
    '    await new Promise((resolve) => setTimeout(resolve, 30));' +
    '  }' +
    '})();';
  const result = await runChild(child, { maxBuffer: 1024 });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, 'x'.repeat(1024));
  assert.match(result.stderr, /output exceeded the 1024-byte limit/);
});

test('the default runner counts maxBuffer in bytes and reassembles a split character', async () => {
  // The limit is bytes, not characters: 600 copies of é
  // are 600 characters but 1200 bytes, past the 1024
  // limit, and the kept output is the first 1024 bytes.
  const over = await runChild(
    'require("node:fs").writeSync(1, "é".repeat(600))',
    { maxBuffer: 1024 }
  );
  assert.equal(over.code, 1);
  assert.equal(over.stdout, 'é'.repeat(512));
  assert.match(over.stderr, /output exceeded the 1024-byte limit/);

  // A multibyte character split across delayed chunks is
  // reassembled whole: decoding each chunk on its own
  // would state replacement characters for both halves.
  const child =
    '(async () => {' +
    '  const fs = require("node:fs");' +
    '  fs.writeSync(1, Buffer.from([0x61, 0xc3]));' +
    '  await new Promise((resolve) => setTimeout(resolve, 30));' +
    '  fs.writeSync(1, Buffer.from([0xa9, 0x62]));' +
    '})();';
  const split = await runChild(child, { maxBuffer: 1024 });
  assert.equal(split.code, 0, split.stderr);
  assert.equal(split.stdout, 'aéb');
});

test('the default runner names a maxBuffer overflow as such, not as a timeout', async () => {
  const result = await runChild(
    'process.stderr.write("child words\\n", () => process.stdout.write("x".repeat(4096)))',
    { maxBuffer: 1024 }
  );
  assert.equal(result.code, 1);
  assert.match(result.stderr, /child words/);
  assert.match(result.stderr, /output exceeded the 1024-byte limit/);
  assert.doesNotMatch(result.stderr, /timed out/);
});

// An overflowing child is signalled at once and the run
// fails however the child exits: answering SIGTERM by
// exiting 0 does not make it a success, and trapping
// SIGTERM does not outlive the overflow stop's grace
// SIGKILL. The elapsed bound sits between settling on
// the overflow stop and settling only at the timeout.
for (const [title, handler, timeoutMs, message] of [
  ['signals an overflowing child and fails it however it exits',
    'process.exit(0)', 6000, 'overflow must signal the child at once'],
  ['bounds a SIGTERM-trapping overflowing child',
    '{}', 10000, 'overflow stop must bound the promise'],
]) {
  test(`the default runner ${title}`, { skip: noTrap }, async () => {
    const child =
      `process.on("SIGTERM", () => ${handler});` +
      'process.stdout.write("x".repeat(4096));' +
      'setTimeout(() => {}, 30000);';
    const started = Date.now();
    const result = await runChild(child, { maxBuffer: 1024, timeoutMs });
    const elapsed = Date.now() - started;
    assert.equal(result.code, 1);
    assert.match(result.stderr, /output exceeded the 1024-byte limit/);
    assert.doesNotMatch(result.stderr, /timed out/);
    assert.ok(elapsed < 5_000, `${message}, took ${elapsed}ms`);
  });
}

// One defaultRun inside a child process, judged by how
// long that process lives after the run settles: a grace
// timer left armed holds its process until the grace
// fires, which the run's own resolution cannot show.
// The hold is timed from the settled line reaching this
// process to the child's close, so neither process's
// startup time enters the bound. The settled line carries
// the run's code and stderr as one JSON line, so a caller
// can judge the verdict the run named as well. That line
// sits at stdout's head, so only its first 64KiB is kept
// (collectTail's bound, a design choice), the rest drained
// and dropped; stderr drains through collectTail. Neither
// stream can grow this process without bound.
const runRunnerChild = (t, child, options) => new Promise((resolve, reject) => {
  const parent = [
    `const { defaultRun } = require(${JSON.stringify(script)});`,
    'defaultRun(process.execPath, ["-e", ' + JSON.stringify(child) + '],' +
      ' { NODE_V8_COVERAGE: "" }, ' + JSON.stringify(options) + ')' +
      '.then((result) => console.log(JSON.stringify(' +
      '{ code: result.code, stderr: result.stderr })));',
  ].join('\n');
  const proc = spawn(process.execPath, ['-e', parent], {
    cwd: path.join(__dirname, '..'),
    env: childEnv({ NODE_V8_COVERAGE: '' }),
  });
  t.after(() => { proc.kill('SIGKILL'); });
  let stdout = '';
  let settledAt = null;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    if (stdout.length < 65_536) {
      stdout += chunk.slice(0, 65_536 - stdout.length);
    }
    if (settledAt === null && chunk.includes('\n')) {
      // Monotonic, not the wall clock: a wall-clock step
      // between the settled line and the close would move
      // the measured hold without the runner holding
      // anything longer or shorter.
      settledAt = performance.now();
    }
  });
  const stderr = collectTail(proc.stderr);
  proc.on('error', reject);
  proc.on('close', (status) => {
    resolve({
      result: { status, stdout, stderr: stderr.text() },
      hold: settledAt === null ? null : performance.now() - settledAt,
    });
  });
});

test('the default runner clears its grace timer when the child exits inside the grace', { skip: noTrap }, async (t) => {
  // The child answers SIGTERM by exiting well inside the
  // 1s grace: the run settles at the timeout plus that
  // cleanup, and nothing armed may hold the runner's
  // process for the rest of the grace. An uncleared timer
  // would hold it for most of the remaining grace.
  const child =
    'process.on("SIGTERM", () => setTimeout(() => process.exit(0), 100));' +
    'setTimeout(() => {}, 30000);';
  const { result, hold } = await runRunnerChild(t, child, { timeoutMs: 300 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).code, 1, 'the timed-out run still fails');
  // The bound sits between a cleared timer (the process
  // exits on the child's exit, a hold near zero) and an
  // uncleared one (most of the remaining grace, ~900ms):
  // wide enough that a loaded machine delaying the close
  // event alone cannot cross it, narrow enough that the
  // uncleared form still fails.
  assert.ok(hold !== null && hold < 500,
    `the grace timer was cleared on close, held ${hold}ms after settling`);
});

test('a second stop does not arm a second grace timer', { skip: noTrap }, async (t) => {
  // Overflow stops the child at once and the timeout
  // stops it again; it exits on the second SIGTERM, well
  // inside the first stop's grace. One grace timer is
  // armed for both stops and cleared on close, so the
  // runner's process exits on the child's exit; a second
  // timer armed over the first would leave the first
  // uncleared, holding the process until it fires. Both
  // stops have fired by then, and the verdict names the
  // overflow, not the timeout that followed it: the two
  // failures need different fixes.
  const child =
    'let terms = 0;' +
    'process.on("SIGTERM", () => { if (++terms === 2) process.exit(0); });' +
    'process.stdout.write("x".repeat(4096));' +
    'setTimeout(() => {}, 30000);';
  const { result, hold } = await runRunnerChild(t, child, { maxBuffer: 1024, timeoutMs: 300 });
  assert.equal(result.status, 0, result.stderr);
  const settled = JSON.parse(result.stdout);
  assert.equal(settled.code, 1, 'the overflowing run still fails');
  assert.match(settled.stderr, /output exceeded the 1024-byte limit/);
  assert.doesNotMatch(settled.stderr, /timed out/);
  // As above: a second uncleared timer would hold most
  // of the remaining grace (~700ms here); the bound
  // leaves load room under that.
  assert.ok(hold !== null && hold < 500,
    `one grace timer for both stops, held ${hold}ms after settling`);
});

test('the default runner reports a missing command as a failed run', async () => {
  const result = await defaultRun('no-such-command-xyz-123', []);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /spawn no-such-command-xyz-123 ENOENT/);
});

test('the CLI refuses extra arguments with usage', (t) => {
  // Run outside a repository: usage is the whole answer, so
  // a run that printed usage and then went on to attempt
  // the release scan would add its failure line and fail
  // the exact stderr below.
  const dir = tempDir(t, 'create-releases-usage-');
  const result = runSync(
    process.execPath,
    [script, 'extra'],
    { cwd: dir }
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'usage: node scripts/create-releases.js\n');
});
