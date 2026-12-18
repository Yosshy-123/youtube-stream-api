'use strict';
// Release-creation tests against a scripted gh/git runner: missing
// releases are created oldest first, Latest is kept on the highest
// stable version, and malformed or wedged state stops the scan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { childEnv } = require('../test-helpers/common');
const {
  collectVersions,
  createReleases,
  defaultRun,
} = require('../scripts/create-releases');

// A scripted runner: history is a list of [commit, version|null]
// (null = package.json missing or malformed there), releases maps
// tag -> 'exists' | 'draft' | { isDraft, isPrerelease }, tags
// lists tags present without a release. Created releases join
// the map, so the Latest lookup answers like GitHub's: the
// highest published stable tag, or a 404 when there is none.
// Every gh/git invocation is recorded.
function fakeRun({
  history,
  releases = {},
  tags = [],
  listError = null,
  listStdout = null,
  tagsError = null,
  tagsStdout = null,
  createFails = false,
  latestTag = null,
  latestError = null,
  latestStdout = null,
  editError = null,
  headSha = 'a'.repeat(40),
  mainSha = null,
  headError = null,
  headStdout = null,
  shallow = false,
  shallowError = null,
  shallowStdout = null,
  mainError = null,
  mainStdout = null,
}) {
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
  const run = async (command, args, env) => {
    calls.push([command, ...args]);
    envs.push(env);
    if (command === 'git' && args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') {
      if (shallowError) return { code: 128, stdout: '', stderr: shallowError };
      if (shallowStdout !== null) return { code: 0, stdout: shallowStdout, stderr: '' };
      return { code: 0, stdout: `${shallow}\n`, stderr: '' };
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      if (headError) return { code: 128, stdout: '', stderr: headError };
      if (headStdout !== null) return { code: 0, stdout: headStdout, stderr: '' };
      return { code: 0, stdout: headSha + '\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'log') {
      return { code: 0, stdout: history.map(([c]) => c).join('\n') + '\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'show') {
      const commit = args[1].split(':')[0];
      const entry =
        commit === 'HEAD' ? history[history.length - 1] : history.find(([c]) => c === commit);
      if (!entry || entry[1] === null) return { code: 128, stdout: '', stderr: 'fatal' };
      return { code: 0, stdout: JSON.stringify({ version: entry[1] }), stderr: '' };
    }
    if (command === 'git' && args[0] === 'ls-remote') {
      if (tagsError) return { code: 128, stdout: '', stderr: tagsError };
      if (tagsStdout !== null) return { code: 0, stdout: tagsStdout, stderr: '' };
      const lines = tags.map((tag) => `${'a'.repeat(40)}\trefs/tags/${tag}`);
      // An annotated tag also lists its peeled line.
      if (tags.length > 0) lines.push(`${'b'.repeat(40)}\trefs/tags/${tags[0]}^{}`);
      return { code: 0, stdout: lines.join('\n') + (lines.length ? '\n' : ''), stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && args.some((a) => a.includes('/releases?'))) {
      if (listError) return { code: 1, stdout: '', stderr: listError };
      if (listStdout !== null) return { code: 0, stdout: listStdout, stderr: '' };
      const lines = [...known.entries()].map(([tag, state]) =>
        JSON.stringify({ tagName: tag, ...describe(tag, state) })
      );
      return { code: 0, stdout: lines.join('\n') + (lines.length ? '\n' : ''), stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && args.some((a) => a.includes('/git/ref/'))) {
      if (mainError) return { code: 1, stdout: '', stderr: mainError };
      if (mainStdout !== null) return { code: 0, stdout: mainStdout, stderr: '' };
      return { code: 0, stdout: (mainSha || headSha) + '\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api') {
      if (latestError) return { code: 1, stdout: '', stderr: latestError };
      if (latestStdout !== null) return { code: 0, stdout: latestStdout, stderr: '' };
      if (latestTag) return { code: 0, stdout: latestTag + '\n', stderr: '' };
      const stableTags = [...known.entries()]
        .map(([tag, state]) => [tag, describe(tag, state)])
        .filter(([, state]) => !state.isDraft && !state.isPrerelease)
        .map(([tag]) => tag)
        .sort((a, b) => {
          const pa = a.slice(1).split('.').map(Number);
          const pb = b.slice(1).split('.').map(Number);
          return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
        });
      return stableTags.length > 0
        ? { code: 0, stdout: stableTags[stableTags.length - 1] + '\n', stderr: '' }
        : { code: 1, stdout: '', stderr: 'HTTP 404: Not Found' };
    }
    if (command === 'gh' && args[1] === 'edit') {
      if (editError) return { code: 1, stdout: '', stderr: editError };
      return { code: 0, stdout: '', stderr: '' };
    }
    if (command === 'gh' && args[1] === 'create') {
      if (createFails) return { code: 1, stdout: '', stderr: 'HTTP 422' };
      known.set(args[2], {
        isDraft: false,
        isPrerelease: args.includes('--prerelease'),
      });
      return { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
  };
  return { run, calls, envs };
}

const quiet = { log: () => {}, warn: () => {} };
const creates = (calls) => calls.filter((c) => c[0] === 'gh' && c[2] === 'create');

test('missing releases are created oldest first, existing ones skipped', async () => {
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0'], ['c3', '1.2.0']],
    releases: { 'v1.0.0': 'exists', 'v1.1.0': 'exists' },
  });
  await createReleases({ run, ...quiet });
  assert.deepEqual(creates(calls), [[
    'gh', 'release', 'create', 'v1.2.0',
    '--target', 'c3', '--title', 'v1.2.0', '--latest',
    '--generate-notes', '--notes-start-tag', 'v1.1.0',
  ]]);
});

test('a backfilled older release is not latest and carries explicit notes, not generated ones', async () => {
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
    releases: { 'v1.1.0': 'exists' },
  });
  await createReleases({ run, ...quiet });
  const [create] = creates(calls);
  assert.ok(create.includes('--latest=false'), create.join(' '));
  // No strictly-lower previous tag exists, so generated notes
  // would start from GitHub's own choice (a later tag); the
  // release carries explicit notes instead.
  assert.ok(!create.includes('--generate-notes'), create.join(' '));
  assert.ok(!create.includes('--notes-start-tag'), create.join(' '));
  assert.equal(create[create.indexOf('--notes') + 1], 'Release v1.0.0.');
});

test('the first release in a history carries explicit notes; later ones generate from the previous tag', async () => {
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0'], ['c3', '0.9.0']],
  });
  await createReleases({ run, ...quiet });
  const [first, second, backfill] = creates(calls);
  assert.equal(first[first.indexOf('--notes') + 1], 'Release v1.0.0.');
  assert.ok(!first.includes('--generate-notes'), first.join(' '));
  assert.ok(second.includes('--generate-notes'), second.join(' '));
  assert.equal(second[second.indexOf('--notes-start-tag') + 1], 'v1.0.0');
  // A version below its predecessor in the history has no sane
  // generated range either.
  assert.equal(backfill[backfill.indexOf('--notes') + 1], 'Release v0.9.0.');
  assert.ok(!backfill.includes('--generate-notes'), backfill.join(' '));
});

test('prerelease versions are created as prereleases, never latest', async () => {
  const { run, calls } = fakeRun({ history: [['c1', '1.3.0-beta.1']] });
  await createReleases({ run, ...quiet });
  const [create] = creates(calls);
  assert.ok(create.includes('--prerelease'));
  assert.ok(create.includes('--latest=false'));
});

test('a draft release or a stray tag stops the scan', async () => {
  const draft = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
    releases: { 'v1.0.0': 'draft' },
  });
  await assert.rejects(createReleases({ run: draft.run, ...quiet }), /draft/);
  assert.equal(creates(draft.calls).length, 0);

  const stray = fakeRun({ history: [['c1', '1.0.0']], tags: ['v1.0.0'] });
  await assert.rejects(createReleases({ run: stray.run, ...quiet }), /refusing to reuse/);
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
  // The tag listing failing likewise stops a run that would
  // create, before anything is created.
  const tagged = fakeRun({
    history: [['c1', '1.0.0']],
    tagsError: 'fatal: unable to access remote',
  });
  await assert.rejects(createReleases({ run: tagged.run, ...quiet }), /could not list tags/);
  assert.equal(creates(tagged.calls).length, 0);
});

test('invalid historical versions are skipped, an invalid HEAD version fails', async () => {
  const warnings = [];
  const { run, calls } = fakeRun({
    history: [['c1', null], ['c2', 'not-semver'], ['c3', '1.0.0']],
  });
  await createReleases({ run, log: () => {}, warn: (m) => warnings.push(m) });
  assert.equal(warnings.length, 2);
  assert.equal(creates(calls).length, 1);

  const badHead = fakeRun({ history: [['c1', '1.0.0'], ['c2', 'oops']] });
  await assert.rejects(createReleases({ run: badHead.run, ...quiet }), /at HEAD/);
});

test('a version that reappears keeps its first commit as target', async () => {
  const { run } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0'], ['c3', '1.0.0']],
  });
  const versions = await collectVersions(run, () => {});
  assert.deepEqual(
    versions.map((v) => [v.version, v.commit]),
    [['1.0.0', 'c1'], ['1.1.0', 'c2']]
  );
});

test('a failed create stops the scan instead of skipping ahead', async () => {
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
    createFails: true,
  });
  await assert.rejects(createReleases({ run, ...quiet }), /could not create release v1\.0\.0/);
  assert.equal(creates(calls).length, 1);
});

test('an invalid version at HEAD fails even when HEAD did not touch package.json', async () => {
  // c2 carried the invalid version, c3 (HEAD) changed something
  // else: the history walk alone would skip c2 as historical.
  const history = [['c1', '1.0.0'], ['c2', 'oops'], ['c3', 'oops']];
  const { run, calls } = fakeRun({ history });
  // Make HEAD report c3 while the log only lists c1 and c2, as
  // git log -- package.json would.
  const wrapped = async (command, args) => {
    if (command === 'git' && args[0] === 'log') {
      return { code: 0, stdout: 'c1\nc2\n', stderr: '' };
    }
    return run(command, args);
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
  const [create] = creates(calls);
  assert.ok(create.includes('--latest'), create.join(' '));
  assert.ok(!create.includes('--latest=false'), create.join(' '));
});

test('an existing highest-stable release without the Latest label gets it repaired', async () => {
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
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
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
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

test('malformed gh output in the release listing stops the scan', async () => {
  for (const listStdout of [
    'not json\n',
    '{"tagName":"v1.0.0","isDraft":false}\n',
    '{"tagName":"v1.0.0","isDraft":"false","isPrerelease":false}\n',
    '{"tagName":"","isDraft":false,"isPrerelease":false}\n',
    '{"isDraft":false,"isPrerelease":false}\n',
    // The same tag listed twice is not a state to guess through.
    '{"tagName":"v1.0.0","isDraft":false,"isPrerelease":false}\n' +
      '{"tagName":"v1.0.0","isDraft":false,"isPrerelease":false}\n',
  ]) {
    const { run, calls } = fakeRun({
      history: [['c1', '1.0.0']],
      listStdout,
    });
    await assert.rejects(createReleases({ run, ...quiet }), /could not list releases/, listStdout);
    assert.equal(creates(calls).length, 0, listStdout);
  }
});

test('a draft naming no tag does not wedge the scan', async () => {
  for (const isPrerelease of [false, true]) {
    const { run, calls } = fakeRun({
      history: [['c1', '1.0.0']],
      listStdout: `{"tagName":null,"isDraft":true,"isPrerelease":${isPrerelease}}\n`,
    });
    await createReleases({ run, ...quiet });
    assert.equal(creates(calls).length, 1, `isPrerelease=${isPrerelease}`);
  }
});

test('only the exact untagged-draft shape is skipped; near misses stop the scan', async () => {
  for (const listStdout of [
    // Published, yet naming no tag: not a shape to reason about.
    '{"tagName":null,"isDraft":false,"isPrerelease":false}\n',
    // Untagged draft with a malformed prerelease flag.
    '{"tagName":null,"isDraft":true,"isPrerelease":"false"}\n',
    '{"tagName":null,"isDraft":true}\n',
    '{"tagName":null,"isPrerelease":false}\n',
    // An empty-string tag is not how the API spells an untagged
    // draft (that is null), so it stops the scan even as a draft.
    '{"tagName":"","isDraft":true,"isPrerelease":false}\n',
  ]) {
    const { run, calls } = fakeRun({ history: [['c1', '1.0.0']], listStdout });
    await assert.rejects(createReleases({ run, ...quiet }), /could not list releases/, listStdout);
    assert.equal(creates(calls).length, 0, listStdout);
  }
});

test('a malformed line in the tag listing stops the scan instead of reading as absence', async () => {
  const sha = 'a'.repeat(40);
  for (const tagsStdout of [
    'not-a-ref-line\n',
    `${sha} refs/tags/v1.0.0\n`, // space, not the tab ls-remote emits
    `${sha}\trefs/heads/main\n`,
    `${sha}\trefs/tags/\n`,
    `${sha}\trefs/tags/^{}\n`,
    `xyz\trefs/tags/v1.0.0\n`,
    // Hex of an in-between length is neither a SHA-1 nor a
    // SHA-256 object name.
    `${'a'.repeat(41)}\trefs/tags/v1.0.0\n`,
    `${'a'.repeat(63)}\trefs/tags/v1.0.0\n`,
    `${sha}\trefs/tags/v0.9.0\ngarbage\n`,
  ]) {
    const { run, calls } = fakeRun({ history: [['c1', '1.0.0']], tagsStdout });
    await assert.rejects(createReleases({ run, ...quiet }), /could not list tags/, tagsStdout);
    assert.equal(creates(calls).length, 0, tagsStdout);
  }
  // Well-formed lines, peeled annotated tags and a trailing
  // blank line included, still parse.
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0']],
    tagsStdout:
      `${sha}\trefs/tags/v0.9.0\n${sha}\trefs/tags/v0.9.0^{}\n` +
      `${'c'.repeat(64)}\trefs/tags/v0.8.0\n\n`,
  });
  await createReleases({ run, ...quiet });
  assert.equal(creates(calls).length, 1);
});

test('existing releases are listed once, however long the history', async () => {
  const history = Array.from({ length: 60 }, (_, i) => [`c${i}`, `1.${i}.0`]);
  const releases = Object.fromEntries(history.map(([, v]) => [`v${v}`, 'exists']));
  const { run, calls } = fakeRun({ history, releases });
  await createReleases({ run, ...quiet });
  const ghCalls = calls.filter((c) => c[0] === 'gh');
  // The main-tip check, one paginated listing and the Latest
  // check: no per-version lookup, and no tag listing when
  // nothing is missing.
  assert.equal(ghCalls.length, 3, JSON.stringify(ghCalls));
  assert.ok(ghCalls[1].some((a) => a.includes('/releases?per_page=100')));
  assert.equal(calls.filter((c) => c[1] === 'ls-remote').length, 0);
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
  await createReleases({ run, log: () => {}, warn: (m) => warnings.push(m) });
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
  const result = await defaultRun(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], undefined, {
    timeoutMs: 100,
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /timed out after 100ms/);
});

test('an empty Latest lookup and a failed Latest repair both fail the run', async () => {
  // A successful lookup naming no tag is output this scan
  // cannot reason about, never a label to wave through — and
  // no repair is attempted on the strength of it.
  for (const latestStdout of ['', '\n', '  \n']) {
    const { run, calls } = fakeRun({
      history: [['c1', '1.0.0']],
      releases: { 'v1.0.0': 'exists' },
      latestStdout,
    });
    await assert.rejects(
      createReleases({ run, ...quiet }),
      /could not check the latest release: unexpected gh output/,
      JSON.stringify(latestStdout)
    );
    assert.ok(!calls.some((c) => c[1] === 'edit'), JSON.stringify(calls));
  }

  // The repair itself failing surfaces instead of leaving the
  // wrong label in place behind a green run.
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
    releases: { 'v1.0.0': 'exists', 'v1.1.0': 'exists' },
    latestTag: 'v1.0.0',
    editError: 'HTTP 422: Validation Failed',
  });
  await assert.rejects(
    createReleases({ run, ...quiet }),
    /could not mark v1\.1\.0 as latest: HTTP 422/
  );
  assert.ok(
    calls.some((c) => c.join(' ') === 'gh release edit v1.1.0 --latest'),
    JSON.stringify(calls)
  );
});

test('a UTF-8 BOM in package.json does not hide its version', async () => {
  const { run, calls } = fakeRun({ history: [['c1', '1.0.0'], ['c2', '1.1.0']] });
  const bomRun = async (command, args) => {
    const result = await run(command, args);
    if (command === 'git' && args[0] === 'show' && result.code === 0) {
      return { ...result, stdout: '\uFEFF' + result.stdout };
    }
    return result;
  };
  const warnings = [];
  await createReleases({ run: bomRun, log: () => {}, warn: (m) => warnings.push(m) });
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    creates(calls).map((c) => c[3]),
    ['v1.0.0', 'v1.1.0']
  );

  // Only the one leading BOM is dropped: a second one leaves
  // the version unreadable, which at HEAD fails the run.
  const double = fakeRun({ history: [['c1', '1.0.0']] });
  const doubleRun = async (command, args) => {
    const result = await double.run(command, args);
    if (command === 'git' && args[0] === 'show' && result.code === 0) {
      return { ...result, stdout: '\uFEFF\uFEFF' + result.stdout };
    }
    return result;
  };
  await assert.rejects(createReleases({ run: doubleRun, ...quiet }), /at HEAD/);
  assert.equal(creates(double.calls).length, 0);
});

test('a stale run creates missing releases but never touches Latest', async () => {
  // HEAD is behind main's tip: this run's highest stable
  // version is older than whatever main has since released, so
  // marking it Latest would demote the newer release. Creation
  // continues with --latest=false and the label is not even
  // read back, let alone repaired.
  const warnings = [];
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
    mainSha: 'b'.repeat(40),
    latestTag: 'v9.9.9',
  });
  await createReleases({ run, log: () => {}, warn: (m) => warnings.push(m) });
  assert.equal(creates(calls).length, 2);
  for (const create of creates(calls)) {
    assert.ok(create.includes('--latest=false'), create.join(' '));
    assert.ok(!create.includes('--latest'), create.join(' '));
  }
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
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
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
    { headStdout: 'not-a-sha\n' },
    { headStdout: '' },
    { mainError: 'HTTP 500: Server Error' },
    { mainStdout: 'not-a-sha\n' },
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

test('subprocess environment overrides: GH_REPO for gh, no token for git', async () => {
  const token = 'secret-token-value';
  const { run, calls, envs } = fakeRun({ history: [['c1', '1.0.0']] });
  await createReleases({
    run,
    env: { GH_TOKEN: token, GITHUB_REPOSITORY: 'owner/repo' },
    ...quiet,
  });
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  calls.forEach((call, i) => {
    const env = envs[i];
    assert.ok(env, call.join(' '));
    // The token and its encoded form never appear in argv.
    assert.ok(!call.some((a) => a.includes(token) || a.includes(basic)), call.join(' '));
    if (call[0] === 'gh') {
      assert.equal(env.GH_REPO, 'owner/repo', call.join(' '));
    } else {
      assert.equal(env.GH_TOKEN, undefined, call.join(' '));
      assert.equal(env.GITHUB_TOKEN, undefined, call.join(' '));
      if (call[1] === 'ls-remote') {
        // The remote read authenticates through the environment.
        assert.equal(env.GIT_CONFIG_COUNT, '1');
        assert.equal(env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
        assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${basic}`);
      } else {
        // Local git reads get no credential material at all.
        assert.equal(env.GIT_CONFIG_COUNT, undefined, call.join(' '));
      }
    }
  });

  // Without a token or repository, nothing is invented.
  const bare = fakeRun({ history: [['c1', '1.0.0']] });
  await createReleases({ run: bare.run, env: {}, ...quiet });
  bare.calls.forEach((call, i) => {
    assert.equal(bare.envs[i].GH_REPO, undefined, call.join(' '));
    assert.equal(bare.envs[i].GIT_CONFIG_COUNT, undefined, call.join(' '));
  });

  // GITHUB_TOKEN is the fallback token and the extraheader
  // follows the server URL. Ambient GIT_CONFIG_*/GH_HOST values
  // in the given environment are not inherited: the extraheader
  // is the sole config entry, and gh sees no GH_HOST that could
  // redirect it (and its token) to another host.
  const ghe = fakeRun({ history: [['c1', '1.0.0']] });
  await createReleases({
    run: ghe.run,
    env: {
      GITHUB_TOKEN: 'fallback-token',
      GITHUB_SERVER_URL: 'https://ghe.example.com/',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GH_HOST: 'evil.example.com',
      GH_CONFIG_DIR: '/tmp/evil',
    },
    ...quiet,
  });
  const lsRemoteAt = ghe.calls.findIndex((c) => c[1] === 'ls-remote');
  assert.equal(ghe.envs[lsRemoteAt].GIT_CONFIG_COUNT, '1');
  assert.equal(
    ghe.envs[lsRemoteAt].GIT_CONFIG_KEY_0,
    'http.https://ghe.example.com/.extraheader'
  );
  assert.equal(
    ghe.envs[lsRemoteAt].GIT_CONFIG_VALUE_0,
    `AUTHORIZATION: basic ${Buffer.from('x-access-token:fallback-token').toString('base64')}`
  );
  assert.equal(ghe.envs[lsRemoteAt].GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(ghe.envs[lsRemoteAt].GIT_CONFIG_GLOBAL, os.devNull);
  ghe.calls.forEach((call, i) => {
    if (call[0] === 'gh') {
      assert.equal(ghe.envs[i].GH_HOST, undefined, call.join(' '));
      assert.equal(ghe.envs[i].GH_CONFIG_DIR, undefined, call.join(' '));
      assert.equal(ghe.envs[i].GITHUB_TOKEN, 'fallback-token', call.join(' '));
    }
  });
});

test('the default runner starts from an allowlisted environment', async () => {
  process.env.CREATE_RELEASES_TEST_GONE = 'present';
  try {
    const result = await defaultRun(
      process.execPath,
      [
        '-e',
        'console.log(' +
          'process.env.CREATE_RELEASES_TEST_SET + "|" +' +
          'process.env.CREATE_RELEASES_TEST_GONE + "|" +' +
          'Boolean(process.env.PATH))',
      ],
      { CREATE_RELEASES_TEST_SET: 'set' },
      { timeoutMs: 10000 }
    );
    assert.equal(result.code, 0, result.stderr);
    // The override lands, PATH is inherited from the allowlist,
    // and an arbitrary ambient variable is not inherited at all
    // (no removal entry needed to keep it out).
    assert.equal(result.stdout.trim(), 'set|undefined|true');
  } finally {
    delete process.env.CREATE_RELEASES_TEST_GONE;
  }
});

test('the CLI entry creates releases through real git and a fake gh', (t) => {
  // The fake gh is a shell script on PATH; Windows cannot exec
  // it the way the script's execFile would need.
  if (process.platform === 'win32') {
    t.skip('fake gh shell script is not executable on Windows');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'create-releases-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (args) => {
    const result = spawnSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: childEnv({
        HOME: dir,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: os.devNull,
      }),
      timeout: 10_000,
    });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git(['init', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"version":"1.0.0"}\n');
  git(['add', 'package.json']);
  git([
    '-c', 'user.name=Test',
    '-c', 'user.email=test@example.com',
    'commit', '-m', 'v1.0.0',
  ]);
  // The repository is its own origin: ls-remote reads its tags.
  git(['remote', 'add', 'origin', dir]);

  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const callsFile = path.join(dir, 'gh-calls.txt');
  fs.writeFileSync(
    path.join(bin, 'gh'),
    [
      '#!/bin/sh',
      `echo "GH_REPO=$GH_REPO $*" >> "${callsFile}"`,
      'case "$*" in',
      '  *"/git/ref/heads/main"*) git rev-parse HEAD ;;',
      '  *"/releases/latest"*) echo v1.0.0 ;;',
      '  *"/releases?"*) ;;',
      '  "release create"*) ;;',
      '  *) echo "unexpected gh call: $*" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );

  const script = path.join(__dirname, '..', 'scripts', 'create-releases.js');
  const result = spawnSync(process.execPath, [script], {
    cwd: dir,
    encoding: 'utf8',
    env: childEnv({
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GH_TOKEN: 'cli-test-token',
      GITHUB_REPOSITORY: 'owner/repo',
    }),
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /created release v1\.0\.0/);
  const ghCalls = fs.readFileSync(callsFile, 'utf8');
  assert.match(ghCalls, /GH_REPO=owner\/repo api repos\/:owner\/:repo\/git\/ref\/heads\/main/);
  assert.match(ghCalls, /GH_REPO=owner\/repo release create v1\.0\.0 .*--latest( |$)/m);

  // Outside a repository the CLI fails with one readable line,
  // not a stack trace.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'create-releases-empty-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const failed = spawnSync(process.execPath, [script], {
    cwd: empty,
    encoding: 'utf8',
    env: childEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` }),
    timeout: 30_000,
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /could not check whether the repository is shallow/);
  assert.doesNotMatch(failed.stderr, /at Object|node:internal/);
});

test('Latest is re-verified immediately before it is set, at creation and at repair', async () => {
  // The first main-tip check passes; every later one reports
  // main advanced past HEAD, as if a newer commit landed while
  // the scan ran.
  const goStaleAfterFirstCheck = (fake) => {
    let refChecks = 0;
    return async (command, args, env) => {
      if (command === 'gh' && args.some((a) => a.includes('/git/ref/'))) {
        refChecks++;
        if (refChecks > 1) return { code: 0, stdout: `${'b'.repeat(40)}\n`, stderr: '' };
      }
      return fake.run(command, args, env);
    };
  };

  // Creation: the highest stable release is still created,
  // but without Latest, and the repair read-back is skipped.
  const creating = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
    releases: { 'v1.0.0': 'exists' },
  });
  const createWarnings = [];
  await createReleases({
    run: goStaleAfterFirstCheck(creating),
    log: () => {},
    warn: (m) => createWarnings.push(m),
  });
  const [create] = creates(creating.calls);
  assert.ok(create.includes('--latest=false'), create.join(' '));
  assert.ok(!create.includes('--latest'), create.join(' '));
  assert.ok(
    !creating.calls.some((c) => c.some((a) => a.includes('/releases/latest'))),
    JSON.stringify(creating.calls)
  );
  assert.ok(!creating.calls.some((c) => c[1] === 'edit'), JSON.stringify(creating.calls));
  assert.equal(createWarnings.length, 1);
  assert.match(createWarnings[0], /is not the tip of main/);

  // Repair: the label is read back, found wrong, and then
  // left alone because the re-verification finds the run stale.
  const repairing = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
    releases: { 'v1.0.0': 'exists', 'v1.1.0': 'exists' },
    latestTag: 'v1.0.0',
  });
  const repairWarnings = [];
  await createReleases({
    run: goStaleAfterFirstCheck(repairing),
    log: () => {},
    warn: (m) => repairWarnings.push(m),
  });
  assert.ok(!repairing.calls.some((c) => c[1] === 'edit'), JSON.stringify(repairing.calls));
  assert.equal(repairWarnings.length, 1);
  assert.match(repairWarnings[0], /is not the tip of main/);

  // A re-verification that cannot be read stops the run
  // before Latest is touched, at creation and at repair alike.
  const failAfterFirstCheck = (fake) => {
    let refChecks = 0;
    return async (command, args, env) => {
      if (command === 'gh' && args.some((a) => a.includes('/git/ref/'))) {
        refChecks++;
        if (refChecks > 1) return { code: 1, stdout: '', stderr: 'HTTP 500: Server Error' };
      }
      return fake.run(command, args, env);
    };
  };
  const createFails = fakeRun({ history: [['c1', '1.0.0']] });
  await assert.rejects(
    createReleases({ run: failAfterFirstCheck(createFails), ...quiet }),
    /could not check the tip of main/
  );
  assert.equal(creates(createFails.calls).length, 0);
  const repairFails = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
    releases: { 'v1.0.0': 'exists', 'v1.1.0': 'exists' },
    latestTag: 'v1.0.0',
  });
  await assert.rejects(
    createReleases({ run: failAfterFirstCheck(repairFails), ...quiet }),
    /could not check the tip of main/
  );
  assert.ok(!repairFails.calls.some((c) => c[1] === 'edit'), JSON.stringify(repairFails.calls));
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

  // A failed or unparseable shallow check fails closed too: a
  // history whose completeness is unknown is not scanned.
  for (const options of [
    { shallowError: 'fatal: not a git repository' },
    { shallowStdout: 'maybe\n' },
    { shallowStdout: '' },
  ]) {
    const fake = fakeRun({ history: [['c1', '1.0.0']], ...options });
    await assert.rejects(
      createReleases({ run: fake.run, ...quiet }),
      /could not check whether the repository is shallow/,
      JSON.stringify(options)
    );
    assert.equal(creates(fake.calls).length, 0, JSON.stringify(options));
  }
});

test('the default runner names a maxBuffer overflow as such, not as a timeout', async () => {
  const result = await defaultRun(
    process.execPath,
    ['-e', 'process.stdout.write("x".repeat(4096))'],
    undefined,
    { maxBuffer: 1024 }
  );
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /output exceeded the 1024-byte limit/);
  assert.doesNotMatch(result.stderr, /timed out/);
});
