/**
 * Unit tests for change detection.
 *
 * These run against real temporary git repositories, so they verify the
 * actual `git` invocation behaviour rather than a mock.
 *
 * Run with: node scripts/affected/changes.test.mjs
 */
"use strict";

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

import { detectChanges } from "./changes.mjs";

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

/** A throwaway git repo with one committed file. */
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "affected-git-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  fs.writeFileSync(path.join(dir, "b.txt"), "two\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

console.log("affected-tests change detection:");

test("a clean repo reports no changes", () => {
  const dir = makeRepo();
  const { files } = detectChanges(dir);
  assert.deepEqual(files, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unstaged modification is detected", () => {
  const dir = makeRepo();
  fs.writeFileSync(path.join(dir, "a.txt"), "changed\n");
  const { files, status } = detectChanges(dir);
  assert.deepEqual(files, ["a.txt"]);
  assert.equal(status.get("a.txt"), "M");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a staged modification is detected", () => {
  const dir = makeRepo();
  fs.writeFileSync(path.join(dir, "a.txt"), "changed\n");
  execFileSync("git", ["add", "a.txt"], { cwd: dir, stdio: "ignore" });
  const { files } = detectChanges(dir);
  assert.deepEqual(files, ["a.txt"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a staged-then-modified file is detected once", () => {
  const dir = makeRepo();
  fs.writeFileSync(path.join(dir, "a.txt"), "staged\n");
  execFileSync("git", ["add", "a.txt"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "a.txt"), "staged then modified\n");
  const { files } = detectChanges(dir);
  assert.deepEqual(files, ["a.txt"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an untracked file is detected", () => {
  const dir = makeRepo();
  fs.writeFileSync(path.join(dir, "new.txt"), "new\n");
  const { files, status } = detectChanges(dir);
  assert.deepEqual(files, ["new.txt"]);
  assert.equal(status.get("new.txt"), "?");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a deleted file is detected", () => {
  const dir = makeRepo();
  fs.rmSync(path.join(dir, "b.txt"));
  const { files, status } = detectChanges(dir);
  assert.deepEqual(files, ["b.txt"]);
  assert.equal(status.get("b.txt"), "D");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a staged deletion is detected", () => {
  const dir = makeRepo();
  fs.rmSync(path.join(dir, "b.txt"));
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  const { files } = detectChanges(dir);
  assert.deepEqual(files, ["b.txt"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a rename reports both the old and the new path", () => {
  const dir = makeRepo();
  execFileSync("git", ["mv", "a.txt", "renamed.txt"], { cwd: dir, stdio: "ignore" });
  const { files, status } = detectChanges(dir);
  assert.ok(files.includes("renamed.txt"), "new path reported");
  assert.ok(files.includes("a.txt"), "old path reported");
  assert.equal(status.get("renamed.txt"), "A");
  assert.equal(status.get("a.txt"), "D");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("multiple changed files are all reported, each once", () => {
  const dir = makeRepo();
  fs.writeFileSync(path.join(dir, "a.txt"), "changed one\n");
  fs.writeFileSync(path.join(dir, "b.txt"), "changed two\n");
  fs.writeFileSync(path.join(dir, "c.txt"), "three\n");
  const { files } = detectChanges(dir);
  assert.deepEqual(files, ["a.txt", "b.txt", "c.txt"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("gitignored files are not reported", () => {
  const dir = makeRepo();
  fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.txt\n");
  fs.writeFileSync(path.join(dir, "ignored.txt"), "nope\n");
  const { files } = detectChanges(dir);
  // .gitignore itself is a change; the ignored file is not.
  assert.ok(!files.includes("ignored.txt"), "ignored file excluded");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unborn HEAD treats every tracked file as changed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "affected-git-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "ignore",
  });
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  const { files } = detectChanges(dir);
  assert.deepEqual(files, ["a.txt"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("files in a subdirectory are reported with their full path", () => {
  const dir = makeRepo();
  fs.mkdirSync(path.join(dir, "sub", "deep"), { recursive: true });
  fs.writeFileSync(path.join(dir, "sub", "deep", "x.txt"), "x\n");
  const { files } = detectChanges(dir);
  assert.deepEqual(files, ["sub/deep/x.txt"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a custom base ref is compared against instead of HEAD", () => {
  const dir = makeRepo();
  // Commit a second change, then make another on top.
  fs.writeFileSync(path.join(dir, "a.txt"), "second\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-q", "-m", "second"], { cwd: dir, stdio: "ignore" });
  const secondCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();

  // Against HEAD (the second commit) nothing changed yet.
  assert.deepEqual(detectChanges(dir).files, []);

  // Change a file after the second commit.
  fs.writeFileSync(path.join(dir, "b.txt"), "third\n");

  // Against HEAD: only b.txt.
  assert.deepEqual(detectChanges(dir).files, ["b.txt"]);

  // Against the first commit: a.txt changed too.
  const files = detectChanges(dir, `${secondCommit}~1`).files;
  assert.ok(files.includes("a.txt"), "a.txt reported against the older base");
  assert.ok(files.includes("b.txt"), "b.txt reported against the older base");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unknown base ref is an error, not an empty change set", () => {
  const dir = makeRepo();
  assert.throws(
    () => detectChanges(dir, "no-such-ref"),
    /base ref not found/
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
