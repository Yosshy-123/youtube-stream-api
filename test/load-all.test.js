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
  // src/config.js is the only production environment reader. The
  // names it reads are derived in the process.env.NAME form used
  // there, the bracket forms process.env['NAME'] and
  // process.env["NAME"], and a destructuring
  // { NAME, OTHER: alias } = process.env, so a name added in any
  // of those forms fails here until the cleared list states it.
  // An alias (const env = process.env), a rest binding, and a
  // computed or template-literal name state no name in that
  // reading and are not tracked.
  const cleared = ['HTTPS_PROXY', 'https_proxy', 'PORT', 'CACHE_TTL_MS'];
  const config = fs.readFileSync(path.join(root, 'src/config.js'), 'utf8');
  const names = [];
  for (const match of config.matchAll(
    /\bprocess\.env(?:\.([A-Za-z_]\w*)|\[\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)")\s*\])/g)) {
    names.push(match[1] ?? match[2] ?? match[3]);
  }
  for (const match of config.matchAll(/\{([^{}]*)\}\s*=\s*process\.env\b/g)) {
    for (const entry of match[1].split(',')) {
      const name = /^\s*([A-Za-z_]\w*)\s*(?::|=|$)/.exec(entry);
      if (name) names.push(name[1]);
    }
  }
  assert.deepEqual([...new Set(names)].sort(), [...cleared].sort(),
    'cleared env list must match src/config.js reads');
  for (const rel of jsFiles.filter((rel) => rel.startsWith('src/') || rel === 'server.js')) {
    if (rel === 'src/config.js') continue;
    const source = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(!/\bprocess\.env\b/.test(source),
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
