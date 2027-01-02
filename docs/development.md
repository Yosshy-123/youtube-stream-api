# Development

[Documentation](README.md) | [Project README](../README.md) | English | [日本語](ja/development.md)

## Contents

- [Local checks](#local-checks)
- [Scripts](#scripts)
- [Changing the Innertube client definitions](#changing-the-innertube-client-definitions)
- [CI](#ci)
  - [Required checks](#required-checks)
  - [Automatic disabling of the weekly schedule](#automatic-disabling-of-the-weekly-schedule)
- [Changes and versioning](#changes-and-versioning)
  - [Version bump check](#version-bump-check)
  - [Pull requests that change workflows](#pull-requests-that-change-workflows)
- [Changing files and layout](#changing-files-and-layout)
- [CI failures and flakes](#ci-failures-and-flakes)
- [Release automation](#release-automation)
  - [Release notes](#release-notes)
  - [Scan range and backfilling](#scan-range-and-backfilling)
  - [Fail-closed states and recovery](#fail-closed-states-and-recovery)

## Local checks

```bash
npm test               # tests
npm run test:coverage  # coverage gate (line 95% / branch 90% / function 90%)
npm run check          # syntax checks and more (see below)
```

There are no dependency packages, so no installation is needed (Node.js 22 or later, plus `npm` to run the commands above; the coverage gate's threshold flags, however, are available only from Node.js 22.8, so `npm run test:coverage` requires 22.8 or later).

## Scripts

Development and CI scripts are not loaded when the server runs (they are included in the source).

| Script | Role |
|---|---|
| `scripts/check-syntax.js` | Syntax checks and tree validation (see below) |
| `scripts/check-version-bump.js` | Verifies that the version was bumped in a PR ([Version bump check](#version-bump-check)) |
| `scripts/child-env.js` | The allowlisted child environment shared by the release script and the test harness |
| `scripts/create-releases.js` | Creates tags and GitHub Releases ([Release automation](#release-automation)) |

`npm run check` runs `scripts/check-syntax.js`. It syntax-checks every admitted `.js` file without executing it and validates the tree layout (its header states the admitted placements and the exact rules), validating the whole tree layout first, then syntax-checking, stopping at the first failure in each phase. Module loading, reachability from tests, environment reading in `process.env.NAME` form (only `src/config.js`, across `src/` and `server.js`), and the exact pinned lines of the guarded YAML files (blank and comment lines outside block scalars excluded; block-scalar content pinned whole) are judged by the guard tests. `scripts/check-version-bump.js` shares its semver, log-sanitizing and bounded-detail helpers with the other scripts; release subprocesses receive an allowlisted environment, never the whole ambient environment, and each is bounded by its own timeout and by an output cap on each of stdout and stderr.

In `npm test` and `npm run test:coverage`, each test has a timeout of 60 seconds (`--test-timeout=60000`); a test blocked in synchronous code is not interrupted until that code returns. The coverage thresholds and test timeout are duplicated in `package.json`, the CI workflow, and this document and its Japanese counterpart, and pinned by the guard tests; change all copies together.

## Changing the Innertube client definitions

`src/clients.js` is the source of truth for fetch-route versions and the like. When changing a version, check the following.

- That the version and its accompanying details (user agent and so on) do not contradict each other
- That the route returns adaptive formats with URLs. If formats are returned but have no URLs, it cannot be used as a fallback route. Also check that the returned URLs can actually be fetched with a Range GET
- The impact on the client ID header, the device/OS/locale details, and the route's role (track-complete route, source of surround audio, and so on). Do not use a client that requires signature deciphering
- Separate what can be checked by tests (mocks) from what can only be checked against the real upstream (whether formats and URLs are actually returned, whether upstream refuses fetching), and do not treat mock success as a substitute for checking against the real upstream

## CI

The CI workflow runs on pushes to main, Pull Requests (including base retargeting), manual runs, and a weekly schedule.

Two trigger and concurrency costs are deliberate. Pull Request `edited` events are included so that retargeting a pull request at main recomputes its checks against the new base, version bump included; the cost is that `edited` also fires on title and body edits, which change no code — each one reruns the whole test matrix and the version job (and, in the CodeQL workflow, the analysis), and cancels the pull-request run already in flight, so editing a title mid-run discards that run's checks and the required checks wait for the rerun, and repeated edits can keep pushing that wait out. Workflow-level concurrency keeps one pending run per group (per workflow and ref, with the weekly schedule in its own group): a newer run in the same group replaces the pending run — push, manual-dispatch, pull-request, or weekly-schedule — instead of queueing behind it, and only a pull-request run in progress is cancelled. A replaced push, dispatch, or weekly-schedule run is not revived if the replacing run then fails its tests, is cancelled, or never reaches the release job; any releases it would have created wait for the next push, dispatch, or weekly run to rescan the history.

| Job | Contents |
|---|---|
| `test` | Runs syntax checks and tests directly with node in a 7-way matrix (Ubuntu × Node 22/24/26, Windows × Node 22/26, macOS × Node 22/26). The coverage gate (see [Local checks](#local-checks) for the thresholds) runs with coverage flags on the Ubuntu × Node 26 leg |
| `gate` | An aggregate job depending only on `test`, succeeding only when the whole matrix succeeds |
| `version` | Pull Requests only. Verifies that the version was bumped (see below) |
| `release` | On a push to main, a manual run on main, or a weekly schedule on main, creates releases after `test` succeeds (see below) |

CodeQL runs in a separate workflow on the same trigger kinds (its weekly schedule runs at a different time), targeting javascript-typescript and actions (the workflow files) with the `security-extended` queries in one job; its outcome does not gate release creation. The job's name stays `analyze (javascript-typescript)` because that name is a required check (see below), even though the job also analyzes the workflows. Permissions default at the workflow level to `contents: read` (CodeQL additionally has `security-events: write`); only the `gate`, `version` and `release` jobs override them: `release` alone has `contents: write`, `gate` holds no permissions, and `version` additionally reads pull requests. The default branch is assumed to be `main`, and release creation runs only for main. The test matrix runs all legs to completion even if some fail.

### Required checks

The checks required for merging are the following three. These are made required not by files in the repository but by GitHub's branch protection settings. When changing a job name, update the required check name on the branch protection side at the same time.

| Check name | What it is |
|---|---|
| `all tests` | The CI workflow's aggregate job |
| `version bump` | The CI workflow's version verification job |
| `analyze (javascript-typescript)` | The CodeQL workflow's analysis job |

This section lists only the required checks. Any other branch protection settings are not duplicated here; the GitHub branch protection settings themselves are their source of truth, and changing a required check name there and here must happen together. Dependabot monitors only GitHub Actions updates; `.github/dependabot.yml` is the source of truth for its configuration.

The required checks are reported by workflows taken from the pull request, so a pull request that rewrites a workflow can report those names without running the checks they name; the guard tests likewise run from the pull request and stop casual edits, not a change that rewrites the guard or the workflow itself. The boundary is the maintainer reviewing workflow and guard diffs before merging, together with the branch protection settings. There is no CODEOWNERS file: without a required code-owner approval in branch protection it would only request a review, not gate a merge, and with one the maintainer could not approve their own workflow pull requests.

Private vulnerability reporting, which the [security policy](../SECURITY.md) reporting route uses, is likewise a repository setting outside the repository files (Settings, then Security and quality, then Advanced Security).

### Automatic disabling of the weekly schedule

In a public repository, if the repository has no activity for 60 days, workflows with scheduled runs are automatically disabled by GitHub. While disabled, the weekly schedules (backfilling release creation and CodeQL re-scans) do not run. A disabled workflow does not run on any of its triggers, so while the CI and CodeQL workflows are disabled, pushes and Pull Requests get no runs from them and the required checks are not reported.

To re-enable, select the workflow in GitHub's Actions tab and click "Enable workflow" (this is required per workflow). After re-enabling, manually running the CI workflow on main backfills any uncreated releases on the spot.

## Changes and versioning

Changes are made on a branch and merged by Pull Request, and `version` in `package.json` is bumped in line with the size of the change. As a guideline, a breaking change is major, a feature addition is minor, and a fix is patch. Except where the Dependabot exemption applies, even docs-, test-, or CI-only changes require a version bump, and merging one creates a release. Apply labels such as `feature` and `fix` to PRs based on what they contain (for the classification, see [Release notes](#release-notes)).

### Version bump check

The `version` job verifies that the version is higher than on the merge-target branch, using `scripts/check-version-bump.js` from that branch, and fails if it was not bumped, if the target branch has no checker, or if the target branch's `package.json` is missing, broken, or has an invalid version (see [Fail-closed states and recovery](#fail-closed-states-and-recovery)).

- A Dependabot PR is exempt if its changed-file list is non-empty and complete and every change is under `.github/` as spelled, with no carriage return in any line; a list of 3,000 or more lines (a rename contributes two) counts as truncated, so it is never exempt. The completeness judgment is the checker's, in the copy taken from the merge-target branch. Lowering the version or an invalid version never passes.
- Only semver without build metadata (`+build`) whose numeric components are within the safe-integer range is valid. A version with a prerelease component is created as a prerelease, and any other as a regular release.

### Pull requests that change workflows

The guard tests pin the exact lines of both workflows (blank and comment lines outside block scalars excluded; block-scalar content pinned whole), `dependabot.yml`, and `release.yml`; any edit to those lines is intentional and updates the pin in the same change. When changing required check names, update [Required checks](#required-checks) as well. A Dependabot PR that rewrites a pinned action SHA cannot update the pin itself, so its guard test fails until a maintainer pushes a pin-update commit onto the Dependabot PR branch; if Dependabot rebases or force-updates the branch afterwards, reapply that commit before merging. The pin lives in `test/repo-config.test.js`, outside `.github/`, so that commit also ends the version-bump exemption: the same branch then needs a version bump, and merging it creates a release. The version job's fetch step stays in the workflow shell: it is the bootstrap that obtains the merge-target branch and its checker with the token confined to that step, so no merge-target script exists to move it into before it has run, and a script taken from the pull request could forge the checker's inputs. The exemption judgment itself is in the checker. Merging Dependabot PRs by merge commit is recommended; a squash-merge commit is authored by Dependabot, so workflows on the push to main run read-only: CodeQL cannot upload its results, and release creation fails when a release is missing or Latest needs repair.

## Changing files and layout

The guard tests check internal links and anchors, heading and code-fence parity between the languages, the pinned tables, and repeated examples, benchmarks, and labelled numbers.

- When adding, deleting, or renaming a module in `src/`, also update the module table in [Architecture](architecture.md#module-layout).
- Put tests in `test/*.test.js` and shared helpers in `test-helpers/`.
- Pin Actions by SHA, and maintain `persist-credentials: false` and the permission ceiling. When adding a workflow, also review the guard tests and [Required checks](#required-checks).
- Keep `scripts/check-version-bump.js` self-contained (it loads only `node:fs`).
- Do not add dependency packages.
- When updating the Node.js matrix, update the `engines` floor, the guard tests, the READMEs, this document, and [Deployment and operations](deployment.md#runtime-environment) at the same time.

## CI failures and flakes

- Even when re-running only the failed job makes it green, check whether the cause of the failure was a flake (an unstable test or a transient CI-infrastructure problem). If the same test fails repeatedly, do not make a habit of re-running until it passes; fix the test or the server code.
- In re-runs of release creation, a run whose HEAD is not the current tip of main never moves Latest ([Release automation](#release-automation)). Re-run against the latest state of main.
- For CodeQL alerts, either fix them or dismiss them with a reason why they are false positives. The same handling applies to alerts newly appearing on the weekly schedule. Check them separately from Dependabot security updates.

## Release automation

When a change is merged to main, after the test matrix passes, tags `v<version>` and GitHub Releases for all uncreated versions in the history are created automatically, in the order of their first appearance, unless a fail-closed state stops the run. The same creation runs on manual runs and the weekly schedule on main, serialized with other CI release creations. GitHub keeps one pending release job per concurrency group, so a newer queued release job replaces the pending one. The job that does start re-scans the whole history and creates whatever the replaced job would have, unless it then fails or is cancelled; in that case creation waits for the next run to re-scan. Queueing up to 100 pending jobs (`queue: max`) is deliberately not used, as it would only repeat that rescan. Latest is moved only by a run that verified the checked-out commit is the tip of main. The script itself scans HEAD's first-parent history, not a branch name; run it directly only from a clean full-history checkout of main (uncommitted changes are not scanned, and an uncommitted change to the script itself is what runs), with `gh` authenticated for the repository. For a direct run, HEAD must already be pushed — the tip of remote main or an ancestor of it; a HEAD ahead of or diverged from remote main can create earlier missing releases and then fail on a version whose first commit is not on GitHub, leaving the earlier ones created. `GITHUB_REPOSITORY` must be set to `<owner>/<repo>` — in CI it names the repository the workflow runs in — and it is the one repository identity: `gh` lists and creates releases in it, and tags are checked against `https://github.com/<owner>/<repo>.git` explicitly, never against a configured remote such as `origin`, and the tag check does not read the checkout's local git configuration. A missing `GITHUB_REPOSITORY`, or one not of the `<owner>/<repo>` form over letters, digits, `.`, `_` and `-` with neither segment `.` or `..`, stops the run before anything is scanned or created; a value of that form that names no real repository passes this check and fails later, in the scan or the release listing. If `GH_TOKEN` is set to a non-empty value in the environment, it authenticates `gh` and the tag check. When the repository requires authentication over HTTPS, set `GH_TOKEN` in the environment through your secret store, not typed on the command line: the tag check does not use `gh`'s stored credentials. The allowlisted child environment passes neither an SSH agent socket nor ambient proxy variables, so SSH-agent authentication and ambient proxy settings are not used; `gh`'s stored configuration under `HOME` still applies, except that its host is pinned to `github.com`, the host the tag check names. Do not run it directly while a CI release creation or another direct run is in progress: serialization covers CI runs only, so overlapping runs can race on the same release and one fails partway; rerunning recovers. A merge commit whose message carries `[skip ci]` or a sibling skip marker suppresses the push run entirely, so creation then waits for the next push, manual run, or weekly run.

### Release notes

When the immediate predecessor in first-appearance order is smaller, release notes are generated from it and classified by PR labels as defined in [`.github/release.yml`](../.github/release.yml); Dependabot PRs are excluded. Otherwise, the notes are a fixed `Release v<version>.` line.

### Scan range and backfilling

The scan range is all versions `package.json` has ever had in main's first-parent history. Uncreated versions, including intermediate ones, are backfilled in the order of their first appearance; a version that never appeared is not created. There is no cap on the total scan — the commits, versions, listed releases and tags, and created releases are unbounded; each subprocess is bounded by its own timeout and output cap, and the job timeout bounds the run as a whole, leaving any releases already created in place for a re-run to complete. A past commit whose `package.json` is missing, broken, or has an invalid version is warned about and skipped, but if that is true at HEAD the run fails.

### Fail-closed states and recovery

The run fails and stops — creating nothing further — on states such as: a missing or malformed `GITHUB_REPOSITORY`, a draft release or a stray tag for a target version, an existing release whose tag is missing or points at a commit other than the first one stating its version, a prerelease flag that disagrees with the version, duplicated releases, `package.json` at HEAD missing, broken, or invalid, an unreadable release list, a shallow clone, or other git/gh operational failures. Releases already created before a failure remain created.

To recover, fix the state on the GitHub side (publish or delete drafts, fix flags, remove extra tags or duplicated releases, restore a missing tag of an existing release, re-attach Latest), then manually run the CI workflow on main; it is also retried on the weekly schedule. If `package.json` at HEAD is missing, broken, or invalid, or the base branch has no checker, a normal pull request cannot land the fix because the required `version bump` check reads them from the base branch and fails first: restore it by temporarily relaxing branch protection — an administrator turns off "Do not allow bypassing the above settings" in the rule for the base branch (Settings, then Branches) — pushing the fix directly to the base branch, restoring that setting, and then re-running. For a shallow clone, set the checkout to fetch the full history (`fetch-depth: 0`) and re-run. A missing or malformed `GITHUB_REPOSITORY` is fixed by setting it to `<owner>/<repo>` and re-running.
