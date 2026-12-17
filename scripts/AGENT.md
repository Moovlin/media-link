# scripts/

Tooling that is not part of the application binary.

## `affected-tests.mjs`

Runs only the tests affected by the current working-tree changes (vs `HEAD`)
instead of the whole suite.

```sh
make test-affected          # run the affected tests
make test-affected-dry      # print the selection, run nothing
make test-affected-all      # the full suite (explicit opt-in)
npm run test:affected:unit  # the tool's own unit tests
```

Go selection is package-level and comes from `go list`: a changed package plus
every package that transitively imports it. `go:embed` assets are mapped back
to their embedding package through `go list`'s embedded-file list, because a
changed asset changes the embedding package's test binary without changing any
import.

JS selection is file-level: a test in `tests/*.test.js` is selected when a file
it depends on changes. Dependencies are inferred from the paths a test reads,
and additionally declared in `scripts/affected/manifest.json` for the
dependencies static analysis cannot see (a JS test that asserts on an API
response shape depends on the Go handler behind it).

Changed files with no known test mapping are reported by name and skipped.
They are never dropped silently; `--strict` turns their presence into a
non-zero exit.

Shared infrastructure escalates rather than being narrowed: `go.mod`,
`go.sum`, the `Makefile`, CI workflows and `.env.example` select every Go
package, and `package.json` selects every JS test. The selector's own source
is the exception — it is not part of the application's test surface, so it is
listed separately instead of escalating.

See `scripts/affected/README.md` for the full description, the flags and the
exit codes.

### Editing the tool

- `scripts/affected/manifest.json` is hand-maintained. Adding a JS test means
  adding it there; the tool warns when a test in the `test:js` script is
  missing from the manifest, and a unit test enforces it.
- The manifest is validated on every run — a reference to a deleted test file
  is a hard error; a reference to a missing dependency path is a warning
  listing the stale entry (a deleted handler is a normal refactor).
- Keep the tool dependency-free: the project has exactly one dev dependency
  (`jsdom`) and the tool must work without `npm install`.

Temporary artifacts any of these scripts produce belong under
`/tmp/media-link/` — see the root `AGENT.md`.
