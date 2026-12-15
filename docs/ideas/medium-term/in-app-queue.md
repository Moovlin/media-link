# In-app watch queue

**Window:** Medium term
**Status:** Implemented — a `queue_entries` table with dense positions, an
`/api/v1/queue` API and a `/queue` page with an embedded player. See
[What was built](#what-was-built) at the end.

## Goal

A queue you can work through one item at a time — click "Next" and the next
video/article/book takes its place in the player. The original ask was
specifically for YouTube, but the queue works for any item with a URL.

## Shape

The queue is **not** a filter over items; it is an *ordered list*, which the
`media_items` schema cannot express. Two options were considered:

- **A `queue_position` column on `media_items`** — simplest, and an item can be
  in the queue at most once. Loses the queue if the item is deleted.
- **A separate `queue_entries` table** (`item_id`, `position`, `added_at`) —
  survives item deletion, supports the same item appearing twice, and keeps the
  library schema clean. More work, more correct. *(As built, the first two
  advantages did not hold — see below.)*

Recommendation (and what was built): the separate table. The queue is a
distinct concept from the item, and the app already uses join tables
(`media_tags`).

The as-built table adds the history columns the original sketch did not have:
`consumed_at` (NULL means active) and `updated_at`. It has a unique index on
`item_id` and cascades on item deletion, so two of the advantages listed above
did not survive contact with the data model — see
[Deviations from the original spec](#deviations-from-the-original-spec).

API surface, as built:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v1/queue` | List the active queue in playing order; `?include_consumed=true` appends the history |
| `POST` | `/api/v1/queue` | Add an item (`{"item_id":"..."}`) |
| `POST` | `/api/v1/queue/next` | Consume and return the head of the queue |
| `PATCH` | `/api/v1/queue/{id}` | Move an entry (`{"position":N}`, zero-based) |
| `DELETE` | `/api/v1/queue/{id}` | Remove an entry entirely |
| `POST` | `/api/v1/queue/{id}/restore` | Put a consumed entry back at the end |

The player is a single large card. When the item carries
`metadata.embed_url` (already produced by the metadata fetcher for YouTube and
for pages with `og:video`), it is embedded in a 16:9 iframe; otherwise the
thumbnail is shown. Below it, "Up next" lists the rest, and a "Consumed"
section keeps the history.

## Decisions

The original open questions are answered; there are none left.

1. **Does "next" mark the item `done`?** Yes by default, but configurable: it
   is a config flag, `MEDIALINK_QUEUE_MARK_DONE` (default `true`). Consuming an
   entry sets the item's status to `done`; setting the flag to `false` leaves
   the status alone. On by default so working through the queue also updates the
   user's bookkeeping, while turning it off keeps the queue about playback only.
2. **Per-item expiry?** No. There is no expiry for now.
3. **Does popping remove or mark consumed?** Mark consumed. The entry keeps its
   row with a `consumed_at` timestamp and remains visible as history. Restoring
   it clears the timestamp and puts it at the **end** of the queue.

## Relation to the inbox

The inbox (implemented — see `short-term/inbox-feed.md`) is a triage queue of
items tagged `inbox`, worked through one card at a time with inline tag
editing.

It is **not** a watch queue. It is a filter over items via a tag, not an
ordered list: no user-controlled ordering, no reordering, no embedded player,
and no history. The watch queue has its own table, its own order, a player and
a consumed history. They are separate features and both exist.

## Depends on

The random-item idea gives a cheap way to refill an empty queue.

## What was built

A separate `queue_entries` table, seven store methods, six API routes and a
`/queue` page.

### Data model

Migration `0005_queue_entries.up.sql` (identical in `migrations/sqlite/` and
`migrations/postgres/`):

```sql
CREATE TABLE IF NOT EXISTS queue_entries (
    id          TEXT PRIMARY KEY,
    item_id     TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
    position    INTEGER NOT NULL DEFAULT 0,
    consumed_at TEXT,
    added_at    TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_entries_item ON queue_entries(item_id);
CREATE INDEX IF NOT EXISTS idx_queue_entries_position ON queue_entries(position);
```

`position` is the dense 0-based rank among the **active** (unconsumed) entries,
so 0 is next to play. `consumed_at IS NULL` means active; a non-NULL timestamp
means consumed and kept as history. One row per item is enforced by the unique
index.

`model.QueueEntry` carries `id`, `item_id`, `position`, `consumed_at`
(`*string`), `added_at`, `updated_at` and `item` — the full `model.Item`,
including tags. The item is loaded on every read (one batched load per list) so
a caller gets everything the UI needs in one response.

### Store

`store.Store` gained `CreateQueueEntry`, `GetQueueEntry`,
`ListQueueEntries(includeConsumed)`, `DeleteQueueEntry`,
`ConsumeQueueEntry`, `RestoreQueueEntry` and `ReorderQueueEntry`. The SQL is in
`internal/store/sqlstore/store.go`; the API is in
`internal/api/handlers/queue.go`.

- Every write that changes the active set renumbers the active entries to
  `0..n-1` **inside the same transaction**. The queue is tiny and
  single-user, so a read-then-update loop is clearer than a dialect-specific
  window function and cannot leave gaps or duplicate positions.
- Re-queueing a consumed item reactivates the same row: it keeps its `id` and
  `added_at`, clears `consumed_at` and moves to the end. It never creates a
  second row.
- Consuming an already-consumed entry and restoring an already-active one are
  no-ops.
- Reordering a consumed entry is rejected with a plain error (history is not
  part of the playing order); the API maps it to a 400.
- A reorder changes no row count, so it explicitly touches the moved row's
  `updated_at`; otherwise the change token would not move and other tabs would
  not refresh.
- `store.ErrNotFound` (missing entry or unknown item) maps to 404;
  `store.ErrDuplicate` (item already active) maps to 409.

### API

| Method | Path | Success |
|---|---|---|
| `GET` | `/api/v1/queue` | `200` `{"entries":[...],"count":N}` |
| `POST` | `/api/v1/queue` | `201` the entry |
| `POST` | `/api/v1/queue/next` | `200` the consumed entry |
| `PATCH` | `/api/v1/queue/{id}` | `200` the entry |
| `DELETE` | `/api/v1/queue/{id}` | `204` |
| `POST` | `/api/v1/queue/{id}/restore` | `200` the entry |

All routes are authenticated. `GET` returns only active entries by default;
`?include_consumed=true` (also `1`/`yes`) also returns the history, following
the active entries. Errors are RFC 9457 problem details. `next` is a POST
because it mutates state.

### Configuration

`MEDIALINK_QUEUE_MARK_DONE` (boolean, default `true`). Consuming an entry sets
the item's `status` to `done`; set it to `false` to leave the status alone.

### Web UI

A `/queue` page, with a nav link:

- The head is one big "now playing" card. An `http:`/`https:`
  `metadata.embed_url` becomes a 16:9 iframe; otherwise the thumbnail is shown.
  The URL is validated before it reaches the iframe, and everything rendered
  into the DOM is escaped.
- "Up next" lists the remaining entries in order, each with move-up/move-down
  and remove. The move buttons are disabled at the ends.
- "Consumed" lists the history with a Restore button; the section is hidden
  when empty.
- "Next" consumes the head and advances the card; Restore puts a consumed entry
  back at the end.
- Items can be queued from the item detail page and from each card in the item
  list. A 409 is shown as "Already in the queue" and settles the button to
  "Queued" rather than surfacing an error.
- `/queue` is part of the cross-tab poll scope, so a queue change in one tab
  refreshes the other.

### Change token

`ChangeToken` gained a third aggregate: queue row count and the newest
`queue_entries.updated_at`. The format is now
`i:<n>:<ts>|t:<n>:<ts>|q:<n>:<ts>`, so a queue write wakes other browser tabs.

### Deviations from the original spec

- The separate `queue_entries` table was chosen, as recommended, over a
  `queue_position` column on `media_items`.
- **The table does not survive item deletion**, contrary to the original
  option. `item_id` is a foreign key with `ON DELETE CASCADE`, so deleting an
  item removes its queue entry. A queue entry whose item is gone has nothing to
  play, so keeping it would only leave a dead row to clean up.
- **An item can be in the queue at most once**, contrary to the original
  option's "supports the same item appearing twice". A unique index on
  `item_id` enforces it; re-queueing a consumed item reactivates the same row
  instead of adding a second one.
- The core paths match the original table. The implementation adds
  `POST /api/v1/queue/{id}/restore` and gives `GET /api/v1/queue` an
  `include_consumed` flag, which the original sketch did not have.
- The history lives on the same `/queue` page in a separate "Consumed"
  section, not on a separate page.
- The `ChangeToken` gained the `q:` segment described above.
- The inbox (a tag-filtered triage queue) and the watch queue (an ordered list
  with its own table, reordering, an embedded player and a history) are
  separate features; both exist.

### Bugs and decisions this surfaced

- **Renumbering has to share the write's transaction.** Doing it in a second
  transaction, or not at all, leaves gaps and duplicate positions the first
  time a consume and an add interleave. Every write that changes the active set
  now renumbers inside its own transaction.
- **The store deliberately does not read config.** The "mark done" rule is a
  product policy, not persistence, so it lives in the API handler. Every
  consume path goes through `consumeQueueEntry` so the rule cannot drift
  between endpoints.
- **A reorder must stamp `updated_at`.** Positions are rewritten without
  changing the row count, so without the explicit touch the change token would
  stay put and another tab would not see the move.

### Tests

- `internal/store/sqlstore/store_test.go` — 12 queue tests: migration objects,
  append ordering, duplicate, reactivation, consume/restore/reorder
  renumbering, delete, and the change token.
- `internal/api/queue_test.go` — 11 test groups: auth, lifecycle, create
  errors, next, `include_consumed`, reorder, delete, restore,
  `QueueMarkDone` default on and explicit off, change-token stamping, payload
  shape.
- `tests/queue.test.js` — jsdom behaviour for the page (player, list, history,
  escaping, a rejected `javascript:` embed URL, move/restore/remove calls) and
  for the add-to-queue controls (success, double-click guard, 409, failure).
- `internal/web/web_test.go` — `GET /queue` renders the page containers and the
  nav link.
