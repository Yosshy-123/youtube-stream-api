'use strict';
// Verify that a pull request raises package.json's version above
// the base branch's. Usage:
//
//   node scripts/check-version-bump.js <base-package.json> <head-package.json> [author] [sender] [changed-files]
//
// changed-files, when given, is a file listing the pull request's
// changed paths, one per line.
//
// Dependabot pull requests are exempt: they only bump the
// workflows' action pins, and a version raise for that would mint
// a release of unchanged code. The exemption requires the pull
// request author to be Dependabot and either the event sender to
// be Dependabot too, or every changed file to live under
// .github/ — the second arm keeps the exemption when a maintainer
// updates the branch (which makes the sender human) while closing
// it the moment anything outside the workflows changes. A re-run
// keeps the original event payload, so it stays exempt either
// way. No other author is exempt. Even an exempt pull request
// must carry a valid semver version, and may not lower it.
const fs = require('fs');

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function parseSemver(text) {
  if (typeof text !== 'string') return null;
  const match = SEMVER_RE.exec(text);
  if (!match) return null;
  return {
    // BigInt, not Number: a core component past 2^53 must still
    // order correctly instead of rounding to its neighbour.
    core: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])],
    prerelease: match[4] ? match[4].split('.') : null,
  };
}

// Semver precedence: core first, a release outranks its
// prereleases, prerelease identifiers compare numerically when
// both numeric, ASCII otherwise, numeric below alphanumeric, and
// a shorter identifier list below a longer one it prefixes. Build
// metadata never affects precedence.
function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    if (i >= a.prerelease.length) return -1;
    if (i >= b.prerelease.length) return 1;
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function checkVersionBump(baseVersion, headVersion, author, sender, changedFiles) {
  const base = parseSemver(baseVersion);
  const head = parseSemver(headVersion);
  if (!base) return { ok: false, message: `base version is not valid semver: ${baseVersion}` };
  if (!head) return { ok: false, message: `head version is not valid semver: ${headVersion}` };
  // When the changed-file list is known it decides alone: a
  // Dependabot sender does not exempt a change that reaches
  // outside .github/ (a maintainer's push onto the branch,
  // later rebased by Dependabot, included). The sender arm is
  // only the fallback for callers that cannot list the files.
  const dependabotExempt =
    author === 'dependabot[bot]' &&
    (Array.isArray(changedFiles)
      ? changedFiles.length > 0 &&
        changedFiles.every((file) => file.startsWith('.github/'))
      : sender === 'dependabot[bot]');
  if (dependabotExempt) {
    // Exempt from raising, not from sanity: a lowered version
    // would mint no release for the code that follows it.
    if (compareSemver(head, base) < 0) {
      return {
        ok: false,
        message: `package.json version must not be lowered below the base branch (${baseVersion}); this pull request has ${headVersion}.`,
      };
    }
    return { ok: true, message: 'Dependabot pull request: version bump not required.' };
  }
  if (compareSemver(head, base) <= 0) {
    return {
      ok: false,
      message: `package.json version must be raised above the base branch (${baseVersion}); this pull request has ${headVersion}.`,
    };
  }
  return { ok: true, message: `version raised: ${baseVersion} -> ${headVersion}` };
}

if (require.main === module) {
  const [baseFile, headFile, author, sender, changedFilesFile] = process.argv.slice(2);
  try {
    const readVersion = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).version;
    const changedFiles = changedFilesFile
      ? fs.readFileSync(changedFilesFile, 'utf8').split('\n').filter(Boolean)
      : undefined;
    const result = checkVersionBump(
      readVersion(baseFile),
      readVersion(headFile),
      author,
      sender,
      changedFiles
    );
    console.log(result.message);
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    // A missing or malformed package.json fails the check with a
    // readable reason, never a stack trace and never a pass.
    console.error(`version check failed: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { parseSemver, compareSemver, checkVersionBump };
