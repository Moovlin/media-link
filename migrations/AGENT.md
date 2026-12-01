# migrations

Embedded, versioned SQL schema files plus the loader that reads them.

- `embed.go` — `//go:embed sqlite/*.sql postgres/*.sql` into `embed.FS`;
  `ForDriver(driver)` globs `<driver>/*.up.sql`, parses the numeric version from
  the filename prefix and returns files sorted by version; `Read(path)` returns
  the SQL text. `store.Migrate` applies what has not yet been recorded in
  `schema_migrations`.
- `sqlite/` — migrations for the SQLite dialect (`0002_sessions` adds the
  server-side session table and indexes, `0003_tags_updated_at` adds
  `tags.updated_at` and its DESC index for the cross-tab change token,
  `0004_feeds` adds `feeds` and `feed_items` plus an index on `feed_items.url`).
- `postgres/` — migrations for the Postgres dialect (currently identical).

To add a schema change, create `000N_description.up.sql` in **both** dialect
directories with the next version number; no registration is needed because
files are discovered by glob. Keep the two dialects in sync unless a change is
intentionally driver-specific.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
