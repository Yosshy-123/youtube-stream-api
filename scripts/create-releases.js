'use strict';
// Create a GitHub Release for every version main has carried
// that lacks one, in first-appearance order. Operation/recovery:
// docs/development.md.
//
// Invariants: the scan covers package.json's whole
// first-parent history (a shallow clone stops the run), a
// version's target is the first commit carrying it, and only
// the highest stable version may be "Latest". A historical
// commit with no usable version is warned about and skipped;
// at HEAD it fails the run.
//
// HEAD is verified against main's tip only when a stable
// version exists — after the history scan, before anything
// is created — and only a run whose HEAD is that tip may
// set Latest: a stale run would otherwise demote the newer
// release. It still creates missing releases with
// --latest=false. Failing to verify HEAD then stops the
// run before anything is created. A prerelease-only
// history verifies nothing: no version there can become
// Latest, so there is no demotion to guard against.
//
// There is no cap on the total scan: the commits touching
// package.json, the versions found, the releases and tags
// listed, and the releases created are all unbounded here.
// Each subprocess is bounded on its own (timeout and output
// cap, below), and the caller's job timeout bounds the run
// as a whole; a run stopped that way leaves the releases it
// already created in place, and a re-run re-scans and
// creates only what is still missing. A count cap would
// wedge a legitimate backfill instead of bounding a
// resource the per-subprocess bounds do not already bound.
//
// State wedges stop the scan instead of guessing: draft naming
// the tag, prerelease-flag disagreement, tag without release,
// duplicate releases for one tag, or a published release
// naming no tag or another unreadable release-listing
// entry. Fix manually and re-run. Operational failures
// stop the run too, including failing to read Latest back
// when repair may apply; that read follows creation, so
// missing releases may already have been created.
//
// The repository is named by GITHUB_REPOSITORY alone,
// required and validated before anything runs: gh operates
// on it via GH_REPO, and tags are read from its explicit
// https://github.com/<owner>/<repo>.git URL, never from a
// configured remote, so the two cannot disagree. That
// ls-remote runs with GIT_DIR at the null device and the
// https protocol only, so the checkout's local git
// configuration — url.*.insteadOf rewriting the destination,
// a credential helper or ssh/proxy command to execute — is
// not read by the one subprocess carrying the token, and no
// rewrite to another transport is honoured. Local git (the
// history scan) still reads local configuration; it carries
// no token, system/global configuration is disabled for it,
// and its log call disables signature verification, the
// config-driven command that call could otherwise run.
//
// Subprocesses get an allowlisted environment plus explicit
// overrides, never the whole ambient one: GIT_*/GH_* variables
// could otherwise redirect git/gh or inject configuration.
// gh's token override is explicit when present; git never
// receives a token variable — ls-remote authenticates via a
// sole GIT_CONFIG_* extraheader, keeping the token out of argv.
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
// — is read leniently: a tag line naming a missing version
// wedges before any creation, a malformed history line
// warns and skips at git show, and a Latest tag read as
// anything else triggers the corrective edit.
// Historical package.json contents are likewise lenient
// (warned and skipped); HEAD's is strict, per above.
const { spawn } = require('node:child_process');
const {
  parseSemver,
  compareSemver,
  sanitizeForLog,
  boundedDetail,
} = require('./check-version-bump');
const { childEnv } = require('./child-env');

// The timeout and buffer bounds each subprocess as a whole,
// so a hung call fails the run instead of eating the job
// timeout. Design choices.
function defaultRun(
  command,
  args,
  envOverrides = {},
  { timeoutMs = 60_000, maxBuffer = 16 * 1_024 * 1_024 } = {}
) {
  const env = childEnv(envOverrides);
  return new Promise((resolve) => {
    // The timeout is this function's own timer: a child
    // killed by something else (the OOM killer's SIGKILL,
    // say) also dies by signal, and calling that a timeout
    // would send the fix to the wrong place. Only the timer
    // firing names a timeout.
    // The timer must bound the promise, not merely signal
    // the child: a child that traps SIGTERM, or a grandchild
    // holding the output pipes open after the child dies,
    // would otherwise keep the close event (which waits for
    // the pipes) from ever firing. So the child runs in its
    // own process group where the platform has them -- spawn,
    // not execFile, whose options carry no detached and
    // would leave the child in this process's group, beyond
    // the group signal's reach -- the timeout signals the
    // whole group, and a short grace later it SIGKILLs the
    // group and destroys the pipes: the close event then
    // fires even if a grandchild that escaped the group
    // still holds the pipes' far ends.
    let timedOut = false;
    let overflowed = false;
    let spawnError = null;
    let graceTimer = null;
    let pendingSignal = null;
    const killGroup = (signal) => {
      if (process.platform !== 'win32' && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // The group is already gone; fall through to the
          // direct child, which may still be there.
        }
      }
      child.kill(signal);
    };
    const child = spawn(command, args, {
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // One stop procedure for timeout, overflow and a
    // signal to this process alike: the signal, a short
    // grace (a design choice), then SIGKILL and pipe
    // destruction, so none can hang on a trapping child
    // or a pipe-holding grandchild. The child runs in
    // its own group, so a Ctrl+C or a job cancellation
    // aimed at this process would otherwise leave it
    // orphaned and still creating releases; forwarding
    // the signal and dying by it once the group is down
    // keeps the stop whole.
    const stop = (signal = 'SIGTERM') => {
      killGroup(signal);
      if (graceTimer) return;
      graceTimer = setTimeout(() => {
        killGroup('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1_000);
    };
    // Output is collected up to the byte limit per stream;
    // past it the group is signalled and the rest drained
    // and discarded, so a verbose child cannot grow memory
    // without bound while it is being stopped.
    const collect = (stream) => {
      const chunks = [];
      let bytes = 0;
      stream.on('data', (chunk) => {
        if (bytes < maxBuffer) {
          chunks.push(chunk.subarray(0, maxBuffer - bytes));
        }
        bytes += chunk.length;
        if (bytes > maxBuffer && !overflowed) {
          overflowed = true;
          stop();
        }
      });
      return () => Buffer.concat(chunks).toString('utf8');
    };
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    child.on('error', (err) => {
      spawnError = err;
    });
    const forwardSignal = (signal) => {
      if (pendingSignal) return;
      pendingSignal = signal;
      stop(signal);
    };
    process.on('SIGINT', forwardSignal);
    process.on('SIGTERM', forwardSignal);
    child.on('close', (closeCode, signal) => {
      process.removeListener('SIGINT', forwardSignal);
      process.removeListener('SIGTERM', forwardSignal);
      if (pendingSignal) {
        // The group is down; die by the same signal
        // instead of resolving into the next release.
        process.kill(process.pid, pendingSignal);
        return;
      }
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      // Overflow is told apart from timeout first: the
      // fixes differ. The overflow/timeout verdict is
      // appended, never replaced by whatever the child
      // wrote to stderr: the two failures need different
      // fixes, and the child's own words do not say
      // which one happened.
      const verdict = overflowed
        ? `${command} output exceeded the ${maxBuffer}-byte limit`
        : timedOut
          ? `${command} timed out after ${timeoutMs}ms`
          : '';
      const errText = stderr();
      // A failed spawn, a signal death and a non-zero exit
      // with nothing on stderr still name themselves, as
      // the runner's caller tails this text in its error.
      const fallback = spawnError
        ? spawnError.message
        : closeCode || signal
          ? `Command failed: ${command} ${args.join(' ')}\n`
          : '';
      const code = typeof closeCode === 'number' && closeCode >= 0 ? closeCode : 1;
      resolve({
        code: (overflowed || timedOut) && code === 0 ? 1 : code,
        stdout: stdout(),
        stderr: verdict
          ? errText
            ? `${errText}\n${verdict}`
            : verdict
          : errText || fallback,
      });
    });
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
  });
}

// GITHUB_REPOSITORY is the one repository identity, for
// gh and for the tag check alike. It is required, and its
// shape is validated before it is interpolated into the
// tag check's URL: exactly an owner and a repository name
// of the characters GitHub names use, neither of them a
// dot segment. Anything else stops the run before any
// subprocess starts.
function repositoryFromEnv(env) {
  const repository = env.GITHUB_REPOSITORY;
  if (
    typeof repository !== 'string' ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    repository.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error('GITHUB_REPOSITORY must be set to <owner>/<repo>');
  }
  return repository;
}

// Nothing else gh-shaped is passed, so ambient GH_HOST /
// GH_CONFIG_DIR cannot redirect it. GH_HOST is pinned to
// github.com, the host the tag check names, so a default
// host in gh's own config under HOME cannot split the
// two; that config otherwise still applies, with GH_TOKEN
// explicit when present and GH_REPO naming the validated
// repository.
function ghEnvOverrides(env) {
  const overrides = { GH_REPO: env.GITHUB_REPOSITORY, GH_HOST: 'github.com' };
  if (env.GH_TOKEN) overrides.GH_TOKEN = env.GH_TOKEN;
  return overrides;
}

// The null device is spelled /dev/null on every platform:
// Git for Windows rejects the Windows spelling Node's
// os.devNull gives (\\.\nul) as a config path, and accepts
// this one, as POSIX git does.
function gitEnvOverrides() {
  return {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}

// The tag check is the one subprocess carrying the token,
// and the one whose destination must be the validated
// repository: GIT_DIR at the null device keeps it out of
// the checkout, so no local git configuration is read for
// it, and the https protocol is the only transport.
function remoteGitEnvOverrides(env) {
  const overrides = {
    ...gitEnvOverrides(),
    GIT_DIR: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'https',
  };
  const token = env.GH_TOKEN;
  if (!token) return overrides;
  overrides.GIT_CONFIG_COUNT = '1';
  overrides.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
  overrides.GIT_CONFIG_VALUE_0 =
    `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  return overrides;
}

// Every external string quoted below passes through
// boundedDetail (check-version-bump.js: sanitized, then
// capped at its last 256 code units with the full
// sanitized length stated) -- stderr detail, a release
// listing's tag name or unreadable entry line, a history
// commit line, a tag's target, and a version's tag
// (semver validation bounds a stable version's cores to
// safe integers, but a prerelease identifier has no
// length bound) -- except the two SHAs
// verifyHeadIsMainTip warns with, which readSha has
// already held to 40 hex characters, and the highest
// stable tag in the Latest repair, bounded by those same
// safe-integer cores. The runner's own fallback text
// (the command line it ran, a spawn error) reaches here
// as the stderr mustSucceed and readSha quote, so it is
// capped with the rest.
function mustSucceed(result, message) {
  if (result.code === 0) return;
  const detail = boundedDetail(result.stderr.trim());
  throw new Error(detail ? `${message}: ${detail}` : message);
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
    ghEnvOverrides(env)
  );
  mustSucceed(list, 'could not list releases');
  const releases = new Map();
  for (const line of list.stdout.split('\n')) {
    if (line.trim() === '') continue;
    let entry = null;
    try {
      entry = JSON.parse(line);
    } catch {
    }
    // The jq projection above states these types; anything
    // else is a listing this script cannot read as absence,
    // presence, draft or prerelease, so it stops the run.
    if (
      !entry ||
      (entry.tagName !== null && typeof entry.tagName !== 'string') ||
      typeof entry.isDraft !== 'boolean' ||
      typeof entry.isPrerelease !== 'boolean' ||
      ((entry.tagName === null || entry.tagName === '') && !entry.isDraft)
    ) {
      throw new Error(
        `could not list releases: unexpected entry ${boundedDetail(line)}`
      );
    }
    // A draft naming no tag cannot wedge a version and is
    // skipped; a published release naming none was refused
    // by the shape check above.
    if (entry.tagName === null || entry.tagName === '') continue;
    if (releases.has(entry.tagName)) {
      throw new Error(`duplicate release for tag ${boundedDetail(entry.tagName)}`);
    }
    releases.set(entry.tagName, {
      isDraft: entry.isDraft,
      isPrerelease: entry.isPrerelease,
    });
  }
  return releases;
}

// Fetched before creating, on every run: an existing
// release whose tag is missing or points elsewhere is a
// wedged state, not a success, and a stray tag wedges
// before any creation. An annotated tag also lists a
// peeled line naming "<tag>^{}"; the peel names the
// commit the tag resolves to, so it wins over the tag
// object's own line.
async function fetchExistingTags(run, env, repository) {
  const lsRemote = await run(
    'git',
    ['ls-remote', '--tags', `https://github.com/${repository}.git`],
    remoteGitEnvOverrides(env)
  );
  mustSucceed(lsRemote, 'could not list tags');
  const tags = new Map();
  for (const line of lsRemote.stdout.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (!ref || !ref.startsWith('refs/tags/')) continue;
    const name = ref.slice('refs/tags/'.length);
    if (name.endsWith('^{}')) {
      tags.set(name.slice(0, -3), sha);
    } else if (!tags.has(name)) {
      tags.set(name, sha);
    }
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

async function collectVersions(run, warn) {
  const gitEnv = gitEnvOverrides();
  const shallow = await run('git', ['rev-parse', '--is-shallow-repository'], gitEnv);
  mustSucceed(shallow, 'could not check whether the repository is shallow');
  if (shallow.stdout.trim() !== 'false') {
    throw new Error(
      shallow.stdout.trim() === 'true'
        ? 'repository is a shallow clone; the release scan needs the full history (fetch-depth: 0)'
        : `could not check whether the repository is shallow: unexpected git output`
    );
  }
  const log = await run(
    'git',
    ['log', '--first-parent', '--no-show-signature', '--reverse', '--format=%H', '--', ':(top)package.json'],
    gitEnv
  );
  mustSucceed(log, 'git log failed');
  const commits = log.stdout.split('\n').filter(Boolean);
  // HEAD's own package.json decides validity: the last commit
  // touching it is not HEAD if the file was later deleted or
  // renamed. Any git show failure is the same invalid-version
  // throw, cause undistinguished.
  const lastPackageCommit = commits[commits.length - 1];
  const headShow = await run('git', ['show', 'HEAD:package.json'], gitEnv);
  const headVersion =
    headShow.code === 0 ? versionFromPackageJson(headShow.stdout) : null;
  if (!parseSemver(headVersion)) {
    throw new Error('package.json version at HEAD is not valid semver.');
  }
  const versions = [];
  const seen = new Set();
  // One git show per commit touching package.json: this is the
  // scan's scaling term, each read individually time-bounded.
  // Batching would need stdin plumbing through the injected
  // runner and a second output grammar to judge.
  for (const commit of commits) {
    const show =
      commit === lastPackageCommit
        ? headShow
        : await run('git', ['show', `${commit}:package.json`], gitEnv);
    const version = show.code === 0 ? versionFromPackageJson(show.stdout) : null;
    const parsed = parseSemver(version);
    if (!parsed) {
      warn(`skipping ${boundedDetail(commit)}: no valid semver version in package.json`);
      continue;
    }
    if (seen.has(version)) continue;
    seen.add(version);
    versions.push({ version, commit, prerelease: parsed.prerelease !== null, parsed });
  }
  return versions;
}

async function readSha(run, command, args, envOverrides, description) {
  const result = await run(command, args, envOverrides);
  const sha = result.stdout.trim();
  if (result.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(
      `could not check ${description}: ${
        result.code !== 0
          ? boundedDetail(result.stderr.trim())
          : `unexpected ${command} output`
      }`
    );
  }
  return sha;
}

async function verifyHeadIsMainTip(run, env, warn) {
  const headSha = await readSha(
    run,
    'git',
    ['rev-parse', 'HEAD'],
    gitEnvOverrides(),
    'HEAD against the tip of main'
  );
  const mainSha = await readSha(
    run,
    'gh',
    ['api', 'repos/:owner/:repo/git/ref/heads/main', '--jq', '.object.sha'],
    ghEnvOverrides(env),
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
  log = (message) => console.log(sanitizeForLog(message)),
  warn = (message) => console.error(sanitizeForLog(message)),
} = {}) {
  const repository = repositoryFromEnv(env);
  const versions = await collectVersions(run, warn);
  const highestStable = versions.filter((v) => !v.prerelease).reduce(
    (a, b) => (a === null || compareSemver(b.parsed, a.parsed) > 0 ? b : a),
    null
  );
  const latestAllowed = highestStable
    ? await verifyHeadIsMainTip(run, env, warn)
    : false;
  const existingReleases = await fetchExistingReleases(run, env);
  // Every wedge the listing and the tag list can show is
  // checked before anything is created: a draft or a
  // prerelease-flag disagreement on a later version, or a
  // stray tag naming a later missing version, must stop
  // the run with nothing created, not after the earlier
  // missing releases have already gone out.
  for (const entry of versions) {
    const tag = `v${entry.version}`;
    const shownTag = boundedDetail(tag);
    const existing = existingReleases.get(tag);
    if (!existing) continue;
    if (existing.isDraft) {
      throw new Error(`release ${shownTag} exists as a draft; publish or delete it manually`);
    }
    if (existing.isPrerelease !== entry.prerelease) {
      throw new Error(
        `release ${shownTag} exists with isPrerelease=${existing.isPrerelease}, ` +
          `expected ${entry.prerelease}; fix or delete it manually`
      );
    }
  }
  const existingTags = await fetchExistingTags(run, env, repository);
  for (const entry of versions) {
    const tag = `v${entry.version}`;
    const shownTag = boundedDetail(tag);
    const target = existingTags.get(tag);
    if (!existingReleases.has(tag)) {
      if (target !== undefined) {
        throw new Error(`tag ${shownTag} already exists without a release; refusing to reuse it`);
      }
    } else if (target === undefined) {
      throw new Error(`release ${shownTag} exists but its tag is missing; restore it manually`);
    } else if (target !== entry.commit) {
      throw new Error(
        `tag ${shownTag} points at ${boundedDetail(target)}, not the first commit stating ` +
          `${boundedDetail(entry.version)} (${boundedDetail(entry.commit)}); fix or delete it manually`
      );
    }
  }
  let previous = null;
  for (const entry of versions) {
    const { version, commit, prerelease } = entry;
    const tag = `v${version}`;
    const shownTag = boundedDetail(tag);
    if (existingReleases.has(tag)) {
      // Draft, prerelease-flag and tag-target wedges were
      // checked for every version before the loop.
      log(`release ${shownTag} already exists`);
    } else {
      // Generated notes only from a strictly lower immediate
      // predecessor. Otherwise GitHub's own starting point can
      // be a later tag covering changes this release lacks, so
      // explicit notes are used. Judged against the immediate
      // predecessor alone.
      const notesArgs =
        previous && compareSemver(previous.parsed, entry.parsed) < 0
          ? ['--generate-notes', '--notes-start-tag', `v${previous.version}`]
          : ['--notes', `Release ${tag}.`];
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
        ...(prerelease ? ['--prerelease'] : []),
      ];
      const created = await run('gh', args, ghEnvOverrides(env));
      mustSucceed(created, `could not create release ${shownTag}`);
      log(`created release ${shownTag}`);
    }
    previous = entry;
  }
  // Repair Latest only for a pre-existing highest-stable
  // release; one created above already carries it, and
  // one whose creation failed threw above, so the
  // pre-existing check is that distinction. A stale run
  // skips both.
  if (
    latestAllowed &&
    existingReleases.has(`v${highestStable.version}`)
  ) {
    const latest = await run(
      'gh',
      ['api', 'repos/:owner/:repo/releases/latest', '--jq', '.tag_name'],
      ghEnvOverrides(env)
    );
    mustSucceed(latest, 'could not check the latest release');
    if (latest.stdout.trim() !== `v${highestStable.version}`) {
      const edit = await run(
        'gh',
        ['release', 'edit', `v${highestStable.version}`, '--latest'],
        ghEnvOverrides(env)
      );
      mustSucceed(edit, `could not mark v${highestStable.version} as latest`);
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
    console.error(sanitizeForLog(`create-releases failed: ${err.message}`));
    process.exit(1);
  });
}

module.exports = { collectVersions, createReleases, defaultRun };
