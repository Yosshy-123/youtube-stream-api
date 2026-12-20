'use strict';
// Syntax-check every .js file in a tree, including ones no
// test loads. Usage: node scripts/check-syntax.js [root]
//
// The walk refuses node_modules, .gitmodules, any symlink,
// .mjs/.cjs/.node files, and any package.json other than the
// root one: this tree carries none of them by policy, and
// each could smuggle code past the checks or change how a
// .js file is interpreted. Names are judged without regard
// to letter case, because a case-insensitive filesystem (the
// Windows legs) and Node's own require resolve those spellings
// as the same files; .js files are collected in any case for
// the same reason. The root .git is
// not entered; a deeper .git is ordinary content. A tree with
// nothing to check is an error, not a pass: it means the root
// is not the tree this checker was pointed at.
//
// YAML under .github/ is not checked here: GitHub parses it
// itself, and an unparseable workflow simply never reports
// the required checks, so a local approximation of the YAML
// grammar would only duplicate that verdict worse.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
// Shared helpers live in check-version-bump.js (see there).
const { sanitizeForLog } = require('./check-version-bump');

function scanTree(root) {
  const jsFiles = [];
  const visit = (dir, isRoot) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new Error(`cannot read directory ${dir}: ${err.message}`);
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const shown = path.relative(root, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        throw new Error(
          `${shown} is a symlink; this tree carries no symlinks, so nothing it names can bypass the checks`
        );
      }
      const lowerName = entry.name.toLowerCase();
      if (lowerName === 'node_modules') {
        throw new Error(
          `${shown} is present; this tree has no dependencies, and node_modules content is never syntax-checked`
        );
      }
      if (lowerName === '.gitmodules') {
        throw new Error(
          `${shown} is present; this tree has no submodules, whose content would bypass the checks`
        );
      }
      if (entry.isFile() && /\.(mjs|cjs|node)$/i.test(entry.name)) {
        throw new Error(
          `${shown} is present; only .js files are syntax-checked, so this extension would bypass the checks`
        );
      }
      if (
        entry.isFile() &&
        lowerName === 'package.json' &&
        !(isRoot && entry.name === 'package.json')
      ) {
        throw new Error(
          `${shown} is present; a package.json other than the root one could change how the .js files under it are interpreted`
        );
      }
      if (entry.isDirectory()) {
        if (isRoot && entry.name === '.git') continue;
        visit(full, false);
      } else if (entry.isFile() && lowerName.endsWith('.js')) {
        jsFiles.push(full);
      }
    }
  };
  visit(root, true);
  return jsFiles.sort();
}

// vm.compileFunction parses without executing, as a function
// body: that is the shape Node loads a CommonJS .js file in,
// so a top-level return parses and import/export declarations
// or top-level await fail exactly as they would at load. It
// resolves nothing and runs nothing. First failure in the
// given order is thrown; the error keeps the position block
// (file:line, source line, caret) that Node puts at the head
// of the stack, since err.message alone carries no position.
function checkFiles(files) {
  for (const file of files) {
    let code;
    try {
      code = fs.readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(`cannot read file ${file}: ${err.message}`);
    }
    try {
      vm.compileFunction(code, [], { filename: file });
    } catch (err) {
      const head = [];
      for (const line of String(err.stack || '').split('\n')) {
        if (/^ {4}at /.test(line)) break;
        head.push(line);
      }
      const detail = head.join('\n').trim() || err.message;
      throw new Error(`syntax check failed: ${file}\n${detail}`);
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
    // One readable reason, never a stack trace. Diagnostics
    // are multi-line (file:line, source, caret) and flattening
    // them would lose the position, so each line is sanitized
    // on its own and indented: unverified text (a file name, a
    // source line) never starts a log line, so it cannot start
    // a workflow command either.
    for (const line of String(err.message).split('\n')) {
      console.error(line === '' ? '' : `  ${sanitizeForLog(line)}`);
    }
    process.exit(1);
  }
}

// Exported for the unit tests; the command above is the
// production entry.
module.exports = { scanTree, checkFiles };
