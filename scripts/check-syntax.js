'use strict';
// Syntax-check the .js files in a tree — including files no
// test loads, which the coverage gate cannot see — with the
// running Node. Symlinks are not followed: a package tree
// refuses them outright (below), and outside one they are not
// tree content. The root's own node_modules/.git are never
// entered; the same names deeper in the tree are ordinary
// collected content (a package tree refuses a deeper
// node_modules outright, below).
//
// A tree whose root carries a package.json is refused outright
// when it carries a node_modules entry, a .gitmodules file, or
// any symlink outside .git/ (see checkTreeGuards): this repository has no
// dependencies and no submodules, and each of those is a way to
// smuggle code past the syntax check, the coverage gate, or
// both -- node_modules at the root is never entered above, a
// submodule's tree is not this tree's content, and a symlink
// can point at either. In a CI checkout their presence is
// exactly their being tracked; a local tree carrying them
// fails the same way, with the offending path named. The
// package.json judgement is by lstat, so a broken symlink or a
// directory spelled package.json still binds the guards.
//
// YAML is checked only under .github/, and only minimally: no
// tab characters, no duplicate keys at any nesting level
// (plain, quoted — escapes decoded — numeric and merge keys),
// the top-level keys
// each classified kind cannot work without (see
// requiredYamlKeys), and the block structure of the release
// notes categories. That is not a YAML parser — it catches the
// edits that silently break workflows, Dependabot, and release
// notes, nothing more. Block style is assumed: flow mappings
// and sequences are not understood beyond a key's inline value,
// a wrapped plain scalar whose continuation looks like a key
// can be misread, and exotic key spellings (explicit "?" keys,
// anchors, tags, timestamps) are read as scalars, so duplicates
// among those are not caught.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
// The shared helpers live in check-version-bump.js (see its
// header for why) and are imported here and by
// create-releases.js, so the scripts cannot drift.
const { sanitizeForLog, stripBom } = require('./check-version-bump');

const SKIP_DIRS = new Set(['node_modules', '.git']);
// One syntax check is a local Node invocation; a minute bounds
// it so a pathological file cannot hang the whole check.
const CHECK_FILE_TIMEOUT_MS = 60 * 1000;
// Syntax checks are independent Node invocations; run a bounded
// number at once instead of paying each spawn serially. The
// bound keeps a many-core machine from forking a process per
// file, and the first failure in file order is the one
// reported, so parallelism changes no verdict.
const CHECK_CONCURRENCY = Math.max(1, Math.min(8, os.availableParallelism()));

const YAML_EXTENSIONS = ['.yml', '.yaml'];

const hasExtension = (name, extensions) =>
  extensions.some((ext) => name.endsWith(ext));

// A directory failure as one readable error, with the original
// error code kept: callers judge missing-versus-unreadable by
// code, never by matching the message text.
function cannotReadDirectory(dir, err) {
  const error = new Error(`cannot read directory ${dir}: ${err.message}`);
  error.code = err.code;
  return error;
}

// Walk a tree collecting files whose name matches. Symlinks are
// not followed. skipRootDirs skips node_modules/.git at the
// walk's root only (see the header).
function walk(dir, extensions, out, skipRootDirs) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw cannotReadDirectory(dir, err);
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!(skipRootDirs && SKIP_DIRS.has(entry.name))) {
        walk(full, extensions, out, false);
      }
    } else if (entry.isFile() && hasExtension(entry.name, extensions)) {
      out.push(full);
    }
  }
  return out;
}

function collect(dir) {
  return walk(dir, ['.js'], [], true);
}

function collectYaml(root) {
  const githubDir = path.join(root, '.github');
  let stat;
  try {
    stat = fs.lstatSync(githubDir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw cannotReadDirectory(githubDir, err);
  }
  // A symlinked .github is not followed (see the header); in a
  // package tree the tree guards refuse it before this runs.
  if (stat.isSymbolicLink()) return [];
  return walk(githubDir, YAML_EXTENSIONS, [], false);
}

const syntaxCheckError = (file, err) => {
  const detail = err.stderr ? err.stderr.toString('utf8').trim() : err.message;
  return new Error(`syntax check failed: ${file}${detail ? `\n${detail}` : ''}`);
};

const checkFileAsync = (file) =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--check', file],
      {
        maxBuffer: 16 * 1024 * 1024,
        timeout: CHECK_FILE_TIMEOUT_MS,
      },
      (err) => (err ? reject(syntaxCheckError(file, err)) : resolve())
    );
  });

// Check every file, CHECK_CONCURRENCY at a time. Every file is
// checked even when one fails, and the first failure in the
// given order is thrown, so the reported error is the same
// one a serial run would report.
async function checkFiles(files) {
  const errors = new Array(files.length);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const index = next++;
      try {
        await checkFileAsync(files[index]);
      } catch (err) {
        errors[index] = err;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CHECK_CONCURRENCY, files.length) }, worker)
  );
  const first = errors.find(Boolean);
  if (first) throw first;
}

// Refuse a package tree carrying a node_modules entry, a
// .gitmodules file, or any symlink, at any depth (rationale
// in the header). The walk is by lstat and never follows a
// link; a .git directory is the one tree not entered, since
// its contents are git's own (hooks, worktree links) and not
// repository content a checkout materializes. Entries are
// visited in name order so the named offender is stable.
function checkTreeGuards(root) {
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw cannotReadDirectory(dir, err);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const shown = path.relative(root, full).split(path.sep).join('/');
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch (err) {
        throw new Error(`cannot read file ${full}: ${err.message}`);
      }
      if (stat.isSymbolicLink()) {
        throw new Error(
          `${shown} is a symlink; this tree carries no symlinks, so nothing it names can bypass the checks`
        );
      }
      if (entry.name === 'node_modules') {
        throw new Error(
          `${shown} is present; this tree has no dependencies, and node_modules content is never syntax-checked`
        );
      }
      if (entry.name === '.gitmodules') {
        throw new Error(
          `${shown} is present; this tree has no submodules, whose content would bypass the checks`
        );
      }
      if (stat.isDirectory() && entry.name !== '.git') visit(full);
    }
  };
  visit(root);
}

// Classification is by the path relative to the root's
// .github/, not exact location and never the root's own
// spelling: any "workflows" segment below .github/ makes a
// workflow, and the Dependabot / release kinds match by
// basename anywhere under .github/. Anything else only has to
// look like a mapping.
function yamlKind(relativePath) {
  const segments = relativePath.split(/[\\/]/).filter((s) => s !== '' && s !== '.');
  const base = (segments[segments.length - 1] || '').toLowerCase();
  if (segments.includes('workflows')) return 'workflow';
  if (base === 'dependabot.yml' || base === 'dependabot.yaml') return 'dependabot';
  if (base === 'release.yml' || base === 'release.yaml') return 'release';
  return null;
}

// The top-level keys each classified kind cannot work without.
function requiredYamlKeys(relativePath) {
  const kind = yamlKind(relativePath);
  if (kind === 'workflow') return ['name', 'on', 'jobs'];
  if (kind === 'dependabot') return ['version', 'updates'];
  if (kind === 'release') return ['changelog'];
  return [];
}

// One content line of block-style YAML, or null for a blank or
// comment line: its indent, whether it opens a sequence item,
// the mapping key it carries (null for a scalar), and the key's
// inline value. A key is a plain token, a number (matrix legs
// are keyed by version numbers often enough), a quoted string,
// or the merge key; anything more exotic is read as a scalar.
const YAML_KEY_RE =
  /^([A-Za-z_][A-Za-z0-9_-]*|-?\d+(?:\.\d+)*(?:[eE][+-]?\d+)?|"(?:\\.|[^"\\])+"|'(?:[^']|'')+'|<<)\s*:(?:\s+(.*))?$/;

// A quoted key's spelling decoded to the key it names: in
// single quotes a doubled '' is one quote and nothing else is
// an escape; in double quotes the YAML escape sequences decode
// (\" and \\ included, \x/\u/\U by code point). An unknown
// escape is left spelled as written: the file is not valid
// YAML either way, and guessing a decoding could invent a
// duplicate that is not there. Quoted inline values decode the
// same way, so a title spelled two ways is one title.
const YAML_DOUBLE_ESCAPES = {
  0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n',
  v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"',
  '/': '/', '\\': '\\', N: '\u0085', _: '\u00a0',
  L: '\u2028', P: '\u2029',
};
function decodeYamlQuoted(raw) {
  if (raw.startsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
  return raw
    .slice(1, -1)
    .replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (match, esc) => {
      if (esc.length > 1) {
        const codePoint = parseInt(esc.slice(1), 16);
        return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
      }
      return esc in YAML_DOUBLE_ESCAPES ? YAML_DOUBLE_ESCAPES[esc] : match;
    });
}

// A block-scalar header on its own: | or >, with the chomping
// (+/-) and indentation (1-9) indicators in either order
// ("|-2" and "|2-" alike), and an optional trailing comment.
const BLOCK_SCALAR_RE = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?\s*(#.*)?$/;

function parseYamlLine(line) {
  const indent = /^ */.exec(line)[0].length;
  const rest = line.slice(indent);
  if (rest.trim() === '' || rest.startsWith('#')) return null;
  const item = /^-( +)(.*)$/.exec(rest);
  const seqItem = rest === '-' || item !== null;
  const content = rest === '-' ? '' : item ? item[2] : rest;
  const contentIndent = seqItem ? indent + 1 + (item ? item[1].length : 1) : indent;
  const keyMatch = YAML_KEY_RE.exec(content);
  const rawKey = keyMatch ? keyMatch[1] : null;
  return {
    indent,
    seqItem,
    content,
    contentIndent,
    // A quoted key's quotes are spelling, not name: "runs-on",
    // 'runs-on' and runs-on are the same key, escapes included.
    key:
      rawKey !== null && (rawKey.startsWith('"') || rawKey.startsWith("'"))
        ? decodeYamlQuoted(rawKey)
        : rawKey,
    value: keyMatch && keyMatch[2] !== undefined ? keyMatch[2].trim() : '',
  };
}

// An inline value with any trailing comment removed and quotes
// stripped; a block-scalar indicator or a comment alone counts
// as no inline value.
function inlineYamlValue(value) {
  if (value.startsWith('|') || value.startsWith('>') || value.startsWith('#')) return '';
  const quoted = /^("(?:\\.|[^"\\])*")|^('(?:[^']|'')*')/.exec(value);
  if (quoted) return decodeYamlQuoted(quoted[1] !== undefined ? quoted[1] : quoted[2]);
  return value.split(/\s+#/)[0].trim();
}

// The release notes categories must be a non-empty block list
// whose items each carry a title and a non-empty labels list:
// a renamed or emptied categories key, or an item missing
// either half, silently ungroups the generated notes instead
// of failing anywhere. Duplicate titles are refused too; two
// categories with one heading is never the intent. Entries are
// validateYaml's structural lines, so block-scalar content —
// however category-shaped — never reaches this check. An inline
// value on changelog/categories/labels ("changelog: foo" with a
// nested block under it is not even valid YAML) is refused
// rather than read as the block it precedes.
function validateReleaseCategories(entries, file) {
  const fail = (detail) => {
    throw new Error(`${file}: changelog.categories ${detail}`);
  };
  const changelogAt = entries.findIndex((e) => e.contentIndent === 0 && e.key === 'changelog');
  if (changelogAt === -1 || inlineYamlValue(entries[changelogAt].value) !== '') {
    fail('must be a non-empty list');
  }
  const block = [];
  for (const entry of entries.slice(changelogAt + 1)) {
    if (entry.contentIndent === 0 && !entry.seqItem) break;
    block.push(entry);
  }
  if (block.length === 0) fail('must be a non-empty list');
  const childIndent = block[0].contentIndent;
  const categoriesAt = block.findIndex(
    (e) => e.contentIndent === childIndent && e.key === 'categories'
  );
  if (categoriesAt === -1 || inlineYamlValue(block[categoriesAt].value) !== '') {
    fail('must be a non-empty list');
  }
  const list = [];
  for (const entry of block.slice(categoriesAt + 1)) {
    if (entry.contentIndent <= childIndent && !entry.seqItem) break;
    list.push(entry);
  }
  if (list.length === 0 || !list[0].seqItem) fail('must be a non-empty list');
  const itemIndent = list[0].indent;
  const items = [];
  for (const entry of list) {
    if (entry.seqItem && entry.indent === itemIndent) items.push([entry]);
    else items[items.length - 1].push(entry);
  }
  const titles = new Set();
  items.forEach((item, index) => {
    const keyIndent = item[0].contentIndent;
    const title = item.find((e) => e.contentIndent === keyIndent && e.key === 'title');
    const titleText = title ? inlineYamlValue(title.value) : '';
    if (titleText === '') fail(`category ${index + 1} must have a title`);
    if (titles.has(titleText)) fail(`has a duplicate category title "${titleText}"`);
    titles.add(titleText);
    const labelsAt = item.findIndex(
      (e) => e.contentIndent === keyIndent && e.key === 'labels'
    );
    if (labelsAt === -1 || inlineYamlValue(item[labelsAt].value) !== '') {
      fail(`category "${titleText}" must have a non-empty labels list`);
    }
    // The labels list ends at the next sibling key: an empty
    // labels must not borrow a following key's list.
    const labels = [];
    for (const entry of item.slice(labelsAt + 1)) {
      if (entry.contentIndent <= keyIndent && !entry.seqItem) break;
      labels.push(entry);
    }
    if (
      labels.length === 0 ||
      labels.some(
        (e) =>
          !e.seqItem ||
          e.key !== null ||
          inlineYamlValue(e.content) === '' ||
          e.content === '-' ||
          e.content.startsWith('- ') ||
          e.content.startsWith('[') ||
          e.content.startsWith('{')
      )
    ) {
      fail(`category "${titleText}" must have a non-empty labels list`);
    }
  });
}

// `file` names the file in messages; classification judges
// classificationPath, the path relative to the root's .github/
// (see yamlKind). Direct callers may pass a .github/-relative
// spelling as the file and omit it.
function validateYaml(text, file, classificationPath = file) {
  if (text.trim() === '') throw new Error(`${file}: file is empty`);
  const lines = text.split(/\r?\n/);
  const topKeys = [];
  // Structural entries only (no blanks, comments, or block
  // scalar content), for the release-categories check.
  const entries = [];
  // Mapping scopes by key indent, innermost last. A plain key
  // closes every deeper scope; a sequence item that opens a
  // mapping closes scopes at its own key indent too, so the
  // same key in the next item is a new mapping, not a
  // duplicate — while a repeated key inside one item is.
  const scopes = [];
  let blockScalarIndent = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // YAML forbids tabs for indentation; in these files a tab
    // anywhere is an editing accident, so refuse them all
    // rather than guess which ones a parser would tolerate.
    if (line.includes('\t')) {
      throw new Error(`${file}:${i + 1}: tab character is not allowed in YAML`);
    }
    if (blockScalarIndent !== null) {
      const indent = /^ */.exec(line)[0].length;
      // Block scalar content (a workflow run script, say) is
      // not YAML structure, however key-like its lines look.
      if (line.trim() === '' || indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    const entry = parseYamlLine(line);
    if (entry === null) continue;
    entries.push(entry);
    if (entry.seqItem) {
      const limit = entry.key === null ? entry.indent + 1 : entry.contentIndent;
      while (scopes.length > 0 && scopes[scopes.length - 1].indent >= limit) scopes.pop();
    } else {
      while (scopes.length > 0 && scopes[scopes.length - 1].indent > entry.contentIndent) {
        scopes.pop();
      }
    }
    if (entry.key === null) {
      // A sequence item can itself be a block scalar ("- |"):
      // its content lines are scalar text, not structure.
      if (entry.seqItem && BLOCK_SCALAR_RE.test(entry.content)) {
        blockScalarIndent = entry.indent;
      }
      continue;
    }
    const top = scopes[scopes.length - 1];
    if (top && top.indent === entry.contentIndent) {
      if (top.keys.has(entry.key)) {
        throw new Error(
          `${file}:${i + 1}: duplicate ${entry.contentIndent === 0 ? 'top-level ' : ''}key "${entry.key}"`
        );
      }
      top.keys.add(entry.key);
    } else {
      scopes.push({ indent: entry.contentIndent, keys: new Set([entry.key]) });
    }
    if (entry.contentIndent === 0 && !entry.seqItem) topKeys.push(entry.key);
    if (BLOCK_SCALAR_RE.test(entry.value)) {
      // The scalar's content is indented past the key, not past
      // the sequence dash: for "- run: |" the sibling keys sit
      // at the key's indent, and judging by the dash would
      // swallow them — duplicates included — as script text.
      blockScalarIndent = entry.contentIndent;
    }
  }
  if (topKeys.length === 0) {
    throw new Error(`${file}: no top-level keys found`);
  }
  const seen = new Set(topKeys);
  for (const key of requiredYamlKeys(classificationPath)) {
    if (!seen.has(key)) throw new Error(`${file}: missing top-level key "${key}:"`);
  }
  if (yamlKind(classificationPath) === 'release') validateReleaseCategories(entries, file);
}

function checkYamlFile(file, githubDir) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read file ${file}: ${err.message}`);
  }
  const classificationPath = githubDir ? path.relative(githubDir, file) : file;
  validateYaml(stripBom(text), file, classificationPath);
}

if (require.main === module) {
  (async () => {
    const root = process.argv[2] || '.';
    // The tree guards bind any tree whose root carries a
    // package.json, judged by lstat (see the header); a tree
    // without one is syntax/YAML-checked only.
    let hasPackageJson = true;
    try {
      fs.lstatSync(path.join(root, 'package.json'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw cannotReadDirectory(root, err);
      hasPackageJson = false;
    }
    if (hasPackageJson) checkTreeGuards(root);
    const files = collect(root).sort();
    const yamlFiles = collectYaml(root).sort();
    await checkFiles(files);
    for (const file of yamlFiles) checkYamlFile(file, path.join(root, '.github'));
    console.log(
      `${files.length} JavaScript files and ${yamlFiles.length} YAML files OK`
    );
  })().catch((err) => {
    // One readable reason and a failing exit, never a stack
    // trace for what is usually a typo in the checked tree.
    console.error(sanitizeForLog(err.message));
    process.exit(1);
  });
}

module.exports = {
  collect,
  collectYaml,
  checkFiles,
  checkTreeGuards,
  validateYaml,
  sanitizeForLog,
};
