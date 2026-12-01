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

`0003_tags_updated_at.up.sql` adds `tags.updated_at` (TEXT, `NOT NULL DEFAULT ''`,
backfilled from `created_at`) plus `idx_tags_updated_at` on `tags(updated_at DESC)`.
The column is what lets a tag *rename* move the cross-tab change token; the index keeps
`MAX(updated_at)` an index seek.

`0004_feeds.up.sql` adds `feeds` (unique `url`, JSON `tags`, per-feed
`interval_seconds`, the conditional-GET validators, nullable `last_fetched_at`,
`last_error`, `entry_count` and timestamps) and `feed_items` (`feed_id` + `guid`
primary key, the item it became, the entry `url`, fetched time, cascading on
feed delete) with `idx_feed_items_url` for the global dedupe lookup.

`0006_feed_media_type.up.sql` adds `feeds.media_type` (`TEXT NOT NULL DEFAULT ''`)
so a subscription can pin the type of the items it creates. An empty value keeps
the per-entry inference, so the default is the empty string rather than a
concrete category.

Timestamps are RFC3339Nano UTC TEXT. Add new versions here in lockstep with the
Postgres migration directory.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
