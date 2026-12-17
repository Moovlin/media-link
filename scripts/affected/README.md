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
to its owner.

**JS: file level.** Each test in `tests/*.test.js` is selected when a file it
depends on changed. The candidate set is the tests the `test:js` script
actually runs — a test file that exists but is not in that script is never
run, so it is never selected either (the tool says so in its output).

Dependencies come from two places:

- *Automatic* — the test reads its subject off disk with `fs.readFileSync`, so
  the tool finds the path in the test source. Today that covers `app.js` (29
  tests), `api.js` (3 tests) and `app.css` (1 test).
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
  for it. With `--strict` those unmapped files make the tool exit `2`.
- **It will not stop at the first failure.** Every selected test runs; the
  exit status is the aggregate.

## Escalation

Some changes cannot be narrowed down, so they escalate:

| Changed | Effect |
|---|---|
| `go.mod`, `go.sum` | every Go package |
| `package.json`, `package-lock.json` | every JS test |
| `Makefile`, CI workflows | every Go package |
| `.env.example` | every Go package |
| A changed `*_test.go` | that file's package |
| A changed `*.test.js` | that test |

The selector's own source (`scripts/affected-tests.mjs`, `scripts/affected/`)
is deliberately *not* escalated: it is not part of the application's test
surface, and escalating on every edit to the tool would make the tool
useless while you are working on it. Those files are listed separately in
the output instead, so they stay visible.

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
| `2` | the tool could not compute a selection (bad manifest, git/go failure), or `--strict` found unmapped files |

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
npm run test:affected:unit
```

These cover glob matching, manifest validation, dependency inference and the
git change detection (against real throwaway repositories, not mocks).

There is also an audit script that checks the *selection* itself:

```sh
bash scripts/affected/audit.sh
```

For a list of representative files it touches each one in turn, asks the tool
what it would run, and compares that against an independently computed
reverse-dependency closure of the package graph (including `go:embed` owners).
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
