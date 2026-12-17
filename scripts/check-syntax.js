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
// the tree are ordinary collected content (a package tree
// refuses a deeper node_modules outright, below).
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
// The package.json judgement is by lstat, so a broken symlink
// or a directory spelled package.json cannot switch the floor
// off by not existing as a readable file. Such a tree is also
// refused outright when it carries a node_modules entry, a
// .gitmodules file, or any symlink (see checkTreeGuards):
// this repository has no dependencies and no submodules, and
// each of those is a way to smuggle code past the syntax
// check, the coverage gate, or both -- node_modules at the
// root is never entered above, a submodule's tree is not this
// tree's content, and a symlink can point at either. In a CI
// checkout their presence is exactly their being tracked; a
// local tree carrying them fails the same way, with the
// offending path named.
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
const { execFile, execFileSync } = require('child_process');
// The shared helpers live in check-version-bump.js (see its
// header for why) and are imported here and by
// create-releases.js, so the scripts cannot drift.
const { sanitizeForLog, stripBom } = require('./check-version-bump');

const SKIP_DIRS = new Set(['node_modules', '.git']);
const MIN_TEST_FILES = 20;
const MIN_TESTS = 450;
// One syntax check is a local Node invocation; a minute bounds
// it so a pathological file cannot hang the whole check.
const CHECK_FILE_TIMEOUT_MS = 60 * 1000;
// Syntax checks are independent Node invocations; run a bounded
// number at once instead of paying each spawn serially. The
// bound keeps a many-core machine from forking a process per
// file, and the first failure in file order is the one
// reported, so parallelism changes no verdict.
const CHECK_CONCURRENCY = Math.max(1, Math.min(8, os.availableParallelism()));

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

// A directory failure as one readable error, with the original
// error code kept: callers judge missing-versus-unreadable by
// code, never by matching the message text.
function cannotReadDirectory(dir, err) {
  const error = new Error(`cannot read directory ${dir}: ${err.message}`);
  error.code = err.code;
  return error;
}

// Walk a tree collecting files whose name matches, within the
// symlink boundary in the header. A directory whose real path
// was already visited is not walked again, so symlink loops
// terminate and a tree reachable under two names is checked
// once. For YAML the visited key also carries whether the
// spelling walked under, relative to the .github/ the walk
// started in (workflowBase), has a "workflows" path segment
// (the predicate requiredYamlKeys judges by): a tree reachable
// both ways is walked under both spellings, so the workflow
// required keys are judged on the alias that makes them
// required instead of whichever name came first — and a
// "workflows" segment in the checked root's own spelling, above
// .github/, classifies nothing. A broken symlink with a matching
// name is still collected when it points inside the root, so
// checking it fails loudly instead of the file silently
// dropping out; one pointing outside, or into a skipped tree,
// is left alone.
function walk(
  dir,
  extensions,
  out,
  visited,
  { rootReal, skipped, exactCase = false, workflowBase = null }
) {
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch (err) {
    throw cannotReadDirectory(dir, err);
  }
  if (!isInside(real, rootReal) || isSkipped(real, skipped)) return out;
  const visitedKey = workflowBase
    ? `${real}\0${
        path.relative(workflowBase, dir).split(/[\\/]/).includes('workflows')
          ? 'workflows'
          : 'other'
      }`
    : real;
  if (visited.has(visitedKey)) return out;
  visited.add(visitedKey);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw cannotReadDirectory(dir, err);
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
          workflowBase,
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
    throw cannotReadDirectory(boundaryRoot, err);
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
    throw cannotReadDirectory(githubDir, err);
  }
  // A .github that resolves outside the root (or into a skipped
  // tree) is not an alias to follow and not an absence either:
  // reporting zero YAML files would pass the workflows
  // unchecked, so it fails closed. Symlinks inside .github
  // pointing out are still simply not tree content (see walk).
  let rootReal;
  let githubReal;
  try {
    rootReal = fs.realpathSync(root);
    githubReal = fs.realpathSync(githubDir);
  } catch (err) {
    throw cannotReadDirectory(githubDir, err);
  }
  if (!isInside(githubReal, rootReal) || isSkipped(githubReal, skipRealDirs(rootReal))) {
    throw new Error(
      `${githubDir} resolves outside the checked root; refusing to pass its YAML unchecked`
    );
  }
  return walkRoot(githubDir, root, YAML_EXTENSIONS, { workflowBase: githubDir });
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
    // Only a missing test/ counts as zero. Anything else — a
    // file where the directory should be, an unreadable tree —
    // is an error in its own right, judged by code.
    if (err.code !== 'ENOENT') throw err;
    files = [];
  }
  // A file symlink duplicates its target, not the suite: the
  // same real file under two names counts once (directory
  // aliases are already walked once; file links are not). A
  // broken link has no real path and stays, so reading it below
  // fails loudly instead of the file silently dropping out.
  const seenRealFiles = new Set();
  files = files.filter((file) => {
    let real;
    try {
      real = fs.realpathSync(file);
    } catch {
      return true;
    }
    if (seenRealFiles.has(real)) return false;
    seenRealFiles.add(real);
    return true;
  });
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

// The module type Node would apply to a .js file: the nearest
// package.json's "type", walking up from the file. Anything
// other than "module" (including no package.json at all) is
// CommonJS, matching Node. Presence is judged by lstat: a
// broken symlink or a directory spelled package.json is a
// package.json Node would trip over, not an absence to walk
// past, so reading it fails loudly here too. No cache: this
// runs only for upper-case .JS files, and a cached answer
// would go stale in a process that checks a tree, edits its
// package.json, and checks again.
function packageTypeFor(file) {
  let dir = path.resolve(path.dirname(file));
  for (;;) {
    const pkgPath = path.join(dir, 'package.json');
    let present = true;
    try {
      fs.lstatSync(pkgPath);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new Error(`cannot parse ${pkgPath}: ${err.message}`);
      }
      present = false;
    }
    if (present) {
      try {
        const pkg = JSON.parse(stripBom(fs.readFileSync(pkgPath, 'utf8')));
        return pkg && pkg.type === 'module' ? 'module' : 'commonjs';
      } catch (err) {
        throw new Error(`cannot parse ${pkgPath}: ${err.message}`);
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return 'commonjs';
    dir = parent;
  }
}

// The node invocation that syntax-checks one file: --check on
// the file itself for the exact-case extensions, the same
// check over stdin for an upper-case spelling node --check
// refuses. .MJS/.CJS name their type outright; .JS follows
// the nearest package.json, exactly as a lower-case .js would.
function checkFileCommand(file) {
  if (hasExtension(file, JS_EXTENSIONS, true)) {
    return { args: ['--check', file], input: undefined };
  }
  const inputType = hasExtension(file, ['.mjs'])
    ? 'module'
    : hasExtension(file, ['.cjs'])
      ? 'commonjs'
      : packageTypeFor(file);
  let input;
  try {
    input = fs.readFileSync(file);
  } catch (err) {
    throw new Error(`cannot read file ${file}: ${err.message}`);
  }
  return { args: [`--input-type=${inputType}`, '--check', '-'], input };
}

const syntaxCheckError = (file, err) => {
  const detail = err.stderr ? err.stderr.toString('utf8').trim() : err.message;
  return new Error(`syntax check failed: ${file}${detail ? `\n${detail}` : ''}`);
};

function checkFile(file) {
  const { args, input } = checkFileCommand(file);
  try {
    execFileSync(process.execPath, args, {
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      timeout: CHECK_FILE_TIMEOUT_MS,
    });
  } catch (err) {
    throw syntaxCheckError(file, err);
  }
}

const checkFileAsync = (file) =>
  new Promise((resolve, reject) => {
    let command;
    try {
      command = checkFileCommand(file);
    } catch (err) {
      reject(err);
      return;
    }
    execFile(
      process.execPath,
      command.args,
      {
        input: command.input,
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
    // The floor and the tree guards bind any tree whose root
    // carries a package.json, judged by lstat (see the
    // header); a tree without one is syntax/YAML-checked
    // only.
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
    let floorNote = '';
    if (hasPackageJson) {
      const floor = checkTestFloor(root);
      floorNote = `, ${floor.tests} tests in ${floor.files} test files at or above the floor`;
    }
    console.log(
      `${files.length} JavaScript files and ${yamlFiles.length} YAML files OK${floorNote}`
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
  checkFile,
  checkFiles,
  checkTestFloor,
  checkTreeGuards,
  validateYaml,
  sanitizeForLog,
};
