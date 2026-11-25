# migrations/sqlite

SQLite dialect migrations, embedded by `../embed.go` and applied at startup by
`internal/store.Migrate`.

`0001_init.up.sql` creates the initial schema:

- `media_items` (UUID text PK, title, url, media_type, status, nullable rating
  1–5 with a CHECK, notes, description, thumbnail_url, metadata JSON-as-TEXT,
  fetched_at, created_at, updated_at) plus indexes on created_at, updated_at,
  media_type and status.
- `tags` (unique normalized name) and `media_tags` join table with cascading
  foreign keys and an index on tag_id.
- `api_tokens` (unique token_hash, display prefix, subject, JSON scopes,
  created/last-used/revoked timestamps).

Timestamps are RFC3339Nano UTC TEXT. Add new versions here in lockstep with the
Postgres migration directory.
