# cmd/

Command-entrypoint packages for the binary. Currently contains a single package,
`medialink`, which is the `main` package built into the `medialink` executable.
Command-line parsing, logger setup and server lifecycle live there; all actual
application logic lives in `internal/`.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
