/**
 * Running the selected tests.
 *
 * Kept separate from selection so the selection logic can be unit-tested
 * without spawning processes.
 */
import { spawn } from "node:child_process";

/**
 * Run a command, streaming its output, and resolve with the exit code.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, label?: string }} opts
 * @returns {Promise<{ code: number, label: string }>}
 */
export function run(command, args, { cwd, env, label }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: "inherit",
    });

    let spawnFailed = false;

    child.on("error", (err) => {
      // The command could not be started at all -- a missing binary, a bad
      // path. That is a tool error, not a failing test, and the caller
      // distinguishes the two.
      spawnFailed = true;
      process.stderr.write(
        `\n[affected-tests] failed to start ${command}: ${err.message}\n`
      );
      resolve({ code: 127, label: label ?? command, spawnFailed: true });
    });

    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        label: label ?? command,
        spawnFailed,
      });
    });
  });
}

/**
 * Run one JS test file with node.
 */
export function runJsTest(testRelPath, repoRoot) {
  return run("node", [testRelPath], {
    cwd: repoRoot,
    label: `js:${testRelPath}`,
  });
}

/**
 * Run `go test` for the given package patterns.
 */
export function runGoTests(patterns, repoRoot) {
  if (patterns.length === 0) {
    return Promise.resolve({ code: 0, label: "go:test" });
  }
  return run("go", ["test", ...patterns], {
    cwd: repoRoot,
    label: "go:test",
  });
}
