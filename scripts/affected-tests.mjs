#!/usr/bin/env node
/**
 * affected-tests — run only the tests affected by the current changes.
 *
 * Baseline: the working tree versus HEAD (staged, unstaged and untracked
 * files). Selection is package-level for Go and file-level for the JS
 * behavioural suite.
 *
 * Usage:
 *   node scripts/affected-tests.mjs            # detect and run affected tests
 *   node scripts/affected-tests.mjs --dry-run  # print the selection, run nothing
 *   node scripts/affected-tests.mjs --all      # run everything (explicit opt-in)
 *   node scripts/affected-tests.mjs --explain  # print the plan and why
 *
 * Exit codes:
 *   0  all selected tests passed, or there was nothing to do
 *   1  a selected test failed
 *   2  the selection could not be computed (bad manifest, git/go failure)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import { detectChanges } from "./affected/changes.mjs";
import {
  buildPackageGraph,
  ownerPackage,
  embedOwnerPackages,
  affectedPackages,
  packagesWithTests,
  resolvePackage,
  toTestPatterns,
} from "./affected/gopkg.mjs";
import {
  compilePatterns,
  matchesAny,
  loadManifest,
  validateManifest,
} from "./affected/manifest.mjs";
import {
  inferJsDeps,
  findJsTests,
  listJsTestsInPackageJson,
  jsSourceCandidates,
  hasJsTestScript,
} from "./affected/deps.mjs";
import { runJsTest, runGoTests } from "./affected/runner.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * The repository the tool operates on.
 *
 * Normally the repo the tool itself lives in. When the current working
 * directory is inside a git working tree, that one is used instead, so the
 * tool can be pointed at a checkout from anywhere.
 */
function resolveRepoRoot() {
  const fromCwd = process.cwd();
  try {
    execFileSync("git", ["rev-parse", "--git-dir"], {
      cwd: fromCwd,
      stdio: "ignore",
    });
    // Only use the cwd when it actually contains this tool's manifest, so a
    // random git repo elsewhere cannot be picked up by accident.
    if (
      fs.existsSync(path.join(fromCwd, "scripts", "affected", "manifest.json"))
    ) {
      return fromCwd;
    }
  } catch {
    // Not a git working tree; fall through to the script's own repo.
  }
  return path.resolve(HERE, "..");
}

const REPO_ROOT = resolveRepoRoot();

const C = {
  reset: "[0m",
  bold: "[1m",
  dim: "[2m",
  red: "[31m",
  green: "[32m",
  yellow: "[33m",
  cyan: "[36m",
};

function parseArgs(argv) {
  const args = {
    dryRun: false,
    all: false,
    explain: false,
    strict: false,
    base: null,
  };
  for (const raw of argv) {
    if (raw === "--dry-run" || raw === "-n") args.dryRun = true;
    else if (raw === "--all") args.all = true;
    else if (raw === "--explain") args.explain = true;
    else if (raw === "--strict") args.strict = true;
    else if (raw.startsWith("--base=")) args.base = raw.slice("--base=".length);
    else if (raw === "--help" || raw === "-h") args.help = true;
    else {
      console.error(`unknown argument: ${raw}`);
      args.help = true;
    }
  }
  return args;
}

function usage() {
  console.log(`affected-tests — run only the tests affected by the current changes

Usage:
  node scripts/affected-tests.mjs [options]

Options:
  -n, --dry-run     print what would run, run nothing
      --all         run the full suite (explicit opt-in; not the default)
      --explain     print the selection plan with the reason for each choice
      --strict      exit 2 when a changed file has no known test mapping
      --base=REF    compare against REF instead of HEAD
  -h, --help        show this help

Exit codes:
  0  the selected tests passed (or there was nothing to do)
  1  a selected test failed
  2  the tool could not compute a selection, or --strict found unmapped files
`);
}

/**
 * Classify a changed path so we can report on it.
 */
function classify(relPath) {
  if (relPath.endsWith("_test.go")) return "go-test";
  if (relPath.endsWith(".go")) return "go-source";
  if (relPath.endsWith(".test.js")) return "js-test";
  // Any JavaScript is client-side source, wherever it lives. A stray .js
  // file outside the known static directories is exactly the kind of thing
  // that would otherwise slip through unnoticed.
  if (relPath.endsWith(".js")) return "js-source";
  if (relPath.startsWith("internal/web/web/static/css/")) return "css-source";
  if (relPath.startsWith("internal/web/web/templates/")) return "template";
  if (relPath.startsWith("migrations/")) return "migration";
  if (relPath.startsWith("docs/") || relPath.endsWith(".md")) return "docs";
  if (relPath === "go.mod" || relPath === "go.sum") return "gomod";
  if (relPath === "package.json" || relPath === "package-lock.json") return "npm";
  return "other";
}

/**
 * Select the JS tests affected by the change set.
 *
 * @returns {{ selected: string[], reasons: Map<string,string[]>, causedBy: Map<string,Set<string>>, notInScript: string[], warnings: string[], problems: string[] }}
 */
function selectJsTests(repoRoot, manifest, changedFiles) {
  const reasons = new Map();
  const selected = new Set();
  const warnings = [];
  const problems = [];

  // The changed file that caused each test to be selected. Recorded
  // structurally, so the per-file coverage check cannot drift from the
  // selection it describes.
  const causedBy = new Map();

  const note = (test, reason, file) => {
    if (!reasons.has(test)) reasons.set(test, []);
    const list = reasons.get(test);
    if (!list.includes(reason)) list.push(reason);
    selected.add(test);
    if (file) {
      if (!causedBy.has(file)) causedBy.set(file, new Set());
      causedBy.get(file).add(test);
    }
  };

  // Only tests that `npm run test:js` actually runs are candidates.
  const runnable = new Set(listJsTestsInPackageJson(repoRoot));
  const allTests = findJsTests(repoRoot);
  const notInScript = allTests.filter((t) => !runnable.has(t));

  // A test suite that exists but is not wired up must not look like "no
  // test was affected". If the "test:js" script names no test file --
  // because it was rewritten to a glob or a runner -- the tool cannot know
  // what would run, and that is a configuration error.
  if (runnable.size === 0 && (allTests.length > 0 || hasJsTestScript(repoRoot))) {
    problems.push(
      "the \"test:js\" script names no test file, so no JS test can be selected"
    );
  }

  // A changed test file selects itself.
  for (const file of changedFiles) {
    if (file.endsWith(".test.js") && runnable.has(file)) {
      note(file, "the test file itself changed", file);
    }
  }

  // A change to the selector's own source selects the selector's own
  // tests. These are not part of the "test:js" script -- they are the
  // tool's unit tests -- but a regression in the selector must not ship
  // green under the selector's own governance.
  const toolTests = TOOL_TEST_FILES.filter((t) =>
    fs.existsSync(path.join(repoRoot, t))
  );
  const toolChanged = changedFiles.filter((f) =>
    matchesAny(compilePatterns(TOOL_PATHS), f)
  );
  if (toolChanged.length > 0) {
    for (const test of toolTests) {
      note(test, `selector changed: ${toolChanged.join(", ")}`);
    }
    for (const file of toolChanged) {
      if (!causedBy.has(file)) causedBy.set(file, new Set());
      for (const test of toolTests) causedBy.get(file).add(test);
    }
  }

  // Shared JS infrastructure escalates to every JS test.
  const escalateAll = changedFiles.filter((f) => {
    const eco = sharedInfraEcosystem(f);
    return eco === "js" || eco === "both";
  });
  if (escalateAll.length > 0) {
    for (const test of runnable) {
      note(test, `test runner changed: ${escalateAll.join(", ")}`);
    }
    // An escalation covers every file of its ecosystem, not just the one
    // that triggered it.
    for (const file of escalateAll) {
      if (!causedBy.has(file)) causedBy.set(file, new Set());
      for (const test of runnable) causedBy.get(file).add(test);
    }
  }

  // Manifest-declared dependencies. A manifest entry for a test that is not
  // in the "test:js" script is a stale entry: that test never runs, so
  // selecting it would contradict the runnable set.
  for (const [test, spec] of Object.entries(manifest.jsTests)) {
    if (!runnable.has(test)) continue;
    const matchers = compilePatterns(spec.dependsOn);
    for (const file of changedFiles) {
      if (matchesAny(matchers, file)) {
        note(test, `manifest: ${file}`, file);
        break;
      }
    }
  }

  // Auto-inferred dependencies. The candidate list is computed once, from
  // the working tree, so a source file added today is visible to inference
  // today.
  const candidates = jsSourceCandidates(repoRoot);
  for (const test of runnable) {
    const { files, templates } = inferJsDeps(repoRoot, test, candidates);
    const deps = [...files, ...templates];
    if (deps.length === 0) {
      // A test that reads no source file yields no dependency. That is
      // almost certainly a broken inference rule rather than a test with no
      // dependencies — treat it as "depends on everything" so the failure
      // mode is a redundant test run, never a silently skipped one.
      if (readsSourceFiles(repoRoot, test)) {
        warnings.push(
          `${test} reads source files but no dependency could be inferred; running it always`
        );
        note(test, "dependency inference failed (safety net)");
      }
      continue;
    }
    const matchers = compilePatterns(deps);
    for (const file of changedFiles) {
      if (matchesAny(matchers, file)) {
        note(test, `auto-detected: ${file}`, file);
        break;
      }
    }
  }

  return {
    selected: [...selected].sort(),
    reasons,
    causedBy,
    notInScript,
    warnings,
    problems,
  };
}

/**
 * True when a test file reads something off disk. Used as the signal that a
 * test *should* have had dependencies but the inference found none.
 */
function readsSourceFiles(repoRoot, testRelPath) {
  const abs = path.join(repoRoot, testRelPath);
  try {
    const text = fs.readFileSync(abs, "utf8");
    return text.includes("readFileSync") || text.includes("readFile(");
  } catch {
    return false;
  }
}

/**
 * Files that change the whole test setup and therefore escalate to the
 * full suite for that ecosystem. These are the classic silent-skip vector:
 * they map to no single test, but breaking them breaks everything.
 */
const SHARED_INFRA = {
  // Any Go-side change: go.mod/go.sum move every dependency.
  "go.mod": "go",
  "go.sum": "go",
  // The JS test runner itself. package-lock.json is gitignored, so it can
  // never appear in the change list.
  "package.json": "js",
};

/**
 * Paths that change how the suite is invoked, per ecosystem.
 *
 * These escalate rather than being skipped: a broken runner must not look
 * like "no test was affected".
 */
const SHARED_INFRA_GLOBS = [
  // The documented entry points for the suites.
  { pattern: "Makefile", ecosystem: "go" },
  { pattern: ".github/workflows/*", ecosystem: "go" },
  // The environment contract the config package reads.
  { pattern: ".env.example", ecosystem: "go" },
  // .gitignore decides what the change detector can see at all: a change
  // to it can hide or reveal files, so it escalates to both suites.
  { pattern: ".gitignore", ecosystem: "both" },
];

/**
 * Paths that change the selector itself.
 *
 * These are not escalated to the APPLICATION's tests: the tool's own source
 * is not part of the application's test surface, and escalating on every
 * edit to the tool would make the tool useless while you are working on
 * it.
 *
 * They do select the tool's OWN tests (scripts/affected/tests.mjs and
 * scripts/affected/changes.test.mjs), so a regression in the selector
 * cannot ship green under the selector's own governance.
 */
const TOOL_PATHS = [
  "scripts/affected-tests.mjs",
  "scripts/affected/**",
];

/**
 * The selector's own test files. They are not part of the "test:js"
 * script -- that script runs the application's behavioural tests -- but a
 * change to the selector selects them.
 */
const TOOL_TEST_FILES = [
  "scripts/affected/tests.mjs",
  "scripts/affected/changes.test.mjs",
];

/**
 * The ecosystem a shared-infrastructure path escalates to, or null.
 */
function sharedInfraEcosystem(filePath) {
  const direct = SHARED_INFRA[filePath];
  if (direct) return direct;

  for (const { pattern, ecosystem } of SHARED_INFRA_GLOBS) {
    if (matchesAny(compilePatterns([pattern]), filePath)) return ecosystem;
  }
  return null;
}

/**
 * Select the Go packages affected by the change set.
 */
function selectGoPackages(graph, manifest, changedFiles, status) {
  const reasons = new Map();
  const changedPkgs = new Set();
  const escalateAll = [];
  const manifestProblems = [];

  // The changed file that caused each package to be selected. This is
  // tracked structurally rather than parsed back out of the reason strings,
  // so the per-file coverage check cannot drift from the selection.
  const causedBy = new Map();

  const note = (pkg, reason, file) => {
    if (!reasons.has(pkg)) reasons.set(pkg, new Set());
    reasons.get(pkg).add(reason);
    changedPkgs.add(pkg);
    if (file) {
      if (!causedBy.has(file)) causedBy.set(file, new Set());
      causedBy.get(file).add(pkg);
    }
  };

  for (const file of changedFiles) {
    // Shared infrastructure escalates to every package.
    const infra = sharedInfraEcosystem(file);
    if (infra === "go" || infra === "both") {
      escalateAll.push(file);
      continue;
    }

    if (!file.endsWith(".go")) {
      // A go:embed asset is invisible to the import graph, but the
      // embedding package's test binary links the new bytes.
      const deleted = status.get(file) === "D";
      for (const embedder of embedOwnerPackages(graph, file, { deleted })) {
        note(embedder, `embedded asset changed: ${file}`, file);
      }
      continue;
    }

    // A changed test file selects its own package.
    if (file.endsWith("_test.go")) {
      const pkg = ownerPackage(graph, file);
      if (pkg) note(pkg, `test file changed: ${file}`, file);
      continue;
    }

    const pkg = ownerPackage(graph, file);
    if (pkg) note(pkg, `source changed: ${file}`, file);
  }

  // Manifest-declared extra edges: a changed path can pull in a package that
  // the import graph does not know about.
  for (const [rawPkg, spec] of Object.entries(manifest.extraGoPackages)) {
    const pkg = resolvePackage(graph, rawPkg);
    if (!pkg) {
      // A manifest key that matches no package is a configuration error:
      // the edge it declares would never run anything.
      manifestProblems.push(
        `manifest: extraGoPackages names an unknown package: ${rawPkg}`
      );
      continue;
    }
    const deps = Array.isArray(spec) ? spec : spec.dependsOn ?? [];
    const matchers = compilePatterns(deps);
    for (const file of changedFiles) {
      if (matchesAny(matchers, file)) {
        note(pkg, `manifest edge: ${file}`, file);
        break;
      }
    }
  }

  // A changed migration affects the packages that embed them. The embed
  // map covers the `migrations` package itself; the manifest's
  // extraGoPackages edges add the packages whose handlers read the schema
  // (internal/api, internal/store, internal/store/sqlstore). Declaring
  // that in one place keeps it from drifting between two sources of truth.

  if (escalateAll.length > 0) {
    for (const pkg of graph.packages) {
      note(pkg, `dependency manifest changed: ${escalateAll.join(", ")}`);
    }
    // An escalation covers every file of its ecosystem, not just the file
    // that triggered it: a go.mod change moves every dependency, so every
    // Go file in the tree is affected by it.
    for (const file of escalateAll) {
      for (const pkg of graph.packages) {
        if (!causedBy.has(file)) causedBy.set(file, new Set());
        causedBy.get(file).add(pkg);
      }
    }
  }

  const affected = affectedPackages(graph, changedPkgs);
  return { affected, changedPkgs, reasons, escalateAll, manifestProblems, causedBy };
}

/**
 * Which changed files could not be mapped to any test.
 *
 * These are reported, never silently dropped: an unmapped change means we
 * cannot prove a test was unnecessary.
 */
/**
 * Which changed files could not be mapped to any test.
 *
 * These are reported, never silently dropped: an unmapped change means we
 * cannot prove a test was unnecessary.
 *
 * Coverage is decided PER FILE, not per run: a change is covered only if
 * some selection was made *because of that file*. Deciding it per run would
 * claim that an unrelated file is covered just because something else
 * happened to select a test.
 */
function findUnmapped(changedFiles, go, js, graph, status) {
  const unmapped = [];
  const toolFiles = [];

  // The packages each changed file caused to be selected, recorded by the
  // selection itself.
  const goCoveredBy = go.causedBy;

  // A package that has no test files cannot cover anything on its own:
  // selecting it runs no test. What matters is whether the change
  // reached a package that DOES have tests -- either directly, or through
  // the dependent closure.
  //
  // So coverage is decided against the packages that actually ran, not
  // against the packages that were merely named.
  const packagesThatRan = new Set(
    toTestPatterns(packagesWithTests(graph, go.affected)).map(
      (pattern) => pattern.replace(/^\.\//, "")
    )
  );
  const ranFor = (file) => {
    const caused = goCoveredBy.get(file);
    if (!caused) return false;
    // The caused package itself, plus everything that depends on it.
    const closure = affectedPackages(graph, caused);
    for (const pkg of closure) {
      if (graph.hasTests.has(pkg)) return true;
    }
    return false;
  };

  for (const file of changedFiles) {
    const kind = classify(file);

    // The tool's own source is not part of the application's test surface.
    // It is listed separately so it stays visible without pretending it
    // needs the app's tests.
    if (matchesAny(compilePatterns(TOOL_PATHS), file)) {
      toolFiles.push(file);
      continue;
    }

    // Documentation carries no test obligation.
    if (kind === "docs") continue;

    let covered = false;

    if (
      kind === "go-test" ||
      kind === "go-source" ||
      kind === "migration" ||
      kind === "gomod"
    ) {
      covered = (goCoveredBy.get(file)?.size ?? 0) > 0;
      // A Go file with no owning package (a file in a directory that is not
      // a package) is only covered if a manifest edge claimed it.
      if (!covered && kind === "go-source") {
        covered = ownerPackage(graph, file) !== null;
      }
      // Selecting a package that has no tests runs no test, so it covers
      // nothing. A change to such a package is reported instead.
      if (covered && !ranFor(file)) {
        covered = false;
      }
    } else if (kind === "js-test") {
      covered = js.reasons.has(file);
    } else if (
      kind === "js-source" ||
      kind === "css-source" ||
      kind === "template"
    ) {
      // Covered when a JS test was selected *because of this file*, or when
      // the file is embedded into a Go package selected because of it.
      covered = js.causedBy.has(file);
      if (!covered) {
        const deleted = status.get(file) === "D";
        for (const embedder of embedOwnerPackages(graph, file, { deleted })) {
          if (goCoveredBy.get(file)?.has(embedder)) {
            covered = true;
            break;
          }
        }
      }
    } else if (kind === "npm") {
      // package.json escalates the JS suite; nothing else is claimed.
      covered = true;
    } else {
      // "other": compose files, deploy manifests, the e2e scripts, and the
      // shared infrastructure files that escalate. A file that escalates
      // IS covered -- the whole suite ran because of it. A file with no
      // known mapping is not: a change that quietly has no test behind it
      // must not look like a change that needed none.
      covered = sharedInfraEcosystem(file) !== null;
    }

    if (!covered) unmapped.push({ file, kind });
  }

  return { unmapped, toolFiles };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return 0;
  }

  const repoRoot = REPO_ROOT;

  // ---- explicit full-suite opt-in -------------------------------------
  if (args.all) {
    const tests = listJsTestsInPackageJson(repoRoot);
    const allTests = findJsTests(repoRoot);

    // The same guard as the selection path: a "test:js" script that names
    // no test file means the full suite would run ZERO JS tests and still
    // exit 0. That is a broken runner, not a passing suite.
    if (tests.length === 0 && (allTests.length > 0 || hasJsTestScript(repoRoot))) {
      console.error(
        `${C.red}[affected-tests]${C.reset} the "test:js" script names no test file, so the full suite would run no JS test.`
      );
      return 2;
    }

    console.log(
      `${C.bold}[affected-tests]${C.reset} --all: the full suite — ${tests.length} JS test file(s) and every Go package.`
    );

    if (args.dryRun) {
      console.log(
        `\n${C.bold}[affected-tests]${C.reset} dry run — nothing was executed.`
      );
      return 0;
    }

    const goCode = (await runGoTests(["./..."], repoRoot)).code;
    let jsCode = 0;
    let toolError = false;
    for (const test of tests) {
      const result = await runJsTest(test, repoRoot);
      if (result.spawnFailed) toolError = true;
      else if (result.code !== 0) jsCode = result.code;
    }
    if (toolError) return 2;
    return goCode !== 0 || jsCode !== 0 ? 1 : 0;
  }

  // ---- detect changes -------------------------------------------------
  const base = args.base ?? "HEAD";
  let changed;
  try {
    changed = detectChanges(repoRoot, base);
  } catch (err) {
    console.error(`${C.red}[affected-tests]${C.reset} ${err.message}`);
    return 2;
  }

  const manifest = loadManifest(repoRoot);
  const { errors: manifestErrors, warnings: manifestWarnings } =
    validateManifest(repoRoot, manifest);
  if (manifestErrors.length > 0) {
    console.error(`${C.red}[affected-tests]${C.reset} manifest problems:`);
    for (const p of manifestErrors) console.error(`  - ${p}`);
    return 2;
  }
  if (manifestWarnings.length > 0) {
    console.log(
      `${C.yellow}[affected-tests]${C.reset} ${manifestWarnings.length} manifest warning(s) — stale entries to clean up:`
    );
    for (const p of manifestWarnings) console.log(`  ${p}`);
  }

  if (changed.files.length === 0) {
    console.log(
      `${C.green}[affected-tests]${C.reset} no changes since ${base} — nothing to test.`
    );
    return 0;
  }

  // ---- select ----------------------------------------------------------
  let graph;
  try {
    graph = buildPackageGraph(repoRoot);
  } catch (err) {
    console.error(`${C.red}[affected-tests]${C.reset} ${err.message}`);
    return 2;
  }

  const go = selectGoPackages(graph, manifest, changed.files, changed.status);
  if (go.manifestProblems.length > 0) {
    console.error(`${C.red}[affected-tests]${C.reset} manifest problems:`);
    for (const p of go.manifestProblems) console.error(`  - ${p}`);
    return 2;
  }
  const js = selectJsTests(repoRoot, manifest, changed.files);
  if (js.problems.length > 0) {
    console.error(`${C.red}[affected-tests]${C.reset} configuration problems:`);
    for (const p of js.problems) console.error(`  - ${p}`);
    return 2;
  }
  const goPatterns = toTestPatterns(packagesWithTests(graph, go.affected));
  const { unmapped, toolFiles } = findUnmapped(changed.files, go, js, graph, changed.status);

  // ---- report the plan -------------------------------------------------
  console.log(`${C.bold}[affected-tests]${C.reset} ${changed.files.length} changed file(s) since ${base}:`);
  for (const file of changed.files) {
    const code = changed.status.get(file);
    console.log(`  ${C.cyan}${code}${C.reset} ${file} ${C.dim}(${classify(file)})${C.reset}`);
  }

  console.log(
    `\n${C.bold}Go packages${C.reset} ${goPatterns.length ? C.green + goPatterns.join(" ") + C.reset : C.yellow + "(none)" + C.reset}`
  );

  if (js.selected.length > 0) {
    console.log(`${C.bold}JS tests${C.reset} ${C.green}${js.selected.length}${C.reset}`);
    for (const test of js.selected) {
      const why = (js.reasons.get(test) ?? []).join("; ");
      console.log(`  ${test} ${C.dim}(${why})${C.reset}`);
    }
  } else {
    console.log(`${C.bold}JS tests${C.reset} ${C.yellow}(none)${C.reset}`);
  }

  if (js.notInScript.length > 0) {
    console.log(
      `${C.yellow}[affected-tests]${C.reset} ${js.notInScript.length} test file(s) exist but are not in the "test:js" script and are never run:`
    );
    for (const t of js.notInScript) console.log(`  ${t}`);
  }

  if (js.warnings.length > 0) {
    console.log(
      `\n${C.yellow}[affected-tests]${C.reset} ${js.warnings.length} warning(s):`
    );
    for (const w of js.warnings) console.log(`  ${w}`);
  }

  if (unmapped.length > 0) {
    console.log(
      `\n${C.yellow}[affected-tests]${C.reset} ${unmapped.length} changed file(s) have no known test mapping — no test was run for them:`
    );
    for (const { file, kind } of unmapped) {
      console.log(`  ${file} ${C.dim}(${kind})${C.reset}`);
    }
  }

  if (toolFiles.length > 0) {
    console.log(
      `\n${C.dim}[affected-tests]${C.reset} ${toolFiles.length} changed file(s) belong to the selector itself (not the app's test surface):`
    );
    for (const file of toolFiles) console.log(`  ${C.dim}${file}${C.reset}`);
  }

  if (args.explain && go.reasons.size > 0) {
    console.log(`\n${C.bold}Why each Go package was selected${C.reset}`);
    for (const pkg of [...go.reasons.keys()].sort()) {
      console.log(`  ${pkg.replace("github.com/media-link/media-link/", "")}:`);
      for (const reason of go.reasons.get(pkg)) console.log(`    - ${reason}`);
    }
    const dependentsOnly = [...go.affected].filter(
      (p) => !go.changedPkgs.has(p)
    );
    if (dependentsOnly.length > 0) {
      console.log(
        `\n${C.dim}Also included as dependents of the changed packages:${C.reset}`
      );
      console.log(
        `  ${dependentsOnly.map((p) => p.replace("github.com/media-link/media-link/", "")).join(" ")}`
      );
    }
  }

  if (args.dryRun) {
    console.log(`\n${C.bold}[affected-tests]${C.reset} dry run — nothing was executed.`);
    if (args.strict && unmapped.length > 0) return 2;
    return 0;
  }

  // ---- run -------------------------------------------------------------
  console.log(`\n${C.bold}[affected-tests]${C.reset} running selection...`);

  let failed = false;
  let toolError = false;

  if (goPatterns.length > 0) {
    console.log(`\n${C.bold}--- go test ${goPatterns.join(" ")} ---${C.reset}`);
    const result = await runGoTests(goPatterns, repoRoot);
    if (result.spawnFailed) toolError = true;
    else if (result.code !== 0) failed = true;
  }

  if (js.selected.length > 0) {
    console.log(`\n${C.bold}--- JS tests ---${C.reset}`);
    for (const test of js.selected) {
      console.log(`${C.dim}-> ${test}${C.reset}`);
      const result = await runJsTest(test, repoRoot);
      if (result.spawnFailed) toolError = true;
      else if (result.code !== 0) failed = true;
    }
  }

  if (toolError) {
    console.error(
      `\n${C.red}[affected-tests]${C.reset} a test command could not be started — this is a tool error, not a test failure.`
    );
    return 2;
  }

  if (failed) {
    console.error(`\n${C.red}[affected-tests]${C.reset} some selected tests failed.`);
    return 1;
  }

  if (args.strict && unmapped.length > 0) {
    console.error(
      `\n${C.red}[affected-tests]${C.reset} --strict: ${unmapped.length} changed file(s) have no known test mapping.`
    );
    return 2;
  }

  console.log(`\n${C.green}[affected-tests]${C.reset} all selected tests passed.`);
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`${C.red}[affected-tests]${C.reset} unexpected error: ${err.stack ?? err.message}`);
    process.exitCode = 2;
  });
