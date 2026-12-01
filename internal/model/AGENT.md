# internal/model

Domain types shared by the store, API, auth and UI layers. Timestamps are
RFC3339Nano strings in UTC so both SQLite and Postgres can store them as TEXT.

- `Item` — saved media link: ID (UUID), title, URL, media_type slug, status,
  nullable rating, notes, description, thumbnail, free-form `metadata` JSON,
  `fetched_at`, `created_at`, `updated_at`, plus `tags` (names) and `tag_ids`.
  `queued` is a derived read-only flag: true while the item has an active
  watch-queue entry, filled by `sqlstore` on list and detail reads.
- `Tag`, `TagWithCount` — normalized labels and their item counts.
- `Token` — API credential; `TokenHash` is tagged `json:"-"` and never serialized.
- `MediaTypes` — the canonical item categories, shared by the filter chips and
  the item modals. `FeedMediaTypes` filters out `MediaTypesWithoutURL` (a feed
  entry always has a URL, so a feed cannot produce a link-free item);
  `IsValidMediaType` and `IsValidFeedMediaType` test membership in each.
- `CountByValue`, `Stats` — statistics aggregates.
- `Page[T]` — cursor-paginated list result (`items`, `next_cursor`, `has_more`,
  `limit`).
- `ItemFilter` — list query options (text, types, statuses, tags, rating bounds,
  sort/order, cursor, limit).
- `Metadata` — URL-enrichment result from `internal/metadata`.

Changes to these structs ripple through `dto`, `sqlstore`, handlers and the UI,
so update all layers together (e.g. `tag_ids` was added for the item editor).

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
