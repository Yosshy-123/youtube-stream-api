'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { collectVersions, createReleases } = require('../scripts/create-releases');

// A scripted runner: history is a list of [commit, version|null]
// (null = package.json missing or malformed there), releases maps
// tag -> 'exists' | 'draft', tags lists tags present without a
// release. Every gh/git invocation is recorded.
function fakeRun({ history, releases = {}, tags = [], viewError = null, createFails = false, latestTag = null }) {
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (command === 'git' && args[0] === 'log') {
      return { code: 0, stdout: history.map(([c]) => c).join('\n') + '\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      return { code: 0, stdout: history[history.length - 1][0] + '\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'show') {
      const commit = args[1].split(':')[0];
      const entry =
        commit === 'HEAD' ? history[history.length - 1] : history.find(([c]) => c === commit);
      if (!entry || entry[1] === null) return { code: 128, stdout: '', stderr: 'fatal' };
      return { code: 0, stdout: JSON.stringify({ version: entry[1] }), stderr: '' };
    }
    if (command === 'git' && args[0] === 'ls-remote') {
      const tag = args[args.length - 1].replace('refs/tags/', '');
      return { code: tags.includes(tag) ? 0 : 2, stdout: '', stderr: '' };
    }
    if (command === 'gh' && args[1] === 'view') {
      if (viewError) return { code: 1, stdout: '', stderr: viewError };
      const state = releases[args[2]];
      if (!state) return { code: 1, stdout: '', stderr: 'release not found' };
      return { code: 0, stdout: state === 'draft' ? 'true\n' : 'false\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api') {
      return latestTag
        ? { code: 0, stdout: latestTag + '\n', stderr: '' }
        : { code: 1, stdout: '', stderr: 'HTTP 404: Not Found' };
    }
    if (command === 'gh' && args[1] === 'edit') {
      return { code: 0, stdout: '', stderr: '' };
    }
    if (command === 'gh' && args[1] === 'create') {
      return createFails
        ? { code: 1, stdout: '', stderr: 'HTTP 422' }
        : { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
  };
  return { run, calls };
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
    '--target', 'c3', '--title', 'v1.2.0', '--generate-notes', '--latest',
    '--notes-start-tag', 'v1.1.0',
  ]]);
});

test('a backfilled older release is not marked latest and notes start at the previous tag', async () => {
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0'], ['c2', '1.1.0']],
    releases: { 'v1.1.0': 'exists' },
  });
  await createReleases({ run, ...quiet });
  const [create] = creates(calls);
  assert.ok(create.includes('--latest=false'), create.join(' '));
  assert.ok(!create.includes('--notes-start-tag'), create.join(' '));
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

test('a release check failure other than not-found stops the run', async () => {
  const { run, calls } = fakeRun({
    history: [['c1', '1.0.0']],
    viewError: 'HTTP 401: Bad credentials',
  });
  await assert.rejects(createReleases({ run, ...quiet }), /could not check release/);
  assert.equal(creates(calls).length, 0);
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
