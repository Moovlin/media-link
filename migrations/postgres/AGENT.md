# migrations/postgres

Postgres dialect migrations, embedded by `../embed.go` and applied at startup by
`internal/store.Migrate` (with `?` placeholders rewritten to `$n`).

`0001_init.up.sql` mirrors the SQLite initial schema: `media_items` (with the
rating CHECK and indexes), `tags`, `media_tags` (cascading FKs) and `api_tokens`.
Timestamps are RFC3339Nano UTC TEXT in both dialects by design, to avoid
driver-specific JSON/time behavior.

`0003_tags_updated_at.up.sql` mirrors the SQLite version exactly: `tags.updated_at`
(`TEXT NOT NULL DEFAULT ''`, backfilled from `created_at`) and
`idx_tags_updated_at ON tags(updated_at DESC)`, which the cross-tab change token
reads. `ALTER TABLE ... ADD COLUMN` followed by a separate `UPDATE` is valid here,
and all of it runs inside the single transaction `store.Migrate` opens per file.

Keep version numbers and contents in sync with `../sqlite` unless a change is
intentionally dialect-specific.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
