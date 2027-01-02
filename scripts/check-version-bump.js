'use strict';
// Verify a pull request raises package.json's version.
// Plain semver only: build metadata does not raise precedence
// yet would name a distinct tag.
//
// This file is the shared home of sanitizeForLog,
// boundedDetail and semver: the version job extracts and
// runs it alone, so it must require only Node builtins.
// Other scripts import from here, so a tree carries one
// copy of each helper.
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
// or reorder what a reader sees with a format character
// (log spoofing). That is the whole claim: other
// characters, printable or not, pass through unchanged,
// a leading "::" included, so callers must not place
// unverified text at the start of a line.
const SANITIZE_RE = /[\u0000-\u001f\u007f-\u009f\u034f\u2028\u2029\p{Cf}]/gu;
const SANITIZED_CHAR_RE = /^[\u0000-\u001f\u007f-\u009f\u034f\u2028\u2029\p{Cf}]$/u;

function escapeForLog(ch) {
  const cp = ch.codePointAt(0);
  return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
}

function sanitizeForLog(text) {
  return text.replace(SANITIZE_RE, escapeForLog);
}

// External detail quoted into a thrown error, a log line
// or a CLI diagnostic is sanitized first and then capped
// at 256 UTF-16 code units of that sanitized text (a
// design choice): the detail can run to a subprocess's
// buffer limit or an argv path's length, and one
// multi-megabyte log line stalls log ingestion. The cap
// and the full length stated after a cut both count the
// sanitized text, so the quoted copy itself never runs
// past the cap however much escaping expanded the detail,
// and the truncation is stated, never silent. The tail
// is kept by default, where a subprocess's own verdict
// sits; a diagnostic that names itself at its head (a
// compiler report line, this CLI's failure prefix) keeps
// the head instead. A surrogate pair the cut would split
// drops its orphaned half instead of quoting a lone
// surrogate the log would only garble; a lone surrogate
// the detail itself states is quoted as stated. Values
// used as identity or argv stay exact; only the quoted
// copy is capped. src/route.js's log quote is a different
// shape: it caps the stated value before escaping, so
// its escaped quote can run past its cap.
// The sanitized copy of the whole detail is never built
// (escaping expands it severalfold before the cap could
// cut it): one scan counts the sanitized length, and past
// the cap a second collects only the kept window -- the
// cap plus the code unit past the cut judging a split pair.
function boundedDetail(detail, keep = 'tail') {
  if (keep !== 'head' && keep !== 'tail') {
    throw new TypeError(`boundedDetail keep must be 'head' or 'tail', not ${keep}`);
  }
  const sanitizedLength = (ch) =>
    SANITIZED_CHAR_RE.test(ch)
      ? (ch.codePointAt(0) > 0xffff ? ch.codePointAt(0).toString(16).length + 4 : 6)
      : ch.length;
  let total = 0;
  for (const ch of detail) total += sanitizedLength(ch);
  if (total <= 256) return sanitizeForLog(detail);
  const start = keep === 'head' ? 0 : total - 257;
  const pieces = [];
  let pos = 0;
  for (const ch of detail) {
    const length = sanitizedLength(ch);
    const next = pos + length;
    if (next > start && pos < start + 257) {
      const piece = SANITIZED_CHAR_RE.test(ch) ? escapeForLog(ch) : ch;
      pieces.push(piece.slice(Math.max(0, start - pos), start + 257 - pos));
    }
    pos = next;
    if (pos >= start + 257) break;
  }
  const window = pieces.join('');
  let kept;
  if (keep === 'head') {
    kept = window.slice(0, 256);
    if (/[\uD800-\uDBFF]$/.test(kept) && /^[\uDC00-\uDFFF]/.test(window[256])) {
      kept = kept.slice(0, -1);
    }
  } else {
    kept = window.slice(1);
    if (/^[\uDC00-\uDFFF]/.test(kept) && /[\uD800-\uDBFF]/.test(window[0])) {
      kept = kept.slice(1);
    }
  }
  return `${kept} [${total} chars total]`;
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
    // The diagnostic names itself at its head -- the
    // failure prefix and the file it could not read --
    // while its tail is the underlying error quoting that
    // same file again, so the head is kept and the full
    // sanitized length stated (boundedDetail): a file
    // argument of argv length cannot put a multi-megabyte
    // line in the log.
    console.error(
      boundedDetail(`version check failed: ${err.message}`, 'head')
    );
    process.exit(1);
  }
}

module.exports = {
  parseSemver,
  compareSemver,
  checkVersionBump,
  sanitizeForLog,
  boundedDetail,
};
