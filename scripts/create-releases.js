'use strict';
// Create a GitHub Release for every version main has carried
// that does not have one yet, oldest first. Run by the release
// job in .github/workflows/ci.yml (push, manual dispatch, or
// weekly schedule on main, after the test matrix and coverage
// gate); operation and recovery are in docs/development.md.
//
// Invariants: the scan covers the whole first-parent history of
// package.json — a shallow clone, whose truncated history would
// read as versions that never existed, stops the run instead —
// so a superseded, skipped, or failed run leaves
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
// A subprocess sees an allowlisted environment, not this
// process's whole one: only what a child needs to start (PATH
// and friends, see CHILD_ENV_KEYS) plus the explicit overrides
// each call states. Inheriting everything would let ambient
// variables redirect the work -- GIT_DIR/GIT_CONFIG_* pointing
// git at another repository or injecting configuration
// (credential helpers, fsmonitor commands), GH_HOST/GH_CONFIG_DIR
// pointing gh (and its token) at another host. gh gets its
// token and GH_REPO (from GITHUB_REPOSITORY, so it never has
// to infer the repository from the git remote) as explicit
// overrides. Git never receives GH_TOKEN or GITHUB_TOKEN; the
// one remote git read (ls-remote) authenticates through a
// GIT_CONFIG_* extraheader built from the token instead, as
// the sole config entry, so it does not depend on the
// repository being public and the token never appears in
// argv. Git's system and global config files are disabled
// for the same reason: nothing in them may move a read.
//
// The runner is injectable so the decision table is unit tested
// without GitHub: run(command, args, envOverrides) resolves to
// { code, stdout, stderr } and never rejects for a non-zero
// exit. An override value of undefined removes the variable.
const { execFile } = require('child_process');
const os = require('os');
// The shared helpers come from the version-bump checker (see
// its header for why), so a version means the same here as at
// the pull-request gate.
const { parseSemver, compareSemver, sanitizeForLog, stripBom } = require('./check-version-bump');

// Subprocesses are local git reads, one remote git read
// (ls-remote), or gh calls — the paginated release listing is
// several API requests inside one subprocess. The minute bounds
// each subprocess as a whole, so a hung call fails the run
// instead of eating the job's whole timeout in silence.
const SUBPROCESS_TIMEOUT_MS = 60 * 1000;
const SUBPROCESS_MAX_BUFFER = 16 * 1024 * 1024;
// A git object name, SHA-1 (40 hex) or SHA-256 (64 hex)
// spelled in hex. Exactly those lengths: an in-between length
// is no object name either repository format produces, and
// accepting it would read malformed output as a SHA.
const SHA_PATTERN = '(?:[0-9a-f]{40}|[0-9a-f]{64})';
const SHA_RE = new RegExp(`^${SHA_PATTERN}$`);
const TAG_LINE_RE = new RegExp(`^${SHA_PATTERN}\\trefs/tags/(.+)$`);

// The environment a subprocess starts from, before overrides:
// only what a child needs to start and find its tools and temp
// space. Everything else -- GIT_*, GH_*, tokens, proxy and
// NODE_OPTIONS variables -- reaches a subprocess only as an
// explicit override a call below states.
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

// The injected runner's signature (see the header), with the
// timeout and output cap as options only the real runner needs.
function defaultRun(
  command,
  args,
  envOverrides,
  { timeoutMs = SUBPROCESS_TIMEOUT_MS, maxBuffer = SUBPROCESS_MAX_BUFFER } = {}
) {
  const env = {};
  for (const key of CHILD_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(envOverrides ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return new Promise((resolve) => {
    execFile(command, args, { maxBuffer, timeout: timeoutMs, env }, (err, stdout, stderr) => {
      // A maxBuffer overflow also kills the child with a signal,
      // so it must be told apart from a timeout before either is
      // named: the fixes (raise the cap, wait longer) differ.
      const overflowed = Boolean(err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
      const timedOut = !overflowed && Boolean(err && err.killed && err.signal);
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        // A spawn failure, timeout, or maxBuffer overflow can
        // leave stderr empty; the diagnostic names which.
        stderr:
          stderr ||
          (err
            ? overflowed
              ? `${command} output exceeded the ${maxBuffer}-byte limit`
              : timedOut
                ? `${command} timed out after ${timeoutMs}ms`
                : err.message
            : ''),
      });
    });
  });
}

// Environment overrides for a gh subprocess (see the header):
// the token it authenticates with and the repository it acts
// on, both explicit. Nothing else gh-shaped is passed, so an
// ambient GH_HOST or GH_CONFIG_DIR cannot redirect it.
function ghEnv(env) {
  const overrides = {};
  if (env.GH_TOKEN) overrides.GH_TOKEN = env.GH_TOKEN;
  if (env.GITHUB_TOKEN) overrides.GITHUB_TOKEN = env.GITHUB_TOKEN;
  if (env.GITHUB_REPOSITORY) overrides.GH_REPO = env.GITHUB_REPOSITORY;
  return overrides;
}

// Environment overrides for a git subprocess: no token
// variables, no system or global config file, and a remote
// read additionally gets the extraheader entry as the sole
// GIT_CONFIG_* entry -- an ambient set is never appended to,
// so nothing inherited rides along with the credential.
function gitEnv(env, authenticate = false) {
  const overrides = {
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
  };
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!authenticate || !token) return overrides;
  let server = env.GITHUB_SERVER_URL || 'https://github.com';
  while (server.endsWith('/')) server = server.slice(0, -1);
  overrides.GIT_CONFIG_COUNT = '1';
  overrides.GIT_CONFIG_KEY_0 = `http.${server}/.extraheader`;
  overrides.GIT_CONFIG_VALUE_0 =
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
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') continue;
    // Every non-empty line must be a tag ref in ls-remote's
    // shape. Anything else is output this scan cannot reason
    // about: reading it as "no such tag" could let a create
    // reuse a tag that exists, so it stops the run instead.
    const match = TAG_LINE_RE.exec(line);
    const tag = match
      ? match[1].endsWith('^{}')
        ? match[1].slice(0, -3)
        : match[1]
      : '';
    if (!match || tag === '') {
      throw new Error('could not list tags: unexpected git output');
    }
    tags.add(tag);
  }
  return tags;
}

function versionFromPackageJson(text) {
  try {
    return JSON.parse(stripBom(text)).version;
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
  // A shallow clone's history is truncated, not complete: the
  // scan would miss older versions and read the boundary as
  // the first commit. Refuse it (and any answer that is not a
  // plain yes/no) instead of scanning a partial history.
  const shallow = await run(
    'git',
    ['rev-parse', '--is-shallow-repository'],
    gitEnv(env)
  );
  const shallowAnswer = shallow.stdout.trim();
  if (shallow.code !== 0 || (shallowAnswer !== 'true' && shallowAnswer !== 'false')) {
    throw new Error(
      `could not check whether the repository is shallow: ${
        shallow.code !== 0 ? shallow.stderr.trim() : 'unexpected git output'
      }`
    );
  }
  if (shallowAnswer === 'true') {
    throw new Error(
      'repository is a shallow clone; the release scan needs the full history (fetch-depth: 0)'
    );
  }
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
  // One git show per commit that touched package.json, in
  // order. The count grows with the version history (a commit
  // per merged version bump), so this is the scan's scaling
  // term; at the current history size it is a few dozen local
  // reads inside a job with a ten-minute timeout, and each is
  // individually time-bounded by the runner. Batching them
  // (git cat-file --batch) would need stdin plumbing through
  // the injected runner and a second output grammar to judge,
  // which the present scale does not justify.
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

// One SHA lookup, judged the same for HEAD and for main: a
// failed or malformed answer throws, because a run that cannot
// verify freshness must not guess at the label either way.
async function readSha(run, command, args, envOverrides, description) {
  const result = await run(command, args, envOverrides);
  const sha = result.stdout.trim().toLowerCase();
  if (result.code !== 0 || !SHA_RE.test(sha)) {
    throw new Error(
      `could not check ${description}: ${
        result.code !== 0 ? result.stderr.trim() : `unexpected ${command} output`
      }`
    );
  }
  return sha;
}

// Whether HEAD is still the tip of main, and so this run may
// set the "Latest" label (see the header). A mismatch is a
// stale run, warned about and allowed to create.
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
