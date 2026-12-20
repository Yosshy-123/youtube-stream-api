'use strict';
// Verify a pull request raises package.json's version.
// Usage: node scripts/check-version-bump.js <base> <head>
//        [author] [changed-files]  (paths, one per line)
//
// Plain semver only: build metadata does not raise precedence
// yet would name a distinct tag.
//
// This file is the shared home of sanitizeForLog/semver: the
// version job extracts and runs it alone, so it must require
// only Node builtins. Other scripts import from here so they
// cannot drift from the copy judging pull requests.
//
// Dependabot is exempt from raising (its changes here are
// .github/ pins; a raise would mint a release of unchanged
// code), only for a non-empty changed list entirely under
// .github/. Even exempt, the version must be valid and not
// lowered.
const fs = require('node:fs');

// Escape every C0 control character (and DEL) in unverified
// log strings, so an embedded newline cannot start a
// workflow-command line and no other control can move the
// cursor or recolor the log. Printable text passes through:
// a string itself beginning with "::" is not neutralized.
function sanitizeForLog(text) {
  return text.replace(
    /[\u0000-\u001f\u007f]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

function parseSemver(text) {
  if (typeof text !== 'string') return null;
  const match = SEMVER_RE.exec(text);
  if (!match) return null;
  // Core components stay as text: a component past the safe
  // integer range would round as a Number and compare equal
  // to a different version. compareSemver orders the text.
  return {
    core: [match[1], match[2], match[3]],
    prerelease: match[4] ? match[4].split('.') : null,
  };
}

// Numeric text with no leading zeros (the grammar above
// admits none, in the core or in a numeric prerelease
// identifier) orders by length, then lexicographically —
// exact at any magnitude, where Number would round.
const compareNumericText = (x, y) =>
  x.length !== y.length ? (x.length < y.length ? -1 : 1) : x < y ? -1 : 1;

// Semver precedence, including prerelease identifier rules.
function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return compareNumericText(a.core[i], b.core[i]);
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
    if (xNumeric && yNumeric) return compareNumericText(x, y);
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function checkVersionBump(baseVersion, headVersion, author, changedFiles) {
  const base = parseSemver(baseVersion);
  const head = parseSemver(headVersion);
  if (!base) return { ok: false, message: `base version is not valid semver: ${baseVersion}` };
  if (!head) return { ok: false, message: `head version is not valid semver: ${headVersion}` };
  const dependabotExempt =
    author === 'dependabot[bot]' &&
    changedFiles &&
    changedFiles.length > 0 &&
    changedFiles.every((file) => file.startsWith('.github/'));
  if (dependabotExempt) {
    // Exempt from raising, not from sanity.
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
  const args = process.argv.slice(2);
  if (args.length < 2 || args.length > 4) {
    console.error(
      'usage: node scripts/check-version-bump.js <base> <head> [author] [changed-files]'
    );
    process.exit(1);
  }
  const [baseFile, headFile, author, changedFilesFile] = args;
  try {
    const readVersion = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).version;
    // Absent argument closes the exemption; empty string fails
    // closed on read.
    const changedFiles =
      changedFilesFile !== undefined
        ? fs.readFileSync(changedFilesFile, 'utf8').split('\n').filter(Boolean)
        : undefined;
    const result = checkVersionBump(
      readVersion(baseFile),
      readVersion(headFile),
      author,
      changedFiles
    );
    console.log(sanitizeForLog(result.message));
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    // Fail readable, never a stack trace, never a pass.
    console.error(sanitizeForLog(`version check failed: ${err.message}`));
    process.exit(1);
  }
}

module.exports = { parseSemver, compareSemver, checkVersionBump, sanitizeForLog };
