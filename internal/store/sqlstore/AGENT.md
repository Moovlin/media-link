# internal/store/sqlstore

The shared `store.Store` implementation on top of `database/sql`. SQLite and
Postgres differ only in their `store.Dialect`, so all query logic lives here
(`SQLStore{db, dialect}`, created with `New()`).

Highlights:

- Items: transactional create/update with tag replacement (`ensureTagIDs` upserts
  tags by normalized name; `media_tags` join is rewritten each time);
  `scanItem` decodes nullable rating/fetched_at and JSON metadata; `GetItem` and
  `ListItems` load tag names **and** IDs via `loadTags`.
- `ListItems` builds filtered SQL (search over title/url/notes/description, type/
  status/tag/rating filters) and implements keyset/cursor pagination with
  base64-encoded `{value,id}` cursors; sort keys: created_at, updated_at, title,
  rating.
- Tags: `ListTags` with item counts, create-by-name upsert, rename, delete. Both
  tag writes stamp `updated_at` (migration `0003`); the upsert deliberately leaves it
  alone on a name collision, because re-using an existing tag changes nothing.
- `ChangeToken` runs one statement that returns `COUNT(*)` and `MAX(updated_at)` for
  `media_items` and for `tags`, formatted `i:<n>:<ts>|t:<n>:<ts>`. Counts make deletes
  visible (a removed non-newest row leaves MAX untouched); timestamps make updates and
  renames visible. It is polled every few seconds, so both aggregates stay on their
  DESC indexes.
- Tokens: store by hash with prefix, subject and JSON scopes; lookup by hash,
  list, revoke, touch `last_used_at`.
- Feeds: `CreateFeed`/`GetFeed`/`GetFeedByURL`/`ListFeeds`/`UpdateFeed`/
  `DeleteFeed` keep the subscription, with `tags` JSON-encoded like item
  metadata. `CreateFeed` maps a unique `url` collision (the two dialects word it
  differently) to `store.ErrDuplicate`. `RecordFeedFetch` writes the conditional
  GET validators, the fetch time and the last error in one statement.
  `SeenFeedEntries` reports which GUIDs the feed has already seen;
  `MarkFeedEntrySeen` is idempotent and bumps `feeds.entry_count` only when the
  row is new (done in a transaction, because `ON CONFLICT DO UPDATE` cannot
  report insert-vs-update). `ItemExistsByURL` is the global dedupe lookup.
- `Stats` computes totals, group-by counts (top 10 tags) and 7/30-day additions.
- `time.go` in the parent package supplies RFC3339Nano UTC timestamps.

When changing SQL, keep placeholder style `?` (the dialect rewrites it for
Postgres) and preserve the `itemColumns` projection used by list/detail queries.

`store_test.go` opens throwaway SQLite databases; keep them under
`/tmp/media-link/` (see the root `AGENT.md`).
