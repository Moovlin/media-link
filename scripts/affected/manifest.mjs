/**
 * The affected-test manifest.
 *
 * The manifest is a hand-maintained file (scripts/affected/manifest.json) that
 * declares which source files each test depends on. It exists because some
 * dependencies are invisible to static analysis: every JS test loads the same
 * 5,000-line `app.js`, and a change to a Go handler can break a JS test that
 * only talks to it over HTTP.
 *
 * Auto-detection (see deps.mjs) covers what is discoverable; the manifest
 * covers the rest.
 */
import fs from "node:fs";
import path from "node:path";

/**
 * Glob matching for dependency patterns.
 *
 * Supported syntax (deliberately small):
 *   *        any characters except "/"
 *   **       any characters including "/"
 *   ?        one character except "/"
 *   {a,b}    alternatives
 *
 * We implement this ourselves rather than pulling in a dependency: the
 * project has exactly one dev dependency (jsdom) and the tool should not
 * force a `npm install` to work.
 */
export function globToRegExp(pattern) {
  let re = "";
  let i = 0;
  const braceStack = [];

  while (i < pattern.length) {
    const ch = pattern[i];

    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // "**" matches across separators.
        const followedBySlash = pattern[i + 2] === "/";
        re += followedBySlash ? "(?:.*/)?" : ".*";
        i += followedBySlash ? 3 : 2;
        continue;
      }
      re += "[^/]*";
      i += 1;
      continue;
    }

    if (ch === "?") {
      re += "[^/]";
      i += 1;
      continue;
    }

    if (ch === "{") {
      braceStack.push(true);
      re += "(?:";
      i += 1;
      continue;
    }

    if (ch === "}" && braceStack.length > 0) {
      braceStack.pop();
      re += ")";
      i += 1;
      continue;
    }

    if (ch === "," && braceStack.length > 0) {
      re += "|";
      i += 1;
      continue;
    }

    if ("\\^$.|+()[]".includes(ch)) {
      re += "\\" + ch;
      i += 1;
      continue;
    }

    re += ch;
    i += 1;
  }

  return new RegExp(`^${re}$`);
}

/** Compile a list of glob patterns into matchers. */
export function compilePatterns(patterns) {
  return (patterns || []).map(globToRegExp);
}

/** True when any pattern matches the path. */
export function matchesAny(matchers, relPath) {
  return matchers.some((re) => re.test(relPath));
}

/**
 * Load and validate the manifest.
 *
 * Shape:
 * {
 *   "version": 1,
 *   "jsTests": {
 *     "tests/card-layout.test.js": {
 *       "dependsOn": ["internal/web/web/static/js/app.js"]
 *     }
 *   },
 *   "goPackages": {
 *     "internal/store": {
 *       "dependsOn": ["migrations"]
 *     }
 *   },
 *   "extraGoPackages": {
 *     "internal/api/handlers": ["internal/api/dto"]
 *   }
 * }
 *
 * `jsTests` maps a test file to the source files it depends on. `goPackages`
 * adds *extra* package-level edges the Go import graph does not capture (a
 * package reading another package's files at runtime, e.g. migrations).
 */
export function loadManifest(repoRoot) {
  const manifestPath = path.join(repoRoot, "scripts", "affected", "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return { version: 1, jsTests: {}, goPackages: {}, extraGoPackages: {} };
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(`manifest.json is not valid JSON: ${err.message}`);
  }

  if (!raw || typeof raw !== "object") {
    throw new Error("manifest.json must contain a JSON object");
  }

  return {
    version: raw.version ?? 1,
    jsTests: raw.jsTests ?? {},
    goPackages: raw.goPackages ?? {},
    extraGoPackages: raw.extraGoPackages ?? {},
  };
}

/**
 * Validate the manifest against the working tree.
 *
 * Catches the two ways a manifest rots: a test file that was renamed or
 * deleted, and a dependency path that does not exist. Returns a list of
 * human-readable problems (empty when the manifest is healthy).
 */
export function validateManifest(repoRoot, manifest) {
  const problems = [];

  for (const [testFile, spec] of Object.entries(manifest.jsTests)) {
    const abs = path.join(repoRoot, testFile);
    if (!fs.existsSync(abs)) {
      problems.push(`manifest references missing test file: ${testFile}`);
    }
    for (const dep of spec.dependsOn ?? []) {
      // Patterns may contain glob metacharacters; only check literal paths.
      if (/[*?{}]/.test(dep)) continue;
      if (!fs.existsSync(path.join(repoRoot, dep))) {
        problems.push(
          `manifest: ${testFile} depends on missing path: ${dep}`
        );
      }
    }
  }

  for (const pkg of Object.keys(manifest.goPackages)) {
    for (const dep of Object.values(manifest.goPackages[pkg] ?? {})) {
      if (typeof dep !== "string") continue;
      if (!fs.existsSync(path.join(repoRoot, dep))) {
        problems.push(`manifest: goPackages.${pkg} depends on missing path: ${dep}`);
      }
    }
  }

  return problems;
}
