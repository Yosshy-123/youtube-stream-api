'use strict';
// Syntax-check every .js file in a tree, including ones no test loads.
//
// Only the placements this tree carries are admitted:
// .js at the root or under src/, scripts/, test/ or
// test-helpers/, with Node test-discovery names
// (test.js, test-*.js, *.test.js, *-test.js, *_test.js,
// or any .js under a test directory segment) only
// directly under test/ as *.test.js whose stem does not
// start with a dot (discovery skips a dot-leading name,
// so such a test would never run); .md at the root or
// under docs/; .yml under .github/; and at the root only
// package.json (parsed here), LICENSE, .gitignore and
// .gitattributes, in that exact spelling. Anything else could smuggle
// code or configuration past the checks or sit where no
// guard reads it; a nested .gitignore could hide files
// from git. node_modules and .gitmodules (any letter
// case), symlinks, and non-regular files are refused.
// The root .git is git's own -- directory, worktree file
// or symlink -- and is neither entered nor judged.
//
// Two names in one directory
// whose lowercased NFC forms match collide on a
// case-insensitive filesystem and are refused. Windows
// reserved device names (CON, PRN, AUX, NUL, COM1-9,
// LPT1-9, COM¹-³, LPT¹-³, CONIN$, CONOUT$, any
// extension, any letter case), names with characters
// Windows forbids
// (<>:"\|?*, C0 controls,
// DEL), and names ending in a dot or space, which
// Windows strips, cannot be checked out as written on
// the Windows legs and are refused too.
//
// YAML is not parsed here (GitHub parses it; an
// unparseable workflow reports no required checks), and
// module loading is not judged by scanning require/import
// spellings -- that would be a partial parser. The tests
// load the modules for real instead.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { boundedDetail } = require('./check-version-bump');

// The one admitted test-file form, on the repository-
// relative path; exported for the guard tests.
const TEST_FILE_RE = /^test\/(?!\.)[^/]+\.test\.js$/;

const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$/;

function readTextFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read file ${file}: ${err.message}`);
  }
}

function scanTree(root) {
  const jsFiles = [];
  const visit = (dir, segments) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new Error(`cannot read directory ${dir}: ${err.message}`);
    }
    const seen = new Map();
    for (const entry of entries) {
      if (segments.length === 0 && entry.name === '.git') continue;
      const shown = [...segments, entry.name].join('/');
      const collisionKey = entry.name.toLowerCase().normalize('NFC');
      if (seen.has(collisionKey)) {
        throw new Error(
          `${shown} collides with ${seen.get(collisionKey)} on a case-insensitive filesystem`
        );
      }
      seen.set(collisionKey, entry.name);
      const stem = entry.name.split('.')[0].replace(/ +$/, '').toUpperCase();
      if (
        WINDOWS_RESERVED_RE.test(stem) ||
        /[. ]$/.test(entry.name) ||
        /[<>:"\\|?*\u0000-\u001f\u007f]/.test(entry.name)
      ) {
        throw new Error(
          `${shown} is a Windows reserved name, carries a character Windows forbids, or ends in a dot or space, so it cannot be checked out as written on Windows`
        );
      }
      if (entry.isSymbolicLink()) {
        throw new Error(`${shown} is a symlink; this tree carries no symlinks`);
      }
      const lowerName = entry.name.toLowerCase();
      if (lowerName === 'node_modules' || lowerName === '.gitmodules') {
        throw new Error(
          `${shown} is present; this tree has no dependencies or submodules, whose content would bypass the checks`
        );
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full, [...segments, entry.name]);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(
          `${shown} is not a regular file; this tree carries only regular files and directories`
        );
      }
      const atRoot = segments.length === 0;
      const codeDir =
        atRoot || ['src', 'scripts', 'test', 'test-helpers'].includes(segments[0]);
      const admitted =
        (entry.name.endsWith('.md') && (atRoot || segments[0] === 'docs')) ||
        (entry.name.endsWith('.yml') && segments[0] === '.github') ||
        (atRoot &&
          ['LICENSE', '.gitignore', '.gitattributes'].includes(entry.name));
      if (entry.name.endsWith('.js') && codeDir) {
        const discovery =
          entry.name === 'test.js' ||
          entry.name.startsWith('test-') ||
          entry.name.endsWith('.test.js') ||
          entry.name.endsWith('-test.js') ||
          entry.name.endsWith('_test.js') ||
          segments.includes('test');
        if (discovery && !TEST_FILE_RE.test(shown)) {
          throw new Error(
            `${shown} is a Node test-discovery name outside test/*.test.js; test files live only directly under test/ as *.test.js whose stem does not start with a dot`
          );
        }
        jsFiles.push(full);
      } else if (atRoot && entry.name === 'package.json') {
        const text = readTextFile(full);
        try {
          JSON.parse(text);
        } catch (err) {
          throw new Error(`${shown} is not valid JSON: ${err.message}`);
        }
      } else if (!admitted) {
        throw new Error(
          `${shown} is present; this tree carries .js at the root or under src/, scripts/, test/ and test-helpers/ (test-discovery names only as test/*.test.js), .md at the root or under docs/, .yml under .github/, and, apart from those, only package.json, LICENSE, .gitignore and .gitattributes at the root, so this file would bypass the checks`
        );
      }
    }
  };
  visit(root, []);
  // Sorted, so the check order does not depend on the
  // order the filesystem lists a directory in.
  return jsFiles.sort();
}

// vm.compileFunction parses without executing, as a function
// body with the CommonJS wrapper's parameters: the shape
// Node loads a CommonJS .js file in, so a top-level return
// parses and import/export declarations, top-level await
// and a lexical redeclaration of a wrapper name fail, as
// they would at load. First failure in the given order is
// thrown with the compiler's own report (position block
// included for a SyntaxError).
function checkFiles(files) {
  for (const file of files) {
    const code = readTextFile(file);
    try {
      vm.compileFunction(
        code,
        ['exports', 'require', 'module', '__filename', '__dirname'],
        { filename: file });
    } catch (err) {
      throw new Error(`syntax check failed: ${file}\n${err.stack}`);
    }
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length > 1) {
    console.error('usage: node scripts/check-syntax.js [root]');
    process.exit(1);
  }
  try {
    const root = args[0] ?? '.';
    const jsFiles = scanTree(root);
    if (jsFiles.length === 0) {
      throw new Error(`no JavaScript files found under ${root}`);
    }
    checkFiles(jsFiles);
    console.log(`${jsFiles.length} JavaScript files OK`);
  } catch (err) {
    // The diagnostic (a syntax error's compiler report,
    // stack included) line by line through boundedDetail
    // keeping each line's head: a diagnostic line names
    // itself at its head -- the file and its line number,
    // the SyntaxError -- where a subprocess's verdict sits
    // at its tail, and the compiler report quotes the
    // offending source line whole, so one huge line in a
    // checked file would otherwise put a multi-megabyte
    // line in the log. The cost is the position block's
    // caret: it sits at the error column, so on a source
    // line past the cap the caret line's kept head is
    // spaces alone and the caret itself falls off; the
    // file, its line number and the SyntaxError stand.
    // Lines are indented so unverified text never starts
    // a log line. The cap is the CLI's: the thrown error
    // checkFiles and scanTree raise keeps the whole
    // report for a caller that reads it. Lines are walked
    // in place, not split into an array: one huge source
    // line is scanned by boundedDetail as it stands.
    const message = String(err.message);
    for (let start = 0; ; ) {
      const end = message.indexOf('\n', start);
      const line = end === -1 ? message.slice(start) : message.slice(start, end);
      console.error(line === '' ? '' : `  ${boundedDetail(line, 'head')}`);
      if (end === -1) break;
      start = end + 1;
    }
    process.exit(1);
  }
}

module.exports = { scanTree, checkFiles, TEST_FILE_RE };
