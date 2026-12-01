# internal/store

Defines the persistence contract; backend-specific code is in subpackages.

- `store.go` — the full `Store` interface: item CRUD + `ListItems`,
  tag list/get/create/rename/delete, token create/get-by-hash/list/revoke/touch,
  session create/get/delete/touch, feed create/get/get-by-url/list/update/delete
  plus the poll bookkeeping (`RecordFeedFetch`, `SeenFeedEntries`,
  `MarkFeedEntrySeen`, `ItemExistsByURL`), queue create/get/list/delete/consume/
  restore/reorder, `Stats`, `ChangeToken`, `Ping`, `Close`. `ErrNotFound` and
  `IsNotFound()` let callers map missing rows to 404s without depending on a
  driver; `ErrDuplicate` marks a unique-constraint violation (a feed whose URL is
  already subscribed, or an item already active in the queue) so the API answers
  409.
- `migrate.go` — `Migrate()` creates `schema_migrations` and applies each embedded
  migration not yet recorded, in a transaction per file, with dialect-rewritten
  SQL.
- `dialect.go` — `Dialect` interface (`Name()`, `Query()`); `SQLite` and
  `Postgres` values. `Query()` rewrites `?` placeholders to `$1..$n` for
  Postgres (skipping quoted strings) so SQL can be written once.
- `time.go` — `nowString()` / `timeString()` format timestamps as RFC3339Nano UTC.
- `dialect_test.go` — placeholder-rewriting checks.

Subpackages: `opener/` builds the configured store and runs migrations;
`sqlite/` and `postgres/` open driver connections; `sqlstore/` implements the
shared SQL logic. Migration SQL lives in the root `migrations/` package.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
