'use strict';
// Every module outside test/ except server.js loads for real, so
// coverage includes files no other test happens to load and module
// resolution is judged by Node's loader. server.js listens when
// required; the boot test loads it in-process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scanTree } = require('../scripts/check-syntax');

const root = path.join(__dirname, '..');
// The syntax checker's scan is the one tree walk that
// collects JavaScript; this test loads what it admits
// outside test/.
const jsFiles = scanTree(root).map((file) =>
  path.relative(root, file).split(path.sep).join('/'));

test('every module outside test/ except server.js loads', () => {
  // src/config.js is the only production environment reader, in the
  // exact process.env.NAME form used there. Other spellings are not
  // tracked; if one is introduced and matters, add one case then.
  const cleared = ['HTTPS_PROXY', 'https_proxy', 'PORT', 'CACHE_TTL_MS'];
  const config = fs.readFileSync(path.join(root, 'src/config.js'), 'utf8');
  const names = [...config.matchAll(/\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g)]
    .map((match) => match[1]);
  assert.deepEqual([...new Set(names)].sort(), [...cleared].sort(),
    'cleared env list must match src/config.js reads');
  for (const rel of jsFiles.filter((rel) => rel.startsWith('src/') || rel === 'server.js')) {
    if (rel === 'src/config.js') continue;
    const source = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(!/\bprocess\.env\.[A-Za-z_]/.test(source),
      `${rel} must not read the environment`);
  }
  // Deleted, not restored: this file keeps its one test, so
  // no later test here inherits the cleared environment.
  for (const key of cleared) delete process.env[key];

  const modules = jsFiles.filter((rel) => rel !== 'server.js' && !rel.startsWith('test/'));
  for (const dir of ['src', 'scripts', 'test-helpers']) {
    assert.ok(modules.some((rel) => rel.startsWith(`${dir}/`)),
      `no module from ${dir}/ is loaded`);
  }
  for (const rel of modules) {
    try {
      require(path.join(root, rel));
    } catch (err) {
      assert.fail(`${rel} does not load: ${err.message}`);
    }
  }
});
