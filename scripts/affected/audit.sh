#!/usr/bin/env bash
# Systematically verify the affected-tests selection for one changed file at a
# time: does it select every package that has tests and could be affected?
#
# For each file we touch, we compare the tool's Go selection against the set
# of test-bearing packages that (transitively) depend on the file's package.
#
# A second stage checks the JS side: every source file a test reads off disk
# must be discoverable by the dependency inference, or the test that reads it
# will not be selected when the file changes.
set -uo pipefail

cd "$(dirname "$0")/../.." || exit 2
REPO_ROOT=$(pwd)
TMP=/tmp/media-link/affected-audit
mkdir -p "$TMP"

FILES=(
  internal/model/model.go
  internal/store/sqlstore/store.go
  internal/store/sqlite/sqlite.go
  internal/store/opener/open.go
  internal/api/handlers/tags.go
  internal/auth/middleware.go
  internal/config/config.go
  internal/web/web.go
  internal/web/web/static/js/app.js
  internal/web/web/static/css/app.css
  internal/web/web/templates/index.html
  migrations/sqlite/0001_init.up.sql
  internal/netguard/netguard.go
)

fail=0

# The audit must measure ONE file's effect. Any other pending change (a
# Makefile edit, an escalated shared-infra file) would leak into the
# measurement and make every package look selected.
#
# So the measurement is taken against a snapshot of the tree WITHOUT the
# pending changes: a temporary commit on a throwaway ref. The touched file
# is then appended on top of that snapshot, and the tool is asked what it
# selects relative to the snapshot. The user's branch and working tree are
# left exactly as they were.
SNAP_REF="refs/audit/affected-tests-snapshot"

cleanup() {
  git update-ref -d "$SNAP_REF" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

# Snapshot the current working tree (tracked + untracked, minus ignored).
# The index is filled from the working tree, a tree object is written from
# it, and a commit is made on top of HEAD. The index is then restored so
# the user's staging state is untouched.
INDEX_TREE_BEFORE=$(git write-tree 2>/dev/null || true)
git add -A -- . >/dev/null 2>&1
SNAP_TREE=$(git write-tree 2>/dev/null || true)
SNAP_COMMIT=$(git commit-tree "$SNAP_TREE" -p HEAD -m "audit snapshot" 2>/dev/null || true)
# Restore the index exactly as it was.
if [ -n "$INDEX_TREE_BEFORE" ]; then
  git read-tree "$INDEX_TREE_BEFORE" 2>/dev/null || true
else
  git reset --mixed HEAD >/dev/null 2>&1
fi
if [ -z "$SNAP_COMMIT" ]; then
  echo "could not create an audit snapshot; skipping"
  exit 2
fi
git update-ref "$SNAP_REF" "$SNAP_COMMIT"

for f in "${FILES[@]}"; do
  [ -f "$f" ] || { echo "SKIP  $f (missing)"; continue; }

  cp "$f" "$TMP/backup"
  printf '\n// affected-audit marker\n' >> "$f"

  # Compare against the snapshot: only this file's change is visible.
  sel=$(node scripts/affected-tests.mjs --dry-run --base="$SNAP_COMMIT" 2>/dev/null \
        | sed 's/\x1b\[[0-9;]*m//g' \
        | grep -a "^Go packages" \
        | sed 's/^Go packages *//')

  # Which test-bearing packages depend on this file's package?
  pkg=$(go list -f '{{.ImportPath}}' "./$(dirname "$f")" 2>/dev/null)
  go list -deps -json ./... > "$TMP/graph.json" 2>/dev/null

  # For a non-Go file the owner is the package that embeds it, not the
  # directory it happens to live in.
  if [ -z "$pkg" ] || ! echo "$f" | grep -q '\.go$'; then
    pkg=$(python3 - "$TMP/graph.json" "$REPO_ROOT" "$f" <<'PY'
import json,os,sys
dec=json.JSONDecoder(); s=open(sys.argv[1]).read(); root=sys.argv[2]; rel=sys.argv[3]
i=0; found=None
while i < len(s):
    while i < len(s) and s[i] in ' \n\t': i+=1
    if i>=len(s): break
    d,i = dec.raw_decode(s,i)
    for e in (d.get('EmbedFiles') or []):
        if os.path.relpath(os.path.join(d['Dir'], e), root) == rel:
            # Every embedder counts, not just the last one.
            found=d['ImportPath'] if not found else found+' '+d['ImportPath']
print(found or '')
PY
)
  fi

  if [ -n "$pkg" ]; then
    rev=$(python3 - "$pkg" "$TMP/graph.json" <<'PY'
import json,sys
# The target may be several packages (a file embedded by more than one).
targets=sys.argv[1].split()
dec=json.JSONDecoder(); s=open(sys.argv[2]).read(); pkgs=[]; i=0
while i < len(s):
    while i < len(s) and s[i] in ' \n\t': i+=1
    if i>=len(s): break
    d,i = dec.raw_decode(s,i); pkgs.append(d)
MOD='github.com/media-link/media-link/'
# Test-only imports count as edges too: a package's _test.go files can
# import a package the library never imports, and a change to that package
# changes the test binary.
def deps_of(p):
    out=set(x for x in (p.get('Deps') or []) if x.startswith(MOD))
    out |= set(x for x in (p.get('TestImports') or []) if x.startswith(MOD))
    out |= set(x for x in (p.get('XTestImports') or []) if x.startswith(MOD))
    out.discard(p['ImportPath'])
    return out
imp={p['ImportPath']: deps_of(p) for p in pkgs}
tests={p['ImportPath'] for p in pkgs
       if (p.get('TestGoFiles') or []) or (p.get('XTestGoFiles') or [])}
rev=set(targets)
changed=True
while changed:
    changed=False
    for p,deps in imp.items():
        if p not in rev and any(d in rev for d in deps):
            rev.add(p); changed=True
for p in sorted(rev):
    if p in tests:
        print('./'+p[len(MOD):])
PY
)
    want=$(echo "$rev" | tr '\n' ' ' | sed 's/ $//')
  else
    want=""
  fi

  cp "$TMP/backup" "$f"

  got=$(echo "$sel" | tr ' ' '\n' | sed 's/[[:space:]]//g' | grep -v '^$' | sort -u | tr '\n' ' ' | sed 's/ $//')
  want=$(echo "$want" | tr ' ' '\n' | sed 's/[[:space:]]//g' | grep -v '^$' | sort -u | tr '\n' ' ' | sed 's/ $//')

  if [ "$got" == "$want" ]; then
    echo "OK    $f"
    echo "        -> $got"
  else
    echo "DIFF  $f"
    echo "        got:  $got"
    echo "        want: $want"
    fail=1
  fi
done

rm -rf "$TMP"

# ---- stage two: JS dependency coverage ---------------------------------
#
# Every source file a test reads must be found by the inference. A file
# that is read but not inferred is a test that will not be selected when
# that file changes.
echo
echo "JS dependency coverage:"

node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
import { inferJsDeps, listJsTestsInPackageJson, jsSourceCandidates }
  from "./scripts/affected/deps.mjs";

const root = process.cwd();
const candidates = jsSourceCandidates(root);
const tests = listJsTestsInPackageJson(root);

// Walk the whole source tree, not just the directories the tool knows
// about, so this check is independent of the tool'"'"'s own candidate list.
function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out.push(path.relative(root, path.join(e.parentPath ?? e.path, e.name)));
  }
  return out;
}
const allSources = walk(path.join(root, "internal")).map((p) => p.split(path.sep).join("/"));

let problems = 0;
for (const test of tests) {
  const text = fs.readFileSync(path.join(root, test), "utf8");
  if (!text.includes("readFileSync")) continue;

  const inferred = inferJsDeps(root, test, candidates);
  const known = new Set([...inferred.files, ...inferred.templates]);

  for (const candidate of allSources) {
    if (!/\.(js|css|html)$/.test(candidate)) continue;
    const base = candidate.slice(candidate.lastIndexOf("/") + 1);
    const flat = candidate.replace(/\//g, "");
    const parent = candidate.split("/").at(-2);
    const mentions =
      text.includes(candidate) ||
      text.includes(flat) ||
      (text.includes(base) && text.includes(parent));
    if (mentions && !known.has(candidate)) {
      console.log(`  MISS  ${test} reads ${candidate} but inference did not find it`);
      problems += 1;
    }
  }
}

console.log(problems === 0
  ? "  OK    every file a test reads is covered by inference"
  : `  ${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
'
js_status=$?

exit $(( fail || js_status ))
