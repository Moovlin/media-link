/**
 * Unit tests for the selection logic of the affected-tests tool.
 *
 * These test the pure functions: glob matching, manifest validation and
 * change classification. They do not shell out to git or go.
 *
 * Run with: node scripts/affected/tests.mjs
 */
"use strict";

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import { globToRegExp, compilePatterns, matchesAny } from "../affected/manifest.mjs";
import { inferJsDeps, listJsTestsInPackageJson, findJsTests, hasJsTestScript } from "../affected/deps.mjs";
import { loadManifest, validateManifest } from "../affected/manifest.mjs";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL - ${name}`);
    console.log(`       ${err.message}`);
  }
}

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "affected-tests-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

console.log("affected-tests unit tests:");

// ---- glob matching ----------------------------------------------------

test("glob * matches within one segment only", () => {
  const re = globToRegExp("internal/*/x.go");
  assert.ok(re.test("internal/api/x.go"));
  assert.ok(!re.test("internal/api/handlers/x.go"));
});

test("glob ** matches across segments", () => {
  const re = globToRegExp("internal/**/x.go");
  assert.ok(re.test("internal/x.go"));
  assert.ok(re.test("internal/api/handlers/x.go"));
});

test("glob ? matches exactly one character", () => {
  const re = globToRegExp("a?c.go");
  assert.ok(re.test("abc.go"));
  assert.ok(!re.test("ac.go"));
  assert.ok(!re.test("abbc.go"));
});

test("glob brace alternatives expand", () => {
  const re = globToRegExp("a.{js,css}");
  assert.ok(re.test("a.js"));
  assert.ok(re.test("a.css"));
  assert.ok(!re.test("a.html"));
});

test("glob dot is literal, not any-character", () => {
  const re = globToRegExp("a.go");
  assert.ok(re.test("a.go"));
  assert.ok(!re.test("axgo"));
});

test("compilePatterns and matchesAny work together", () => {
  const m = compilePatterns(["internal/web/**/*.js", "internal/api/*.go"]);
  assert.ok(matchesAny(m, "internal/web/web/static/js/app.js"));
  assert.ok(matchesAny(m, "internal/api/server.go"));
  assert.ok(!matchesAny(m, "internal/api/handlers/items.go"));
  assert.ok(!matchesAny(m, "README.md"));
});

// ---- manifest ---------------------------------------------------------

test("loadManifest returns defaults for a missing manifest", () => {
  const dir = makeRepo({});
  const manifest = loadManifest(dir);
  assert.deepEqual(manifest.jsTests, {});
  assert.deepEqual(manifest.goPackages, {});
  assert.deepEqual(manifest.extraGoPackages, {});
  fs.rmSync(dir, { recursive: true, force: true });
});

test("loadManifest rejects malformed JSON loudly", () => {
  const dir = makeRepo({
    "scripts/affected/manifest.json": "{ not json",
  });
  assert.throws(() => loadManifest(dir), /not valid JSON/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("validateManifest reports a missing test file as an error", () => {
  const dir = makeRepo({});
  const manifest = {
    jsTests: { "tests/gone.test.js": { dependsOn: [] } },
    goPackages: {},
    extraGoPackages: {},
  };
  const { errors, warnings } = validateManifest(dir, manifest);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /missing test file/);
  assert.equal(warnings.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("validateManifest reports a missing dependency path as a warning", () => {
  const dir = makeRepo({ "tests/ok.test.js": "" });
  const manifest = {
    jsTests: { "tests/ok.test.js": { dependsOn: ["internal/nope.go"] } },
    goPackages: {},
    extraGoPackages: {},
  };
  const { errors, warnings } = validateManifest(dir, manifest);
  // A deleted dependency is a stale manifest entry, not a reason to refuse
  // to run: the file may have been legitimately removed.
  assert.equal(errors.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /missing path/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("validateManifest accepts a healthy manifest", () => {
  const dir = makeRepo({
    "tests/ok.test.js": "",
    "internal/web/web/static/js/app.js": "",
  });
  const manifest = {
    jsTests: {
      "tests/ok.test.js": {
        dependsOn: ["internal/web/web/static/js/app.js"],
      },
    },
    goPackages: {},
    extraGoPackages: {},
  };
  const { errors, warnings } = validateManifest(dir, manifest);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("validateManifest ignores glob patterns as paths", () => {
  const dir = makeRepo({ "tests/ok.test.js": "" });
  const manifest = {
    jsTests: { "tests/ok.test.js": { dependsOn: ["internal/**/*.go"] } },
    goPackages: {},
    extraGoPackages: {},
  };
  const { errors, warnings } = validateManifest(dir, manifest);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- dependency inference ---------------------------------------------

test("inferJsDeps finds a path written as separate join segments", () => {
  const dir = makeRepo({
    "internal/web/web/static/js/app.js": "",
    "tests/t.test.js": `
      const APP_JS = fs.readFileSync(
        path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"),
        "utf8"
      );
    `,
  });
  const deps = inferJsDeps(dir, "tests/t.test.js");
  assert.deepEqual(deps.files, ["internal/web/web/static/js/app.js"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("inferJsDeps finds a path referenced as a full literal", () => {
  const dir = makeRepo({
    "internal/web/web/static/js/api.js": "",
    "tests/t.test.js": `
      const API_JS = fs.readFileSync(
        path.join(__dirname, "..", "internal/web/web/static/js/api.js"), "utf8");
    `,
  });
  const deps = inferJsDeps(dir, "tests/t.test.js");
  assert.deepEqual(deps.files, ["internal/web/web/static/js/api.js"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("inferJsDeps finds a source file that is not on any hardcoded list", () => {
  // The candidate list is discovered from the tree, so a file added later
  // is visible to inference without touching the tool.
  const dir = makeRepo({
    "internal/web/web/static/js/new-widget.js": "",
    "tests/t.test.js": `
      const W = fs.readFileSync(
        path.join(__dirname, "..", "internal", "web", "web", "static", "js", "new-widget.js"),
        "utf8");
    `,
  });
  const deps = inferJsDeps(dir, "tests/t.test.js");
  assert.deepEqual(deps.files, ["internal/web/web/static/js/new-widget.js"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("inferJsDeps returns nothing for a test with no source deps", () => {
  const dir = makeRepo({ "tests/t.test.js": "console.log('hi');" });
  const deps = inferJsDeps(dir, "tests/t.test.js");
  assert.deepEqual(deps.files, []);
  assert.deepEqual(deps.templates, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("inferJsDeps tolerates a missing test file", () => {
  const dir = makeRepo({});
  const deps = inferJsDeps(dir, "tests/gone.test.js");
  assert.deepEqual(deps.files, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- package.json test list -------------------------------------------

test("listJsTestsInPackageJson reads the test:js script", () => {
  const dir = makeRepo({
    "package.json": JSON.stringify({
      scripts: { "test:js": "node tests/a.test.js && node tests/b.test.js" },
    }),
  });
  assert.deepEqual(listJsTestsInPackageJson(dir), [
    "tests/a.test.js",
    "tests/b.test.js",
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("listJsTestsInPackageJson returns empty for a missing package.json", () => {
  const dir = makeRepo({});
  assert.deepEqual(listJsTestsInPackageJson(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("listJsTestsInPackageJson tolerates a missing test:js script", () => {
  const dir = makeRepo({ "package.json": JSON.stringify({ scripts: {} }) });
  assert.deepEqual(listJsTestsInPackageJson(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("listJsTestsInPackageJson finds a nested test path", () => {
  const dir = makeRepo({
    "package.json": JSON.stringify({
      scripts: { "test:js": "node tests/unit/a.test.js && node tests/b.test.js" },
    }),
  });
  assert.deepEqual(listJsTestsInPackageJson(dir), [
    "tests/b.test.js",
    "tests/unit/a.test.js",
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("findJsTests finds a test in a subdirectory", () => {
  const dir = makeRepo({ "tests/unit/deep/a.test.js": "" });
  assert.deepEqual(findJsTests(dir), ["tests/unit/deep/a.test.js"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("hasJsTestScript distinguishes no suite from an unreadable one", () => {
  const withScript = makeRepo({
    "package.json": JSON.stringify({ scripts: { "test:js": "node tests/a.test.js" } }),
  });
  assert.equal(hasJsTestScript(withScript), true);

  const withoutScript = makeRepo({
    "package.json": JSON.stringify({ scripts: { test: "go test ./..." } }),
  });
  assert.equal(hasJsTestScript(withoutScript), false);

  const noPackage = makeRepo({});
  assert.equal(hasJsTestScript(noPackage), false);

  fs.rmSync(withScript, { recursive: true, force: true });
  fs.rmSync(withoutScript, { recursive: true, force: true });
  fs.rmSync(noPackage, { recursive: true, force: true });
});

// ---- the real manifest is healthy --------------------------------------

test("the repository manifest validates", () => {
  const repoRoot = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "..",
    ".."
  );
  const manifest = loadManifest(repoRoot);
  const { errors, warnings } = validateManifest(repoRoot, manifest);
  assert.deepEqual(errors, [], errors.join("; "));
  assert.deepEqual(warnings, [], warnings.join("; "));
});

// ---- the real manifest covers every test that exists ------------------

test("the repository manifest covers every JS test file", () => {
  const repoRoot = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "..",
    ".."
  );
  const manifest = loadManifest(repoRoot);
  const runnable = listJsTestsInPackageJson(repoRoot);
  for (const test of runnable) {
    assert.ok(
      manifest.jsTests[test],
      `${test} is in the test:js script but missing from the manifest`
    );
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
