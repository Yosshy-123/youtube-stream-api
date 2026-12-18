'use strict';
// Verify that a pull request raises package.json's version above
// the base branch's. Usage:
//
//   node scripts/check-version-bump.js <base-package.json> <head-package.json> [author] [changed-files]
//
// changed-files, when given, is a file listing the pull request's
// changed paths, one per line.
//
// A version is plain semver: build metadata ("1.2.0+build") is
// refused, because it does not raise precedence yet would name a
// release tag distinct from the version it duplicates. A version
// ending in ".lock" (any letter case) is refused too: the release
// tag "v<version>" would end in ".lock", which git reserves for
// ref lock files and refuses as a ref name. Versions longer than
// 249 characters are refused as well: the tag adds the "v" prefix
// and git's lock file adds ".lock", and 249 + 1 + 5 stays inside
// the 255-byte single path component common filesystems allow,
// so every accepted version names a tag that can actually be
// created and locked.
//
// This file is also the shared home of the helpers the other
// scripts need (sanitizeForLog, stripBom, semver): the version
// job extracts this one file from the base branch and runs it
// alone, so it must not require anything but Node builtins —
// a sibling module would not be there. The other scripts
// import the shared helpers from here instead, so they cannot
// drift from the copy that judges pull requests.
//
// Dependabot pull requests are exempt from raising the version:
// Dependabot here only updates the GitHub Actions pins under
// .github/, and a raise for that would mint a release of
// unchanged code. The author must be Dependabot, and the
// changed-file list decides: the exemption holds only for a
// non-empty list whose every path, after normalization, lives
// under .github/, so an empty or absent list, or a maintainer
// commit reaching outside .github/, closes it. Even an exempt
// pull request must carry a valid version, and may not lower it.
const fs = require('node:fs');

const MAX_VERSION_LENGTH = 249;

// A UTF-8 BOM is an editor artifact, not content: drop the one
// leading BOM, if any. A second one is content and stays.
function stripBom(text) {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

// Escape C0/C1/DEL control characters (tab becomes a space) in
// unverified strings headed for the workflow log, so embedded
// newlines or terminal escapes cannot start a line of their own
// — a line starting with "::" would be a workflow command. The
// scope is only those controls: printable text, "::" included,
// and other Unicode separators pass through unchanged, so a
// string that itself begins with "::" is not neutralized.
function sanitizeForLog(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, (ch) =>
    ch === '\t' ? ' ' : `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

function parseSemver(text) {
  if (typeof text !== 'string' || text.length > MAX_VERSION_LENGTH) return null;
  if (text.toLowerCase().endsWith('.lock')) return null;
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
// a shorter identifier list below a longer one it prefixes.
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

// Normalize a changed-file path before judging it, so
// ".github/../x" does not pass as workflow-only for its prefix.
// Tolerant of spellings that resolve inside the repository:
// empty and "." segments collapse, and ".." pops a segment, so
// "x/../.github/y" and ".github//y" normalize under .github/.
// Only a non-string or empty path, a backslash or NUL, a leading
// "/", or a ".." escaping the root returns null (closing the
// exemption); a path resolving to the root itself returns "".
function normalizeChangedPath(file) {
  if (typeof file !== 'string' || file === '') return null;
  if (file.includes('\\') || file.includes('\0') || file.startsWith('/')) return null;
  const segments = [];
  for (const segment of file.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

function isUnderGithubDir(file) {
  const normalized = normalizeChangedPath(file);
  return normalized !== null && normalized.startsWith('.github/');
}

function checkVersionBump(baseVersion, headVersion, author, changedFiles) {
  const base = parseSemver(baseVersion);
  const head = parseSemver(headVersion);
  if (!base) return { ok: false, message: `base version is not valid semver: ${baseVersion}` };
  if (!head) return { ok: false, message: `head version is not valid semver: ${headVersion}` };
  const dependabotExempt =
    author === 'dependabot[bot]' &&
    Array.isArray(changedFiles) &&
    changedFiles.length > 0 &&
    changedFiles.every(isUnderGithubDir);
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
  const args = process.argv.slice(2);
  const [baseFile, headFile, author, changedFilesFile] = args;
  try {
    // An argument past the documented four is a caller error,
    // not something to silently ignore: it usually means the
    // arguments shifted and the ones being judged are not the
    // ones the caller meant.
    if (args.length > 4) {
      throw new Error(
        'usage: node scripts/check-version-bump.js <base-package.json> <head-package.json> [author] [changed-files]'
      );
    }
    const readText = (file) => stripBom(fs.readFileSync(file, 'utf8'));
    const readVersion = (file) => JSON.parse(readText(file)).version;
    // An absent changed-files argument closes the exemption;
    // an empty-string argument names no file, and reading it
    // fails closed.
    const changedFiles =
      changedFilesFile !== undefined
        ? readText(changedFilesFile)
            .split('\n')
            .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
            .filter(Boolean)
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
    // A missing or malformed package.json fails the check with a
    // readable reason, never a stack trace and never a pass.
    console.error(sanitizeForLog(`version check failed: ${err.message}`));
    process.exit(1);
  }
}

module.exports = { parseSemver, compareSemver, checkVersionBump, sanitizeForLog, stripBom };
