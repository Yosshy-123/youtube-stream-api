'use strict';
// Node's coverage report only counts files the test run loaded,
// so a source file no test reaches would silently drop out of
// the denominator instead of failing the gate. This test closes
// that hole statically: every file under src/ and scripts/, plus
// server.js, must be reachable through require() from the test
// files or server.js itself.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function jsFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? jsFiles(path.join(dir, entry.name))
        : /\.(js|mjs|cjs)$/i.test(entry.name)
          ? [path.join(dir, entry.name)]
          : []
    );
}

function requiresOf(file) {
  const text = fs.readFileSync(file, 'utf8');
  const found = [];
  for (const match of text.matchAll(/require\(\s*'(\.[^']*)'\s*\)/g)) {
    let resolved = path.resolve(path.dirname(file), match[1]);
    if (!/\.(js|mjs|cjs)$/i.test(resolved)) resolved += '.js';
    found.push(resolved);
  }
  return found;
}

test('every source file is reachable from the tests or server.js', () => {
  const sources = [
    path.join(root, 'server.js'),
    ...jsFiles(path.join(root, 'src')),
    ...jsFiles(path.join(root, 'scripts')),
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

test('the syntax checker collects .js, .mjs and .cjs, skipping node_modules and .git', () => {
  const os = require('os');
  const { collect } = require('../scripts/check-syntax');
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
    ]) {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), '');
    }
    const found = collect(dir)
      .map((file) => path.relative(dir, file).split(path.sep).join('/'))
      .sort();
    assert.deepEqual(found, ['a.js', 'b.mjs', 'c.cjs', 'sub/e.js']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the syntax checker accepts upper-case extensions and still catches errors', () => {
  const os = require('os');
  const { checkFile } = require('../scripts/check-syntax');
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
