# internal/store/sqlstore

The shared `store.Store` implementation on top of `database/sql`. SQLite and
Postgres differ only in their `store.Dialect`, so all query logic lives here
(`SQLStore{db, dialect}`, created with `New()`).

Highlights:

- Items: transactional create/update with tag replacement (`ensureTagIDs` upserts
  tags by normalized name; `media_tags` join is rewritten each time);
  `scanItem` decodes nullable rating/fetched_at and JSON metadata; `GetItem` and
  `ListItems` load tag names **and** IDs via `loadTags`. `GetItem`, `ListItems`
  and `loadItemsByIDs` also set `Item.Queued` from one batched `queue_entries`
  lookup of active (unconsumed) entries, so list and detail responses report
  whether an item is currently in the watch queue.
- `ListItems` builds filtered SQL (search over title/url/notes/description, type/
  status/tag/rating filters) and implements keyset/cursor pagination with
  base64-encoded `{value,id}` cursors; sort keys: created_at, updated_at, title,
  rating.
- Tags: `ListTags` with item counts, create-by-name upsert, rename, delete. Both
  tag writes stamp `updated_at` (migration `0003`); the upsert deliberately leaves it
  alone on a name collision, because re-using an existing tag changes nothing.
- `ChangeToken` runs one statement that returns `COUNT(*)` and `MAX(updated_at)` for
  `media_items`, `tags` and `queue_entries`, formatted
  `i:<n>:<ts>|t:<n>:<ts>|q:<n>:<ts>`. Counts make deletes visible (a removed non-newest
  row leaves MAX untouched); timestamps make updates, renames and queue writes
  visible. It is polled every few seconds, so the aggregates stay on their DESC
  indexes.
- Tokens: store by hash with prefix, subject and JSON scopes; lookup by hash,
  list, revoke, touch `last_used_at`.
- Feeds: `CreateFeed`/`GetFeed`/`GetFeedByURL`/`ListFeeds`/`UpdateFeed`/
  `DeleteFeed` keep the subscription, with `tags` JSON-encoded like item
  metadata and an optional `media_type` the poller applies to new items.
  `CreateFeed` maps a unique `url` collision (the two dialects word it
  differently) to `store.ErrDuplicate`. `RecordFeedFetch` writes the conditional
  GET validators, the fetch time and the last error in one statement.
  `SeenFeedEntries` reports which GUIDs the feed has already seen;
  `MarkFeedEntrySeen` is idempotent and bumps `feeds.entry_count` only when the
  row is new (done in a transaction, because `ON CONFLICT DO UPDATE` cannot
  report insert-vs-update). `ItemExistsByURL` is the global dedupe lookup.
- Queue: `CreateQueueEntry`/`GetQueueEntry`/`ListQueueEntries`/
  `DeleteQueueEntry`/`ConsumeQueueEntry`/`RestoreQueueEntry`/
  `ReorderQueueEntry` over `queue_entries` (`item_id` unique, `ON DELETE
  CASCADE` so an item's entry goes with it). Active entries are dense 0..n-1;
  every write that changes the active set renumbers inside its own transaction
  (`renumberQueue`/`writeQueuePositions`). Re-queueing a consumed item
  reactivates its row — same `id` and `added_at`, cleared `consumed_at`, moved
  to the end — rather than inserting a second. Consume and restore are no-ops
  when the entry is already in that state. `ListQueueEntries` returns active
  rows by `position`, then (when asked) consumed rows by `consumed_at DESC`;
  items and tags load in two batched queries per list. Reorder clamps to the
  ends, rejects a consumed entry with the plain `entry is consumed` error (the
  API maps it to 400) and touches `updated_at`, because positions change with
  no row count for the change token to notice.
- `Stats` computes totals, group-by counts (top 10 tags) and 7/30-day additions.
- `time.go` in the parent package supplies RFC3339Nano UTC timestamps.

When changing SQL, keep placeholder style `?` (the dialect rewrites it for
Postgres) and preserve the `itemColumns` projection used by list/detail queries.

`store_test.go` opens throwaway SQLite databases; keep them under
`/tmp/media-link/` (see the root `AGENT.md`).
