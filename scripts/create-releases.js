'use strict';
// Create a GitHub Release for every version main has carried
// that lacks one, oldest first. Operation/recovery:
// docs/development.md.
//
// Invariants: the scan covers package.json's whole
// first-parent history; a shallow clone stops the run rather
// than reading truncated history as absent versions. A missed
// run's releases, intermediates included, are created by the
// next. A version's target is the first commit carrying it.
// Only the highest stable version may be "Latest". A historical
// commit with no usable version is skipped with a warning and
// must not block later versions; at HEAD it fails the run.
//
// Only a run whose HEAD is main's tip when verified — after
// the history scan, before anything is created — may set
// Latest: a stale run would otherwise demote the newer
// release. It still creates missing releases with
// --latest=false. Failing to verify HEAD stops the run before
// anything is created.
//
// State wedges stop the scan instead of guessing: draft naming
// the tag, prerelease-flag disagreement, tag without release,
// or failing to read Latest back when repair may apply. Fix
// manually and re-run. Operational failures stop the run too.
//
// Subprocesses get an allowlisted environment plus explicit
// overrides, never the whole ambient one: GIT_*/GH_* variables
// could otherwise redirect git/gh or inject configuration.
// gh's token and GH_REPO are explicit; git never receives a
// token variable — ls-remote authenticates via a sole
// GIT_CONFIG_* extraheader, keeping the token out of argv.
// System/global git config is disabled.
//
// The runner is injectable for unit tests: it resolves to
// { code, stdout, stderr }, never rejecting on non-zero exit.
//
// External-output validation follows what the output decides.
// Output read as absence, presence or identity — the release
// listing (draft/prerelease state), the shallow verdict, the
// two SHAs compared for Latest — is validated strictly: a
// shape this script cannot read stops the run rather than
// reading as absence. Output that only enumerates candidates
// — tag lines, history commit lines, the current Latest tag
// — is read leniently: a malformed line creates no false
// presence, and the step that would act on it (release
// creation, git show, the Latest edit) fails or warns on its
// own. Historical package.json contents are likewise lenient
// (warned and skipped); HEAD's is strict, per above.
const { execFile } = require('node:child_process');
const os = require('node:os');
// Shared helpers from the version-bump checker (see there).
const { parseSemver, compareSemver, sanitizeForLog } = require('./check-version-bump');

// Bounds each subprocess as a whole, so a hung call fails the
// run instead of eating the job timeout. Design choices.
const SUBPROCESS_TIMEOUT_MS = 60_000;
const SUBPROCESS_MAX_BUFFER = 16 * 1_024 * 1_024;
const SHA_RE = /^[0-9a-f]{40}$/;

// Only what a child needs to start; everything else reaches a
// subprocess only as an explicit override. Windows startup keys
// and the locale gh/git messages are read in are included.
// Exported: the test helper's childEnv takes this same list
// instead of keeping a second copy.
const CHILD_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'windir',
  'LANG',
  'LC_ALL',
];

function defaultRun(
  command,
  args,
  envOverrides = {},
  { timeoutMs = SUBPROCESS_TIMEOUT_MS, maxBuffer = SUBPROCESS_MAX_BUFFER } = {}
) {
  const env = {};
  for (const key of CHILD_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(envOverrides)) env[key] = value;
  return new Promise((resolve) => {
    execFile(command, args, { maxBuffer, timeout: timeoutMs, env }, (err, stdout, stderr) => {
      // Overflow is told apart from timeout first: the fixes
      // differ.
      const overflowed = err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      const timedOut = !overflowed && err && err.killed && err.signal;
      // The overflow/timeout verdict is appended, never
      // replaced by whatever the child wrote to stderr: the
      // two failures need different fixes, and the child's own
      // words do not say which one happened.
      const verdict = overflowed
        ? `${command} output exceeded the ${maxBuffer}-byte limit`
        : timedOut
          ? `${command} timed out after ${timeoutMs}ms`
          : '';
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        stderr: verdict
          ? stderr
            ? `${stderr}\n${verdict}`
            : verdict
          : stderr || (err ? err.message : ''),
      });
    });
  });
}

// Nothing else gh-shaped is passed, so ambient GH_HOST /
// GH_CONFIG_DIR cannot redirect it.
function ghEnv(env) {
  const overrides = {};
  if (env.GH_TOKEN) overrides.GH_TOKEN = env.GH_TOKEN;
  if (env.GITHUB_REPOSITORY) overrides.GH_REPO = env.GITHUB_REPOSITORY;
  return overrides;
}

// The extraheader is the sole GIT_CONFIG_* entry; an ambient
// set is never appended to.
function gitEnv(env, authenticate = false) {
  const overrides = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
  };
  const token = env.GH_TOKEN;
  if (!authenticate || !token) return overrides;
  overrides.GIT_CONFIG_COUNT = '1';
  overrides.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
  overrides.GIT_CONFIG_VALUE_0 =
    `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  return overrides;
}

// One paginated listing, not one lookup per version. A failed
// call stops the run, never reads as absence. A release the
// listing omitted is caught by the tag check before create, or
// by the create failing. Drafts are included: one naming a
// version's tag must wedge, not be duplicated past.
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
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new Error(`could not list releases: unexpected entry ${line}`);
    }
    // The jq projection above states these types; anything
    // else is a listing this script cannot read as absence,
    // presence, draft or prerelease, so it stops the run.
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      (entry.tagName !== null && typeof entry.tagName !== 'string') ||
      typeof entry.isDraft !== 'boolean' ||
      typeof entry.isPrerelease !== 'boolean'
    ) {
      throw new Error(`could not list releases: unexpected entry ${line}`);
    }
    // A draft naming no tag cannot wedge a version; a
    // published release naming none is a listing whose
    // identity cannot be read, so it stops like any other
    // unreadable entry rather than passing as absence once
    // and wedging as a duplicate twice.
    if (entry.tagName === null || entry.tagName === '') {
      if (entry.isDraft) continue;
      throw new Error(`could not list releases: unexpected entry ${line}`);
    }
    if (releases.has(entry.tagName)) {
      throw new Error(`duplicate release for tag ${entry.tagName}`);
    }
    releases.set(entry.tagName, {
      isDraft: entry.isDraft,
      isPrerelease: entry.isPrerelease,
    });
  }
  return releases;
}

// Fetched lazily on the first missing release, so a run
// creating nothing cannot fail on it. Peeled annotated-tag
// lines ("^{}") collapse into their tag.
async function fetchExistingTags(run, env) {
  const lsRemote = await run('git', ['ls-remote', '--tags', 'origin'], gitEnv(env, true));
  if (lsRemote.code !== 0) {
    throw new Error(`could not list tags: ${lsRemote.stderr.trim()}`);
  }
  const tags = new Set();
  for (const line of lsRemote.stdout.split('\n')) {
    if (line === '') continue;
    const ref = line.split('\t')[1] || '';
    let tag = ref.startsWith('refs/tags/') ? ref.slice('refs/tags/'.length) : '';
    if (tag.endsWith('^{}')) tag = tag.slice(0, -3);
    if (tag !== '') tags.add(tag);
  }
  return tags;
}

function versionFromPackageJson(text) {
  try {
    return JSON.parse(text).version;
  } catch {
    return null;
  }
}

// Distinct valid versions in first-appearance order.
// Unusable historical entries are warned and skipped; HEAD
// throws (see header).
async function collectVersions(run, warn, env = {}) {
  // Refuse a shallow clone rather than scan partial history.
  const shallow = await run(
    'git',
    ['rev-parse', '--is-shallow-repository'],
    gitEnv(env)
  );
  if (shallow.code !== 0) {
    throw new Error(
      `could not check whether the repository is shallow: ${shallow.stderr.trim()}`
    );
  }
  if (shallow.stdout.trim() !== 'false') {
    throw new Error(
      shallow.stdout.trim() === 'true'
        ? 'repository is a shallow clone; the release scan needs the full history (fetch-depth: 0)'
        : `could not check whether the repository is shallow: unexpected git output`
    );
  }
  const log = await run(
    'git',
    ['log', '--first-parent', '--reverse', '--format=%H', '--', 'package.json'],
    gitEnv(env)
  );
  if (log.code !== 0) throw new Error(`git log failed: ${log.stderr.trim()}`);
  const commits = log.stdout.split('\n').filter(Boolean);
  // HEAD's own package.json decides validity: the last commit
  // touching it is not HEAD if the file was later deleted or
  // renamed. Any git show failure is the same invalid-version
  // throw, cause undistinguished.
  const headCommit = commits[commits.length - 1];
  const headShow = await run('git', ['show', 'HEAD:package.json'], gitEnv(env));
  const headVersion =
    headShow.code === 0 ? versionFromPackageJson(headShow.stdout) : null;
  if (!parseSemver(headVersion)) {
    throw new Error(`package.json version at HEAD is not valid semver: ${headVersion}`);
  }
  const versions = [];
  const seen = new Set();
  // One git show per commit touching package.json: this is the
  // scan's scaling term, each read individually time-bounded.
  // Batching would need stdin plumbing through the injected
  // runner and a second output grammar to judge.
  for (const commit of commits) {
    const show =
      commit === headCommit
        ? headShow
        : await run('git', ['show', `${commit}:package.json`], gitEnv(env));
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

// A run that cannot verify freshness must not guess.
async function readSha(run, command, args, envOverrides, description) {
  const result = await run(command, args, envOverrides);
  const sha = result.stdout.trim();
  if (result.code !== 0 || !SHA_RE.test(sha)) {
    throw new Error(
      `could not check ${description}: ${
        result.code !== 0 ? result.stderr.trim() : `unexpected ${command} output`
      }`
    );
  }
  return sha;
}

// A mismatch is a stale run: warned, allowed to create.
async function verifyHeadIsMainTip(run, env, warn) {
  const headSha = await readSha(
    run,
    'git',
    ['rev-parse', 'HEAD'],
    gitEnv(env),
    'HEAD against the tip of main'
  );
  const mainSha = await readSha(
    run,
    'gh',
    ['api', 'repos/:owner/:repo/git/ref/heads/main', '--jq', '.object.sha'],
    ghEnv(env),
    'the tip of main'
  );
  if (headSha === mainSha) return true;
  warn(
    `HEAD ${headSha} is not the tip of main (${mainSha}); ` +
      'creating missing releases without touching Latest'
  );
  return false;
}

async function createReleases({
  run = defaultRun,
  env = process.env,
  // Defaults sanitize unverified strings for the log.
  log = (message) => console.log(sanitizeForLog(message)),
  warn = (message) => console.error(sanitizeForLog(message)),
} = {}) {
  const versions = await collectVersions(run, warn, env);
  // Computed once so creation and repair agree.
  const stable = versions.filter((v) => !v.prerelease);
  const highestStable = stable.reduce(
    (a, b) => (a === null || compareSemver(b.parsed, a.parsed) > 0 ? b : a),
    null
  );
  // Verified before creating, only if a stable version exists.
  const latestAllowed = highestStable
    ? await verifyHeadIsMainTip(run, env, warn)
    : false;
  const existingReleases = await fetchExistingReleases(run, env);
  let existingTags = null;
  let previous = null;
  let createdLatest = false;
  for (const entry of versions) {
    const { version, commit, prerelease } = entry;
    const tag = `v${version}`;
    const existing = existingReleases.get(tag);
    if (existing) {
      if (existing.isDraft) {
        throw new Error(`release ${tag} exists as a draft; publish or delete it manually`);
      }
      // targetCommitish is not verified: its spelling (branch
      // vs commit) depends on how the release was created, so
      // comparing would wedge on spelling, not substance.
      if (existing.isPrerelease !== prerelease) {
        throw new Error(
          `release ${tag} exists with isPrerelease=${existing.isPrerelease}, ` +
            `expected ${prerelease}; fix or delete it manually`
        );
      }
      log(`release ${tag} already exists`);
    } else {
      if (existingTags === null) existingTags = await fetchExistingTags(run, env);
      if (existingTags.has(tag)) {
        throw new Error(`tag ${tag} already exists without a release; refusing to reuse it`);
      }
      const notesArgs = [];
      // Generated notes only from a strictly lower immediate
      // predecessor. Otherwise GitHub's own starting point can
      // be a later tag covering changes this release lacks, so
      // explicit notes are used. Judged against the immediate
      // predecessor alone.
      if (previous && compareSemver(previous.parsed, entry.parsed) < 0) {
        notesArgs.push('--generate-notes', '--notes-start-tag', `v${previous.version}`);
      } else {
        notesArgs.push('--notes', `Release ${tag}.`);
      }
      const markLatest = latestAllowed && version === highestStable.version;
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
      log(`created release ${tag}`);
      if (markLatest) createdLatest = true;
    }
    previous = entry;
  }
  // Repair Latest only for a pre-existing highest-stable
  // release; one created above already carries it. A stale run
  // skips both.
  if (highestStable && latestAllowed && !createdLatest) {
    const latest = await run(
      'gh',
      ['api', 'repos/:owner/:repo/releases/latest', '--jq', '.tag_name'],
      ghEnv(env)
    );
    if (latest.code !== 0) {
      throw new Error(`could not check the latest release: ${latest.stderr.trim()}`);
    }
    if (latest.stdout.trim() !== `v${highestStable.version}`) {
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
  if (process.argv.length > 2) {
    console.error('usage: node scripts/create-releases.js');
    process.exit(1);
  }
  createReleases().catch((err) => {
    console.error(sanitizeForLog(err.message));
    process.exit(1);
  });
}

// collectVersions and defaultRun are exported for the unit
// tests; CHILD_ENV_KEYS for the test helper's childEnv (see
// its definition). The command above is the production entry.
module.exports = { CHILD_ENV_KEYS, collectVersions, createReleases, defaultRun };
