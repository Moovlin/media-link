# internal/store/opener

Single factory used by the CLI and server to obtain a ready `store.Store`.

`Open(ctx, cfg, logger)` switches on `cfg.DBDriver`:

- `sqlite` — opens the DSN via `sqlite.Open`, pings, runs `store.Migrate` with
  the SQLite dialect, and wraps the DB in `sqlstore.New`.
- `postgres` — assembles/redacts the DSN via config, opens a pool via
  `postgres.Open` (with configured pool limits), runs `store.Migrate` with the
  Postgres dialect, then wraps it in `sqlstore.New`.
- anything else — fails fast with an error.

Any error (ping or migration) closes the DB before returning. Using `opener.Open`
instead of constructing a store directly guarantees migrations have been applied.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
