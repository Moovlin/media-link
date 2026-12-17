#!/usr/bin/env bash
# Systematically verify the affected-tests selection for one changed file at a
# time: does it select every package that has tests and could be affected?
#
# For each file we touch, we compare the tool's Go selection against the set
# of test-bearing packages that (transitively) depend on the file's package.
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
for f in "${FILES[@]}"; do
  [ -f "$f" ] || { echo "SKIP  $f (missing)"; continue; }

  cp "$f" "$TMP/backup"
  printf '\n// affected-audit marker\n' >> "$f"

  # Strip ANSI colour codes, then take the package list.
  sel=$(node scripts/affected-tests.mjs --dry-run 2>/dev/null \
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
exit $fail
