# internal/store/postgres

Opens a Postgres connection pool via the pgx `database/sql` driver
(`github.com/jackc/pgx/v5/stdlib`).

`Open(ctx, dsn, maxOpen, maxIdle, lifetime)` calls `sql.Open("pgx", dsn)`,
applies the configured pool limits and connection lifetime, and pings the
database so bad credentials surface immediately (closing the pool on failure).

The DSN is assembled and password-redacted by `internal/config`; migrations are
run by `store/opener`, not here.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
