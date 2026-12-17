/**
 * Automatic dependency inference.
 *
 * Two mechanisms:
 *
 *  1. JS tests read their subject off disk with `fs.readFileSync`. We find
 *     those paths by looking for repo-relative source paths in the test file.
 *
 *  2. Go tests are owned by their package, which the import graph already
 *     handles. The only inference needed here is the *file* -> package map,
 *     which comes from `go list`.
 */
import fs from "node:fs";
import path from "node:path";

/**
 * Directories the JS test suite loads its subjects from.
 *
 * These are walked at runtime rather than listed file by file: a hardcoded
 * list goes stale the moment a new script is added, and a stale list means
 * a new source file is invisible to inference -- the test that reads it
 * would not be selected when it changes.
 */
const JS_SOURCE_DIRS = [
  "internal/web/web/static/js",
  "internal/web/web/static/css",
  "internal/web/web/templates",
];

/**
 * Every file under the source directories, as repo-relative paths.
 *
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function jsSourceCandidates(repoRoot) {
  const out = [];

  for (const dir of JS_SOURCE_DIRS) {
    const abs = path.join(repoRoot, dir);
    if (!fs.existsSync(abs)) continue;

    for (const entry of fs.readdirSync(abs, { withFileTypes: true, recursive: true })) {
      if (!entry.isFile()) continue;
      const full = path.join(entry.parentPath ?? entry.path, entry.name);
      const rel = path.relative(repoRoot, full).split(path.sep).join("/");
      out.push(rel);
    }
  }

  return out.sort();
}

/**
 * Infer the source files a JS test depends on, by scanning its text for
 * references to known source paths.
 *
 * Tests build paths in two styles, and we must catch both:
 *
 *   path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js")
 *   path.join(JS_DIR, "api.js")
 *
 * The first splits the path into segments, so a naive substring search for
 * the full path finds nothing. We therefore also try the path with its
 * separators removed, and we try matching on the distinctive tail of a path
 * (the last two or three segments) to catch the `JS_DIR` style.
 *
 * @param {string} repoRoot
 * @param {string} testRelPath repo-relative path of the test file
 * @returns {{ files: string[], templates: string[] }}
 */
export function inferJsDeps(repoRoot, testRelPath, candidates) {
  const abs = path.join(repoRoot, testRelPath);
  let text;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch {
    return { files: [], templates: [] };
  }

  const files = [];
  const templates = [];

  const all = candidates ?? jsSourceCandidates(repoRoot);
  for (const candidate of all) {
    if (!mentionsPath(text, candidate)) continue;
    if (candidate.endsWith(".html")) {
      templates.push(candidate);
    } else {
      files.push(candidate);
    }
  }

  return { files, templates };
}

/**
 * True when the text refers to the given repo-relative path.
 *
 * Handles: the literal path, the path with separators stripped (the
 * `path.join(__dirname, "..", "a", "b", "c.js")` style) and the path's
 * distinctive tail (`"api.js"` together with a nearby directory hint).
 */
function mentionsPath(text, candidate) {
  if (text.includes(candidate)) return true;

  // Separator-stripped form: "internal/web/web/static/js/app.js" becomes
  // "internalwebwebstaticjsapp.js".
  const flat = candidate.replace(/\//g, "");
  if (flat.length > 6 && text.includes(flat)) return true;

  // Segment form: the path written out as separate quoted segments.
  const segments = candidate.split("/");
  const quoted = segments.map((s) => `"${s}"`).join(", ");
  if (text.includes(quoted)) return true;

  // Tail form: the file name plus its immediate parent directory, which is
  // how tests reference files that live in a directory constant.
  const fileName = segments[segments.length - 1];
  const parent = segments[segments.length - 2];
  if (
    fileName &&
    parent &&
    text.includes(fileName) &&
    text.includes(parent)
  ) {
    return true;
  }

  return false;
}

/**
 * Find the JS test files in the repo.
 * @returns {string[]} repo-relative paths, sorted
 */
export function findJsTests(repoRoot) {
  const testsDir = path.join(repoRoot, "tests");
  if (!fs.existsSync(testsDir)) return [];

  // Recursive: a test suite laid out in subdirectories is still a suite.
  // A flat scan would miss it entirely, and the tool would then select no
  // JS test while reporting nothing wrong.
  const out = [];
  for (const entry of fs.readdirSync(testsDir, {
    withFileTypes: true,
    recursive: true,
  })) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".test.js")) continue;
    const full = path.join(entry.parentPath ?? entry.path, entry.name);
    const rel = path.relative(repoRoot, full).split(path.sep).join("/");
    out.push(rel);
  }
  return out.sort();
}

/**
 * True when package.json defines a "test:js" script at all.
 *
 * Distinguishes "there is no JS suite" from "the JS suite is wired up in a
 * way the tool cannot read". The first is fine; the second is a
 * configuration error.
 */
export function hasJsTestScript(repoRoot) {
  const pkgPath = path.join(repoRoot, "package.json");
  if (!fs.existsSync(pkgPath)) return false;

  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return typeof pkg.scripts?.["test:js"] === "string";
  } catch {
    return false;
  }
}

/**
 * The set of JS test files that `npm run test:js` actually runs.
 *
 * The list in package.json is the contract — a test file that exists but is
 * not listed there is never run, so it must not be selected either.
 */
export function listJsTestsInPackageJson(repoRoot) {
  const pkgPath = path.join(repoRoot, "package.json");
  if (!fs.existsSync(pkgPath)) return [];

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch {
    return [];
  }

  const script = pkg.scripts?.["test:js"] ?? "";
  // The path may be nested (tests/unit/foo.test.js), so the directory part
  // is matched too.
  const matches = script.match(/tests\/(?:[\w.-]+\/)*[\w.-]+\.test\.js/g);
  if (!matches) return [];
  return [...new Set(matches)].sort();
}
