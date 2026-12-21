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

There are no dependency packages, so no installation is needed (Node.js 22 or later; the coverage gate's threshold flags, however, are available only from Node.js 22.8, so `npm run test:coverage` requires 22.8 or later).

## Scripts

Development and CI scripts are not loaded when the server runs (they are included in the source).

| Script | Role |
|---|---|
| `scripts/check-syntax.js` | What `npm run check` actually runs. Syntax checks and tree validation (see below) |
| `scripts/check-version-bump.js` | Verifies that the version was bumped in a PR ([Version bump check](#version-bump-check)) |
| `scripts/create-releases.js` | Creates tags and GitHub Releases ([Release automation](#release-automation)) |

`npm run check` runs `scripts/check-syntax.js`, which does the following.

- Syntax-checks `.js` files, including tests, test helpers, and scripts. It does not execute them; it checks syntax only, with `vm.compileFunction` (excluding the root `.git/`; `.js` files under a `.git/` at a deeper level are in scope). Because `.js` is checked as CommonJS, `import`, `export`, and top-level await are errors. `.js` files are collected in any letter case (Node's `require` loads a `.JS` spelling as JavaScript). The root of the tree to check can be given as an argument (the default is the current directory; `npm run check` runs it from the package root).
- YAML under `.github/` is not validated. GitHub itself parses it, and a workflow that cannot be parsed does not report the required checks, so merging is blocked. A parse error in non-workflow YAML (`dependabot.yml`, `release.yml`) does not block merging, so read those files through yourself when changing them, because no check parses them as YAML (the textual guards pin specific lines of them, so only a syntax error breaking one of those lines is caught).
- A tree with nothing to check is an error, not a pass.
- Does not accept a tree containing `node_modules` (at any depth), `.gitmodules`, symbolic links outside the root `.git/`, `.mjs`, `.cjs`, or `.node` files, or a file named `package.json` in any letter case other than the root file spelled exactly `package.json` — so a root `PACKAGE.JSON` is not accepted either, while a directory named `package.json` is not turned away for its name and is walked like any other directory (only the contents of the root `.git/` are excluded; if the root `.git` itself is a symbolic link, that is also not accepted). These names are judged without regard to letter case, because a case-insensitive filesystem resolves those spellings as the same files.

`scripts/create-releases.js` imports shared helpers (semver
parsing/comparison and log sanitizing) from
`scripts/check-version-bump.js`, and `scripts/check-syntax.js` imports the
log sanitizer from the same file, so keeping that file self-contained
(loading only `node:fs`, as noted below) also keeps its importers free of
extra dependencies. Release subprocesses receive an allowlisted
environment plus explicit overrides, never the whole ambient environment,
so ambient `GIT_*` / `GH_*` variables cannot redirect git or gh or change their repository or configuration; each
subprocess is bounded by a 60-second timeout and a 16 MiB output cap.

In `npm test` and `npm run test:coverage`, each test is cut off at 60 seconds (`--test-timeout=60000`). CI likewise runs node directly rather than via npm scripts, with the same per-test timeout. The coverage thresholds and test timeout are duplicated in `package.json`, the CI workflow, and this document and its Japanese counterpart; change all copies together.

## Changing the Innertube client definitions

`src/clients.js` is the source of truth for fetch-route versions and the like. When changing a version, check the following.

- That the version and its accompanying details (user agent and so on) do not contradict each other
- That the route returns adaptive formats with URLs. If formats are returned but have no URLs, it cannot be used as a fallback route. Also check that the returned URLs can actually be fetched with a Range GET
- The impact on the client ID header, the device/OS/locale details, and the route's role (track-complete route, source of surround audio, and so on). Do not use a client that requires signature deciphering
- Separate what can be checked by tests (mocks) from what can only be checked against the real upstream (whether formats and URLs are actually returned, whether upstream refuses fetching), and do not treat mock success as a substitute for checking against the real upstream

## CI

The CI workflow runs on pushes to main, Pull Requests (including base retargeting), manual runs, and a weekly schedule.

| Job | Contents | Timeout |
|---|---|---|
| `test` | Runs syntax checks and tests directly with node in a 7-way matrix (Ubuntu × Node 22/24/26, Windows × Node 22/26, macOS × Node 22/26). The coverage gate (see [Local checks](#local-checks) for the thresholds) runs with coverage flags on the Ubuntu × Node 26 leg | 10 minutes |
| `all tests` | An aggregate job depending only on `test`, succeeding only when the whole matrix succeeds (the required check name is `all tests`) | 5 minutes |
| `version bump` | Pull Requests only. Verifies that the version was bumped (see below) | 5 minutes |
| `release` | Creates releases after `test` succeeds on main (see below) | 10 minutes |

CodeQL runs in a separate workflow. Its triggers are pushes to main, Pull Requests (including base retargeting), manual runs, and a weekly schedule; the target is javascript-typescript, the queries are `security-extended`, and the job timeout is 30 minutes. Its outcome is not included in the conditions for release creation.

Workflow runs are grouped by concurrency keys so superseded pull-request
checks do not pile up, while release creation runs are serialized and a
running release is not cancelled; see the workflow files for the exact
grouping. Permissions are per job: the workflows
default to `contents: read`, the `all tests` gate has no permissions, the
`version bump` job additionally reads pull requests, only the `release` job
has `contents: write`, and CodeQL additionally has `security-events: write`
and `actions: read`. The default branch is assumed to be `main`; the release
job itself only runs for `refs/heads/main`.

Manual runs can run on any branch, but release creation is only for main. Editing a Pull Request (including its title and so on) also re-runs them. Schedules run only on the default branch. The test matrix runs all legs to completion even if some legs fail.

### Required checks

The checks required for merging are the following three. These are made required not by files in the repository but by GitHub's branch protection settings. When changing a job name, update the required check name on the branch protection side at the same time.

| Check name | What it is |
|---|---|
| `all tests` | The CI workflow's aggregate job |
| `version bump` | The CI workflow's version verification job |
| `analyze (javascript-typescript)` | The CodeQL workflow's analysis job |

Other branch protection settings (requiring branches to be up to date, the number of approvals, prohibiting force pushes and deletion, and so on) are also outside the repository. When changing the settings, update this section as well.

Dependabot monitors only GitHub Actions updates, weekly. `.github/dependabot.yml` is the source of truth for its configuration, including the delay before a PR is created for a newly published version and the limit on open PRs; those numbers live in that file and are not repeated here.
For version updates, codeql-action is grouped into one PR including majors, and other Actions have minor/patch grouped and majors as individual PRs. For security updates as well, codeql-action is grouped into one PR as an init/analyze pair, and other Actions are individual PRs.

### Automatic disabling of the weekly schedule

In a public repository, if the repository has no activity for 60 days, workflows with scheduled runs are automatically disabled by GitHub. While disabled, the weekly schedules (backfilling release creation and CodeQL re-scans) do not run.

To re-enable, select the workflow in GitHub's Actions tab and click "Enable workflow" (this is required per workflow). After re-enabling, manually running the CI workflow on main backfills any uncreated releases on the spot.

## Changes and versioning

Changes are made on a branch and merged by Pull Request, and `version` in `package.json` is bumped in line with the size of the change. As a guideline, a breaking change is major, a feature addition is minor, and a fix is patch. Even for docs-, test-, or CI-only changes, a version bump is required except where the Dependabot exemption applies (when merged, a release is created). Apply labels such as `feature` and `fix` to PRs based on what they contain (for the classification, see [Release notes](#release-notes)).

### Version bump check

The PR's CI (the `version bump` job) verifies that the version is higher than on the merge-target branch, and fails if it was not bumped. It also fails when `package.json` on the merge-target branch is missing, broken, or has an invalid version, before any Dependabot exemption, so a normal pull request cannot restore it (see [Fail-closed states and recovery](#fail-closed-states-and-recovery)).

- A Dependabot PR is exempt if the changed-file list is non-empty and all changes, including rename sources, are under `.github/`. However, if the changed-file list has 3,000 or more lines, the list may have been truncated, so the exemption no longer applies and a version bump is required as usual. A pinned update with the version left unchanged introduces no new version of its own, so it creates no release for itself; releases still missing for earlier versions are created by the usual backfilling. Even under the exemption, lowering the version or an invalid version does not pass.
- The check uses `scripts/check-version-bump.js` from the merge-target branch (the PR side's copy is not used; if that file does not exist on the merge target, it fails rather than substituting the PR side's).
- Only semver without build metadata (`+build`) is valid as a version.
- A version with a prerelease component is created as a prerelease, and any other as a regular release (for the conditions for moving Latest, see [Release automation](#release-automation)).

### Pull requests that change workflows

In a PR that changes workflows, also check the diff of the check definitions themselves. When changing required check names, job or step `if` conditions, trigger filters, the permission ceiling, where tokens are passed, Action SHA pins, or `persist-credentials: false`, update the guard tests and [Required checks](#required-checks) as well.

Merging Dependabot PRs by merge commit is recommended. With squash merge, the token of workflows running on the push to main is downgraded to read-only, and release creation fails.

## Changing files and layout

The English documentation (`README.md`, `CONTRIBUTING.md`, `docs/*.md`) is the authoritative version; the Japanese documentation (`README.ja.md`, `CONTRIBUTING.ja.md`, `docs/ja/*.md`) is a translation of it. Documentation changes must update both in the same change, and if they disagree, the English text prevails.

- When adding, deleting, or renaming a module in `src/`, also update the module table in [Architecture](architecture.md#module-layout) (enforced by tests).
- Put tests in `test/*.test.js` and shared helpers in `test-helpers/`. Symbolic links, `node_modules`, `.gitmodules`, `.mjs`, `.cjs`, and `.node` files, and a file named `package.json` in any letter case other than the root file spelled exactly `package.json` are not accepted by the tree check ([Scripts](#scripts)); a directory named `package.json` is walked, not turned away for its name.
- The workflow files are `ci.yml` and `codeql.yml`. When adding one, also review the guard tests and [Required checks](#required-checks). Pin Actions by SHA, and maintain `persist-credentials: false` and the permission ceiling.
- Keep `scripts/check-version-bump.js` self-contained (it loads only `node:fs`; the check uses the copy from the merge-target branch).
- Do not add dependency packages. When changing the handling of `private`, `engines`, `files`, or `workspaces` in `package.json`, update the guard tests and this document as well.
- When updating the Node.js matrix, update at the same time the criteria for addition and removal (LTS and end of support), the lower bound of `engines`, the Node.js used in the version verification and release creation jobs, the coverage gate leg, the guard tests, this document, and [Deployment and operations](deployment.md#runtime-environment).

## CI failures and flakes

- Even when re-running only the failed job makes it green, check whether the cause of the failure was a flake (an unstable test or a transient CI-infrastructure problem). If the same test fails repeatedly, do not make a habit of re-running until it passes; fix the test or the server code.
- In re-runs of release creation, a run whose HEAD is not the current tip of main never moves Latest ([Release automation](#release-automation)). Re-run against the latest state of main.
- For CodeQL alerts, either fix them or dismiss them with a reason why they are false positives. The same handling applies to alerts newly appearing on the weekly schedule. Check them separately from Dependabot security updates.

## Release automation

When a change is merged to main, after the test matrix passes on all platforms (including the coverage gate on the Ubuntu × Node 26 leg), tags `v<version>` and GitHub Releases for all uncreated versions in the history are created automatically, in the order of their first appearance in the history.

- The same release creation also runs on manual runs of the CI workflow on main and on the weekly schedule, and release creations from pushes, manual runs, and schedules are serialized with each other (a running one is not cancelled).
- Latest is moved only by a run that could verify, after scanning the history, that the checked-out commit is the tip of main. If main advanced after verification, Latest may end up pointing at an older release, but a later run that verifies that the checked-out commit is the tip of main fixes it. A run that is not at the tip of main (an old scheduled run, a re-run, and so on) creates uncreated releases but does not move Latest.

### Release notes

Release notes are automatically generated and classified by PR labels.

| Label | Classification |
|---|---|
| `feature` / `enhancement` | Features |
| `fix` / `bug` | Fixes |
| Anything else | Other Changes |

Dependabot PRs are excluded from the notes.

Notes are generated automatically from the tag of the immediately preceding version only when the version appearing immediately before it in the history scan is lower. Otherwise (the first version in the history, or when the immediately preceding version is higher), even if there is a lower version before that one, the release is created with explicit notes rather than leaving the range to GitHub's automatic choice.

### Scan range and backfilling

The scan range for release creation is all versions `package.json` has ever had in main's first-parent history (not only the current version).

- Versions with no release, including intermediate versions, are backfilled together in the order of their first appearance in the history.
- Even if the same version appears again, the target commit remains the commit that first had that version.
- A version that never appeared in the history is not created.
- If a past commit's `package.json` is missing, broken, or has an invalid version (including build metadata), that commit is warned about and skipped. The version that decides validity is the one in `package.json` at HEAD: if that file is missing at HEAD (deleted or renamed away), broken, or has an invalid version, the run fails rather than skipping it.

### Fail-closed states and recovery

In the following states, it fails and stops (if a failure occurs during the creation loop, later versions are not created either; because Latest is read after the creation loop, the portion created before that failure remains created).

- There is a draft release with the target version's tag `v<version>`
- An existing release's prerelease flag disagrees with the version (a regular version is published as a prerelease, or vice versa)
- There is only a tag and no release (the tag list is fetched lazily at the point a version with no release is first encountered; in a run where all versions have releases, the tag list is not read, and it does not stop due to that fetch failing)
- Releases with the same tag are duplicated
- `package.json` at HEAD is missing, broken, or has an invalid version
- A published release entry does not name a tag (`tagName` is `null` or empty), or another release-list entry cannot be read
- Reading the list of existing releases fails, or, in a run where a regular version exists and HEAD is the tip of main, reading Latest fails when the highest regular version was not created in this run (including 404; if created with `--latest` in this run, it is not read back)
- When a regular version exists, verification of the checked-out commit against the tip of main fails
- The checkout is a shallow clone and the whole history cannot be scanned
- Other git/gh operational failures (reading the tag list or release list, release creation, failure of the call to move Latest, or subprocess startup failure, timeout, or output limit exceeded; a `git show` failure for a past commit is warned about and that commit is skipped)

To recover, fix the state, then manually run the CI workflow on the main branch (passing the test matrix again is a prerequisite for release creation; it is also retried on the weekly schedule). How to fix each state is as follows.

- Drafts, prerelease flags, extra tags, invalid or duplicated releases: publish, delete, fix flags, and so on on the GitHub side to bring the state in line with the version.
- Latest: check that the regular release it should point to exists, and re-attach it.
- When `package.json` at HEAD is missing, broken, or its version is invalid: re-running alone does not fix it, and a normal pull request cannot land the fix. The required `version bump` check reads `package.json` from the base branch and fails when it is missing, broken, or has an invalid version, before any Dependabot exemption. Restore it by an administrator bypass or direct push (or by temporarily relaxing branch protection), choosing either the last valid version (no new release is created for the restored commit) or a new version (a release is created for it), restore the protection, then re-run the CI workflow on main.
- For a shallow clone: set the checkout to fetch the full history (`fetch-depth: 0`), then re-run.
- For git/gh operational failures: resolve the cause, such as authentication, network, or a GitHub-side outage, then re-run.

The uncreated versions are backfilled in that run in the order of first appearance in the history. If a failure occurs partway through the creation loop, versions after the failed one are not created in that run, and the ones already created remain. Those count as existing, and only the uncreated ones are backfilled.
