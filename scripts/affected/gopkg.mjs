/**
 * The Go package graph, and selection of the packages affected by a change.
 *
 * `go list` is the source of truth for the import graph; we never guess it
 * from the filesystem.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

const MODULE_PATH = "github.com/media-link/media-link";

/** Run `go list` and return stdout, or null when it fails. */
function goList(args, cwd) {
  try {
    return execFileSync("go", ["list", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 128 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * Build the package graph for the module.
 *
 * @returns {{
 *   packages: string[],                    // import paths, e.g. internal/api
 *   dirOf: Map<string,string>,             // import path -> repo-relative dir
 *   imports: Map<string,Set<string>>,      // import path -> internal imports
 *   dependents: Map<string,Set<string>>,   // import path -> internal importers
 * }}
 */
export function buildPackageGraph(repoRoot) {
  const raw = goList(["-deps", "-json", "./..."], repoRoot);
  if (raw === null) {
    throw new Error(
      "`go list -deps -json ./...` failed. Is Go installed and the module downloadable?"
    );
  }

  const packages = [];
  const dirOf = new Map();
  const imports = new Map();
  const dependents = new Map();
  const embeddedOf = new Map();
  const embedOwner = new Map();
  const embedRoots = new Map();
  const hasTests = new Set();

  // `go list -json` emits a stream of concatenated JSON objects.
  for (const pkg of parseJSONStream(raw)) {
    if (!pkg.ImportPath) continue;
    if (!pkg.ImportPath.startsWith(MODULE_PATH)) continue;

    packages.push(pkg.ImportPath);
    if (pkg.Dir) {
      const rel = path.relative(repoRoot, pkg.Dir).split(path.sep).join("/");
      dirOf.set(pkg.ImportPath, rel === "" ? "." : rel);
    }

    const internalImports = new Set();
    for (const dep of pkg.Deps || []) {
      if (!dep.startsWith(MODULE_PATH)) continue;
      // Skip the module's own root and self-references.
      if (dep === MODULE_PATH) continue;
      internalImports.add(dep);
    }

    // Test-only imports are real dependencies too: a package's _test.go
    // files can import a package that the library itself never imports, and
    // a change to that package changes the test binary. `go list` reports
    // them separately from Deps, in TestImports and XTestImports.
    //
    // Without these edges a change to internal/store/sqlite would select
    // nothing at all, because internal/store/sqlstore's tests import it
    // while the library does not.
    for (const dep of [
      ...(pkg.TestImports || []),
      ...(pkg.XTestImports || []),
    ]) {
      if (!dep.startsWith(MODULE_PATH)) continue;
      if (dep === MODULE_PATH) continue;
      if (dep === pkg.ImportPath) continue;
      internalImports.add(dep);
    }
    imports.set(pkg.ImportPath, internalImports);

    for (const dep of internalImports) {
      if (!dependents.has(dep)) dependents.set(dep, new Set());
      dependents.get(dep).add(pkg.ImportPath);
    }

    // A package with no test files contributes nothing to a test run.
    if ((pkg.TestGoFiles?.length ?? 0) + (pkg.XTestGoFiles?.length ?? 0) > 0) {
      hasTests.add(pkg.ImportPath);
    }

    // go:embed assets are invisible to the import graph: changing app.js or a
    // migration changes no .go file, yet the embedding package's test binary
    // links the new bytes. `go list` reports the embedded files, so we map
    // each one back to its owning package.
    //
    // A file could in principle be embedded by more than one package, so the
    // map holds a set rather than a single owner.
    const embeds = pkg.EmbedFiles || [];
    if (embeds.length > 0) {
      embeddedOf.set(pkg.ImportPath, embeds);
      for (const file of embeds) {
        const abs = path.join(pkg.Dir, file);
        const rel = path.relative(repoRoot, abs).split(path.sep).join("/");
        if (!embedOwner.has(rel)) embedOwner.set(rel, new Set());
        embedOwner.get(rel).add(pkg.ImportPath);
      }

      // Remember the directory each embedded file lives under, so a DELETED
      // asset can still be traced to its embedder. `go list` no longer lists
      // a deleted file in EmbedFiles, but the package that embeds that
      // directory is still there.
      for (const file of embeds) {
        const abs = path.join(pkg.Dir, file);
        const rel = path.relative(repoRoot, abs).split(path.sep).join("/");
        const slash = rel.lastIndexOf("/");
        const dir = slash === -1 ? "" : rel.slice(0, slash);
        if (!embedRoots.has(dir)) embedRoots.set(dir, new Set());
        embedRoots.get(dir).add(pkg.ImportPath);
      }
    }
  }

  // Every package that has no explicit importers still needs an entry so
  // lookups are total.
  for (const pkg of packages) {
    if (!dependents.has(pkg)) dependents.set(pkg, new Set());
  }

  // Reverse of dirOf: a repo-relative directory to its import path. The
  // manifest names packages by directory, so this is how a manifest key is
  // resolved to a package the graph knows about.
  const importPathOfDir = new Map();
  for (const [pkg, dir] of dirOf) {
    if (!importPathOfDir.has(dir)) importPathOfDir.set(dir, pkg);
  }

  return {
    packages,
    dirOf,
    importPathOfDir,
    imports,
    dependents,
    embeddedOf,
    embedOwner,
    embedRoots,
    hasTests,
  };
}

/**
 * Minimal parser for the concatenated JSON objects `go list -json` produces.
 * Each object is separated by a newline; we brace-count to find the end of
 * each one, respecting strings and escapes.
 */
function parseJSONStream(text) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        // A chunk that does not parse is a problem, not something to skip:
        // a dropped package erases its graph edges, and the selection
        // silently narrows.
        let parsed;
        try {
          parsed = JSON.parse(text.slice(start, i + 1));
        } catch (err) {
          throw new Error(
            `could not parse the "go list" output: ${err.message}`
          );
        }
        out.push(parsed);
        start = -1;
      }
    }
  }
  return out;
}

/**
 * The import path of the package that owns a given repo-relative file, or
 * null when the file belongs to no package.
 */
export function ownerPackage(graph, relPath) {
  let best = null;
  for (const [pkg, dir] of graph.dirOf) {
    // The module root is "."; its files are at the top level.
    if (dir === ".") {
      if (!relPath.includes("/")) {
        if (!best || graph.dirOf.get(best) === ".") best = pkg;
      }
      continue;
    }
    if (relPath === dir) return pkg;
    if (!relPath.startsWith(dir + "/")) continue;
    // Deepest (longest) matching directory wins.
    if (!best || dir.length > graph.dirOf.get(best).length) best = pkg;
  }
  return best;
}

/**
 * Resolve a package name to an import path the graph knows about.
 *
 * Accepts either a repo-relative directory ("internal/store/sqlstore") or a
 * full import path ("github.com/media-link/media-link/internal/store").
 * Returns null when the name matches no package.
 */
export function resolvePackage(graph, name) {
  if (!name) return null;
  if (graph.dirOf.has(name)) return name;

  // Normalise: strip a leading "./" and any trailing slash.
  const norm = name.replace(/^\.\//, "").replace(/\/$/, "");
  if (graph.dirOf.has(norm)) return norm;

  const byDir = graph.importPathOfDir.get(norm);
  if (byDir) return byDir;

  if (norm.startsWith(MODULE_PATH)) return null;

  // Last resort: a trailing path that matches a package directory. When
  // more than one directory ends that way the longest match wins, so the
  // result does not depend on map iteration order.
  const suffix = "/" + norm;
  let best = null;
  for (const [pkg, dir] of graph.dirOf) {
    if (!dir.endsWith(suffix)) continue;
    if (best === null || dir.length > graph.dirOf.get(best).length) best = pkg;
  }
  return best;
}

/**
 * The package(s) that embed a given file, if any.
 *
 * This is the `go:embed` half of the dependency story: `internal/web` embeds
 * `web/` (the JS, the CSS and the templates) and `migrations` embeds the SQL.
 * A change to an embedded asset changes the bytes of the embedding package's
 * test binary even though no import changed.
 *
 * Returns a list because more than one package could embed the same file.
 */
export function embedOwnerPackages(graph, relPath, { deleted = false } = {}) {
  const owners = new Set(graph.embedOwner.get(relPath) ?? []);

  // A deleted asset is no longer listed in EmbedFiles, because it no longer
  // matches the //go:embed pattern. Fall back to the directory it used to
  // live in: the package that embeds that directory still embeds it.
  //
  // The fallback is for DELETED files only. A file that still exists but
  // is not embedded -- because the embed pattern excludes it -- must not be
  // attributed to the embedder, or it would be credited with coverage it
  // never had.
  if (owners.size === 0 && deleted) {
    const slash = relPath.lastIndexOf("/");
    if (slash !== -1) {
      const dir = relPath.slice(0, slash);
      for (const pkg of graph.embedRoots.get(dir) ?? []) {
        owners.add(pkg);
      }
    }
  }

  return [...owners];
}

/**
 * Every package affected by a change to `changedPackages`: the packages
 * themselves plus all packages that transitively import them.
 *
 * The reverse-dependency closure is what makes this safe: `internal/model`
 * is imported by nearly everything, so a change there legitimately widens
 * the selection. Go's build and test cache keeps the cost down.
 */
export function affectedPackages(graph, changedPackages) {
  const affected = new Set();
  const queue = [...changedPackages];

  while (queue.length > 0) {
    const pkg = queue.pop();
    if (affected.has(pkg)) continue;
    affected.add(pkg);
    for (const dep of graph.dependents.get(pkg) || []) {
      if (!affected.has(dep)) queue.push(dep);
    }
  }
  return affected;
}

/** Convert import paths to the "./pkg" form `go test` expects. */
export function toTestPatterns(importPaths) {
  return [...importPaths]
    .sort()
    .map((pkg) => "./" + pkg.slice(MODULE_PATH.length + 1));
}

/**
 * Keep only the packages that actually have test files.
 *
 * A package with no tests still needs to be *compiled* for its dependents'
 * tests to run, but `go test` on it does nothing useful — it just reports
 * "no test files". Filtering them keeps the reported selection honest: every
 * package we name is one that can actually fail.
 */
export function packagesWithTests(graph, importPaths) {
  return [...importPaths].filter((pkg) => graph.hasTests.has(pkg));
}
