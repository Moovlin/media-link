/**
 * Change detection: which files in the working tree differ from HEAD.
 *
 * Baseline is the working tree vs HEAD (staged + unstaged + untracked), as
 * agreed: this is the thing you are actively editing right now.
 */
import { execFileSync } from "node:child_process";

/** Run git in `cwd` and return trimmed stdout, or "" when git fails. */
function git(args, { allowFail = false, cwd } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  } catch (err) {
    if (allowFail) return "";
    throw new Error(`git ${args.join(" ")} failed: ${err.message}`);
  }
}

/**
 * The subset of the given paths that git ignores.
 *
 * Batched through a single `git check-ignore --stdin` call: one process per
 * file is wasteful on a large changeset, and this runs on every invocation.
 */
function filterIgnored(repoRoot, paths) {
  if (paths.length === 0) return new Set();

  const ignored = new Set();
  let stdout;
  try {
    stdout = execFileSync("git", ["check-ignore", "--stdin", "-z"], {
      cwd: repoRoot,
      input: paths.join("\0"),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch (err) {
    // git check-ignore exits 1 when nothing matched, which is not an error.
    if (err.stdout) stdout = err.stdout;
    else return ignored;
  }

  for (const path of stdout.split("\0")) {
    if (path) ignored.add(path);
  }
  return ignored;
}

/**
 * List the files changed in the working tree relative to a base ref.
 *
 * @param {string} repoRoot
 * @param {string} [base] the ref to compare against; defaults to HEAD
 * @returns {{ files: string[], status: Map<string,string> }}
 *   `files` are repo-relative POSIX paths; `status` maps path -> git status
 *   code (M, A, D, R, ? for untracked).
 */
export function detectChanges(repoRoot, base = "HEAD") {
  const status = new Map();
  const opts = { cwd: repoRoot };

  // Hard requirement: this must be a git working tree. Without this check a
  // failure anywhere below degrades to "no changes", which is a green run
  // that tested nothing.
  const gitDir = git(["rev-parse", "--git-dir"], { allowFail: true, ...opts });
  if (!gitDir) {
    throw new Error(
      `not a git working tree: ${repoRoot} (git rev-parse --git-dir failed)`
    );
  }

  // An unborn HEAD (a fresh repo with no commits) has nothing to diff
  // against; every tracked file is "changed". `git diff HEAD` fails there,
  // so fall back to listing the index.
  const hasHead = git(["rev-parse", "--verify", "HEAD"], {
    allowFail: true,
    ...opts,
  });
  const unborn = hasHead === "";

  // A base ref that does not exist is a user error, not an empty change set.
  if (!unborn) {
    const hasBase = git(["rev-parse", "--verify", `${base}^{commit}`], {
      allowFail: true,
      ...opts,
    });
    if (!hasBase) {
      throw new Error(`base ref not found: ${base}`);
    }
  }

  // Tracked modifications, additions, deletions and renames. --name-status
  // gives us the code per path; renames come as "R100<old>\t<new>".
  // This one must not be allowed to fail silently: a diff that cannot be
  // computed is an error, not an empty change set.
  const nameStatus = unborn
    ? ""
    : git(["diff", "--name-status", "-z", base], { ...opts });
  if (nameStatus) {
    // With -z the stream is a sequence of NUL-separated fields:
    //   status \0 path \0 [status \0 path \0 ...]
    // For a rename it is:  R100 \0 oldpath \0 newpath \0
    const fields = nameStatus.split("\0").filter((f) => f !== "");
    for (let i = 0; i < fields.length; ) {
      const code = fields[i];
      if (code.startsWith("R") || code.startsWith("C")) {
        // Rename/copy: old path then new path.
        const oldPath = fields[i + 1];
        const newPath = fields[i + 2];
        i += 3;
        if (oldPath) status.set(oldPath, "D");
        if (newPath) status.set(newPath, "A");
        continue;
      }
      const filePath = fields[i + 1];
      i += 2;
      if (!filePath) continue;
      status.set(filePath, code[0]);
    }
  }

  // Untracked (but not ignored) files. --others --exclude-standard already
  // respects .gitignore; the check-ignore sweep below is belt-and-braces.
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"], {
    ...opts,
  });
  if (untracked) {
    for (const filePath of untracked.split("\0")) {
      if (filePath && !status.has(filePath)) status.set(filePath, "?");
    }
  }

  // An unborn HEAD means there is no baseline: everything in the index is
  // new. Treat the whole tree as changed.
  if (unborn) {
    const tracked = git(["ls-files", "-z"], { ...opts });
    if (tracked) {
      for (const filePath of tracked.split("\0")) {
        if (filePath && !status.has(filePath)) status.set(filePath, "A");
      }
    }
  }

  const ignored = filterIgnored(repoRoot, [...status.keys()]);

  const files = [];
  for (const path of status.keys()) {
    if (ignored.has(path)) continue;
    files.push(path);
  }

  files.sort();
  return { files, status };
}
