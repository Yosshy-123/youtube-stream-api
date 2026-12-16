'use strict';
// Syntax-check every JavaScript file in the repository —
// including files no test loads, which the coverage gate cannot
// see — with the running Node. .mjs and .cjs count too: a file
// the check does not know about is a file that can be broken
// without any job noticing.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SKIP_DIRS = new Set(['node_modules', '.git']);
const EXTENSIONS = ['.js', '.mjs', '.cjs'];

function collect(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collect(path.join(dir, entry.name), out);
    } else if (EXTENSIONS.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function checkFile(file) {
  if (/\.(js|mjs|cjs)$/.test(file)) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
    return;
  }
  // An upper-case extension is collected so it cannot slip
  // past, but node --check refuses the spelling itself; the
  // same syntax check runs over stdin with the module type
  // the extension names.
  const inputType = /\.mjs$/i.test(file) ? 'module' : 'commonjs';
  try {
    execFileSync(process.execPath, [`--input-type=${inputType}`, '--check', '-'], {
      input: fs.readFileSync(file),
      stdio: ['pipe', 'inherit', 'inherit'],
    });
  } catch (err) {
    console.error(`syntax check failed: ${file}`);
    throw err;
  }
}

if (require.main === module) {
  const files = collect(process.argv[2] || '.').sort();
  for (const file of files) checkFile(file);
  console.log(`${files.length} files OK`);
}

module.exports = { collect, checkFile };
