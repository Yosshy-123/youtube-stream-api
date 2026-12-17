'use strict';
// Node's coverage only counts loaded files, so an unreached source
// file would silently leave the denominator. Statically, every
// file under src/, scripts/ and test-helpers/, plus server.js,
// must be reachable
// from the tests or server.js via a literal relative require().
// Reachability is not coverage (a comment/string require() counts,
// dynamic require()/import() are invisible); the thresholds remain
// the gate. Also covered: the syntax checker's file collection.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { collect, checkFile } = require('../scripts/check-syntax');

const root = path.join(__dirname, '..');

const JS_EXTENSIONS = ['.js', '.mjs', '.cjs'];
const hasJsExtension = (name) => {
  const lower = name.toLowerCase();
  return JS_EXTENSIONS.some((ext) => lower.endsWith(ext));
};

function jsFiles(dir, visited = new Set()) {
  // Follow symlinked directories, once per real path, so a
  // source tree linked into place is neither missed nor looped.
  const real = fs.realpathSync(dir);
  if (visited.has(real)) return [];
  visited.add(real);
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      return hasJsExtension(entry.name) ? [full] : [];
    }
    if (stat.isDirectory()) return jsFiles(full, visited);
    return hasJsExtension(entry.name) ? [full] : [];
  });
}

function requiresOf(file) {
  const text = fs.readFileSync(file, 'utf8');
  const found = [];
  for (const match of text.matchAll(/require\(\s*(['"`])(\.[^'"`$]*)\1\s*\)/g)) {
    let resolved = path.resolve(path.dirname(file), match[2]);
    if (!hasJsExtension(resolved)) resolved += '.js';
    found.push(resolved);
  }
  return found;
}

test('every source file is reachable from the tests or server.js', () => {
  const sources = [
    path.join(root, 'server.js'),
    ...jsFiles(path.join(root, 'src')),
    ...jsFiles(path.join(root, 'scripts')),
    ...jsFiles(path.join(root, 'test-helpers')),
  ];
  const reachable = new Set();
  const queue = [...jsFiles(path.join(root, 'test')), path.join(root, 'server.js')];
  while (queue.length > 0) {
    const file = queue.pop();
    if (reachable.has(file) || !fs.existsSync(file)) continue;
    reachable.add(file);
    queue.push(...requiresOf(file));
  }
  const unreachable = sources
    .filter((file) => !reachable.has(file))
    .map((file) => path.relative(root, file));
  assert.deepEqual(unreachable, [], `unreachable from tests: ${unreachable.join(', ')}`);
});

test('the syntax checker collects .js, .mjs and .cjs, skipping only the root node_modules and .git', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-syntax-'));
  try {
    for (const rel of [
      'a.js',
      'b.mjs',
      'c.cjs',
      'd.txt',
      'sub/e.js',
      'node_modules/f.js',
      '.git/g.js',
      // The same names deeper in the tree are repository
      // content and are collected like anything else.
      'sub/node_modules/h.js',
      'sub/.git/i.js',
    ]) {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), '');
    }
    const found = collect(dir)
      .map((file) => path.relative(dir, file).split(path.sep).join('/'))
      .sort();
    assert.deepEqual(found, ['a.js', 'b.mjs', 'c.cjs', 'sub/.git/i.js', 'sub/e.js', 'sub/node_modules/h.js']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the syntax checker accepts upper-case extensions and still catches errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-syntax-upper-'));
  try {
    const good = path.join(dir, 'good.JS');
    fs.writeFileSync(good, 'const x = 1;\n');
    checkFile(good);
    const goodModule = path.join(dir, 'good.MJS');
    fs.writeFileSync(goodModule, 'import fs from "fs";\n');
    checkFile(goodModule);
    const bad = path.join(dir, 'bad.JS');
    fs.writeFileSync(bad, 'const = ;\n');
    assert.throws(() => checkFile(bad));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('require extraction sees single, double, and backtick quotes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-scope-'));
  try {
    const file = path.join(dir, 'entry.js');
    fs.writeFileSync(
      file,
      [
        "const a = require('./a');",
        'const b = require("./b");',
        'const c = require(`./c.js`);',
        'const d = require(name);',
        'const e = require("./" + name);',
        '',
      ].join('\n')
    );
    assert.deepEqual(requiresOf(file), [
      path.join(dir, 'a.js'),
      path.join(dir, 'b.js'),
      path.join(dir, 'c.js'),
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
