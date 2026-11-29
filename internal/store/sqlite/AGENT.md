# internal/store/sqlite

Opens a pure-Go SQLite database via `modernc.org/sqlite` (no CGO).

`Open(dsn)` creates the parent directory for file-based DSNs (except `:memory:`
and `file:` URIs), opens the DB, limits it to one connection (avoids
`SQLITE_BUSY` for this single-user workload), and enables pragmas:
`foreign_keys = ON`, `journal_mode = WAL`, `busy_timeout = 5000`.

Schema creation is not done here — `store/opener` runs the embedded migrations.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
