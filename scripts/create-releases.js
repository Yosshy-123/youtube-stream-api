'use strict';
// Create a GitHub Release for every version main has carried
// that does not have one yet, oldest first. Run by the release
// job in .github/workflows/ci.yml after the test matrix and the
// coverage gate pass on a push to main (or a manual dispatch on
// main, which is the recovery path after fixing a wedge below).
//
// Scanning the whole first-parent history of package.json — not
// just the pushed commit — is what makes the automation
// self-healing: a run superseded while queued, a push whose
// commit message skipped CI, or a failed run leaves missing
// releases that the next run creates, intermediate versions
// included. The first commit that carried a version is its
// release target; a version that reappears later does not move
// the target.
//
// Fail-closed wedges, by design: a draft release, or a tag that
// exists without a release, stops the scan at that version
// instead of guessing — publish or delete the draft, or delete
// the stray tag, then re-run. A historical commit whose
// package.json is missing, malformed, or carries no valid semver
// version is skipped with a warning instead: it names no release
// anyone could create, and must not block every later version.
// The version at HEAD is held to the stricter rule — invalid
// there fails the run, because that is the version this push was
// supposed to release.
//
// The runner is injectable so the whole decision table is unit
// tested without GitHub: run(command, args) resolves to
// { code, stdout, stderr } and never rejects for a non-zero exit.
const { execFile } = require('child_process');
const { parseSemver, compareSemver } = require('./check-version-bump');

function defaultRun(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        // A spawn failure or maxBuffer overflow leaves stderr
        // empty; the error's own message is the diagnostic.
        stderr: stderr || (err ? err.message : ''),
      });
    });
  });
}

// Every distinct valid version on the first-parent history,
// oldest first, as { version, commit, prerelease }. Invalid
// historical entries are reported through warn() and skipped;
// an invalid version at HEAD throws.
async function collectVersions(run, warn) {
  const log = await run('git', [
    'log',
    '--first-parent',
    '--reverse',
    '--format=%H',
    '--',
    'package.json',
  ]);
  if (log.code !== 0) throw new Error(`git log failed: ${log.stderr.trim()}`);
  const commits = log.stdout.split('\n').filter(Boolean);
  // The version at HEAD is validated unconditionally: when HEAD
  // did not itself touch package.json it never appears in the
  // history walk, and an invalid version there must fail the
  // run instead of being skipped as a historical entry while
  // its release silently never happens.
  const headShow = await run('git', ['show', 'HEAD:package.json']);
  let headVersion = null;
  if (headShow.code === 0) {
    try {
      headVersion = JSON.parse(headShow.stdout).version;
    } catch {
      headVersion = null;
    }
  }
  if (!parseSemver(headVersion)) {
    throw new Error(`package.json version at HEAD is not valid semver: ${headVersion}`);
  }
  const versions = [];
  const seen = new Set();
  for (const commit of commits) {
    const show = await run('git', ['show', `${commit}:package.json`]);
    let version = null;
    if (show.code === 0) {
      try {
        version = JSON.parse(show.stdout).version;
      } catch {
        version = null;
      }
    }
    const parsed = parseSemver(version);
    if (!parsed) {
      warn(`skipping ${commit}: no valid semver version in package.json`);
      continue;
    }
    if (seen.has(version)) continue;
    seen.add(version);
    versions.push({ version, commit, prerelease: parsed.prerelease !== null, parsed });
  }
  return versions;
}

async function createReleases({ run = defaultRun, log = console.log, warn = console.error } = {}) {
  const versions = await collectVersions(run, warn);
  if (versions.length === 0) throw new Error('no version found in package.json history');
  // The highest stable version is the only one allowed to
  // become the "Latest" release; a backfilled older release —
  // or a prerelease above every stable version — must not take
  // that label from it.
  const stable = versions.filter((v) => !v.prerelease);
  const highestStable = stable.reduce(
    (a, b) => (a === null || compareSemver(b.parsed, a.parsed) > 0 ? b : a),
    null
  );
  let previous = null;
  for (const entry of versions) {
    const { version, commit, prerelease } = entry;
    const tag = `v${version}`;
    const view = await run('gh', ['release', 'view', tag, '--json', 'isDraft', '--jq', '.isDraft']);
    if (view.code === 0) {
      const isDraft = view.stdout.trim();
      if (isDraft !== 'true' && isDraft !== 'false') {
        throw new Error(`could not check release ${tag}: unexpected gh output`);
      }
      if (isDraft === 'true') {
        throw new Error(`release ${tag} exists as a draft; publish or delete it manually`);
      }
      log(`release ${tag} already exists`);
      previous = entry;
      continue;
    }
    // Only a definite "not found" means the release is missing.
    // Any other failure (auth, network, rate limit) stops the
    // run instead of being misread as absence.
    if (!/not found/i.test(view.stderr)) {
      throw new Error(`could not check release ${tag}: ${view.stderr.trim()}`);
    }
    const lsRemote = await run('git', [
      'ls-remote',
      '--exit-code',
      '--tags',
      'origin',
      `refs/tags/${tag}`,
    ]);
    if (lsRemote.code === 0) {
      throw new Error(`tag ${tag} already exists without a release; refusing to reuse it`);
    }
    if (lsRemote.code !== 2) {
      throw new Error(`could not check whether tag ${tag} exists: ${lsRemote.stderr.trim()}`);
    }
    const args = [
      'release',
      'create',
      tag,
      '--target',
      commit,
      '--title',
      tag,
      '--generate-notes',
      highestStable && version === highestStable.version ? '--latest' : '--latest=false',
    ];
    // Generated notes cover the range since the previous
    // version's tag; naming it keeps a backfilled release's
    // notes from swallowing later versions' changes. Only a
    // strictly lower previous version names a sane range.
    if (previous && compareSemver(previous.parsed, entry.parsed) < 0) {
      args.push('--notes-start-tag', `v${previous.version}`);
    }
    if (prerelease) args.push('--prerelease');
    const created = await run('gh', args);
    if (created.code !== 0) {
      throw new Error(`could not create release ${tag}: ${created.stderr.trim()}`);
    }
    log(`created release ${tag}`);
    previous = entry;
  }
  // The Latest label is only set at creation time above; a
  // highest-stable release that already existed without it
  // (created by hand, or superseded by a backfill) keeps the
  // wrong label forever unless it is repaired here.
  if (highestStable) {
    const latest = await run('gh', [
      'api',
      'repos/:owner/:repo/releases/latest',
      '--jq',
      '.tag_name',
    ]);
    if (latest.code === 0 && latest.stdout.trim() !== `v${highestStable.version}`) {
      const edit = await run('gh', [
        'release',
        'edit',
        `v${highestStable.version}`,
        '--latest',
      ]);
      if (edit.code !== 0) {
        throw new Error(
          `could not mark v${highestStable.version} as latest: ${edit.stderr.trim()}`
        );
      }
      log(`marked v${highestStable.version} as latest`);
    } else if (latest.code !== 0 && !/404|not found/i.test(latest.stderr)) {
      warn(`could not check the latest release: ${latest.stderr.trim()}`);
    }
  }
}

if (require.main === module) {
  createReleases().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { collectVersions, createReleases };
