'use strict';
// Syntax-check the JavaScript files in a tree — including files
// no test loads, which the coverage gate cannot see — with the
// running Node. .mjs and .cjs count too, in any letter case.
// Symlinks are followed only while their real path stays inside
// the boundary root (the tree's root, even when a walk starts in
// a subdirectory such as .github/ or test/): a target outside is
// not tree content, and following it would check (or hang on)
// whatever it names. The boundary root's own node_modules/.git
// are never entered, under any alias; the same names deeper in
// the tree are ordinary content.
//
// A tree whose root carries a package.json also gets a test
// floor (see checkTestFloor): node --test with no test files
// left passes, and the coverage gate over an empty suite passes
// too, so deleting the tests wholesale would otherwise fail
// open. In CI the test matrix runs this check before the tests,
// and the aggregate gate branch protection requires depends on
// that matrix, so a below-floor suite cannot merge green. The
// floor is a wholesale-deletion tripwire, not a freeze of the
// suite's shape; lowering it is a deliberate edit to this file.
//
// YAML is checked only under .github/, and only minimally: no
// tab characters, no duplicate keys at any nesting level, the
// top-level keys each classified kind cannot work without (see
// requiredYamlKeys), and the block structure of the release
// notes categories. That is not a YAML parser — it catches the
// edits that silently break workflows, Dependabot, and release
// notes, nothing more. Block style is assumed: flow mappings
// and sequences are not understood beyond a key's inline value,
// and a wrapped plain scalar whose continuation looks like a
// key can be misread.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
// The shared sanitizer lives in check-version-bump.js and is
// imported here and by create-releases.js, so the scripts that
// print unverified strings to the workflow log cannot drift.
const { sanitizeForLog } = require('./check-version-bump');

const SKIP_DIRS = new Set(['node_modules', '.git']);
const MIN_TEST_FILES = 18;
const MIN_TESTS = 350;

const JS_EXTENSIONS = ['.js', '.mjs', '.cjs'];
const YAML_EXTENSIONS = ['.yml', '.yaml'];

function hasExtension(name, extensions, exactCase = false) {
  const candidate = exactCase ? name : name.toLowerCase();
  return extensions.some((ext) => candidate.endsWith(ext));
}

// Whether a real path is the boundary root itself or inside it.
function isInside(real, rootReal) {
  const rel = path.relative(rootReal, real);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

// The boundary root's own node_modules/.git as paths a walk must
// never enter: spelled lexically under the root and by real path
// when they exist, since either may itself be a symlink to a
// differently-named directory inside the root, and an alias to
// that directory is the same tree. Only these exact trees are
// skipped, at any depth (see the header).
function skipRealDirs(rootReal) {
  const skipped = new Set();
  for (const name of SKIP_DIRS) {
    const lexical = path.join(rootReal, name);
    skipped.add(lexical);
    try {
      skipped.add(fs.realpathSync(lexical));
    } catch {
      // Absent or broken: the lexical spelling still guards an
      // alias that resolves into where it would live.
    }
  }
  return skipped;
}

function isSkipped(real, skipped) {
  for (const dir of skipped) {
    if (isInside(real, dir)) return true;
  }
  return false;
}

// Where a broken symlink's target would live, judged by real
// path as far as the filesystem can answer: the nearest
// existing ancestor is resolved and the missing tail appended.
// The lexical spelling alone misjudges both ways when an
// existing ancestor is itself a symlink crossing the boundary
// — a target spelled inside the root can really live outside
// it, and one spelled outside can really live inside.
function resolveBrokenTarget(dir, linkTarget) {
  const lexical = path.resolve(dir, linkTarget);
  let ancestor = lexical;
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(ancestor), ...tail);
    } catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return lexical;
      tail.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

// Walk a tree collecting files whose name matches, within the
// symlink boundary in the header. A directory whose real path
// was already visited is not walked again, so symlink loops
// terminate and a tree reachable under two names is checked
// once. For YAML the visited key also carries whether the
// spelling walked under has a "workflows" path segment (the
// predicate requiredYamlKeys judges by): a tree reachable both
// ways is walked under both spellings, so the workflow required
// keys are judged on the alias that makes them required instead
// of whichever name came first. A broken symlink with a matching
// name is still collected when it points inside the root, so
// checking it fails loudly instead of the file silently
// dropping out; one pointing outside, or into a skipped tree,
// is left alone.
function walk(
  dir,
  extensions,
  out,
  visited,
  { rootReal, skipped, exactCase = false, classifyWorkflows = false }
) {
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch (err) {
    throw new Error(`cannot read directory ${dir}: ${err.message}`);
  }
  if (!isInside(real, rootReal) || isSkipped(real, skipped)) return out;
  const visitedKey = classifyWorkflows
    ? `${real}\0${dir.split(/[\\/]/).includes('workflows') ? 'workflows' : 'other'}`
    : real;
  if (visited.has(visitedKey)) return out;
  visited.add(visitedKey);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot read directory ${dir}: ${err.message}`);
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      if (hasExtension(entry.name, extensions, exactCase)) {
        let target = null;
        try {
          target = resolveBrokenTarget(dir, fs.readlinkSync(full));
        } catch {
          // Not a symlink at all (a vanished entry, say): keep
          // the loud failure below.
        }
        if (target === null || (isInside(target, rootReal) && !isSkipped(target, skipped))) {
          out.push(full);
        }
      }
      continue;
    }
    if (stat.isDirectory()) {
      // Skip by name only at the boundary root itself; aliases
      // to those trees are caught by their real paths above.
      if (!(real === rootReal && SKIP_DIRS.has(entry.name))) {
        walk(full, extensions, out, visited, {
          rootReal,
          skipped,
          exactCase,
          classifyWorkflows,
        });
      }
    } else if (stat.isFile() && hasExtension(entry.name, extensions, exactCase)) {
      let fileReal = null;
      try {
        fileReal = fs.realpathSync(full);
      } catch {
        // Raced with a deletion: collected, and checking it
        // fails loudly like a broken symlink.
      }
      if (fileReal === null || (isInside(fileReal, rootReal) && !isSkipped(fileReal, skipped))) {
        out.push(full);
      }
    }
  }
  return out;
}

// Walk from startDir against boundaryRoot: the two differ for a
// subdirectory walk, but the boundary (and its skipped trees)
// stays the tree root either way.
function walkRoot(startDir, boundaryRoot, extensions, options = {}) {
  let rootReal;
  try {
    rootReal = fs.realpathSync(boundaryRoot);
  } catch (err) {
    throw new Error(`cannot read directory ${boundaryRoot}: ${err.message}`);
  }
  return walk(startDir, extensions, [], new Set(), {
    rootReal,
    skipped: skipRealDirs(rootReal),
    ...options,
  });
}

function collect(dir) {
  return walkRoot(dir, dir, JS_EXTENSIONS);
}

function collectYaml(root) {
  const githubDir = path.join(root, '.github');
  try {
    fs.lstatSync(githubDir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`cannot read directory ${githubDir}: ${err.message}`);
  }
  return walkRoot(githubDir, root, YAML_EXTENSIONS, { classifyWorkflows: true });
}

// Count the test files under test/ and the test( lines in them,
// and refuse a suite below the floor (rationale in the header).
// Only the lower-case .test.js spelling counts: an upper-case
// variant the runner may or may not discover must not pad the
// floor. The count is textual and line-based — any line that
// starts (after indentation) with "test" and an opening paren,
// nested or in a comment, counts; a generated or same-line one
// does not — enough for a tripwire. A missing test/ is zero.
function checkTestFloor(
  root,
  { minFiles = MIN_TEST_FILES, minTests = MIN_TESTS } = {}
) {
  const testDir = path.join(root, 'test');
  let files = [];
  try {
    files = walkRoot(testDir, root, ['.test.js'], { exactCase: true });
  } catch (err) {
    if (!/cannot read directory/.test(err.message)) throw err;
    files = [];
  }
  let tests = 0;
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(`cannot read file ${file}: ${err.message}`);
    }
    tests += (text.match(/^\s*test\s*\(/gm) || []).length;
  }
  if (files.length < minFiles || tests < minTests) {
    throw new Error(
      `test suite below its floor: ${files.length} test files and ${tests} tests ` +
        `(floor: ${minFiles} files, ${minTests} tests); ` +
        'a wholesale test deletion must not pass as an empty green suite'
    );
  }
  return { files: files.length, tests };
}

const packageTypeCache = new Map();

// The module type Node would apply to a .js file: the nearest
// package.json's "type", walking up from the file. Anything
// other than "module" (including no package.json at all) is
// CommonJS, matching Node.
function packageTypeFor(file) {
  let dir = path.resolve(path.dirname(file));
  const chain = [];
  for (;;) {
    if (packageTypeCache.has(dir)) {
      const type = packageTypeCache.get(dir);
      for (const seen of chain) packageTypeCache.set(seen, type);
      return type;
    }
    chain.push(dir);
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      let type = 'commonjs';
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
        if (pkg && pkg.type === 'module') type = 'module';
      } catch (err) {
        throw new Error(`cannot parse ${pkgPath}: ${err.message}`);
      }
      for (const seen of chain) packageTypeCache.set(seen, type);
      return type;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      for (const seen of chain) packageTypeCache.set(seen, 'commonjs');
      return 'commonjs';
    }
    dir = parent;
  }
}

function checkFile(file) {
  let args;
  let input;
  if (/\.(js|mjs|cjs)$/.test(file)) {
    args = ['--check', file];
  } else {
    // An upper-case extension is collected so it cannot slip
    // past, but node --check refuses the spelling itself; the
    // same syntax check runs over stdin. .MJS/.CJS name their
    // type outright; .JS follows the nearest package.json,
    // exactly as a lower-case .js would.
    const inputType = /\.mjs$/i.test(file)
      ? 'module'
      : /\.cjs$/i.test(file)
        ? 'commonjs'
        : packageTypeFor(file);
    try {
      input = fs.readFileSync(file);
    } catch (err) {
      throw new Error(`cannot read file ${file}: ${err.message}`);
    }
    args = [`--input-type=${inputType}`, '--check', '-'];
  }
  try {
    execFileSync(process.execPath, args, {
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err) {
    const detail = err.stderr ? err.stderr.toString('utf8').trim() : err.message;
    throw new Error(`syntax check failed: ${file}${detail ? `\n${detail}` : ''}`);
  }
}

// Classification is by path, not exact location: any "workflows"
// path segment makes a workflow, and the Dependabot / release
// kinds match by basename anywhere under .github/. Anything
// else only has to look like a mapping.
function yamlKind(file) {
  const segments = file.split(/[\\/]/);
  const base = segments[segments.length - 1].toLowerCase();
  if (segments.includes('workflows')) return 'workflow';
  if (base === 'dependabot.yml' || base === 'dependabot.yaml') return 'dependabot';
  if (base === 'release.yml' || base === 'release.yaml') return 'release';
  return null;
}

// The top-level keys each classified kind cannot work without.
function requiredYamlKeys(file) {
  const kind = yamlKind(file);
  if (kind === 'workflow') return ['name', 'on', 'jobs'];
  if (kind === 'dependabot') return ['version', 'updates'];
  if (kind === 'release') return ['changelog'];
  return [];
}

// One content line of block-style YAML, or null for a blank or
// comment line: its indent, whether it opens a sequence item,
// the mapping key it carries (null for a scalar), and the key's
// inline value. A key is a plain token, a quoted string, or the
// merge key; anything more exotic is read as a scalar.
const YAML_KEY_RE =
  /^([A-Za-z_][A-Za-z0-9_-]*|"[^"]+"|'[^']+'|<<)\s*:(?:\s+(.*))?$/;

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
  return {
    indent,
    seqItem,
    content,
    contentIndent,
    key: keyMatch ? keyMatch[1].replace(/^["']|["']$/g, '') : null,
    value: keyMatch && keyMatch[2] !== undefined ? keyMatch[2].trim() : '',
  };
}

// An inline value with any trailing comment removed and quotes
// stripped; a block-scalar indicator counts as no inline value.
function inlineYamlValue(value) {
  if (/^[|>]/.test(value)) return '';
  const quoted = /^"([^"]*)"|^'([^']*)'/.exec(value);
  if (quoted) return quoted[1] !== undefined ? quoted[1] : quoted[2];
  return value.split(/\s+#/)[0].trim();
}

// The release notes categories must be a non-empty block list
// whose items each carry a title and a non-empty labels list:
// a renamed or emptied categories key, or an item missing
// either half, silently ungroups the generated notes instead
// of failing anywhere. Duplicate titles are refused too; two
// categories with one heading is never the intent.
function validateReleaseCategories(lines, file) {
  const fail = (detail) => {
    throw new Error(`${file}: changelog.categories ${detail}`);
  };
  const entries = lines.map(parseYamlLine).filter(Boolean);
  const changelogAt = entries.findIndex((e) => e.contentIndent === 0 && e.key === 'changelog');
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
    const labels = item
      .slice(labelsAt + 1)
      .filter((e) => e.contentIndent > keyIndent || e.seqItem);
    if (
      labels.length === 0 ||
      labels.some((e) => !e.seqItem || e.key !== null || inlineYamlValue(e.content) === '')
    ) {
      fail(`category "${titleText}" must have a non-empty labels list`);
    }
  });
}

function validateYaml(text, file) {
  if (text.trim() === '') throw new Error(`${file}: file is empty`);
  const lines = text.split(/\r?\n/);
  const topKeys = [];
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
      blockScalarIndent = entry.indent;
    }
  }
  if (topKeys.length === 0) {
    throw new Error(`${file}: no top-level keys found`);
  }
  const seen = new Set(topKeys);
  for (const key of requiredYamlKeys(file)) {
    if (!seen.has(key)) throw new Error(`${file}: missing top-level key "${key}:"`);
  }
  if (yamlKind(file) === 'release') validateReleaseCategories(lines, file);
}

function checkYamlFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read file ${file}: ${err.message}`);
  }
  validateYaml(text.replace(/^\uFEFF/, ''), file);
}

if (require.main === module) {
  try {
    const root = process.argv[2] || '.';
    const files = collect(root).sort();
    const yamlFiles = collectYaml(root).sort();
    for (const file of files) checkFile(file);
    for (const file of yamlFiles) checkYamlFile(file);
    // The floor binds any tree whose root has a package.json;
    // a tree without one is syntax/YAML-checked only.
    let floorNote = '';
    if (fs.existsSync(path.join(root, 'package.json'))) {
      const floor = checkTestFloor(root);
      floorNote = `, ${floor.tests} tests in ${floor.files} test files at or above the floor`;
    }
    console.log(
      `${files.length} JavaScript files and ${yamlFiles.length} YAML files OK${floorNote}`
    );
  } catch (err) {
    // One readable reason and a failing exit, never a stack
    // trace for what is usually a typo in the checked tree.
    console.error(sanitizeForLog(err.message));
    process.exit(1);
  }
}

module.exports = { collect, collectYaml, checkFile, checkTestFloor, validateYaml, sanitizeForLog };
