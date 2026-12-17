'use strict';
// Create a GitHub Release for every version main has carried
// that does not have one yet, oldest first. Run by the release
// job in .github/workflows/ci.yml (push, manual dispatch, or
// weekly schedule on main, after the test matrix and coverage
// gate); operation and recovery are in docs/development.md.
//
// Invariants: the scan covers the whole first-parent history of
// package.json, so a superseded, skipped, or failed run leaves
// missing releases — intermediate versions included — that the
// next run creates. The first commit that carried a version is
// its release target; a later reappearance does not move it.
// Only the highest stable version may carry the "Latest" label.
// A historical commit with no usable version (package.json
// missing or malformed, an invalid version — build metadata
// counts as invalid — or git show failing for any reason) is
// skipped with a warning: it names no release anyone could
// create and must not block later versions. HEAD is stricter:
// no usable version there fails the run.
//
// Only a run whose HEAD is still the tip of main may set the
// "Latest" label: an old schedule or re-run checks out an older
// commit, its scan sees an older highest stable version, and
// marking that Latest would demote the newer release. A stale
// run still creates its missing releases, with --latest=false,
// and leaves the label alone. Freshness is verified before
// anything is created and re-verified immediately before the
// label is set, at creation and at repair alike: main can
// advance while the scan runs, and a run that has gone stale
// by then creates with --latest=false or skips the repair
// instead of touching the label. Failing to verify HEAD
// against main's tip stops the run before the label is
// touched (before anything is created, for the first check),
// like the state wedges below.
//
// State wedges stop the scan at that version instead of
// guessing: a draft release naming its tag, an existing release
// whose prerelease flag disagrees with the version, a tag that
// exists without a release, a malformed entry in either
// listing (or a duplicated release tag), or — when a highest
// stable version exists — failing to read back the "Latest"
// label, or reading back no tag (404 included: that
// release is known to exist by then, so it is an anomaly, not
// an absence). Fix the state manually, then re-run; the
// schedule retries a wedge nobody notices. Operational failures
// (a git/gh call failing, a create failing) stop the run too.
//
// Subprocess environments are explicit. gh gets GH_REPO from
// GITHUB_REPOSITORY when that is set, so it never has to infer
// the repository from the git remote. Git never receives
// GH_TOKEN or GITHUB_TOKEN; the one remote git read (ls-remote)
// authenticates through a GIT_CONFIG_* extraheader built from
// the token instead, so it does not depend on the repository
// being public and the token never appears in argv.
//
// The runner is injectable so the decision table is unit tested
// without GitHub: run(command, args, envOverrides) resolves to
// { code, stdout, stderr } and never rejects for a non-zero
// exit. An override value of undefined removes the variable.
const { execFile } = require('child_process');
// Semver parsing/precedence and log sanitizing are the shared
// implementations from the version-bump checker, so a version
// means the same here as at the pull-request gate.
const { parseSemver, compareSemver, sanitizeForLog } = require('./check-version-bump');

// Subprocesses are local git reads, one remote git read
// (ls-remote), or gh calls — the paginated release listing is
// several API requests inside one subprocess. The minute bounds
// each subprocess as a whole, so a hung call fails the run
// instead of eating the job's whole timeout in silence.
const SUBPROCESS_TIMEOUT_MS = 60 * 1000;

function defaultRun(command, args, timeoutMs = SUBPROCESS_TIMEOUT_MS, envOverrides) {
  let env;
  if (envOverrides) {
    env = { ...process.env };
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, env },
      (err, stdout, stderr) => {
        const timedOut = Boolean(err && err.killed && err.signal);
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout || '',
          // A spawn failure, timeout, or maxBuffer overflow can
          // leave stderr empty; the error's own message is the
          // diagnostic.
          stderr:
            stderr ||
            (err
              ? timedOut
                ? `${command} timed out after ${timeoutMs}ms`
                : err.message
              : ''),
        });
      }
    );
  });
}

// Environment overrides for a gh subprocess (see the header).
function ghEnv(env) {
  const overrides = {};
  if (env.GITHUB_REPOSITORY) overrides.GH_REPO = env.GITHUB_REPOSITORY;
  return overrides;
}

// Environment overrides for a git subprocess: the token
// variables are always removed, and a remote read additionally
// gets the extraheader entry, appended to any GIT_CONFIG_*
// entries the environment already carries.
function gitEnv(env, authenticate = false) {
  const overrides = { GH_TOKEN: undefined, GITHUB_TOKEN: undefined };
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!authenticate || !token) return overrides;
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT, 10);
  const index = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  const server = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  overrides.GIT_CONFIG_COUNT = String(index + 1);
  overrides[`GIT_CONFIG_KEY_${index}`] = `http.${server}/.extraheader`;
  overrides[`GIT_CONFIG_VALUE_${index}`] =
    `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  return overrides;
}

// Every existing release from one paginated listing (several
// API requests, one subprocess), as a tag -> { isDraft,
// isPrerelease } map, instead of one lookup per version: the
// subprocess count stays constant however long the history
// grows. A failed call, a malformed entry, or a duplicated tag
// stops the run rather than being read as absence. A release
// the listing somehow omitted is not silently accepted either:
// its tag is checked before any create (see fetchExistingTags),
// so the scan wedges there as tag-without-release; only if the
// tag listing missed it too does the create call fail and stop
// the scan. Drafts are included: the release job's token can
// see them, and a draft naming a version's tag must wedge the
// scan, not be duplicated past.
async function fetchExistingReleases(run, env) {
  const list = await run(
    'gh',
    [
      'api',
      '--paginate',
      'repos/:owner/:repo/releases?per_page=100',
      '--jq',
      '.[] | {tagName: .tag_name, isDraft: .draft, isPrerelease: .prerelease}',
    ],
    ghEnv(env)
  );
  if (list.code !== 0) {
    throw new Error(`could not list releases: ${list.stderr.trim()}`);
  }
  const releases = new Map();
  for (const line of list.stdout.split('\n')) {
    if (line.trim() === '') continue;
    let entry = null;
    try {
      entry = JSON.parse(line);
    } catch {
      entry = null;
    }
    // A draft that names no tag yet reserves no version's tag:
    // it is not this scan's wedge and is skipped — but only in
    // exactly that shape (a draft, with a boolean prerelease
    // flag). A published release with no tag, or an entry whose
    // other fields are malformed, is not a state this scan can
    // reason about and stops the run like every other malformed
    // entry. An empty-string tagName is not the untagged-draft
    // shape either: the API spells that null, so an empty string
    // is an unknown shape and stops the run instead of being
    // waved through as untagged.
    if (
      entry &&
      entry.tagName === null &&
      entry.isDraft === true &&
      typeof entry.isPrerelease === 'boolean'
    ) {
      continue;
    }
    if (
      !entry ||
      typeof entry.tagName !== 'string' ||
      entry.tagName === '' ||
      typeof entry.isDraft !== 'boolean' ||
      typeof entry.isPrerelease !== 'boolean'
    ) {
      throw new Error('could not list releases: unexpected gh output');
    }
    if (releases.has(entry.tagName)) {
      throw new Error(`could not list releases: duplicate release for tag ${entry.tagName}`);
    }
    releases.set(entry.tagName, {
      isDraft: entry.isDraft,
      isPrerelease: entry.isPrerelease,
    });
  }
  return releases;
}

// Every tag on the remote in one listing, fetched lazily on the
// first missing release (a run that creates nothing never pays
// for it, and a listing failure there cannot fail a run that
// needed no tag check). Peeled annotated-tag lines ("^{}")
// name the same tag and collapse into it.
async function fetchExistingTags(run, env) {
  const lsRemote = await run('git', ['ls-remote', '--tags', 'origin'], gitEnv(env, true));
  if (lsRemote.code !== 0) {
    throw new Error(`could not list tags: ${lsRemote.stderr.trim()}`);
  }
  const tags = new Set();
  for (const rawLine of lsRemote.stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') continue;
    // Every non-empty line must be a tag ref in ls-remote's
    // shape. Anything else is output this scan cannot reason
    // about: reading it as "no such tag" could let a create
    // reuse a tag that exists, so it stops the run instead.
    const match = /^[0-9a-f]{40,64}\trefs\/tags\/(.+)$/.exec(line);
    const tag = match ? match[1].replace(/\^\{\}$/, '') : '';
    if (!match || tag === '') {
      throw new Error('could not list tags: unexpected git output');
    }
    tags.add(tag);
  }
  return tags;
}

function versionFromPackageJson(text) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')).version;
  } catch {
    return null;
  }
}

// Every distinct valid version on the first-parent history, in
// first-appearance order, as { version, commit, prerelease,
// parsed },
// where parsed is the parseSemver result the ordering and
// notes-range checks compare with. Unusable historical entries
// are warned about and skipped; HEAD throws (see the header).
async function collectVersions(run, warn, env = {}) {
  const log = await run(
    'git',
    ['log', '--first-parent', '--reverse', '--format=%H', '--', 'package.json'],
    gitEnv(env)
  );
  if (log.code !== 0) throw new Error(`git log failed: ${log.stderr.trim()}`);
  const commits = log.stdout.split('\n').filter(Boolean);
  // HEAD is validated unconditionally: when it did not itself
  // touch package.json it never appears in the history walk.
  // Any git show failure here lands in the same throw, reported
  // as an invalid version (null), not distinguished by cause.
  const headShow = await run('git', ['show', 'HEAD:package.json'], gitEnv(env));
  const headVersion =
    headShow.code === 0 ? versionFromPackageJson(headShow.stdout) : null;
  if (!parseSemver(headVersion)) {
    throw new Error(`package.json version at HEAD is not valid semver: ${headVersion}`);
  }
  const versions = [];
  const seen = new Set();
  for (const commit of commits) {
    const show = await run('git', ['show', `${commit}:package.json`], gitEnv(env));
    const version = show.code === 0 ? versionFromPackageJson(show.stdout) : null;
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

// Whether HEAD is still the tip of main, and so this run may
// set the "Latest" label (see the header). A mismatch is a
// stale run, warned about and allowed to create; a failed or
// malformed lookup throws, because a run that cannot verify
// freshness must not guess at the label either way.
async function verifyHeadIsMainTip(run, env, warn) {
  const head = await run('git', ['rev-parse', 'HEAD'], gitEnv(env));
  const headSha = head.stdout.trim().toLowerCase();
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(headSha)) {
    throw new Error(
      `could not check HEAD against the tip of main: ${
        head.code !== 0 ? head.stderr.trim() : 'unexpected git output'
      }`
    );
  }
  const main = await run(
    'gh',
    ['api', 'repos/:owner/:repo/git/ref/heads/main', '--jq', '.object.sha'],
    ghEnv(env)
  );
  const mainSha = main.stdout.trim().toLowerCase();
  if (main.code !== 0 || !/^[0-9a-f]{40,64}$/.test(mainSha)) {
    throw new Error(
      `could not check the tip of main: ${
        main.code !== 0 ? main.stderr.trim() : 'unexpected gh output'
      }`
    );
  }
  if (headSha === mainSha) return true;
  warn(
    `HEAD ${headSha} is not the tip of main (${mainSha}); ` +
      'creating missing releases without touching Latest'
  );
  return false;
}

async function createReleases({
  run = (command, args, envOverrides) =>
    defaultRun(command, args, SUBPROCESS_TIMEOUT_MS, envOverrides),
  env = process.env,
  // The defaults sanitize: commit hashes, tags and gh stderr in
  // these messages are unverified strings headed for the
  // workflow log (see sanitizeForLog).
  log = (message) => console.log(sanitizeForLog(message)),
  warn = (message) => console.error(sanitizeForLog(message)),
} = {}) {
  const versions = await collectVersions(run, warn, env);
  if (versions.length === 0) throw new Error('no version found in package.json history');
  // The "Latest" owner (see the header); computed once here so
  // creation and the repair below agree on it.
  const stable = versions.filter((v) => !v.prerelease);
  const highestStable = stable.reduce(
    (a, b) => (a === null || compareSemver(b.parsed, a.parsed) > 0 ? b : a),
    null
  );
  // Verified before anything is created, and only when a
  // stable version exists whose label is at stake. A later
  // re-verification that finds the run stale clears this, so
  // the repair below is skipped as it is for a stale start.
  let latestAllowed = highestStable
    ? await verifyHeadIsMainTip(run, env, warn)
    : false;
  const existingReleases = await fetchExistingReleases(run, env);
  let existingTags = null; // fetched lazily, once (see fetchExistingTags)
  let previous = null;
  for (const entry of versions) {
    const { version, commit, prerelease } = entry;
    const tag = `v${version}`;
    const existing = existingReleases.get(tag);
    if (existing) {
      if (existing.isDraft) {
        throw new Error(`release ${tag} exists as a draft; publish or delete it manually`);
      }
      // A wrong prerelease flag is not the release this version
      // names (it also corrupts who can be Latest): wedge
      // instead of silently accepting it.
      // targetCommitish is deliberately not verified: what gh
      // returns for it (branch name vs commit) depends on how
      // the release was created, so comparing it with the
      // first-carrying commit would wedge on spelling, not
      // substance.
      if (existing.isPrerelease !== prerelease) {
        throw new Error(
          `release ${tag} exists with isPrerelease=${existing.isPrerelease}, ` +
            `expected ${prerelease}; fix or delete it manually`
        );
      }
      log(`release ${tag} already exists`);
      previous = entry;
      continue;
    }
    if (existingTags === null) existingTags = await fetchExistingTags(run, env);
    if (existingTags.has(tag)) {
      throw new Error(`tag ${tag} already exists without a release; refusing to reuse it`);
    }
    const notesArgs = [];
    // Generated notes cover the range since the immediately
    // preceding version in the history scan, and only when that
    // predecessor is strictly lower: naming its tag keeps the
    // notes from swallowing later versions' changes. In every
    // other case — the first version in the history, or a
    // predecessor that is higher than this version (a version
    // that went down, a backfill below its predecessor) —
    // generated notes would fall back to GitHub's own choice of
    // starting point, which can be a later version's tag and a
    // range covering changes this release does not contain.
    // Those releases carry explicit notes instead of a range
    // nobody chose. A lower version earlier than the immediate
    // predecessor does not change this: the range is judged
    // against the predecessor alone.
    if (previous && compareSemver(previous.parsed, entry.parsed) < 0) {
      notesArgs.push('--generate-notes', '--notes-start-tag', `v${previous.version}`);
    } else {
      notesArgs.push('--notes', `Release ${tag}.`);
    }
    // Re-verify immediately before setting Latest (see the
    // header): the scan and any earlier creates took time, and
    // main may have advanced past this HEAD meanwhile.
    let markLatest = false;
    if (latestAllowed && version === highestStable.version) {
      markLatest = await verifyHeadIsMainTip(run, env, warn);
      if (!markLatest) latestAllowed = false;
    }
    const args = [
      'release',
      'create',
      tag,
      '--target',
      commit,
      '--title',
      tag,
      markLatest ? '--latest' : '--latest=false',
      ...notesArgs,
    ];
    if (prerelease) args.push('--prerelease');
    const created = await run('gh', args, ghEnv(env));
    if (created.code !== 0) {
      throw new Error(`could not create release ${tag}: ${created.stderr.trim()}`);
    }
    existingReleases.set(tag, { isDraft: false, isPrerelease: prerelease });
    existingTags.add(tag);
    log(`created release ${tag}`);
    previous = entry;
  }
  // Repair Latest: the label is set at creation time above, so
  // a highest-stable release that already existed without it
  // (created by hand, or superseded by a backfill) keeps the
  // wrong label unless fixed here. A stale run skips the repair
  // entirely, read-back included. The read-back failure rule is
  // in the header.
  if (highestStable && latestAllowed) {
    const latest = await run(
      'gh',
      ['api', 'repos/:owner/:repo/releases/latest', '--jq', '.tag_name'],
      ghEnv(env)
    );
    if (latest.code !== 0) {
      throw new Error(`could not check the latest release: ${latest.stderr.trim()}`);
    }
    const latestTag = latest.stdout.trim();
    if (latestTag === '') {
      throw new Error('could not check the latest release: unexpected gh output');
    }
    if (latestTag !== `v${highestStable.version}`) {
      // Re-verify immediately before setting Latest (see the
      // header): a run gone stale since the first check leaves
      // the label alone instead of demoting a newer release.
      if (!(await verifyHeadIsMainTip(run, env, warn))) return;
      const edit = await run(
        'gh',
        ['release', 'edit', `v${highestStable.version}`, '--latest'],
        ghEnv(env)
      );
      if (edit.code !== 0) {
        throw new Error(
          `could not mark v${highestStable.version} as latest: ${edit.stderr.trim()}`
        );
      }
      log(`marked v${highestStable.version} as latest`);
    }
  }
}

if (require.main === module) {
  createReleases().catch((err) => {
    console.error(sanitizeForLog(err.message));
    process.exit(1);
  });
}

module.exports = { collectVersions, createReleases, defaultRun };
