# Affected tests

Run **only the tests affected by your current changes**, instead of the whole
suite. The tool works out what changed in the working tree, works out which
tests that touches, and runs those.

```sh
make test-affected          # or: npm run test:affected
```

## Why

The full suite is `go test ./...` plus 31 JS behavioural tests. When you are
mid-edit on one handler, most of that is noise: it costs minutes and tells you
nothing you did not already know. This tool narrows the run to the packages and
test files your change can actually affect, and it tells you — loudly — when it
cannot prove a change is safe.

## What it selects

**Baseline:** the working tree versus `HEAD` — staged, unstaged and untracked
files. It looks at what you are editing right now, not at what your branch
differs from `main`.

**Go: package level.** A changed package selects itself plus every package
that transitively imports it, because a change in `internal/store` can break
`internal/api`'s tests. The import graph comes from `go list`, never from
guessing.

`go:embed` assets are handled too. `internal/web` embeds the JS, the CSS and
the templates, and `migrations` embeds the SQL; changing one of those changes
the bytes of the embedding package's test binary even though no import moved.
The tool reads the embedded-file list from `go list` and maps each asset back
to its owner. A *deleted* asset is traced to its embedder too, through the
directory it used to live in.

Test-only imports count as edges as well. `go list` reports the imports that
appear only in `_test.go` files separately from the library's own imports, and
they are part of the graph: `internal/store/sqlstore`'s tests import
`internal/store/sqlite`, so a change to the sqlite driver must run the
sqlstore tests even though the library never imports it.

**JS: file level.** Each test in `tests/*.test.js` is selected when a file it
depends on changed. The candidate set is the tests the `test:js` script
actually runs — a test file that exists but is not in that script is never
run, so it is never selected either (the tool says so in its output).

Dependencies come from two places:

- *Automatic* — the test reads its subject off disk with `fs.readFileSync`, so
  the tool finds the path in the test source. The list of candidate files is
  discovered from the working tree rather than hardcoded, so a source file
  added later is visible to inference without touching the tool. Today that
  covers `app.js` (29 tests), `api.js` (3 tests) and `app.css` (1 test).
- *Declared* — `scripts/affected/manifest.json` records the dependencies that
  static analysis cannot see: a JS test that asserts on an API response shape
  depends on the Go handler that produces it, even though it never imports it.

A test that reads source files but yields no inferred dependency is treated as
depending on everything, and reported as a warning — an inference that finds
nothing is a bug in the inference, not a reason to skip the test.

## What it will not do

- **It will not run the full suite** unless you ask: `make test-affected-all`,
  or `node scripts/affected-tests.mjs --all`.
- **It will not silently skip work.** A changed file with no known test
  mapping is reported by name in the output, so you can see that nothing ran
  for it. Coverage is decided per file — a change is only considered covered
  if some selection was made *because of that file*. With `--strict` the
  unmapped files make the tool exit `2`.
- **It will not stop at the first failure.** Every selected test runs; the
  exit status is the aggregate.
- **It will not treat a broken setup as a green run.** A missing git
  working tree, an unreadable manifest, a `test:js` script that names no
  test file, or a test command that cannot be started are all tool errors
  (exit `2`), not passes.

## Escalation

Some changes cannot be narrowed down, so they escalate:

| Changed | Effect |
|---|---|
| `go.mod`, `go.sum` | every Go package |
| `package.json` | every JS test |
| `Makefile`, CI workflows | every Go package |
| `.env.example` | every Go package |
| `.gitignore` | every Go package and every JS test |
| A changed `*_test.go` | that file's package |
| A changed `*.test.js` | that test |
| A changed file under `scripts/affected/` | the selector's own unit tests |

The selector's own source (`scripts/affected-tests.mjs`, `scripts/affected/`)
is deliberately *not* escalated to the application's tests: it is not part of
the application's test surface, and escalating on every edit to the tool
would make the tool useless while you are working on it. Those files are
listed separately in the output, and they do select the selector's own unit
tests — so a regression in the tool cannot ship green under the tool's own
governance.

## What counts as covered

A changed file is covered when some selection was made *because of that
file* — not merely because something else happened to be selected. A few
consequences worth knowing:

- A package with no test files cannot cover anything. A change to
  `cmd/medialink/main.go` runs no test, so it is reported as unmapped.
- A file that escalates the suite (the `Makefile`, `.gitignore`) *is*
  covered: the whole suite ran because of it.
- A file the `//go:embed` pattern excludes (a `_`-prefixed file, say) is
  not credited to the embedder, because its bytes reach no test binary.

## Output

```
[affected-tests] 3 changed file(s) since HEAD:
  M internal/api/handlers/stats.go (go-source)
  M internal/web/web/static/js/app.js (js-source)
  ? internal/api/handlers/new.go (other)

Go packages ./internal/api ./internal/api/handlers ./internal/web
JS tests 29
  tests/media-types.test.js (manifest: internal/api/handlers/stats.go)
  ...

[affected-tests] 1 changed file(s) have no known test mapping — no test was run for them:
  internal/api/handlers/new.go (other)
```

`--explain` adds the reasoning: which package each selection came from, and
which packages were pulled in as dependents rather than changed directly.

## Options

| Flag | Effect |
|---|---|
| `-n`, `--dry-run` | print the selection, run nothing |
| `--all` | run the full suite (explicit opt-in) |
| `--explain` | show why each package and test was selected |
| `--strict` | exit `2` when a changed file has no known test mapping |
| `--base=REF` | compare against `REF` instead of `HEAD` |

## Exit codes

| Code | Meaning |
|---|---|
| `0` | the selected tests passed, or there was nothing to do |
| `1` | a selected test failed |
| `2` | the tool could not compute a selection (not a git tree, bad manifest, no runnable JS tests, a test command that could not start), or `--strict` found unmapped files |

## Keeping the manifest honest

`scripts/affected/manifest.json` is hand-maintained. When you add a JS test,
add it there too — the tool warns about a test that is in the `test:js` script
but missing from the manifest, and the unit test
`the repository manifest covers every JS test file` fails.

The manifest is validated on every run. A reference to a deleted *test file*
is a hard error (exit `2`) — it points at something that will never run. A
reference to a missing *dependency path* is a warning: the dependency may have
been legitimately deleted, and the stale entry should be cleaned up, but that
is not a reason to refuse to run the tests.

## The tool's own tests

```sh
npm run test:affected:unit    # or: make test-affected-unit
```

These cover glob matching, manifest validation, dependency inference and the
git change detection (against real throwaway repositories, not mocks).

There is also an audit script that checks the *selection* itself:

```sh
bash scripts/affected/audit.sh   # included in make test-affected-unit
```

It has two stages:

1. For a list of representative files it touches each one in turn, asks the
   tool what it would run, and compares that against an independently computed
   reverse-dependency closure of the package graph (including the `go:embed`
   owners and the test-only import edges).
2. It checks that every source file a test reads off disk is found by the
   dependency inference. This stage walks the whole source tree rather than
   the tool's own candidate list, so it fails when the inference breaks
   instead of failing with it.

The measurement is taken against a snapshot of the working tree taken before
the marker is added, so exactly one file's effect is observed — otherwise a
pending edit to an escalated file (the `Makefile`, say) would make every
case look wrong. Your branch, index and working tree are left as they were
found.

It is a development aid, not part of the test run.

## How it is wired up

- `scripts/affected-tests.mjs` — entry point: detection, selection, reporting,
  execution.
- `scripts/affected/changes.mjs` — git change detection.
- `scripts/affected/gopkg.mjs` — the Go package graph and selection.
- `scripts/affected/manifest.mjs` — glob matching, manifest loading, validation.
- `scripts/affected/deps.mjs` — JS dependency inference.
- `scripts/affected/runner.mjs` — process execution.
- `scripts/affected/manifest.json` — the dependency manifest.
- `scripts/affected/tests.mjs`, `scripts/affected/changes.test.mjs` — unit tests.
- `scripts/affected/audit.sh` — selection audit against an independent
  computation of the expected package set.

Requires Node and Go on `PATH`. The JS behavioural tests additionally need
`npm install` (for `jsdom`), same as `npm run test:js`.
