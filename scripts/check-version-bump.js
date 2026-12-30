'use strict';
// Verify a pull request raises package.json's version.
// Plain semver only: build metadata does not raise precedence
// yet would name a distinct tag.
//
// This file is the shared home of sanitizeForLog/semver: the
// version job extracts and runs it alone, so it must require
// only Node builtins. Other scripts import from here, so a
// tree carries one copy of each helper.
//
// Dependabot is exempt from raising (its changes here are
// .github/ pins; a raise would mint a release of unchanged
// code), only for a non-empty, complete changed list
// entirely under .github/. The changed-files API returns
// at most 3000 files however they are paged, and renames
// list both paths, so a list of 3000 or more lines may be
// truncated (or merely rename-inflated) and is never
// complete enough to exempt. That judgment lives here,
// in the copy extracted from the base branch, not in the
// workflow shell that fetches the list. Even exempt, the
// version must be valid and not lowered.
const fs = require('node:fs');

// Escape C0/C1 controls (and DEL), the Unicode
// line/paragraph separators, the combining grapheme
// joiner, and every Unicode format character (category
// Cf) in unverified log strings, so embedded text cannot
// start a new log line, move the cursor, recolor the log,
// or reorder what a reader sees (log spoofing). Printable
// text passes through unchanged, including a leading
// "::": callers must not place unverified text at the
// start of a line.
function sanitizeForLog(text) {
  return text.replace(
    /[\u0000-\u001f\u007f-\u009f\u034f\u2028\u2029\p{Cf}]/gu,
    (ch) => {
      const cp = ch.codePointAt(0);
      return cp > 0xffff
        ? `\\u{${cp.toString(16)}}`
        : `\\u${cp.toString(16).padStart(4, '0')}`;
    }
  );
}

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

function parseSemver(text) {
  if (typeof text !== 'string') return null;
  const match = SEMVER_RE.exec(text);
  if (!match) return null;
  // A numeric component past the safe integer range would
  // round as a Number and compare equal to a different
  // version, so it is not a valid version here at all.
  const core = [Number(match[1]), Number(match[2]), Number(match[3])];
  const prerelease = match[4] ? match[4].split('.') : null;
  const numeric = [...core, ...(prerelease ?? []).filter((id) => /^\d+$/.test(id)).map(Number)];
  if (numeric.some((value) => value > Number.MAX_SAFE_INTEGER)) return null;
  return { core, prerelease };
}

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

function checkVersionBump(baseVersion, headVersion, author, changedFiles) {
  const base = parseSemver(baseVersion);
  const head = parseSemver(headVersion);
  // The values themselves are not echoed: an invalid (or
  // valid but arbitrarily long prerelease) version string
  // from a pull request would otherwise land in the CI log
  // unbounded. The value is in package.json itself.
  if (!base) return { ok: false, message: 'base version is not valid semver.' };
  if (!head) return { ok: false, message: 'head version is not valid semver.' };
  // Every path must sit under .github/ as spelled. A
  // carriage return (a CRLF changed-file list) is not part
  // of any path GitHub reports, so it closes the exemption
  // instead of riding the prefix. The list is the API's
  // changed-file names -- git tree paths, whose components
  // are never dot segments -- so the spelled prefix is the
  // whole judgment and no normalization stands behind it
  // for a shape that list cannot carry.
  const dependabotExempt =
    author === 'dependabot[bot]' &&
    changedFiles?.length > 0 &&
    changedFiles.length < 3000 &&
    changedFiles.every(
      (file) => file.startsWith('.github/') && !file.includes('\r')
    );
  const comparison = compareSemver(head, base);
  if (comparison < 0 || (!dependabotExempt && comparison === 0)) {
    return {
      ok: false,
      message: `package.json version must ${dependabotExempt ? 'not be lowered below' : 'be raised above'} the base branch version.`,
    };
  }
  if (dependabotExempt && comparison === 0) {
    return { ok: true, message: 'Dependabot pull request: version bump not required.' };
  }
  return { ok: true, message: 'version raised.' };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length < 2 || args.length > 4) {
    console.error(
      'usage: node scripts/check-version-bump.js <base-package.json> <head-package.json> [author] [changed-files-file]'
    );
    process.exit(1);
  }
  const [baseFile, headFile, author, changedFilesFile] = args;
  try {
    const readVersion = (file) => {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8')).version;
      } catch (err) {
        throw new Error(`cannot read version from ${file}: ${err.message}`);
      }
    };
    // Absent argument closes the exemption; empty string fails
    // closed on read.
    let changedFiles;
    if (changedFilesFile !== undefined) {
      try {
        changedFiles = fs.readFileSync(changedFilesFile, 'utf8').split('\n').filter(Boolean);
      } catch (err) {
        throw new Error(`cannot read changed files from ${changedFilesFile}: ${err.message}`);
      }
    }
    const result = checkVersionBump(
      readVersion(baseFile),
      readVersion(headFile),
      author,
      changedFiles
    );
    (result.ok ? console.log : console.error)(sanitizeForLog(result.message));
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.error(sanitizeForLog(`version check failed: ${err.message}`));
    process.exit(1);
  }
}

module.exports = { parseSemver, compareSemver, checkVersionBump, sanitizeForLog };
