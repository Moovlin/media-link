# internal/api/handlers

Implementations of the `/api/v1` endpoints. `Handler` holds the store, metadata
fetcher, config and logger; `New()` constructs it.

- `handler.go` — shared plumbing: `decodeJSON` (1 MiB body cap), `writeValidation`,
  `writeStoreError` (maps `store.ErrNotFound` → 404), `applyMetadata` (fills empty
  item fields from fetched metadata), `enrichOnCreate` (optional fetch-on-create),
  `timestampNow`, `splitValues` (repeatable/comma-separated filter params).
- `items.go` — CreateItem, ListItems (filters + cursor pagination), GetItem,
  ReplaceItem (PUT), PatchItem (PATCH with `Optional` fields), DeleteItem (204).
- `tags.go` — ListTags (with item counts), CreateTag, RenameTag, DeleteTag.
- `metadata.go` — FetchMetadata (returns metadata, or saves it onto an item when
  `item_id` is supplied); `FetchMetadataDisabled` reports the `/version` flag.
- `stats.go` — GetStats.
- `me.go` — returns the authenticated principal (`subject`, `source`, `scopes`)
  from the request context.

Handlers never depend on how auth was obtained — only on `auth.Principal`. All
output goes through `httpx.WriteJSON` / problem helpers.
