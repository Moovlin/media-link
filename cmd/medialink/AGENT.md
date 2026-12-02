# cmd/medialink

The `main` package and sole entrypoint of the binary (`main.go`).

- `run()` loads config, builds the logger, then dispatches on the first CLI arg:
  `serve` (default), `migrate`, `token`, `re-enrich`, or `healthcheck`; unknown
  commands fail.
- `serve()` opens + migrates the store via `store/opener`, constructs the metadata
  fetcher, authenticator and API server, and runs an `http.Server` with timeouts.
  It waits on SIGINT/SIGTERM and drains with a 10s `Shutdown`, then closes the DB.
- `tokenCommand()` implements `token create|list|revoke`: generates tokens via
  `auth.Generate()` (raw value shown once), lists them in a table, and revokes by
  full ID or prefix.
- `reEnrichCommand()` parses `re-enrich [--force] [--overwrite] [--limit N]
  [--dry-run]`, opens the store and delegates the walk to `internal/reenrich`;
  it then prints the scanned/fetched/updated/skip/failure summary. Pacing and
  the network loop live in the package, so this file stays thin.
- `healthcheck()` does a loopback GET to `/healthz` with a 2s timeout; used by
  the container's Docker `HEALTHCHECK` (the binary checks itself, so the image
  needs no curl).
- `newLogger()` configures `slog` from `LOG_LEVEL` / `LOG_FORMAT`.

`Version` for `/version` is injected here indirectly through
`internal/api.Version` via `-ldflags` in the Makefile/Dockerfile.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
