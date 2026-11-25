# migrations/postgres

Postgres dialect migrations, embedded by `../embed.go` and applied at startup by
`internal/store.Migrate` (with `?` placeholders rewritten to `$n`).

`0001_init.up.sql` mirrors the SQLite initial schema: `media_items` (with the
rating CHECK and indexes), `tags`, `media_tags` (cascading FKs) and `api_tokens`.
Timestamps are RFC3339Nano UTC TEXT in both dialects by design, to avoid
driver-specific JSON/time behavior.

Keep version numbers and contents in sync with `../sqlite` unless a change is
intentionally dialect-specific.
