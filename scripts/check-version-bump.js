'use strict';
// Verify that a pull request raises package.json's version above
// the base branch's. Usage:
//
//   node scripts/check-version-bump.js <base-package.json> <head-package.json> [author] [sender]
//
// Dependabot pull requests are exempt: they only bump the
// workflows' action pins, and a version raise for that would mint
// a release of unchanged code. The exemption requires both the
// pull request author and the event sender to be Dependabot: a
// re-run keeps the original event payload, so it stays exempt,
// while a human pushing onto the branch or reopening the pull
// request loses the exemption. No other author is exempt.
const fs = require('fs');

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function parseSemver(text) {
  const match = SEMVER_RE.exec(text);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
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
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function checkVersionBump(baseVersion, headVersion, author, sender) {
  if (author === 'dependabot[bot]' && sender === 'dependabot[bot]') {
    return { ok: true, message: 'Dependabot pull request: version bump not required.' };
  }
  const base = parseSemver(baseVersion);
  const head = parseSemver(headVersion);
  if (!base) return { ok: false, message: `base version is not valid semver: ${baseVersion}` };
  if (!head) return { ok: false, message: `head version is not valid semver: ${headVersion}` };
  if (compareSemver(head, base) <= 0) {
    return {
      ok: false,
      message: `package.json version must be raised above the base branch (${baseVersion}); this pull request has ${headVersion}.`,
    };
  }
  return { ok: true, message: `version raised: ${baseVersion} -> ${headVersion}` };
}

if (require.main === module) {
  const [baseFile, headFile, author, sender] = process.argv.slice(2);
  const readVersion = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).version;
  const result = checkVersionBump(readVersion(baseFile), readVersion(headFile), author, sender);
  console.log(result.message);
  process.exit(result.ok ? 0 : 1);
}

module.exports = { parseSemver, compareSemver, checkVersionBump };
