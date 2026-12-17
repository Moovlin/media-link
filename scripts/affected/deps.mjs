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
 * Source files the JS test suite is known to load at runtime. A test that
 * mentions any of these paths depends on it.
 */
const JS_SOURCE_CANDIDATES = [
  "internal/web/web/static/js/app.js",
  "internal/web/web/static/js/api.js",
  "internal/web/web/static/js/htmx.min.js",
  "internal/web/web/static/css/app.css",
];

/**
 * Templates the JS suite might load. Currently none do, but the list keeps
 * the detection honest if one starts to.
 */
const TEMPLATE_CANDIDATES = [
  "internal/web/web/templates/layout.html",
  "internal/web/web/templates/index.html",
  "internal/web/web/templates/inbox.html",
  "internal/web/web/templates/item.html",
  "internal/web/web/templates/queue.html",
  "internal/web/web/templates/feeds.html",
  "internal/web/web/templates/stats.html",
  "internal/web/web/templates/tags.html",
  "internal/web/web/templates/session.html",
];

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
export function inferJsDeps(repoRoot, testRelPath) {
  const abs = path.join(repoRoot, testRelPath);
  let text;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch {
    return { files: [], templates: [] };
  }

  const files = [];
  const templates = [];

  for (const candidate of JS_SOURCE_CANDIDATES) {
    if (mentionsPath(text, candidate)) files.push(candidate);
  }
  for (const candidate of TEMPLATE_CANDIDATES) {
    if (mentionsPath(text, candidate)) templates.push(candidate);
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

  const out = [];
  for (const entry of fs.readdirSync(testsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".test.js")) continue;
    out.push(`tests/${entry.name}`);
  }
  return out.sort();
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
  const matches = script.match(/tests\/[\w.-]+\.test\.js/g);
  if (!matches) return [];
  return [...new Set(matches)].sort();
}
